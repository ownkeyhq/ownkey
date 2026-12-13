CREATE TABLE `seller_hosted_billing` (
	`seller_id` text PRIMARY KEY NOT NULL,
	`checkout_id` text,
	`checkout_started_at` text,
	`subscription_id` text,
	`subscription_status` text,
	`subscription_version` text,
	`interval` text,
	`upgrade_attempted_on` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action
);
