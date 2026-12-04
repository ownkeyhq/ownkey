import { z } from "zod";
import type { ConnectionRow } from "../../db/schema";
import { Refusal } from "../../ops/registry";
import { receiptUrl } from "../receipt-url";
import type { LemonSqueezy } from "./client";

const invoiceLink = z.object({
  meta: z.object({ urls: z.object({ download_invoice: receiptUrl }) }),
});

const receiptSource = z.object({
  data: z.object({
    id: z.string(),
    type: z.enum(["orders", "subscription-invoices"]),
    attributes: z.object({
      store_id: z.number(),
      test_mode: z.boolean(),
      urls: z.object({ invoice_url: receiptUrl.nullish() }).optional(),
    }),
  }),
});

const maxReceiptBytes = 5 * 1024 * 1024;
const unavailable = () =>
  new Refusal("receipt_pdf_unavailable", "Lemon Squeezy did not return a receipt PDF", 502);

export async function receiptPdf(
  fetcher: typeof fetch,
  client: LemonSqueezy,
  connection: ConnectionRow,
  externalPaymentId: string,
): Promise<ArrayBuffer> {
  const isInvoice = externalPaymentId.startsWith("invoice:");
  const id = isInvoice ? externalPaymentId.slice("invoice:".length) : externalPaymentId;
  const type = isInvoice ? "subscription-invoices" : "orders";
  if (!/^\d+$/.test(id)) throw unavailable();
  const source = receiptSource.safeParse(await client.get<unknown>(`/v1/${type}/${id}`));
  if (!source.success) throw unavailable();
  const { data } = source.data;
  if (
    data.id !== id ||
    data.type !== type ||
    String(data.attributes.store_id) !== connection.externalStoreId ||
    data.attributes.test_mode !== (connection.mode === "sandbox")
  ) {
    throw unavailable();
  }

  const link = isInvoice
    ? data.attributes.urls?.invoice_url
    : invoiceLink.safeParse(await client.orderInvoice(id)).data?.meta.urls.download_invoice;
  if (!link || new URL(link).origin !== "https://app.lemonsqueezy.com") throw unavailable();
  const response = await fetcher(link, {
    headers: { Accept: "application/pdf" },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw unavailable();
  }

  let bytes = 0;
  const bounded = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maxReceiptBytes) throw unavailable();
        controller.enqueue(chunk);
      },
    }),
  );
  const pdf = await new Response(bounded).arrayBuffer();
  if (new TextDecoder().decode(pdf.slice(0, 5)) !== "%PDF-") throw unavailable();
  return pdf;
}
