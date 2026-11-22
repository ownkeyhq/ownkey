CREATE TABLE `storage_reservations` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`product_id` text NOT NULL,
	`r2_key` text NOT NULL,
	`size` integer NOT NULL,
	`expires_at` text NOT NULL,
	`reclaiming` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `storage_reservations_seller_idx` ON `storage_reservations` (`seller_id`);--> statement-breakpoint
CREATE INDEX `storage_reservations_expiry_idx` ON `storage_reservations` (`expires_at`);--> statement-breakpoint
CREATE INDEX `release_assets_seller_idx` ON `release_assets` (`seller_id`);