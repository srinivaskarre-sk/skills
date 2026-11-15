import { execFile } from "node:child_process";

export const MAX_TAIL = 200;
export const DEFAULT_TAIL = 100;
const MAX_OUTPUT_BYTES = 100_000;
const TIMEOUT_MS = 30_000;

const NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const SELECTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._/=,!() -]*$/;
const SINCE_RE = /^([1-9]\d{0,3})([smh])$/;

export const RESOURCES = ["rollouts", "pods", "hpa", "events"] as const;
export type Resource = (typeof RESOURCES)[number];

// Fully-qualified so an unrelated CRD with the same short name can never be picked up.
const KUBECTL_RESOURCE: Record<Resource, string> = {
  rollouts: "rollouts.argoproj.io",
  pods: "pods",
  hpa: "horizontalpodautoscalers.autoscaling",
  events: "events",
};

// Columns answer "which tag is running, did it roll out, is anything crashing" without dumping full objects.
const COLUMNS: Partial<Record<Resource, string>> = {
  rollouts:
    "NAME:.metadata.name,DESIRED:.spec.replicas,CURRENT:.status.replicas,UPDATED:.status.updatedReplicas," +
    "AVAILABLE:.status.availableReplicas,PHASE:.status.phase,IMAGES:.spec.template.spec.containers[*].image",
  pods:
    "NAME:.metadata.name,PHASE:.status.phase,RESTARTS:.status.containerStatuses[*].restartCount," +
    "LAST_TERMINATED:.status.containerStatuses[*].lastState.terminated.reason,STARTED:.status.startTime," +
    "NODE:.spec.nodeName,IMAGES:.spec.containers[*].image",
};

const csv = (raw: string | undefined, fallback: string) =>
  (raw?.trim() || fallback).split(",").map((s) => s.trim()).filter(Boolean);

/** Contexts and namespaces are allowlisted, never free-form: a typo or injected value can't reach another cluster. */
export const allowedContexts = () => csv(process.env.KUBE_CONTEXTS, "prd-us,prd-eu");
export const allowedNamespaces = () => csv(process.env.KUBE_NAMESPACES, "scalekit");

export interface Target {
  context: string;
  namespace?: string;
}

function target(t: Target): string[] {
  const namespace = t.namespace ?? "scalekit";
  if (!allowedContexts().includes(t.context)) throw new Error(`context ${t.context} is not in KUBE_CONTEXTS (${allowedContexts().join(", ")})`);
  if (!allowedNamespaces().includes(namespace)) throw new Error(`namespace ${namespace} is not in KUBE_NAMESPACES (${allowedNamespaces().join(", ")})`);
  return ["--context", t.context, "--namespace", namespace, "--request-timeout=20s"];
}

function name(label: string, v: string): string {
  if (!NAME_RE.test(v) || v.length > 253) throw new Error(`${label} must be a Kubernetes name, got: ${v}`);
  return v;
}

function selector(v: string): string {
  if (!SELECTOR_RE.test(v) || v.length > 200) throw new Error(`selector must be a label selector like app.scalekit.com/name=authentication, got: ${v}`);
  return `--selector=${v}`;
}

export interface GetQuery extends Target {
  resource: Resource;
  name?: string;
  selector?: string;
  /** events only: Warning events only */
  warningsOnly?: boolean;
  /** events only: events about one object, e.g. a pod name */
  involvedObject?: string;
}

/** Only `get`, `top` and `logs` are ever built: read-only by construction. Secrets/configmaps are not in RESOURCES. */
export function buildGetArgs(q: GetQuery): string[] {
  if (!RESOURCES.includes(q.resource)) throw new Error(`resource must be one of ${RESOURCES.join(", ")}`);
  const args = [...target(q), "get", KUBECTL_RESOURCE[q.resource]];
  if (q.name) args.push(name("name", q.name));
  if (q.selector) args.push(selector(q.selector));
  if (q.resource === "events") {
    const fields: string[] = [];
    if (q.warningsOnly) fields.push("type=Warning");
    if (q.involvedObject) fields.push(`involvedObject.name=${name("involvedObject", q.involvedObject)}`);
    if (fields.length) args.push(`--field-selector=${fields.join(",")}`);
    args.push("--sort-by=.lastTimestamp");
  } else if ((q.warningsOnly || q.involvedObject) ) {
    throw new Error("warningsOnly and involvedObject apply to events only");
  }
  const columns = COLUMNS[q.resource];
  args.push(...(columns ? ["-o", `custom-columns=${columns}`] : ["-o", "wide"]));
  return args;
}

export interface TopQuery extends Target {
  selector?: string;
}

export function buildTopArgs(q: TopQuery): string[] {
  const args = [...target(q), "top", "pods"];
  if (q.selector) args.push(selector(q.selector));
  return args;
}

export interface LogsQuery extends Target {
  pod: string;
  container: string;
  /** e.g. 15m; at most 1h */
  since?: string;
  tail?: number;
}

export function buildLogsArgs(q: LogsQuery): string[] {
  const since = q.since ?? "15m";
  const m = SINCE_RE.exec(since);
  const seconds = m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] as "s" | "m" | "h"] : NaN;
  if (!(seconds <= 3600)) throw new Error(`since must look like 90s, 15m or 1h (max 1h), got: ${since}`);
  const tail = Math.min(Math.max(Math.trunc(q.tail ?? DEFAULT_TAIL), 1), MAX_TAIL);
  return [...target(q), "logs", name("pod", q.pod), "-c", name("container", q.container), `--since=${since}`, `--tail=${tail}`, "--timestamps"];
}

export interface KubeResult {
  output: string;
  truncated: boolean;
  command: string;
}

export function runKubectl(args: string[]): Promise<KubeResult> {
  const command = `kubectl ${args.join(" ")}`;
  return new Promise((resolve, reject) => {
    execFile("kubectl", args, { timeout: TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`kubectl failed: ${stderr?.trim() || err.message}`));
      // Byte budget so one call can't flood the client context; logs keep their newest lines.
      const truncated = stdout.length > MAX_OUTPUT_BYTES;
      resolve({ output: truncated ? stdout.slice(-MAX_OUTPUT_BYTES) : stdout, truncated, command });
    });
  });
}
