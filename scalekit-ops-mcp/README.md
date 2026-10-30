# scalekit-ops-mcp

One read-only MCP server with seven tools:

| Tool | What it does |
|---|---|
| `read_gcp_logs` | `gcloud logging read` (uses your `gcloud auth login`) |
| `query_metrics` | PromQL range/instant query on Managed Prometheus — covers GCP metrics (LB, Redis, Pub/Sub) and scraped ones (`crdb_cloud_*`, `go_sql_*`, `kube_*`) |
| `list_metrics` | metric names matching a regex |
| `describe_metric_series` | labels, label values and sample series for a selector |
| `list_alert_policies` | alert policies with each condition's query, duration and threshold |
| `list_tables` | configured DB clusters + allowlisted tables/columns |
| `query_table` | structured, parameterized `SELECT` on `staging`, `prod-us` or `prod-eu` |

## Run
```
cp .env.example .env     # per-cluster DB creds; optional, logs work without it
npm install
npm start                # prints a NEW api key every start (rotates every 10 min)
ngrok http 8765          # only if a remote client needs it
claude mcp add --transport http scalekit-ops http://127.0.0.1:8765/mcp --header "Authorization: Bearer <key>"
```
If no cluster has credentials, the SQL tools are simply not registered and logs still work.

## Shared safeguards
- API key random per start, rotates every `KEY_TTL_MINUTES` (10), old key revoked immediately, never persisted.
- Binds 127.0.0.1 only. Every tool call and every 401 is appended to `logs/audit.log` (0600; `AUDIT_LOG_FILE`). Keys/passwords never logged.

## Logs tool
- Only `gcloud logging read` is executed (execFile, no shell; filter after `--`).
- Limit capped at 500 entries, 200KB output, 30s timeout, default window 1h.
- Optional `ALLOWED_PROJECTS=proj-a,proj-b` restricts `project`.

## Metrics tools
- Only `GET`s to `monitoring.googleapis.com` (Prometheus `query`, `query_range`, `series`, `label/__name__/values`; v3 `alertPolicies`). No write endpoint is reachable.
- Auth is a `gcloud auth print-access-token` of your login, cached 5 min, sent only in the `Authorization` header; never logged or returned.
- Range window max 14d (default 1h); step raised automatically to keep <= 1500 points/series; <= 100 series and 200KB per result.
- Same `ALLOWED_PROJECTS` / project-id validation as the logs tool. Works without DB credentials.

Example — the "CockroachDB SQL connections > 100" alert: `list_alert_policies {nameRegex: "crdb_cloud_sql_conns"}` gives the expression, `query_metrics` runs it over the alert window, and `query_metrics` on `sum(go_sql_connections_open{cluster="sk-cluster-e3f9"})` shows how much of it is the app's own pool.

## SQL tools
Clients send table, columns, filters, order and limit; the server builds the SQL. Raw SQL is never accepted.
1. `tables.json` allowlist: only listed tables/columns; secrets excluded by omission. Identifiers are looked up (own-property) and quoted, never taken from client text.
2. Filters are `{column, op, value}` (fixed op enum) with `and`/`or`; every value is a bind parameter.
3. Tables with `scopeColumn` force `environmentId` as a bound `AND` that `or` filters can't escape.
4. Limit max 500 (fetches limit+1 to flag truncation), offset max 100k, depth 4, 20 conditions, 100 `in` values.
5. Each query runs in `BEGIN READ ONLY` + `SET LOCAL statement_timeout`, always rolled back. Use read-only DB roles.
6. Clusters: `STAGING_*`, `PROD_US_*`, `PROD_EU_*` env vars (see `.env.example`; mirrors `scalekit/clis/env-keys-migration`). Connection failures are returned to the client as `[cluster] database error <code>: ...` with the password redacted.
