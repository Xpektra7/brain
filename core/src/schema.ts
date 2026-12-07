export const SCHEMA_VERSION = "1";

export const DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  host        TEXT NOT NULL,
  external_id TEXT,
  project     TEXT,
  started_at  INTEGER,
  imported_at INTEGER,
  meta        TEXT
);

CREATE TABLE IF NOT EXISTS trace (
  id             TEXT PRIMARY KEY,
  source_id      TEXT NOT NULL REFERENCES source(id),
  seq            INTEGER,
  external_id    TEXT,
  session_id     TEXT,
  role           TEXT NOT NULL DEFAULT 'user',
  user_text      TEXT NOT NULL,
  assistant_text TEXT,
  model_provider TEXT,
  model_id       TEXT,
  started_at     INTEGER NOT NULL,
  completed_at   INTEGER,
  content_hash   TEXT,
  kind           TEXT NOT NULL DEFAULT 'conversation',
  extraction     TEXT NOT NULL DEFAULT 'pending',
  UNIQUE(source_id, external_id)
);

CREATE INDEX IF NOT EXISTS trace_session ON trace(session_id, started_at);
CREATE INDEX IF NOT EXISTS trace_started ON trace(started_at);
CREATE INDEX IF NOT EXISTS trace_kind ON trace(kind);
CREATE INDEX IF NOT EXISTS trace_pending ON trace(extraction) WHERE extraction = 'pending';

CREATE VIRTUAL TABLE IF NOT EXISTS trace_fts USING fts5(
  user_text,
  assistant_text,
  content = 'trace',
  content_rowid = 'rowid',
  tokenize = 'unicode61'
);

CREATE TRIGGER IF NOT EXISTS trace_ai AFTER INSERT ON trace BEGIN
  INSERT INTO trace_fts(rowid, user_text, assistant_text)
  VALUES (new.rowid, new.user_text, new.assistant_text);
END;

CREATE TRIGGER IF NOT EXISTS trace_ad AFTER DELETE ON trace BEGIN
  INSERT INTO trace_fts(trace_fts, rowid, user_text, assistant_text)
  VALUES ('delete', old.rowid, old.user_text, old.assistant_text);
END;

CREATE TRIGGER IF NOT EXISTS trace_au AFTER UPDATE ON trace BEGIN
  INSERT INTO trace_fts(trace_fts, rowid, user_text, assistant_text)
  VALUES ('delete', old.rowid, old.user_text, old.assistant_text);
  INSERT INTO trace_fts(rowid, user_text, assistant_text)
  VALUES (new.rowid, new.user_text, new.assistant_text);
END;
`;
