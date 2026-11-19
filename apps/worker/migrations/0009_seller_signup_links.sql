CREATE TABLE `seller_signup_links` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`seller_name` text NOT NULL,
	`hash` text NOT NULL,
	`expires_at` text NOT NULL,
	`used_at` text,
	`sending_at` text,
	`sent_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `seller_signup_links_hash_unique` ON `seller_signup_links` (`hash`);--> statement-breakpoint
CREATE INDEX `seller_signup_links_expires_idx` ON `seller_signup_links` (`expires_at`);