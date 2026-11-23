import assert from "node:assert/strict";
import test from "node:test";
import { fileSha256 } from "../src/dashboard/screens/products/file-sha256.ts";

test("streams a browser file digest across uneven chunks and the padding boundary", async () => {
  const bytes = Uint8Array.from({ length: 184 }, (_, i) => i);
  const payload = new Blob([bytes]);
  payload.stream = () =>
    new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 47) {
          controller.enqueue(bytes.subarray(offset, offset + 47));
        }
        controller.close();
      },
    });
  assert.equal(
    await fileSha256(payload, new AbortController().signal),
    "82f63a1d007fd9796756abbbf51c246884dde3d79cf9cacacc901462ae75e3ff",
  );
});
