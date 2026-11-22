CREATE INDEX `activations_seller_kind_idx` ON `activations` (`seller_id`,`kind`,`deactivated_at`);--> statement-breakpoint
CREATE INDEX `match_queue_seller_resolved_idx` ON `match_queue` (`seller_id`,`resolved_at`);--> statement-breakpoint
CREATE INDEX `refunds_seller_refunded_idx` ON `refunds` (`seller_id`,`refunded_at`);--> statement-breakpoint
CREATE INDEX `usage_daily_seller_date_idx` ON `usage_daily` (`seller_id`,`date`);