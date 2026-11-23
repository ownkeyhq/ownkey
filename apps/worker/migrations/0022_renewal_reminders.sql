ALTER TABLE `licenses` ADD `reminders_opted_out_at` text;--> statement-breakpoint
CREATE INDEX `emails_seller_license_idx` ON `emails` (`seller_id`,`license_id`);