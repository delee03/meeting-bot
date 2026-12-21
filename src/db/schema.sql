CREATE TABLE IF NOT EXISTS meetings (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id           TEXT NOT NULL UNIQUE,
  file_name         TEXT,
  file_type         TEXT,
  uploader_id       TEXT NOT NULL,
  channel_id        TEXT NOT NULL,
  thread_ts         TEXT NOT NULL,
  card_ts_json      TEXT,
  state             TEXT NOT NULL,
  error             TEXT,
  language          TEXT,
  ai_draft_json     TEXT,
  ai_canvas_text    TEXT,
  draft_json        TEXT,
  draft_version     INTEGER NOT NULL DEFAULT 0,
  pending_edit_json TEXT,
  pending_edit_ts   TEXT,
  edit_busy         INTEGER NOT NULL DEFAULT 0,
  last_reply_ts     TEXT,
  last_edit_summary TEXT,
  canvas_id         TEXT,
  canvas_url        TEXT,
  confirmed_by      TEXT,
  confirmed_at      TEXT,
  list_id           TEXT,
  list_url          TEXT,
  list_columns_json TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS meetings_thread ON meetings (channel_id, thread_ts);
CREATE INDEX IF NOT EXISTS meetings_state ON meetings (state);

CREATE TABLE IF NOT EXISTS steps (
  meeting_id INTEGER NOT NULL REFERENCES meetings (id),
  step       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  error      TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (meeting_id, step)
);

CREATE TABLE IF NOT EXISTS deliveries (
  meeting_id INTEGER NOT NULL REFERENCES meetings (id),
  kind       TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  error      TEXT,
  message_ts TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (meeting_id, kind, user_id)
);

CREATE TABLE IF NOT EXISTS list_items (
  meeting_id INTEGER NOT NULL REFERENCES meetings (id),
  action_key TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  item_id    TEXT,
  error      TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (meeting_id, action_key)
);

CREATE TABLE IF NOT EXISTS audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id INTEGER,
  at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  actor      TEXT,
  event      TEXT NOT NULL,
  detail     TEXT
);
