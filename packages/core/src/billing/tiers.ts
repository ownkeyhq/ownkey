import { sql } from "drizzle-orm";

export const hostedTierIds = [
  "start",
  "indie",
  "grow",
  "studio",
  "pro",
  "business",
  "scale",
  "scale_100k",
] as const;

export type HostedTierId = (typeof hostedTierIds)[number];

export const hostedTiers: Record<HostedTierId, { licenses: number; storageGb: number }> = {
  start: { licenses: 500, storageGb: 25 },
  indie: { licenses: 1_000, storageGb: 50 },
  grow: { licenses: 2_500, storageGb: 100 },
  studio: { licenses: 5_000, storageGb: 150 },
  pro: { licenses: 10_000, storageGb: 250 },
  business: { licenses: 25_000, storageGb: 400 },
  scale: { licenses: 50_000, storageGb: 600 },
  scale_100k: { licenses: 100_000, storageGb: 1_000 },
};

export function licenseTier(validLicenses: number): HostedTierId | "custom" {
  return hostedTierIds.find((id) => validLicenses <= hostedTiers[id].licenses) ?? "custom";
}

export function monthlyDownloadThreshold(id: HostedTierId): number {
  return Math.max(100_000, 100 * hostedTiers[id].licenses);
}

export const hostedTierList = sql.raw(hostedTierIds.map((id) => `'${id}'`).join(", "));

export function hostedTierCase(value: (id: HostedTierId) => number) {
  return sql.raw(hostedTierIds.map((id) => `WHEN '${id}' THEN ${value(id)}`).join(" "));
}
