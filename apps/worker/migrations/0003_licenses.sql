ALTER TABLE `licenses` ADD `enabled_at` text;--> statement-breakpoint
CREATE INDEX `licenses_seller_order_idx` ON `licenses` (`seller_id`,`external_order_id`);--> statement-breakpoint
CREATE INDEX `licenses_seller_external_idx` ON `licenses` (`seller_id`,`external_license_id`);--> statement-breakpoint
CREATE INDEX `licenses_customer_idx` ON `licenses` (`customer_id`);--> statement-breakpoint
ALTER TABLE `payments` ADD `imported_at` text;--> statement-breakpoint
CREATE INDEX `payments_connection_order_idx` ON `payments` (`connection_id`,`external_order_id`);--> statement-breakpoint
CREATE INDEX `payments_connection_subscription_idx` ON `payments` (`connection_id`,`external_subscription_id`);--> statement-breakpoint
CREATE INDEX `payments_license_idx` ON `payments` (`license_id`);--> statement-breakpoint
CREATE INDEX `payments_customer_idx` ON `payments` (`customer_id`);--> statement-breakpoint
ALTER TABLE `subscriptions` ADD `external_order_id` text;--> statement-breakpoint
CREATE INDEX `subscriptions_connection_order_idx` ON `subscriptions` (`connection_id`,`external_order_id`);--> statement-breakpoint
CREATE INDEX `subscriptions_license_idx` ON `subscriptions` (`license_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `activations_license_instance_unique` ON `activations` (`license_id`,`instance_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `customer_accounts_connection_external_unique` ON `customer_accounts` (`connection_id`,`external_customer_id`);--> statement-breakpoint
CREATE INDEX `license_periods_license_idx` ON `license_periods` (`license_id`);--> statement-breakpoint
CREATE INDEX `provider_events_status_received_idx` ON `provider_events` (`status`,`received_at`);--> statement-breakpoint
CREATE INDEX `refunds_payment_idx` ON `refunds` (`payment_id`);