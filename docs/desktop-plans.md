# Desktop plans and buyer trials

Set features on a plan when the app needs to distinguish what a buyer can use. Issue a trial
when the buyer should have that plan for a fixed number of days without making a purchase.
Both actions require a seller admin. Never put the seller's API key in the app.

## Plan settings

`plans.desktop` (`GET /v1/plans/{plan_id}/desktop`, seller read access) returns the current
settings. The default is `{"features":[],"offline_days":0}`. To replace both settings, call
`plans.setDesktop` (`PUT /v1/plans/{plan_id}/desktop`) with a JSON body like this:

```json
{"features":["pdf.export","team-sync"],"offline_days":7}
```

* `features` is an ordered list of up to 64 distinct names. Each is 1–64 characters and matches
  `[a-z][a-z0-9_.-]*`. Use `[]` to clear the list. The app enforces these names. They do not
  change the products, files or activation slots the plan grants.
* `offline_days` is an integer from 0 to 30. Zero requires online checks. A positive value is
  the longest an app may rely on a signed offline license. Saving a policy does not configure a
  signer. Without the operator's `OFFLINE_SIGNING_KEY`, `devices.check` returns `offline_license: null`.

Both reads and writes return the same two fields. A device check uses the current plan for
paid and trial licenses. A signed license includes those features and expires at the earlier of
the offline deadline and the paid or trial end. Grace does not extend offline access. **An
offline device keeps revoked rights and removed features until its next online check or signed
expiry, whichever comes first.** Only fall back to a verified offline license on a network
failure, never after an explicit denial. Pin the verification key separately in the app.

## Issue a trial

Call `licenses.issueTrial` (`POST /v1/licenses/trials`) on the seller's server:

```json
{"plan_id":"pln_example","email":"buyer@example.test","days":14}
```

`days` is an integer from 1 to 90. The response contains `license_id`, `key` and `paid_until`
(UTC, ISO 8601). Access starts at issuance, not first activation. Each day is exactly 24 hours.
Ownkey sends no trial email. Deliver the key privately if key delivery is enabled. Otherwise
direct the buyer to approve the app in their hosted account. Seller tools still show the key.
The buyer view omits a hidden trial key; the legacy `/v1/account` response uses an empty string
for that key. [Bundle visibility](licensing.md#products-plans-bundles-and-files) applies.

* There is one trial per seller customer and plan's own product, across all its plans. Ownkey
  trims and lowercases the email to find or create the customer. The license (`source = trial`)
  and its single period without a payment are created together in one D1 batch. Sales-only
  products cannot issue trials.
* A retry with the same buyer, plan and days returns the original key and end, even after
  expiry or disabling. It never restarts access. A different plan or duration for that same
  product returns `409 trial_exists`. A different product can have its own trial.
* The trial uses the plan's grants and activation limit. At `paid_until` it expires without
  grace, **even on a lifetime plan or a plan with lifetime downloads**. New activations,
  device access, updates and downloads stop. License-bound links are checked again when the
  file is requested, including range requests. Disabling a trial stops online access early.
* No card, checkout, payment, subscription, renewal email or automatic charge is created.
  Manual periods, locked renewal prices, license email resends and renewal checkouts are
  refused. To continue after a trial, start a normal purchase: it issues a separate key.
* Buyer trials do not count toward [hosted billing](billing.md#hosted-plans), daily usage or
  the overview's tier counts. They do not start or change the seller's own hosted trial.

Apply migration `0045` before enabling these operations. An older Worker does not enforce
trial restrictions. After issuing trials, keep the trial checks in place when rolling back
other desktop functionality.
