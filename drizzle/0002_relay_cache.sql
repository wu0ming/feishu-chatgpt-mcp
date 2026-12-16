CREATE TABLE IF NOT EXISTS relay_cache (
  viewer TEXT NOT NULL,
  chat TEXT NOT NULL,
  cached_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (viewer, chat)
);
