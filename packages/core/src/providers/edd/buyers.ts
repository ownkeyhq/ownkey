import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { customers } from "../../db/schema";
import type { Db } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { chunks } from "../../ops/shared";
import { normalizeEddEmail } from "./plan";
import type { EddExport } from "./source";

export type EddBuyer = { email: string };
const buyerEmail = z.email().max(254);

export function selectEddBuyers(
  rows: EddExport["customers"],
  selection: string[],
  mappedSources: Set<string>,
  mappedEmails: Set<string>,
) {
  if (selection.length === 0) return [];
  const emailsById = new Map<string, string>();
  const emailCounts = new Map<string, number>();
  for (const row of rows) {
    const email = normalizeEddEmail(row.email);
    emailsById.set(row.id, email);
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
    const email = emailsById.get(sourceCustomerId);
    if (email === undefined) {
      throw new Refusal(
        "missing_source_customer",
        "A selected EDD buyer is absent from the export",
        422,
      );
    }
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
    return { sourceCustomerId, customerId: { email } };
  });
}

export async function provisionEddBuyers(db: Db, sellerId: string, buyers: EddBuyer[], at: string) {
  const inserts = chunks(buyers, 5).map((group) =>
    db
      .insert(customers)
      .values(group.map(({ email }) => ({ sellerId, email, createdAt: at, updatedAt: at })))
      .onConflictDoNothing({ target: [customers.sellerId, customers.email] }),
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
