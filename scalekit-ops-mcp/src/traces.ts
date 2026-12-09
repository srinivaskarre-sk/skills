import { accessToken, parseDuration, resetAccessToken } from "./metrics.js";
import { validateProject } from "./gcloud.js";

const TRACE = "https://cloudtrace.googleapis.com";
const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 200_000;
export const MAX_TRACES = 100;
export const DEFAULT_TRACES = 20;
export const MAX_SPANS = 500;
export const MAX_WINDOW_SECONDS = 7 * 86_400;
const TRACE_ID_RE = /^[0-9a-f]{32}$/i;
const VIEWS = ["MINIMAL", "ROOTSPAN"] as const;
export { VIEWS as TRACE_VIEWS };

export interface TraceListQuery {
  project: string;
  /** Raw Cloud Trace filter, ANDed with the structured fields below. */
  filter?: string;
  /** Root span name; exact match unless rootPrefix is set. */
  rootSpan?: string;
  /** Any span in the trace with this name. */
  spanName?: string;
  /** Prefix match (instead of exact) for rootSpan and spanName. */
  prefix?: boolean;
  method?: string;
  url?: string;
  /** Minimum latency, e.g. 500ms, 2s. */
  minLatency?: string;
  httpStatus?: number;
  labels?: Record<string, string>;
  startTime?: string;
  endTime?: string;
  lookback?: string;
  view?: (typeof VIEWS)[number];
  limit?: number;
}

export interface TraceRequest {
  path: string;
  params: Record<string, string>;
}

function isoMs(label: string, v: string): number {
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`${label} must be an ISO-8601 timestamp, got: ${v}`);
  return t;
}

export function validateTraceId(id: string) {
  if (!TRACE_ID_RE.test(id)) throw new Error(`traceId must be 32 hex characters, got: ${id}`);
}

// Filter values are single tokens: no whitespace, quotes or filter operators that could add terms.
const TOKEN_RE = /^[\w./:@%-]{1,200}$/;
const LABEL_KEY_RE = /^[\w./-]{1,100}$/;
const LATENCY_RE = /^\d{1,6}(ms|s|m)$/;

function token(label: string, v: string): string {
  if (!TOKEN_RE.test(v)) throw new Error(`${label} must be a single token of letters, digits and . / : @ % _ -, got: ${v}`);
  return v;
}

/** Combine the structured fields and the raw filter into one Cloud Trace filter string. */
export function buildTraceFilter(p: TraceListQuery): string | undefined {
  const parts: string[] = [];
  const exact = p.prefix ? "" : "+";
  if (p.rootSpan) parts.push(`${exact}root:${token("rootSpan", p.rootSpan)}`);
  if (p.spanName) parts.push(`${exact}span:${token("spanName", p.spanName)}`);
  if (p.method) parts.push(`+method:${token("method", p.method.toUpperCase())}`);
  if (p.url) parts.push(`url:${token("url", p.url)}`);
  if (p.minLatency) {
    if (!LATENCY_RE.test(p.minLatency)) throw new Error(`minLatency must look like 500ms, 2s or 1m, got: ${p.minLatency}`);
    parts.push(`latency:${p.minLatency}`);
  }
  const labels = { ...p.labels };
  if (p.httpStatus !== undefined) labels["/http/status_code"] = String(Math.trunc(p.httpStatus));
  for (const [k, v] of Object.entries(labels)) {
    if (!LABEL_KEY_RE.test(k)) throw new Error(`invalid label key: ${k}`);
    parts.push(`${k}:${token(`label ${k}`, v)}`);
  }
  if (p.filter?.trim()) parts.push(p.filter.trim());
  return parts.length ? parts.join(" ") : undefined;
}

/** Build a Cloud Trace v1 list request. Only GET endpoints are ever produced. */
export function buildListRequest(p: TraceListQuery, now = Date.now()): TraceRequest {
  validateProject(p.project);
  const end = p.endTime ? isoMs("endTime", p.endTime) : now;
  if (p.startTime && p.lookback) throw new Error("pass either startTime or lookback, not both");
  const start = p.startTime ? isoMs("startTime", p.startTime) : end - parseDuration("lookback", p.lookback ?? "1h") * 1000;
  if (start >= end) throw new Error("startTime must be before endTime");
  if (end - start > MAX_WINDOW_SECONDS * 1000) throw new Error(`window is longer than ${MAX_WINDOW_SECONDS / 86_400}d`);
  const pageSize = Math.min(Math.max(Math.trunc(p.limit ?? DEFAULT_TRACES), 1), MAX_TRACES);
  const params: Record<string, string> = {
    startTime: new Date(start).toISOString(),
    endTime: new Date(end).toISOString(),
    view: p.view ?? "ROOTSPAN",
    pageSize: String(pageSize),
    orderBy: "start desc",
  };
  const filter = buildTraceFilter(p);
  if (filter) params.filter = filter;
  return { path: `/v1/projects/${p.project}/traces`, params };
}

export function buildGetRequest(project: string, traceId: string): TraceRequest {
  validateProject(project);
  validateTraceId(traceId);
  return { path: `/v1/projects/${project}/traces/${traceId}`, params: {} };
}

async function getJson(req: TraceRequest): Promise<any> {
  const url = new URL(req.path, TRACE);
  for (const [k, v] of Object.entries(req.params)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: "GET",
    headers: { authorization: `Bearer ${await accessToken()}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`trace API returned HTTP ${res.status} with non-JSON body`);
  }
  if (!res.ok) {
    if (res.status === 401) resetAccessToken();
    throw new Error(`trace API HTTP ${res.status}: ${body.error?.message ?? text.slice(0, 300)}`);
  }
  return body;
}

const durationMs = (s: any) => Math.round((Date.parse(s.endTime) - Date.parse(s.startTime)) * 1000) / 1000;

export function shapeSpan(s: any) {
  return {
    spanId: s.spanId,
    parentSpanId: s.parentSpanId,
    name: s.name,
    kind: s.kind,
    startTime: s.startTime,
    durationMs: durationMs(s),
    labels: s.labels,
  };
}

/** Compact trace summary: root span name, start and duration. */
export function shapeTraceSummary(t: any) {
  const spans: any[] = t.spans ?? [];
  const root = spans.find((s) => !s.parentSpanId) ?? spans[0];
  return { traceId: t.traceId, rootSpan: root && { name: root.name, startTime: root.startTime, durationMs: durationMs(root), labels: root.labels } };
}

/** Spans sorted by start time, cut to MAX_SPANS and the byte budget. */
export function shapeTrace(t: any) {
  const spans = [...(t.spans ?? [])].sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
  const kept: ReturnType<typeof shapeSpan>[] = [];
  let size = 0;
  let truncated = false;
  for (const s of spans) {
    const shaped = shapeSpan(s);
    size += JSON.stringify(shaped).length;
    if (kept.length >= MAX_SPANS || size > MAX_OUTPUT_BYTES) {
      truncated = true;
      break;
    }
    kept.push(shaped);
  }
  return { traceId: t.traceId, projectId: t.projectId, spanCount: spans.length, truncated, spans: kept };
}

export async function listTraces(p: TraceListQuery) {
  const req = buildListRequest(p);
  const body = await getJson(req);
  const traces = (body.traces ?? []).map(shapeTraceSummary);
  return { count: traces.length, hasMore: Boolean(body.nextPageToken), window: { startTime: req.params.startTime, endTime: req.params.endTime }, traces };
}

export async function getTrace(project: string, traceId: string) {
  return shapeTrace(await getJson(buildGetRequest(project, traceId)));
}
