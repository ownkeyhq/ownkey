import { accessSync, constants, statfsSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// Miniflare keeps each test database under TMPDIR and D1 syncs every write, so a disk makes the
// tests wait. A full run needs about 40 MB; a container can have less shared memory than that.
try {
  accessSync("/dev/shm", constants.W_OK);
  const { bavail, bsize } = statfsSync("/dev/shm");
  if (bavail * bsize > 256 * 1024 * 1024) process.env.TMPDIR ??= "/dev/shm";
} catch {}

// Model checks run longest, but their files are small and Vitest starts large files first.
class ModelChecksFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const sorted = await super.sort(files);
    const isModel = (file: TestSpecification) => file.moduleId.endsWith(".model.test.ts");
    return [...sorted.filter(isModel), ...sorted.filter((file) => !isModel(file))];
  }
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      {
        // Every test file gets its own runtime, and Vitest sends it each module with its source map.
        // Vite keeps the map of a module whose code did not change, hence the added line.
        name: "drop-dependency-source-maps",
        enforce: "post" as const,
        transform(code: string, id: string) {
          if (id.includes("/node_modules/")) {
            return { code: `${code}\n`, map: { mappings: "" as const } };
          }
        },
      },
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
      sequence: { sequencer: ModelChecksFirst },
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
