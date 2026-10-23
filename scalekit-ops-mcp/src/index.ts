import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { audit, AUDIT_LOG_FILE } from "./audit.js";
import { CLUSTER_NAMES, closePools, configuredClusters, execute } from "./db.js";
import { DEFAULT_LIMIT as LOG_DEFAULT_LIMIT, MAX_LIMIT as LOG_MAX_LIMIT, SEVERITIES, readLogs } from "./gcloud.js";
import { buildSelect, DEFAULT_LIMIT, MAX_LIMIT, OPS, validateSchema, type Schema } from "./query.js";

try {
  process.loadEnvFile(".env");
} catch {
  // .env is optional; DATABASE_URL / DB_* may come from the environment.
}

const PORT = Number(process.env.PORT ?? 8765);
const KEY_TTL_MINUTES = Number(process.env.KEY_TTL_MINUTES ?? 10);
let apiKey = randomBytes(32).toString("hex");

const schema: Schema = JSON.parse(readFileSync(resolve(process.env.TABLES_FILE ?? "tables.json"), "utf8")).tables;
validateSchema(schema);
const clusters = configuredClusters();

function rotateKey() {
  apiKey = randomBytes(32).toString("hex");
  printKey();
}
function printKey() {
  const expires = new Date(Date.now() + KEY_TTL_MINUTES * 60_000).toISOString();
  console.log(`[${new Date().toISOString()}] API key (valid until ${expires}): ${apiKey}`);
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

function buildServer(): McpServer {
  const server = new McpServer({ name: "scalekit-ops-mcp", version: "0.2.0" });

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

  // SQL tools only exist when at least one cluster has credentials in .env; logs work regardless.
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
        "Filters: {column, op, value} or {and:[...]} / {or:[...]}. Ops: " + OPS.join(", ") + ". Use list_tables first.",
      inputSchema: {
        cluster: z.enum(CLUSTER_NAMES).describe("Which database cluster: staging, prod-us or prod-eu"),
        table: z.string().describe("Allowlisted table name"),
        columns: z.array(z.string()).min(1).describe("Columns to return (no *)"),
        environmentId: z.union([z.string(), z.number()]).optional().describe("Required for tenant-scoped tables"),
        where: filter.optional(),
        orderBy: z.array(z.object({ column: z.string(), direction: z.enum(["asc", "desc"]).optional() })).optional(),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}`),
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
  return server;
}

function authorized(req: IncomingMessage): boolean {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
  const presented = m?.[1] ?? (req.headers["x-api-key"] as string | undefined) ?? "";
  const a = Buffer.from(presented);
  const b = Buffer.from(apiKey);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new Error("body too large");
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString();
  return raw ? JSON.parse(raw) : undefined;
}

function reject(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: message }));
}

const http = createServer(async (req, res) => {
  if (!req.url?.startsWith("/mcp")) return reject(res, 404, "not found");
  if (!authorized(req)) {
    audit({ event: "auth_failed", remoteAddr: req.socket.remoteAddress, forwardedFor: req.headers["x-forwarded-for"], method: req.method });
    return reject(res, 401, "unauthorized");
  }
  if (req.method !== "POST") return reject(res, 405, "method not allowed");
  try {
    const body = await readBody(req);
    const server = buildServer();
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

http.listen(PORT, "127.0.0.1", () => {
  console.log(`scalekit-ops-mcp listening on http://127.0.0.1:${PORT}/mcp (read-only; logs + SQL SELECT over ${Object.keys(schema).length} tables, clusters: ${clusters.join(", ") || "none configured - SQL tools disabled"})`);
  printKey();
  console.log(`Audit log: ${AUDIT_LOG_FILE}`);
  console.log(`claude mcp add --transport http scalekit-ops http://127.0.0.1:${PORT}/mcp --header "Authorization: Bearer <key>"`);
});
setInterval(rotateKey, KEY_TTL_MINUTES * 60_000);

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void closePools().finally(() => process.exit(0)));
