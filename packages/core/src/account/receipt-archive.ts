import { getTableName, sql } from "drizzle-orm";
import { externalRefs, payments } from "../db/schema";
import { signDownload, verifyDownload } from "../downloads/token";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";

export function receiptArchiveKey(paymentId: string): string {
  return `receipts/${paymentId}.pdf`;
}

export const receiptArchiveRefKind = "payment-receipt";
export const receiptDeletedRefKind = "payment-receipt-deleted";

function hasPaymentRef(kind: string) {
  const payment = sql.identifier(getTableName(payments));
  return sql<boolean>`exists (
    SELECT 1 FROM ${externalRefs}
    WHERE ${externalRefs.connectionId} = ${payment}.${sql.identifier(payments.connectionId.name)}
      AND ${externalRefs.sellerId} = ${payment}.${sql.identifier(payments.sellerId.name)}
      AND ${externalRefs.kind} = ${kind}
      AND ${externalRefs.targetId} = ${payment}.${sql.identifier(payments.id.name)}
  )`.mapWith(Boolean);
}

export function hasArchivedReceipt() {
  return hasPaymentRef(receiptArchiveRefKind);
}

export function hasDeletedReceipt() {
  return hasPaymentRef(receiptDeletedRefKind);
}

export async function archivedReceiptLink(ctx: OpContext, paymentId: string) {
  if (!(await ctx.files.head(receiptArchiveKey(paymentId)))) return null;
  const token = await signDownload(`receipt:${ctx.secrets.downloadHmacKey}`, {
    assetId: paymentId,
    licenseId: null,
    expiresAt: Math.floor(ctx.now().getTime() / 1000) + 600,
  });
  return { url: `${ctx.apiOrigin}/download/receipt/${token}` };
}

export async function readArchivedReceipt(
  files: R2Bucket,
  secret: string,
  token: string,
  now: Date,
) {
  const verdict = await verifyDownload(
    `receipt:${secret}`,
    token,
    Math.floor(now.getTime() / 1000),
  );
  if (!verdict.ok) throw new Refusal("forbidden", "This receipt link is not valid", 403);
  const object = await files.get(receiptArchiveKey(verdict.claim.assetId));
  if (!object) throw new Refusal("not_found", "No receipt is available for this payment", 404);
  return object;
}
