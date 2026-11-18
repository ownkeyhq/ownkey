import { writeFileSync } from "node:fs";
import { buildOpenApi, registry } from "@ownkey/core";

const target = new URL("../packages/sdk/openapi.json", import.meta.url);
writeFileSync(
  target,
  `${JSON.stringify(buildOpenApi(registry, "https://api.ownkey.dev"), null, 2)}\n`,
);
