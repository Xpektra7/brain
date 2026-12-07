import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { digest } from "../ids.js";

type Row = Record<string, unknown>;

const GROUPS = [
  {
    session: "session_v2",
    tables: [
      { name: "session_v2", key: ["id"], sessionKey: "id" },
      { name: "session_message", key: ["id"], sessionKey: "session_id" },
      { name: "session_part", key: ["message_id", "ordinal"], sessionKey: "session_id" },
    ],
  },
  {
    session: "session",
    tables: [
      { name: "session", key: ["id"], sessionKey: "id" },
      { name: "message", key: ["id"], sessionKey: "session_id" },
      { name: "part", key: ["id"], sessionKey: "session_id" },
    ],
  },
];

export function archiveRaw(
  source: Database,
  target: Database,
  sourcePath: string,
  options: { limit?: number; includeLegacy?: boolean; dryRun?: boolean },
): { seen: number; inserted: number; encoded: number } {
  const result = { seen: 0, inserted: 0, encoded: 0 };
  const path = resolve(sourcePath);
  const insert = options.dryRun ? null : target.prepare(
    `INSERT OR IGNORE INTO raw_record
     (source_path, table_name, record_key, content_hash, row_json, captured_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const encode = (_key: string, value: unknown): unknown => {
    if (typeof value === "bigint") {
      if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(value);
      result.encoded += 1;
      return { $sqlite: "integer", value: value.toString() };
    }
    if (value instanceof Uint8Array) {
      result.encoded += 1;
      return { $sqlite: "blob", base64: Buffer.from(value).toString("base64") };
    }
    return value;
  };
  const exists = source.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  const run = () => {
    for (const [index, group] of GROUPS.entries()) {
      if (index === 1 && options.includeLegacy === false) continue;
      if (!exists.get(group.session)) continue;
      const limited = options.limit !== undefined;
      const sessions = limited
        ? new Set(
            (source.prepare(`SELECT id FROM "${group.session}" ORDER BY time_created, id LIMIT ?`).all(options.limit) as Array<{ id: string }>).map((row) => row.id),
          )
        : null;
      for (const table of group.tables) {
        if (!exists.get(table.name)) continue;
        for (const row of source.prepare(`SELECT * FROM "${table.name}"`).safeIntegers(true).iterate() as Iterable<Row>) {
          if (sessions && !sessions.has(String(row[table.sessionKey]))) continue;
          const keys = table.key.map((key) => row[key]);
          if (keys.some((key) => key === null || key === undefined)) {
            throw new Error(`missing primary key in ${table.name}`);
          }
          const key = JSON.stringify(keys, encode);
          const json = JSON.stringify(row, encode);
          result.seen += 1;
          if (insert) {
            result.inserted += insert.run(path, table.name, key, digest(json), json, Date.now()).changes;
          }
        }
      }
    }
  };
  if (options.dryRun) run();
  else target.transaction(run)();
  return result;
}
