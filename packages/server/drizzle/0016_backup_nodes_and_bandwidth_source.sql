CREATE TABLE `backup_nodes` (
	`name` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE `node_bandwidth` ADD `source` text DEFAULT 'passive' NOT NULL;
