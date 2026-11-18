import { apiKeyOps } from "./api-keys";
import { brandOps } from "./brands";
import { connectionOps } from "./connections";
import { importOps } from "./imports";
import { planOps } from "./plans";
import { productOps } from "./products";
import { createRegistry } from "./registry";
import { releaseOps } from "./releases";

export const registry = createRegistry([
  ...apiKeyOps,
  ...brandOps,
  ...productOps,
  ...planOps,
  ...connectionOps,
  ...releaseOps,
  ...importOps,
]);
