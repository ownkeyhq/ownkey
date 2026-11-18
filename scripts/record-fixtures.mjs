#!/usr/bin/env node
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const out = join(dirname(fileURLToPath(import.meta.url)), "../apps/worker/test/fixtures/wp");
const site = process.env.FIXTURE_SITE ?? "https://ownkey-fixture.invalid";
const cacheSeconds = 31;
const lsqStores = need("FIXTURE_LSQ_STORES").split(",");
const hosts = {
  "lazy-blocks-pro": "https://api.lazyblocks.com",
  "ghost-kit-pro": "https://api.ghostkit.io",
  "visual-portfolio-pro": "https://api.visualportfolio.com",
};
const licenseFields = ["success", "error", "instance_id", "name", "version", "download_link"];

function need(name) {
  const value = process.env[name];
  if (!value) {
    process.stderr.write(`set ${name}\n`);
    process.exit(2);
  }
  return value;
}

const secrets = new Map();
function secret(placeholder, value) {
  secrets.set(value, placeholder);
  return value;
}

const lsqKey = secret("<LSQ_KEY>", need("FIXTURE_LSQ_KEY"));
const eddKey = secret("<EDD_KEY>", need("FIXTURE_EDD_KEY"));
const lsqApiKey = need("LEMONSQUEEZY_API_KEY");
const invalidUuid = secret("<INVALID_UUID_KEY>", randomUUID());
const invalidEdd = secret("<INVALID_EDD_KEY>", randomBytes(16).toString("hex"));

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
const paceSeconds = Number(process.env.PACE_SECONDS ?? "6");

function scrub(value) {
  let text = JSON.stringify(value);
  for (const [raw, placeholder] of secrets) text = text.split(raw).join(placeholder);
  return JSON.parse(text);
}

async function lsq(path) {
  const res = await fetch(`https://api.lemonsqueezy.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${lsqApiKey}`, Accept: "application/vnd.api+json" },
  });
  if (!res.ok) throw new Error(`Lemon Squeezy answered ${res.status} for ${path.split("?")[0]}`);
  return res.json();
}

async function customerKeys() {
  const found = {};
  const stores = [...lsqStores];
  let next = `license-keys?filter[store_id]=${stores.shift()}&page[size]=100`;
  while (next && !(found.expired && found.disabled && found.full)) {
    const page = await lsq(next);
    for (const k of page.data) {
      const a = k.attributes;
      if (a.status === "expired" && !found.expired) found.expired = a.key;
      if ((a.status === "disabled" || a.disabled) && !found.disabled) found.disabled = a.key;
      if (
        a.status === "active" &&
        a.activation_limit !== null &&
        a.instances_count >= a.activation_limit &&
        !found.full
      )
        found.full = a.key;
    }
    const link = page.links?.next;
    next = link ? link.replace("https://api.lemonsqueezy.com/v1/", "") : null;
    if (!next && stores.length > 0)
      next = `license-keys?filter[store_id]=${stores.shift()}&page[size]=100`;
  }
  return {
    expired: found.expired && secret("<LSQ_EXPIRED_KEY>", found.expired),
    disabled: found.disabled && secret("<LSQ_DISABLED_KEY>", found.disabled),
    full: found.full && secret("<LSQ_FULL_KEY>", found.full),
  };
}

const recorded = [];

async function call(product, endpoint, body, raw) {
  const url = `${hosts[product]}/${endpoint === "update" ? "update" : `${endpoint}_license`}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ?? JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, parsed, text };
}

async function record(name, product, endpoint, key, body, note, raw) {
  if (only && !only.test(name)) return null;
  await sleep(paceSeconds);
  const res = await call(product, endpoint, body, raw);
  if (res.status === 403 && res.parsed?.error?.message === "Forbidden") {
    throw new Error(`${name}: the host's firewall refused the request; wait and rerun with ONLY`);
  }
  const response = { status: res.status };
  if (res.parsed && typeof res.parsed === "object" && !Array.isArray(res.parsed)) {
    const kept = {};
    const wporg = [];
    for (const [field, value] of Object.entries(res.parsed)) {
      if (licenseFields.includes(field)) kept[field] = value;
      else wporg.push(field);
    }
    if (typeof kept.instance_id === "string" && kept.instance_id !== "") {
      kept.instance_id = "<INSTANCE_ID>";
    }
    if (typeof kept.download_link === "string" && kept.download_link !== "") {
      response.download_link_host = new URL(kept.download_link).host;
      kept.download_link = "<DOWNLOAD_LINK>";
    }
    response.body = kept;
    if (wporg.length > 0) response.wporg_fields = wporg.sort();
  } else {
    response.body_text = res.text.slice(0, 200);
  }
  const fixture = scrub({
    name,
    product,
    endpoint,
    key,
    note,
    recorded_at: new Date().toISOString(),
    source: `${hosts[product]} (plugins-api b14e531)`,
    request: raw === undefined ? body : { raw },
    response,
  });
  const text = JSON.stringify(fixture);
  if ([...secrets.keys()].some((raw) => raw.length >= 8 && text.includes(raw))) {
    throw new Error(`a key survived in ${name}`);
  }
  recorded.push(fixture);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${fixture.name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
  process.stdout.write(`${name}: ${res.status} ${JSON.stringify(fixture.response.body ?? null)}\n`);
  return res.parsed;
}

const plugin = (license, extra = {}) => ({
  url: site,
  php_version: "8.3.0",
  wp_version: "6.8.3",
  license,
  ...extra,
});

const lzb = "lazy-blocks-pro";

// Lemon Squeezy key: unlimited, one site in use before the run.
await record("update-lsq-valid", lzb, "update", "lsq", plugin(lsqKey), "valid Agency key");
const first = await record(
  "activate-lsq-valid",
  lzb,
  "activate",
  "lsq",
  plugin(lsqKey),
  "new site",
);
await sleep(cacheSeconds);
const second = await record(
  "activate-lsq-same-site",
  lzb,
  "activate",
  "lsq",
  plugin(lsqKey),
  "the same site again, after plugins-api's 30 s cache",
);
const instances = [first?.instance_id, second?.instance_id].filter(Boolean);
for (const [i, instance] of instances.entries()) {
  secret(`<INSTANCE_ID_${i + 1}>`, instance);
  await record(
    `deactivate-lsq-valid${i === 0 ? "" : "-second"}`,
    lzb,
    "deactivate",
    "lsq",
    plugin(lsqKey, { instance_id: instance }),
    "deactivate the instance activate returned",
  );
}
await sleep(cacheSeconds);
if (instances[0]) {
  await record(
    "deactivate-lsq-already-deactivated",
    lzb,
    "deactivate",
    "lsq",
    plugin(lsqKey, { instance_id: instances[0] }),
    "the same instance again: Lemon Squeezy says instance_id not found, plugins-api answers success",
  );
}
await record(
  "deactivate-lsq-no-instance",
  lzb,
  "deactivate",
  "lsq",
  plugin(lsqKey),
  "no instance_id",
);

for (const [key, value] of [
  ["invalid-uuid", invalidUuid],
  ["invalid-edd", invalidEdd],
  ["none", ""],
]) {
  for (const product of Object.keys(hosts)) {
    for (const endpoint of ["activate", "deactivate", "update"]) {
      await record(
        `${endpoint}-${key}${product === lzb ? "" : `-${product.split("-")[0]}`}`,
        product,
        endpoint,
        key,
        plugin(
          value,
          endpoint === "deactivate" && key === "invalid-uuid" ? { instance_id: randomUUID() } : {},
        ),
        key === "none" ? "empty license" : "a key no store issued",
      );
    }
  }
}

await record(
  "update-edd-valid",
  lzb,
  "update",
  "edd",
  plugin(eddKey),
  "valid EDD key on a site it is not active on",
);
await record("activate-edd-valid", lzb, "activate", "edd", plugin(eddKey), "new site");
await record(
  "update-edd-active-site",
  lzb,
  "update",
  "edd",
  plugin(eddKey),
  "valid EDD key on the site activate added",
);
await record(
  "deactivate-edd-valid",
  lzb,
  "deactivate",
  "edd",
  plugin(eddKey),
  "the site activate added",
);
await sleep(cacheSeconds);
await record(
  "deactivate-edd-already-deactivated",
  lzb,
  "deactivate",
  "edd",
  plugin(eddKey),
  "the same site again",
);

// Each of these activations is refused by Lemon Squeezy; one that is not is deactivated at once.
const wantsCustomerKeys =
  !only || ["expired", "disabled", "full"].some((state) => only.test(`activate-lsq-${state}`));
const customer = wantsCustomerKeys ? await customerKeys() : {};
for (const [state, value] of Object.entries(customer)) {
  if (!value) {
    process.stdout.write(`no ${state} key in stores ${lsqStores.join(", ")}\n`);
    continue;
  }
  const res = await record(
    `activate-lsq-${state}`,
    lzb,
    "activate",
    `lsq-${state}`,
    plugin(value),
    `a ${state} Lemon Squeezy key`,
  );
  if (res?.instance_id) {
    secret("<INSTANCE_ID_CUSTOMER>", res.instance_id);
    await record(
      `deactivate-lsq-${state}`,
      lzb,
      "deactivate",
      `lsq-${state}`,
      plugin(value, { instance_id: res.instance_id }),
      "undo the activation above",
    );
  }
  await record(
    `update-lsq-${state}`,
    lzb,
    "update",
    `lsq-${state}`,
    plugin(value),
    `a ${state} key`,
  );
}

await record("activate-malformed-json", lzb, "activate", "none", null, "not JSON", "{");
await record("update-malformed-json", lzb, "update", "none", null, "not JSON", "{");

process.stdout.write(`wrote ${recorded.length} fixtures to ${out}\n`);
