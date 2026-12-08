import type { BrainDb } from "./db.js";
import { listMarkdown, readMarkdown, type Vault, type VaultValue } from "./vault.js";

export interface ReindexReport {
  threads: number;
  engrams: number;
  evidence: number;
  decisions: number;
  core: number;
  coreLinks: number;
  threadLinks: number;
  files: number;
}

function str(fields: Record<string, VaultValue>, key: string, fallback = ""): string {
  const value = fields[key];
  if (value === undefined || value === null) return fallback;
  if (Array.isArray(value)) throw new Error(`field ${key} must be a scalar`);
  return String(value);
}

function optStr(fields: Record<string, VaultValue>, key: string): string | null {
  const value = fields[key];
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) throw new Error(`field ${key} must be a scalar`);
  const text = String(value);
  return text.length > 0 ? text : null;
}

function num(fields: Record<string, VaultValue>, key: string, fallback: number | null = null): number | null {
  const value = fields[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number") return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(fields: Record<string, VaultValue>, key: string, fallback = false): boolean {
  const value = fields[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  return String(value) === "true" || String(value) === "1";
}

function arr(fields: Record<string, VaultValue>, key: string): string[] {
  const value = fields[key];
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  return [String(value)];
}

function bodyOf(body: string): string {
  return body.replace(/\n$/, "");
}

function tableCount(db: BrainDb, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

export function reindexFromVault(
  db: BrainDb,
  vault: Vault,
  options: { force?: boolean } = {},
): ReindexReport {
  const threadFiles = listMarkdown(vault, "threads");
  const engramFiles = listMarkdown(vault, "engrams");
  const decisionFiles = listMarkdown(vault, "decisions");
  const coreFiles = listMarkdown(vault, "core");
  const files = threadFiles.length + engramFiles.length + decisionFiles.length + coreFiles.length;

  const indexed =
    tableCount(db, "thread") +
    tableCount(db, "engram") +
    tableCount(db, "decision") +
    tableCount(db, "core_entry");
  if (files === 0 && indexed > 0 && !options.force) {
    throw new Error(
      `vault ${vault.root} has no curated records but the index holds ${indexed}; refusing to erase it (use --force)`,
    );
  }

  const report: ReindexReport = {
    threads: 0,
    engrams: 0,
    evidence: 0,
    decisions: 0,
    core: 0,
    coreLinks: 0,
    threadLinks: 0,
    files,
  };

  const missingEvidence: string[] = [];
  const engrams = engramFiles.map((path) => {
    const { fields, body } = readMarkdown(vault, path);
    const claim = bodyOf(body).trim();
    if (!claim) throw new Error(`engram ${path} has no claim body`);
    return {
      path,
      id: str(fields, "id"),
      kind: str(fields, "kind", "fact"),
      claim,
      subject_id: optStr(fields, "subject_id"),
      predicate: optStr(fields, "predicate"),
      object_text: optStr(fields, "object_text"),
      object_id: optStr(fields, "object_id"),
      valid_from: num(fields, "valid_from"),
      valid_to: num(fields, "valid_to"),
      event_at: num(fields, "event_at"),
      confidence: num(fields, "confidence", 1) ?? 1,
      origin: str(fields, "origin", "stated"),
      polarity: str(fields, "polarity", "positive"),
      status: str(fields, "status", "active"),
      superseded_by: optStr(fields, "superseded_by"),
      thread_id: optStr(fields, "thread_id"),
      extraction_run_id: optStr(fields, "extraction_run_id"),
      salience: num(fields, "salience"),
      stability: num(fields, "stability"),
      last_accessed_at: num(fields, "last_accessed_at"),
      created_at: num(fields, "created_at", Date.now()) ?? Date.now(),
      updated_at: num(fields, "updated_at", Date.now()) ?? Date.now(),
      relation: str(fields, "relation", "source"),
      evidence: arr(fields, "evidence"),
    };
  });

  const traceExists = db.prepare("SELECT id FROM trace WHERE id = ?");
  for (const engram of engrams) {
    if (!engram.id) throw new Error(`engram ${engram.path} has no id`);
    for (const traceId of engram.evidence) {
      if (!traceExists.get(traceId)) missingEvidence.push(`${engram.id} -> ${traceId}`);
    }
  }
  if (missingEvidence.length > 0) {
    throw new Error(
      `vault references ${missingEvidence.length} missing trace(s); refusing to rebuild:\n  ${missingEvidence
        .slice(0, 10)
        .join("\n  ")}`,
    );
  }

  const threads = threadFiles.map((path) => {
    const { fields, body } = readMarkdown(vault, path);
    const links = arr(fields, "links").map((link) => {
      const [relation, target_kind, ...rest] = link.split(":");
      if (!relation || !target_kind || rest.length === 0) {
        throw new Error(`bad thread link in ${path}: ${link}`);
      }
      return { relation, target_kind, target_id: rest.join(":") };
    });
    return {
      path,
      id: str(fields, "id"),
      slug: str(fields, "slug"),
      title: str(fields, "title"),
      goal: optStr(fields, "goal"),
      intent: optStr(fields, "intent"),
      status: str(fields, "status", "active"),
      status_reason: optStr(fields, "status_reason"),
      next_action: optStr(fields, "next_action"),
      outcome: optStr(fields, "outcome"),
      parent_id: optStr(fields, "parent_id"),
      supersedes_id: optStr(fields, "supersedes_id"),
      salience: num(fields, "salience"),
      origin: str(fields, "origin", "user"),
      confirmed: bool(fields, "confirmed", true) ? 1 : 0,
      opened_at: num(fields, "opened_at", Date.now()) ?? Date.now(),
      last_touched_at: num(fields, "last_touched_at", Date.now()) ?? Date.now(),
      stale_at: num(fields, "stale_at"),
      closed_at: num(fields, "closed_at"),
      links,
      body,
    };
  });
  for (const thread of threads) {
    if (!thread.id || !thread.slug) throw new Error(`thread ${thread.path} is missing id or slug`);
  }

  const decisions = decisionFiles.map((path) => {
    const { fields, body } = readMarkdown(vault, path);
    return {
      path,
      id: str(fields, "id"),
      engram_id: str(fields, "engram_id"),
      thread_id: optStr(fields, "thread_id"),
      statement: bodyOf(body).trim(),
      rationale: optStr(fields, "rationale"),
      alternatives: arr(fields, "alternatives"),
      status: str(fields, "status", "active"),
      decided_at: num(fields, "decided_at", Date.now()) ?? Date.now(),
      reversible_until: num(fields, "reversible_until"),
      trace_id: optStr(fields, "trace_id"),
      superseded_by: optStr(fields, "superseded_by"),
    };
  });

  const core = coreFiles.map((path) => {
    const { fields, body } = readMarkdown(vault, path);
    return {
      path,
      id: str(fields, "id"),
      section: str(fields, "section"),
      label: optStr(fields, "label"),
      content: bodyOf(body).trim(),
      origin: str(fields, "origin", "stated"),
      polarity: str(fields, "polarity", "positive"),
      confidence: num(fields, "confidence"),
      status: str(fields, "status", "active"),
      superseded_by: optStr(fields, "superseded_by"),
      pinned: bool(fields, "pinned") ? 1 : 0,
      first_seen: num(fields, "first_seen"),
      last_confirmed: num(fields, "last_confirmed"),
      thread_id: optStr(fields, "thread_id"),
      support_count: num(fields, "support_count"),
      links: arr(fields, "links").map((link) => {
        const colon = link.indexOf(":");
        if (colon < 1) throw new Error(`bad core link in ${path}: ${link}`);
        return { kind: link.slice(0, colon), target: link.slice(colon + 1) };
      }),
    };
  });

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("PRAGMA defer_foreign_keys = ON");
    db.exec(`
      DELETE FROM core_link;
      DELETE FROM thread_link;
      DELETE FROM decision;
      DELETE FROM engram_evidence;
      DELETE FROM engram;
      DELETE FROM core_entry;
      DELETE FROM thread;
    `);

    const insertThread = db.prepare(
      `INSERT INTO thread (
         id, slug, title, goal, intent, status, status_reason, next_action, outcome,
         parent_id, supersedes_id, salience, origin, confirmed, opened_at, last_touched_at,
         stale_at, closed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const thread of threads) {
      insertThread.run(
        thread.id,
        thread.slug,
        thread.title,
        thread.goal,
        thread.intent,
        thread.status,
        thread.status_reason,
        thread.next_action,
        thread.outcome,
        thread.parent_id,
        thread.supersedes_id,
        thread.salience,
        thread.origin,
        thread.confirmed,
        thread.opened_at,
        thread.last_touched_at,
        thread.stale_at,
        thread.closed_at,
      );
      report.threads += 1;
    }

    const insertThreadLink = db.prepare(
      `INSERT OR IGNORE INTO thread_link (thread_id, relation, target_kind, target_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const thread of threads) {
      for (const link of thread.links) {
        insertThreadLink.run(thread.id, link.relation, link.target_kind, link.target_id, thread.last_touched_at);
        report.threadLinks += 1;
      }
    }

    const insertCore = db.prepare(
      `INSERT INTO core_entry (
         id, section, label, content, origin, polarity, confidence, status, superseded_by,
         pinned, first_seen, last_confirmed, thread_id, support_count
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of core) {
      if (!entry.id || !entry.section || !entry.content) {
        throw new Error(`core entry ${entry.path} is missing id, section, or content`);
      }
      insertCore.run(
        entry.id,
        entry.section,
        entry.label,
        entry.content,
        entry.origin,
        entry.polarity,
        entry.confidence,
        entry.status,
        entry.superseded_by,
        entry.pinned,
        entry.first_seen,
        entry.last_confirmed,
        entry.thread_id,
        entry.support_count,
      );
      report.core += 1;
    }

    const insertCoreLink = db.prepare(
      `INSERT OR IGNORE INTO core_link (core_id, kind, target, as_of) VALUES (?, ?, ?, ?)`,
    );
    for (const entry of core) {
      for (const link of entry.links) {
        insertCoreLink.run(entry.id, link.kind, link.target, entry.last_confirmed ?? entry.first_seen ?? Date.now());
        report.coreLinks += 1;
      }
    }

    const insertEngram = db.prepare(
      `INSERT INTO engram (
         id, kind, claim, subject_id, predicate, object_text, object_id, valid_from, valid_to,
         event_at, confidence, origin, polarity, status, superseded_by, thread_id,
         extraction_run_id, salience, stability, last_accessed_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertEvidence = db.prepare(
      `INSERT OR IGNORE INTO engram_evidence (engram_id, trace_id, relation, as_of) VALUES (?, ?, ?, ?)`,
    );
    for (const engram of engrams) {
      insertEngram.run(
        engram.id,
        engram.kind,
        engram.claim,
        engram.subject_id,
        engram.predicate,
        engram.object_text,
        engram.object_id,
        engram.valid_from,
        engram.valid_to,
        engram.event_at,
        engram.confidence,
        engram.origin,
        engram.polarity,
        engram.status,
        engram.superseded_by,
        engram.thread_id,
        engram.extraction_run_id,
        engram.salience,
        engram.stability,
        engram.last_accessed_at,
        engram.created_at,
        engram.updated_at,
      );
      report.engrams += 1;
      for (const traceId of engram.evidence) {
        insertEvidence.run(engram.id, traceId, engram.relation, null);
        report.evidence += 1;
      }
    }

    const insertDecision = db.prepare(
      `INSERT INTO decision (
         id, engram_id, thread_id, statement, rationale, alternatives, status,
         decided_at, reversible_until, trace_id, superseded_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const decision of decisions) {
      if (!decision.id || !decision.engram_id || !decision.statement) {
        throw new Error(`decision ${decision.path} is missing id, engram_id, or statement`);
      }
      insertDecision.run(
        decision.id,
        decision.engram_id,
        decision.thread_id,
        decision.statement,
        decision.rationale,
        decision.alternatives.length > 0 ? JSON.stringify(decision.alternatives) : null,
        decision.status,
        decision.decided_at,
        decision.reversible_until,
        decision.trace_id,
        decision.superseded_by,
      );
      report.decisions += 1;
    }

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return report;
}
