CREATE TABLE `lemon_reconciliation_explanations` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`connection_id` text NOT NULL,
	`resource` text NOT NULL,
	`external_id` text NOT NULL,
	`field` text NOT NULL,
	`ownkey` text NOT NULL,
	`lemon_squeezy` text NOT NULL,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lemon_reconciliation_explanations_record` ON `lemon_reconciliation_explanations` (`connection_id`,`resource`,`external_id`,`field`);