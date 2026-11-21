import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { customers } from "../../db/schema";
import type { Db } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { chunks } from "../../ops/shared";
import { normalizeEddEmail } from "./plan";
import type { EddExport } from "./source";

export type EddBuyer = { email: string; name: string | null };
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
    buyersById.set(row.id, { email, name: row.name.trim() || null });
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

export async function provisionEddBuyers(db: Db, sellerId: string, buyers: EddBuyer[], at: string) {
  const inserts = chunks(buyers, 6).map((group) =>
    db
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
      }),
  );
  const [first, ...rest] = inserts;
  if (first) await db.batch([first, ...rest]);
}

export function eddBuyerCustomer(db: Db, sellerId: string, { email }: EddBuyer) {
  return db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.sellerId, sellerId), eq(customers.email, email)));
}
