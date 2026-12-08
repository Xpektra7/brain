import type { BrainDb } from "./db.js";

export interface QuestionRow {
  id: string;
  type: string;
  priority: number;
  question: string;
  header: string | null;
  options: string | null;
  target_kind: string | null;
  target_left: string | null;
  target_right: string | null;
  evidence: string | null;
  status: string;
  answer: string | null;
  asked_at: number | null;
  answered_at: number | null;
  dedupe_key: string | null;
}

export function listQuestions(
  db: BrainDb,
  options: { status?: string; limit?: number } = {},
): QuestionRow[] {
  const status = options.status ?? "open";
  const limit = options.limit ?? 20;
  if (status === "all") {
    return db
      .prepare("SELECT * FROM question ORDER BY priority, asked_at DESC LIMIT ?")
      .all(limit) as QuestionRow[];
  }
  return db
    .prepare("SELECT * FROM question WHERE status = ? ORDER BY priority, asked_at DESC LIMIT ?")
    .all(status, limit) as QuestionRow[];
}

export function findQuestion(db: BrainDb, ref: string): QuestionRow | null {
  const exact = db.prepare("SELECT * FROM question WHERE id = ?").get(ref) as QuestionRow | undefined;
  if (exact) return exact;
  const matches = db
    .prepare("SELECT * FROM question WHERE id LIKE ? ORDER BY asked_at DESC LIMIT 2")
    .all(`${ref}%`) as QuestionRow[];
  return matches.length === 1 ? matches[0] : null;
}

export function answerQuestion(db: BrainDb, ref: string, answer: string): QuestionRow {
  const text = answer.trim();
  if (!text) throw new Error("answer is required");
  const row = findQuestion(db, ref);
  if (!row) throw new Error(`unknown question: ${ref}`);
  if (row.status !== "open" && row.status !== "snoozed") {
    throw new Error(`question ${row.id} is already ${row.status}`);
  }
  db.prepare("UPDATE question SET status = 'answered', answer = ?, answered_at = ? WHERE id = ?").run(
    text,
    Date.now(),
    row.id,
  );
  return { ...row, status: "answered", answer: text, answered_at: Date.now() };
}
