CREATE TABLE activity (
  id INTEGER PRIMARY KEY,
  viewer TEXT NOT NULL,
  time_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  identity TEXT,
  outcome TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  stage TEXT,
  http_status INTEGER,
  provider_code INTEGER,
  request_id TEXT
);
--> statement-breakpoint
CREATE INDEX activity_viewer_recent ON activity(viewer, id DESC);
