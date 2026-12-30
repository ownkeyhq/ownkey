# Billing

## Buyer payments

[Licensing](licensing.md#renewals) defines the paid term and locked renewal price. The
[provider reference](provider-reference.md) defines how each provider takes payments and
delivers subscription updates.

Connection creation records the tax behavior when Polar supplies a recognized setting. A failed read or
an unknown setting leaves the policy null. `connections.test` verifies the provider account and
refreshes the policy after a successful read. Lemon Squeezy does not expose a store tax policy through
its API.

Payment tax, fee and net amounts use the payment currency. Tax, fee, net and tax behavior are
nullable and use evidence for the specific payment. Refund evidence fields are reserved for
individual refunds. Cumulative provider snapshots still inform entitlement changes. Addresses,
tax identifiers, cards and invoices stay with the provider.

The ten-minute schedule revisits Polar payments with missing proceeds, including historical
records with an active or legacy connection. It fills the amounts from the paid order when the
order, pre-tax amount and currency match and the fee has settled.

## Seller dashboard and reporting

The dashboard uses the operation registry for seller workflows. Chart queries such as
`overview.chart`, `overview.validLicenseHistory` and `overview.productionSiteHistory` are
specific to the dashboard. List search, filters and sorts also belong to the public API.

The seller dashboard shows Revenue in Overview, Products and Customers. It uses verified
seller proceeds and debits where available. It uses recorded sale and refund amounts for
the remaining payments and adjustments.
Recorded payment amounts normally exclude tax. Historical imports can retain an amount
including tax until provider evidence establishes the pre-tax amount. Recorded live refund
debits use the remaining payment balance after archived adjustments. Totals group by
currency.

A payment belongs to its product's brand, so one provider account can serve several brands. A
payment without a license belongs to its connection's brand. The public overview, both payment
lists and Customers follow the same rule. An adjustment follows its original sale under the
brand filter and, in the dashboard, under the provider filter. The public overview applies the
provider filter to the adjustment's own connection and leaves out archived Paddle adjustments. The
Overview chart and Top products use the selected currency, and Products can show each available
currency.

A dashboard report covers a rolling period, chosen UTC days from 1 January 2000 on, or all time,
which starts at the first payment or license of the seller or of the chosen brand. A range that
starts on the 1st compares with the same days of the months before it, so November compares with
October and 1 to 25 December with 1 to 25 November. Any other range compares with as many days right
before it. The Overview chart draws both. A day that the shorter month lacks, such as 31 October
beside November, is missing from a daily chart and counts in the total, the last week and the month.

Payment rows and payment details show verified net proceeds when available. If net proceeds are
unavailable, they show the recorded sale amount. Rows identify the basis in a tooltip. Payment
details label the headline as Net proceeds or Sale amount and keep the tax, fee and net
breakdown. The dashboard's largest-net sort ranks verified proceeds first and puts payments
without them last. The public overview and payment sort keep their original accounting basis.

A payment's order and subscription, a license's subscription and a customer's provider account link to
the record in the provider's seller dashboard, opened in a new tab, wherever a verified template exists
([Dashboard links](providers.md#dashboard-links)); elsewhere the external ID shows alone.

## Hosted plans

Ownkey's hosted service uses Polar and starts with a 14-day trial that requires no card.
The owner can subscribe in **Plan and usage** at any time, during the trial or after it. The first charge
is made at once and the paid period starts that day, so the rest of the trial is not added to it. An
unfinished checkout changes nothing: the trial goes on to its date, and the owner can resume the checkout.
When Polar revokes a subscription before the trial's date, the seller is back in the trial until then.
The [hosted tier definitions](../packages/core/src/billing/tiers.ts) specify the USD price,
license threshold, and storage allowance for each paid tier. The yearly price is ten times
the monthly price. Above Scale 100K the API reports `custom`, priced by agreement. See the
[hosted billing runbook](runbooks/hosted-billing.md) for configuration and sandbox checks.

* A daily Cron writes the count of valid licenses (`active`, with `paid_until` in the future or null) to `usage_daily`. [Buyer trials](desktop-plans.md) do not count toward the hosted tier.

* The limit is soft. When the daily count exceeds a hosted tier, the seller's owner gets one email. The
  daily Cron moves the seller to the next recorded tier after at least 30 days from the notice if the
  count is still over the limit. A count at or below the limit resets the clock. Above Scale 100K the
  email directs the seller to support.

## Trial limits

A seller on the free trial shares the service within three limits. An ended trial keeps them until the
seller pays, and they return with a trial that goes on after a revoked subscription. A paid plan lifts
them with the next request, and operator-managed sellers have none.

* **Requests:** 1,200 a minute to the API, MCP, and dashboard operations, counted per Cloudflare location. Each
  call of an MCP batch counts. A request over the limit gets HTTP 429 `rate_limited`. License and update
  checks, buyer accounts, downloads, and payment events do not count. **Plan and usage** has a count of its
  own, so a seller over the limit can still open it and pay.
* **Payment events:** an allowance of 100 MB that refills evenly over 24 hours, shared by the seller's
  connections. An event counts as at
  least 4 KB. An event that does not fit is not stored and gets HTTP 429 `trial_event_limit`, so the
  provider [sends it again](providers.md). A repeat of a stored event is always accepted.
* **Licenses:** 10,000, including expired and disabled ones. The API, Zapier, and imports then refuse a new
  license with HTTP 409 `trial_license_limit`. An import can go over by the page it is writing. After an
  upgrade, Continue finishes it: a Lemon Squeezy import reads its licenses again, and an EDD import goes
  on from the same place while its snapshot lasts, 24 hours. A
  payment still creates its license. Existing licenses keep working.

**Plan and usage** shows a trial seller these limits, and the owner can subscribe there to lift them. A
seller with more licenses than the largest tier asks support for a Custom plan.

## Release storage

* Release storage uses decimal GB. Trial allows 1 GB per file and 5 GB in total. Every paid tier allows
  5 GB per file and the total storage of its recorded tier. The active hosted tier comes from the seller
  plan or trial expiry. Operator-provisioned sellers with no hosted plan or trial stay operator-managed.
  Trial expiry stops new writes without changing download eligibility.
* Committed bytes include every stored release asset, including yanked and beta assets. Reservations
  count until publication or cleanup. Plan grants add no bytes. Writes that would exceed either limit
  are refused before R2 receives the file. A downgrade preserves existing files and download
  eligibility.

* [Removing a release file](releases.md) frees its quota after R2 deletion succeeds. A failed
  removal can be retried.

* `releases.storageUsage` (`GET /v1/storage/usage`) gives the authenticated seller their plan limits,
  committed and reserved bytes, available capacity, and committed and reserved bytes per product.
