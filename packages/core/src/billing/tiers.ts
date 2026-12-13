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
export type HostedBillingInterval = "month" | "year";

export const hostedTiers: Record<
  HostedTierId,
  { name: string; licenses: number; storageGb: number; monthlyPrice: number }
> = {
  start: { name: "Start", licenses: 500, storageGb: 25, monthlyPrice: 900 },
  indie: { name: "Indie", licenses: 1_000, storageGb: 50, monthlyPrice: 1_500 },
  grow: { name: "Grow", licenses: 2_500, storageGb: 100, monthlyPrice: 2_500 },
  studio: { name: "Studio", licenses: 5_000, storageGb: 150, monthlyPrice: 3_900 },
  pro: { name: "Pro", licenses: 10_000, storageGb: 250, monthlyPrice: 5_900 },
  business: { name: "Business", licenses: 25_000, storageGb: 400, monthlyPrice: 9_900 },
  scale: { name: "Scale", licenses: 50_000, storageGb: 600, monthlyPrice: 16_900 },
  scale_100k: { name: "Scale 100K", licenses: 100_000, storageGb: 1_000, monthlyPrice: 27_900 },
};

export function nextHostedTier(tier: HostedTierId): HostedTierId | undefined {
  return hostedTierIds[hostedTierIds.indexOf(tier) + 1];
}

export function licenseTier(validLicenses: number): HostedTierId | "custom" {
  return hostedTierIds.find((id) => validLicenses <= hostedTiers[id].licenses) ?? "custom";
}

export function hostedTierPrice(tier: HostedTierId, interval: HostedBillingInterval): number {
  return hostedTiers[tier].monthlyPrice * (interval === "year" ? 10 : 1);
}

export function monthlyDownloadThreshold(id: HostedTierId): number {
  return Math.max(100_000, 100 * hostedTiers[id].licenses);
}
