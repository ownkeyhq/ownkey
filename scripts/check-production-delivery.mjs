import { readFile } from "node:fs/promises";

const origin = "https://api.ownkey.dev";

async function verify() {
  const { url, size, firstByte } = JSON.parse(
    await readFile(process.env.OWNKEY_DELIVERY_FIXTURE, "utf8"),
  );
  const target = new URL(url);
  if (
    target.origin !== origin ||
    target.username ||
    target.password ||
    !/^\/download\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(target.pathname) ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    !Number.isInteger(firstByte) ||
    firstByte < 0 ||
    firstByte > 255
  ) {
    return false;
  }

  const request = (url) =>
    fetch(url, {
      headers: { Range: "bytes=0-0" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  const denied = await request(`${origin}/download/invalid`);
  await denied.body?.cancel();
  if (denied.status !== 403 || denied.headers.has("content-range")) return false;

  const result = await request(target);
  if (
    result.status !== 206 ||
    result.headers.get("content-range") !== `bytes 0-0/${size}` ||
    result.headers.get("content-length") !== "1"
  ) {
    await result.body?.cancel();
    return false;
  }
  const bytes = new Uint8Array(await result.arrayBuffer());
  return bytes.length === 1 && bytes[0] === firstByte;
}

const passed = await verify().catch(() => false);
process.stdout.write(passed ? "PASS\n" : "FAIL\n");
process.exitCode = passed ? 0 : 1;
