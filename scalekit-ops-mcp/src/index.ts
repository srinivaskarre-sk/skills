import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { audit, AUDIT_LOG_FILE } from "./audit.js";
import { CLUSTER_NAMES, closePools, configuredClusters, execute, executeRaw } from "./db.js";
import { DEFAULT_LIMIT as LOG_DEFAULT_LIMIT, MAX_LIMIT as LOG_MAX_LIMIT, SEVERITIES, readLogs } from "./gcloud.js";
import { DEFAULT_RESULTS as MAIL_DEFAULT_RESULTS, FORMATS as MAIL_FORMATS, MAX_RESULTS as MAIL_MAX_RESULTS, configuredMailProviders, fetchMail, getMail, getMailThread, listMailLabels } from "./mail.js";
import { DEFAULT_TAIL as KUBE_DEFAULT_TAIL, MAX_TAIL as KUBE_MAX_TAIL, RESOURCES, buildGetArgs, buildLogsArgs, buildTopArgs, runKubectl } from "./kube.js";
import { describeSeries, listAlertPolicies, listAlerts, listMetricNames, MAX_ALERTS, MAX_POINTS_PER_SERIES, MAX_SERIES, queryPromql } from "./metrics.js";
import { MAX_ARGS as GCLOUD_MAX_ARGS, buildGcloudArgs, gcloudMode, runGcloud, type GcloudRequest } from "./gcloudcmd.js";
import { DEFAULT_TRACES, MAX_SPANS, MAX_TRACES, TRACE_VIEWS, getTrace, listTraces } from "./traces.js";
import { BLOCKED_TABLES as RAW_BLOCKED_TABLES, RAW_DEFAULT_LIMIT, RAW_MAX_LIMIT, checkRawSql, wrapWithLimit } from "./rawsql.js";
import { buildSelect, DEFAULT_LIMIT, LARGE_TABLE_MAX_LIMIT, LARGE_TABLE_MAX_OFFSET, LARGE_TABLES, MAX_LIMIT, OPS, validateSchema, type Schema } from "./query.js";
import { DEFAULT_LIMIT as WH_DEFAULT_LIMIT, MAX_LIMIT as WH_MAX_LIMIT, openWebhookStore } from "./webhooks.js";
import { TokenStore, parseMintRequest, type Principal } from "./tokens.js";

try {
  process.loadEnvFile(".env");
} catch {
  // .env is optional; DATABASE_URL / DB_* may come from the environment.
}

const PORT = Number(process.env.PORT ?? 8765);
const MAX_RUNTIME_MINUTES = Number(process.env.MAX_RUNTIME_MINUTES ?? 30);
// Defaults to the auto-shutdown window, so rotation is only a backstop if the shutdown timer fails.
const KEY_TTL_MINUTES = Number(process.env.KEY_TTL_MINUTES ?? MAX_RUNTIME_MINUTES);
const STARTED_AT = Date.now();
const SHUTDOWN_AT = STARTED_AT + MAX_RUNTIME_MINUTES * 60_000;
const tokens = new TokenStore();
let operatorKey = tokens.add({ label: "operator", tools: null, expiresAt: Date.now() + KEY_TTL_MINUTES * 60_000 });

// Agent tokens: minted over a Unix socket (0600, so only this OS user) — never over TCP, so ngrok can't reach it.
const MINT_SOCKET = resolve(process.env.MINT_SOCKET ?? join(homedir(), ".scalekit-ops", "mint.sock"));
const AGENT_TOKEN_TTL_SECONDS = Number(process.env.AGENT_TOKEN_TTL_SECONDS ?? 600);

const schema: Schema = JSON.parse(readFileSync(resolve(process.env.TABLES_FILE ?? "tables.json"), "utf8")).tables;
validateSchema(schema);
const clusters = configuredClusters();
const GCLOUD_MODE = gcloudMode();

// Webhook ingestion: external servers POST to /webhooks/<source> with a static token
// (separate from the rotating MCP key, which senders could never keep up with).
const WEBHOOK_TOKEN = (process.env.WEBHOOK_TOKEN ?? "").trim();
const webhooksEnabled = WEBHOOK_TOKEN.length >= 16;
if (WEBHOOK_TOKEN && !webhooksEnabled) console.error("WEBHOOK_TOKEN must be at least 16 characters; webhook ingestion disabled.");
const webhookStore = openWebhookStore();

function rotateKey() {
  tokens.remove(operatorKey.principal.id);
  operatorKey = tokens.add({ label: "operator", tools: null, expiresAt: Date.now() + KEY_TTL_MINUTES * 60_000 });
  printKey();
}
function printKey() {
  const expires = new Date(operatorKey.principal.expiresAt).toISOString();
  console.log(`[${new Date().toISOString()}] API key (valid until ${expires}): ${operatorKey.token}`);
}

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
// Recursive filter tree; deep validation (allowlist, depth, counts) happens in buildSelect.
const filter: z.ZodType = z.lazy(() =>
  z.union([
    z.object({ column: z.string(), op: z.enum(OPS), value: z.union([scalar, z.array(scalar)]).optional() }),
    z.object({ and: z.array(filter) }),
    z.object({ or: z.array(filter) }),
  ]),
);

/**
 * `allowed` = tools this caller may use (null = all). Tools outside it are never registered, so the
 * caller neither sees them in tools/list nor can call them. `seen` collects every tool name.
 */
function buildServer(allowed: ReadonlySet<string> | null = null, seen?: Set<string>): McpServer {
  const server = new McpServer({ name: "scalekit-ops-mcp", version: "0.2.0" });
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, ...rest: unknown[]) => {
    seen?.add(name);
    if (allowed && !allowed.has(name)) return undefined;
    return (register as (...a: unknown[]) => unknown)(name, ...rest);
  }) as typeof server.registerTool;

  server.registerTool(
    "read_gcp_logs",
    {
      title: "Read GCP logs",
      description:
        "Read-only query of Google Cloud Logging via `gcloud logging read`. Returns newest entries first. " +
        "Defaults to the last 1h if no time bound is given.",
      inputSchema: {
        project: z.string().describe("GCP project id, e.g. my-project-prod"),
        minSeverity: z.enum(SEVERITIES).optional().describe("Minimum severity"),
        resourceType: z.string().optional().describe("e.g. k8s_container"),
        namespace: z.string().optional().describe("Kubernetes namespace"),
        container: z.string().optional().describe("Container name"),
        pod: z.string().optional().describe("Pod name"),
        textSearch: z.string().optional().describe("Free-text match across the entry"),
        startTime: z.string().optional().describe("ISO-8601 start, e.g. 2026-10-15T10:00:00Z"),
        endTime: z.string().optional().describe("ISO-8601 end"),
        freshness: z.string().optional().describe("Relative window, e.g. 30m, 2h, 1d"),
        filter: z.string().optional().describe("Extra raw Cloud Logging filter, ANDed with the rest"),
        limit: z.number().int().min(1).max(LOG_MAX_LIMIT).optional().describe(`Max entries (default ${LOG_DEFAULT_LIMIT})`),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const started = Date.now();
      try {
        const res = await readLogs(args);
        audit({ event: "tool_call", tool: "read_gcp_logs", params: args, outcome: "ok", count: res.entries.length, truncated: res.truncated, command: res.command, durationMs: Date.now() - started });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ count: res.entries.length, truncated: res.truncated, command: res.command, entries: res.entries }),
            },
          ],
        };
      } catch (e) {
        audit({ event: "tool_call", tool: "read_gcp_logs", params: args, outcome: "error", error: (e as Error).message, durationMs: Date.now() - started });
        return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
      }
    },
  );

  // Metrics tools: read-only GETs against Cloud Monitoring with the operator's gcloud credentials.
  const metricsTool = <A extends object>(tool: string, fn: (args: A) => Promise<unknown>) => async (args: A) => {
    const started = Date.now();
    try {
      const res = await fn(args);
      audit({ event: "tool_call", tool, params: args, outcome: "ok", durationMs: Date.now() - started });
      return { content: [{ type: "text" as const, text: JSON.stringify(res) }] };
    } catch (e) {
      audit({ event: "tool_call", tool, params: args, outcome: "error", error: (e as Error).message, durationMs: Date.now() - started });
      return { isError: true, content: [{ type: "text" as const, text: (e as Error).message }] };
    }
  };
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

  server.registerTool(
    "list_traces",
    {
      title: "List Cloud Trace traces",
      description:
        "Read-only search of Cloud Trace (via the operator's gcloud credentials). Newest first, last 1h by default. " +
        "Returns trace ids with root span name, start and latency. Filter with rootSpan, spanName, method, url, minLatency, httpStatus, labels, or a raw `filter` (Cloud Trace syntax). Then call get_trace for the span tree.",
      inputSchema: {
        project: z.string().describe("GCP project id, e.g. sk-production-3bc1"),
        rootSpan: z.string().optional().describe("Root span name, e.g. /oauth/token (exact unless prefix=true)"),
        spanName: z.string().optional().describe("Match traces containing a span with this name, e.g. grpc.Sent.CreateUser"),
        prefix: z.boolean().optional().describe("Prefix-match rootSpan/spanName instead of exact"),
        method: z.string().optional().describe("HTTP method, e.g. POST"),
        url: z.string().optional().describe("URL substring/prefix match"),
        minLatency: z.string().optional().describe("Only traces at least this slow, e.g. 500ms, 2s"),
        httpStatus: z.number().int().optional().describe("HTTP status code, e.g. 500"),
        labels: z.record(z.string(), z.string()).optional().describe("Span label equals, e.g. {\"/http/user_agent\": \"curl\"}"),
        filter: z.string().optional().describe("Raw Cloud Trace filter, ANDed with the fields above"),
        lookback: z.string().optional().describe("Relative window, e.g. 30m, 2h, 1d (max 7d; default 1h)"),
        startTime: z.string().optional().describe("ISO-8601 start (or use lookback)"),
        endTime: z.string().optional().describe("ISO-8601 end (default now)"),
        view: z.enum(TRACE_VIEWS).optional().describe("ROOTSPAN (default) or MINIMAL"),
        limit: z.number().int().min(1).max(MAX_TRACES).optional().describe(`Max traces (default ${DEFAULT_TRACES})`),
      },
      annotations: readOnly,
    },
    metricsTool("list_traces", listTraces),
  );

  server.registerTool(
    "get_trace",
    {
      title: "Get a Cloud Trace trace",
      description:
        `Full span list for one trace id, sorted by start time (at most ${MAX_SPANS} spans), with parentSpanId, duration and labels. ` +
        "Trace ids also appear on log entries (`trace: projects/<p>/traces/<id>`); read_gcp_logs with filter `trace=\"projects/<p>/traces/<id>\"` gives the matching logs.",
      inputSchema: {
        project: z.string().describe("GCP project id"),
        traceId: z.string().describe("32-hex-character trace id"),
      },
      annotations: readOnly,
    },
    ({ project, traceId }) => metricsTool("get_trace", (a: { project: string; traceId: string }) => getTrace(a.project, a.traceId))({ project, traceId }),
  );

  server.registerTool(
    "query_metrics",
    {
      title: "Query metrics (PromQL)",
      description:
        "Read-only PromQL query against Google Managed Prometheus, which also serves Cloud Monitoring metrics " +
        "(e.g. `loadbalancing_googleapis_com:https_request_count`, `redis_googleapis_com:stats_memory_usage_ratio`, " +
        "`pubsub_googleapis_com:subscription_num_undelivered_messages`) alongside scraped ones (`crdb_cloud_*`, `go_sql_*`, `kube_*`). " +
        `Range query over the last 1h by default; step is raised automatically to keep <= ${MAX_POINTS_PER_SERIES} points per series. ` +
        `Returns at most ${MAX_SERIES} series with min/max/last per series.`,
      inputSchema: {
        project: z.string().describe("GCP project id, e.g. sk-production-3bc1"),
        query: z.string().describe("PromQL expression"),
        instant: z.boolean().optional().describe("Evaluate once (at `time`, default now) instead of over a range"),
        time: z.string().optional().describe("ISO-8601 evaluation time for instant queries"),
        start: z.string().optional().describe("ISO-8601 range start (or use lookback)"),
        end: z.string().optional().describe("ISO-8601 range end (default now)"),
        lookback: z.string().optional().describe("Range length ending at `end`, e.g. 30m, 6h, 2d (default 1h, max 14d)"),
        step: z.string().optional().describe("Resolution, e.g. 60s, 5m (default ~window/240, min 60s)"),
      },
      annotations: readOnly,
    },
    metricsTool("query_metrics", queryPromql),
  );

  // Kubernetes tools: read-only `kubectl get|top|logs` with the operator's kubeconfig, against allowlisted contexts.
  const kubeTarget = {
    context: z.string().describe(`kubectl context, one of KUBE_CONTEXTS (default prd-us, prd-eu)`),
    namespace: z.string().optional().describe("Namespace, one of KUBE_NAMESPACES (default scalekit)"),
  };
  const kubeSelector = z.string().optional().describe("Label selector, e.g. app.scalekit.com/name=authentication");

  server.registerTool(
    "kube_get",
    {
      title: "kubectl get",
      description:
        "Read-only `kubectl get`. `rollouts` shows desired/current/updated/available replicas and the image tag running (is a release live in this region, still rolling, or stuck); " +
        "`pods` shows phase, restarts, last terminated reason (OOMKilled/Error), start time and images; `hpa` shows replicas vs max and CPU target; " +
        "`events` are sorted by time, optionally Warning-only or about one object (pass the pod name as involvedObject). Secrets and configmaps are not available.",
      inputSchema: {
        ...kubeTarget,
        resource: z.enum(RESOURCES),
        name: z.string().optional().describe("Object name, e.g. authentication"),
        selector: kubeSelector,
        warningsOnly: z.boolean().optional().describe("events only: type=Warning"),
        involvedObject: z.string().optional().describe("events only: name of the object the events are about"),
      },
      annotations: readOnly,
    },
    metricsTool("kube_get", async (a: Parameters<typeof buildGetArgs>[0]) => runKubectl(buildGetArgs(a))),
  );

  server.registerTool(
    "kube_top_pods",
    {
      title: "kubectl top pods",
      description: "Read-only live CPU and memory per pod (`kubectl top pods`, needs metrics-server).",
      inputSchema: { ...kubeTarget, selector: kubeSelector },
      annotations: readOnly,
    },
    metricsTool("kube_top_pods", async (a: Parameters<typeof buildTopArgs>[0]) => runKubectl(buildTopArgs(a))),
  );

  server.registerTool(
    "kube_logs",
    {
      title: "kubectl logs",
      description:
        `Read-only recent log lines of one container (\`kubectl logs\`), at most ${KUBE_MAX_TAIL} lines from the last 1h, newest kept. ` +
        "The app container is `scalekit` (pods also run a `flagd` sidecar). Prefer read_gcp_logs for anything beyond one pod's recent lines, " +
        "and never repeat tokens, OTPs or magic links from the output.",
      inputSchema: {
        ...kubeTarget,
        pod: z.string().describe("Pod name"),
        container: z.string().describe("Container name, e.g. scalekit"),
        since: z.string().optional().describe("Window, e.g. 90s, 15m, 1h (default 15m, max 1h)"),
        tail: z.number().int().min(1).max(KUBE_MAX_TAIL).optional().describe(`Max lines (default ${KUBE_DEFAULT_TAIL})`),
      },
      annotations: readOnly,
    },
    metricsTool("kube_logs", async (a: Parameters<typeof buildLogsArgs>[0]) => runKubectl(buildLogsArgs(a))),
  );

  // Generic gcloud: runs exactly the given argv (execFile, no shell). Scope set by GCLOUD_COMMANDS (readonly | all).
  server.registerTool(
    "gcloud",
    {
      title: "Run a gcloud command",
      description:
        `Run one \`gcloud\` command with the operator's credentials and return its output (JSON unless --format is given). ` +
        `Pass the arguments as an array, without shell quoting, e.g. ["run","services","describe","authentication","--region=us-central1"]. ` +
        (GCLOUD_MODE === "all"
          ? "Server mode: all - any gcloud command, including ones that change resources; double-check before mutating. "
          : "Server mode: readonly - only list/describe/get/read-style commands. ") +
        "Always blocked: auth, config config-helper, secrets versions access, service-account key creation/signing, sql generate-login-token, kms decrypt, " +
        "and the --account/--impersonate-service-account/--access-token-file/--flags-file/--log-http flags. 60s timeout, 200KB output.",
      inputSchema: {
        args: z.array(z.string()).min(1).max(GCLOUD_MAX_ARGS).describe("gcloud arguments, one element per token"),
        project: z.string().optional().describe("GCP project id (added as --project)"),
      },
      annotations: GCLOUD_MODE === "all" ? { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } : readOnly,
    },
    metricsTool("gcloud", async (a: GcloudRequest) => runGcloud(buildGcloudArgs(a, GCLOUD_MODE))),
  );

  server.registerTool(
    "list_metrics",
    {
      title: "List metric names",
      description: "Metric names known to Managed Prometheus in a project, filtered by a case-insensitive regex (e.g. `^crdb_cloud_sql`, `go_sql|db_`).",
      inputSchema: {
        project: z.string().describe("GCP project id"),
        nameRegex: z.string().describe("Regex matched against metric names"),
        limit: z.number().int().min(1).max(1000).optional().describe("Max names (default 200)"),
      },
      annotations: readOnly,
    },
    metricsTool("list_metrics", (a: { project: string; nameRegex: string; limit?: number }) => listMetricNames(a.project, a.nameRegex, a.limit)),
  );

  server.registerTool(
    "describe_metric_series",
    {
      title: "Describe metric series and labels",
      description:
        "Series matching a selector (e.g. `go_sql_connections_open{cluster=\"sk-cluster-e3f9\"}`) over a recent window: label names, " +
        "their values (summarised when high-cardinality) and sample label sets. Use before query_metrics to learn which labels exist.",
      inputSchema: {
        project: z.string().describe("GCP project id"),
        selector: z.string().describe("Prometheus series selector"),
        lookback: z.string().optional().describe("Window to look for series in, e.g. 15m (default), 6h"),
      },
      annotations: readOnly,
    },
    metricsTool("describe_metric_series", (a: { project: string; selector: string; lookback?: string }) => describeSeries(a.project, a.selector, a.lookback)),
  );

  server.registerTool(
    "list_alert_policies",
    {
      title: "List alert policies",
      description:
        "Cloud Monitoring alert policies with each condition's query/filter, duration and threshold. Filter by a regex matched against " +
        "the policy name or condition query (e.g. `cockroach`, `crdb_cloud_sql_conns`) to find the exact expression behind an alert, then run it with query_metrics.",
      inputSchema: {
        project: z.string().describe("GCP project id"),
        nameRegex: z.string().optional().describe("Regex matched against policy names and condition queries"),
        includeDisabled: z.boolean().optional().describe("Include disabled policies (default false)"),
      },
      annotations: readOnly,
    },
    metricsTool("list_alert_policies", (a: { project: string; nameRegex?: string; includeDisabled?: boolean }) => listAlertPolicies(a.project, a.nameRegex, a.includeDisabled)),
  );

  server.registerTool(
    "list_alerts",
    {
      title: "List fired alerts",
      description:
        "Alerts (incidents) that actually fired in Cloud Monitoring, newest first, with a per-policy rollup (count, open now, first/last open). " +
        "Defaults to the last 24h. This is what notification channels (e.g. Slack) were told about; use list_alert_policies for the rules themselves " +
        "and query_metrics to check whether a value is abnormal.",
      inputSchema: {
        project: z.string().describe("GCP project id"),
        state: z.enum(["OPEN", "CLOSED"]).optional().describe("Only open (still firing) or closed alerts"),
        lookback: z.string().optional().describe("How far back to look for alerts opened, e.g. 6h, 2d (default 24h)"),
        since: z.string().optional().describe("ISO-8601 lower bound on open time (instead of lookback)"),
        nameRegex: z.string().optional().describe("Regex matched against the alert policy name, e.g. `cockroach|5xx`"),
        limit: z.number().int().min(1).max(MAX_ALERTS).optional().describe(`Max alerts listed (default 50, max ${MAX_ALERTS}); byPolicy always covers all matches`),
      },
      annotations: readOnly,
    },
    metricsTool("list_alerts", listAlerts),
  );

  server.registerTool(
    "read_webhooks",
    {
      title: "Read received webhooks",
      description:
        "Webhook deliveries that external servers POSTed to this server's /webhooks/<source> endpoint, stored in SQLite. " +
        "Newest first by default. Poll for new deliveries by passing the previous result's lastId as sinceId.",
      inputSchema: {
        source: z.string().optional().describe("Exact source name (the path segment the sender posted to); see list_webhook_sources"),
        event: z.string().optional().describe("Exact event name (derived from sender headers like x-github-event, or body fields like type/event_type)"),
        sinceId: z.number().int().min(0).optional().describe("Only deliveries with id > sinceId; use lastId from the previous call to poll"),
        since: z.string().optional().describe("ISO-8601 lower bound on receivedAt"),
        until: z.string().optional().describe("ISO-8601 upper bound on receivedAt"),
        search: z.string().optional().describe("Substring match on the raw body (case-insensitive for ASCII)"),
        order: z.enum(["asc", "desc"]).optional().describe("desc = newest first (default)"),
        limit: z.number().int().min(1).max(WH_MAX_LIMIT).optional().describe(`Max deliveries (default ${WH_DEFAULT_LIMIT})`),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const started = Date.now();
      try {
        const res = webhookStore.query(args);
        audit({ event: "tool_call", tool: "read_webhooks", params: args, outcome: "ok", count: res.count, truncated: res.truncated, durationMs: Date.now() - started });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (e) {
        audit({ event: "tool_call", tool: "read_webhooks", params: args, outcome: "error", error: (e as Error).message, durationMs: Date.now() - started });
        return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
      }
    },
  );

  server.registerTool(
    "list_webhook_sources",
    {
      title: "List webhook sources",
      description: "Sources that have delivered webhooks, with total count, last delivery time and per-event counts. Use before read_webhooks.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => ({
      content: [{ type: "text", text: JSON.stringify({ ingestEnabled: webhooksEnabled, sources: webhookStore.sources() }) }],
    }),
  );

  // Mail tools only exist when Scalekit credentials and a connected account are in .env.
  const mailProviders = configuredMailProviders();
  if (mailProviders.length > 0) {
    const provider = z.enum(mailProviders as [string, ...string[]]).describe("Which configured provider to read");
    const format = z.enum(MAIL_FORMATS).optional();
    const sensitive = "Mail content is sensitive: summarise it, don't paste bodies into reports.";

    server.registerTool(
      "fetch_emails",
      {
        title: "Search emails (read-only)",
        description:
          "Search mail through a Scalekit AgentKit connected account (read-only: only the provider's fetch tool is ever called). " +
          "For Gmail, `query` uses Gmail search syntax, e.g. `is:unread`, `from:alerts@example.com newer_than:2d`. " +
          "Default format is metadata (headers/snippet); pass format=full to get readable bodies (each truncated to 5k chars; use get_email for one full body). " +
          `Providers configured here: ${mailProviders.join(", ")}. ${sensitive}`,
        inputSchema: {
          provider,
          query: z.string().optional().describe("Provider search query (Gmail search syntax)"),
          maxResults: z.number().int().min(1).max(MAIL_MAX_RESULTS).optional().describe(`Default ${MAIL_DEFAULT_RESULTS}, max ${MAIL_MAX_RESULTS}`),
          format: format.describe("metadata (default), minimal or full"),
          labelIds: z.array(z.string()).optional().describe("Label IDs to filter by, e.g. INBOX, UNREAD (see list_mail_labels)"),
          pageToken: z.string().optional().describe("nextPageToken from the previous result"),
          includeSpamTrash: z.boolean().optional(),
        },
        annotations: readOnly,
      },
      metricsTool("fetch_emails", fetchMail as never),
    );

    server.registerTool(
      "get_email",
      {
        title: "Get one email with its body (read-only)",
        description:
          "One message by ID (from fetch_emails), returned with headers (from/to/cc/subject/date), the readable body " +
          "(text/plain, or HTML with tags stripped; up to 100k chars), a `links` list of every http(s) URL in the mail (button and text links, e.g. magic links and invite-accept URLs), labels and attachment names (attachment contents are not fetched). " + sensitive,
        inputSchema: { provider, messageId: z.string().describe("Message ID"), format: format.describe("full (default), metadata or minimal") },
        annotations: readOnly,
      },
      metricsTool("get_email", getMail as never),
    );

    server.registerTool(
      "get_email_thread",
      {
        title: "Get an email thread (read-only)",
        description: "A whole conversation by thread ID, with each message's headers and readable body. " + sensitive,
        inputSchema: { provider, threadId: z.string().describe("Thread ID"), format: format.describe("full (default), metadata or minimal") },
        annotations: readOnly,
      },
      metricsTool("get_email_thread", getMailThread as never),
    );

    server.registerTool(
      "list_mail_labels",
      {
        title: "List mail labels (read-only)",
        description: "System and user labels (IDs for fetch_emails labelIds).",
        inputSchema: { provider },
        annotations: readOnly,
      },
      metricsTool("list_mail_labels", listMailLabels as never),
    );
  }

  // SQL tools only exist when at least one cluster has credentials in .env; logs and metrics work regardless.
  if (clusters.length === 0) return server;

  server.registerTool(
    "list_tables",
    {
      title: "List queryable tables",
      description: "Configured clusters, and the tables and columns that query_table accepts (and which tables require environmentId).",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              clusters,
              tables: Object.entries(schema).map(([table, c]) => ({ table, columns: c.columns, requiresEnvironmentId: !!c.scopeColumn })),
            },
          ),
        },
      ],
    }),
  );

  server.registerTool(
    "query_table",
    {
      title: "Query a table (SELECT only)",
      description:
        "Read-only structured query. The server builds a parameterized SELECT; no raw SQL is accepted. " +
        "Filters: {column, op, value} or {and:[...]} / {or:[...]}. Ops: " + OPS.join(", ") + ". Use list_tables first. " +
        `Large tables (${LARGE_TABLES.join(", ")}) are capped at ${LARGE_TABLE_MAX_LIMIT} rows and offset ${LARGE_TABLE_MAX_OFFSET}: always filter them (e.g. by time or id) instead of paging.`,
      inputSchema: {
        cluster: z.enum(CLUSTER_NAMES).describe("Which database cluster: staging, prod-us or prod-eu"),
        table: z.string().describe("Allowlisted table name"),
        columns: z.array(z.string()).min(1).describe("Columns to return (no *)"),
        environmentId: z.union([z.string(), z.number()]).optional().describe("Required for tenant-scoped tables"),
        where: filter.optional(),
        orderBy: z.array(z.object({ column: z.string(), direction: z.enum(["asc", "desc"]).optional() })).optional(),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Default ${DEFAULT_LIMIT}, max ${MAX_LIMIT} (${LARGE_TABLE_MAX_LIMIT} for large tables)`),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const started = Date.now();
      try {
        const { cluster, ...request } = args;
        if (!clusters.includes(cluster)) throw new Error(`cluster ${cluster} is not configured (configured: ${clusters.join(", ")})`);
        const q = buildSelect(schema, request as never);
        const res = await execute(cluster, q);
        audit({ event: "tool_call", tool: "query_table", cluster, params: args, sql: q.text, outcome: "ok", count: res.rows.length, truncated: res.truncated, durationMs: Date.now() - started });
        return { content: [{ type: "text", text: JSON.stringify({ count: res.rows.length, truncated: res.truncated, rows: res.rows }) }] };
      } catch (e) {
        audit({ event: "tool_call", tool: "query_table", params: args, cluster: args.cluster, outcome: "error", error: (e as Error).message, durationMs: Date.now() - started });
        return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
      }
    },
  );

  server.registerTool(
    "raw_sql",
    {
      title: "Run a read-only SQL statement",
      description:
        "One SQL statement you write, starting with SELECT, WITH, VALUES, TABLE, SHOW or EXPLAIN. Runs in a READ ONLY transaction " +
        "that is always rolled back, with the server's statement timeout; the server wraps it so the database returns at most `limit` rows. " +
        `Never runs if the statement names ${RAW_BLOCKED_TABLES.join(", ")} anywhere (table, column or alias) - use query_table for those. ` +
        "Also rejected: more than one statement, [<id> AS t] table references, crdb_internal functions, set_config/setval/nextval/pg_sleep, " +
        "AS OF SYSTEM TIME (only valid at top level, which the wrapper isn't). NOT scoped by tenant: filter by environment_id yourself. " +
        "Prefer query_table when it can express the query.",
      inputSchema: {
        cluster: z.enum(CLUSTER_NAMES).describe("Which database cluster: staging, prod-us or prod-eu"),
        sql: z.string().min(1).describe("One read-only statement; a trailing semicolon is fine"),
        limit: z.number().int().min(1).max(RAW_MAX_LIMIT).optional().describe(`Max rows returned (default ${RAW_DEFAULT_LIMIT}, max ${RAW_MAX_LIMIT})`),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const started = Date.now();
      const limit = args.limit ?? RAW_DEFAULT_LIMIT;
      try {
        if (!clusters.includes(args.cluster)) throw new Error(`cluster ${args.cluster} is not configured (configured: ${clusters.join(", ")})`);
        const text = wrapWithLimit(checkRawSql(args.sql), limit);
        const res = await executeRaw(args.cluster, text, limit);
        audit({ event: "tool_call", tool: "raw_sql", cluster: args.cluster, params: args, sql: text, outcome: "ok", count: res.rows.length, truncated: res.truncated, durationMs: Date.now() - started });
        return { content: [{ type: "text", text: JSON.stringify({ count: res.rows.length, truncated: res.truncated, columns: res.columns, rows: res.rows }) }] };
      } catch (e) {
        audit({ event: "tool_call", tool: "raw_sql", cluster: args.cluster, params: args, outcome: "error", error: (e as Error).message, durationMs: Date.now() - started });
        return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
      }
    },
  );
  return server;
}

function authorized(req: IncomingMessage): Principal | null {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
  return tokens.verify(m?.[1] ?? (req.headers["x-api-key"] as string | undefined) ?? "");
}

// Every registered tool name, and the subset agent tokens may ever be given.
const ALL_TOOLS = new Set<string>();
buildServer(null, ALL_TOOLS).close();
const AGENT_CEILING = new Set(
  process.env.AGENT_ALLOWED_TOOLS === undefined
    ? ALL_TOOLS
    : process.env.AGENT_ALLOWED_TOOLS.split(",").map((t) => t.trim()).filter((t) => ALL_TOOLS.has(t)),
);

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new Error("body too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString();
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(req);
  return raw ? JSON.parse(raw) : undefined;
}

function tokenMatches(presented: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(WEBHOOK_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handleWebhook(req: IncomingMessage, res: ServerResponse) {
  if (!webhooksEnabled) return reject(res, 404, "not found");
  if (req.method !== "POST") return reject(res, 405, "method not allowed");
  const url = new URL(req.url ?? "", "http://localhost");
  const source = url.pathname.slice("/webhooks/".length);
  if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(source)) return reject(res, 400, "invalid source name");
  const presented =
    /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ??
    (req.headers["x-webhook-token"] as string | undefined) ??
    url.searchParams.get("token") ??
    "";
  const forwardedFor = req.headers["x-forwarded-for"];
  if (!tokenMatches(presented)) {
    audit({ event: "webhook_auth_failed", source, remoteAddr: req.socket.remoteAddress, forwardedFor });
    return reject(res, 401, "unauthorized");
  }
  try {
    const body = await readRawBody(req);
    const remoteAddr = (Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor)?.split(",")[0]?.trim() || req.socket.remoteAddress || undefined;
    const { id, receivedAt, event } = webhookStore.insert({ source, headers: req.headers, body, remoteAddr });
    audit({ event: "webhook_received", source, id, webhookEvent: event, bytes: body.length, remoteAddr });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, receivedAt }));
  } catch (e) {
    reject(res, 400, (e as Error).message);
  }
}

function reject(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: message }));
}

const http = createServer(async (req, res) => {
  if (req.url?.startsWith("/webhooks/")) return handleWebhook(req, res);
  if (!req.url?.startsWith("/mcp")) return reject(res, 404, "not found");
  const principal = authorized(req);
  if (!principal) {
    audit({ event: "auth_failed", remoteAddr: req.socket.remoteAddress, forwardedFor: req.headers["x-forwarded-for"], method: req.method });
    return reject(res, 401, "unauthorized");
  }
  if (req.method !== "POST") return reject(res, 405, "method not allowed");
  try {
    const body = await readBody(req);
    const call = body as { method?: unknown; params?: { name?: unknown } } | undefined;
    if (call?.method === "tools/call") audit({ event: "mcp_tool_call", principal: principal.id, label: principal.label, tool: call.params?.name });
    const server = buildServer(principal.tools);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    if (!res.headersSent) reject(res, 400, (e as Error).message);
  }
});

// Unix-socket-only token endpoint. POST /token {"tools":[...],"ttlSeconds"?:n,"label"?:s}
//   -> {"token","tokenId","expiresAt","tools"}. DELETE /token/<tokenId> revokes early.
const mint = createServer(async (req, res) => {
  const url = new URL(req.url ?? "", "http://localhost");
  try {
    if (req.method === "POST" && url.pathname === "/token") {
      const r = parseMintRequest((await readBody(req)) ?? {}, {
        ceiling: AGENT_CEILING,
        defaultTtlSeconds: AGENT_TOKEN_TTL_SECONDS,
        maxTtlSeconds: Math.floor((SHUTDOWN_AT - Date.now()) / 1000),
      });
      const { token, principal } = tokens.add({ label: r.label, tools: r.tools, expiresAt: Date.now() + r.ttlSeconds * 1000 });
      const expiresAt = new Date(principal.expiresAt).toISOString();
      audit({ event: "token_minted", tokenId: principal.id, label: principal.label, tools: [...r.tools], expiresAt });
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token, tokenId: principal.id, expiresAt, tools: [...r.tools] }));
    }
    const del = /^\/token\/([0-9a-f]{12})$/.exec(url.pathname);
    if (req.method === "DELETE" && del) {
      tokens.remove(del[1]);
      audit({ event: "token_revoked", tokenId: del[1] });
      return res.writeHead(204).end();
    }
    reject(res, 404, "not found");
  } catch (e) {
    reject(res, 400, (e as Error).message);
  }
});

function shutdown(reason: string) {
  rmSync(MINT_SOCKET, { force: true });
  console.log(`[${new Date().toISOString()}] shutting down: ${reason}`);
  audit({ event: "shutdown", reason });
  void closePools().finally(() => {
    webhookStore.close();
    process.exit(0);
  });
}

http.listen(PORT, "127.0.0.1", () => {
  console.log(`scalekit-ops-mcp listening on http://127.0.0.1:${PORT}/mcp (read-only; logs + kubectl get/top/logs + SQL SELECT over ${Object.keys(schema).length} tables + raw_sql, clusters: ${clusters.join(", ") || "none configured - SQL tools disabled"})`);
  console.log(`gcloud tool scope: ${GCLOUD_MODE}${GCLOUD_MODE === "all" ? " (mutating commands allowed)" : ""}`);
  console.log(webhooksEnabled ? `Webhook ingestion: POST /webhooks/<source> (token from WEBHOOK_TOKEN)` : `Webhook ingestion disabled (set WEBHOOK_TOKEN, >= 16 chars); stored webhooks still readable via read_webhooks`);
  printKey();
  console.log(`Audit log: ${AUDIT_LOG_FILE}`);
  console.log(`claude mcp add --transport http scalekit-ops http://127.0.0.1:${PORT}/mcp --header "Authorization: Bearer <key>"`);
  console.log(`Auto-shutdown at ${new Date(SHUTDOWN_AT).toISOString()} (MAX_RUNTIME_MINUTES=${MAX_RUNTIME_MINUTES})`);
});
mkdirSync(join(MINT_SOCKET, ".."), { recursive: true, mode: 0o700 });
chmodSync(join(MINT_SOCKET, ".."), 0o700); // socket is briefly umask-perm before chmod below; the dir guards it
rmSync(MINT_SOCKET, { force: true }); // stale socket from a crashed run
mint.on("error", (e) => console.error(`Agent token socket unavailable (${(e as Error).message}); agent tokens disabled, operator key still works`));
mint.listen(MINT_SOCKET, () => {
  chmodSync(MINT_SOCKET, 0o600);
  console.log(`Agent token socket: ${MINT_SOCKET} (allowed tools: ${[...AGENT_CEILING].sort().join(", ") || "none"})`);
});
setInterval(rotateKey, KEY_TTL_MINUTES * 60_000);
setTimeout(() => shutdown(`max runtime of ${MAX_RUNTIME_MINUTES} minutes reached`), MAX_RUNTIME_MINUTES * 60_000);

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => shutdown(sig));
