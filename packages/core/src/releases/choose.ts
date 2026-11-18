export interface ChoosableAsset {
  filename: string;
  plan_ids?: string[] | null;
  replaces?: string | null;
}

export function suffixed(filename: string, suffix: string): string {
  const dot = filename.lastIndexOf(".");
  const slug =
    suffix
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "plan";
  return dot <= 0
    ? `${filename}-${slug}`
    : `${filename.slice(0, dot)}-${slug}${filename.slice(dot)}`;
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
  return open[0] ?? own[0] ?? null;
}

export function visibleTo<A extends ChoosableAsset>(assets: A[], planId: string | null): A[] {
  return assets.filter((a) => !restricted(a) || (planId !== null && a.plan_ids.includes(planId)));
}
