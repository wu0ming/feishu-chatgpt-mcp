CREATE TABLE IF NOT EXISTS relay_watch (
  viewer TEXT NOT NULL,
  subject TEXT NOT NULL,
  watch_key TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  data TEXT NOT NULL,
  send_enabled INTEGER NOT NULL DEFAULT 0 CHECK (send_enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (viewer, subject, watch_key),
  UNIQUE (viewer, subject, chat_id)
);
