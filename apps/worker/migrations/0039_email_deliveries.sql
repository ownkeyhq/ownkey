CREATE TABLE `email_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`message_id` text NOT NULL,
	`email_id` text,
	`attempt` integer,
	`status` text,
	`status_at` text,
	`delivered_at` text,
	`error` text,
	`error_at` text,
	FOREIGN KEY (`email_id`) REFERENCES `emails`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `email_deliveries_message_unique` ON `email_deliveries` (`message_id`);--> statement-breakpoint
CREATE INDEX `email_deliveries_email_idx` ON `email_deliveries` (`email_id`);