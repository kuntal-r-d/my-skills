CREATE TABLE `closed_trades` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` integer NOT NULL,
	`ticker_id` integer NOT NULL,
	`purpose` text DEFAULT 'investment' NOT NULL,
	`trade_no` integer,
	`strategy` text,
	`entry_date` text NOT NULL,
	`exit_date` text NOT NULL,
	`entry_qty` real NOT NULL,
	`exit_qty` real NOT NULL,
	`buy_price` real NOT NULL,
	`avg_cost_with_commission` real NOT NULL,
	`sale_price` real NOT NULL,
	`avg_sell_after_commission` real NOT NULL,
	`market_context` text,
	`comment` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `portfolio_accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`ticker_id`) REFERENCES `tickers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `closed_trades_account_ticker_idx` ON `closed_trades` (`account_id`,`ticker_id`);--> statement-breakpoint
CREATE INDEX `closed_trades_account_purpose_idx` ON `closed_trades` (`account_id`,`purpose`);--> statement-breakpoint
CREATE INDEX `closed_trades_exit_date_idx` ON `closed_trades` (`exit_date`);--> statement-breakpoint
CREATE INDEX `closed_trades_trade_no_idx` ON `closed_trades` (`account_id`,`trade_no`);--> statement-breakpoint
ALTER TABLE `portfolio_positions` ADD `salable_qty` real;