CREATE TABLE `activity` (
  `id` integer PRIMARY KEY,
  `time_ms` integer NOT NULL,
  `kind` text NOT NULL,
  `identity` text,
  `outcome` text NOT NULL,
  `duration_ms` integer NOT NULL
);
