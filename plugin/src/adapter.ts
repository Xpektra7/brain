import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  addEngram,
  appendSpool,
  buildBriefing,
  finalizeSpool,
  getEngram,
  initVault,
  openBrain,
  openVault,
  searchMemory,
  shortId,
  type BrainDb,
  type Briefing,
  type MemoryHit,
  type SearchKind,
  type TraceInput,
} from "brain-core";

export interface AdapterOptions {
  home: string;
  sourceHost?: string;
  briefingLimit?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface ModelRef {
  providerID?: string;
  modelID?: string;
}

export interface TurnCapture {
  sessionId: string;
  messageId: string;
  userText: string;
  assistantText?: string | null;
  startedAt?: number;
  model?: ModelRef;
}

export interface DeliveryResult {
  traceId: string;
  delivered: boolean;
  spooled: string;
}

export type ContextMessage =
  | { id: string; type: "user"; text: string; time?: { created?: number } }
  | {
      id: string;
      type: "assistant";
      content?: Array<{ type: string; text?: string }>;
      time?: { created?: number };
    }
  | { id: string; type: string; [key: string]: unknown };

export interface MemoryToolInput {
  mode: string;
  query?: string;
  id?: string;
  content?: string;
  kind?: string;
  limit?: number;
}

let spoolCounter = 0;

function formatBriefing(brief: Briefing): string {
  const lines: string[] = [];
  lines.push(`memory briefing ${new Date(brief.generatedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  if (brief.focus) lines.push(`focus: ${brief.focus.slug} ${brief.focus.title}`);
  for (const thread of brief.threads.slice(0, 3)) {
    lines.push(
      `thread [${thread.status}] ${thread.slug}: ${thread.title}${thread.nextAction ? ` | next: ${thread.nextAction}` : ""}`,
    );
  }
  for (const decision of brief.decisions.slice(0, 3)) {
    lines.push(`decision: ${decision.statement}${decision.rationale ? ` (because ${decision.rationale})` : ""}`);
  }
  for (const engram of brief.engrams.slice(0, 5)) lines.push(`engram [${engram.kind}] ${engram.claim}`);
  for (const entry of brief.core.slice(0, 8)) lines.push(`core ${entry.section}: ${entry.content}`);
  if (brief.core.length > 8) lines.push(`core: +${brief.core.length - 8} more facts in brain`);
  if (brief.questions.length > 0) {
    lines.push(`open questions: ${brief.questions.length}`);
    for (const question of brief.questions.slice(0, 2)) lines.push(`question: ${question.question}`);
  }
  return lines.join("\n");
}

function formatHits(hits: MemoryHit[]): string {
  if (hits.length === 0) return "no results";
  return hits
    .map((hit) => {
      const when = hit.at ? `${new Date(hit.at).toISOString().slice(0, 16).replace("T", " ")}  ` : "";
      return `${when}[${hit.type}/${hit.kind}] ${hit.id}\n  ${hit.snippet}`;
    })
    .join("\n");
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated]`;
}

export class BrainAdapter {
  readonly home: string;
  readonly socketPath: string;
  private readonly sourceHost: string;
  private readonly briefingLimit: number;
  private readonly now: () => number;
  private readonly logLine: (line: string) => void;
  private readDb: BrainDb | null = null;

  constructor(options: AdapterOptions) {
    this.home = options.home;
    this.socketPath = join(options.home, "braind.sock");
    this.sourceHost = options.sourceHost ?? "opencode";
    this.briefingLimit = options.briefingLimit ?? 5;
    this.now = options.now ?? (() => Date.now());
    this.logLine = options.log ?? (() => {});
  }

  private log(line: string): void {
    this.logLine(line);
  }

  private reader(): BrainDb {
    if (!this.readDb) this.readDb = openBrain(this.home, { readonly: true });
    return this.readDb;
  }

  dispose(): void {
    this.readDb?.close();
    this.readDb = null;
  }

  sourceId(sessionId: string): string {
    return shortId("src", this.sourceHost, sessionId);
  }

  traceId(sessionId: string, messageId: string): string {
    return shortId("trc", this.sourceId(sessionId), messageId);
  }

  private uniqueSpoolPath(): string {
    spoolCounter += 1;
    return join(this.home, "spool", `plugin-${process.pid}-${this.now()}-${spoolCounter}.jsonl`);
  }

  private async postJson(path: string, body: unknown): Promise<Record<string, any> | null> {
    try {
      const response = await fetch(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        unix: this.socketPath,
      } as RequestInit & { unix: string });
      if (!response.ok) return null;
      return (await response.json()) as Record<string, any>;
    } catch {
      return null;
    }
  }

  async daemonHealthy(): Promise<Record<string, any> | null> {
    try {
      const response = await fetch("http://localhost/v1/health", {
        unix: this.socketPath,
      } as RequestInit & { unix: string });
      if (!response.ok) return null;
      return (await response.json()) as Record<string, any>;
    } catch {
      return null;
    }
  }

  async deliver(trace: TraceInput): Promise<DeliveryResult> {
    const spooled = this.uniqueSpoolPath();
    appendSpool(this.home, { v: 1, at: this.now(), trace }, spooled);
    const result = await this.postJson("/v1/capture", { trace });
    const delivered = Boolean(result?.ok);
    if (delivered) {
      try {
        finalizeSpool(spooled);
      } catch {
        // A leftover spool file only replays idempotently.
      }
    } else {
      this.log(`daemon unavailable, kept spool ${spooled}`);
    }
    return { traceId: this.traceId(trace.sessionId, trace.externalId), delivered, spooled };
  }

  async capture(turn: TurnCapture): Promise<DeliveryResult | null> {
    const userText = turn.userText.trim();
    if (!userText) return null;
    const startedAt = turn.startedAt ?? this.now();
    const trace: TraceInput = {
      sourceId: this.sourceId(turn.sessionId),
      sessionId: turn.sessionId,
      externalId: turn.messageId,
      userText,
      assistantText: turn.assistantText ?? null,
      startedAt,
      completedAt: turn.assistantText ? this.now() : null,
      seq: null,
      modelProvider: turn.model?.providerID ?? null,
      modelId: turn.model?.modelID ?? null,
      kind: "conversation",
    };
    return this.deliver(trace);
  }

  completeFromContext(sessionId: string, messages: ContextMessage[]): Promise<DeliveryResult | null> {
    let assistantText = "";
    let assistantIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.type !== "assistant") continue;
      const content = (message as { content?: Array<{ type: string; text?: string }> }).content ?? [];
      const text = content
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text!.trim())
        .filter(Boolean)
        .join("\n\n");
      if (!text) continue;
      assistantText = text;
      assistantIndex = index;
      break;
    }
    if (assistantIndex < 0 || !assistantText) return Promise.resolve(null);
    let user: ContextMessage | null = null;
    for (let index = assistantIndex - 1; index >= 0; index -= 1) {
      if (messages[index].type === "user") {
        user = messages[index];
        break;
      }
    }
    if (!user) return Promise.resolve(null);
    const userText = String((user as { text?: string }).text ?? "");
    if (!userText.trim()) return Promise.resolve(null);
    return this.capture({
      sessionId,
      messageId: user.id,
      userText,
      assistantText,
      startedAt: user.time?.created,
    });
  }

  private cachePath(): string {
    return join(this.home, "cache", "briefing.md");
  }

  private writeCache(text: string): void {
    try {
      const target = this.cachePath();
      mkdirSync(join(this.home, "cache"), { recursive: true });
      const tmp = `${target}.tmp-${process.pid}`;
      writeFileSync(tmp, text);
      renameSync(tmp, target);
    } catch {
      // Cache is best-effort.
    }
  }

  private readCache(): { text: string; at: string } | null {
    try {
      const target = this.cachePath();
      if (!existsSync(target)) return null;
      const at = new Date(statSync(target).mtimeMs).toISOString().slice(0, 16).replace("T", " ");
      return { text: readFileSync(target, "utf8"), at };
    } catch {
      return null;
    }
  }

  contextBlock(): string {
    try {
      const text = formatBriefing(buildBriefing(this.reader(), { limit: this.briefingLimit }));
      this.writeCache(text);
      return clip(`[brain memory]\n${text}\n[/brain memory]`, 2200);
    } catch (error) {
      const cached = this.readCache();
      const reason = error instanceof Error ? error.message : String(error);
      this.log(`context degraded: ${reason}`);
      if (!cached) return "[brain memory] offline: no cached briefing available [/brain memory]";
      return clip(
        `[brain memory] offline: briefing may be stale (last synced ${cached.at} UTC)\n${cached.text}\n[/brain memory]`,
        2200,
      );
    }
  }

  private readRecord(id: string): string {
    const db = this.reader();
    if (id.startsWith("eng_")) {
      const engram = getEngram(db, id);
      if (!engram) throw new Error(`unknown engram: ${id}`);
      return [
        `${engram.id}  [${engram.kind}/${engram.status}] confidence ${engram.confidence}`,
        engram.claim,
        engram.predicate ? `predicate ${engram.predicate}${engram.object_text ? ` → ${engram.object_text}` : ""}` : "",
        `evidence  ${engram.evidence.join(", ")}`,
      ]
        .filter(Boolean)
        .join("\n");
    }
    if (id.startsWith("trc_")) {
      const row = db.prepare("SELECT * FROM trace WHERE id = ?").get(id) as Record<string, unknown> | undefined;
      if (!row) throw new Error(`unknown trace: ${id}`);
      return [
        `${row.id}  ${row.kind}`,
        String(row.user_text ?? ""),
        row.assistant_text ? `--- assistant ---\n${String(row.assistant_text)}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }
    const thread = db.prepare("SELECT * FROM thread WHERE id = ? OR slug = ?").get(id, id) as
      | Record<string, unknown>
      | undefined;
    if (thread) {
      return [
        `${thread.id}  ${thread.slug}  [${thread.status}]`,
        String(thread.title),
        thread.goal ? `goal  ${String(thread.goal)}` : "",
        thread.next_action ? `next  ${String(thread.next_action)}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }
    const decision = db.prepare("SELECT * FROM decision WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (decision) return [`${decision.id}  [${decision.status}]`, String(decision.statement)].join("\n");
    throw new Error(`unknown id: ${id}`);
  }

  async runTool(input: MemoryToolInput): Promise<string> {
    switch (input.mode) {
      case "search": {
        const query = (input.query ?? "").trim();
        if (!query) throw new Error("search needs a query");
        const kind = (input.kind ?? "all") as SearchKind;
        const limit = Math.max(1, Math.min(50, input.limit ?? 10));
        return formatHits(searchMemory(this.reader(), query, { kind, limit }));
      }
      case "context":
        return this.contextBlock();
      case "read": {
        const id = (input.id ?? "").trim();
        if (!id) throw new Error("read needs an id");
        return this.readRecord(id);
      }
      case "add": {
        const claim = (input.content ?? "").trim();
        if (!claim) throw new Error("add needs content");
        return this.addMemory({ claim, kind: input.kind });
      }
      default:
        throw new Error(`unknown memory mode: ${input.mode}`);
    }
  }

  private async addMemory(input: { claim: string; kind?: string }): Promise<string> {
    const payload = { claim: input.claim, kind: input.kind ?? "fact" };
    const viaDaemon = await this.postJson("/v1/engram", payload);
    if (viaDaemon?.ok) return `${viaDaemon.created ? "created" : "exists"} ${viaDaemon.id} (daemon)`;

    initVault(this.home);
    const db = openBrain(this.home);
    try {
      const result = addEngram(db, payload, openVault(this.home));
      return `${result.created ? "created" : "exists"} ${result.id}`;
    } finally {
      db.close();
    }
  }
}
