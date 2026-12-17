CREATE TABLE `latency_history` (
	`series` text PRIMARY KEY NOT NULL,
	`samples` text NOT NULL,
	`latest` integer NOT NULL
);
