CREATE TABLE `lemon_reconciliation_mismatches` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`connection_id` text NOT NULL,
	`started_on` text NOT NULL,
	`resource` text NOT NULL,
	`external_id` text NOT NULL,
	`field` text NOT NULL,
	`ownkey` text,
	`lemon_squeezy` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lemon_reconciliation_mismatches_record` ON `lemon_reconciliation_mismatches` (`connection_id`,`started_on`,`resource`,`external_id`,`field`);--> statement-breakpoint
CREATE TABLE `lemon_reconciliation_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`connection_id` text NOT NULL,
	`started_on` text NOT NULL,
	`attempted_on` text NOT NULL,
	`completed_on` text,
	`resource` text NOT NULL,
	`next` text NOT NULL,
	`clean_days` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lemon_reconciliation_runs_scan` ON `lemon_reconciliation_runs` (`connection_id`,`started_on`);