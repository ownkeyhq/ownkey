WITH events AS (
  SELECT e.id, e.seller_id, e.connection_id, e.received_at, e.type,
    CASE WHEN json_valid(e.body) THEN e.body END AS body
  FROM provider_events e
  JOIN connections c ON c.id = e.connection_id AND c.seller_id = e.seller_id
  WHERE c.provider = 'lemonsqueezy' AND e.status = 'processed' AND e.body IS NOT NULL
    AND e.type IN ('order_created', 'order_refunded', 'subscription_payment_success',
      'subscription_payment_recovered', 'subscription_payment_refunded')
    AND (c.mode <> 'live' OR json_extract(
      CASE WHEN json_valid(e.body) THEN e.body END, '$.meta.test_mode') IS NOT 1)
), candidates AS (
  SELECT e.*,
    CASE
      WHEN e.type IN ('order_created', 'order_refunded')
        AND json_extract(e.body, '$.data.type') = 'orders'
        THEN json_extract(e.body, '$.data.id')
      WHEN e.type IN ('subscription_payment_success', 'subscription_payment_recovered', 'subscription_payment_refunded')
        AND json_extract(e.body, '$.data.type') = 'subscription-invoices'
        THEN CASE WHEN json_extract(e.body, '$.data.attributes.billing_reason') = 'initial'
          THEN s.external_order_id
          ELSE 'invoice:' || json_extract(e.body, '$.data.id') END
    END AS payment_id,
    CASE WHEN e.type IN ('order_created', 'order_refunded')
      THEN json_extract(e.body, '$.data.attributes.urls.receipt')
      ELSE json_extract(e.body, '$.data.attributes.urls.invoice_url')
    END AS url
  FROM events e
  LEFT JOIN subscriptions s ON s.connection_id = e.connection_id AND s.seller_id = e.seller_id
    AND s.external_subscription_id = CAST(json_extract(e.body, '$.data.attributes.subscription_id') AS TEXT)
  WHERE json_extract(e.body, '$.data.attributes.status') IN ('paid', 'refunded', 'partial_refund', 'chargeback')
), receipts AS (
  SELECT seller_id, connection_id, payment_id, url,
    row_number() OVER (PARTITION BY seller_id, connection_id, payment_id
      ORDER BY type IN ('order_created', 'order_refunded') DESC, received_at DESC, id DESC) AS priority
  FROM candidates
  WHERE payment_id IS NOT NULL AND url GLOB 'https://app.lemonsqueezy.com/my-orders/?*'
)
UPDATE payments AS p
SET receipt_url = r.url
FROM receipts AS r
WHERE p.seller_id = r.seller_id AND p.connection_id = r.connection_id
  AND p.external_payment_id = r.payment_id AND r.priority = 1 AND p.receipt_url IS NULL;
