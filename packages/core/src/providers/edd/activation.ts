import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { connections } from "../../db/schema";
import { sha256Hex } from "../../encoding";
import { newId } from "../../ids";
import { statement } from "../../licenses/ledger";
import { keepsOffSpans, withOffSpan } from "../../licenses/off-spans";
import type { OpContext } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { id, slug } from "../../ops/shared";
import { eddLicenseRef, selectEddSources } from "./connection";
import { projectSite } from "./plan";

const sourceId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const utc = z.iso.datetime({ precision: 3 });
const activationObservationRef = "edd-activation-observation";

export const eddActivationInput = z.strictObject({
  source: id("EDD source"),
  brand: id("brand"),
  store_slug: slug,
  source_license: sourceId,
  license: id("license"),
  product: id("product"),
  source_site: sourceId,
  expected: z
    .strictObject({ id: id("activation"), updated_at: utc, deactivated_at: utc.nullable() })
    .nullable(),
  observed: z.strictObject({
    site_url: z.string().trim().min(1).max(500),
    active: z.boolean(),
    at: utc,
  }),
});

export async function reconcileEddActivation(
  { db, d1, auth: { sellerId }, now }: OpContext,
  input: z.output<typeof eddActivationInput>,
) {
  const { expected, observed } = input;
  const at = observed.at;
  const site = projectSite(observed.site_url);
  if (!site || /[?#]/.test(site.siteUrl) || at > now().toISOString()) {
    throw new Refusal("invalid_input", "The EDD site observation has an invalid URL or time", 400);
  }
  if (expected && (at <= expected.updated_at || at <= (expected.deactivated_at ?? ""))) {
    throw new Refusal("conflict", "The EDD site observation is stale", 409);
  }
  if (expected && observed.active === (expected.deactivated_at === null)) {
    throw new Refusal(
      "invalid_input",
      "The EDD site observation must change the expected state",
      400,
    );
  }

  const instanceId = `edd-${input.source_site}`;
  const deactivatedAt = observed.active ? null : at;
  const observationHash = await sha256Hex(JSON.stringify(input));
  const source = selectEddSources(
    db,
    sellerId,
    and(
      eq(connections.id, input.source),
      eq(connections.brandId, input.brand),
      eq(connections.externalStoreId, input.store_slug),
    ),
  );
  const receipt = sql`r.connection_id = ${input.source}
    AND r.kind = ${activationObservationRef} AND r.external_id = ${input.source_site}`;
  const eligible = sql`EXISTS (
    SELECT 1 FROM licenses l
    JOIN products p ON p.id = l.product_id AND p.seller_id = l.seller_id AND p.brand_id = ${input.brand}
    JOIN plans plan ON plan.id = l.plan_id AND plan.product_id = p.id AND plan.seller_id = l.seller_id
    JOIN plan_grants g ON g.plan_id = plan.id AND g.product_id = p.id AND g.seller_id = l.seller_id
    JOIN external_refs r ON r.connection_id = ${input.source} AND r.kind = ${eddLicenseRef}
      AND r.external_id = ${input.source_license} AND r.target_id = l.id AND r.seller_id = l.seller_id
    WHERE l.id = ${input.license} AND l.seller_id = ${sellerId} AND l.product_id = ${input.product}
      AND l.source = 'edd' AND l.external_license_id = ${input.source_license} AND r.created_at < ${at}
      AND EXISTS (SELECT 1 FROM (${source}))
  ) AND NOT EXISTS (
    SELECT 1 FROM external_refs other
    WHERE other.connection_id = ${input.source} AND other.kind = ${eddLicenseRef}
      AND other.external_id <> ${input.source_license} AND (
        other.target_id = ${input.license} OR EXISTS (
          SELECT 1 FROM activations a WHERE a.license_id = other.target_id AND a.instance_id = ${instanceId}
        )
      )
  ) AND NOT EXISTS (
    SELECT 1 FROM external_refs r WHERE ${receipt} AND (
      r.seller_id <> ${sellerId} OR NOT EXISTS (
        SELECT 1 FROM activations a WHERE a.id = r.target_id AND a.seller_id = ${sellerId}
          AND a.license_id = ${input.license} AND a.product_id = ${input.product}
          AND a.instance_id = ${instanceId}
      )
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM activations a WHERE a.license_id = ${input.license} AND a.product_id = ${input.product}
      AND a.site_url_normalized = ${site.normalized} AND a.deactivated_at IS NULL
      AND a.instance_id <> ${instanceId}
  )`;
  const instance = sql`license_id = ${input.license} AND instance_id = ${instanceId}`;
  const identity = sql`${instance} AND seller_id = ${sellerId} AND product_id = ${input.product}
    AND site_url_normalized = ${site.normalized} AND kind = ${site.kind} AND fingerprint_hash IS NULL`;
  const spans =
    observed.active && (await keepsOffSpans(d1))
      ? sql`inactive_spans = ${withOffSpan(sql`inactive_spans`, sql`deactivated_at`, at, sql`first_seen_at`)},`
      : sql``;
  const write = expected
    ? sql`UPDATE activations SET ${spans} site_url = ${site.siteUrl}, deactivated_at = ${deactivatedAt},
        last_seen_at = ${at}, updated_at = ${at}
      WHERE ${identity} AND id = ${expected.id} AND updated_at = ${expected.updated_at}
        AND deactivated_at IS ${expected.deactivated_at} AND last_seen_at < ${at} AND first_seen_at < ${at}
        AND ${eligible}`
    : sql`INSERT INTO activations (id, seller_id, license_id, product_id, instance_id, site_url,
        site_url_normalized, kind, first_seen_at, last_seen_at, deactivated_at, created_at, updated_at)
      SELECT ${newId("act")}, ${sellerId}, ${input.license}, ${input.product}, ${instanceId},
        ${site.siteUrl}, ${site.normalized}, ${site.kind}, ${at}, ${at}, ${deactivatedAt}, ${at}, ${at}
      WHERE NOT EXISTS (SELECT 1 FROM activations WHERE ${instance}) AND ${eligible}`;
  const replayIdentity = expected
    ? sql`id = ${expected.id}`
    : sql`first_seen_at = ${at} AND created_at = ${at}`;
  const [changed, , matched] = await d1.batch<{ matched: number }>([
    statement(d1, write),
    statement(
      d1,
      sql`INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id,
          target_id, note, created_at, updated_at)
        SELECT ${newId("xrf")}, ${sellerId}, ${input.source}, ${activationObservationRef},
          ${input.source_site}, id, ${observationHash}, ${at}, ${at}
        FROM activations WHERE ${identity} AND changes() = 1
        ON CONFLICT (connection_id, kind, external_id) DO UPDATE SET
          note = excluded.note, updated_at = excluded.updated_at`,
    ),
    statement(
      d1,
      sql`SELECT 1 AS matched FROM activations WHERE ${identity} AND ${replayIdentity} AND ${eligible}
        AND site_url = ${site.siteUrl}
        AND updated_at = ${at} AND last_seen_at = ${at} AND deactivated_at IS ${deactivatedAt}
        AND EXISTS (
          SELECT 1 FROM external_refs r WHERE ${receipt} AND r.target_id = activations.id
            AND r.seller_id = ${sellerId} AND r.note = ${observationHash}
        )`,
    ),
  ]);
  if (!matched?.results[0]) {
    throw new Refusal("conflict", "The EDD activation no longer matches the cutover evidence", 409);
  }
  return { outcome: changed?.meta.changes === 1 ? ("applied" as const) : ("replayed" as const) };
}
