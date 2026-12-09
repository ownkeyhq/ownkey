CREATE TABLE `seller_usage_limits` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`tier` text NOT NULL,
	`valid_licenses` integer NOT NULL,
	`email_id` text NOT NULL,
	`advanced_on` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `seller_usage_limits_seller_unique` ON `seller_usage_limits` (`seller_id`);