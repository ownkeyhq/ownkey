import { z } from "zod";
import { exportState } from "./export-state";

export const sellerExportNames = { json: "data-v1.json", csv: "csv-v1.zip" } as const;
export const sellerExportLifetimeMs = 24 * 60 * 60 * 1000;
export const sellerExportMaxBuildMs = 60 * 60 * 1000;
export const sellerExportArtifactsPrefix = "seller-exports/files/";
const runPrefix = "seller-exports/runs/";

function runPath(sellerId: string, runId: string) {
  return `${encodeURIComponent(sellerId)}/${encodeURIComponent(runId)}`;
}

const timestamp = z.iso.datetime({ precision: 3 });
const artifact = z.strictObject({
  key: z.string(),
  bytes: z.int().positive(),
  parts: z.int().min(1).max(10_000),
  sha256: z
    .string()
    .length(64)
    .regex(/^[0-9a-f]+$/),
});
const manifest = z.strictObject({
  version: z.literal(1),
  export_started_at: timestamp,
  export_finished_at: timestamp,
  completed_at: timestamp,
  expires_at: timestamp,
  files: z.strictObject({
    [sellerExportNames.json]: artifact,
    [sellerExportNames.csv]: artifact,
  }),
});

export type SellerExportReady = z.infer<typeof manifest>;

export function sellerExportSlot(
  bucket: Parameters<typeof exportState>[0],
  sellerId: string,
  runId: string,
) {
  const path = runPath(sellerId, runId);
  function keys(attemptId: string) {
    const attempt = `${sellerExportArtifactsPrefix}${path}/${attemptId}/`;
    return {
      json: `${attempt}${sellerExportNames.json}`,
      csv: `${attempt}${sellerExportNames.csv}`,
    };
  }

  function validateReady(value: unknown, attemptId: string): SellerExportReady {
    const expected = keys(attemptId);
    return manifest
      .refine(({ export_started_at, export_finished_at, completed_at, expires_at, files }) => {
        const started = Date.parse(export_started_at);
        const finished = Date.parse(export_finished_at);
        const completed = Date.parse(completed_at);
        return (
          started <= finished &&
          finished <= completed &&
          completed - started <= sellerExportMaxBuildMs &&
          Date.parse(expires_at) === completed + sellerExportLifetimeMs &&
          files[sellerExportNames.json].key === expected.json &&
          files[sellerExportNames.csv].key === expected.csv
        );
      })
      .parse(value);
  }

  return {
    ...exportState(bucket, `${runPrefix}${path}.json`, validateReady),
    keys,
    validateReady,
  };
}
