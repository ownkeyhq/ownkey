// Prints what a seller or buyer can reach, with its label, for the help center's `docs` runs.
import { readFileSync } from "node:fs";
import { dashboardRegistry, registry } from "@ownkey/core";
import { commands } from "../packages/cli/src/commands.ts";

const kebab = (word: string) => word.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const features: { id: string; title: string; route?: string; path: string }[] = JSON.parse(
  readFileSync(new URL("../.claude/skills/verify-ownkey/features.json", import.meta.url), "utf8"),
).features;

const screens = new Map<string, string[]>();
for (const feature of features) {
  const route = feature.route ?? feature.path.split("?")[0] ?? feature.path;
  screens.set(route, [...(screens.get(route) ?? []), feature.title]);
}

const operation = (op: {
  name: string;
  summary: string;
  scope: string;
  http: { method: string; path: string };
}) => ({
  id: op.name,
  label: op.summary,
  scope: op.scope,
  http: `${op.http.method} ${op.http.path}`,
});

const custom = new Set(commands.map((command) => command.words.join(".")));

process.stdout.write(
  `${JSON.stringify(
    {
      screens: [...screens].map(([route, checks]) => ({
        id: route.startsWith("/account") ? `account${route.slice(8)}` : route.slice(1) || "home",
        label: route,
        checks,
      })),
      operations: [...registry.values()].map(operation),
      dashboardOnly: [...dashboardRegistry.values()]
        .filter((op) => !registry.has(op.name))
        .map(operation),
      commands: [
        ...commands.map((command) => ({
          id: command.words.join("-"),
          label: `ownkey ${command.usage}`,
          summary: command.summary,
        })),
        ...[...registry.values()]
          .filter((op) => ["admin", "read", "public"].includes(op.scope) && !custom.has(op.name))
          .map((op) => ({
            id: op.name.split(".").map(kebab).join("-"),
            label: `ownkey ${op.name.split(".").map(kebab).join(" ")}`,
            summary: op.summary,
          })),
      ],
    },
    null,
    2,
  )}\n`,
);
