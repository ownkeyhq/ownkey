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
          email: { send_email: [{ name: "EMAIL" }] },
          bindings: {
            COMMIT_SHA: "test-commit",
            PROVIDER_CONNECTION_MODE: "all",
            R2_DIRECT_UPLOAD_SIGNER: JSON.stringify({
              account: "a".repeat(32),
              bucket: "fixture",
              accessKeyId: "b".repeat(32),
              secretAccessKey: "c".repeat(64),
            }),
            TEST_MIGRATIONS: migrations,
            CREDENTIALS_KEY: "dGVzdC1jcmVkZW50aWFscy1rZXktMzItYnl0ZXMhISE=",
            DOWNLOAD_HMAC_KEY: "dGVzdC1kb3dubG9hZC1obWFjLWtleS0zMi1ieXRlcyE=",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      deps: {
        optimizer: {
          ssr: {
            enabled: true,
            rolldownOptions: { external: /^(node|cloudflare):/ },
            include: [
              "@sentry/cloudflare",
              "drizzle-orm",
              "drizzle-orm/d1",
              "drizzle-orm/sqlite-core",
              "zod",
              "@modelcontextprotocol/sdk/server/index.js",
              "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js",
              "@modelcontextprotocol/sdk/types.js",
            ],
          },
        },
      },
    },
  };
});
