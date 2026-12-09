CREATE TABLE `seller_usage_limits` (
	`seller_id` text PRIMARY KEY NOT NULL,
	`tier` text NOT NULL,
	`valid_licenses` integer NOT NULL,
	`email_id` text NOT NULL,
	`advanced_on` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action
);
