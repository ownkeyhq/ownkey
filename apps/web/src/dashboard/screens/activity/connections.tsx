import type { Output } from "../../api.ts";
import { ProviderMark, providerName, Truncate } from "../../kit/index.ts";
import { useOp } from "../../query.ts";

type Connection = Output<"connections.list">["connections"][number];
export type ActivityConnection = Connection & { label: string };

function connectionLabel(connection: Pick<Connection, "provider" | "mode">) {
  const provider = providerName(connection.provider);
  const mode = connection.mode === "sandbox" ? " · Test" : "";
  return `${provider}${mode}`;
}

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
    const base = connectionLabel(connection);
    const number = numbers.get(connection.id);
    return { ...connection, label: number === undefined ? base : `${base} · Account ${number}` };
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
            const label = brand ? `${connection.label} · ${brand}` : connection.label;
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

export function ConnectionName({
  connection,
}: {
  connection: (Pick<Connection, "provider" | "mode"> & { label?: string }) | undefined;
}) {
  if (!connection) return <span className="text-muted">Unknown connection</span>;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ProviderMark provider={connection.provider} />
      <Truncate>{connection.label ?? connectionLabel(connection)}</Truncate>
    </span>
  );
}
