CREATE TABLE `lemon_reconciliation_explanations` (
	`connection_id` text NOT NULL,
	`resource` text NOT NULL,
	`external_id` text NOT NULL,
	`field` text NOT NULL,
	`ownkey` text NOT NULL,
	`lemon_squeezy` text NOT NULL,
	PRIMARY KEY(`connection_id`, `resource`, `external_id`, `field`),
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
