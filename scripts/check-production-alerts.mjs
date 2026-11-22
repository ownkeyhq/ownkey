import { log } from "@ownkey/core";

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
if (!account || !/^[a-f0-9]{32}$/i.test(account) || !token) {
  log("error", "operational_alert_metadata_credentials_missing");
  process.exit(2);
}

const worker = "ownkey-production";
try {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}/settings`,
    {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) {
    log("error", "operational_alert_metadata_request_failed", { status: response.status });
    process.exit(2);
  }
  const { success, result } = await response.json();
  if (!success || !Array.isArray(result?.bindings)) throw new Error();
  const bindings = new Map(result.bindings.map((binding) => [binding.name, binding]));
  const checks = {
    encryptedBindings: [
      "ALERTS_EMAIL_TO",
      "ALERTS_CF_ACCOUNT_ID",
      "ALERTS_CF_ANALYTICS_TOKEN",
    ].every((name) => bindings.get(name)?.type === "secret_text"),
    worker:
      bindings.get("ALERTS_CF_WORKER_NAME")?.type === "plain_text" &&
      bindings.get("ALERTS_CF_WORKER_NAME")?.text === worker,
    providerDlq: bindings.get("ALERTS_PROVIDER_DLQ")?.queue_name === "ownkey-events-dlq-production",
    emailDlq: bindings.get("ALERTS_EMAIL_DLQ")?.queue_name === "ownkey-email-dlq-production",
    sender: bindings.get("EMAIL")?.type === "send_email",
    observability:
      result.observability?.enabled === false && result.observability.logs?.enabled !== true,
    logpush: result.logpush === false,
  };
  const passed = Object.values(checks).every(Boolean);
  log(passed ? "info" : "error", "operational_alert_metadata_checked", checks);
  process.exitCode = passed ? 0 : 1;
} catch {
  log("error", "operational_alert_metadata_unavailable");
  process.exitCode = 2;
}
