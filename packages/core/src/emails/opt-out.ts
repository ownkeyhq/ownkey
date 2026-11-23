import { z } from "zod";
import { fromBase64Url, toBase64Url } from "../encoding";
import type { OpContext } from "../ops/context";
import { defineOp, Refusal } from "../ops/registry";

const encode = new TextEncoder();

function claim(licenseId: string, customerId: string) {
  return encode.encode(`renewal-reminders:${licenseId}:${customerId}`);
}

function key(ctx: OpContext, usage: "sign" | "verify") {
  return crypto.subtle.importKey(
    "raw",
    encode.encode(ctx.secrets.downloadHmacKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

export async function reminderOptOutUrl(ctx: OpContext, licenseId: string, customerId: string) {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await key(ctx, "sign"),
    claim(licenseId, customerId),
  );
  const url = new URL("/app/reminders/stop", ctx.apiOrigin);
  url.search = new URLSearchParams({
    license: licenseId,
    customer: customerId,
    signature: toBase64Url(signature),
  }).toString();
  return url.href;
}

export async function hasReminderOptOut(d1: D1Database) {
  return (
    (await d1
      .prepare("SELECT 1 FROM pragma_table_info('licenses') WHERE name = 'reminders_opted_out_at'")
      .first()) !== null
  );
}

export const stopReminders = defineOp({
  name: "reminders.stop",
  summary: "Stop renewal reminders for a license using the signed link from its email",
  scope: "public",
  mcp: false,
  http: { method: "POST", path: "/app/reminders/stop", body: false },
  input: z.object({
    license: z.string().regex(/^lic_[a-z0-9]{1,40}$/),
    customer: z.string().regex(/^cus_[a-z0-9]{1,40}$/),
    signature: z.string().length(43),
  }),
  output: z.object({ message: z.string() }),
  async handler(ctx, { license, customer, signature }) {
    const mac = fromBase64Url(signature);
    if (
      !mac ||
      !(await crypto.subtle.verify("HMAC", await key(ctx, "verify"), mac, claim(license, customer)))
    ) {
      throw new Refusal("invalid_signature", "This reminder link is invalid", 403);
    }
    if (!(await hasReminderOptOut(ctx.d1))) {
      throw new Refusal("temporarily_unavailable", "Try this reminder link again later", 503);
    }
    await ctx.d1
      .prepare(
        `UPDATE licenses SET reminders_opted_out_at = ?
       WHERE id = ? AND customer_id = ? AND reminders_opted_out_at IS NULL`,
      )
      .bind(ctx.now().toISOString(), license, customer)
      .run();
    return { message: "Reminders are off for this license." };
  },
});
