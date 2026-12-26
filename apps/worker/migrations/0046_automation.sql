CREATE TABLE `automation_commands` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`action` text NOT NULL,
	`reference` text NOT NULL,
	`target_id` text NOT NULL,
	`occurred_at` text NOT NULL,
	`input_hash` text NOT NULL,
	`response` text NOT NULL,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_commands_reference_unique` ON `automation_commands` (`seller_id`,`reference`);--> statement-breakpoint
CREATE INDEX `automation_commands_target_idx` ON `automation_commands` (`seller_id`,`target_id`,`action`,`occurred_at`);--> statement-breakpoint
CREATE TABLE `automation_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`source` text NOT NULL,
	`store_id` text NOT NULL,
	`order_id` text NOT NULL,
	`line_id` text NOT NULL,
	`subscription_id` text,
	`license_id` text NOT NULL,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`license_id`) REFERENCES `licenses`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_orders_line_unique` ON `automation_orders` (`seller_id`,`source`,`store_id`,`order_id`,`line_id`);--> statement-breakpoint
CREATE INDEX `automation_orders_subscription_idx` ON `automation_orders` (`seller_id`,`source`,`store_id`,`subscription_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `automation_orders_license_unique` ON `automation_orders` (`license_id`);--> statement-breakpoint
CREATE TABLE `automation_events` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`event` text NOT NULL,
	`brand_id` text,
	`product_id` text,
	`payload` text NOT NULL,
	`deadline_key` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_deadline_unique` ON `automation_events` (`deadline_key`);--> statement-breakpoint
CREATE INDEX `automation_recent_idx` ON `automation_events` (`seller_id`,`event`,`created_at`);--> statement-breakpoint
CREATE INDEX `automation_expiry_idx` ON `automation_events` (`created_at`);--> statement-breakpoint
ALTER TABLE `licenses` ADD `manual_limit_at` text;--> statement-breakpoint
ALTER TABLE `licenses` ADD `automation_grace_seen_at` text;--> statement-breakpoint
CREATE INDEX `licenses_seller_term_idx` ON `licenses` (`seller_id`,`paid_until`) WHERE "licenses"."disabled_at" IS NULL;--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `event_id` text REFERENCES automation_events(id) ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX `webhook_event_idx` ON `webhook_deliveries` (`event_id`);--> statement-breakpoint
CREATE INDEX `webhook_endpoint_idx` ON `webhook_deliveries` (`endpoint_id`);--> statement-breakpoint
CREATE INDEX `webhook_schedule_idx` ON `webhook_deliveries` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `webhook_history_idx` ON `webhook_deliveries` (`seller_id`,`created_at`,`id`);--> statement-breakpoint
ALTER TABLE `webhook_endpoints` ADD `api_key_id` text REFERENCES api_keys(id);--> statement-breakpoint
ALTER TABLE `webhook_endpoints` ADD `brand_id` text;--> statement-breakpoint
ALTER TABLE `webhook_endpoints` ADD `product_id` text;--> statement-breakpoint
ALTER TABLE `webhook_endpoints` ADD `disabled_at` text;--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_active_target_unique` ON `webhook_endpoints` (`api_key_id`,`secret`) WHERE "webhook_endpoints"."disabled_at" IS NULL;--> statement-breakpoint
CREATE INDEX `webhook_seller_idx` ON `webhook_endpoints` (`seller_id`,`disabled_at`);--> statement-breakpoint
CREATE INDEX `api_keys_automation_idx` ON `api_keys` (`seller_id`) WHERE "api_keys"."revoked_at" IS NULL AND "api_keys"."scope" IN ('automation_read', 'automation_write');
--> statement-breakpoint
-- Keep the outbox in the same statement as the change, including writes from
-- provider batches. Sellers without a dedicated key retain no event history.
CREATE VIEW automation_enabled AS
  SELECT seller_id FROM api_keys WHERE revoked_at IS NULL AND scope IN ('automation_read','automation_write');
--> statement-breakpoint
CREATE TRIGGER automation_revoke AFTER UPDATE OF revoked_at ON api_keys
WHEN NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE webhook_endpoints SET disabled_at = NEW.revoked_at, updated_at = NEW.revoked_at, url = '', secret = ''
  WHERE seller_id = NEW.seller_id AND api_key_id = NEW.id AND disabled_at IS NULL;
END;
--> statement-breakpoint
CREATE VIEW automation_matches AS
  SELECT e.id AS event_id, e.event, e.seller_id, h.id AS endpoint_id, h.created_at AS subscribed_at
  FROM automation_events e JOIN webhook_endpoints h ON h.seller_id = e.seller_id
  JOIN api_keys k ON k.id = h.api_key_id AND k.seller_id = h.seller_id
  WHERE h.disabled_at IS NULL AND k.revoked_at IS NULL AND json_extract(h.events,'$[0]') = e.event
    AND (h.brand_id IS NULL OR h.brand_id = e.brand_id)
    AND (h.product_id IS NULL OR h.product_id = e.product_id);
--> statement-breakpoint
CREATE TRIGGER automation_fanout AFTER INSERT ON automation_events
BEGIN
  INSERT INTO webhook_deliveries(id,seller_id,endpoint_id,event,event_id,status)
  SELECT 'whd_' || lower(hex(randomblob(16))), seller_id, endpoint_id, event, event_id, 'pending'
  FROM automation_matches WHERE event_id = NEW.id
    AND (NEW.event <> 'license.expired' OR subscribed_at <= json_extract(NEW.payload,'$.access_until')
      OR EXISTS (SELECT 1 FROM licenses WHERE id = json_extract(NEW.payload,'$.license_id')
        AND seller_id = NEW.seller_id AND subscribed_at <= automation_grace_seen_at));
END;
--> statement-breakpoint
-- An order may arrive before its license. Only notify previously unmatched
-- product filters that were already subscribed when the event occurred.
CREATE TRIGGER automation_linked AFTER UPDATE OF product_id ON automation_events
WHEN OLD.product_id IS NULL AND NEW.product_id IS NOT NULL
BEGIN
  INSERT INTO webhook_deliveries(id,seller_id,endpoint_id,event,event_id,status)
  SELECT 'whd_' || lower(hex(randomblob(16))), seller_id, endpoint_id, event, event_id, 'pending'
  FROM automation_matches m WHERE event_id = NEW.id AND subscribed_at <= NEW.created_at
    AND NOT EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.event_id = NEW.id AND d.endpoint_id = m.endpoint_id);
END;
--> statement-breakpoint
CREATE TRIGGER automation_customer AFTER INSERT ON customers
WHEN EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,payload)
  VALUES ('evt_' || lower(hex(randomblob(16))), NEW.seller_id, 'customer.created',
    json_object('origin','ownkey','customer_id',NEW.id,'brand_id',NULL,'product_id',NULL));
END;
--> statement-breakpoint
CREATE VIEW automation_license_details AS
  SELECT l.id, l.seller_id, p.brand_id, p.id AS product_id,
    json_object('origin',CASE WHEN l.source IN ('automation','zapier') THEN 'zapier' ELSE 'ownkey' END,
      'brand_id',p.brand_id,'product_id',p.id,'product_name',p.name,'customer_id',l.customer_id,
      'license_id',l.id,'plan_id',l.plan_id,'paid_until',l.paid_until) AS payload
  FROM licenses l JOIN products p ON p.id = l.product_id AND p.seller_id = l.seller_id;
--> statement-breakpoint
CREATE TRIGGER automation_license AFTER INSERT ON licenses
WHEN NEW.source <> 'edd' AND NOT (NEW.source = 'lemonsqueezy' AND NEW.paid_until IS NULL)
  AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))), seller_id, 'license.created', brand_id, product_id, payload
  FROM automation_license_details WHERE id = NEW.id;
  UPDATE automation_events SET (brand_id,product_id,payload) = (
    SELECT p.brand_id,p.id,json_set(payload,'$.brand_id',p.brand_id,'$.product_id',p.id)
    FROM products p WHERE p.id = NEW.product_id AND p.seller_id = NEW.seller_id)
  WHERE seller_id = NEW.seller_id AND event = 'customer.created' AND product_id IS NULL
    AND json_extract(payload,'$.customer_id') = NEW.customer_id
    AND EXISTS (SELECT 1 FROM customers c WHERE c.id = NEW.customer_id AND c.created_at = NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER automation_access AFTER UPDATE OF disabled_at ON licenses
WHEN (NEW.disabled_at IS NULL) <> (OLD.disabled_at IS NULL)
  AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))), seller_id,
    CASE WHEN NEW.disabled_at IS NULL THEN 'license.reinstated' ELSE 'license.suspended' END,
    brand_id, product_id, payload FROM automation_license_details WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER automation_reset_grace AFTER UPDATE OF paid_until,disabled_at ON licenses
WHEN OLD.automation_grace_seen_at IS NOT NULL
  AND (NEW.paid_until IS NOT OLD.paid_until OR NEW.disabled_at IS NOT OLD.disabled_at)
BEGIN
  UPDATE licenses SET automation_grace_seen_at = NULL WHERE id = NEW.id;
END;
--> statement-breakpoint
-- A late key can settle both the purchase and a renewal in one batch.
-- After a sales-only purchase a renewal can itself fund the first grant.
CREATE TRIGGER automation_term AFTER UPDATE OF paid_until ON licenses
WHEN NEW.paid_until IS NOT OLD.paid_until
  AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  UPDATE automation_events SET payload = json_set(payload,'$.paid_until',first_grant.ends_at)
  FROM (SELECT lp.ends_at FROM license_periods lp JOIN payments p ON p.id = lp.payment_id
    WHERE lp.license_id = NEW.id AND lp.voided_at IS NULL
      AND (p.kind = 'new' OR (p.kind = 'renewal' AND NOT EXISTS (
        SELECT 1 FROM license_periods prior WHERE prior.license_id = NEW.id AND prior.id <> lp.id)))
    ORDER BY p.paid_at, p.id LIMIT 1) first_grant
  WHERE seller_id = NEW.seller_id AND event = 'license.created' AND json_extract(payload,'$.license_id') = NEW.id
    AND json_extract(payload,'$.paid_until') IS NOT first_grant.ends_at;
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))), seller_id, 'license.renewed', brand_id, product_id, payload
  FROM automation_license_details WHERE id = NEW.id AND NEW.paid_until > OLD.paid_until
    AND EXISTS (SELECT 1 FROM license_periods lp LEFT JOIN payments p ON p.id = lp.payment_id
      WHERE lp.license_id = NEW.id AND lp.ends_at = NEW.paid_until AND lp.voided_at IS NULL
        AND ((lp.payment_id IS NULL AND lp.id <> 'per_' || substr(NEW.id,5))
          OR (p.kind = 'renewal' AND p.imported_at IS NULL AND EXISTS (
            SELECT 1 FROM license_periods prior WHERE prior.license_id = NEW.id AND prior.id <> lp.id))));
END;
--> statement-breakpoint
CREATE VIEW automation_activation_details AS
  SELECT a.id,a.seller_id,p.brand_id,p.id AS product_id,
    CASE WHEN a.kind = 'machine' THEN 'machine.' ELSE 'site.' END ||
    CASE WHEN a.deactivated_at IS NULL THEN 'activated' ELSE 'deactivated' END AS event,
    json_object('origin','ownkey','brand_id',p.brand_id,'product_id',p.id,'product_name',p.name,
      'license_id',a.license_id,'activation_id',a.id,'kind',a.kind) AS payload
  FROM activations a JOIN products p ON p.id = a.product_id AND p.seller_id = a.seller_id;
--> statement-breakpoint
CREATE TRIGGER automation_activation AFTER INSERT ON activations
WHEN NEW.deactivated_at IS NULL AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
  AND NOT EXISTS (SELECT 1 FROM licenses WHERE id = NEW.license_id AND source = 'edd' AND updated_at = NEW.created_at)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))),seller_id,event,brand_id,product_id,payload
  FROM automation_activation_details WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER automation_activation_state AFTER UPDATE OF deactivated_at ON activations
WHEN (NEW.deactivated_at IS NULL) <> (OLD.deactivated_at IS NULL)
  AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))),seller_id,event,brand_id,product_id,payload
  FROM automation_activation_details WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE VIEW automation_release_details AS
  SELECT r.id,r.seller_id,p.brand_id,p.id AS product_id,
    json_object('origin','ownkey','brand_id',p.brand_id,'product_id',p.id,'product_name',p.name,
      'release_id',r.id,'version',r.version,'channel',r.channel) AS payload
  FROM releases r JOIN products p ON p.id = r.product_id AND p.seller_id = r.seller_id;
--> statement-breakpoint
CREATE TRIGGER automation_release AFTER INSERT ON releases
WHEN EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))), seller_id, value, brand_id, product_id, payload
  FROM automation_release_details, json_each('["release.created","release.published"]') e
  WHERE automation_release_details.id = NEW.id AND (e.key = 0 OR (NEW.channel = 'stable' AND NEW.yanked_at IS NULL));
END;
--> statement-breakpoint
CREATE TRIGGER automation_publish AFTER UPDATE OF channel ON releases
WHEN NEW.channel = 'stable' AND OLD.channel <> 'stable' AND NEW.yanked_at IS NULL
  AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))), seller_id, 'release.published', brand_id, product_id, payload
  FROM automation_release_details WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE VIEW automation_payment_details AS
  SELECT pay.id,pay.seller_id,c.brand_id,p.id AS product_id,
    json_object('origin','ownkey','brand_id',c.brand_id,'product_id',p.id,'product_name',p.name,
      'customer_id',pay.customer_id,'license_id',pay.license_id,'payment_id',pay.id,
      'payment_kind',pay.kind,'amount',pay.amount,'currency',pay.currency) AS payload
  FROM payments pay JOIN connections c ON c.id = pay.connection_id AND c.seller_id = pay.seller_id
  LEFT JOIN licenses l ON l.id = pay.license_id AND l.seller_id = pay.seller_id
  LEFT JOIN plans pl ON pl.id = pay.plan_id AND pl.seller_id = pay.seller_id
  LEFT JOIN products p ON p.id = coalesce(l.product_id,pl.product_id) AND p.seller_id = pay.seller_id
  WHERE pay.imported_at IS NULL;
--> statement-breakpoint
CREATE TRIGGER automation_payment AFTER INSERT ON payments
WHEN NEW.imported_at IS NULL AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))), seller_id, 'payment.received', brand_id, product_id, payload
  FROM automation_payment_details WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER automation_payment_link AFTER UPDATE OF license_id,plan_id ON payments
WHEN OLD.license_id IS NULL AND OLD.plan_id IS NULL AND (NEW.license_id IS NOT NULL OR NEW.plan_id IS NOT NULL)
  AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  UPDATE automation_events SET (product_id,payload) = (
    SELECT d.product_id,json_set(automation_events.payload,'$.license_id',NEW.license_id,
      '$.product_id',d.product_id,'$.product_name',json_extract(d.payload,'$.product_name'))
    FROM automation_payment_details d WHERE d.id = NEW.id)
  WHERE seller_id = NEW.seller_id AND event IN ('payment.received','payment.refunded') AND NEW.imported_at IS NULL
    AND json_extract(payload,'$.payment_id') = NEW.id AND product_id IS NULL;
END;
--> statement-breakpoint
CREATE VIEW automation_refund_details AS
  SELECT r.id,d.seller_id,d.brand_id,d.product_id,
    json_set(d.payload,'$.currency',r.currency,'$.refund_id',r.id,
      '$.refund_kind',CASE WHEN (SELECT sum(amount) FROM refunds WHERE payment_id = r.payment_id AND kind = 'refund')
        >= json_extract(d.payload,'$.amount') THEN 'full' ELSE 'partial' END) AS payload
  FROM refunds r JOIN automation_payment_details d ON d.id = r.payment_id AND d.seller_id = r.seller_id;
--> statement-breakpoint
CREATE TRIGGER automation_refund AFTER INSERT ON refunds
WHEN NEW.kind = 'refund' AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))), seller_id, 'payment.refunded', brand_id, product_id,
    json_set(payload,'$.amount',NEW.amount) FROM automation_refund_details WHERE id = NEW.id;
END;
--> statement-breakpoint
-- A later invoice may correct the order's refund in place. Report only the difference.
CREATE TRIGGER automation_refund_correction AFTER UPDATE OF amount ON refunds
WHEN NEW.kind = 'refund' AND NEW.amount > OLD.amount
  AND EXISTS (SELECT 1 FROM automation_enabled WHERE seller_id = NEW.seller_id)
BEGIN
  INSERT INTO automation_events(id,seller_id,event,brand_id,product_id,payload)
  SELECT 'evt_' || lower(hex(randomblob(16))), seller_id, 'payment.refunded', brand_id, product_id,
    json_set(payload,'$.amount',NEW.amount - OLD.amount) FROM automation_refund_details WHERE id = NEW.id;
END;
