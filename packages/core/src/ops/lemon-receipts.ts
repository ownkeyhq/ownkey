import { and, asc, eq, gt } from "drizzle-orm";
import { z } from "zod";
import {
  hasArchivedReceipt,
  receiptArchiveKey,
  receiptArchiveRefKind,
} from "../account/receipt-archive";
import { connectionColumns, connections, externalRefs, payments } from "../db/schema";
import { newId } from "../ids";
import { adapterFor } from "../providers/adapter";
import { defineOp, Refusal } from "./registry";
import { id } from "./shared";

const pageSize = 10;

export const lemonReceiptsOp = defineOp({
  name: "lemonReceipts.copy",
  summary: "Copy a page of Lemon Squeezy receipts into private storage, or preview missing copies.",
  scope: "admin",
  input: z.object({
    connection: id("connection"),
    after: id("payment").optional(),
    dry_run: z.boolean().default(true),
  }),
  output: z.object({
    dry_run: z.boolean(),
    checked: z.int().nonnegative(),
    already_copied: z.int().nonnegative(),
    copied: z.int().nonnegative(),
    missing: z.int().nonnegative(),
    failed: z.array(z.object({ payment: id("payment"), code: z.string() })),
    next_after: id("payment").nullable(),
  }),
  http: { method: "POST", path: "/v1/connections/{connection}/lemon-receipts" },
  handler: async (ctx, input) => {
    const [connection] = await ctx.db
      .select(connectionColumns)
      .from(connections)
      .where(
        and(eq(connections.id, input.connection), eq(connections.sellerId, ctx.auth.sellerId)),
      );
    const fetchReceipt = connection && adapterFor(connection).receiptArchive;
    if (!connection || !fetchReceipt) {
      throw new Refusal("not_found", "No Lemon Squeezy connection", 404);
    }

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
          input.after ? gt(payments.id, input.after) : undefined,
        ),
      )
      .orderBy(asc(payments.id))
      .limit(pageSize + 1);
    const page = rows.slice(0, pageSize);
    let alreadyCopied = 0;
    let copied = 0;
    let missing = 0;
    const failed: { payment: string; code: string }[] = [];
    for (const payment of page) {
      const key = receiptArchiveKey(payment.id);
      const current = await ctx.files.head(key).catch(() => undefined);
      if (current === undefined) {
        failed.push({ payment: payment.id, code: "storage_error" });
        continue;
      }
      if (current && payment.archived) {
        alreadyCopied++;
        continue;
      }
      if (input.dry_run) {
        missing++;
        continue;
      }
      let copiedNow = false;
      if (!current) {
        let pdf: ArrayBuffer;
        try {
          pdf = await fetchReceipt(ctx, connection, payment.externalPaymentId);
        } catch (error) {
          failed.push({
            payment: payment.id,
            code: error instanceof Refusal ? error.code : "provider_error",
          });
          continue;
        }
        const stored = await ctx.files
          .put(key, pdf, {
            onlyIf: { etagDoesNotMatch: "*" },
            httpMetadata: { contentType: "application/pdf" },
          })
          .catch(() => undefined);
        if (stored === undefined) {
          failed.push({ payment: payment.id, code: "storage_error" });
          continue;
        }
        copiedNow = stored !== null;
      }
      if (!payment.archived) {
        const registered = await ctx.db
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
          .catch(() => null);
        if (!registered) {
          failed.push({ payment: payment.id, code: "storage_error" });
          continue;
        }
      }
      if (copiedNow) copied++;
      else alreadyCopied++;
    }
    return {
      dry_run: input.dry_run,
      checked: page.length,
      already_copied: alreadyCopied,
      copied,
      missing,
      failed,
      next_after: rows.length > pageSize ? (page.at(-1)?.id ?? null) : null,
    };
  },
});
