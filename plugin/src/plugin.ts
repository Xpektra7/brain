import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { brainHome } from "brain-core";
import { BrainAdapter, type ContextMessage, type MemoryToolInput } from "./adapter.js";

interface Registration {
  dispose(): Promise<void>;
}

interface PromptEvent {
  readonly sessionID: string;
  readonly messageID: string;
  prompt: { text: string };
}

interface SystemPart {
  type: "text";
  text: string;
}

interface ContextEvent {
  readonly sessionID: string;
  system: SystemPart[];
  messages: Array<Record<string, unknown>>;
}

interface OpenCodeEvent {
  type: string;
  data?: { sessionID?: string };
}

interface ToolEditor {
  add(definition: {
    name: string;
    description: string;
    input: Record<string, unknown>;
    execute: (input: Record<string, unknown>) => Promise<{ content: string }>;
  }): void;
}

interface SetupContext {
  session: {
    hook(name: "prompt", callback: (event: PromptEvent) => Promise<void> | void): Promise<Registration>;
    hook(name: "context", callback: (event: ContextEvent) => Promise<void> | void): Promise<Registration>;
    context(input: { sessionID: string }): Promise<ContextMessage[]>;
  };
  tool: {
    transform(callback: (editor: ToolEditor) => void): Promise<Registration>;
  };
  event: {
    subscribe(options?: { signal?: AbortSignal; types?: string[] }): AsyncIterable<OpenCodeEvent>;
  };
}

const MEMORY_INSTRUCTIONS =
  'You have durable memory about this user through the "memory" tool. Use memory mode=context for the briefing, mode=search to find stored facts, mode=read to open one record, and mode=add to save a new durable fact. Search before claiming to remember something.';

const MEMORY_INPUT = {
  type: "object",
  properties: {
    mode: {
      type: "string",
      enum: ["search", "read", "context", "add"],
      description: "What to do with memory.",
    },
    query: { type: "string", description: "Full-text query for mode=search." },
    id: { type: "string", description: "Record id for mode=read (engram, trace, thread, decision)." },
    content: { type: "string", description: "The durable, self-contained claim for mode=add." },
    kind: { type: "string", description: "Engram kind for mode=add (fact, preference, plan, ...)." },
    limit: { type: "number", description: "Maximum results for mode=search (1-50)." },
  },
  required: ["mode"],
  additionalProperties: false,
};

function messageRole(message: Record<string, unknown>): string {
  return String(message.role ?? message.type ?? "");
}

async function setup(ctx: SetupContext): Promise<() => void> {
  const home = brainHome();
  const logLine = (() => {
    const target = join(home, "logs", "plugin.log");
    return (line: string) => {
      try {
        mkdirSync(join(home, "logs"), { recursive: true });
        appendFileSync(target, `[${new Date().toISOString()}] ${line}\n`);
      } catch {
        // Logging is best-effort.
      }
    };
  })();
  const adapter = new BrainAdapter({ home, log: logLine });
  logLine(`plugin loaded home=${home}`);

  const lastInjected = new Map<string, string>();
  const lastCompleted = new Map<string, string>();

  await ctx.session.hook("prompt", async (event) => {
    try {
      const message = event.prompt.text.trim();
      if (!message) return;
      await adapter.capture({
        sessionId: event.sessionID,
        messageId: event.messageID,
        userText: message,
      });
    } catch (error) {
      logLine(`prompt capture failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  await ctx.session.hook("context", (event) => {
    try {
      const messages = event.messages ?? [];
      const last = messages[messages.length - 1];
      if (!last || messageRole(last) !== "user") return;
      const key = String(last.id ?? JSON.stringify(last).slice(0, 200));
      if (lastInjected.get(event.sessionID) === key) return;
      lastInjected.set(event.sessionID, key);
      event.system.push({ type: "text", text: MEMORY_INSTRUCTIONS });
      event.system.push({ type: "text", text: adapter.contextBlock() });
    } catch (error) {
      logLine(`context injection failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  await ctx.tool.transform((editor) => {
    editor.add({
      name: "memory",
      description:
        "Durable memory about the user: search stored facts, read one record, get the briefing, or save a new fact.",
      input: MEMORY_INPUT,
      execute: async (input) => {
        try {
          const output = await adapter.runTool(input as unknown as MemoryToolInput);
          return { content: output };
        } catch (error) {
          return { content: error instanceof Error ? error.message : String(error) };
        }
      },
    });
  });

  const controller = new AbortController();
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        signal: controller.signal,
        types: ["session.execution.succeeded", "session.idle"],
      })) {
        const sessionId = event.data?.sessionID;
        if (!sessionId) continue;
        try {
          const messages = await ctx.session.context({ sessionID: sessionId });
          const lastAssistant = [...messages].reverse().find((message) => message.type === "assistant");
          if (!lastAssistant) continue;
          if (lastCompleted.get(sessionId) === lastAssistant.id) continue;
          lastCompleted.set(sessionId, lastAssistant.id);
          await adapter.completeFromContext(sessionId, messages);
        } catch (error) {
          logLine(`completion failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        logLine(`event loop ended: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  })();

  return () => {
    controller.abort();
    adapter.dispose();
  };
}

export default { id: "brain", setup };
