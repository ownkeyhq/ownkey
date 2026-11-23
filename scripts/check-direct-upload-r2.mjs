import { createHash, randomUUID } from "node:crypto";
import { signR2Request, signUpload } from "../packages/core/src/releases/presign.ts";

const contentType = "application/zip";
const stageOrigin = "https://app-staging.ownkey.dev";

class ProbeFailure extends Error {}

function signerFromEnvironment() {
  const signer = JSON.parse(process.env.R2_DIRECT_UPLOAD_SIGNER ?? "null");
  if (
    signer?.bucket !== "ownkey-staging" ||
    !/^[a-f0-9]{32}$/.test(signer.account) ||
    !/^[a-f0-9]{32}$/.test(signer.accessKeyId) ||
    !/^[a-f0-9]{64}$/.test(signer.secretAccessKey)
  ) {
    throw new ProbeFailure("staging S3 signer required");
  }
  return signer;
}

function requireStatus(status, allowed, label) {
  if (!allowed.includes(status)) throw new ProbeFailure(label);
}

async function put(transfer, size, byte = 0, headers = transfer.headers) {
  const chunk = new Uint8Array(Math.min(size, 1024 * 1024)).fill(byte);
  let remaining = size;
  const body = new ReadableStream({
    pull(controller) {
      const length = Math.min(chunk.length, remaining);
      controller.enqueue(chunk.subarray(0, length));
      remaining -= length;
      if (remaining === 0) controller.close();
    },
  });
  const response = await fetch(transfer.url, {
    method: "PUT",
    duplex: "half",
    redirect: "error",
    headers: { ...headers, "Content-Length": String(size), Origin: stageOrigin },
    body,
  });
  await response.body?.cancel();
  if (
    (response.ok || response.status === 412) &&
    response.headers.get("access-control-allow-origin") !== stageOrigin
  ) {
    throw new ProbeFailure("PUT response blocked by dashboard CORS");
  }
  return response.status;
}

async function digest(url, size) {
  const response = await fetch(url, { redirect: "error" });
  if (!response.ok || !response.body) throw new ProbeFailure("download failed");
  const stored = createHash("sha256");
  const expected = createHash("sha256");
  const zeros = new Uint8Array(1024 * 1024);
  let received = 0;
  for await (const chunk of response.body) {
    stored.update(chunk);
    received += chunk.length;
  }
  for (let left = size; left > 0; left -= zeros.length) {
    expected.update(zeros.subarray(0, Math.min(left, zeros.length)));
  }
  if (received !== size || stored.digest("hex") !== expected.digest("hex")) {
    throw new ProbeFailure("download size or SHA-256 mismatch");
  }
}

async function check(signer, size, testPolicy) {
  const key = `_ops/direct-upload-probe/${randomUUID()}.zip`;
  try {
    const transfer = await signUpload(signer, key, new Date(), 1800, size, contentType);
    if (testPolicy) {
      const cors = await fetch(transfer.url, {
        method: "OPTIONS",
        redirect: "error",
        headers: {
          Origin: stageOrigin,
          "Access-Control-Request-Method": "PUT",
          "Access-Control-Request-Headers": "content-type,if-none-match",
        },
      });
      const headers = cors.headers.get("access-control-allow-headers")?.toLowerCase() ?? "";
      if (
        !cors.ok ||
        cors.headers.get("access-control-allow-origin") !== stageOrigin ||
        !cors.headers.get("access-control-allow-methods")?.includes("PUT") ||
        !headers.includes("content-type") ||
        !headers.includes("if-none-match")
      )
        throw new ProbeFailure("dashboard preflight rejected");
      await cors.body?.cancel();

      requireStatus(await put(transfer, size + 1), [400, 403], "oversized request accepted");
      requireStatus(await put(transfer, size - 1), [400, 403], "undersized request accepted");
      requireStatus(
        await put(transfer, size, 0, { "content-type": contentType }),
        [400, 403],
        "missing condition accepted",
      );
      const expired = await signUpload(
        signer,
        key,
        new Date(Date.now() - 120_000),
        1,
        size,
        contentType,
      );
      requireStatus(await put(expired, size), [400, 403], "expired grant accepted");
    }
    if (testPolicy) {
      const statuses = (await Promise.all([put(transfer, size), put(transfer, size)])).sort();
      if (statuses[0] !== 200 || statuses[1] !== 412) {
        throw new ProbeFailure("competing create-only PUTs did not commit once");
      }
      requireStatus(await put(transfer, size, 1), [412], "overwrite was not rejected");
    } else {
      requireStatus(await put(transfer, size), [200], "valid PUT rejected");
    }
    await digest(await signR2Request(signer, key, "GET", new Date(), 1800), size);
  } finally {
    const response = await fetch(await signR2Request(signer, key, "DELETE", new Date(), 60), {
      method: "DELETE",
      redirect: "error",
    });
    await response.body?.cancel();
    requireStatus(response.status, [200, 204], "staging probe cleanup failed");
  }
}

try {
  const signer = signerFromEnvironment();
  await check(signer, 64, true);
  process.stdout.write("PASS signed length, preflight, expiry and create-only replay\n");
  await check(signer, 500_000_000, false);
  process.stdout.write("PASS 500 MB PUT and full SHA-256\n");
  await check(signer, 5_000_000_000, false);
  process.stdout.write("PASS 5 GB PUT and full SHA-256\n");
} catch (error) {
  const message = error instanceof ProbeFailure ? error.message : "R2 request failed";
  process.stderr.write(`FAIL ${message}\n`);
  process.exitCode = 1;
}
