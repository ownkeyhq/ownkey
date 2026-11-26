export const taxOrderRef = "paddle-classic-tax-order";

import { sql } from "drizzle-orm";

export const initialOrderRef = "paddle-classic-initial-payment";
export const renewalOrderRef = "paddle-classic-renewal-order";
export const renewalPaymentRef = "paddle-classic-renewal-payment";
export const confirmedRenewalRef = "paddle-classic-confirmed-renewal";
export const oneOffOrderRef = "paddle-classic-one-off-order";
export const oneOffReceiptRef = "paddle-classic-one-off-receipt";

export function hasOneOffOrder(connectionId: string, orderId: string, paymentId?: string) {
  return sql`EXISTS (
    SELECT 1 FROM external_refs WHERE kind = ${oneOffOrderRef}
      AND ((connection_id = ${connectionId} AND external_id = ${orderId})
        ${paymentId === undefined ? sql`` : sql`OR target_id = ${paymentId}`})
  )`;
}
