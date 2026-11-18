CREATE TABLE `external_refs` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`connection_id` text NOT NULL,
	`kind` text NOT NULL,
	`external_id` text NOT NULL,
	`target_id` text,
	`note` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `external_refs_connection_kind_external_unique` ON `external_refs` (`connection_id`,`kind`,`external_id`);--> statement-breakpoint
ALTER TABLE `api_keys` ADD `revoked_at` text;--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_hash_unique` ON `api_keys` (`hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `brands_seller_slug_unique` ON `brands` (`seller_id`,`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `plan_grants_plan_product_unique` ON `plan_grants` (`plan_id`,`product_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `products_seller_slug_unique` ON `products` (`seller_id`,`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `provider_prices_connection_kind_price_unique` ON `provider_prices` (`connection_id`,`kind`,`external_price_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `release_assets_release_filename_unique` ON `release_assets` (`release_id`,`filename`);--> statement-breakpoint
CREATE UNIQUE INDEX `release_assets_r2_key_unique` ON `release_assets` (`r2_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `releases_product_version_unique` ON `releases` (`product_id`,`version`);--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);