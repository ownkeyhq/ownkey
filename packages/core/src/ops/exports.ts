import { z } from "zod";
import type { sellerExportNames } from "../exports/seller-export-slot";
import { writeSellerExport } from "../exports/write-seller-export";
import { log } from "../log";
import { defineOp, Refusal } from "./registry";

const exportLeaseMs = 60_000;
const timestamp = z.iso.datetime({ precision: 3 });
const links = z.object({ dashboard_url: z.url(), api_url: z.url() });

export const exportRun = defineOp({
  name: "export.run",
  summary: "Build JSON and CSV exports. Reuse the same run ID when retrying.",
  scope: "admin",
  http: { method: "POST", path: "/v1/exports" },
  input: z.strictObject({
    run_id: z.uuidv4().describe("A caller-generated UUIDv4. Use a new UUID for a new export."),
  }),
  output: z.object({
    export_id: z.uuidv4(),
    export_started_at: timestamp,
    export_finished_at: timestamp,
    completed_at: timestamp,
    expires_at: timestamp,
    json: links,
    csv: links,
  }),
  async handler(ctx, { run_id }) {
    const exportId = run_id.toLowerCase();
    // A stalled writer can be replaced after a minute. Active writers renew as pages are written.
    const { export_started_at, export_finished_at, completed_at, expires_at } =
      await writeSellerExport({ ...ctx, leaseMs: exportLeaseMs }, exportId).catch(
        (error: unknown) => {
          if (error instanceof Refusal) throw error;
          log("error", "seller export failed", { phase: "write" });
          throw new Refusal("internal", "Internal error", 500, { cause: error });
        },
      );

    function downloadLinks(format: keyof typeof sellerExportNames) {
      const path = `/exports/${exportId}/${format}`;
      return {
        dashboard_url: new URL(`/app${path}`, ctx.appOrigin).href,
        api_url: new URL(`/v1${path}`, ctx.apiOrigin).href,
      };
    }

    return {
      export_id: exportId,
      export_started_at,
      export_finished_at,
      completed_at,
      expires_at,
      json: downloadLinks("json"),
      csv: downloadLinks("csv"),
    };
  },
});
