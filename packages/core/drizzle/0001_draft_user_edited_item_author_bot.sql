ALTER TABLE `drafts` ADD `user_edited` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `items` ADD `author_is_bot` integer DEFAULT false NOT NULL;