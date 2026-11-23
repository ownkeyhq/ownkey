import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/migration-schema.ts",
  out: "../../apps/worker/migrations",
});
