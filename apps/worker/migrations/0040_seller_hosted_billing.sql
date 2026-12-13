CREATE TABLE `seller_hosted_billing` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`checkout_id` text,
	`checkout_started_at` text,
	`subscription_id` text,
	`subscription_status` text,
	`subscription_version` text,
	`interval` text,
	`upgrade_attempted_on` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `seller_hosted_billing_seller_unique` ON `seller_hosted_billing` (`seller_id`);