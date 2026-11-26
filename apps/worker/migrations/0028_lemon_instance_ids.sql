CREATE TABLE `lemon_instance_ids` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`license_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`activation_id` text NOT NULL,
	`release_id` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`license_id`) REFERENCES `licenses`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`activation_id`) REFERENCES `activations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lemon_instance_ids_license_instance_unique` ON `lemon_instance_ids` (`license_id`,`instance_id`);