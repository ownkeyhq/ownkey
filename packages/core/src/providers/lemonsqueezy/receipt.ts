import { z } from "zod";
import type { ConnectionRow } from "../../db/schema";
import { Refusal } from "../../ops/registry";
import { receiptUrl } from "../receipt-url";
import type { LemonSqueezy } from "./client";

const source = z.object({
  data: z.object({
    id: z.string(),
    type: z.enum(["orders", "subscription-invoices"]),
    attributes: z.object({
      store_id: z.number(),
      test_mode: z.boolean(),
      order_number: z.int().positive().optional(),
      total_formatted: z.string().min(1).optional(),
      urls: z.object({
        receipt: receiptUrl.nullish(),
        invoice_url: receiptUrl.nullish(),
      }),
    }),
  }),
});

export async function receiptPage(
  client: LemonSqueezy,
  connection: ConnectionRow,
  externalPaymentId: string,
): Promise<{ url: string; kind: "order" | "invoice"; text: string }> {
  const unavailable = () =>
    new Refusal("receipt_page_unavailable", "Lemon Squeezy did not return a receipt page", 502);
  const isInvoice = externalPaymentId.startsWith("invoice:");
  const id = isInvoice ? externalPaymentId.slice("invoice:".length) : externalPaymentId;
  const type = isInvoice ? "subscription-invoices" : "orders";
  if (!/^\d+$/.test(id)) throw unavailable();
  const response = source.safeParse(await client.get<unknown>(`/v1/${type}/${id}`));
  if (!response.success) throw unavailable();
  const { data } = response.data;
  if (
    data.id !== id ||
    data.type !== type ||
    String(data.attributes.store_id) !== connection.externalStoreId ||
    data.attributes.test_mode !== (connection.mode === "sandbox")
  ) {
    throw unavailable();
  }

  const { urls, order_number, total_formatted } = data.attributes;
  const url = isInvoice ? urls.invoice_url : urls.receipt;
  const text = isInvoice ? total_formatted : order_number?.toString();
  if (!url || !text) throw unavailable();
  const parsed = new URL(url);
  if (
    parsed.origin !== "https://app.lemonsqueezy.com" ||
    parsed.username ||
    parsed.password ||
    !parsed.pathname.startsWith("/my-orders/") ||
    (isInvoice && !parsed.pathname.includes("/subscription-invoice/"))
  ) {
    throw unavailable();
  }
  return { url, kind: isInvoice ? "invoice" : "order", text };
}
