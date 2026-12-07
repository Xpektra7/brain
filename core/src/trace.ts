import { digest, shortId, truncate } from "./ids.js";
import type { BrainDb } from "./db.js";

export const ASSISTANT_MAX = 32_000;
export const TOOL_MAX = 4_000;

export interface TraceInput {
  sourceId: string;
  sessionId: string;
  externalId: string;
  userText: string;
  assistantText?: string | null;
  startedAt: number;
  completedAt?: number | null;
  seq?: number | null;
  modelProvider?: string | null;
  modelId?: string | null;
  kind?: "conversation" | "tool" | "system" | "imported";
}

const UPSERT = `
INSERT INTO trace (
  id, source_id, seq, external_id, session_id, role, user_text, assistant_text,
  model_provider, model_id, started_at, completed_at, content_hash, kind, extraction
) VALUES (?, ?, ?, ?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  user_text = excluded.user_text,
  assistant_text = excluded.assistant_text,
  model_provider = excluded.model_provider,
  model_id = excluded.model_id,
  completed_at = excluded.completed_at,
  content_hash = excluded.content_hash,
  seq = excluded.seq
`;

export function upsertTrace(db: BrainDb, input: TraceInput): string {
  const id = shortId("trc", input.sourceId, input.externalId);
  const kind = input.kind ?? "conversation";
  const assistant = input.assistantText ? truncate(input.assistantText, ASSISTANT_MAX) : null;
  const userText = input.userText;
  const extraction = kind === "conversation" ? "pending" : "skipped";

  db.prepare(UPSERT).run(
    id,
    input.sourceId,
    input.seq ?? null,
    input.externalId,
    input.sessionId,
    userText,
    assistant,
    input.modelProvider ?? null,
    input.modelId ?? null,
    input.startedAt,
    input.completedAt ?? null,
    digest(userText, assistant ?? ""),
    kind,
    extraction,
  );

  return id;
}

export interface TraceRow {
  id: string;
  kind: string;
  started_at: number;
  user_text: string;
  assistant_text: string | null;
}

export interface StatsReport {
  sources: number;
  traces: number;
  sessions: number;
  bytes: number;
  pending: number;
  firstAt: number | null;
  lastAt: number | null;
  byKind: Array<{ kind: string; count: number; bytes: number }>;
  sizeBytes: number;
  schemaVersion: string;
}

export function stats(db: BrainDb, sizeBytes: number, version: string): StatsReport {
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS traces,
              COUNT(DISTINCT session_id) AS sessions,
              COALESCE(SUM(LENGTH(user_text) + COALESCE(LENGTH(assistant_text), 0)), 0) AS bytes,
              MIN(started_at) AS firstAt,
              MAX(started_at) AS lastAt
         FROM trace`,
    )
    .get() as {
    traces: number;
    sessions: number;
    bytes: number;
    firstAt: number | null;
    lastAt: number | null;
  };

  const sources = db.prepare("SELECT COUNT(*) AS c FROM source").get() as { c: number };
  const pending = db
    .prepare("SELECT COUNT(*) AS c FROM trace WHERE extraction = 'pending'")
    .get() as { c: number };

  const byKind = db
    .prepare(
      `SELECT kind,
              COUNT(*) AS count,
              COALESCE(SUM(LENGTH(user_text) + COALESCE(LENGTH(assistant_text), 0)), 0) AS bytes
         FROM trace GROUP BY kind ORDER BY count DESC`,
    )
    .all() as Array<{ kind: string; count: number; bytes: number }>;

  return {
    sources: sources.c,
    traces: totals.traces,
    sessions: totals.sessions,
    bytes: totals.bytes,
    pending: pending.c,
    firstAt: totals.firstAt,
    lastAt: totals.lastAt,
    byKind,
    sizeBytes,
    schemaVersion: version,
  };
}

export function searchTraces(
  db: BrainDb,
  query: string,
  limit = 10,
): Array<{ id: string; kind: string; started_at: number; snippet: string }> {
  const match = `"${query.replace(/"/g, '""')}"`;
  return db
    .prepare(
      `SELECT t.id, t.kind, t.started_at,
              snippet(trace_fts, 0, '[', ']', '…', 12) AS snippet
         FROM trace_fts
         JOIN trace t ON t.rowid = trace_fts.rowid
        WHERE trace_fts MATCH ?
        ORDER BY rank
        LIMIT ?`,
    )
    .all(match, limit) as Array<{ id: string; kind: string; started_at: number; snippet: string }>;
}
