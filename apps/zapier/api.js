import { Readable } from "node:stream";

// Zapier injects version variables after loading the ESM entry point.
function testMode() {
  return process.env.OWNKEY_ENVIRONMENT === "test";
}

const dashboard = testMode() ? "https://app-staging.ownkey.dev" : "https://app.ownkey.dev";

const messages = {
  ambiguous_activation:
    "More than one activation matches. Map the exact activation ID from an earlier step.",
  ambiguous_license:
    "More than one license matches. Add the original order and line item, or map the license from an earlier step.",
  reference_conflict:
    "This reference was used with different details. Check the original order, line item or invoice before replaying.",
  stale_command: "A newer change already took effect. Check the event time and refresh the record.",
  native_source:
    "Ownkey already handles this store or cannot rule out a second grant. Use the payment trigger instead.",
  not_renewable:
    "Check the license status, term and subscription. A disabled, lifetime or automatically billed license cannot be renewed here.",
  not_suspended:
    "Only a current automation suspension can be lifted here. Check the license in Ownkey.",
  invalid_catalog:
    "Select the brand, product and plan again. Sales-only products cannot issue licenses.",
  invalid_reference:
    "Map one license, or supply the source and store with the original order or subscription.",
  not_found:
    "The record is not available to this connection. Check the selected account and values.",
  forbidden: "Check the connection permissions. Actions need a Zapier write key.",
};

export function invalidResponse(z) {
  return new z.errors.Error(
    "Ownkey returned an unexpected response. Check the connection before replaying.",
    "invalid_response",
    502,
  );
}

function reconnect(z, message) {
  // Unlike AppError, ExpiredAuthError appends the entire bundle (including targetUrl) by default.
  const error = new z.errors.ExpiredAuthError(message);
  error.doNotContextify = true;
  return error;
}

export async function request(z, bundle, path, input) {
  const key = bundle.authData?.api_key;
  const mode = testMode() ? "test" : "live";
  const origin = mode === "test" ? "https://api-staging.ownkey.dev" : "https://api.ownkey.dev";
  if (typeof key !== "string" || !key.startsWith(`ok_${mode}_`) || /\s/.test(key)) {
    throw reconnect(z, `Reconnect with a ${mode} Zapier key from Ownkey.`);
  }
  let status;
  let data;
  try {
    // Zapier logs JSON bodies before running afterResponse. Keep the callback and buyer inputs out of HTTP logs.
    const response = await z.request({
      url: `${origin}/v1/automation/${path}`,
      method: input === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: input === undefined ? undefined : Readable.from([JSON.stringify(input)]),
      raw: true,
      redirect: "error",
      skipThrowForStatus: true,
      timeout: 15000,
    });
    status = response.status;
    data = await response.json().catch(() => null);
  } catch (error) {
    if (error instanceof z.errors.ThrottledError) throw error;
    throw new z.errors.Error(
      "Ownkey did not respond. Retry with the same references.",
      "unavailable",
      503,
    );
  }
  if (status === 401)
    throw reconnect(z, "The key is invalid or revoked. Reconnect Ownkey with a new Zapier key.");
  if (status < 200 || status >= 300) {
    const code = data?.error?.code;
    if (typeof code === "string" && Object.hasOwn(messages, code)) {
      throw new z.errors.Error(messages[code], code, status);
    }
    const message =
      status >= 500
        ? "Ownkey is unavailable. Retry with the same references."
        : "Check the mapped fields and the connection permissions in Ownkey.";
    throw new z.errors.Error(message, "request_failed", status);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalidResponse(z);
  return data;
}

export const authentication = {
  type: "custom",
  fields: [
    {
      key: "api_key",
      type: "password",
      label: "Zapier API Key",
      required: true,
      helpText: `Create a dedicated Zapier key in [Settings → API keys](${dashboard}/settings/api-keys). Use read access for triggers and searches. Never enter an admin key.`,
    },
  ],
  test: async (z, bundle) => {
    const { seller_name, mode, scope } = await request(z, bundle, "connection");
    if (
      !seller_name ||
      typeof seller_name !== "string" ||
      mode !== (testMode() ? "test" : "live") ||
      !["automation_read", "automation_write"].includes(scope)
    ) {
      throw reconnect(z, "Choose a dedicated Zapier key for this environment.");
    }
    return { seller_name, environment: mode === "test" ? "Test" : "Live" };
  },
  connectionLabel: "{{bundle.inputData.seller_name}} ({{bundle.inputData.environment}})",
};
