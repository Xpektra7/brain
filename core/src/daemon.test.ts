import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBrain } from "./db.js";
import { upsertTrace } from "./trace.js";

const cli = join(import.meta.dir, "../../cli/src/main.ts");

function run(home: string, ...args: string[]) {
  return Bun.spawnSync({
    cmd: [process.execPath, cli, ...args],
    env: { ...process.env, BRAIN_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("CLI add forwards to the daemon and honours status", () => {
  const home = mkdtempSync("/tmp/opencode/brain-daemon-add-");
  try {
    expect(run(home, "init").exitCode).toBe(0);
    const started = run(home, "start");
    expect(started.exitCode).toBe(0);
    try {
      const added = run(home, "add", "User lives in Lagos", "--kind", "fact", "--predicate", "lives_in", "--json");
      expect(added.exitCode).toBe(0);
      const result = JSON.parse(added.stdout.toString());
      expect(result.via).toBe("daemon");
      expect(result.created).toBe(true);

      const disputed = run(
        home,
        "add",
        "User lives in Abuja",
        "--kind",
        "fact",
        "--predicate",
        "lives_in",
        "--status",
        "disputed",
        "--json",
      );
      expect(disputed.exitCode).toBe(0);
      const listed = JSON.parse(run(home, "engram", "list", "--status", "all", "--json").stdout.toString());
      expect(listed.map((row: { status: string }) => row.status).sort()).toEqual(["active", "disputed"]);

      const check = run(home, "reindex", "--check");
      expect(check.exitCode).toBe(0);
      expect(check.stdout.toString()).toContain("drift       none");
    } finally {
      run(home, "stop");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("daemon auto-extracts pending conversations on startup and runs maintenance", async () => {
  const home = mkdtempSync("/tmp/opencode/brain-daemon-extract-");
  let payload = "";
  const server = Bun.serve({
    port: 0,
    async fetch() {
      return new Response(
        JSON.stringify({ model: "mock-model", choices: [{ message: { content: payload } }] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    expect(run(home, "init").exitCode).toBe(0);
    const db = openBrain(home);
    db.prepare("INSERT INTO source (id, kind, host) VALUES ('src', 'test', 'test') ON CONFLICT(id) DO NOTHING").run();
    const traceId = upsertTrace(db, {
      sourceId: "src",
      sessionId: "s",
      externalId: "msg_autoextract",
      userText: "I work at Acme.",
      startedAt: Date.now(),
      kind: "conversation",
    });
    db.close();
    payload = JSON.stringify({
      facts: [
        {
          claim: "User works at Acme",
          kind: "fact",
          subject: "User",
          predicate: "works_at",
          object: "Acme",
          event_at: null,
          confidence: 0.9,
          trace_id: traceId,
        },
      ],
      questions: [],
    });

    writeFileSync(
      join(home, "env"),
      `export OPENAI_BASE_URL=http://localhost:${server.port}/v1\nexport OPENAI_API_KEY=test\n`,
      { mode: 0o600 },
    );
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (key.startsWith("OPENAI_") || key.startsWith("BRAIN_EXTRACT_")) continue;
      env[key] = value;
    }
    env.BRAIN_HOME = home;

    const started = Bun.spawnSync({
      cmd: [process.execPath, cli, "start"],
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(started.exitCode).toBe(0);
    try {
      let extracted = false;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        await Bun.sleep(100);
        const probe = openBrain(home, { readonly: true });
        const row = probe.prepare("SELECT extraction FROM trace WHERE id = ?").get(traceId) as
          | { extraction: string }
          | undefined;
        const engrams = (probe.prepare("SELECT COUNT(*) AS n FROM engram").get() as { n: number }).n;
        probe.close();
        if (row?.extraction === "llm" && engrams > 0) {
          extracted = true;
          break;
        }
      }
      expect(extracted).toBe(true);

      let health: Record<string, any> | null = null;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await Bun.sleep(100);
        const status = JSON.parse(run(home, "status", "--json").stdout.toString());
        if (status.extract?.runs >= 1 && status.maintenance?.lastAt) {
          health = status;
          break;
        }
      }
      expect(health).not.toBeNull();
      expect(health!.extract.enabled).toBe(true);
      expect(health!.extract.runs).toBe(1);
      expect(health!.extract.lastError).toBeNull();
      expect(health!.maintenance.lastError).toBeNull();
    } finally {
      run(home, "stop");
    }
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});
