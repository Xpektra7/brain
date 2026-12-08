import type { Database } from "bun:sqlite";

export interface Migration {
  version: number;
  name: string;
  up: (db: Database) => void;
}

const V1 = `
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

const V2 = `
ALTER TABLE trace ADD COLUMN assistant_chars INTEGER;
ALTER TABLE trace ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trace ADD COLUMN raw_meta TEXT;
CREATE INDEX IF NOT EXISTS trace_source ON trace(source_id, external_id);
`;

const V3 = `
CREATE TABLE raw_record (
  source_path TEXT NOT NULL,
  table_name TEXT NOT NULL,
  record_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  row_json TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  PRIMARY KEY (source_path, table_name, record_key, content_hash)
);
CREATE INDEX raw_record_lookup ON raw_record(source_path, table_name, record_key);
`;

const V4 = `
CREATE TABLE raw_attachment (
  source_path TEXT NOT NULL,
  uri TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content BLOB NOT NULL,
  captured_at INTEGER NOT NULL,
  PRIMARY KEY (source_path, uri, content_hash)
);
`;

const V5 = `
ALTER TABLE raw_record ADD COLUMN source_key TEXT NOT NULL DEFAULT 'opencode';
ALTER TABLE raw_attachment ADD COLUMN source_key TEXT NOT NULL DEFAULT 'opencode';
DELETE FROM raw_record WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM raw_record
   GROUP BY source_key, table_name, record_key, content_hash
);
DELETE FROM raw_attachment WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM raw_attachment
   GROUP BY source_key, uri, content_hash
);
CREATE UNIQUE INDEX IF NOT EXISTS raw_record_identity
  ON raw_record(source_key, table_name, record_key, content_hash);
CREATE UNIQUE INDEX IF NOT EXISTS raw_attachment_identity
  ON raw_attachment(source_key, uri, content_hash);
CREATE INDEX IF NOT EXISTS raw_record_source ON raw_record(source_key, table_name);
CREATE INDEX IF NOT EXISTS raw_record_capture ON raw_record(source_key, captured_at);
CREATE INDEX IF NOT EXISTS raw_attachment_source ON raw_attachment(source_key);
CREATE TABLE IF NOT EXISTS sync_state (
  source_key TEXT PRIMARY KEY,
  last_time  INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sessions   INTEGER NOT NULL DEFAULT 0
);
`;

export const migrations: Migration[] = [
  { version: 1, name: "trace and source", up: (db) => db.exec(V1) },
  { version: 2, name: "lossless trace columns", up: (db) => db.exec(V2) },
  { version: 3, name: "raw source record archive", up: (db) => db.exec(V3) },
  { version: 4, name: "raw attachment archive", up: (db) => db.exec(V4) },
  { version: 5, name: "stable source identity and sync state", up: (db) => db.exec(V5) },
];

export const SCHEMA_VERSION = migrations[migrations.length - 1].version;
