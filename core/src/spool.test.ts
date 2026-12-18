import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  activeSpoolPath,
  appendSpool,
  finalizeSpool,
  reapSpool,
  replaySpool,
  spoolDir,
  spoolFiles,
  type SpoolRecord,
} from "./spool.js";

function record(externalId: string): SpoolRecord {
  return {
    v: 1,
    at: 1,
    trace: {
      sourceId: "src",
      sessionId: "s",
      externalId,
      userText: externalId,
      startedAt: 1,
      kind: "conversation",
    },
  };
}

test("spool appends, replays, and archives a file", () => {
  const home = mkdtempSync("/tmp/opencode/brain-spool-");
  try {
    const file = activeSpoolPath(home, 123);
    appendSpool(home, record("one"), file);
    appendSpool(home, record("two"), file);
    expect(spoolFiles(home)).toEqual([file]);

    const seen: string[] = [];
    const first = replaySpool(home, (entry) => seen.push(entry.trace.externalId));
    expect(first.replayed).toBe(2);
    expect(first.errors).toEqual([]);
    expect(seen).toEqual(["one", "two"]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(file.replace(/\.jsonl$/, ".replayed"))).toBe(true);

    const second = replaySpool(home, (entry) => seen.push(entry.trace.externalId));
    expect(second.replayed).toBe(0);
    expect(seen).toEqual(["one", "two"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("malformed spool lines are retained and reported", () => {
  const home = mkdtempSync("/tmp/opencode/brain-spool-bad-");
  try {
    const file = join(spoolDir(home), "bad.jsonl");
    appendSpool(home, record("good"), file);
    writeFileSync(file, `{"v":2,"trace":{}}\nnot json\n`, { flag: "a" });
    const seen: string[] = [];
    const result = replaySpool(home, (entry) => seen.push(entry.trace.externalId));
    expect(seen).toEqual(["good"]);
    expect(result.errors).toHaveLength(2);
    expect(existsSync(file)).toBe(true);
    expect(spoolFiles(home)).toEqual([file]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("finalize prevents a clean shutdown from replaying", () => {
  const home = mkdtempSync("/tmp/opencode/brain-spool-done-");
  try {
    const file = activeSpoolPath(home, 9);
    appendSpool(home, record("clean"), file);
    finalizeSpool(file);
    expect(spoolFiles(home)).toEqual([]);
    const result = replaySpool(home, () => {
      throw new Error("should not replay");
    });
    expect(result.replayed).toBe(0);
    expect(readdirSync(spoolDir(home))).toContain(file.split("/").pop()!.replace(/\.jsonl$/, ".done"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reapSpool removes only old finished spool archives", () => {
  const home = mkdtempSync("/tmp/opencode/brain-spool-reap-");
  try {
    const dir = spoolDir(home);
    const done = join(dir, "a.done");
    const replayed = join(dir, "b.replayed");
    const fresh = join(dir, "c.done");
    const live = activeSpoolPath(home, 7);
    for (const file of [done, replayed, fresh, live]) appendSpool(home, record(file), file);

    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(done, old, old);
    utimesSync(replayed, old, old);

    expect(reapSpool(home, 24 * 60 * 60 * 1000)).toBe(2);
    expect(existsSync(done)).toBe(false);
    expect(existsSync(replayed)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(live)).toBe(true);

    expect(reapSpool(home, 0)).toBe(1);
    expect(existsSync(fresh)).toBe(false);
    expect(existsSync(live)).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
