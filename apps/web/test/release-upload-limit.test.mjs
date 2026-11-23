import assert from "node:assert/strict";
import test from "node:test";
import { validateUploadFiles } from "../src/dashboard/screens/products/upload-queue.ts";

test("keeps the legacy upload limit until direct upload is enabled", () => {
  const queued = (size) => [
    {
      id: "file",
      file: { size },
      name: "fixture.zip",
      replacement: "",
      planIds: null,
      status: { state: "waiting" },
    },
  ];
  const validate = (size, enabled) => validateUploadFiles(queued(size), [], new Set(), enabled);
  assert.equal(validate(100_000_001, false).get("file")?.size, "This file is over 100 MB.");
  assert.equal(validate(5_000_000_000, true).size, 0);
  assert.equal(validate(5_000_000_001, true).get("file")?.size, "This file is over 5 GB.");
});
