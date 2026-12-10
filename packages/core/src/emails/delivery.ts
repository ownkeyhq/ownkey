import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { emailDeliveries, emailDeliveryStatuses, emails } from "../db/schema";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import { log, redactText } from "../log";
import type { Db } from "../ops/context";

const eventTypes = emailDeliveryStatuses.map(
  (status) => `cf.email.sending.message.${status}` as const,
);

const deliveryEvent = z.object({
  type: z.enum(eventTypes),
  payload: z.object({
    messageId: z.string().min(1),
    sender: z.string().nullish(),
    recipient: z.string().nullish(),
    delivery: z.object({ smtpResponse: z.string().nullish() }).nullish(),
    bounce: z.object({ reason: z.string().nullish() }).nullish(),
    rejection: z.object({ reason: z.string().nullish(), detail: z.string().nullish() }).nullish(),
    failure: z.object({ reason: z.string().nullish() }).nullish(),
  }),
  metadata: z.object({ eventTimestamp: z.iso.datetime({ offset: true }) }),
});

export type DeliveryEvent = z.infer<typeof deliveryEvent>;

export function parseDeliveryEvent(body: unknown): DeliveryEvent | null {
  return deliveryEvent.safeParse(body).data ?? null;
}

const reasonLimit = 500;
const addressInText = /(?:"(?:\\.|[^"\\])*"|[^\s<>"'(),;:]+)(?:@|%40)[^\s<>"'(),;:]+/gi;

function literal(text: string): RegExp {
  return new RegExp(
    `(?<![\\w.+-])${text.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}(?![\\w+-])`,
    "gi",
  );
}

function withoutAddresses(text: string, { sender, recipient }: DeliveryEvent["payload"]): string {
  let out = text;
  for (const address of [recipient, sender]) {
    if (address) out = out.replace(literal(address), "[address]");
  }
  out = redactText(out).replace(addressInText, "[address]");
  // Some servers name the mailbox without its domain.
  const mailbox = recipient?.slice(0, recipient.lastIndexOf("@")) ?? "";
  return mailbox.length > 2 ? out.replace(literal(mailbox), "[address]") : out;
}

function reasonOf({ type, payload }: DeliveryEvent): string | null {
  if (type.endsWith(".delivered") || type.endsWith(".complained")) return null;
  const reason =
    payload.bounce?.reason ||
    payload.delivery?.smtpResponse ||
    payload.rejection?.detail ||
    payload.rejection?.reason ||
    payload.failure?.reason;
  if (!reason) return null;
  return withoutAddresses(reason, payload).replace(/\s+/g, " ").trim().slice(0, reasonLimit);
}

/** Folds one event into its message's row. Order and repeats do not change the result. */
export async function recordDeliveryEvent(d1: D1Database, event: DeliveryEvent): Promise<void> {
  const at = new Date(event.metadata.eventTimestamp).toISOString();
  const status = event.type.slice(event.type.lastIndexOf(".") + 1);
  const reason = reasonOf(event);
  const rank = (row: string) =>
    sql.raw(`(${row}.status <> 'deferred', ${row}.status_at, ${row}.status)`);
  const newer = sql`(email_deliveries.status IS NULL OR ${rank("excluded")} > ${rank("email_deliveries")})`;
  const newerError = sql`(excluded.error IS NOT NULL AND (email_deliveries.error IS NULL
    OR (excluded.error_at, excluded.error) > (email_deliveries.error_at, email_deliveries.error)))`;
  await statement(
    d1,
    sql`INSERT INTO email_deliveries
        (id, message_id, status, status_at, delivered_at, error, error_at)
      VALUES (${newId("emd")}, ${event.payload.messageId}, ${status}, ${at},
        ${status === "delivered" ? at : null}, ${reason}, ${reason === null ? null : at})
      ON CONFLICT (message_id) DO UPDATE SET
        status = CASE WHEN ${newer} THEN excluded.status ELSE email_deliveries.status END,
        status_at = CASE WHEN ${newer} THEN excluded.status_at ELSE email_deliveries.status_at END,
        delivered_at = min(coalesce(email_deliveries.delivered_at, excluded.delivered_at),
          coalesce(excluded.delivered_at, email_deliveries.delivered_at)),
        error = CASE WHEN ${newerError} THEN excluded.error ELSE email_deliveries.error END,
        error_at = CASE WHEN ${newerError} THEN excluded.error_at ELSE email_deliveries.error_at END,
        updated_at = excluded.updated_at`,
  ).run();
}

/** Never throws: the email is already out, so a failure here must not send it again. */
export async function linkSentMessage(
  d1: D1Database,
  email: { id: string; attempts: number },
  messageId: string,
): Promise<void> {
  try {
    await statement(
      d1,
      sql`INSERT INTO email_deliveries (id, message_id, email_id, attempt)
        VALUES (${newId("emd")}, ${messageId}, ${email.id}, ${email.attempts})
        ON CONFLICT (message_id) DO UPDATE SET
          email_id = excluded.email_id, attempt = excluded.attempt, updated_at = excluded.updated_at`,
    ).run();
  } catch (error) {
    log("warn", "email message id was not stored", { emailId: email.id, error });
  }
}

/** The message that counts for an email sent more than once is the last one. */
export const latestDeliveryId = sql`(SELECT d.id FROM email_deliveries d
  WHERE d.email_id = emails.id ORDER BY d.attempt DESC, d.id DESC LIMIT 1)`;

export function missingDeliveryTable(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause.message.includes("no such table: email_deliveries")) return true;
  }
  return false;
}

export async function listCustomerEmails(db: Db, sellerId: string, customerId: string) {
  const where = sql`${emails.sellerId} = ${sellerId} AND ${emails.customerId} = ${customerId}`;
  try {
    return await db
      .select({ email: emails, delivery: emailDeliveries })
      .from(emails)
      .leftJoin(emailDeliveries, eq(emailDeliveries.id, latestDeliveryId))
      .where(where)
      .orderBy(desc(emails.createdAt))
      .limit(200);
  } catch (error) {
    // This release also runs before its migration.
    if (!missingDeliveryTable(error)) throw error;
    const rows = await db
      .select()
      .from(emails)
      .where(where)
      .orderBy(desc(emails.createdAt))
      .limit(200);
    return rows.map((email) => ({ email, delivery: null }));
  }
}
