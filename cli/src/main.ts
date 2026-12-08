#!/usr/bin/env bun
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  backup,
  brainHome,
  dbPath,
  importOpencode,
  ingestOpencode,
  openBrain,
  schemaVersion,
  searchTraces,
  stats,
  traceIntegrity,
} from "brain-core";

const args = process.argv.slice(2);
const command = args[0] ?? "help";
const VALUE_FLAGS = new Set(["limit", "db", "home", "out", "attachments", "allow-root", "source-id"]);

function positionals(): string[] {
  const out: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      if (!arg.includes("=") && VALUE_FLAGS.has(arg.slice(2))) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function flag(name: string): string | undefined {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  if (hit.includes("=")) return hit.slice(hit.indexOf("=") + 1);
  const index = args.indexOf(hit);
  const next = args[index + 1];
  return next && !next.startsWith("--") ? next : "true";
}

function has(name: string): boolean {
  return args.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
}

function allowRoots(): string[] {
  const roots: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg !== "--allow-root" && !arg.startsWith("--allow-root=")) continue;
    const root = arg === "--allow-root" ? args[++i] : arg.slice("--allow-root=".length);
    if (!root || root.startsWith("--")) throw new Error("--allow-root requires a path");
    roots.push(root);
  }
  return roots;
}

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function when(ms: number | null): string {
  if (!ms) return "—";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

function defaultSource(): string {
  return join(homedir(), ".local/share/opencode/opencode.db");
}

function readSourceKey(): string {
  const key = flag("source-id") ?? "opencode";
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(key)) {
    throw new Error(
      "invalid --source-id: use lowercase letters, digits, '.', '_' or '-' (max 64 chars)",
    );
  }
  return key;
}

function requireDatabase(): void {
  if (!existsSync(dbPath())) {
    console.error(`no database at ${dbPath()}; run "brain init" first`);
    process.exit(1);
  }
}

function openRead() {
  requireDatabase();
  return openBrain(brainHome(), { readonly: true });
}

function cmdInit(): void {
  const home = brainHome();
  const db = openBrain(home);
  db.close();
  const check = openRead();
  console.log(`brain home: ${home}`);
  console.log(`database:   ${dbPath(home)}`);
  console.log(`schema:     v${schemaVersion(check)}`);
  check.close();
}

function countsByKind(db: ReturnType<typeof openBrain>): Record<string, number> {
  const rows = db.prepare("SELECT kind, COUNT(*) AS c FROM trace GROUP BY kind").all() as Array<{
    kind: string;
    c: number;
  }>;
  return Object.fromEntries(rows.map((row) => [row.kind, row.c]));
}

function cmdImport(ingest: boolean): void {
  const source = flag("db") ?? defaultSource();
  if (!existsSync(source)) {
    console.error(`source not found: ${source}`);
    process.exit(1);
  }
  const limit = flag("limit") ? Number(flag("limit")) : undefined;
  const dryRun = has("dry-run");
  const includeLegacy = !has("no-legacy");
  const sourceKey = readSourceKey();

  const attachments = flag("attachments") ?? "safe";
  if (!["none", "safe", "all"].includes(attachments)) throw new Error("invalid attachments mode");
  const db = dryRun ? openRead() : openBrain();
  const before = countsByKind(db);
  const options = {
    sourcePath: source,
    sourceKey,
    limit,
    dryRun,
    includeLegacy,
    attachments: attachments as "none" | "safe" | "all",
    allowRoots: allowRoots(),
  };
  const report = ingest ? ingestOpencode(db, options) : importOpencode(db, options);
  const after = dryRun ? before : countsByKind(db);
  db.close();

  const added = (kind: string) => (after[kind] ?? 0) - (before[kind] ?? 0);
  const addedConversations = added("conversation");
  const addedTools = added("tool");
  const addedSystem = added("system");
  const addedAttachments = added("attachment");
  const addedTotal = addedConversations + addedTools + addedSystem + addedAttachments;
  const watermarkBefore = "watermarkBefore" in report ? report.watermarkBefore : undefined;
  const watermarkAfter = "watermarkAfter" in report ? report.watermarkAfter : report.watermark;

  if (has("json")) {
    console.log(
      JSON.stringify(
        {
          ...report,
          addedConversations,
          addedTools,
          addedSystem,
          addedAttachments,
          addedTotal,
          dryRun,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`source      ${source} (read-only, key ${sourceKey})`);
  console.log(`sessions    ${report.sessions}${report.since > 0 ? ` changed since ${when(report.since)}` : ""}`);
  console.log(`raw rows    ${report.rawSeen} seen, ${report.rawInserted} new versions, ${report.rawEncoded} encoded values`);
  if (report.attachments) {
    const a = report.attachments;
    console.log(`attachments ${a.embedded} embedded, ${a.stored} readable files, ${a.missing} missing, ${a.unsupported} unsupported, ${a.oversized} oversized, ${a.blocked} blocked`);
  }
  console.log(`turns       ${report.turns}`);
  console.log(`textless    ${report.textless}`);
  console.log(`tool calls  ${report.tools}`);
  console.log(`system      ${report.system}`);
  console.log(`orphans     ${report.orphans}`);
  console.log(`malformed   ${report.malformed}`);
  console.log(`conflicts   ${report.conflicts}`);
  console.log(`replays     ${report.replayConflicts} shorter conflicts`);
  console.log(`unknown     ${report.unknownRoles} non-user/assistant roles`);
  console.log(`skipped     ${report.skipped}`);
  console.log(`text        ${human(report.bytes)}`);
  console.log(`elapsed     ${(report.elapsedMs / 1000).toFixed(2)}s`);
  console.log(
    `sync        ${when(watermarkBefore ?? report.since)} → ${when(watermarkAfter)}${watermarkBefore === undefined ? " (watermark)" : ""}`,
  );
  if (!dryRun) {
    console.log(
      `new         ${addedTotal} traces: ${addedConversations} conversations, ${addedTools} tools, ${addedSystem} system, ${addedAttachments} attachments`,
    );
  } else {
    console.log("new         dry run, nothing written");
  }
}

function cmdStats(): void {
  const db = openRead();
  const size = statSync(dbPath()).size;
  const report = stats(db, size, schemaVersion(db));
  db.close();

  if (has("json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`schema      v${report.schemaVersion}`);
  console.log(`database    ${human(report.sizeBytes)}`);
  console.log(`sources     ${report.sources}`);
  console.log(`sessions    ${report.sessions}`);
  console.log(`traces      ${report.traces}`);
  console.log(`text        ${human(report.bytes)}`);
  console.log(`range       ${when(report.firstAt)} → ${when(report.lastAt)}`);
  console.log(`pending     ${report.pending} conversations awaiting extraction`);
  console.log(`truncated   ${report.truncated} traces clipped at the safety limit`);
  console.log("");
  console.log("by kind");
  for (const row of report.byKind) {
    console.log(`  ${row.kind.padEnd(14)} ${String(row.count).padStart(6)}  ${human(row.bytes)}`);
  }
}

function cmdSearch(): void {
  const query = positionals().join(" ").trim();
  if (!query) {
    console.error("usage: brain search <query>");
    process.exit(1);
  }
  const limit = flag("limit") ? Number(flag("limit")) : 10;
  const db = openRead();
  const rows = searchTraces(db, query, limit);
  db.close();

  if (has("json")) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  for (const row of rows) {
    console.log(`${when(row.started_at)}  ${row.kind}  ${row.id}`);
    console.log(`  ${row.snippet.replace(/\s+/g, " ").slice(0, 240)}`);
  }
  if (rows.length === 0) console.log("no results");
}

function cmdDoctor(): void {
  const db = openRead();
  const size = statSync(dbPath()).size;
  const report = stats(db, size, schemaVersion(db));
  const integrity = traceIntegrity(db);
  const sync = (() => {
    try {
      return db
        .prepare(
          "SELECT source_key, last_time, updated_at, sessions FROM sync_state ORDER BY source_key",
        )
        .all() as Array<{ source_key: string; last_time: number; updated_at: number; sessions: number }>;
    } catch {
      return [];
    }
  })();
  db.close();

  const warnings: string[] = [];
  if (report.traces === 0) warnings.push("no traces banked");
  if (report.pending > 0) warnings.push(`${report.pending} conversations pending extraction`);
  if (report.truncated > 0) warnings.push(`${report.truncated} traces hit the size cap`);
  if (integrity.ftsRows !== integrity.traces) {
    warnings.push(`FTS index has ${integrity.ftsRows} rows for ${integrity.traces} traces`);
  }
  if (integrity.orphanSources > 0) {
    warnings.push(`${integrity.orphanSources} traces reference a missing source`);
  }
  if (integrity.quickCheck !== "ok") warnings.push(`sqlite check: ${integrity.quickCheck}`);
  if (report.lastAt && Date.now() - report.lastAt > 7 * 24 * 3600 * 1000) {
    warnings.push(`last trace is ${when(report.lastAt)}`);
  }

  console.log(`brain home  ${brainHome()}`);
  console.log(`database    ${human(report.sizeBytes)} (schema v${report.schemaVersion})`);
  console.log(`traces      ${report.traces} across ${report.sessions} sessions`);
  console.log(`fts rows    ${integrity.ftsRows}`);
  console.log(`pending     ${report.pending}`);
  console.log(`truncated   ${report.truncated}`);
  console.log(`sqlite      ${integrity.quickCheck}`);
  for (const row of sync) {
    console.log(
      `sync        ${row.source_key} at ${when(row.last_time)} (${row.sessions} scanned last run, checked ${when(row.updated_at)})`,
    );
  }
  console.log(`warnings    ${warnings.length === 0 ? "none" : warnings.join("; ")}`);
}

function cmdBackup(): void {
  const out = flag("out") ?? positionals()[0];
  if (!out) {
    console.error("usage: brain backup --out <path>");
    process.exit(1);
  }
  requireDatabase();
  const db = new Database(dbPath(), { readonly: true });
  try {
    backup(db, out);
  } finally {
    db.close();
  }
  console.log(`backup written to ${out}`);
}

function cmdHelp(): void {
  console.log(`brain — local-first agent memory

usage:
  brain init
  brain import opencode [--db PATH] [--source-id KEY] [--limit N] [--dry-run] [--no-legacy] [--attachments none|safe|all] [--allow-root PATH]... [--json]
  brain ingest opencode [--db PATH] [--source-id KEY] [--dry-run] [--no-legacy] [--attachments none|safe|all] [--allow-root PATH]... [--json]
  brain stats [--json]
  brain search <query> [--limit N] [--json]
  brain doctor
  brain backup --out <path>

environment:
  BRAIN_HOME   default ~/.brain

import captures the whole source and rescans attachments; ingest only
captures sessions changed since the last sync watermark for the source id.`);
}

switch (command) {
  case "init":
    cmdInit();
    break;
  case "import":
    if (positionals()[0] !== "opencode") {
      console.error("usage: brain import opencode [--db PATH]");
      process.exit(1);
    }
    cmdImport(false);
    break;
  case "ingest":
    if (positionals()[0] !== "opencode") {
      console.error("usage: brain ingest opencode [--db PATH]");
      process.exit(1);
    }
    cmdImport(true);
    break;
  case "stats":
    cmdStats();
    break;
  case "search":
    cmdSearch();
    break;
  case "doctor":
    cmdDoctor();
    break;
  case "backup":
    cmdBackup();
    break;
  default:
    cmdHelp();
}
