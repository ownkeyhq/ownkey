ALTER TABLE `emails` ADD `dedupe_key` text;--> statement-breakpoint
ALTER TABLE `emails` ADD `brand_id` text REFERENCES brands(id);--> statement-breakpoint
ALTER TABLE `emails` ADD `license_id` text REFERENCES licenses(id);--> statement-breakpoint
ALTER TABLE `emails` ADD `attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `emails_seller_dedupe_unique` ON `emails` (`seller_id`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `emails_customer_idx` ON `emails` (`customer_id`);--> statement-breakpoint
CREATE INDEX `emails_status_created_idx` ON `emails` (`status`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_hash_unique` ON `sessions` (`hash`);