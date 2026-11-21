import { and, eq, exists, sql } from "drizzle-orm";
import { z } from "zod";
import { connections, customers } from "../../db/schema";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import type { Db, OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { chunks } from "../../ops/shared";
import { eddCustomerRef, selectEddSources } from "./connection";
import { normalizeEddEmail } from "./plan";
import type { EddExport } from "./source";

export type EddBuyer = {
  sourceCustomerId: string;
  email: string;
  name: string | null;
  createdOn: string | null;
};
const buyerEmail = z.email().max(254);
const javascriptTrimCharacters =
  " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

export function selectEddBuyers(
  rows: EddExport["customers"],
  selection: string[],
  mappedSources: Set<string>,
  mappedEmails: Set<string>,
) {
  if (selection.length === 0) return [];
  const buyersById = new Map<string, EddBuyer>();
  const emailCounts = new Map<string, number>();
  for (const row of rows) {
    const email = normalizeEddEmail(row.email);
    buyersById.set(row.id, {
      sourceCustomerId: row.id,
      email,
      name: row.name.trim() || null,
      createdOn: row.created_on ?? null,
    });
    emailCounts.set(email, (emailCounts.get(email) ?? 0) + 1);
  }

  const seen = new Set<string>();
  return selection.map((sourceCustomerId) => {
    if (seen.has(sourceCustomerId)) {
      throw new Refusal(
        "duplicate_buyer_selection",
        "EDD buyer selection repeats a source ID",
        422,
      );
    }
    seen.add(sourceCustomerId);
    const buyer = buyersById.get(sourceCustomerId);
    if (!buyer) {
      throw new Refusal(
        "missing_source_customer",
        "A selected EDD buyer is absent from the export",
        422,
      );
    }
    const { email } = buyer;
    if (!buyerEmail.safeParse(email).success) {
      throw new Refusal("invalid_email", "A selected EDD buyer has an invalid email", 422);
    }
    if (emailCounts.get(email) !== 1) {
      throw new Refusal(
        "duplicate_email",
        "A selected EDD buyer shares an email in the export",
        422,
      );
    }
    if (mappedSources.has(sourceCustomerId) || mappedEmails.has(email)) {
      throw new Refusal(
        "buyer_mapping_overlap",
        "EDD buyer selection overlaps an explicit customer mapping",
        422,
      );
    }
    return { sourceCustomerId, customerId: buyer };
  });
}

export async function provisionEddBuyers(
  { db, d1, auth: { sellerId } }: Pick<OpContext, "db" | "d1" | "auth">,
  {
    connectionId,
    brandId,
    storeSlug,
  }: { connectionId: string; brandId: string; storeSlug: string },
  buyers: EddBuyer[],
  at: string,
) {
  const source = selectEddSources(
    db,
    sellerId,
    and(
      eq(connections.id, connectionId),
      eq(connections.brandId, brandId),
      eq(connections.externalStoreId, storeSlug),
    ),
  );
  const today = at.slice(0, 10);
  let futureDates = 0;
  const statements = chunks(buyers, 6).flatMap((group) => {
    const insert = db
      .insert(customers)
      .values(
        group.map(({ email, name }) => ({ sellerId, email, name, createdAt: at, updatedAt: at })),
      )
      .onConflictDoUpdate({
        target: [customers.sellerId, customers.email],
        set: {
          name: sql`excluded.name`,
          updatedAt: sql`max(${customers.updatedAt}, excluded.updated_at)`,
        },
        setWhere: sql`excluded.name is not null
          and coalesce(trim(${customers.name}, ${javascriptTrimCharacters}), '') = ''`,
      })
      .toSQL();
    const provision = d1.prepare(insert.sql).bind(...insert.params);
    const dates = [];
    for (const { sourceCustomerId, email, createdOn } of group) {
      if (createdOn === null) continue;
      if (createdOn > today) {
        futureDates++;
        continue;
      }
      dates.push(sql`(${newId("xrf")}, ${sourceCustomerId}, ${email}, ${createdOn})`);
    }
    if (dates.length === 0) return [provision];
    const evidence = sql`WITH evidence(id, external_id, email, created_on) AS
      (VALUES ${sql.join(dates, sql`, `)})`;
    const targets = sql`FROM evidence e JOIN customers c
      ON c.seller_id = ${sellerId} AND c.email = e.email`;
    return [
      provision,
      statement(
        d1,
        sql`${evidence}
        INSERT INTO external_refs
          (id, seller_id, connection_id, kind, external_id, target_id, note, created_at, updated_at)
        SELECT e.id, ${sellerId}, ${connectionId}, ${eddCustomerRef}, e.external_id,
          c.id, e.created_on, ${at}, ${at}
        ${targets}
        WHERE ${exists(source)}
        ON CONFLICT (connection_id, kind, external_id) DO NOTHING`,
      ),
      statement(
        d1,
        sql`${evidence}
        SELECT count(*) AS conflicts ${targets}
        LEFT JOIN external_refs r ON r.connection_id = ${connectionId} AND r.kind = ${eddCustomerRef}
          AND r.external_id = e.external_id
        WHERE r.seller_id IS NOT ${sellerId} OR r.target_id IS NOT c.id OR r.note IS NOT e.created_on`,
      ),
    ];
  });
  const results = await d1.batch<{ conflicts: number }>(statements);
  const conflicts = results.reduce(
    (total, result) => total + (result.results[0]?.conflicts ?? 0),
    0,
  );
  return {
    ...(futureDates > 0 && { future_edd_customer_date: futureDates }),
    ...(conflicts > 0 && { edd_customer_date_conflict: conflicts }),
  };
}

export function eddBuyerCustomer(db: Db, sellerId: string, { email }: EddBuyer) {
  return db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.sellerId, sellerId), eq(customers.email, email)));
}
