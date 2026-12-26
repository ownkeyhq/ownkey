CREATE TABLE `desktop_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`plan_id` text NOT NULL,
	`offline_days` integer NOT NULL,
	`features` text NOT NULL,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`plan_id`) REFERENCES `plans`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `desktop_plans_plan_id_unique` ON `desktop_plans` (`plan_id`);--> statement-breakpoint
CREATE TABLE `device_challenges` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`code_hash` text NOT NULL,
	`user_code_hash` text NOT NULL,
	`fingerprint_hash` text NOT NULL,
	`product_id` text NOT NULL,
	`license_id` text,
	`expires_at` text NOT NULL,
	`claimed_at` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`license_id`) REFERENCES `licenses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_challenges_code_hash_unique` ON `device_challenges` (`code_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `device_challenges_user_code_hash_unique` ON `device_challenges` (`user_code_hash`);--> statement-breakpoint
CREATE INDEX `device_challenges_expiry_idx` ON `device_challenges` (`expires_at`);--> statement-breakpoint
CREATE TABLE `device_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`activation_id` text NOT NULL,
	`token_hash` text NOT NULL,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`activation_id`) REFERENCES `activations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_sessions_activation_id_unique` ON `device_sessions` (`activation_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `device_sessions_token_hash_unique` ON `device_sessions` (`token_hash`);--> statement-breakpoint
CREATE TABLE `native_update_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`asset_id` text NOT NULL,
	`sha256` text NOT NULL,
	`electron_sha512` text,
	`tauri_signature` text,
	`sparkle_signature` text,
	`sparkle_version` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `release_assets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `native_update_assets_asset_id_unique` ON `native_update_assets` (`asset_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `licenses_trial_unique` ON `licenses` (`customer_id`,`product_id`) WHERE "licenses"."source" = 'trial';
--> statement-breakpoint
-- Reactivation reuses the activation row and instance_id, never its credential.
CREATE TRIGGER revoke_device_session
AFTER UPDATE OF deactivated_at ON activations
WHEN NEW.kind = 'machine' AND NEW.deactivated_at IS NOT NULL
BEGIN
  DELETE FROM device_sessions WHERE activation_id = NEW.id;
END;
