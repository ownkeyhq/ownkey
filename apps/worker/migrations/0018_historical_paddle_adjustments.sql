CREATE TABLE `historical_paddle_adjustments` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`payment_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`external_refund_id` text NOT NULL,
	`external_order_id` text NOT NULL,
	`kind` text NOT NULL,
	`amount` integer NOT NULL,
	`currency` text NOT NULL,
	`tax_amount` integer,
	`refunded_at` text NOT NULL,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`payment_id`) REFERENCES `payments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `historical_paddle_adjustments_external_unique` ON `historical_paddle_adjustments` (`connection_id`,`kind`,`external_refund_id`);--> statement-breakpoint
CREATE INDEX `historical_paddle_adjustments_payment_idx` ON `historical_paddle_adjustments` (`payment_id`);