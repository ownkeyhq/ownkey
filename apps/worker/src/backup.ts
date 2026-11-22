import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { log } from "@ownkey/core";
import { z } from "zod";

export const backupCron = "5 3 * * *";
const pollWindowMs = 30_000;

const backupInput = z.object({ day: z.iso.date() });
type BackupInput = z.infer<typeof backupInput>;

export type BackupEnv = Pick<
  Env,
  "ENVIRONMENT" | "D1_BACKUP_MODE" | "D1_BACKUP_DATABASE_ID" | "D1_BACKUP_WORKFLOW" | "D1_BACKUPS"
> & {
  D1_BACKUP_API_TOKEN?: string;
  D1_BACKUP_ACCOUNT_ID?: string;
};

const exportResponse = z.object({
  success: z.literal(true),
  result: z.object({
    success: z.literal(true),
    status: z.enum(["active", "complete"]).optional(),
    at_bookmark: z.string().min(1).optional(),
    result: z.object({ signed_url: z.string().min(1) }).optional(),
  }),
});

export function backupEnabled(env: BackupEnv): boolean {
  return (
    (env.ENVIRONMENT === "staging" && env.D1_BACKUP_MODE === "synthetic") ||
    (env.ENVIRONMENT === "production" && env.D1_BACKUP_MODE === "production-approved")
  );
}

export function backupId(day: string): string {
  return `d1-backup-${day}`;
}

export async function scheduleBackup(
  controller: ScheduledController,
  env: BackupEnv,
): Promise<void> {
  if (!backupEnabled(env)) return;
  try {
    const day = new Date(controller.scheduledTime).toISOString().slice(0, 10);
    const id = backupId(day);
    const { created, errors } = await env.D1_BACKUP_WORKFLOW.createBatch({
      instances: [{ id, params: { day } }],
    });
    if (created.length === 1 || (errors.length === 1 && errors[0]?.code === 10405)) return;
  } catch {
    // Workflow binding errors can include platform details. Emit only the stable signal below.
  }
  log("error", "d1_backup_failed", { stage: "schedule" });
  throw new Error("D1 backup scheduling failed");
}

async function requestExport(endpoint: string, token: string, deadline: number, bookmark?: string) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new NonRetryableError("D1 export timed out");
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      redirect: "manual",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ output_format: "polling", current_bookmark: bookmark }),
      signal: AbortSignal.timeout(Math.min(20_000, remaining)),
    });
  } catch {
    throw new Error("D1 export request failed");
  }
  if (!response.ok) {
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      throw new Error("D1 export API unavailable");
    }
    throw new NonRetryableError("D1 export API rejected the request");
  }
  const parsed = exportResponse.safeParse(await response.json().catch(() => null));
  if (!parsed.success)
    throw new NonRetryableError("D1 export failed or returned an invalid response");

  const { status, at_bookmark, result } = parsed.data.result;
  if (at_bookmark && bookmark && at_bookmark !== bookmark) {
    throw new NonRetryableError("D1 export bookmark changed");
  }
  if (status === "complete" && result) {
    const url = URL.parse(result.signed_url);
    if (url?.protocol === "https:" && !url.username && !url.password) {
      return { status, url: url.href } as const;
    }
  } else if (status !== "complete" && at_bookmark) {
    return { status: "active", bookmark: at_bookmark } as const;
  }
  throw new NonRetryableError("D1 export returned an invalid result");
}

async function storeBackup(bucket: R2Bucket, key: string, url: string): Promise<void> {
  try {
    const dump = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(300_000) });
    if (
      dump.status !== 200 ||
      !dump.body ||
      !/^[1-9]\d*$/.test(dump.headers.get("content-length") ?? "")
    ) {
      throw new Error("Invalid D1 export download");
    }
    await bucket.put(key, dump.body, {
      onlyIf: new Headers({ "If-None-Match": "*" }),
      httpMetadata: { contentType: "application/sql" },
    });
  } catch {
    throw new Error("D1 backup transfer failed");
  }
}

async function hasBackup(bucket: R2Bucket, key: string): Promise<boolean> {
  try {
    return (await bucket.head(key)) !== null;
  } catch {
    throw new Error("D1 backup lookup failed");
  }
}

export async function runD1Backup(
  event: WorkflowEvent<BackupInput>,
  step: WorkflowStep,
  env: BackupEnv,
): Promise<void> {
  if (!backupEnabled(env)) return;

  let stage = "configure";
  try {
    const input = backupInput.safeParse(event.payload);
    const {
      D1_BACKUP_ACCOUNT_ID: accountId,
      D1_BACKUP_DATABASE_ID: databaseId,
      D1_BACKUP_API_TOKEN: token,
    } = env;
    if (
      !input.success ||
      event.instanceId !== backupId(input.data.day) ||
      !/^[a-f0-9]{32}$/i.test(accountId ?? "") ||
      !z.uuid().safeParse(databaseId).success ||
      !token?.trim()
    ) {
      throw new NonRetryableError("D1 backup configuration is invalid");
    }
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/export`;
    const bucket = env.D1_BACKUPS;
    const key = `d1/${input.data.day}.sql`;

    stage = "start";
    const initial = await step.do(
      "start D1 export",
      { retries: { limit: 0, delay: "1 second" }, timeout: "30 seconds", sensitive: "output" },
      async () => {
        if (await hasBackup(bucket, key)) return null;
        const pollUntil = Date.now() + pollWindowMs;
        const result = await requestExport(endpoint, token, pollUntil);
        return result.status === "active" ? { ...result, pollUntil } : result;
      },
    );
    if (initial === null) return;

    stage = "poll";
    const url =
      initial.status === "complete"
        ? initial.url
        : await step.do(
            "poll D1 export",
            {
              retries: { limit: 14, delay: "2 seconds" },
              timeout: "30 seconds",
              sensitive: "output",
            },
            async () => {
              const result = await requestExport(
                endpoint,
                token,
                initial.pollUntil,
                initial.bookmark,
              );
              if (result.status === "active") throw new Error("D1 export is still active");
              return result.url;
            },
          );

    stage = "store";
    await step.do(
      "store D1 export",
      { retries: { limit: 4, delay: "2 seconds" }, timeout: "6 minutes" },
      async () => {
        if (await hasBackup(bucket, key)) return;
        await storeBackup(bucket, key, url);
      },
    );
  } catch {
    log("error", "d1_backup_failed", { stage });
    throw new NonRetryableError(`D1 backup failed during ${stage}`);
  }
}

export class D1BackupWorkflow extends WorkflowEntrypoint<BackupEnv, BackupInput> {
  override run(event: WorkflowEvent<BackupInput>, step: WorkflowStep): Promise<void> {
    return runD1Backup(event, step, this.env);
  }
}
