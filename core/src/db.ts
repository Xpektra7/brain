import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DDL, SCHEMA_VERSION } from "./schema.js";

export type BrainDb = Database;

export function brainHome(): string {
  return process.env.BRAIN_HOME ?? join(homedir(), ".brain");
}

export function dbPath(home = brainHome()): string {
  return join(home, "index.db");
}

export function openBrain(home = brainHome()): BrainDb {
  mkdirSync(home, { recursive: true });
  const db = new Database(dbPath(home));
  db.exec(DDL);
  db.prepare(
    "INSERT INTO schema_meta(key, value) VALUES('version', ?) ON CONFLICT(key) DO NOTHING",
  ).run(SCHEMA_VERSION);
  return db;
}

export function schemaVersion(db: BrainDb): string {
  const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'version'").get() as
    | { value: string }
    | undefined;
  return row?.value ?? "unknown";
}
