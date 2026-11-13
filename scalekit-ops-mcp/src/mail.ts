import { ScalekitClient } from "@scalekit-sdk/node";

export const MAX_RESULTS = 50;
export const DEFAULT_RESULTS = 10;
const MAX_OUTPUT_BYTES = 200_000;
const MAX_QUERY_LENGTH = 500;
const BODY_LIMIT_SINGLE = 100_000;
const BODY_LIMIT_LIST = 5_000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const FORMATS = ["minimal", "metadata", "full"] as const;
export type MailFormat = (typeof FORMATS)[number];

/**
 * Read-only provider tools reachable through Scalekit AgentKit. Tool names are fixed here and the connected
 * account comes from the environment, so a client can never pick a different tool (send, delete, ...) or account.
 * To add a provider: add an entry with read-only tools and set its <accountEnv>.
 */
export const MAIL_PROVIDERS = {
  gmail: {
    accountEnv: "GMAIL_CONNECTED_ACCOUNT_ID",
    tools: {
      fetch: "gmail_fetch_mails",
      get: "gmail_get_message_by_id",
      thread: "gmail_get_thread_by_id",
      labels: "gmail_list_labels",
    },
  },
} as const;
export type MailProvider = keyof typeof MAIL_PROVIDERS;

export interface MailRequest {
  toolName: string;
  connectedAccountId: string;
  params: Record<string, unknown>;
}

/** Providers with a connected account configured; empty when Scalekit credentials are missing. */
export function configuredMailProviders(env: NodeJS.ProcessEnv = process.env): MailProvider[] {
  if (!env.SCALEKIT_ENV_URL || !env.SCALEKIT_CLIENT_ID || !env.SCALEKIT_CLIENT_SECRET) return [];
  return (Object.keys(MAIL_PROVIDERS) as MailProvider[]).filter((p) => !!env[MAIL_PROVIDERS[p].accountEnv]?.trim());
}

function base(provider: MailProvider, action: keyof (typeof MAIL_PROVIDERS)["gmail"]["tools"], env: NodeJS.ProcessEnv) {
  const spec = MAIL_PROVIDERS[provider];
  if (!spec) throw new Error(`unknown provider: ${provider}`);
  const connectedAccountId = env[spec.accountEnv]?.trim();
  if (!connectedAccountId) throw new Error(`${provider} is not configured (set ${spec.accountEnv})`);
  return { toolName: spec.tools[action], connectedAccountId };
}

function checkId(label: string, v: string): string {
  if (!ID_RE.test(v ?? "")) throw new Error(`${label} must be 1-64 characters of letters, digits, _ or -`);
  return v;
}

function checkFormat(v: string | undefined, fallback: MailFormat): MailFormat {
  const f = v ?? fallback;
  if (!FORMATS.includes(f as MailFormat)) throw new Error(`format must be one of ${FORMATS.join(", ")} (raw is not exposed)`);
  return f as MailFormat;
}

export interface MailQuery {
  provider: MailProvider;
  query?: string;
  maxResults?: number;
  format?: MailFormat;
  labelIds?: string[];
  pageToken?: string;
  includeSpamTrash?: boolean;
}

export function buildMailRequest(q: MailQuery, env: NodeJS.ProcessEnv = process.env): MailRequest {
  const query = q.query?.trim();
  if (query && query.length > MAX_QUERY_LENGTH) throw new Error(`query is longer than ${MAX_QUERY_LENGTH} characters`);
  const maxResults = Math.min(Math.max(Math.trunc(q.maxResults ?? DEFAULT_RESULTS), 1), MAX_RESULTS);
  const params: Record<string, unknown> = { max_results: maxResults };
  if (query) params.query = query;
  if (q.format) params.format = checkFormat(q.format, "metadata");
  if (q.labelIds?.length) params.label_ids = q.labelIds.map((l) => checkId("labelIds[]", l));
  if (q.pageToken) params.page_token = q.pageToken;
  if (q.includeSpamTrash) params.include_spam_trash = true;
  return { ...base(q.provider, "fetch", env), params };
}

export function buildGetRequest(q: { provider: MailProvider; messageId: string; format?: MailFormat }, env: NodeJS.ProcessEnv = process.env): MailRequest {
  return { ...base(q.provider, "get", env), params: { message_id: checkId("messageId", q.messageId), format: checkFormat(q.format, "full") } };
}

export function buildThreadRequest(q: { provider: MailProvider; threadId: string; format?: MailFormat }, env: NodeJS.ProcessEnv = process.env): MailRequest {
  return { ...base(q.provider, "thread", env), params: { thread_id: checkId("threadId", q.threadId), format: checkFormat(q.format, "full") } };
}

export function buildLabelsRequest(q: { provider: MailProvider }, env: NodeJS.ProcessEnv = process.env): MailRequest {
  return { ...base(q.provider, "labels", env), params: {} };
}

const decode = (data: string) => Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

const decodeEntities = (v: string) =>
  v.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");

const tagsToText = (v: string) => decodeEntities(v.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
const ANCHOR_RE = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
const MAX_LINKS = 50;
const MAX_URL_LENGTH = 4_000;

export interface MailLink {
  text: string;
  url: string;
}

/** Only absolute http(s) URLs are kept; mailto:, tel:, #anchors and javascript: are not links a person would click. */
function cleanUrl(raw: string): string | undefined {
  const url = decodeEntities(raw).trim();
  return /^https?:\/\//i.test(url) && url.length <= MAX_URL_LENGTH ? url : undefined;
}

/** Link URLs from HTML anchors (button text kept) and bare URLs in plain text; deduplicated, in reading order. */
export function extractLinks(html: string, text: string): MailLink[] {
  const found = new Map<string, MailLink>();
  const add = (url: string | undefined, label: string) => {
    if (url && !found.has(url) && found.size < MAX_LINKS) found.set(url, { text: label, url });
  };
  for (const m of html.matchAll(ANCHOR_RE)) add(cleanUrl(m[1] ?? m[2] ?? ""), tagsToText(m[3]));
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) add(cleanUrl(m[0].replace(/[.,;:!?]+$/, "")), "");
  return [...found.values()];
}

/** HTML to readable text. Links stay in the text as `label (url)`, so a button is not reduced to just its label. */
function stripHtml(html: string): string {
  return decodeEntities(
    html
      .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
      .replace(ANCHOR_RE, (_, a, b, inner) => {
        const url = cleanUrl(a ?? b ?? "");
        const label = tagsToText(inner);
        return !url ? label : !label || label === url ? url : `${label} (${url})`;
      })
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface Part {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: Part[];
}

function walk(part: Part, out: { text: string[]; html: string[]; attachments: { filename: string; mimeType?: string; size?: number }[] }) {
  if (part.filename) out.attachments.push({ filename: part.filename, mimeType: part.mimeType, size: part.body?.size });
  else if (part.body?.data) {
    if (part.mimeType === "text/plain") out.text.push(decode(part.body.data));
    else if (part.mimeType === "text/html") out.html.push(decode(part.body.data));
  }
  for (const p of part.parts ?? []) walk(p, out);
}

const WANTED_HEADERS = ["from", "to", "cc", "subject", "date", "reply-to", "message-id"];

/** Gmail message -> headers, readable body and attachment names; the base64 payload tree is dropped. Undefined if it has no payload. */
export function shapeMessage(m: any, bodyLimit = BODY_LIMIT_SINGLE) {
  const payload: Part | undefined = m?.payload;
  if (!payload) return undefined;
  const out = { text: [] as string[], html: [] as string[], attachments: [] as { filename: string; mimeType?: string; size?: number }[] };
  walk(payload, out);
  const headers: Record<string, string> = {};
  for (const h of payload.headers ?? []) if (WANTED_HEADERS.includes(h.name.toLowerCase())) headers[h.name.toLowerCase()] = h.value;
  const html = out.html.join("\n");
  const text = out.text.join("\n").trim() || stripHtml(html);
  // Buttons often exist only in the HTML part, so links come from both parts, not just the one used for bodyText.
  const links = extractLinks(html, out.text.join("\n"));
  return {
    id: m.id,
    threadId: m.threadId,
    labelIds: m.labelIds,
    snippet: m.snippet,
    headers,
    bodyText: text.slice(0, bodyLimit),
    bodyTruncated: text.length > bodyLimit || undefined,
    links,
    bodySource: out.text.length ? "text/plain" : out.html.length ? "text/html (tags stripped)" : "none",
    attachments: out.attachments,
  };
}

/** Shape Scalekit's tool data: a message, a thread of messages, or a list of messages. Anything else passes through. */
export function shapeMailData(data: any): unknown {
  if (!data || typeof data !== "object") return data ?? {};
  const msg = data.payload ? data : data.message?.payload ? data.message : undefined;
  if (msg) return shapeMessage(msg);
  const list: any[] | undefined = Array.isArray(data.messages) ? data.messages : undefined;
  if (list?.some((m) => m?.payload)) {
    const { messages: _drop, ...rest } = data;
    return { ...rest, messages: list.map((m) => shapeMessage(m, BODY_LIMIT_LIST) ?? m) };
  }
  return data;
}

/** Cut the payload to the byte budget; mail bodies can be large. */
export function shapeMailResult(data: unknown): { truncated: boolean; data: unknown } {
  const text = JSON.stringify(data ?? {});
  if (text.length <= MAX_OUTPUT_BYTES) return { truncated: false, data: data ?? {} };
  return { truncated: true, data: { note: `result exceeded ${MAX_OUTPUT_BYTES} bytes; lower maxResults or narrow the query`, preview: text.slice(0, MAX_OUTPUT_BYTES) } };
}

let client: ScalekitClient | undefined;
function scalekit(): ScalekitClient {
  client ??= new ScalekitClient(process.env.SCALEKIT_ENV_URL!, process.env.SCALEKIT_CLIENT_ID!, process.env.SCALEKIT_CLIENT_SECRET!);
  return client;
}

async function run(provider: MailProvider, req: MailRequest) {
  const res = await scalekit().tools.executeTool(req);
  return { provider, executionId: res.executionId, ...shapeMailResult(shapeMailData(res.data)) };
}

export const fetchMail = (q: MailQuery) => run(q.provider, buildMailRequest(q));
export const getMail = (q: Parameters<typeof buildGetRequest>[0]) => run(q.provider, buildGetRequest(q));
export const getMailThread = (q: Parameters<typeof buildThreadRequest>[0]) => run(q.provider, buildThreadRequest(q));
export const listMailLabels = (q: Parameters<typeof buildLabelsRequest>[0]) => run(q.provider, buildLabelsRequest(q));
