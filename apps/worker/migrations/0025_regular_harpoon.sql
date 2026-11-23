CREATE TABLE `release_asset_removals` (
	`id` text PRIMARY KEY NOT NULL,
	`seller_id` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`release_id` text NOT NULL,
	`product_id` text NOT NULL,
	`completed_at` text,
	FOREIGN KEY (`seller_id`) REFERENCES `sellers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `release_asset_removals_pending_product` ON `release_asset_removals` (`product_id`) WHERE "release_asset_removals"."completed_at" IS NULL;
--> statement-breakpoint
CREATE TRIGGER release_asset_removal_channel_guard
BEFORE UPDATE OF channel, yanked_at ON releases
WHEN (NEW.channel IS NOT OLD.channel OR NEW.yanked_at IS NOT OLD.yanked_at)
  AND EXISTS (SELECT 1 FROM release_asset_removals WHERE product_id = OLD.product_id AND completed_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'release asset removal in progress');
END;
--> statement-breakpoint
CREATE TRIGGER release_asset_removal_reservation_guard
BEFORE INSERT ON storage_reservations
WHEN EXISTS (
  SELECT 1 FROM release_asset_removals
  WHERE id = NEW.id OR (product_id = NEW.product_id AND completed_at IS NULL)
)
BEGIN
  SELECT RAISE(ABORT, 'release file reservation blocked by removal');
END;
--> statement-breakpoint
CREATE TRIGGER release_asset_removal_insert_guard
BEFORE INSERT ON release_assets
BEGIN
  SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM release_asset_removals WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'release asset removal in progress')
  WHERE EXISTS (SELECT 1 FROM release_asset_removals m JOIN releases r ON r.product_id = m.product_id
    WHERE r.id = NEW.release_id AND m.completed_at IS NULL);
END;
--> statement-breakpoint
CREATE TRIGGER release_asset_removal_update_guard
BEFORE UPDATE OF plan_ids, replaces, platform, arch ON release_assets
WHEN EXISTS (SELECT 1 FROM release_asset_removals m JOIN releases r ON r.product_id = m.product_id
  WHERE r.id = OLD.release_id AND m.completed_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'release asset removal in progress');
END;
--> statement-breakpoint
CREATE TRIGGER release_asset_removal_import_guard
BEFORE INSERT ON external_refs
WHEN NEW.kind = 'lemonsqueezy.file' AND (
  EXISTS (SELECT 1 FROM release_asset_removals WHERE id = NEW.target_id)
  OR EXISTS (
    SELECT 1 FROM release_assets a JOIN releases r ON r.id = a.release_id
    JOIN release_asset_removals m ON m.product_id = r.product_id
    WHERE a.id = NEW.target_id AND m.completed_at IS NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'release file changed during import');
END;
