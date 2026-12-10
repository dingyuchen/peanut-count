CREATE TABLE `email_resolutions` (
	`fingerprint` text PRIMARY KEY NOT NULL,
	`op_id` text NOT NULL,
	`fields` text NOT NULL,
	`state` text NOT NULL,
	`reason` text
);
--> statement-breakpoint
CREATE INDEX `email_resolutions_op` ON `email_resolutions` (`op_id`);--> statement-breakpoint
CREATE TABLE `legacy_imports` (
	`scope` text NOT NULL,
	`id` text NOT NULL,
	`outcome` text NOT NULL,
	`reason` text,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE TABLE `legacy_scopes` (
	`scope` text PRIMARY KEY NOT NULL,
	`choice` text NOT NULL
);
