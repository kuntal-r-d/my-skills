CREATE TABLE `advisor_calls` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`call_date` text NOT NULL,
	`account_id` integer NOT NULL,
	`broker` text,
	`book` text DEFAULT 'investment' NOT NULL,
	`ticker_id` integer NOT NULL,
	`action` text NOT NULL,
	`price` real,
	`qty` real,
	`stop` real,
	`target` real,
	`reason` text,
	`strategy` text,
	`source` text,
	`status` text DEFAULT 'open' NOT NULL,
	`expires_date` text,
	`executed_price` real,
	`executed_qty` real,
	`executed_date` text,
	`matched_by` text,
	`note` text,
	`eval_date` text,
	`eval_close` real,
	`follow_return_pct` real,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `portfolio_accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`ticker_id`) REFERENCES `tickers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `advisor_calls_status_idx` ON `advisor_calls` (`status`);--> statement-breakpoint
CREATE INDEX `advisor_calls_ticker_idx` ON `advisor_calls` (`ticker_id`,`call_date`);--> statement-breakpoint
ALTER TABLE `portfolio_accounts` ADD `broker_label` text;--> statement-breakpoint
ALTER TABLE `portfolio_accounts` ADD `book` text;--> statement-breakpoint
ALTER TABLE `portfolio_accounts` ADD `cash_reserve_bdt` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `portfolio_accounts` ADD `receivable_bdt` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `portfolio_accounts` ADD `total_deposit_bdt` real;--> statement-breakpoint
ALTER TABLE `portfolio_accounts` ADD `realized_gain_bdt` real;--> statement-breakpoint
ALTER TABLE `portfolio_accounts` ADD `notes` text;