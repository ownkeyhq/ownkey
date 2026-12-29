export interface ChoosableAsset {
  filename: string;
  plan_ids?: string[] | null;
  replaces?: string | null;
}

export interface AssetTarget {
  platform?: string | undefined;
  arch?: string | undefined;
}

const maxFilename = 200;

export function suffixed(filename: string, suffix: string): string {
  const dot = filename.lastIndexOf(".");
  const slug =
    suffix
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 80)
      .replace(/^-|-$/g, "") || "plan";
  const stem = dot <= 0 ? filename : filename.slice(0, dot);
  const tail = `-${slug}${dot <= 0 ? "" : filename.slice(dot)}`;
  return stem.slice(0, Math.max(1, maxFilename - tail.length)) + tail;
}

function restricted<A extends ChoosableAsset>(asset: A): asset is A & { plan_ids: string[] } {
  return Array.isArray(asset.plan_ids);
}

export function chooseAsset<A extends ChoosableAsset>(
  assets: A[],
  planId: string | null,
): A | null {
  const sorted = [...assets].sort((a, b) => a.filename.localeCompare(b.filename));
  const open = sorted.filter((a) => !restricted(a));
  const own =
    planId === null ? [] : sorted.filter(restricted).filter((a) => a.plan_ids.includes(planId));
  for (const base of open) {
    const build = own.find((a) => a.replaces === base.filename);
    if (build) return build;
  }
  return own.find((a) => a.replaces === a.filename) ?? open[0] ?? own[0] ?? null;
}

export function visibleTo<A extends ChoosableAsset>(assets: A[], planId: string | null): A[] {
  return assets.filter((a) => !restricted(a) || (planId !== null && a.plan_ids.includes(planId)));
}

export function chooseTargetAsset<
  A extends ChoosableAsset & { platform: string | null; arch: string | null },
>(assets: A[], planId: string, target: AssetTarget): A | null {
  const shared = new Map<string, { asset: A; rank: number }>();
  const replacements = new Map<string, { asset: A; rank: number }>();
  for (const asset of visibleTo(assets, planId)) {
    if (asset.platform !== null && asset.platform !== target.platform) continue;
    if (asset.arch !== null && asset.arch !== target.arch) continue;
    const rank = Number(asset.platform !== null) + Number(asset.arch !== null);
    if (!restricted(asset)) {
      shared.set(asset.filename, { asset, rank });
    } else if (asset.replaces) {
      const current = replacements.get(asset.replaces);
      if (
        current === undefined ||
        rank > current.rank ||
        (rank === current.rank && asset.filename.localeCompare(current.asset.filename) < 0)
      ) {
        replacements.set(asset.replaces, { asset, rank });
      }
    }
  }

  const updates = [...shared.values()];
  for (const [filename, replacement] of replacements) {
    const base = shared.get(filename);
    if (base !== undefined) {
      replacement.rank = Math.max(base.rank, replacement.rank);
      base.rank = replacement.rank;
    }
    updates.push(replacement);
  }
  const bestRank = updates.reduce((best, { rank }) => Math.max(best, rank), -1);
  return chooseAsset(
    updates.filter(({ rank }) => rank === bestRank).map(({ asset }) => asset),
    planId,
  );
}
