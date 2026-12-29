CREATE TABLE `sync_blob_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` text NOT NULL,
	`version` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`replaced_at` integer NOT NULL,
	`iv` text NOT NULL,
	`ciphertext` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `sync_blob_history_account_replaced_idx` ON `sync_blob_history` (`account_id`,`replaced_at`);