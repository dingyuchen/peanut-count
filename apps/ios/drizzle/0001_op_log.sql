CREATE TABLE `directives` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`date` text NOT NULL,
	`flag` text,
	`payee` text,
	`narration` text,
	`meta` text,
	`links` text,
	`tags` text,
	`status` text DEFAULT 'active' NOT NULL,
	`entry` text NOT NULL,
	`pending` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `directives_date` ON `directives` (`type`,`status`,`date`);--> statement-breakpoint
CREATE TABLE `ops` (
	`op_id` text PRIMARY KEY NOT NULL,
	`seq` integer,
	`body` text NOT NULL,
	`state` text NOT NULL,
	`position` integer NOT NULL,
	`code` text,
	`reason` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ops_seq` ON `ops` (`seq`);--> statement-breakpoint
CREATE INDEX `ops_state` ON `ops` (`state`,`position`);--> statement-breakpoint
CREATE TABLE `postings` (
	`directive_id` text NOT NULL,
	`idx` integer NOT NULL,
	`account` text NOT NULL,
	`units_num` text NOT NULL,
	`units_ccy` text NOT NULL,
	`cost_num` text,
	`cost_ccy` text,
	`price_num` text,
	`price_ccy` text,
	PRIMARY KEY(`directive_id`, `idx`)
);
--> statement-breakpoint
CREATE INDEX `postings_account` ON `postings` (`account`);