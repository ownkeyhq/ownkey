import { afterEach, expect, test, vi } from "vitest";
import { type Output, op } from "../src/dashboard/api.ts";
import { driveLemonImport } from "../src/dashboard/screens/settings/imports/lemon-loop.ts";
import {
  type ImportPhase,
  importProgress,
} from "../src/dashboard/screens/settings/imports/progress.ts";

afterEach(() => vi.unstubAllGlobals());

test("polls after an advance, stops on no progress, and can finish when resumed", async () => {
  const responses = [
    { done: false, progress: "advanced", wait_seconds: null, runs: [] },
    { done: false, progress: "stalled", wait_seconds: null, runs: [] },
    { done: true, progress: "done", wait_seconds: null, runs: [] },
  ] satisfies Output<"imports.lemonsqueezy.run">[];
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("Unexpected poll"));
  for (const response of responses) fetch.mockResolvedValueOnce(Response.json(response));
  vi.stubGlobal("fetch", fetch);
  const step = () => op("imports.lemonsqueezy.run", { connection: "connection-test" });
  const wait = vi.fn<(seconds: number) => Promise<void>>();

  await driveLemonImport(new AbortController().signal, step, wait);
  expect(fetch).toHaveBeenCalledTimes(2);

  await driveLemonImport(new AbortController().signal, step, wait);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(wait).not.toHaveBeenCalled();
});

test("keeps a stalled part resumable and finishes when the selected parts complete", () => {
  const lastProgress = "2026-01-01T00:01:00Z";
  const finishedAt = "2026-01-01T00:02:00Z";
  const files: ImportPhase = {
    part: "files",
    status: "skipped",
    run: null,
    last_progress_at: null,
    failure: null,
  };
  const customers: ImportPhase = {
    part: "customers",
    status: "stalled",
    run: {
      id: "run-test",
      connection_id: "connection-test",
      part: "customers",
      status: "running",
      counts: { customers_seen: 3 },
      report: {},
      error: null,
      started_at: "2026-01-01T00:00:00Z",
      finished_at: null,
    },
    last_progress_at: lastProgress,
    failure: null,
  };

  expect(importProgress([files, customers])).toMatchObject({
    next: { part: "customers", status: "stalled" },
    stalled: { part: "customers", last_progress_at: lastProgress },
    finishedAt: undefined,
    done: 0,
    filesSkipped: true,
  });
  expect(
    importProgress([
      files,
      {
        ...customers,
        status: "done",
        run: { ...customers.run!, status: "done", finished_at: finishedAt },
      },
    ]),
  ).toMatchObject({ next: undefined, stalled: undefined, finishedAt, done: 1, filesSkipped: true });
});
