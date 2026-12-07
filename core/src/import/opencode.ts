import { Database } from "bun:sqlite";
import type { BrainDb } from "../db.js";
import { shortId } from "../ids.js";
import { TOOL_MAX, upsertTrace } from "../trace.js";

export interface ImportOptions {
  sourcePath: string;
  limit?: number;
  dryRun?: boolean;
  includeLegacy?: boolean;
}

export interface ImportReport {
  sessions: number;
  turns: number;
  tools: number;
  skipped: number;
  orphans: number;
  bytes: number;
  elapsedMs: number;
  byHost: Record<string, number>;
}

interface SourceRow {
  id: string;
  title?: string | null;
  time_created?: number | null;
  directory?: string | null;
}

interface ToolPart {
  id: string;
  name: string;
  at: number;
  text: string;
}

interface TurnRecord {
  externalId: string;
  userText: string;
  startedAt: number;
  seq: number | null;
  assistant: string[];
  assistantSeen: Set<string>;
  tools: ToolPart[];
  lastAt: number | null;
  provider: string | null;
  model: string | null;
}

function parseJson(raw: string): any {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | undefined;
  return Boolean(row);
}

function textOfPart(part: any): string {
  if (typeof part?.text === "string") return part.text;
  if (typeof part?.content === "string") return part.content;
  if (Array.isArray(part?.content)) {
    return part.content
      .map((c: any) => (typeof c?.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function toolText(part: any): string {
  const state = part?.state ?? {};
  const content = state.content ?? state.output ?? state.error;
  if (Array.isArray(content)) {
    const text = content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
    if (text) return text;
  }
  if (typeof content === "string") return content;
  return "";
}

function summarizeModel(anyMessage: any): { provider: string | null; model: string | null } {
  const model = anyMessage?.model ?? {};
  const provider = model.providerID ?? anyMessage?.providerID ?? null;
  const id = model.id ?? model.modelID ?? anyMessage?.modelID ?? null;
  return { provider, model: id };
}

function ensureSource(db: BrainDb, session: SourceRow, host: string, kind: string): string {
  const id = shortId("src", host, session.id);
  db.prepare(
    `INSERT INTO source (id, kind, host, external_id, project, started_at, imported_at, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       imported_at = excluded.imported_at,
       project = COALESCE(excluded.project, source.project),
       meta = excluded.meta`,
  ).run(
    id,
    kind,
    host,
    session.id,
    session.directory ?? null,
    session.time_created ?? null,
    Date.now(),
    JSON.stringify({ title: session.title ?? null }),
  );
  return id;
}

function newTurn(
  externalId: string,
  startedAt: number,
  seq: number | null,
  model: { provider: string | null; model: string | null },
): TurnRecord {
  return {
    externalId,
    userText: "",
    startedAt,
    seq,
    assistant: [],
    assistantSeen: new Set(),
    tools: [],
    lastAt: null,
    provider: model.provider,
    model: model.model,
  };
}

function addAssistant(turn: TurnRecord, text: string): void {
  const clean = text.trim();
  if (!clean || turn.assistantSeen.has(clean)) return;
  turn.assistantSeen.add(clean);
  turn.assistant.push(clean);
}

function addTool(turn: TurnRecord, part: any, at: number, fallbackId: string): void {
  const id = String(part?.id ?? fallbackId);
  if (turn.tools.some((t) => t.id === id)) return;
  turn.tools.push({ id, name: part?.name ?? "unknown", at, text: toolText(part) });
}

function collectContent(content: unknown, turn: TurnRecord, at: number, messageId: string): void {
  if (!Array.isArray(content)) return;
  content.forEach((part: any, index: number) => {
    if (part?.type === "text") addAssistant(turn, textOfPart(part));
    else if (part?.type === "tool") addTool(turn, part, at, `${messageId}:${index}`);
  });
}

export function importOpencode(db: BrainDb, opts: ImportOptions): ImportReport {
  const started = Date.now();
  const src = new Database(opts.sourcePath, { readonly: true });
  src.exec("PRAGMA busy_timeout = 5000");

  const report: ImportReport = {
    sessions: 0,
    turns: 0,
    tools: 0,
    skipped: 0,
    orphans: 0,
    bytes: 0,
    elapsedMs: 0,
    byHost: {},
  };

  const writeTurn = (sourceId: string, sessionId: string, turn: TurnRecord): void => {
    if (!turn.userText.trim()) {
      report.skipped += 1;
      return;
    }
    const assistant = turn.assistant.join("\n\n").trim();
    report.bytes += turn.userText.length + assistant.length;
    report.turns += 1;
    report.byHost.conversation = (report.byHost.conversation ?? 0) + 1;
    if (!opts.dryRun) {
      upsertTrace(db, {
        sourceId,
        sessionId,
        externalId: turn.externalId,
        userText: turn.userText,
        assistantText: assistant || null,
        startedAt: turn.startedAt,
        completedAt: turn.lastAt,
        seq: turn.seq,
        modelProvider: turn.provider,
        modelId: turn.model,
        kind: "conversation",
      });
    }
    for (const tool of turn.tools) {
      report.tools += 1;
      report.byHost.tool = (report.byHost.tool ?? 0) + 1;
      if (opts.dryRun) continue;
      upsertTrace(db, {
        sourceId,
        sessionId,
        externalId: `tool:${sessionId}:${tool.id}`,
        userText: `[tool:${tool.name}] ${tool.text.slice(0, TOOL_MAX)}`,
        startedAt: tool.at,
        kind: "tool",
      });
    }
  };

  const hasV2 =
    tableExists(src, "session_v2") &&
    tableExists(src, "session_message") &&
    tableExists(src, "session_part");

  if (hasV2) {
    const sessions = src
      .prepare("SELECT * FROM session_v2 ORDER BY time_created ASC")
      .all() as SourceRow[];
    const limited = opts.limit ? sessions.slice(0, opts.limit) : sessions;
    report.sessions += limited.length;

    const messagesStmt = src.prepare(
      `SELECT id, type, seq, time_created, data
         FROM session_message
        WHERE session_id = ?
        ORDER BY time_created ASC, seq ASC`,
    );
    const partsStmt = src.prepare(
      `SELECT message_id, type, ordinal, data
         FROM session_part
        WHERE session_id = ?
        ORDER BY message_id ASC, ordinal ASC`,
    );

    for (const session of limited) {
      const sourceId = shortId("src", "opencode", session.id);
      if (!opts.dryRun) ensureSource(db, session, "opencode", "opencode");

      const messages = messagesStmt.all(session.id) as Array<{
        id: string;
        type: string;
        seq: number | null;
        time_created: number;
        data: string;
      }>;
      const parts = partsStmt.all(session.id) as Array<{
        message_id: string;
        type: string;
        ordinal: number | null;
        data: string;
      }>;
      const partsByMessage = new Map<string, typeof parts>();
      for (const part of parts) {
        const list = partsByMessage.get(part.message_id) ?? [];
        list.push(part);
        partsByMessage.set(part.message_id, list);
      }

      let current: TurnRecord | null = null;
      const flush = () => {
        if (!current) return;
        writeTurn(sourceId, session.id, current);
        current = null;
      };

      for (const msg of messages) {
        if (msg.type === "user") {
          flush();
          const data = parseJson(msg.data);
          current = newTurn(msg.id, msg.time_created, msg.seq, summarizeModel(data));
          current.userText = typeof data.text === "string" ? data.text : "";
          continue;
        }

        if (msg.type === "assistant") {
          if (!current) {
            report.orphans += 1;
            continue;
          }
          current.lastAt = msg.time_created;
          const data = parseJson(msg.data);
          if (!current.model) {
            const model = summarizeModel(data);
            current.provider = model.provider;
            current.model = model.model;
          }
          collectContent(data.content, current, msg.time_created, msg.id);
          for (const part of partsByMessage.get(msg.id) ?? []) {
            const body = parseJson(part.data);
            if (part.type === "text") addAssistant(current, textOfPart(body));
            else if (part.type === "tool") {
              addTool(current, body, msg.time_created, `${msg.id}:${part.ordinal ?? 0}`);
            }
          }
          continue;
        }

        if (msg.type === "compaction" && current) {
          const data = parseJson(msg.data);
          const summary = data.summary ?? data.text ?? data.content;
          if (typeof summary === "string" && summary.trim()) {
            addAssistant(current, `[compaction]\n${summary.trim()}`);
          }
        }
      }

      flush();
    }
  }

  if (opts.includeLegacy !== false && tableExists(src, "session") && tableExists(src, "message")) {
    const legacySessions = src
      .prepare(
        `SELECT * FROM session
          WHERE id NOT IN (SELECT id FROM session_v2)
          ORDER BY time_created ASC`,
      )
      .all() as SourceRow[];
    const limited = opts.limit ? legacySessions.slice(0, opts.limit) : legacySessions;
    report.sessions += limited.length;

    const messageStmt = src.prepare(
      "SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC",
    );
    const partStmt = src.prepare(
      "SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC",
    );

    for (const session of limited) {
      const sourceId = shortId("src", "opencode-legacy", session.id);
      if (!opts.dryRun) ensureSource(db, session, "opencode-legacy", "opencode-legacy");

      const messages = messageStmt.all(session.id) as Array<{
        id: string;
        time_created: number;
        data: string;
      }>;
      const parts = partStmt.all(session.id) as Array<{ message_id: string; data: string }>;
      const partsByMessage = new Map<string, any[]>();
      for (const part of parts) {
        const body = parseJson(part.data);
        const list = partsByMessage.get(part.message_id) ?? [];
        list.push(body);
        partsByMessage.set(part.message_id, list);
      }

      let current: TurnRecord | null = null;
      const flush = () => {
        if (!current) return;
        writeTurn(sourceId, session.id, current);
        current = null;
      };

      for (const msg of messages) {
        const data = parseJson(msg.data);
        const role = data.role;
        const messageParts = partsByMessage.get(msg.id) ?? [];

        if (role === "user") {
          flush();
          const model = summarizeModel(data);
          current = newTurn(msg.id, msg.time_created, null, model);
          const text = messageParts
            .filter((part) => part?.type === "text")
            .map((part) => textOfPart(part))
            .filter(Boolean)
            .join("\n");
          current.userText = text;
          continue;
        }

        if (!current) {
          report.orphans += 1;
          continue;
        }

        current.lastAt = msg.time_created;
        for (const part of messageParts) {
          if (part?.type === "text") addAssistant(current, textOfPart(part));
          else if (part?.type === "tool") addTool(current, part, msg.time_created, `${msg.id}:${part.id}`);
        }
      }

      flush();
    }
  }

  src.close();
  report.elapsedMs = Date.now() - started;
  return report;
}
