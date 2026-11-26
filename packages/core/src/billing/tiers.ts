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

export const hostedTiers: Record<
  HostedTierId,
  { name: string; licenses: number; storageGb: number }
> = {
  start: { name: "Start", licenses: 500, storageGb: 25 },
  indie: { name: "Indie", licenses: 1_000, storageGb: 50 },
  grow: { name: "Grow", licenses: 2_500, storageGb: 100 },
  studio: { name: "Studio", licenses: 5_000, storageGb: 150 },
  pro: { name: "Pro", licenses: 10_000, storageGb: 250 },
  business: { name: "Business", licenses: 25_000, storageGb: 400 },
  scale: { name: "Scale", licenses: 50_000, storageGb: 600 },
  scale_100k: { name: "Scale 100K", licenses: 100_000, storageGb: 1_000 },
};

export function licenseTier(validLicenses: number): HostedTierId | "custom" {
  return hostedTierIds.find((id) => validLicenses <= hostedTiers[id].licenses) ?? "custom";
}

export function monthlyDownloadThreshold(id: HostedTierId): number {
  return Math.max(100_000, 100 * hostedTiers[id].licenses);
}
