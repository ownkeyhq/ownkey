CREATE INDEX `licenses_seller_created_idx` ON `licenses` (`seller_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `payments_seller_paid_idx` ON `payments` (`seller_id`,`paid_at`,`id`);