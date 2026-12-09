CREATE TABLE feishu_oauth (
  viewer TEXT PRIMARY KEY NOT NULL,
  data TEXT,
  lease_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
