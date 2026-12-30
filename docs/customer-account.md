# Customer account and embedding

See the [buyer account implementation](../apps/web/src/account) and the
[embed script](../packages/embed/src/embed.ts). The [customer API](../packages/core/src/ops/account.ts)
defines the signed-in operations.

The hosted account also accepts [desktop activation codes](desktop.md). The app opens
`?device=1` without a code. Sign-in returns to the same prompt, where the buyer must enter
the code and approve a license. Embedded sessions cannot approve devices.

## Embedding

The customer account supports these integrations.

| Way | Setup | Sign-in |
|---|---|---|
| inline | `<script src="https://api.ownkey.dev/embed.js" data-brand="example-store">` and `<ownkey-account></ownkey-account>` on a page of the brand's site, for example `shop.example.com/account` | built-in email sign-in link that returns to the same page with a single-use code in the URL fragment; the script hands it to the iframe, which exchanges it for a session token kept in memory |
| first-party inline | the store's same-origin session route and `data-browser-session="1"` on the inline script on both account and purchase pages | single-use code and an HttpOnly storefront cookie with a 30-day idle deadline |
| hosted | `https://api.ownkey.dev/account/{brand}` | email sign-in link |
| headless | customer API with a token | embed token |

The account opens a purchases list or the only license. A license page shows releases, billing and payments. The hosted and embedded account uses the buyer view at `GET /app/account/{brand}/view`. The purchase page recovers a purchase through `POST /app/account/{brand}/purchase/view`. When key delivery is off, these responses omit the key and activation instructions. Empty site and device sections are hidden. Existing activations can be managed in the account. Legacy `GET /v1/account` and purchase recovery keep their original key fields. A cached storefront bridge can request the buyer view through its existing operation names and the `buyer_view` input. The `license` query parameter identifies the open
license in the account document, including inside the iframe. The inline embed also keeps it in the
storefront page address, so Back, Forward, reload and a copied link open the same license.
`embed.js` marks its frame with `nav=1`. On each navigation the frame posts
`ownkey:navigate` with the license id or `null`, and `embed.js` pushes the page address with
only `license` changed and any `checkout` dropped. On `popstate` it posts `ownkey:license` with
the address's license to the frame. A frame without `nav=1`, the checkout return, and a
purchase being delivered keep the frame's own history. The return URL sent to a provider's
subscription pages names the license the buyer is on. The iframe reports its height and
close requests through `postMessage` (`ownkey:resize`, `ownkey:close`). Until the frame posts
`ownkey:ready`, which it sends whenever its view finishes loading, `<ownkey-account>` shows a
skeleton in its place and keeps the frame transparent and inert, then fades the frame in. A signal
sent before `embed.js` hands the frame a sign-in code, a session token or a purchase does not
count. After 8 seconds without the signal it shows the frame anyway. The frame's minimum height reaches
from its
top to the bottom of the viewport, and at least 480px. When a checkout return or
a renewal confirmation shows a paid payment, a frame with a registered parent posts
`ownkey:celebrate` and `embed.js` draws side bursts of confetti on a fixed full-viewport canvas
over the storefront page, removed when the effect ends. The hosted account draws over its own
page. Reduced motion skips the effect. An older `embed.js` ignores the message. Brand settings provide
the logo and accent. The inline embed renders the iframe in an open shadow root of
`<ownkey-account>`, so a framework that hydrates server-rendered markup finds the element empty
and keeps it, along with the code taken from the URL.

`account.get` returns the buyer's licenses for that brand, including the latest downloadable
release, subscription provider, payments tied to that license and customer, sites, and devices.
While a failed payment is eligible for grace, the buyer account and the seller's license
details show the grace deadline.
A subscription lists `manage_pages`, the provider pages `account.manageSubscription` opens:
`portal` for Polar and Lemon Squeezy, `update_payment` and `cancel` for Paddle Classic, with
`update_payment` alone while a payment is past due. The first is the default. A paused
subscription that resumes on payment also names `renew_page`; Renew then reads "Renew in
<provider>", opens that page, and the account says the card is charged at once and the
subscription resumes. No new checkout is offered while it exists. With one page,
Billing shows one button, "Update payment method" while past due or `Manage in <provider>`
otherwise. With more, `Manage in <provider>` opens a menu with "Update payment method" and
"Cancel subscription". Each opens the provider's page in a new tab, and the cancel page asks
the buyer to confirm.
Payment refund totals include live refunds and archived Paddle Classic adjustments. The account
shows whether the license exempts local and staging sites and describes bundle limits per
granted product.
Sites and machine activations have separate deactivation operations. A device label uses a short
suffix of its stored fingerprint hash when no name is recorded. Customer operations are available
through REST, the SDK and the first-party browser gateway. The purchase-page recovery operations are app
routes and are not part of the SDK. The seller MCP transport omits customer operations.

### Buyer instructions

* Sellers can edit Install and Activate in the product drawer and start from a template. Both fields use
  Markdown with up to 2,000 characters each. Supported formatting is paragraphs, line breaks, bold,
  italic, ordered and bulleted lists with one nested level, and HTTPS or mailto links with optional
  titles.
* The purchase page, the account's installation card and the license email use the same allowlisted
  renderer. An empty field omits its instructions. Key delivery is independent of whether Activate is
  empty. Purchase emails use the current delivery setting at send time. With delivery off they omit the
  key and Activate instructions.

### Purchase delivery

* A brand opts in with an HTTPS `account_url` on its configured `domain` or the matching `www` host, with no credentials or fragment, and its exact origin in `embed_origins`. The purchase email and recovery link return to that exact URL. The page loads the usual `embed.js` with the intended brand ID and an `<ownkey-account>` before analytics or navigation code reads the URL. Other brands keep the account-link email and current hosted or configured account URL.
* The plain-text and HTML purchase email show the brand, product, one action that opens the branded
  page, and the license key when delivery is enabled. HTML license and renewal emails use the product
  logo when set, with the brand logo as a fallback. The action reads “Download {product}” for a single
  product and “View downloads” for a bundle. The reply line appears when the brand has a support reply
  address. The queue builds the link at each send attempt, including manual resend. The
  `ownkey_purchase` fragment carries a sealed brand-bound license reference. For a single product it
  also carries the existing one-hour token if an eligible ZIP exists. For a bundle it carries a
  versioned one-hour grant sealed for that brand and license with a distinct purpose. The URL carries no
  license key, customer session, or API key.
* The embed script strips the fragment field before creating the iframe and when a new purchase link
  opens in the same document, and retains the scope in that page's history entry, so a reload opens
  the same purchase without putting it back in the address. The iframe asks for the scope only
  when the registered parent origin and configured return URL match. Both sides check the exact message origin and source window. A scanner
  visit performs no download or sign-in exchange. Downloads start only after an explicit action and use
  the existing download route and its revocation, expiry, plan and seller checks.
* The purchase view links to All purchases. The checkout return can offer the same link while opening
  the account. A storefront with a registered account page separate from its purchase page uses that
  account page. The sign-in confirmation can resend through the ordinary rate-limited request. An empty
  account offers sign-in with another email and links to verified storefront support when available.
* Before sign-in the purchase view shows the public brand identity, the matching product's name and
  available downloads or a recovery prompt. When a single product ZIP or an included bundle ZIP is
  available, the view shows the product's Install step if it has installation instructions. The final
  step is Activate when activation instructions are set and License key otherwise. It exposes no key,
  customer identity, plan, sites, or other purchases. A single-file proof, including a previously issued
  bundle archive proof, stays valid only for its exact signed ZIP and original expiry. A bare reference
  shows purchase metadata. Unavailable or expired links can start the ordinary email sign-in flow with
  that reference. After sign-in, the account checks that the authenticated customer owns that exact
  license in the brand before showing its key or offering fresh downloads through the normal customer
  account operation.
* A bundle lists the latest eligible stable ZIP for each product included by its current plan grants,
  then, under its own label, the file its plan gets from the latest stable release of the bundle's own
  product that holds a file the seller uploaded, of any file type. Each signed URL binds one file to the
  license and, for guests, expires with the purchase grant. Missing or yanked files follow the normal
  release rules and unavailable files are omitted. A bundle owner can download the same files from the
  purchase page after sign-in or from the existing account card.

## Checkout return

New checkouts can return to a branded `/purchase/` page with an opaque Ownkey checkout reference when the storefront is registered for split purchase and account pages. Other brands use the existing account success URL. [Renewal checkouts](#renewal-confirmation) return to the license in the account. The purchase frame reads `GET /app/account/{brand}/checkout/status?checkout={reference}`, which returns `state` by default, plus `license_id` with `state: "paid"` when the checkout has a license. The optional `signal=purchase-completed` query also returns `purchase_completed: true` for a paid new purchase. An applied verified payment is `paid`. An open checkout within its payment window is `processing`. Missing, unknown, expired and other-brand references are `unavailable`. A return page opened with no `checkout` parameter, no purchase link and no sign-in link sends the buyer to the brand's account page instead. The return page shows one centered status: a mark, a title, one muted line and its actions. It checks every 2 seconds while the state is `processing` ("Confirming your payment" / "This usually takes under a minute."), offers Check again as a quiet text action after 20 seconds, and after 30 seconds without an answer stops and shows "Taking a little longer" / "We'll email your download link when it's ready." with Check again, which checks for another 30 seconds. On `paid` the spinner closes into a check and the page shows "You're all set" / "We've emailed you the download link." with "Open your account", the brand's account URL with `license` set when the status names one. A status that does not load shows "We couldn't check your payment" / "Give it a moment and try again." with a Check again button. An `unavailable` reference shows "We can't find this payment yet" / "It may still go through in a few minutes.". These two show Contact support when the brand has a support URL; processing and paid show neither Contact support nor All purchases. Each time the page shows `paid`, it fires the payment celebration once ([Embedding](#embedding)). The reference grants no account or download access. A storefront can opt in through `data-purchase-events="1"` on the account script. The embed removes the checkout parameter from the address bar, retains the reference in history for reload, and emits `ownkey:purchase-completed` only after payment of a new purchase is verified by the registered frame.

## Renewal confirmation

The checkout returns the customer to the account with `license` and `checkout` query parameters: the storefront's `/account/` when it is registered for a separate branded `/purchase/`, otherwise the brand's account URL. The account opens that license and reads `GET /app/account/{brand}/checkout/status?checkout={reference}`, which answers for every brand. While the state is `processing`, the license shows "Payment received, confirming…" in place of Renew and the account checks again every 2 seconds. On `paid` it reloads the license, shows "Renewed until <date>" and fires the payment celebration once ([Embedding](#embedding)), unless the license shows a failed payment or is disabled, which shows instead with its action. A reload that fails is retried on the next check, past the 10 minutes below. After 60 seconds without `paid` it says the payment was received and the license will update within a few minutes, keeps Renew hidden, and checks every 10 seconds for up to 10 minutes. The hosted sign-in link keeps a well-formed `checkout` beside `license`, so a buyer signed out by the checkout returns to the confirmation. The return URL sent to a provider's subscription pages leaves `checkout` out. An unknown, expired or other-brand reference shows the license as usual. The hosted account drops `checkout` from its address once the state settles; the embedding page keeps its address.

## First-party buyer sessions

Enable the proxy before adding `data-browser-session="1"` to the storefront's `embed.js` script.
Use the same brand ID, Ownkey API environment and canonical HTTPS origin on `/account/` and
`/purchase/`. Register the exact storefront origin in the brand's `embed_origins`. Use a
separate hostname, API environment and brand configuration for staging. Serve the opted-in
pages as top-level documents with `connect-src 'self'` for the same-origin request, plus the
existing permissions for the Ownkey script and frame. Bypass page caching when rolling out the
opt-in markup. The script needs Web Locks and BroadcastChannel for first-party mode and uses
the ordinary inline flow where these APIs are unavailable.

The embed resolves the proxy path against the storefront's origin and uses Fetch mode
`cors` to preserve `Origin` under `Referrer-Policy: no-referrer`.

The store serves only `POST /ownkey/session` without query parameters. If the storefront
requires a trailing slash, serve `POST /ownkey/session/` and put
`data-browser-session-path="/ownkey/session/"` on the inline script on both pages. Require
`Content-Type: application/json`, at most 4096 bytes, and an `Origin` equal to the store's
configured HTTPS origin. If the browser sends `Sec-Fetch-Site`, require `same-origin`.
Forward the JSON unchanged to the store's fixed Ownkey
`POST https://api.ownkey.dev/app/account/{brand}/browser-session` endpoint. Pin the API origin and
brand in server configuration. Forward the validated `Origin`, JSON content type and only
`__Host-ownkey-buyer` from `Cookie`, if present. Never accept an upstream URL or authorization
header from the client. Disable redirects, CORS, and caching at the store, CDN and upstream
fetch. Relay the upstream status, JSON, and any `Set-Cookie` header unchanged. Set
`Cache-Control: no-store` on every proxy response, including errors. Exclude request and
response bodies and cookies from proxy, CDN and application logs.

Send `{"operation":"browserSession.status","input":{}}` to check and renew the session. The
gateway accepts exactly `operation` and `input` in the JSON object, and rejects extra fields in
each operation's input. It supplies the brand from the route. Allowed operations and inputs:

| Operation | Input |
|---|---|
| `browserSession.exchange` | `{code}`, the code from the email fragment |
| `browserSession.status` | `{}` |
| `account.get` | `{buyer_view?}`, with `buyer_view: true` to use product key delivery |
| `browserSession.logout` | `{session_id}` from exchange or status |
| `purchase.recover` | `{scope, buyer_view?}`, with the purchase reference or signed purchase proof and `buyer_view: true` to use product key delivery |
| `account.deactivateSite` | `{activation}` |
| `account.deactivateDevice` | `{activation}` |
| `account.releases` | `{license}` |
| `account.downloadLink` | `{license, product?, version?}` |
| `account.receiptLink` | `{payment}`, a payment on one of the buyer's licenses for the bound brand |
| `account.renew` | `{license}` |
| `account.manageSubscription` | `{license, return_url?, page?}`, a same-origin return URL if supplied, and one of the subscription's `manage_pages` |

One customer can open `account.manageSubscription` and receipts that come from the provider 60 times
a minute in total. After that they reply HTTP 429 `rate_limited`.

Copied Lemon Squeezy receipts open from private storage through a temporary Ownkey URL, including
after the connection closes. Until a receipt is copied, an open connection can still return its
stored Lemon Squeezy link. Before closing a connection, complete the [receipt archive check](runbooks/receipt-backfill.md).
Copies are kept for 10 years after the year of payment and deleted earlier on the buyer's request;
a deleted copy is not copied again.

The iframe requests the email directly with
`POST /app/account/{brand}/browser-session/sign-in-links`. Its JSON is `{email, return_url}`,
where the return URL is on the brand's registered storefront origin. This route uses the
usual per-IP and per-email limits and replies `{"sent":true}`. When a proxy reaches its
exchange rate limit, exchanges require an indexed check for a usable code before they can
write a session. Invalid attempts on that proxy receive HTTP 429 `exchange_limited` while
buyers with valid codes can still sign in.

Exchange and status reply
`{"ok":true,"session_id":"ses_…"}`. The session ID identifies the session for logout and grants
no access. Logout replies `{"ok":true}`. Account and purchase operations return their registry outputs. Errors use
`{"error":{"code":"…","message":"…"}}`. A missing, expired, revoked or wrong-audience
credential receives HTTP 401 `invalid_session` without a cookie. A storefront code is valid
for one hour, works once, and is bound to the brand, exact storefront origin and Ownkey
environment. Existing inline email codes can still exchange through the in-memory flow.
Public checkout status, purchase proofs and embed tokens use the direct account endpoints.

The Worker records failed sign-in exchanges in Analytics Engine with a random attempt ID,
transport, HTTP status and an allowlisted error code. Storefront exchange errors include the
attempt ID as `sign_in_attempt` so the proxy can relay it. Hosted exchange errors carry it in the
`X-Ownkey-Sign-In-Attempt` header. The account page reports the failure category and status
with that ID when available. A failure without a reply gets a separate random ID. Reports omit
email addresses, URLs, sign-in codes, cookies and request bodies. Reports are best effort.
See the [sign-in diagnostics runbook](runbooks/sign-in-diagnostics.md).

The gateway sets `__Host-ownkey-buyer=<opaque>; Path=/; HttpOnly; Secure; SameSite=Strict;
Max-Age=2592000` on exchange and authenticated activity. The browser stores it on the storefront
host. Ownkey stores its digest bound to the issuing brand, storefront origin and API
environment. The credential appears only in cookie headers, and the bearer API rejects it.
Logout revokes the matching session before returning the same cookie with an empty value and
`Max-Age=0`. It is safe to retry logout. If another tab has replaced the session, the old
logout receives HTTP 409 `session_changed` without changing the cookie. Storefront tabs
serialize cookie requests and refresh their view after session changes. Every authenticated
request checks the deadline in Ownkey.

Run the Worker and browser checks from the repository root:

```sh
pnpm --filter @ownkey/web build
pnpm --filter @ownkey/worker exec vitest run test/browser-session.test.ts test/account.test.ts test/purchase-delivery.test.ts
pnpm exec tsx apps/worker/test/browser-session.browser.mjs --diagnostics-only firefox webkit chromium
pnpm exec tsx apps/worker/test/browser-session.browser.mjs chromium webkit
```

The browser test uses the Playwright installation at
`~/.cache/ownkey-verify/node_modules/playwright-core` or the directory in
`OWNKEY_PLAYWRIGHT`. Install its Firefox, WebKit and Chromium browsers before running the
checks. The harness uses a local HTTPS proxy, a dry-run Worker bundle and synthetic email. To verify an
installation, probe
the store route without a cookie and expect HTTP 401 `invalid_session`, `Cache-Control: no-store`
and no `Set-Cookie`. Verify both pages after reload and browser restart, use a test buyer on
staging before production, confirm a second tab loses access after sign-out, and follow a
valid purchase email link through All purchases.
