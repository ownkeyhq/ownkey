# Sign-in diagnostics

Ask for the time and time zone of the failed attempt. Query `ownkey_sign_in_production`
for that interval in UTC. Use `ownkey_sign_in_staging` for staging. Submit the query
through the [Workers Analytics Engine SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/)
with Account Analytics Read access.

```sql
SELECT timestamp, index1 AS attempt, blob1 AS source, blob2 AS transport,
       blob3 AS outcome, double1 AS status
FROM ownkey_sign_in_production
WHERE timestamp >= toDateTime('2026-01-01 12:00:00')
  AND timestamp < toDateTime('2026-01-01 12:05:00')
ORDER BY timestamp
LIMIT 100
```

Matching attempt IDs join a browser report to a Worker rejection. An unpaired browser
report indicates it had no Worker error ID to relay. The browser records `empty_code`,
`network`, `timeout`, `invalid_reply` or `http`. Status `0` indicates that the
report carries no HTTP error status. The Worker records an HTTP error status and
an allowlisted error code. The dataset has no email or buyer ID to filter by.

A link with its entire fragment removed opens the regular sign-in form. That visit
has no exchange to diagnose. A failed browser report and a failed Analytics Engine
write can also leave no row.
