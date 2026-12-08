ALTER TABLE `activity` ADD COLUMN `stage` text;
--> statement-breakpoint
ALTER TABLE `activity` ADD COLUMN `http_status` integer;
--> statement-breakpoint
ALTER TABLE `activity` ADD COLUMN `provider_code` integer;
--> statement-breakpoint
ALTER TABLE `activity` ADD COLUMN `request_id` text;
