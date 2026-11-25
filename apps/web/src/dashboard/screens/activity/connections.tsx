import type { Output } from "../../api.ts";
import { ProviderIcon, ProviderLabel, providerName } from "../../kit/index.ts";
import { useOp } from "../../query.ts";

type Connection = Output<"connections.list">["connections"][number];
export type ActivityConnection = Connection & { label: string; suffix: string };

export function distinguishConnections(connections: readonly Connection[]): ActivityConnection[] {
  const groups = new Map<string, string[]>();
  for (const connection of connections) {
    const group = JSON.stringify([connection.brand_id, connection.provider, connection.mode]);
    const ids = groups.get(group) ?? [];
    ids.push(connection.id);
    groups.set(group, ids);
  }
  const numbers = new Map<string, number>();
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    for (const [index, id] of ids.sort().entries()) {
      numbers.set(id, index + 1);
    }
  }
  return connections.map((connection) => {
    const mode = connection.mode === "sandbox" ? " · Test" : "";
    const number = numbers.get(connection.id);
    const suffix = number === undefined ? mode : `${mode} · Account ${number}`;
    return { ...connection, suffix, label: providerName(connection.provider) + suffix };
  });
}

export function useActivityConnections() {
  const connections = useOp("connections.list", {});
  const brands = useOp("brands.list", {});
  const names = new Map(brands.data?.brands.map(({ id, name }) => [id, name]));
  const error = (!connections.data && connections.error) || (!brands.data && brands.error);
  const data =
    connections.data && brands.data
      ? new Map(
          distinguishConnections(connections.data.connections).map((connection) => {
            const brand = names.get(connection.brand_id);
            const suffix = brand ? `${connection.suffix} · ${brand}` : connection.suffix;
            return [
              connection.id,
              { ...connection, suffix, label: providerName(connection.provider) + suffix },
            ];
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

export function ConnectionName({
  connection,
  compact = false,
}: {
  connection: Pick<ActivityConnection, "provider" | "suffix"> | undefined;
  compact?: boolean;
}) {
  if (!connection) {
    return compact ? (
      <ProviderIcon provider="Unknown connection" />
    ) : (
      <span className="text-muted">Unknown connection</span>
    );
  }
  const Label = compact ? ProviderIcon : ProviderLabel;
  return <Label provider={connection.provider} suffix={connection.suffix} />;
}
