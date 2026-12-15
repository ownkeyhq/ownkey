import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { connections, externalRefs, payments } from "../db/schema";
import {
  initialOrderRef,
  oneOffOrderRef,
  renewalOrderRef,
  taxOrderRef,
} from "./paddle-classic/refs";

export const paymentProviderName = z.enum([
  "lemonsqueezy",
  "polar",
  "paddle_classic",
  "paddle_billing",
  "stripe",
  "edd",
]);

export const importedPaddleOrder = and(
  eq(connections.provider, "edd"),
  eq(
    externalRefs.id,
    sql`(
    SELECT ref.id
    FROM external_refs ref
    JOIN connections paddle ON paddle.id = ref.connection_id
    WHERE ref.seller_id = ${payments.sellerId}
      AND ref.target_id = ${payments.id}
      AND ref.kind IN (${initialOrderRef}, ${oneOffOrderRef}, ${renewalOrderRef}, ${taxOrderRef})
      AND paddle.seller_id = ${payments.sellerId}
      AND paddle.provider = 'paddle_classic'
    ORDER BY ref.kind = ${taxOrderRef}, ref.id
    LIMIT 1
  )`,
  ),
);

export const paymentProvider = sql<string>`CASE WHEN ${externalRefs.id} IS NOT NULL
  THEN 'paddle_classic' ELSE ${connections.provider} END`;

export const paymentProviderColumns = {
  provider: paymentProvider,
  paddleConnectionId: externalRefs.connectionId,
  paddleOrderId: externalRefs.externalId,
};
