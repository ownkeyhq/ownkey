import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import { csvLine } from "./csv";
import { sellerDataTables } from "./seller-data";
import {
  type SellerExportReady,
  sellerExportLifetimeMs,
  sellerExportNames,
  sellerExportSlot,
} from "./seller-export-slot";
import { exportObjectWriter } from "./write-object";
import { storeZip } from "./zip";

const busyMessage = "This export is still being prepared. Try again shortly.";

type ExportContext = Pick<OpContext, "auth" | "db" | "now"> & {
  files: Pick<R2Bucket, "createMultipartUpload" | "delete" | "get" | "put">;
  leaseMs: number;
};

export async function writeSellerExport(
  ctx: ExportContext,
  runId: string,
): Promise<SellerExportReady> {
  const { auth, files, leaseMs, now } = ctx;
  if (auth.scope !== "admin") throw new Refusal("forbidden", "A seller admin is required", 403);

  const slot = sellerExportSlot(files, auth.sellerId, runId);
  const lease = await slot.acquire(leaseMs, now);
  if (lease.status === "ready") {
    if (now().getTime() >= Date.parse(lease.result.expires_at)) {
      throw new Refusal("expired", "This export expired. Use a new run ID.", 409);
    }
    return lease.result;
  }
  if (lease.status === "busy") throw new Refusal("conflict", busyMessage, 409);

  const { json: jsonKey, csv: zipKey } = slot.keys(lease.attemptId);
  const json = exportObjectWriter(files, jsonKey, "application/json");
  const csv = exportObjectWriter(files, zipKey, "application/zip");
  const zip = storeZip(csv);

  const renew = async () => {
    if (!(await lease.renew())) {
      throw new Refusal("conflict", busyMessage, 409);
    }
  };

  async function cleanup(...errors: unknown[]) {
    const outcomes = await Promise.allSettled([
      json.abort(),
      csv.abort(),
      files.delete([jsonKey, zipKey]),
    ]);
    const failures = outcomes.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError([...errors, ...failures], "Export cleanup failed");
  }

  let manifest: SellerExportReady;
  try {
    const exportStartedAt = now().toISOString();
    let separator = '{"version":1,"tables":{';
    for await (const table of sellerDataTables(ctx)) {
      await renew();
      const entry = await zip.start(`${table.name}.csv`);
      await entry.write(csvLine(table.columns));
      await json.write(`${separator}"${table.name}":[`);
      separator = ",";
      let rowSeparator = "";
      for await (const page of table.pages) {
        await renew();
        if (!page.length) continue;
        await json.write(rowSeparator + page.map((row) => JSON.stringify(row)).join(","));
        await entry.write(
          page.map((row) => csvLine(table.columns.map((column) => row[column]))).join(""),
        );
        rowSeparator = ",";
      }
      await entry.finish();
      await json.write("]");
    }
    const interval = {
      export_started_at: exportStartedAt,
      export_finished_at: now().toISOString(),
    };
    await json.write(`},"metadata":${JSON.stringify(interval)}}`);
    const metadata = await zip.start("metadata.csv");
    await metadata.write(csvLine(["schema_version", ...Object.keys(interval)]));
    await metadata.write(csvLine([1, ...Object.values(interval)]));
    await metadata.finish();
    await zip.finish();
    const jsonFile = await json.finish();
    await renew();
    const zipFile = await csv.finish();
    const completedAt = now();
    manifest = slot.validateReady(
      {
        version: 1,
        ...interval,
        completed_at: completedAt.toISOString(),
        expires_at: new Date(completedAt.getTime() + sellerExportLifetimeMs).toISOString(),
        files: { [sellerExportNames.json]: jsonFile, [sellerExportNames.csv]: zipFile },
      },
      lease.attemptId,
    );
  } catch (error) {
    await cleanup(error);
    throw error;
  }

  const publication = await lease.publish(manifest);
  if (publication.status === "published") return publication.result;
  if (publication.status === "unconfirmed") throw publication.error;

  await cleanup();
  if (publication.current.status === "ready") return publication.current.result;
  throw new Refusal("conflict", busyMessage, 409);
}
