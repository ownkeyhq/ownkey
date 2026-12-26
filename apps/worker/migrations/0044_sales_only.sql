ALTER TABLE `subscriptions` ADD `plan_id` text REFERENCES plans(id);--> statement-breakpoint
ALTER TABLE `payments` ADD `plan_id` text REFERENCES plans(id);--> statement-breakpoint
ALTER TABLE `products` ADD `sales_only` integer DEFAULT false NOT NULL;