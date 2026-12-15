import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  addCoreEntry,
  addEngram,
  initVault,
  openBrain,
  openVault,
  replaySpool,
  shortId,
  spoolFiles,
  upsertTrace,
} from "brain-core";
import { BrainAdapter } from "./adapter.js";

function tempHome(): string {
  return mkdtempSync("/tmp/opencode/brain-plugin-");
}

function fakeDaemon(home: string, received: Array<Record<string, any>>) {
  return Bun.serve({
    unix: join(home, "braind.sock"),
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/health") return Response.json({ ok: true });
      if (url.pathname === "/v1/capture") {
        const body = (await req.json()) as Record<string, any>;
        received.push(body.trace);
        return Response.json({ ok: true, id: "trc_test" });
      }
      if (url.pathname === "/v1/engram") {
        const body = (await req.json()) as Record<string, any>;
        received.push({ engram: body });
        return Response.json({ ok: true, created: true, id: "eng_daemon" });
      }
      return new Response("not found", { status: 404 });
    },
  });
}

test("capture posts the turn to the daemon and leaves no pending spool", async () => {
  const home = tempHome();
  const received: Array<Record<string, any>> = [];
  const server = fakeDaemon(home, received);
  const adapter = new BrainAdapter({ home, now: () => 1000 });
  try {
    const result = await adapter.capture({
      sessionId: "ses_1",
      messageId: "msg_1",
      userText: "I live in Lagos.",
      model: { providerID: "p", modelID: "m" },
    });
    expect(result?.delivered).toBe(true);
    expect(received).toHaveLength(1);
    expect(received[0].externalId).toBe("msg_1");
    expect(received[0].sourceId).toBe(shortId("src", "opencode", "ses_1"));
    expect(received[0].userText).toBe("I live in Lagos.");
    expect(received[0].modelProvider).toBe("p");
    const pending = spoolFiles(home).filter((file) => file.endsWith(".jsonl"));
    expect(pending).toHaveLength(0);
  } finally {
    adapter.dispose();
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("capture spools when the daemon is down and replays idempotently", async () => {
  const home = tempHome();
  const adapter = new BrainAdapter({ home, now: () => 2000 });
  try {
    const result = await adapter.capture({ sessionId: "ses_2", messageId: "msg_2", userText: "Bun is my runtime." });
    expect(result?.delivered).toBe(false);
    const files = spoolFiles(home);
    expect(files.length).toBe(1);
    const lines = readFileSync(files[0], "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]);
    expect(record.v).toBe(1);
    expect(record.trace.externalId).toBe("msg_2");

    const db = openBrain(home);
    const applied: string[] = [];
    const replay = replaySpool(home, (entry) => {
      db.prepare(
        "INSERT INTO source (id, kind, host) VALUES (?, 'opencode', 'opencode') ON CONFLICT(id) DO NOTHING",
      ).run(entry.trace.sourceId);
      applied.push(upsertTrace(db, entry.trace));
    });
    expect(replay.replayed).toBe(1);
    expect(replay.errors).toEqual([]);
    expect(applied[0]).toBe(adapter.traceId("ses_2", "msg_2"));
    db.close();
  } finally {
    adapter.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test("completeFromContext fills the assistant text on the same trace", async () => {
  const home = tempHome();
  const received: Array<Record<string, any>> = [];
  const server = fakeDaemon(home, received);
  const adapter = new BrainAdapter({ home, now: () => 3000 });
  try {
    await adapter.capture({ sessionId: "ses_3", messageId: "msg_3", userText: "What do I study?" });
    const result = await adapter.completeFromContext("ses_3", [
      { id: "msg_3", type: "user", text: "What do I study?", time: { created: 100 } },
      {
        id: "msg_4",
        type: "assistant",
        content: [
          { type: "reasoning", text: "thinking" },
          { type: "text", text: "You study Computer Engineering." },
        ],
      },
      { id: "msg_5", type: "idle", outcome: "succeeded" },
    ]);
    expect(result?.delivered).toBe(true);
    expect(received).toHaveLength(2);
    expect(received[1].externalId).toBe("msg_3");
    expect(received[1].assistantText).toBe("You study Computer Engineering.");
    expect(received[1].userText).toBe("What do I study?");

    const reasoningOnly = await adapter.completeFromContext("ses_3", [
      { id: "msg_6", type: "user", text: "hello" },
      { id: "msg_7", type: "assistant", content: [{ type: "reasoning", text: "only thinking" }] },
    ]);
    expect(reasoningOnly).toBeNull();
    expect(received).toHaveLength(2);
  } finally {
    adapter.dispose();
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("contextBlock injects the briefing, caches it, and degrades to the cache", () => {
  const home = tempHome();
  initVault(home);
  const db = openBrain(home);
  const vault = openVault(home);
  addEngram(db, { claim: "User has a CGPA of 4.67/5.0.", kind: "fact" }, vault);
  addCoreEntry(db, { section: "identity", content: "User is Imran.", origin: "manual" }, vault);
  db.close();

  const adapter = new BrainAdapter({ home });
  try {
    const block = adapter.contextBlock();
    expect(block).toContain("[brain memory]");
    expect(block).toContain("CGPA of 4.67");
    expect(block).toContain("core identity: User is Imran.");
    const cached = readFileSync(join(home, "cache", "briefing.md"), "utf8");
    expect(cached).toContain("CGPA of 4.67");
  } finally {
    adapter.dispose();
  }

  const offlineHome = tempHome();
  try {
    const offline = new BrainAdapter({ home: offlineHome, now: () => 5000 });
    const degraded = offline.contextBlock();
    expect(degraded).toContain("offline: no cached briefing");
    offline.dispose();
  } finally {
    rmSync(offlineHome, { recursive: true, force: true });
  }

  rmSync(join(home, "index.db"), { force: true });
  const stale = new BrainAdapter({ home });
  try {
    const degraded = stale.contextBlock();
    expect(degraded).toContain("offline: briefing may be stale");
    expect(degraded).toContain("CGPA of 4.67");
  } finally {
    stale.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the memory tool searches, reads, and falls back to a direct add", async () => {
  const home = tempHome();
  initVault(home);
  const db = openBrain(home);
  const vault = openVault(home);
  const engram = addEngram(db, { claim: "User prefers dark mode.", kind: "preference" }, vault);
  db.close();

  const adapter = new BrainAdapter({ home });
  try {
    const found = await adapter.runTool({ mode: "search", query: "dark mode" });
    expect(found).toContain(engram.id);
    expect(found).toContain("User prefers dark mode.");

    const read = await adapter.runTool({ mode: "read", id: engram.id });
    expect(read).toContain("[preference/active]");

    const context = await adapter.runTool({ mode: "context" });
    expect(context).toContain("[brain memory]");

    const added = await adapter.runTool({ mode: "add", content: "User uses Bun.", kind: "fact" });
    expect(added).toMatch(/^created eng_/);
    await expect(adapter.runTool({ mode: "nope" })).rejects.toThrow("unknown memory mode");
  } finally {
    adapter.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
