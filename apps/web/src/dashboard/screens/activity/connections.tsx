import type { Output } from "../../api.ts";
import { ProviderMark, providerName, Truncate } from "../../kit/index.ts";
import { useOp } from "../../query.ts";

type Connection = Output<"connections.list">["connections"][number];
export type ActivityConnection = Connection & { label: string };

export function useActivityConnections() {
  const connections = useOp("connections.list", {});
  const brands = useOp("brands.list", {});
  const names = new Map(brands.data?.brands.map(({ id, name }) => [id, name]));
  const error = (!connections.data && connections.error) || (!brands.data && brands.error);
  const data =
    connections.data && brands.data
      ? new Map(
          connections.data.connections.map((connection) => {
            const brand = names.get(connection.brand_id);
            const provider = providerName(connection.provider);
            const mode = connection.mode === "sandbox" ? " · Test" : "";
            const label = brand ? `${provider}${mode} · ${brand}` : `${provider}${mode}`;
            return [connection.id, { ...connection, label }];
          }),
        )
      : undefined;
  return {
    data,
    error,
    retry: () => {
      if (connections.error) void connections.refetch();
      if (brands.error) void brands.refetch();
    },
  };
}

export function ConnectionName({ connection }: { connection: ActivityConnection | undefined }) {
  if (!connection) return <span className="text-muted">Unknown connection</span>;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ProviderMark provider={connection.provider} />
      <Truncate>{connection.label}</Truncate>
    </span>
  );
}
