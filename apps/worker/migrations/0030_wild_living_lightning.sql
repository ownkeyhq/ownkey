CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`subject_id` text NOT NULL,
	`amount` integer,
	`currency` text,
	`dedupe_key` text NOT NULL,
	`read_at` text,
	`pushed_at` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notifications_user_dedupe_unique` ON `notifications` (`user_id`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `notifications_seller_user_created_idx` ON `notifications` (`seller_id`,`user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `notifications_pushed_created_idx` ON `notifications` (`pushed_at`,`created_at`);--> statement-breakpoint
CREATE TABLE `push_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`user_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`user_agent` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_subscriptions_seller_endpoint_unique` ON `push_subscriptions` (`seller_id`,`endpoint`);--> statement-breakpoint
CREATE INDEX `push_subscriptions_seller_user_idx` ON `push_subscriptions` (`seller_id`,`user_id`);--> statement-breakpoint
ALTER TABLE `seller_users` ADD `notify_sales` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `seller_users` ADD `notify_renewals` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `seller_users` ADD `notify_refunds` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `seller_users` ADD `notify_subscriptions` integer DEFAULT true NOT NULL;