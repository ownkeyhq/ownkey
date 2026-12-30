# Architecture

See the [repository layout](../README.md#repository-layout) for entry points and
[local development](../README.md#local-development) for a running checkout.

## One operation registry

Every action is defined once: name, Zod input and output schemas, permission check, handler. The REST
API (`/v1`), the OpenAPI document, the MCP tools and the CLI commands (through the SDK) are all
generated from that registry. REST, MCP and CLI hold no logic of their own. Seller signup operations use
the same registry machinery on the dashboard origin.

## Data

The [Drizzle schema](../packages/core/src/db/schema.ts) defines the tables, columns and indexes.
Every table has a prefixed text `id`, `created_at` and `updated_at` in ISO 8601 UTC. Seller-owned
rows have `seller_id`. The global tables are `sellers`, `users`, `seller_signup_links` and
`email_deliveries`. A user can work for several sellers through `seller_users`. A signup link
exists before its seller. Read delivery state for a seller only through its email.
Money is an integer in minor units with a currency. Prices and payment amounts are before tax.

Unique indexes: `(seller_id, key_normalized)`; `(license_id, product_id, site_url_normalized)` among active site activations; `(connection_id, external_event_id)`; `(connection_id, external_payment_id)`; `(connection_id, external_refund_id)`; `(license_periods.payment_id)`; `(connection_id, external_subscription_id)`; `(seller_id, email)` on customers; one `open` checkout per license.

## Access

* **Seller dashboard:** sign-in link by email, session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`). Asking for a sign-in or signup link sets the `ownkey_link` cookie with a hash of the email for one hour. A link signs in at once in a browser with that cookie or with a session of the same email. In any other browser, such as on a phone, the page first shows the email and the seller name and waits for a click.
* **Seller signup:** the dashboard requests a signup link with the seller name and email. The response is the same for a new or existing email. The link lives 15 minutes and otherwise follows [rule-17](../SPEC.md#rule-17). Confirming the link creates the seller, its first owner and a dashboard session in one D1 batch. The 14-day trial starts at confirmation. Existing users sign in with their usual link. The dashboard owner can call the existing seller operations to set up the catalog. Dashboard API key issuance follows [rule-15](../SPEC.md#rule-15).
* **Signup link limits:** requesting a link uses separate buckets for the connection IP and the trimmed,
  lowercase email. The Cloudflare limits are 10 requests per IP and 3 per email per 60
  seconds, with dedicated namespaces in staging and production. Counts are approximate and local to each
  Cloudflare location. Confirmation uses a separate IP bucket and can create at most one trial per
  canonical email. `SELLER_SIGNUP_ENABLED` controls signup for each deployment.
* **Link verification:** production uses a dedicated Managed Turnstile widget for the dashboard and
  account hosts. Set `TURNSTILE_SECRET` on the Worker before configuring its public `TURNSTILE_SITE_KEY`.
  An empty site key disables verification for local development and staging. Signup verifies every
  request after the IP limit and before the email limit. For sign-in, each Cloudflare location allows
  two requests per minute per canonical email and role before requiring verification. Hosted and
  embedded accounts share the buyer bucket. The existing hard limits still apply. On
  `verification_required`, the form retries once with `X-Ownkey-Turnstile`. Only a temporary
  same-origin frame allows the Turnstile script. Removing the frame ends the script's lifetime
  before the form submits the token. The frame is not a sandbox against untrusted code.
  Server clients get `rate_limited` (HTTP 429 on REST, a tool error on MCP) instead of a challenge.
  The Worker checks the single-use token with Siteverify, including the hostname and action,
  before looking up any brand or account.
  Confirmations, session exchanges and other API operations do not require a token.
* **API, CLI, MCP:** a secret key `ok_live_…` or `ok_test_…`, stored as a hash. `ownkey login` saves the key in the user's config.
* **Customer account:** a sign-in link by email whose single-use code sits in the URL fragment (never sent to a server, never in a Referer). The page exchanges the code for a session with a `POST`. Or an embed token the seller's server gets from `POST /v1/customers/{id}/sessions` and passes to the iframe by `postMessage`.
* **Public license and update operations** in `/v1` work without a seller key. They are rate-limited per license key and per IP. Ownkey uses the connection IP unless a registered compatibility proxy sends `X-Ownkey-Client-IP` with a valid `proxy` key registered by the Worker operator. Each environment registers the SHA-256 hash of its primary proxy key as `TRUSTED_PROXY_KEY_SHA256` and can register a second key as `TRUSTED_SECONDARY_PROXY_KEY_SHA256`. Keys outside these registrations cannot authorize a forwarded address. A proxied request counts against its client's IP first, so one client cannot use up the proxy limit that all of them share. Both limits run before the key lookup. Proxied requests also keep the license key limit. Limits per IP count an IPv6 /64 network as one client.

* **Legacy release access:** either registered plugin proxy key can call `releases.latest` and `releases.downloadLink` over REST within its own seller. It can request a download link with an omitted or null `license_id`. These calls share the proxy admission limit and the IP limit with public forwarding. A missing or invalid forwarded IP uses the connection IP.


* **Legacy EDD updater bridge ([setup](../scripts/edd/README.md#legacy-updater-bridge)):** `licenses.eddLegacy` accepts the shared `TRUSTED_PROXY_KEY_SHA256` registration. The API Worker can also register `EDD_LEGACY_PROXY_KEY_SHA256` for this operation alone. Each digest is lowercase SHA-256 hex. A match still requires a non-revoked D1 key with `proxy` scope in the environment's live or test mode. The product must belong to the key's seller. The bridge shares the public license-key limit and applies the client IP limit and then the limit of the matching proxy digest before key lookup. It remains disabled unless the API Worker sets `EDD_LEGACY_ENABLED=true`.

## Public endpoints

### Common API

* [Desktop sign-in](desktop.md) uses `POST /v1/products/{product_id}/devices/{action}`.
  Customer approval requires a hosted session. A device token cannot access customer or seller APIs.
  [Native update feeds](native-updates.md) use the device credentials in headers for both requests.

Ownkey's public API for software clients is `/v1`. The `product_id` identifies the seller and product. The operation registry defines the public license and update operations exposed through REST, OpenAPI and the TypeScript SDK.

* `POST /v1/products/{product_id}/licenses/validate`, `/activate`, `/deactivate`: check a license or manage a site activation. Site activation uses a URL.
* `POST /v1/products/{product_id}/licenses/machines/activate`, `/machines/validate`, `/machines/deactivate`: manage online machine activations ([activation rules](../SPEC.md#product-rules)). Activation requires a case-sensitive, opaque `fingerprint` of 1 to 500 characters and returns `instance_id`, `kind: machine` and `created`. Validation reports the license state in `valid` and `status`. The client checks `activation` for a matching active machine. Validation and deactivation require a fingerprint or machine `instance_id`. Both must match when supplied together. Responses and logs omit the fingerprint and its hash. A Worker awaiting the machine migration returns `503 machine_activations_unavailable` from these operations. The existing seller and signed-in customer activation lists and removal operations cover sites. A license key holder can release a machine using the dedicated deactivation operation.
* The public update operation accepts a `product_id` and an optional license key for any product. It returns the latest stable version and release notes from a release that has not been yanked. Asset selection takes `platform` and `arch` into account. It returns `download_link` only for an eligible license and matching asset under [rule-12](../SPEC.md#rule-12). Missing or ineligible keys receive version metadata without a link. The operation uses the public rate limits under [Access](#access).
* `GET /download/{token}`: verifies the HMAC signature and expiry, rechecks the release and the license for license-bound links under [rule-12](../SPEC.md#rule-12), and streams the R2 object with `Content-Disposition`. Signed and EDD links also serve a single byte range with `206`, or return `416` for an unsatisfiable range after authorization. A [replaced file](releases.md#replace-a-published-file) needs `If-Range` to resume and answers `428` without it. [Releases and downloads](releases.md) describes the transitional links for legacy keys.

### WordPress compatibility for existing Pro plugins

Existing builds keep their compatibility proxy addresses, request and response shapes, and Lemon Squeezy and EDD error text. The proxy keeps its WordPress.org description and changelog lookup. For EDD-era deactivation requests that omit `instance_id`, it uses the key and normalized site URL.

For transitional WordPress activation and update requests, the registered shared proxy receives HTTP 400
with `This license key is for a different product.` when the requested product and the Lemon Squeezy
license belong to its seller, and the license grants no access to that product. The compatibility layer
adds the legacy invalid license status and null expiry. Public license validation and unauthenticated
WordPress requests continue to give the same reply for a mismatched or unknown key. For a Lemon Squeezy
license owned by the proxy seller, WordPress activation returns the supplied active instance ID if it
belongs to the same normalized site. Deactivation reports whether the instance was released so the
compatibility layer can omit license status on an already released or unknown instance.

A registered compatibility proxy can send `X-Ownkey-Legacy-Plugin: 1` on common site activation and update requests with a Lemon Squeezy key. Either registered shared proxy can use the header for its own seller from a server request. Activation and update report `license_wrong_product` when the key belongs to another product of the same seller. Activation also accepts a raw site URL longer than 500 characters or one made only of slashes, and deactivation accepts an instance ID longer than 100 characters. In this mode, update checks download eligibility even when no archive exists and picks the newest stable release with an archive available to the license's plan. Download links are bound to the license under [rule-12](../SPEC.md#rule-12).

For builds that still send EDD form requests directly to the old store, a separate Worker adapter can forward root POSTs for configured item IDs and the actions `activate_license`, `deactivate_license`, `check_license`, and `get_version`. The adapter ships disabled and without routes. Existing package GETs and requests outside the bridge continue to the legacy origin. During cutover, the old WordPress origin must reject remote EDD license operations to keep Ownkey authoritative. Activation returns HTTP 200 with an EDD boolean success and a familiar refusal code when applicable. Deactivation returns HTTP 200 for a site it deactivated and a non-200 status on failure. License checks return the EDD status and expiration for a recognized key. A valid key returns `site_inactive` when the supplied site has no active row. Update replies contain `new_version`, `sections: {}`, and identical `package` and `download_link` fields. Those fields are empty unless an eligible license has a real active site row for the normalized URL and the chosen asset is available to its plan. A populated link uses the sealed grant in [rule-12](../SPEC.md#rule-12).

A deployment that routes legacy clients through a proxy can keep a routing fallback during
a provider or licensing system switch. A registered proxy can request a [seller-scoped
download link](releases.md) for a key validated by the legacy backend.

Keep synthetic contract fixtures with the compatibility implementation. The Worker tests
exercise [proxy requests to the common API](../apps/worker/test/proxy.test.ts). Before retiring a
fallback, verify installed clients against the new path and check traffic on the old path
for a representative period with complete measurements.

## Service endpoints

* `POST /webhooks/{path}/{connection_id}`: provider events, where `path` is the provider adapter's webhook path (`polar`, `lemonsqueezy`, `paddle-classic`, `paddle-billing`). Each connection's `webhook_url` gives the full URL on this deployment's API origin, and the connection drawer shows it with Copy. It is null when the route refuses the connection's events: the connection is closed, or it is live on a deployment that serves sandbox connections only.
* `GET /account/*`: customer account. `GET /embed.js`: embed script.
* `/mcp`: MCP server (Streamable HTTP), authorized with a secret key.

## Operation interfaces

The [operation registry](../packages/core/src/ops/index.ts) defines implemented operations. See the
[OpenAPI document](../packages/sdk/openapi.json), [CLI reference](https://ownkey.dev/docs/cli-reference-4q7g0)
and [MCP guide](https://ownkey.dev/docs/mcp-server-6kxtq) for the corresponding interfaces.
The CLI prints a table by default and structured output with `--json`.

Customer search matches a name, email or key with at least three characters and returns up to 20
customers. License and payment lists default to newest first and support search, filters and
sorting. License counts distinguish valid, expiring within 30 days, past-due and disabled keys.
Payment amount sorting requires a currency. The overview reports revenue per currency, new
licenses, valid licenses with the seller's tier, production sites and top products. It compares
daily revenue and new-license counts with the previous period and reports failed and stuck
events, open matches, closing connections, missing checkout connections or webhook secrets,
and past-due licenses.

Seller transports share a registry and apply the following transport rules.

- Customer-session operations use the account REST endpoints. Seller MCP and CLI omit them.
- Release assets use binary REST uploads or inline base64 over MCP. The direct-upload flow moves
  bytes separately and shares prepare, confirm, cancel and publish operations. The CLI uses
  `releases push` for binary and direct uploads.
- EDD snapshot upload uses the binary REST endpoint and `imports edd upload` in the CLI. EDD
  license catch-up and activation reconciliation use REST and CLI. MCP omits these operations
  and the EDD legacy lookup used by the compatibility proxy.
- API key creation via MCP accepts seller key scopes. REST and CLI also support the compatibility
  proxy scope. REST also admits registered proxies for release lookup and download links.
- The [Zapier client](../apps/zapier/README.md) uses `/v1/automation/` over HTTPS. Only a dedicated
  `automation_read` or `automation_write` key can use these operations. Both cover all brands of
  one seller in one environment. Read allows catalog queries, exact searches and management of
  that key's hooks. Write adds the seven customer, license and site actions. Neither scope can
  manage keys or access the general seller API. The CLI and MCP omit the automation operations.

### Seller dashboard

The dashboard calls operations through `POST /app/ops/{op}` on the app origin, with the session cookie and an `Origin` equal to the app origin. Operations that take a file (`releases.addAsset`, `imports.edd.upload`) go through `POST /app/uploads/{op}` instead, with the same session and origin rules, an owner or admin session, the file as an `application/octet-stream` body and the other input as query parameters. The REST route's limits apply: a `Content-Length` is required and a file is at most 100 MB, and the EDD envelope keeps its own 10 MiB limit.

## Outgoing webhooks

Zapier uses REST Hooks. Arbitrary seller endpoints and Standard Webhooks signing are separate
from this protocol. A subscription binds one connection, event and optional brand and product
filters. Ownkey seals the HTTPS callback for `hooks.zapier.com` with the seller, key and
endpoint IDs as context. It never follows redirects. Unsubscribe, key revocation and HTTP 410
clear the affected callback and its digest. A seller can have 200 active subscriptions.

While a seller has a Zapier key, D1 triggers write `automation_events` and matching
`webhook_deliveries` in the business transaction. The Worker wakes the `EVENTS` queue after a
write. A ten-minute sweep picks up pending deliveries and expired leases, the oldest of each seller
first. Consumers recheck
the subscription before sending only a delivery ID. The Zapier app authenticates separately to
resolve that ID against its subscription. It ignores data in the notification itself.

| Subject | Events | Boundary |
|---|---|---|
| License | `created`, `renewed`, `suspended`, `reinstated`, `expiring`, `expired` | One warning in the last seven days of effective access. Recheck the paid date, grace and status before delivery and resolution. |
| Customer | `created` | A customer without a product does not match a product filter. |
| Site and machine | `activated`, `deactivated` | Rechecking an active installation emits nothing. No site URL, fingerprint or digest. |
| Release | `created`, `published` | Publication requires the stable channel and a non-yanked release. |
| Payment | `received`, `refunded` | Confirmed, non-imported payments only. Each refund reports the additional amount in minor currency units and the cumulative partial or full status. Disputes and chargebacks are separate. |

Delivery is at least once. On a timeout, 408, 429 or server error, retry after 1, 5, 30, 120,
360 and 720 minutes, respecting a longer `Retry-After` within 24 hours. Owners and admins can
inspect delivery status and retry failed deliveries in **Settings → API keys**. A 2xx response
means Zapier accepted the notification. Use the event ID to prevent duplicate downstream
writes. The sweep removes events and their delivery history after 30 days. It leaves order
bindings and command results intact for replay protection.

## Scheduled jobs and logging

The ten-minute schedule retries pending provider events and reconciles release upload
reservations. The daily schedule runs [provider reconciliation](provider-reference.md#lemon-squeezy),
[usage counts](billing.md#hosted-plans), and [renewal reminders](email.md#renewal-reminders).
[Database backups](runbooks/d1-backup.md) run daily when enabled. Event bodies older than 90 days
are removed.

Log through `log()` from `@ownkey/core` and keep Worker invocation logs and Logpush off in
every environment. The logger redacts sensitive fields and `/download/*` paths. Biome's
`noConsole` rule enforces the logging entry point. Invocation URLs can carry download tokens. Provider processing errors go to
`provider_events.error`. See [rule-14](../SPEC.md#rule-14) for the redaction contract and
[operational alerts](../scripts/operational-alerts.md) for deployment checks.

Generate forward-compatible migrations with Drizzle Kit. The code in a release must work on the
schema before and after its migration. CI checks the migration and schema together. Keep the
connection encryption key in Worker secrets apart from D1.
