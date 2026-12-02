CREATE TABLE `tracked_plans` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ticker_id` integer NOT NULL,
	`strategy` text NOT NULL,
	`direction` text DEFAULT 'buy' NOT NULL,
	`plan_status` text DEFAULT 'actionable' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`paper` integer DEFAULT true NOT NULL,
	`signal_date` text NOT NULL,
	`entry` real NOT NULL,
	`stop_loss` real NOT NULL,
	`take_profit_1` real NOT NULL,
	`take_profit_2` real,
	`quantity` integer,
	`risk_per_share` real,
	`risk_amount` real,
	`filled_date` text,
	`filled_price` real,
	`closed_date` text,
	`closed_price` real,
	`r_multiple` real,
	`notes` text,
	`emotional_state` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`ticker_id`) REFERENCES `tickers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `tracked_plans_ticker_idx` ON `tracked_plans` (`ticker_id`,`signal_date`);--> statement-breakpoint
CREATE INDEX `tracked_plans_status_idx` ON `tracked_plans` (`status`);--> statement-breakpoint
CREATE INDEX `tracked_plans_strategy_idx` ON `tracked_plans` (`strategy`);