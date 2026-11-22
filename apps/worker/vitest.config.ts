import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc", environment: "staging" },
        miniflare: {
          d1Databases: ["TEST_MIGRATION_DB"],
          bindings: {
            COMMIT_SHA: "test-commit",
            TEST_MIGRATIONS: migrations,
            CREDENTIALS_KEY: "dGVzdC1jcmVkZW50aWFscy1rZXktMzItYnl0ZXMhISE=",
            DOWNLOAD_HMAC_KEY: "dGVzdC1kb3dubG9hZC1obWFjLWtleS0zMi1ieXRlcyE=",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
