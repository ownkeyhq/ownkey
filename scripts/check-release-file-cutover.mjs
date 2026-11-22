import { log } from "@ownkey/core";

const {
  CLOUDFLARE_ACCOUNT_ID: account,
  UPLOAD_PAUSE_READ_TOKEN: token,
  SERIES_COMMIT,
} = process.env;
const prefix = "_ops/release-file-writes/";
const mode = process.argv[2] ?? "accept";
const timeout = () => AbortSignal.timeout(10_000);

async function list(suffix) {
  if (!account || !/^[a-f0-9]{32}$/i.test(account) || !token) {
    throw new Error("Cloudflare R2 read credentials are missing");
  }
  const url = new URL(
    `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/ownkey-production/objects`,
  );
  url.searchParams.set("prefix", prefix + suffix);
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: timeout(),
  }).catch(() => null);
  if (!response?.ok)
    throw new Error(`R2 listing unavailable (HTTP ${response?.status ?? "unknown"})`);
  const { success, result, result_info: page } = await response.json();
  if (success !== true || !Array.isArray(result)) throw new Error("R2 listing failed");
  return {
    empty: result.length === 0 && page?.is_truncated !== true && !page?.cursor,
    present: result.some((object) => object.key === prefix + suffix),
  };
}

try {
  if (mode === "accept" || mode === "resumed") {
    if (!SERIES_COMMIT) throw new Error("Set SERIES_COMMIT to the expected merge commit");
    const sample = await Promise.all(
      ["api", "app"].map(async (host) => {
        const response = await fetch(`https://${host}.ownkey.dev/health`, {
          signal: timeout(),
          redirect: "error",
        });
        return response.ok ? response.json() : null;
      }),
    );
    if (
      !sample.every(
        (sample) =>
          sample?.release_file_write_gate === 1 &&
          sample.env === "production" &&
          sample.commit === SERIES_COMMIT,
      )
    ) {
      throw new Error("Production release file write gate is missing or the commit differs");
    }
    const [pause, fence] = await Promise.all([list("paused"), list("quota-required")]);
    if (mode === "accept") {
      if (!pause.empty || !fence.empty) throw new Error("Production R2 controls are not inactive");
      log("info", "release_file_gate_ready");
    } else {
      if (!pause.empty || !fence.present) {
        throw new Error("Expected removed pause and installed quota fence");
      }
      log("info", "release_file_quota_resumed");
    }
  } else if (mode === "drain") {
    if (!(await list("paused")).present)
      throw new Error("Production release file writes are not paused");
    if (!(await list("active/")).empty) throw new Error("Production writer registrations remain");
    if (!(await list("paused")).present)
      throw new Error("Production release file writes are not paused");
    log("info", "release_file_writers_drained");
  } else {
    throw new Error("Use accept, drain or resumed");
  }
} catch (error) {
  const message =
    error instanceof Error && error.constructor === Error
      ? error.message
      : "Production probe failed";
  log("error", "release_file_cutover_probe_failed", { message });
  process.exitCode = 1;
}
