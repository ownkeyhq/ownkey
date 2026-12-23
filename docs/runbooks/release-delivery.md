# Release delivery

Signed and EDD download links support a single byte range after authorization. Clients can send
`If-Range` with the strong ETag from a previous response. The Worker sends the full object for a
stale validator or an unsupported range form. Resume with a fresh signed link if the previous one
expired.

## Usage and alerts

The Worker sends delivery events to `ownkey_delivery_staging` or `ownkey_delivery_production`.
The seller index is a keyed pseudonym. It changes if the download signing key rotates, so usage
estimates can be split across two indexes during that month. An invalid or expired token, or a
signed claim for a missing asset, enters the unattributed group. The event carries the route
(`blob1`), method (`blob2`), whether the client sent Range (`blob3`), response status (`double1`)
and the seller's current threshold on that request (`double2`). It contains no buyer identifiers.

A delivered request is a GET that receives 200 or 206, including an interrupted stream or a
retry. HEAD remains visible separately. Group by HTTP status to see refused, throttled and
unsatisfiable requests. Analytics Engine samples high-volume data on write and read, so weight
each row by `_sample_interval`. Treat totals as estimates for operating the service.

The existing operational-alert job queries delivery at 00:20 UTC. It uses the latest observed
threshold for each seller and UTC month. On the first day of the month it also checks the prior
month. An account that stays above its threshold can trigger the alert on successive days. Trial
alerts at 10,000 accepted requests. A paid tier alerts at 100 requests per valid key in its
limit, and at no fewer than 100,000: Start and Indie at 100,000, Grow at 250,000, Studio at
500,000, Pro at 1,000,000, Business at 2,500,000, Scale at 5,000,000 and Scale 100K at
10,000,000. Inactive and operator-managed sellers have no plan threshold. The alert sends a
generic message to the existing operator inbox. Configure the inbox and the account-scoped
Analytics Read token as described in [operational alerts](../../scripts/operational-alerts.md).
Confirm the dataset exists after the first download in each environment.

Use the following query with the [Analytics Engine SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/).
Use the staging dataset for synthetic traffic. Keep pseudonyms and counts in the operator
environment.

```sql
SELECT index1, blob1 AS route, blob2 AS method, blob3 AS request_kind, double1 AS status,
       sum(_sample_interval) AS requests
FROM ownkey_delivery_production
WHERE timestamp >= toStartOfMonth(now())
GROUP BY index1, blob1, blob2, blob3, double1
ORDER BY requests DESC
```

There is one Analytics Engine write attempt per request. Full GET and HEAD each use one R2 read.
A satisfiable range normally uses a metadata read and a ranged read. The metadata read supplies the
actual length for legacy objects, and the conditional read prevents stale metadata from producing
an inconsistent partial response. A denial before R2 incurs no R2 read. Compare measured Workers
requests and CPU, D1 reads, R2 Class B operations and analytics volume to billing. See
[Analytics Engine pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/).

The initial throttle is 120 authorized GETs per 60 seconds for the same client IP, asset and
license or EDD activation. The legacy signed form without a license uses the client IP and asset.
It applies equally to full and range requests. The limit is approximate and local to a Cloudflare
location. A 429 includes `Retry-After: 60`. The monthly alert causes no delivery cutoff or billing
change. See [Workers rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).

## Staging measurement and production acceptance

Coordinate an independent staging window. Use synthetic buyers and a deterministic artifact.
Record Worker request count and CPU from Cloudflare Analytics over matched idle and test windows.
Send full GETs and valid ranges in separate windows, then compare R2 Class B and D1 read deltas
with the weighted delivery counts. Use two clients to check that one throttled client leaves the
other able to download. Include a revoked license, yanked release and expired link. Delete the
synthetic release and test accounts after the window.

The read-only production check is `node scripts/check-production-delivery.mjs`. Set
`OWNKEY_DELIVERY_FIXTURE` to the path of a private JSON file with `url` (a valid signed link for
a synthetic entitled production buyer, to a file that was never replaced), `size` (the artifact's
length), and `firstByte` (the
expected byte as an integer). The check prints PASS or FAIL and reads a single byte. Keep the
fixture out of Git and remove it after use. The check needs an existing synthetic buyer and
artifact, and does not create them. Without that fixture, production Range acceptance cannot
be verified using only public requests. The staging measurement also requires the deployed
stage, an isolated test window and access to the Cloudflare counters.
