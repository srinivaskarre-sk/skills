import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 500;
export const MAX_RESULT_BYTES = 200_000;
export const DEFAULT_MAX_ROWS = 10_000;

// Where common senders put the event name; checked in order, headers before body.
const EVENT_HEADERS = ["x-github-event", "x-gitlab-event", "x-event-key", "x-webhook-event"];
const EVENT_BODY_KEYS = ["event", "event_type", "eventType", "type", "action"];
// Never persisted: the ingest token itself and anything credential-shaped.
const SENSITIVE_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "x-webhook-token", "x-api-key"]);

export interface WebhookInsert {
  source: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  remoteAddr?: string;
}

export interface WebhookQuery {
  source?: string;
  event?: string;
  sinceId?: number;
  since?: string;
  until?: string;
  search?: string;
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export interface WebhookRow {
  id: number;
  receivedAt: string;
  source: string;
  event: string | null;
  contentType: string | null;
  remoteAddr: string | null;
  headers: Record<string, string>;
  body: unknown;
}

export function deriveEvent(headers: Record<string, string | string[] | undefined>, body: string): string | null {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  for (const h of EVENT_HEADERS) {
    const v = lower[h];
    if (typeof v === "string" && v) return v;
  }
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const k of EVENT_BODY_KEYS) {
        const v = (parsed as Record<string, unknown>)[k];
        if (typeof v === "string" && v) return v;
      }
    }
  } catch {
    // Non-JSON bodies simply have no derivable event.
  }
  return null;
}

function sanitizeHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (SENSITIVE_HEADERS.has(key) || v === undefined) continue;
    out[key] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => "\\" + m);
}

export function openWebhookStore(
  file: string = process.env.WEBHOOKS_DB_FILE ?? "logs/webhooks.db",
  maxRows: number = Number(process.env.WEBHOOK_MAX_ROWS ?? DEFAULT_MAX_ROWS),
) {
  const path = file === ":memory:" ? file : resolve(file);
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      received_at TEXT NOT NULL,
      source TEXT NOT NULL,
      event TEXT,
      content_type TEXT,
      remote_addr TEXT,
      headers TEXT NOT NULL,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webhooks_source_id ON webhooks(source, id);
    CREATE INDEX IF NOT EXISTS idx_webhooks_received_at ON webhooks(received_at);
  `);

  function insert(input: WebhookInsert): { id: number; receivedAt: string; event: string | null } {
    const receivedAt = new Date().toISOString();
    const headers = sanitizeHeaders(input.headers);
    const event = deriveEvent(input.headers, input.body);
    const res = db
      .prepare("INSERT INTO webhooks (received_at, source, event, content_type, remote_addr, headers, body) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(receivedAt, input.source, event, headers["content-type"] ?? null, input.remoteAddr ?? null, JSON.stringify(headers), input.body);
    // Keep at most maxRows: the row at OFFSET maxRows (newest-first) is the first one over budget.
    db.prepare("DELETE FROM webhooks WHERE id <= (SELECT id FROM webhooks ORDER BY id DESC LIMIT 1 OFFSET ?)").run(maxRows);
    return { id: Number(res.lastInsertRowid), receivedAt, event };
  }

  function query(q: WebhookQuery): { count: number; truncated: boolean; lastId: number | null; webhooks: WebhookRow[] } {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (q.source) {
      where.push("source = ?");
      params.push(q.source);
    }
    if (q.event) {
      where.push("event = ?");
      params.push(q.event);
    }
    if (q.sinceId !== undefined) {
      where.push("id > ?");
      params.push(q.sinceId);
    }
    if (q.since) {
      where.push("received_at >= ?");
      params.push(new Date(q.since).toISOString());
    }
    if (q.until) {
      where.push("received_at <= ?");
      params.push(new Date(q.until).toISOString());
    }
    if (q.search) {
      where.push("body LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(q.search)}%`);
    }
    const order = q.order === "asc" ? "ASC" : "DESC";
    const limit = Math.min(Math.max(q.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const offset = Math.max(q.offset ?? 0, 0);
    const sql =
      "SELECT id, received_at, source, event, content_type, remote_addr, headers, body FROM webhooks" +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      ` ORDER BY id ${order} LIMIT ? OFFSET ?`;
    const raw = db.prepare(sql).all(...params, limit + 1, offset) as Record<string, string | number | null>[];

    let truncated = raw.length > limit;
    const rows: WebhookRow[] = [];
    let bytes = 0;
    for (const r of raw.slice(0, limit)) {
      let body: unknown = r.body;
      try {
        body = JSON.parse(r.body as string);
      } catch {
        // Keep non-JSON bodies as raw text.
      }
      const row: WebhookRow = {
        id: Number(r.id),
        receivedAt: r.received_at as string,
        source: r.source as string,
        event: r.event as string | null,
        contentType: r.content_type as string | null,
        remoteAddr: r.remote_addr as string | null,
        headers: JSON.parse(r.headers as string),
        body,
      };
      bytes += JSON.stringify(row).length;
      if (bytes > MAX_RESULT_BYTES && rows.length > 0) {
        truncated = true;
        break;
      }
      rows.push(row);
    }
    const lastId = rows.length ? Math.max(...rows.map((r) => r.id)) : null;
    return { count: rows.length, truncated, lastId, webhooks: rows };
  }

  function sources(): { source: string; count: number; lastReceivedAt: string; events: Record<string, number> }[] {
    const raw = db
      .prepare("SELECT source, COALESCE(event, '') AS event, COUNT(*) AS c, MAX(received_at) AS last FROM webhooks GROUP BY source, event")
      .all() as { source: string; event: string; c: number; last: string }[];
    const bySource = new Map<string, { source: string; count: number; lastReceivedAt: string; events: Record<string, number> }>();
    for (const r of raw) {
      let s = bySource.get(r.source);
      if (!s) {
        s = { source: r.source, count: 0, lastReceivedAt: r.last, events: {} };
        bySource.set(r.source, s);
      }
      s.count += Number(r.c);
      if (r.last > s.lastReceivedAt) s.lastReceivedAt = r.last;
      s.events[r.event || "(none)"] = Number(r.c);
    }
    return [...bySource.values()].sort((a, b) => (a.lastReceivedAt < b.lastReceivedAt ? 1 : -1));
  }

  return { insert, query, sources, close: () => db.close() };
}

export type WebhookStore = ReturnType<typeof openWebhookStore>;
