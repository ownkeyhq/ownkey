import { signDownload, verifyDownload } from "../downloads/token";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";

export function receiptArchiveKey(paymentId: string): string {
  return `receipts/${paymentId}.pdf`;
}

export async function existingArchivedReceipts(files: R2Bucket, paymentIds: string[]) {
  const found = new Set<string>();
  const parallelHeads = 6;
  for (let start = 0; start < paymentIds.length; start += parallelHeads) {
    await Promise.allSettled(
      paymentIds.slice(start, start + parallelHeads).map(async (paymentId) => {
        if (await files.head(receiptArchiveKey(paymentId))) found.add(paymentId);
      }),
    );
  }
  return found;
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
