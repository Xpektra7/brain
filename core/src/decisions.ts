import type { BrainDb } from "./db.js";
import { shortId } from "./ids.js";
import { addEngram } from "./memory.js";

export interface DecisionInput {
  statement: string;
  threadId?: string | null;
  rationale?: string | null;
  alternatives?: string[];
  evidence?: string[];
  traceId?: string | null;
  decidedAt?: number | null;
  reversibleUntil?: number | null;
}

export interface DecisionRow {
  id: string;
  engram_id: string;
  thread_id: string | null;
  statement: string;
  rationale: string | null;
  alternatives: string | null;
  status: string;
  decided_at: number;
  reversible_until: number | null;
  trace_id: string | null;
  superseded_by: string | null;
}

export function findDecision(db: BrainDb, ref: string): DecisionRow | null {
  const row = db
    .prepare("SELECT * FROM decision WHERE id = ? OR engram_id = ? LIMIT 1")
    .get(ref, ref) as DecisionRow | undefined;
  return row ?? null;
}

export function createDecision(db: BrainDb, input: DecisionInput): { decision: DecisionRow; created: boolean } {
  const statement = input.statement.trim();
  if (!statement) throw new Error("statement is required");
  const engram = addEngram(db, {
    claim: statement,
    kind: "fact",
    threadId: input.threadId ?? null,
    evidence: input.evidence,
    origin: "stated",
    status: "active",
    relation: "source",
  });
  const id = shortId("dec", engram.id);
  const existing = db.prepare("SELECT * FROM decision WHERE id = ?").get(id) as DecisionRow | undefined;
  if (existing) return { decision: existing, created: false };
  const now = Date.now();
  db.prepare(
    `INSERT INTO decision (
       id, engram_id, thread_id, statement, rationale, alternatives, status,
       decided_at, reversible_until, trace_id, superseded_by
     ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)`,
  ).run(
    id,
    engram.id,
    input.threadId ?? null,
    statement,
    input.rationale ?? null,
    input.alternatives && input.alternatives.length > 0 ? JSON.stringify(input.alternatives) : null,
    input.decidedAt ?? now,
    input.reversibleUntil ?? null,
    input.traceId ?? engram.evidence[0] ?? null,
  );
  return { decision: findDecision(db, id)!, created: true };
}

export function listDecisions(
  db: BrainDb,
  options: { threadId?: string; status?: string; limit?: number } = {},
): DecisionRow[] {
  const conditions: string[] = [];
  const params: Array<string | number> = [];
  if (options.threadId) {
    conditions.push("thread_id = ?");
    params.push(options.threadId);
  }
  if (options.status) {
    conditions.push("status = ?");
    params.push(options.status);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  params.push(options.limit ?? 50);
  return db
    .prepare(`SELECT * FROM decision ${where} ORDER BY decided_at DESC LIMIT ?`)
    .all(...params) as DecisionRow[];
}

export function reverseDecision(db: BrainDb, ref: string, supersededBy?: string | null): DecisionRow {
  const decision = findDecision(db, ref);
  if (!decision) throw new Error(`unknown decision: ${ref}`);
  if (decision.status !== "active") return decision;
  let replacement: DecisionRow | null = null;
  if (supersededBy) {
    replacement = findDecision(db, supersededBy);
    if (!replacement) throw new Error(`unknown replacement decision: ${supersededBy}`);
  }
  db.prepare("UPDATE decision SET status = ?, superseded_by = ? WHERE id = ?").run(
    replacement ? "superseded" : "reversed",
    replacement?.id ?? null,
    decision.id,
  );
  db.prepare("UPDATE engram SET status = ?, superseded_by = ?, updated_at = ? WHERE id = ?").run(
    replacement ? "superseded" : "retracted",
    replacement?.engram_id ?? null,
    Date.now(),
    decision.engram_id,
  );
  return findDecision(db, decision.id)!;
}
