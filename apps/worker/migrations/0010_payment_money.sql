ALTER TABLE `payments` ADD `tax_amount` integer;--> statement-breakpoint
ALTER TABLE `payments` ADD `fee_amount` integer;--> statement-breakpoint
ALTER TABLE `payments` ADD `net_amount` integer;--> statement-breakpoint
ALTER TABLE `payments` ADD `tax_behavior` text;--> statement-breakpoint
ALTER TABLE `refunds` ADD `tax_amount` integer;--> statement-breakpoint
ALTER TABLE `refunds` ADD `fee_amount` integer;--> statement-breakpoint
ALTER TABLE `refunds` ADD `net_amount` integer;--> statement-breakpoint
ALTER TABLE `refunds` ADD `tax_behavior` text;