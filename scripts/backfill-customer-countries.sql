WITH known_countries(codes) AS (
  VALUES (' AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW ')
), events AS (
  SELECT e.seller_id, e.connection_id, e.type, c.provider,
    CASE WHEN json_valid(e.body) THEN e.body END AS body
  FROM provider_events e
  JOIN connections c ON c.id = e.connection_id AND c.seller_id = e.seller_id
  WHERE e.status = 'processed' AND e.body IS NOT NULL
    AND ((c.provider = 'polar' AND e.type = 'order.paid')
      OR (c.provider = 'lemonsqueezy' AND e.type = 'customer_updated'
        AND (c.mode <> 'live' OR json_extract(
          CASE WHEN json_valid(e.body) THEN e.body END, '$.meta.test_mode') IS NOT 1)))
), polar_candidates AS (
  SELECT p.seller_id, p.customer_id,
    UPPER(TRIM(json_extract(e.body, '$.data.customer.billing_address.country'))) AS customer_country,
    UPPER(TRIM(json_extract(e.body, '$.data.billing_address.country'))) AS order_country
  FROM events e
  JOIN payments p ON p.seller_id = e.seller_id AND p.connection_id = e.connection_id
    AND p.external_payment_id = json_extract(e.body, '$.data.id')
  JOIN customer_accounts ca ON ca.seller_id = p.seller_id AND ca.connection_id = p.connection_id
    AND ca.customer_id = p.customer_id
    AND ca.external_customer_id = json_extract(e.body, '$.data.customer.id')
  WHERE e.provider = 'polar' AND json_extract(e.body, '$.type') = 'order.paid'
), candidates AS (
  SELECT seller_id, customer_id,
    CASE WHEN length(customer_country) = 2 AND instr(codes, ' ' || customer_country || ' ') > 0
      THEN customer_country ELSE order_country END AS country
  FROM polar_candidates, known_countries
  UNION ALL
  SELECT a.seller_id, a.customer_id, UPPER(TRIM(json_extract(e.body, '$.data.attributes.country')))
  FROM events e
  JOIN customer_accounts a ON a.seller_id = e.seller_id AND a.connection_id = e.connection_id
    AND a.external_customer_id = json_extract(e.body, '$.data.id')
  WHERE e.provider = 'lemonsqueezy' AND json_extract(e.body, '$.data.type') = 'customers'
    AND json_extract(e.body, '$.meta.event_name') = 'customer_updated'
), resolved AS (
  SELECT seller_id, customer_id, MIN(country) AS country
  FROM candidates, known_countries
  WHERE length(country) = 2 AND instr(codes, ' ' || country || ' ') > 0
  GROUP BY seller_id, customer_id
  HAVING MIN(country) = MAX(country)
)
UPDATE customers AS c
SET country = r.country,
  updated_at = STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM resolved AS r
WHERE c.id = r.customer_id AND c.seller_id = r.seller_id
  AND NULLIF(TRIM(c.country, char(9, 10, 11, 12, 13, 32)), '') IS NULL;
