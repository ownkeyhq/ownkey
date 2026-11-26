import { Link } from "@tanstack/react-router";
import type { Output } from "../../api.ts";
import { Empty, Page, Rows, Section, Status, Table } from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { formatBytes } from "../products/format-bytes.ts";

type StorageUsage = Output<"releases.storageUsage">;

const tierLabels: Record<StorageUsage["tier"], string> = {
  operator_managed: "Operator managed",
  trial: "Trial",
  start: "Start",
  indie: "Indie",
  grow: "Grow",
  studio: "Studio",
  pro: "Pro",
  business: "Business",
  scale: "Scale",
  scale_100k: "Scale 100K",
  inactive: "Inactive",
};

function storageSize(bytes: number | null) {
  return bytes === null ? "Unlimited" : formatBytes(bytes, 1000);
}

export function Usage() {
  const usage = useOp("releases.storageUsage", {});

  return (
    <Page title="Usage" rest="Release storage across all brands.">
      {usage.error ? (
        <LoadFailure
          error={usage.error}
          retry={() => void usage.refetch({ cancelRefetch: false })}
        />
      ) : usage.data ? (
        <>
          <AccountStorage usage={usage.data} />
          <ProductStorage usage={usage.data.products} />
        </>
      ) : (
        <Skeleton label="Loading storage usage…" />
      )}
    </Page>
  );
}

function AccountStorage({ usage }: { usage: StorageUsage }) {
  const {
    tier,
    storage_limit_bytes,
    file_limit_bytes,
    committed_bytes,
    reserved_bytes,
    available_bytes,
  } = usage;
  const overage =
    storage_limit_bytes === null ? 0 : committed_bytes + reserved_bytes - storage_limit_bytes;

  return (
    <Section title="Account storage">
      <div className="tabular-nums">
        <Rows
          items={[
            { label: "Plan", value: tierLabels[tier] },
            { label: "Storage limit", value: storageSize(storage_limit_bytes) },
            { label: "File size limit", value: storageSize(file_limit_bytes) },
            { label: "Stored", value: storageSize(committed_bytes) },
            { label: "Reserved for uploads", value: storageSize(reserved_bytes) },
            { label: "Available", value: storageSize(available_bytes) },
          ]}
        />
        {overage > 0 ? (
          <p className="mt-3">
            <Status tone="warn">{storageSize(overage)} over the storage limit</Status>
          </p>
        ) : null}
      </div>
    </Section>
  );
}

function ProductStorage({ usage }: { usage: StorageUsage["products"] }) {
  const products = useOp("products.list", {}, { enabled: usage.length > 0 });
  const names = new Map(products.data?.products.map(({ id, name }) => [id, name]));

  return (
    <Section title="Storage by product">
      {usage.length === 0 ? (
        <Empty
          title="No release storage yet"
          text="Files and uploads appear here when you add them to a release."
          action={<Link to="/products">View products</Link>}
        />
      ) : products.error ? (
        <LoadFailure
          error={products.error}
          retry={() => void products.refetch({ cancelRefetch: false })}
        />
      ) : products.data ? (
        <Table
          head={[
            { key: "product", label: "Product", wide: true, className: "w-full wrap-anywhere" },
            { key: "stored", label: "Stored", className: "text-right tabular-nums" },
            { key: "reserved", label: "Reserved", className: "text-right tabular-nums" },
          ]}
          rows={usage.map(({ product_id, committed_bytes, reserved_bytes }) => ({
            key: product_id,
            cells: [
              names.get(product_id) ?? "Unknown product",
              storageSize(committed_bytes),
              storageSize(reserved_bytes),
            ],
          }))}
        />
      ) : (
        <Skeleton label="Loading products…" />
      )}
    </Section>
  );
}
