import { Link } from "@tanstack/react-router";
import type { Output } from "../../api.ts";
import { Status } from "../../kit/index.ts";
import { Tooltip } from "../../kit/tooltip.tsx";
import { useOp } from "../../query.ts";
import {
  type CheckoutReadiness,
  checkoutReadiness,
  type ReadinessFix,
} from "./checkout-readiness.ts";

export function useCheckoutReadiness(enabled = true) {
  const plans = useOp("plans.list", {}, { enabled });
  const brands = useOp("brands.list", {});
  const connections = useOp("connections.list", {}, { enabled });
  return (product: { id: string; brand_id: string; sales_only: boolean }) =>
    checkoutReadiness(product, {
      plans: plans.data?.plans,
      brands: brands.data?.brands,
      connections: connections.data?.connections,
    });
}

function FixLink({ product, fix }: { product: string; fix: ReadinessFix }) {
  const className =
    "shrink-0 text-fg underline decoration-border underline-offset-3 hover:decoration-current";
  return "brand" in fix ? (
    <Link to="/settings/brands/$id" params={{ id: fix.brand }} className={className}>
      {fix.label}
    </Link>
  ) : (
    <Link
      to="/products/$id"
      params={{ id: product }}
      search={{ tab: fix.tab }}
      className={className}
    >
      {fix.label}
    </Link>
  );
}

export function ReadinessBadge({ readiness }: { readiness: CheckoutReadiness }) {
  if (readiness.state !== "blocked") return null;
  return (
    <Tooltip content={readiness.issue.text}>
      <span className="inline-flex shrink-0 text-[13px] font-normal">
        <Status tone="warn">{readiness.issue.short}</Status>
      </span>
    </Tooltip>
  );
}

type Releases = Output<"releases.list">["releases"];

export function ReadinessSection({
  product,
  releases,
}: {
  product: { id: string; brand_id: string; sales_only: boolean };
  releases: Releases | undefined;
}) {
  const readiness = useCheckoutReadiness()(product);
  const noDownload =
    !product.sales_only &&
    releases !== undefined &&
    !releases.some(
      (release) =>
        release.channel === "stable" && release.yanked_at === null && release.assets.length > 0,
    );
  if (readiness.state === "unknown" && !noDownload) return null;
  return (
    <div className="mb-6 grid gap-2 text-[13px]">
      {readiness.state === "ready" ? (
        <div className="flex items-center gap-2">
          <Status tone="ok">{product.sales_only ? "Ready to record" : "Ready to sell"}</Status>
          <span className="text-muted">
            {product.sales_only ? "Polar sales show up here." : "Buyers can check out."}
          </span>
        </div>
      ) : readiness.state === "blocked" ? (
        <div className="rounded-input border border-border p-3">
          <p className="text-[14px] font-medium">
            {product.sales_only ? "Before it records sales" : "Before it can sell"}
          </p>
          <p className="mt-1 flex items-start justify-between gap-4">
            <span className="text-muted">{readiness.issue.text}</span>
            <FixLink product={product.id} fix={readiness.issue.fix} />
          </p>
        </div>
      ) : null}
      {noDownload ? (
        <p className="flex items-start justify-between gap-4">
          <span className="text-muted">
            <span className="font-medium text-fg">Downloads. </span>
            No stable release with a file yet. Buyers get a key but nothing to download.
          </span>
          <FixLink product={product.id} fix={{ label: "Publish a release", tab: "releases" }} />
        </p>
      ) : null}
    </div>
  );
}
