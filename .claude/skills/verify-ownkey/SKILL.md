---
name: verify-ownkey
description: Run the local Ownkey Worker and verify the seller dashboard in Chrome with synthetic data. Use for dashboard changes, screenshots, and checks across seller roles, color schemes, and viewport widths.
---

Run commands from the checkout root with `node .claude/skills/verify-ownkey/verify.mjs`.

| Command | Behavior |
| --- | --- |
| `serve --port P` | Runs the local Worker in the foreground on port P. Use Ctrl+C to stop it. |
| `start` | Starts the Worker in the background or reports that it reused one from this checkout. |
| `doctor` | Checks the install, Worker, browser prerequisites, and saved full-owner session. Run `seed` to establish the session on a fresh checkout. |
| `seed` | Inserts or refreshes the synthetic fixtures and checks the current dashboard's read operations through the Worker. |
| `signin --seller full\|empty --role owner\|support` | Prints a one-time local dashboard sign-in link, usable for 15 minutes. The empty seller has an owner. |
| `shot --path '/path?query' --out /tmp/page.png` | Saves a full-page screenshot. Repeat `--click <selector>` to interact with the page first, add `--hover <selector>` to capture a hover state, `--eval '<js expression>'` to print its JSON result, such as element boxes, and repeat `--press <key>` to press keys after it, such as `ArrowLeft` on an element the expression focused. Also accepts `--seller full\|empty`. |
| `list [--affected <base>]` | Lists features, optionally scoped to changes since the base. Unmapped changed files appear on standard error. |
| `check <id>...\|--all [--out <dir>] [--block <url glob>]` | Walks each feature, checks the URL and visible proof, and saves screenshots. Seed fixtures for signed-in and buyer account checks. Blocks matching requests when asked. |
| `telemetry-startup` | Checks that the compiled dashboard reports a synthetic dependency error to Sentry before React mounts. Chrome intercepts the Sentry request locally. |
| `bench [<flow>...]` | Times what a person waits for in each dashboard and buyer account flow. See [Bench](#bench). |
| `map` | Checks route coverage and verifies that each feature's code globs match files. |
| `stop` | Stops the background process started by `start` and waits for its listener to close. A reused foreground server stays running. |

For a new checkout, run `pnpm install`, then `start`, `seed`, `doctor`, and `check --all`.
Run `stop` when the verification is finished. `check` and `shot` also start the Worker if needed
and rebuild dashboard assets when reusing it, so the browser sees worktree edits. Pass
`--width <px>`, `--theme light|dark`, or `--role owner|support` to either browser command.
The default is 1280px, light, and owner. Run `shot --path '/customers/cus_verify01'` to open the seeded customer drawer. A `--path` under `/account/brd_verifystudio` opens the hosted buyer account signed in as the account buyer `buyer-52@example.test` (`cus_verify52`), not `buyer@example.test`. That buyer holds only `VERIFY-ACCOUNT-BUNDLE`, `-EDD`, `-EDD-ONLY`, `-EDD-PAST-DUE`, `-EDD-PAUSED`, `-EDD-RENEW` and `-RETAINED`, so a test plan for the hosted account names these keys.

The email sign-in hop that carries `return_url` to the hosted account cannot be walked locally. `signInTarget` in `packages/core/src/account/brand.ts` accepts only an https return URL, and the local API is http, so the `license` and `checkout` parameters are dropped. A QA plan for that hop runs on staging.

The CLI uses the installed Google Chrome binary at
`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` in headless mode, or the binary
`OWNKEY_CHROME` names, such as `/usr/bin/chromium` in an orb. Install the driver
with `npm i --prefix ~/.cache/ownkey-verify playwright-core` or set `OWNKEY_PLAYWRIGHT` to the
absolute path of an existing `playwright-core` package directory. The CLI stores separate browser
sessions by seller and role in an OS temp directory keyed by checkout and port. It exchanges a
synthetic sign-in code through the real dashboard and renews a saved session after `/app/me`
returns 401. No email is needed.

The port comes from `--port`, `OWNKEY_PORT`, the `web` entry of `.claude/launch.json`, or 3700,
in that order. `serve` builds `@ownkey/web`, applies local staging D1 migrations, and runs
`wrangler dev --env staging --local` from `apps/worker`. The local Worker uses
`PROVIDER_CONNECTION_MODE=all` so synthetic live-mode connections can participate in renewal
routing. Use only synthetic connections in this verifier. Hosted staging uses sandbox providers only.
The local app and API use
`http://app.localhost:<port>` and `http://api.localhost:<port>`, or the origins in
`OWNKEY_APP_ORIGIN` and `OWNKEY_API_ORIGIN`, such as the two portals of an Amp orb. Signing up is disabled. Wrangler
stores local D1, R2, and queue data in the checkout's ignored `apps/worker/.wrangler/`. When
`apps/worker/.dev.vars` is absent, the CLI creates it with random local credentials. Each checkout
has its own ports and data. The background Worker log is in the verification temp directory.

## Seed

- `full` has `owner@example.test`, `admin@example.test`, and `support@example.test`, two brands,
  and active Polar and Paddle Classic connections, a legacy Lemon Squeezy connection, and an
  EDD import source and a live legacy Paddle Classic connection.
  One brand has a long name, a synthetic logo URL, a primary color, and an inclusive-tax warning.
- The three products include Publisher Bundle, whose annual plan grants the other two, and Studio
  Themes, which has no plans. Plans and provider prices use USD and EUR. The bundle has stable,
  beta, and yanked releases and a plan-specific asset that replaces a shared one. Assets have
  metadata in D1 for listing. The buyer regression fixture also has a synthetic ZIP in local R2.
  The fixtures use synthetic provider credentials.
- The 59 customers include a 254-character email, a 120-character name, and customers with no
  licenses and 12 licenses. `buyer@example.test` has the key `VERIFY-DEMO-01` with 50 active sites and 8 sites that were active for 12 days within the last 30 days,
  a second license expiring in 10 days, USD and EUR payments with tax, fees and refunds, and sent
  emails. Maria Chen supports partial email and name searches. Payments include a chargeback
  and a partial refund on a payment without a customer, a license, or reported tax, fee and net.
  Other licenses represent past-due, expired, disabled, and lifetime cases, and `VERIFY-MANY-12`
  has an active Polar subscription that will charge. The account buyer also has `VERIFY-ACCOUNT-EDD`, an EDD-bound monthly license that ends in 20 days with an active Paddle Classic subscription. `VERIFY-ACCOUNT-EDD-PAUSED` and `VERIFY-ACCOUNT-EDD-PAST-DUE` are expired EDD licenses whose Paddle Classic subscriptions are paused and past due. `VERIFY-ACCOUNT-EDD-ONLY` is an expired annual EDD license with only imported EDD payments in USD and no subscription. The synthetic live Classic connection is legacy, so this license renews through the brand's Polar connection at its last paid price. A renewable
  annual license has an open synthetic checkout URL that the Worker reuses without calling Polar.
- Overview has 40 payments over 90 days for six customers of the main brand. Polar purchases and
  renewals use USD, and EDD purchases and their Paddle Classic renewals use EUR. Workshop's only payment is the legacy Lemon Squeezy one with a partial refund.
- Activity includes two processed, two failed, and one pending provider event, and two open
  match items and one resolved item. The open items can be linked from a stored Polar migration
  event or an unlinked Polar subscription. Re-running `seed` restores both to open.
- `empty` has `new@example.test` as owner, `newsupport@example.test` as support, and no business
  data. Use it to check first-run screens.

Fixtures upsert fixed ids in local D1. Re-running `seed` refreshes the fixture rows and keeps
saved sessions. The read checks exercise dashboard POST operations as the full owner.
The Workshop's Lemon Squeezy connection has three completed parts, paused payments, and an
older failed files run. Seeding clears the Studio connection created by the Connect walk. The
Studio EDD source has a ready job whose snapshot has expired.

## Bench

`bench` starts its own Worker with its own database under the verification temp directory, so
give it a port no other Worker uses: `bench customer license --runs 5 --port 3791`. It seeds a
synthetic store with several thousand licenses and needs http origins, so unset
`OWNKEY_APP_ORIGIN` and `OWNKEY_API_ORIGIN`. Local D1 and the local network answer at once;
`bench` adds the round trips a deployed Worker and a remote browser pay. The browser reaches the
Worker through an HTTPS front on the next port, which adds the HTTP/2 and compression of
Cloudflare's edge. `--keep-data` makes used buyer sign-in codes valid again.

Each row is the median in milliseconds from the action: `first` painted change, `ready` when the
content the person came for is painted, `settled` at the last change. `waiting` is the time a
skeleton was on screen, `shift` the layout shift, `gap` the longest time between two frames.
`--hold 1500` delays every operation response after the action, `--film <dir>` saves the frames,
`--json <file>` keeps the samples, and `--keep-data` reuses the seeded database. Flows live in
`bench-flows.mjs`.

## Revenue reports

Before merging a change to the amount source of an existing money report, use a read-only
production query to compare coverage of the old and new sources by provider and currency for
the report's existing population. Check sales and adjustments, keeping verified zero separate
from a missing amount. Record only pass or fail without amounts, counts, or identifiers.
Through the local Worker and seller dashboard, verify how the report handles an amount that
arrives later, a missing amount, a verified zero, and a mixture of known and missing amounts.

## Feature map

Update `features.json` in the same change that adds, moves, or removes a reachable dashboard
surface. Use selectors that prove the resulting view or action and include the data layer in
each feature's `code` globs. Run `check license-period-exact-submit` explicitly to verify the
exact-date write. It extends a synthetic license and is excluded from `check --all`. A step can
also pick synthetic files (`{ "files": "<file input>", "value": [{ "name": "a.zip", "size": 1048576, "fill": 1 }] }`),
lift a `--block` route (`{ "unblock": true }`), or save an intermediate screenshot beside the
feature's (`{ "shot": "<suffix>" }`), or go back in history (`{ "back": true }`). A browser dialog
(`confirm`, `beforeunload`) fails the feature. The release upload walk writes too: after `seed`, run
`check release-publish-files-fail --block '**/app/uploads/*agency*'`, then
`check release-add-files-retry`; version 9.9.2 can be published once per local database. Those walks use the upload path through the Worker. Start the Worker with `OWNKEY_DIRECT_UPLOAD=1` to use direct uploads instead, as production does, and to show Replace beside a release file. The signed URL points at a synthetic R2 account, so an upload fails unless the browser maps `*.r2.cloudflarestorage.com` to a local server. With the flag on, run `check release-replace-file-fails` to check the form and its failure. If `list --affected` prints `unmapped`, run `check --all`.
Extend the CLI when verification needs a new command.

A `respond` step whose route no request matches before the proof fails the feature, so a glob that misses the op cannot let the real write through.

To supply synthetic JSON for an op, add a step such as
`{ "respond": "**/app/ops/imports.lemonsqueezy.run", "with": [{ "status": 200, "body": { "done": true, "wait_seconds": null, "runs": [] } }] }`.
The step serves responses in order and repeats the last one for later matching requests in the
same feature, including after reload. Add it before the action that sends the request.

Run `check licenses-list-mobile` to check that the seeded license list and its table stay within
the viewport. This feature uses a 320px viewport and runs in `check --all`.

After seeding, run `check forced-colors-popover forced-colors-menu forced-colors-dialog
forced-colors-drawer` to open the dashboard surfaces with Chrome's forced colors active and
check the computed outline against the system palette. Run `check buyer-account-site-paths
buyer-account-bundle-limit buyer-account-lifetime-download` for the hosted buyer account.
These features run in `check --all`. The buyer checks use a fresh local sign-in code for each
scenario. The expired license downloads the synthetic ZIP through the Worker.

For EDD, a files step can use `{ "fixture": "edd-envelope" }` as its file spec. It builds a synthetic
envelope for the seeded Studio product and plan. An op response can use `{ "passthrough": true }`
to reach the Worker or `{ "hold": true }` to leave the request unresolved through navigation.
Set `"after"` to a visible selector to release a response when the page reaches that state.

After `check product-edit-instructions` saves the fixture Markdown, run
`buyer-instructions --out <dir>` to check the local purchase email outbox, hosted and embedded
purchase page, and the buyer's installation card. It uses the same viewport and theme options.
