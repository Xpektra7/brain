import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { openBrain } from "./db.js";
import { answerQuestion, findQuestion, listQuestions } from "./questions.js";

function question(db: ReturnType<typeof openBrain>, id: string, status = "open", askedAt = 1): void {
  db.prepare(
    `INSERT INTO question (id, type, priority, question, status, asked_at, dedupe_key)
     VALUES (?, 'ambiguity', 2, ?, ?, ?, ?)`,
  ).run(id, `question ${id}`, status, askedAt, `key-${id}`);
}

test("list and answer questions", () => {
  const home = mkdtempSync("/tmp/opencode/brain-question-");
  try {
    const db = openBrain(home);
    question(db, "q_aaaaaaaaaaaa", "open", 2);
    question(db, "q_bbbbbbbbbbbb", "open", 1);
    question(db, "q_cccccccccccc", "answered", 3);

    expect(listQuestions(db).map((row) => row.id)).toEqual(["q_aaaaaaaaaaaa", "q_bbbbbbbbbbbb"]);
    expect(listQuestions(db, { status: "all" })).toHaveLength(3);

    expect(findQuestion(db, "q_aaaaaaaaaaaa")?.id).toBe("q_aaaaaaaaaaaa");
    expect(findQuestion(db, "q_aaa")?.id).toBe("q_aaaaaaaaaaaa");
    expect(findQuestion(db, "q_zzz")).toBeNull();

    const answered = answerQuestion(db, "q_aaa", "  the first one  ");
    expect(answered.status).toBe("answered");
    expect(answered.answer).toBe("the first one");
    expect(listQuestions(db).map((row) => row.id)).toEqual(["q_bbbbbbbbbbbb"]);

    expect(() => answerQuestion(db, "q_aaa", "again")).toThrow("already answered");
    expect(() => answerQuestion(db, "q_zzz", "x")).toThrow("unknown question");
    expect(() => answerQuestion(db, "q_bbb", "   ")).toThrow("answer is required");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
