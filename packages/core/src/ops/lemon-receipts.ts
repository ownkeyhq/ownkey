import { and, asc, eq, gt, inArray, not } from "drizzle-orm";
import { z } from "zod";
import {
  hasArchivedReceipt,
  hasDeletedReceipt,
  receiptArchiveKey,
  receiptArchiveRefKind,
  receiptDeletedRefKind,
} from "../account/receipt-archive";
import { connectionColumns, connections, externalRefs, payments } from "../db/schema";
import { newId } from "../ids";
import { adapterFor } from "../providers/adapter";
import type { OpContext } from "./context";
import { findCustomer } from "./customers";
import { defineOp, Refusal, type Upload } from "./registry";
import { chunks, id } from "./shared";

const pageSize = 10;
const maxPdfBytes = 5 * 1024 * 1024;
const pageSchema = z.object({
  url: z.string().url(),
  kind: z.enum(["order", "invoice"]),
  text: z.string(),
});

async function archiveConnection(ctx: OpContext, connectionId: string) {
  const [connection] = await ctx.db
    .select(connectionColumns)
    .from(connections)
    .where(
      and(
        eq(connections.id, connectionId),
        eq(connections.sellerId, ctx.auth.sellerId),
        ctx.providerMode ? eq(connections.mode, ctx.providerMode) : undefined,
      ),
    );
  const receiptPage = connection && adapterFor(connection).receiptArchive;
  if (!connection || !receiptPage) {
    throw new Refusal("not_found", "No Lemon Squeezy connection", 404);
  }
  return { connection, receiptPage };
}

export const lemonReceiptsListOp = defineOp({
  name: "lemonReceipts.list",
  summary: "Find missing receipt copies and optionally retrieve their Lemon Squeezy pages.",
  scope: "admin",
  input: z.object({
    connection: id("connection"),
    after: id("payment").optional(),
    include_sources: z.boolean().default(false),
  }),
  output: z.object({
    checked: z.int().nonnegative(),
    already_copied: z.int().nonnegative(),
    missing: z.array(z.object({ payment: id("payment"), source: pageSchema.nullable() })),
    failed: z.array(z.object({ payment: id("payment"), code: z.string() })),
    next_after: id("payment").nullable(),
  }),
  http: { method: "POST", path: "/v1/connections/{connection}/lemon-receipts/scan" },
  handler: async (ctx, input) => {
    const { connection, receiptPage } = await archiveConnection(ctx, input.connection);
    const rows = await ctx.db
      .select({
        id: payments.id,
        externalPaymentId: payments.externalPaymentId,
        archived: hasArchivedReceipt(),
      })
      .from(payments)
      .where(
        and(
          eq(payments.sellerId, ctx.auth.sellerId),
          eq(payments.connectionId, connection.id),
          not(hasDeletedReceipt()),
          input.after ? gt(payments.id, input.after) : undefined,
        ),
      )
      .orderBy(asc(payments.id))
      .limit(pageSize + 1);
    const page = rows.slice(0, pageSize);
    const missing: { payment: string; source: z.infer<typeof pageSchema> | null }[] = [];
    const failed: { payment: string; code: string }[] = [];
    let alreadyCopied = 0;
    for (const payment of page) {
      const current = await ctx.files.head(receiptArchiveKey(payment.id)).catch(() => undefined);
      if (current === undefined) {
        failed.push({ payment: payment.id, code: "storage_error" });
      } else if (current && payment.archived) {
        alreadyCopied++;
      } else {
        try {
          const source =
            input.include_sources && !current
              ? await receiptPage(ctx, connection, payment.externalPaymentId)
              : null;
          missing.push({ payment: payment.id, source });
        } catch (error) {
          failed.push({
            payment: payment.id,
            code: error instanceof Refusal ? error.code : "provider_error",
          });
        }
      }
    }
    return {
      checked: page.length,
      already_copied: alreadyCopied,
      missing,
      failed,
      next_after: rows.length > pageSize ? (page.at(-1)?.id ?? null) : null,
    };
  },
});

async function readReceiptPdf(upload: Upload | null) {
  const invalid = () => new Refusal("invalid_receipt_pdf", "A receipt PDF is required", 400);
  if (!upload || upload.length < 5) throw invalid();
  if (upload.length > maxPdfBytes) {
    throw new Refusal("too_large", "The receipt PDF is over 5 MiB", 413);
  }
  const bytes = new Uint8Array(upload.length);
  const reader = upload.stream.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > bytes.length) throw invalid();
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (offset !== bytes.length || new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") {
    throw invalid();
  }
  return bytes;
}

export const lemonReceiptsUploadOp = defineOp({
  name: "lemonReceipts.upload",
  summary:
    "Store a Lemon Squeezy receipt PDF up to 5 MiB without replacing an earlier copy. An empty upload repairs the reference to an existing PDF.",
  upload: true,
  scope: "admin",
  input: z.object({
    connection: id("connection"),
    payment: id("payment"),
  }),
  output: z.object({ copied: z.boolean() }),
  http: { method: "PUT", path: "/v1/connections/{connection}/lemon-receipts/{payment}" },
  handler: async (ctx, input, upload) => {
    const { connection } = await archiveConnection(ctx, input.connection);
    const [payment] = await ctx.db
      .select({ id: payments.id, archived: hasArchivedReceipt(), deleted: hasDeletedReceipt() })
      .from(payments)
      .where(
        and(
          eq(payments.id, input.payment),
          eq(payments.sellerId, ctx.auth.sellerId),
          eq(payments.connectionId, connection.id),
        ),
      );
    if (!payment) throw new Refusal("not_found", "No payment on this connection", 404);
    if (payment.deleted) {
      throw new Refusal("receipt_deleted", "This receipt copy was deleted on request", 409);
    }

    const key = receiptArchiveKey(payment.id);
    const storageError = (cause: unknown): never => {
      throw new Refusal("storage_error", "Could not store the receipt archive", 503, { cause });
    };
    const current = await ctx.files.head(key).catch(storageError);

    let copied = false;
    if (!current) {
      const pdf = await readReceiptPdf(upload);
      const stored = await ctx.files
        .put(key, pdf, {
          onlyIf: { etagDoesNotMatch: "*" },
          httpMetadata: { contentType: "application/pdf" },
        })
        .catch(storageError);
      copied = stored !== null;
    }

    if (!payment.archived) {
      await ctx.db
        .insert(externalRefs)
        .values({
          id: newId("xrf"),
          sellerId: connection.sellerId,
          connectionId: connection.id,
          kind: receiptArchiveRefKind,
          externalId: key,
          targetId: payment.id,
        })
        .onConflictDoNothing({
          target: [externalRefs.connectionId, externalRefs.kind, externalRefs.externalId],
        })
        .run()
        .catch(storageError);
    }
    return { copied };
  },
});

export const lemonReceiptsDeleteOp = defineOp({
  name: "lemonReceipts.delete",
  summary:
    "Delete a customer's copied Lemon Squeezy receipts on their request and keep later copy runs from storing them again.",
  scope: "admin",
  input: z.object({ customer: id("customer") }),
  output: z.object({ deleted: z.int().nonnegative() }),
  http: { method: "DELETE", path: "/v1/customers/{customer}/lemon-receipts" },
  handler: async (ctx, input) => {
    const customer = await findCustomer(ctx, input.customer);
    const rows = await ctx.db
      .select({ id: payments.id, archived: hasArchivedReceipt(), connection: connectionColumns })
      .from(payments)
      .innerJoin(
        connections,
        and(eq(connections.id, payments.connectionId), eq(connections.sellerId, payments.sellerId)),
      )
      .where(
        and(
          eq(payments.sellerId, ctx.auth.sellerId),
          eq(payments.customerId, customer.id),
          ctx.providerMode ? eq(connections.mode, ctx.providerMode) : undefined,
        ),
      );
    const targets = rows.filter((row) => adapterFor(row.connection).receiptArchive);
    if (targets.length === 0) return { deleted: 0 };

    const storageError = (cause: unknown): never => {
      throw new Refusal("storage_error", "Could not delete the receipt archive", 503, { cause });
    };
    // Record the deletion before removing the files so a copy run in progress cannot store them again.
    for (const { id: paymentId, connection } of targets) {
      await ctx.db
        .insert(externalRefs)
        .values({
          id: newId("xrf"),
          sellerId: connection.sellerId,
          connectionId: connection.id,
          kind: receiptDeletedRefKind,
          externalId: receiptArchiveKey(paymentId),
          targetId: paymentId,
        })
        .onConflictDoNothing({
          target: [externalRefs.connectionId, externalRefs.kind, externalRefs.externalId],
        })
        .run();
    }
    const ids = targets.map((row) => row.id);
    await ctx.files.delete(ids.map(receiptArchiveKey)).catch(storageError);
    for (const part of chunks(ids, 1)) {
      await ctx.db
        .delete(externalRefs)
        .where(
          and(
            eq(externalRefs.sellerId, ctx.auth.sellerId),
            eq(externalRefs.kind, receiptArchiveRefKind),
            inArray(externalRefs.targetId, part),
          ),
        );
    }
    return { deleted: targets.filter((row) => row.archived).length };
  },
});
