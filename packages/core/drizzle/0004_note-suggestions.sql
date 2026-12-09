ALTER TABLE `notes` ADD `status` text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE `notes` ADD `source` text DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE `notes` ADD `analysis_id` integer REFERENCES analyses(id) ON DELETE set null;