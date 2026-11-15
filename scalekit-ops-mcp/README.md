# scalekit-ops-mcp

One read-only MCP server with the tools below:

| Tool | What it does |
|---|---|
| `read_gcp_logs` | `gcloud logging read` (uses your `gcloud auth login`) |
| `query_metrics` | PromQL range/instant query on Managed Prometheus — covers GCP metrics (LB, Redis, Pub/Sub) and scraped ones (`crdb_cloud_*`, `go_sql_*`, `kube_*`) |
| `kube_get` | `kubectl get` of `rollouts` (image tag running, replicas, Healthy/Paused), `pods` (restarts, last terminated reason), `hpa`, `events` (Warning-only or per object) |
| `kube_top_pods` | `kubectl top pods` — live CPU/memory per pod |
| `kube_logs` | `kubectl logs` of one container, <= 200 lines from the last 1h |
| `list_metrics` | metric names matching a regex |
| `describe_metric_series` | labels, label values and sample series for a selector |
| `list_alert_policies` | alert policies with each condition's query, duration and threshold |
| `list_alerts` | alerts that actually fired (open/closed) in a window, with a per-policy rollup; GET `alerts.list` only |
| `fetch_emails` | read-only mail search (Gmail syntax, label/page filters, `format=full` for bodies) via a Scalekit AgentKit connected account |
| `get_email` | one message with headers, decoded readable body (HTML stripped to text if needed) and attachment names |
| `get_email_thread` | a whole conversation, each message with headers and body |
| `list_mail_labels` | mailbox labels (IDs for `fetch_emails` `labelIds`) |
| `list_tables` | configured DB clusters + allowlisted tables/columns |
| `query_table` | structured, parameterized `SELECT` on `staging`, `prod-us` or `prod-eu` |
| `read_webhooks` | webhook deliveries received on `/webhooks/<source>`, with filters |
| `list_webhook_sources` | sources seen so far with per-event counts |

## Run
```
cp .env.example .env     # per-cluster DB creds; optional, logs work without it
npm install
npm start                # prints a NEW api key every start (rotates every KEY_TTL_MINUTES, default = MAX_RUNTIME_MINUTES)
ngrok http 8765          # only if a remote client needs it
claude mcp add --transport http scalekit-ops http://127.0.0.1:8765/mcp --header "Authorization: Bearer <key>"
```
If no cluster has credentials, the SQL tools are simply not registered and logs still work.

## Shared safeguards
- API key random per start, rotates every `KEY_TTL_MINUTES`, which defaults to `MAX_RUNTIME_MINUTES` (30), so it matches the auto-shutdown and acts as a backup if shutdown doesn't fire (old key revoked immediately). Never persisted.
- The whole service exits automatically after `MAX_RUNTIME_MINUTES` (30) — closes DB pools and the webhook store, exit code 0 — so it is never left exposed unattended; restart it when needed.
- Binds 127.0.0.1 only. Every tool call and every 401 is appended to `logs/audit.log` (0600; `AUDIT_LOG_FILE`). Keys/passwords never logged.

## Logs tool
- Only `gcloud logging read` is executed (execFile, no shell; filter after `--`).
- Limit capped at 500 entries, 200KB output, 30s timeout, default window 1h.
- Optional `ALLOWED_PROJECTS=proj-a,proj-b` restricts `project`.

## Kubernetes tools
- Only `kubectl get`, `top pods` and `logs` are built (execFile, no shell). Resource is an enum (`rollouts`, `pods`, `hpa`, `events`); secrets and configmaps are not reachable, and there is no `describe`/`exec`/`port-forward` (describe prints literal env values).
- Context and namespace are allowlisted: `KUBE_CONTEXTS` (default `prd-us,prd-eu`) and `KUBE_NAMESPACES` (default `scalekit`). Names and label selectors are validated so they can't be parsed as flags.
- Uses your kubeconfig, which usually has write access: the code-level verb restriction is the guard, not RBAC. 100KB output, 30s timeout; logs capped at 200 lines / 1h.
- Needs `kubectl` on the host that runs this server; clusters must be reachable from it.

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

## Webhooks
The MCP client (Claude) only has outbound connectivity, so external servers can't push to it directly. Instead they POST to this server (expose it with `ngrok http 8765`), deliveries land in SQLite, and Claude pulls them through `read_webhooks`.

- Enable by setting `WEBHOOK_TOKEN` (>= 16 chars, e.g. `openssl rand -hex 32`) in `.env`; unset = endpoint returns 404. This token is static and separate from the MCP key, since webhook senders can't re-read it if rotation is enabled.
- Senders POST to `/webhooks/<source>` (source = `[a-z0-9][a-z0-9_.-]{0,63}`, e.g. `github`, `stripe`) with the token as `Authorization: Bearer`, `X-Webhook-Token`, or `?token=` for senders that can't set headers. Bad token = 401 (audited), body cap 1MB.
- Stored per delivery: id, receivedAt, source, derived event (`x-github-event`-style headers, else body `event`/`event_type`/`type`/`action`), content type, remote address, headers (minus `authorization`/`cookie`/token headers — never persisted) and the raw body.
- `read_webhooks` filters: `source`, `event`, `sinceId` (cursor — pass the previous result's `lastId` to poll for new deliveries), `since`/`until` (ISO-8601), `search` (substring on body, wildcards escaped), `order`, `limit` (default 50, max 500), `offset`. Results capped at 200KB with a `truncated` flag.
- Storage: `WEBHOOKS_DB_FILE` (default `logs/webhooks.db`, gitignored); oldest rows pruned beyond `WEBHOOK_MAX_ROWS` (default 10000). Reading works even when ingestion is disabled.
