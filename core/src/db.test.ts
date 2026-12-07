import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backup, openBrain } from "./db.js";
import { migrations, SCHEMA_VERSION } from "./schema.js";
import { searchTraces, stats, upsertTrace } from "./trace.js";
import { importOpencode } from "./import/opencode.js";

test("read-only v2 supports stats, search, and dry-run without migration", () => {
  const home = mkdtempSync("/tmp/opencode/brain-db-test-");
  const path = join(home, "index.db");
  const original = new Database(path);
  migrations[0].up(original);
  migrations[1].up(original);
  original.exec("PRAGMA user_version = 2");
  original.exec("INSERT INTO source (id, kind, host) VALUES ('src', 'test', 'test')");
  upsertTrace(original, { sourceId: "src", sessionId: "s", externalId: "u", userText: "findable", startedAt: 1 });
  original.close();
  const sourcePath = join(home, "source.db");
  const source = new Database(sourcePath);
  source.exec(`CREATE TABLE session (id TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('s', 1);
    INSERT INTO message VALUES ('u', 's', 1, '{"role":"user"}');`);
  source.close();
  try {
    const check = openBrain(home, { readonly: true });
    expect(stats(check, 0, "2").traces).toBe(1);
    expect(searchTraces(check, "findable")).toHaveLength(1);
    expect(importOpencode(check, { sourcePath, dryRun: true }).rawSeen).toBe(2);
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    backup(check, join(home, "backup.db"));
    check.close();
    const restored = new Database(join(home, "backup.db"), { readonly: true });
    expect(restored.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    restored.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("read-only open refuses schemas newer than this build", () => {
  const home = mkdtempSync("/tmp/opencode/brain-newer-test-");
  const db = new Database(join(home, "index.db"));
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  db.close();
  try {
    expect(() => openBrain(home, { readonly: true })).toThrow("newer than this build");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("writable open backs up an existing database before migration", () => {
  const home = mkdtempSync("/tmp/opencode/brain-migration-test-");
  const original = new Database(join(home, "index.db"));
  original.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('preserved')");
  original.close();
  try {
    const db = openBrain(home);
    db.close();
    const file = readdirSync(home).find((name) => name.startsWith("index.db.v0-") && name.endsWith(".bak"));
    expect(file).toBeDefined();
    const snapshot = new Database(join(home, file!), { readonly: true });
    expect(snapshot.query("SELECT value FROM marker").get()).toEqual({ value: "preserved" });
    expect(snapshot.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    snapshot.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
