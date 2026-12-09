import { execFile } from "node:child_process";
import { validateProject } from "./gcloud.js";

const MONITORING = "https://monitoring.googleapis.com";
const MAX_OUTPUT_BYTES = 200_000;
const TIMEOUT_MS = 30_000;
const TOKEN_TTL_MS = 5 * 60_000;

export const MAX_WINDOW_SECONDS = 14 * 86_400;
export const MAX_POINTS_PER_SERIES = 1_500;
export const MAX_SERIES = 100;
export const DEFAULT_LOOKBACK = "1h";
const MAX_QUERY_LENGTH = 4_000;
const MAX_REGEX_LENGTH = 200;

export interface PromQuery {
  project: string;
  query: string;
  instant?: boolean;
  time?: string;
  start?: string;
  end?: string;
  lookback?: string;
  step?: string;
}

export interface PromRequest {
  path: string;
  params: Record<string, string>;
  /** Effective step in seconds (range queries only); may be raised to respect MAX_POINTS_PER_SERIES. */
  stepSeconds?: number;
  stepRaised?: boolean;
}

/** Parse 30s / 5m / 3h / 2d into seconds. */
export function parseDuration(label: string, v: string): number {
  const m = /^(\d{1,6})([smhd])$/.exec(v.trim());
  if (!m) throw new Error(`${label} must look like 30s, 5m, 3h or 2d, got: ${v}`);
  const n = Number(m[1]) * { s: 1, m: 60, h: 3_600, d: 86_400 }[m[2] as "s" | "m" | "h" | "d"];
  if (n <= 0) throw new Error(`${label} must be positive`);
  return n;
}

function isoSeconds(label: string, v: string): number {
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`${label} must be an ISO-8601 timestamp, got: ${v}`);
  return Math.floor(t / 1000);
}

function promPath(project: string, endpoint: string) {
  return `/v1/projects/${project}/location/global/prometheus/api/v1/${endpoint}`;
}

/** Build a Managed Prometheus query / query_range request. Only GET endpoints are ever produced. */
export function buildPromRequest(p: PromQuery, now = Math.floor(Date.now() / 1000)): PromRequest {
  validateProject(p.project);
  const query = p.query?.trim();
  if (!query) throw new Error("query is required");
  if (query.length > MAX_QUERY_LENGTH) throw new Error(`query is longer than ${MAX_QUERY_LENGTH} characters`);

  if (p.instant) {
    const params: Record<string, string> = { query };
    if (p.time) params.time = String(isoSeconds("time", p.time));
    return { path: promPath(p.project, "query"), params };
  }

  const end = p.end ? isoSeconds("end", p.end) : now;
  if (p.start && p.lookback) throw new Error("pass either start or lookback, not both");
  const start = p.start ? isoSeconds("start", p.start) : end - parseDuration("lookback", p.lookback ?? DEFAULT_LOOKBACK);
  const window = end - start;
  if (window <= 0) throw new Error("start must be before end");
  if (window > MAX_WINDOW_SECONDS) throw new Error(`window is longer than ${MAX_WINDOW_SECONDS / 86_400}d`);

  // Default to ~240 points; never return more than MAX_POINTS_PER_SERIES per series.
  const requested = p.step ? parseDuration("step", p.step) : Math.max(60, Math.ceil(window / 240));
  const minStep = Math.ceil(window / MAX_POINTS_PER_SERIES);
  const stepSeconds = Math.max(requested, minStep);
  return {
    path: promPath(p.project, "query_range"),
    params: { query, start: String(start), end: String(end), step: `${stepSeconds}s` },
    stepSeconds,
    stepRaised: stepSeconds > requested,
  };
}

export function compileNameRegex(v: string): RegExp {
  if (!v || v.length > MAX_REGEX_LENGTH) throw new Error(`nameRegex must be 1-${MAX_REGEX_LENGTH} characters`);
  try {
    return new RegExp(v, "i");
  } catch (e) {
    throw new Error(`invalid nameRegex: ${(e as Error).message}`);
  }
}

export function resetAccessToken() {
  cachedToken = undefined;
}

let cachedToken: { value: string; expires: number } | undefined;

/** Access token from the operator's own `gcloud auth login`. Never logged or returned to clients. */
export function accessToken(): Promise<string> {
  if (cachedToken && cachedToken.expires > Date.now()) return Promise.resolve(cachedToken.value);
  return new Promise((resolve, reject) => {
    execFile(
      "gcloud",
      ["auth", "print-access-token", "--quiet"],
      { timeout: TIMEOUT_MS, env: { ...process.env, CLOUDSDK_CORE_DISABLE_PROMPTS: "1" } },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`gcloud auth failed: ${stderr?.trim() || err.message}`));
        const value = stdout.trim();
        cachedToken = { value, expires: Date.now() + TOKEN_TTL_MS };
        resolve(value);
      },
    );
  });
}

async function getJson(path: string, params: Record<string, string | string[]>): Promise<any> {
  const url = new URL(path, MONITORING);
  for (const [k, v] of Object.entries(params)) for (const item of [v].flat()) url.searchParams.append(k, item);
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
    throw new Error(`monitoring API returned HTTP ${res.status} with non-JSON body`);
  }
  if (!res.ok || body.status === "error") {
    if (res.status === 401) cachedToken = undefined;
    throw new Error(`monitoring API HTTP ${res.status}: ${body.error?.message ?? body.error ?? text.slice(0, 300)}`);
  }
  return body;
}

export interface Series {
  labels: Record<string, string>;
  points: [string, number][];
  min: number;
  max: number;
  last: number;
}

/** Shape a Prometheus API result into compact series, cut to MAX_SERIES and the byte budget. */
export function shapePromResult(data: any): { resultType: string; seriesCount: number; truncated: boolean; series: Series[] } {
  const resultType: string = data?.resultType ?? "unknown";
  const raw: any[] = resultType === "scalar" ? [{ metric: {}, value: data.result }] : (data?.result ?? []);
  const series: Series[] = [];
  let size = 0;
  let truncated = raw.length > MAX_SERIES;
  for (const r of raw.slice(0, MAX_SERIES)) {
    const values: [number, string][] = r.values ?? (r.value ? [r.value] : []);
    const points = values.map(([t, v]) => [new Date(t * 1000).toISOString(), Number(v)] as [string, number]);
    const nums = points.map((p) => p[1]).filter((n) => Number.isFinite(n));
    const s: Series = {
      labels: r.metric ?? {},
      points,
      min: nums.length ? Math.min(...nums) : NaN,
      max: nums.length ? Math.max(...nums) : NaN,
      last: nums.length ? nums[nums.length - 1] : NaN,
    };
    size += JSON.stringify(s).length;
    if (size > MAX_OUTPUT_BYTES) {
      truncated = true;
      break;
    }
    series.push(s);
  }
  return { resultType, seriesCount: raw.length, truncated, series };
}

export async function queryPromql(p: PromQuery) {
  const req = buildPromRequest(p);
  const body = await getJson(req.path, req.params);
  return { ...shapePromResult(body.data), step: req.stepSeconds ? `${req.stepSeconds}s` : undefined, stepRaised: req.stepRaised || undefined, request: req.params };
}

export async function listMetricNames(project: string, nameRegex: string, limit = 200) {
  validateProject(project);
  const re = compileNameRegex(nameRegex);
  const body = await getJson(promPath(project, "label/__name__/values"), {});
  const names: string[] = (body.data ?? []).filter((n: string) => re.test(n));
  return { total: names.length, truncated: names.length > limit, names: names.slice(0, limit) };
}

/** Label sets of the series matching a selector over a recent window; values of high-cardinality labels are summarised. */
export async function describeSeries(project: string, selector: string, lookback = "15m", sampleSize = 20) {
  validateProject(project);
  if (!selector?.trim() || selector.length > MAX_QUERY_LENGTH) throw new Error("selector is required");
  const end = Math.floor(Date.now() / 1000);
  const start = end - parseDuration("lookback", lookback);
  const body = await getJson(promPath(project, "series"), { "match[]": selector, start: String(start), end: String(end) });
  const all: Record<string, string>[] = body.data ?? [];
  const values = new Map<string, Set<string>>();
  for (const s of all) for (const [k, v] of Object.entries(s)) (values.get(k) ?? values.set(k, new Set()).get(k)!).add(v);
  const labels = Object.fromEntries(
    [...values].map(([k, set]) => [k, set.size <= 10 ? [...set].sort() : { distinctValues: set.size, examples: [...set].slice(0, 5) }]),
  );
  return { seriesCount: all.length, labels, sample: all.slice(0, sampleSize) };
}

export interface AlertCondition {
  name: string;
  kind: string;
  query?: string;
  duration?: string;
  threshold?: number;
  comparison?: string;
}

/** Reduce an alertPolicies.list item to what an operator triaging an alert needs. */
export function shapePolicy(p: any) {
  const conditions: AlertCondition[] = (p.conditions ?? []).map((c: any) => {
    const key = Object.keys(c).find((k) => k.startsWith("condition")) ?? "unknown";
    const spec = c[key] ?? {};
    return {
      name: c.displayName,
      kind: key.replace(/^condition/, ""),
      query: spec.query ?? spec.filter,
      duration: spec.duration,
      threshold: spec.thresholdValue,
      comparison: spec.comparison,
    };
  });
  return {
    name: p.displayName,
    id: String(p.name ?? "").split("/").pop(),
    enabled: p.enabled !== false,
    severity: p.severity,
    conditions,
    documentation: p.documentation?.content?.slice(0, 500),
  };
}

export async function listAlertPolicies(project: string, nameRegex?: string, includeDisabled = false) {
  validateProject(project);
  const re = nameRegex ? compileNameRegex(nameRegex) : undefined;
  const policies: ReturnType<typeof shapePolicy>[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page++) {
    const body = await getJson(`/v3/projects/${project}/alertPolicies`, { pageSize: "200", ...(pageToken ? { pageToken } : {}) });
    for (const p of body.alertPolicies ?? []) {
      const s = shapePolicy(p);
      if ((includeDisabled || s.enabled) && (!re || re.test(s.name ?? "") || s.conditions.some((c) => re.test(c.query ?? "")))) policies.push(s);
    }
    pageToken = body.nextPageToken;
    if (!pageToken) break;
  }
  return { count: policies.length, policies };
}

export const MAX_ALERTS = 200;
export const DEFAULT_ALERTS_LOOKBACK = "24h";

export interface AlertsQuery {
  project: string;
  state?: "OPEN" | "CLOSED";
  since?: string;
  lookback?: string;
  nameRegex?: string;
  limit?: number;
}

/** Monitoring `alerts.list` filter built only from validated values (an enum and a timestamp). */
export function buildAlertsFilter(p: AlertsQuery, now = Date.now()): string {
  if (p.since && p.lookback) throw new Error("pass either since or lookback, not both");
  const openTime = p.since
    ? new Date(isoSeconds("since", p.since) * 1000)
    : new Date(now - parseDuration("lookback", p.lookback ?? DEFAULT_ALERTS_LOOKBACK) * 1000);
  const parts = [`open_time>="${openTime.toISOString().replace(/\.\d{3}Z$/, "Z")}"`];
  if (p.state) {
    if (p.state !== "OPEN" && p.state !== "CLOSED") throw new Error("state must be OPEN or CLOSED");
    parts.push(`state="${p.state}"`);
  }
  return parts.join(" AND ");
}

/** Reduce an alerts.list item to what triage needs. */
export function shapeAlert(a: any) {
  return {
    id: String(a.name ?? "").split("/").pop(),
    state: a.state,
    openTime: a.openTime,
    closeTime: a.closeTime,
    policy: a.policy?.displayName,
    policyId: String(a.policy?.name ?? "").split("/").pop(),
    severity: a.policy?.severity,
    resourceType: a.resource?.type,
    resourceLabels: a.resource?.labels,
    metric: a.metric?.type,
  };
}

/** Fired alerts (incidents) in a window, with a per-policy rollup so a flapping alert is one line, not hundreds. */
export async function listAlerts(p: AlertsQuery) {
  validateProject(p.project);
  const re = p.nameRegex ? compileNameRegex(p.nameRegex) : undefined;
  const limit = Math.min(Math.max(Math.trunc(p.limit ?? 50), 1), MAX_ALERTS);
  const filter = buildAlertsFilter(p);
  const alerts: ReturnType<typeof shapeAlert>[] = [];
  let pageToken: string | undefined;
  let capped = false;
  for (let page = 0; page < 10; page++) {
    const body = await getJson(`/v3/projects/${p.project}/alerts`, {
      filter,
      pageSize: "1000",
      orderBy: "open_time desc",
      ...(pageToken ? { pageToken } : {}),
    });
    for (const a of body.alerts ?? []) {
      const s = shapeAlert(a);
      if (!re || re.test(s.policy ?? "")) alerts.push(s);
    }
    pageToken = body.nextPageToken;
    if (!pageToken) break;
    if (page === 9) capped = true;
  }
  const rollup = new Map<string, { policy: string; count: number; open: number; firstOpen: string; lastOpen: string }>();
  for (const a of alerts) {
    const key = a.policy ?? "unknown";
    const r = rollup.get(key) ?? { policy: key, count: 0, open: 0, firstOpen: a.openTime, lastOpen: a.openTime };
    r.count++;
    if (a.state === "OPEN") r.open++;
    if (a.openTime < r.firstOpen) r.firstOpen = a.openTime;
    if (a.openTime > r.lastOpen) r.lastOpen = a.openTime;
    rollup.set(key, r);
  }
  return {
    filter,
    total: alerts.length,
    truncated: alerts.length > limit || capped,
    byPolicy: [...rollup.values()].sort((x, y) => y.count - x.count),
    alerts: alerts.slice(0, limit),
  };
}
