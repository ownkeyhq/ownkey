import { z } from "zod";
import { Refusal } from "../../ops/registry";
import { optionalReceiptUrl } from "../receipt-url";
import { classicSubscriptionId } from "./events";

const paymentId = z.union([classicSubscriptionId, z.int().positive().transform(String)]);
const paymentList = z.object({
  success: z.literal(true),
  response: z.array(
    z.object({
      id: paymentId,
      subscription_id: paymentId,
      is_paid: z.union([z.boolean(), z.literal(0), z.literal(1)]),
      receipt_url: optionalReceiptUrl,
    }),
  ),
});

export async function classicPaymentReceipt(
  fetcher: typeof fetch,
  connection: { mode: "sandbox" | "live"; externalStoreId: string | null },
  apiKey: string,
  subscription: string,
  payment: string,
) {
  if (!connection.externalStoreId) return null;
  const host = connection.mode === "sandbox" ? "sandbox-vendors.paddle.com" : "vendors.paddle.com";
  const response = await fetcher(`https://${host}/api/2.0/subscription/payments`, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({
      vendor_id: connection.externalStoreId,
      vendor_auth_code: apiKey,
      subscription_id: subscription,
      is_paid: "1",
    }),
  });
  const list = paymentList.safeParse(response.ok ? await response.json().catch(() => null) : null);
  if (!list.success) {
    throw new Refusal("provider_error", "Paddle could not provide a receipt. Try again.", 502);
  }
  const match = list.data.response.find(
    (row) => row.is_paid && row.subscription_id === subscription && row.id === payment,
  );
  return match?.receipt_url ? { url: match.receipt_url } : null;
}
