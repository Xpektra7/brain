import type { BrainDb } from "./db.js";
import { shortId } from "./ids.js";
import type { EngramRow } from "./memory.js";

export interface ThreadRow {
  id: string;
  slug: string;
  title: string;
  goal: string | null;
  intent: string | null;
  status: string;
  status_reason: string | null;
  next_action: string | null;
  outcome: string | null;
  parent_id: string | null;
  supersedes_id: string | null;
  salience: number | null;
  origin: string;
  confirmed: number;
  opened_at: number;
  last_touched_at: number;
  stale_at: number | null;
  closed_at: number | null;
}

export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 80);
  return slug || `thread-${Date.now()}`;
}

export function findThread(db: BrainDb, ref: string): ThreadRow | null {
  const row = db
    .prepare("SELECT * FROM thread WHERE id = ? OR slug = ? ORDER BY id = ? DESC LIMIT 1")
    .get(ref, ref, ref) as ThreadRow | undefined;
  return row ?? null;
}

export function requireThread(db: BrainDb, ref: string): ThreadRow {
  const thread = findThread(db, ref);
  if (!thread) throw new Error(`unknown thread: ${ref}`);
  return thread;
}

export interface ThreadInput {
  title: string;
  slug?: string;
  goal?: string | null;
  intent?: string | null;
  status?: string;
  statusReason?: string | null;
  nextAction?: string | null;
  parentId?: string | null;
  salience?: number | null;
  origin?: string;
  confirmed?: boolean;
}

export function createThread(db: BrainDb, input: ThreadInput): { thread: ThreadRow; created: boolean } {
  const title = input.title.trim();
  if (!title) throw new Error("title is required");
  const slug = input.slug ? slugify(input.slug) : slugify(title);
  const existing = db.prepare("SELECT * FROM thread WHERE slug = ?").get(slug) as ThreadRow | undefined;
  if (existing) {
    if (existing.title !== title) throw new Error(`thread slug already exists: ${slug}`);
    return { thread: existing, created: false };
  }
  const now = Date.now();
  const status = input.status ?? "active";
  db.prepare(
    `INSERT INTO thread (
       id, slug, title, goal, intent, status, status_reason, next_action, outcome,
       parent_id, salience, origin, confirmed, opened_at, last_touched_at, closed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    shortId("thr", slug),
    slug,
    title,
    input.goal ?? null,
    input.intent ?? null,
    status,
    input.statusReason ?? null,
    input.nextAction ?? null,
    input.parentId ?? null,
    input.salience ?? null,
    input.origin ?? "user",
    input.confirmed === false ? 0 : 1,
    now,
    now,
    status === "completed" || status === "abandoned" ? now : null,
  );
  return { thread: requireThread(db, slug), created: true };
}

export function listThreads(db: BrainDb, options: { status?: string; limit?: number } = {}): ThreadRow[] {
  if (options.status && options.status !== "all") {
    return db
      .prepare("SELECT * FROM thread WHERE status = ? ORDER BY last_touched_at DESC LIMIT ?")
      .all(options.status, options.limit ?? 50) as ThreadRow[];
  }
  return db
    .prepare("SELECT * FROM thread ORDER BY last_touched_at DESC LIMIT ?")
    .all(options.limit ?? 50) as ThreadRow[];
}

export interface ThreadPatch {
  status?: string;
  statusReason?: string | null;
  nextAction?: string | null;
  outcome?: string | null;
  goal?: string | null;
  intent?: string | null;
  salience?: number | null;
  title?: string;
}

export function updateThread(db: BrainDb, ref: string, patch: ThreadPatch): ThreadRow {
  const thread = requireThread(db, ref);
  const now = Date.now();
  const status = patch.status ?? thread.status;
  const closed = status === "completed" || status === "abandoned";
  db.prepare(
    `UPDATE thread SET
       title = ?, goal = ?, intent = ?, status = ?, status_reason = ?, next_action = ?,
       outcome = ?, salience = ?, last_touched_at = ?, closed_at = ?
     WHERE id = ?`,
  ).run(
    patch.title ?? thread.title,
    patch.goal !== undefined ? patch.goal : thread.goal,
    patch.intent !== undefined ? patch.intent : thread.intent,
    status,
    patch.statusReason !== undefined ? patch.statusReason : thread.status_reason,
    patch.nextAction !== undefined ? patch.nextAction : thread.next_action,
    patch.outcome !== undefined ? patch.outcome : thread.outcome,
    patch.salience !== undefined ? patch.salience : thread.salience,
    now,
    closed ? (thread.closed_at ?? now) : null,
    thread.id,
  );
  return requireThread(db, thread.id);
}

export function targetKind(id: string): string {
  if (id.startsWith("eng_")) return "engram";
  if (id.startsWith("core_")) return "core";
  if (id.startsWith("art_")) return "artifact";
  if (id.startsWith("ent_")) return "entity";
  if (id.startsWith("thr_")) return "thread";
  if (id.startsWith("dec_")) return "decision";
  if (id.startsWith("trc_")) return "trace";
  throw new Error(`cannot infer target kind from id: ${id}`);
}

const RELATIONS = new Set(["produced", "depends_on", "about", "supersedes"]);

export function linkThread(db: BrainDb, ref: string, relation: string, targetId: string): void {
  if (!RELATIONS.has(relation)) throw new Error(`invalid thread relation: ${relation}`);
  const thread = requireThread(db, ref);
  const kind = targetKind(targetId);
  const table =
    kind === "thread" ? "thread" : kind === "engram" ? "engram" : kind === "artifact" ? "artifact" : null;
  if (table) {
    const row = db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(targetId);
    if (!row) throw new Error(`unknown ${kind}: ${targetId}`);
  }
  db.prepare(
    `INSERT OR IGNORE INTO thread_link (thread_id, relation, target_kind, target_id, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(thread.id, relation, kind, targetId, Date.now());
  db.prepare("UPDATE thread SET last_touched_at = ? WHERE id = ?").run(Date.now(), thread.id);
}

export interface ThreadContext {
  thread: ThreadRow;
  links: Array<{ relation: string; target_kind: string; target_id: string }>;
  decisions: Array<Record<string, unknown>>;
  engrams: EngramRow[];
  dependencies: ThreadContext[];
}

export function threadContext(db: BrainDb, ref: string, depth = 2, seen = new Set<string>()): ThreadContext {
  const thread = requireThread(db, ref);
  if (seen.has(thread.id) || depth < 0) {
    return { thread, links: [], decisions: [], engrams: [], dependencies: [] };
  }
  seen.add(thread.id);
  const links = db
    .prepare("SELECT relation, target_kind, target_id FROM thread_link WHERE thread_id = ? ORDER BY relation, target_id")
    .all(thread.id) as Array<{ relation: string; target_kind: string; target_id: string }>;
  const decisions = db
    .prepare("SELECT * FROM decision WHERE thread_id = ? AND status = 'active' ORDER BY decided_at DESC")
    .all(thread.id) as Array<Record<string, unknown>>;
  const engrams = db
    .prepare("SELECT * FROM engram WHERE thread_id = ? AND status = 'active' ORDER BY created_at DESC")
    .all(thread.id) as EngramRow[];
  const dependencies: ThreadContext[] = [];
  for (const link of links) {
    if (link.relation !== "depends_on" || link.target_kind !== "thread") continue;
    if (seen.has(link.target_id)) continue;
    dependencies.push(threadContext(db, link.target_id, depth - 1, seen));
  }
  return { thread, links, decisions, engrams, dependencies };
}
