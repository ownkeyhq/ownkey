# Ownkey for Zapier

This directory contains the client for the Zapier Developer Platform. It targets the Ownkey
automation API. The local checks use synthetic responses. They do not establish that a server
implements these routes or that a Zap has run. Do not upload the test archives.

## Check the client

From the repository root with the repository's Node and pnpm versions, npm and unzip:

```sh
pnpm --filter @ownkey/zapier test
pnpm --filter @ownkey/zapier test:archive
```

The first command checks the field mappings, sample records, permissions requested by the
client, and callback handling. The second installs the matching CLI and SDK in a disposable
directory, validates the schema, builds Test and Live archives and runs the packaged handler
with HTTP intercepted. It needs npm registry access, no Zapier login. It checks the HTTP logs
and errors as well as the returned fields. Repeat this check on SDK upgrades: the SDK can add
input fields and the secret hook URL to an authentication error.

The private test build uses `OWNKEY_ENVIRONMENT=test` both when generating the definition
(dashboard links) and in the Zapier version environment (requests). Never promote that version.
The production build uses `live` and only the production API. Do not store seller credentials
in either environment. The seller enters a dedicated key in Authentication.

## Contract to verify with the Worker

`GET /v1/automation/connection` reads the seller name, mode and scope. All other requests
use JSON POST under `/v1/automation/` so buyer inputs never enter query strings. The server
must authorize each request using the registry, regardless of which fields the editor shows.

| Request | What to check |
|---|---|
| `catalog` | List brands, products by brand, plans by product. Return `{items: [{id, name}], next}` with a null final cursor. Verify search and paging in the editor and reject mismatched parents on writes. |
| `find-customer`, `find-license`, `find-activation`, `find-release`, `find-release-asset`, `list-license-entitlements` | Return `{items: []}` on a miss, one item on an exact match, and a conflict for ambiguity. Verify the bundle's product list and nullable dates. Never return keys or download links. |
| `create-customer`, `create-license`, `renew-license`, `suspend-license`, `reinstate-license`, `update-license-limit`, `deactivate-site` | Return a single record. Retry the original inputs after a lost response, then change one input with the same reference. Check the ledger, access, delivery email and event counts, not just the HTTP response. |
| `hooks/subscribe`, `hooks/unsubscribe` | Bind a subscription to its credential, event and filters. Return only its ID on subscription. Removing one Zap must not affect another. |
| `hooks/recent`, `hooks/resolve` | Return `{items: [...]}`. Recent records come newest first. A hook carries only a delivery ID. Resolve at most one event against the authenticated subscription in [bundle.subscribeData](https://docs.zapier.com/integrations/build-cli/core#bundlesubscribedata). Reject a different seller, credential or subscription. |

Use stable event IDs in downstream deduplication. A successful HTTP response from Zapier
means the notification arrived, not that the next app completed its work.

## Before release

1. Run `pnpm ci:local` on the clean candidate. Prove the three workflows below with synthetic
   data against the Worker, including a dropped queue send and a worker restart. Check the
   event history, exports, HTTP logs and errors for credentials, addresses and private links.
2. Get separate approval for the Ownkey deployment and team access before uploading a private
   version, inviting testers or granting account access. Keep the test environment private.
3. For the production candidate, check the API reference covers every route above. Use a
   company-domain app administrator and a separate, non-expiring Ownkey seller for
   `integration-testing@zapier.com`. Grant no access to other sellers. Document the sign-in
   link flow through the review channel. Never put credentials in evidence or issue comments.
4. Run each visible operation in an enabled Classic Zap owned by an app administrator.
   Include both branches of Find or Create Customer. Record the version, operation, time,
   result and a restricted history reference, without input or output data. Check at least
   three distinct users have enabled Zaps with recent successful runs. Editor tests do not
   count. Run the connected validation and check S001, S002 and T001 before requesting review.
5. Get explicit approval to submit. While the version is Pending, the integration is still
   private. Check the actual directory entry and a new connection in Beta, then verify the
   Public status independently. Keep a Zap on the previous version for upgrade testing.

| Workflow | Expected result |
|---|---|
| Issue two external orders for the same buyer and plan. Replay one. Find the second by subscription and renew twice with the same invoice. Suspend and reinstate it. | Two distinct licenses, one added period on the second. No new sale. Activation and update access follow the suspension. |
| Use a connected provider, record Payment Received in a test sheet, then refund and replay. | One grant and one payment event. Use event ID to find the row. Refund only the affected period. A stale command cannot restore access. |
| Queue an expiry warning, renew before delivery, then let a different license lapse after grace. Publish a release to two filtered Zaps and switch one off and on. | No stale warning, one expiry, no draft announcement. Exercise a retry, 410, revocation and independent subscriptions. No backfill on enable. |

## Listing draft

- Name: Ownkey
- Description: Ownkey is a software licensing service that helps developers issue licenses, manage activations and deliver updates.
- Website: https://ownkey.dev/ · [API](https://ownkey.dev/docs/rest-api-gondg) · [Help](https://ownkey.dev/docs) · [Privacy](https://ownkey.dev/privacy/) · support@ownkey.dev
- Logo: use the [dashboard mark](../web/src/dashboard/icons/icon.svg) as a square transparent RGBA PNG, at least 256 × 256. Check both light and dark backgrounds.

Recheck the [build guidelines](https://docs.zapier.com/integrations/publish/integration-build-guidelines),
[validation checks](https://docs.zapier.com/integrations/publish/integration-checks-reference),
[submission requirements](https://docs.zapier.com/integrations/publish/integration-publishing-requirements)
and [public lifecycle](https://docs.zapier.com/integrations/publish/public-integration) at release time.

## Stop and recover

Pause the affected Zaps before changing their connections. If a key may be exposed, revoke it
immediately. Keep provider webhooks and payment processing running. Do not delete licenses,
periods, external references or replay records. Disabling a Zap does not undo completed writes.

Stop promotion of a bad version. Keep the last working version available and test a corrected
version privately before moving affected Zaps. If the Worker must roll back, use the approved
release path with the last compatible build. Leave additive tables in place. Reconcile missing
orders and invoices against the store during the pause. Replay only confirmed gaps with the
original references and timestamps. Check for an existing destination row before replaying a
delivery. Reconnect one test Zap first and verify its event ID, term and email count.
