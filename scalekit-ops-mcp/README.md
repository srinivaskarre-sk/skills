# scalekit-ops-mcp

One read-only MCP server with the tools below:

| Tool | What it does |
|---|---|
| `read_gcp_logs` | `gcloud logging read` (uses your `gcloud auth login`) |
| `query_metrics` | PromQL range/instant query on Managed Prometheus — covers GCP metrics (LB, Redis, Pub/Sub) and scraped ones (`crdb_cloud_*`, `go_sql_*`, `kube_*`) |
| `kube_get` | `kubectl get` of `rollouts` (image tag running, replicas, Healthy/Paused), `pods` (restarts, last terminated reason), `hpa`, `events` (Warning-only or per object) |
| `kube_top_pods` | `kubectl top pods` — live CPU/memory per pod |
| `kube_logs` | `kubectl logs` of one container, <= 200 lines from the last 1h |
| `gcloud` | Any single `gcloud` command (argv array, no shell). `GCLOUD_COMMANDS=readonly` (default) allows list/describe/get/read only; `all` allows everything except credential/secret-printing commands |
| `list_traces` | Cloud Trace search — filter by root span, span name, method, url, min latency, HTTP status, labels or raw filter → trace ids with root span + latency |
| `get_trace` | all spans of one trace id (parent/child, duration, labels); pair with `read_gcp_logs` on `trace="projects/<p>/traces/<id>"` |
| `list_metrics` | metric names matching a regex |
| `describe_metric_series` | labels, label values and sample series for a selector |
| `list_alert_policies` | alert policies with each condition's query, duration and threshold |
| `list_alerts` | alerts that actually fired (open/closed) in a window, with a per-policy rollup; GET `alerts.list` only |
| `fetch_emails` | read-only mail search (Gmail syntax, label/page filters, `format=full` for bodies) via a Scalekit AgentKit connected account |
| `get_email` | one message with headers, decoded readable body (HTML stripped to text if needed) and attachment names |
| `get_email_thread` | a whole conversation, each message with headers and body |
| `list_mail_labels` | mailbox labels (IDs for `fetch_emails` `labelIds`) |
| `list_tables` | configured DB clusters + queryable tables/columns (all of them unless generated with `--redact`) |
| `query_table` | structured, parameterized `SELECT` on `staging`, `prod-us` or `prod-eu` |
| `raw_sql` | one read-only SQL statement you write (`SELECT`/`WITH`/`VALUES`/`TABLE`/`SHOW`/`EXPLAIN`); never runs against `events`, `auth_logs`, `tool_call_logs` |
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

## Agent tokens (local, headless agents)
The key printed at start is for you (and a Claude cloud session you paste it into). Local agents mint their own short-lived token, scoped to the tools they name, from a Unix socket:

```
curl -s --unix-socket ~/.scalekit-ops/mint.sock -X POST http://x/token \
  -d '{"tools":["read_gcp_logs","query_metrics"],"ttlSeconds":600,"label":"triage-bot"}'
# -> {"token":"...","tokenId":"79229c2c181a","expiresAt":"...","tools":[...]}
curl -s --unix-socket ~/.scalekit-ops/mint.sock -X DELETE http://x/token/<tokenId>   # revoke when done
```

- The agent must list every tool (no wildcard). Each one must be in `AGENT_ALLOWED_TOOLS` (default: all registered tools), or the request gets a 400 error.
- The token only sees and can call those tools: the rest are left out of `tools/list` and calling one returns "Tool not found".
- TTL is `ttlSeconds`. It defaults to `AGENT_TOKEN_TTL_SECONDS` (600) and is capped at the time left before auto-shutdown. Tokens are kept in memory only: they don't survive a restart, and rotating the operator key doesn't revoke them.
- The socket is mode 0600 in a 0700 directory, so only your OS user can mint tokens. It isn't on TCP, so `ngrok` can't reach it. If the socket can't be created, agent tokens are turned off and the operator key still works.
- Audit log: `token_minted` (id, label, tools, expiry), `token_revoked`, and `mcp_tool_call` (token id, label, tool) for every call.

Handing the token to headless Claude:
```
TOKEN=$(curl -s --unix-socket ~/.scalekit-ops/mint.sock -X POST http://x/token -d '{"tools":["read_gcp_logs"]}' | jq -r .token)
claude -p "..." --strict-mcp-config --mcp-config "$(jq -nc --arg t "$TOKEN" \
  '{mcpServers:{"scalekit-ops":{type:"http",url:"http://127.0.0.1:8765/mcp",headers:{Authorization:("Bearer "+$t)}}}}')" \
  --allowedTools mcp__scalekit-ops__read_gcp_logs
```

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

## Generic gcloud tool
- Runs `gcloud <args>` via execFile with no shell, so exactly one gcloud command runs; `--format=json` and `--quiet` are added unless given. 60s timeout, 200KB output.
- Scope from `GCLOUD_COMMANDS`: `readonly` (default) needs a read verb (`list`, `describe`, `get`, `read`, `get-iam-policy`, ...) in the command path; `all` allows mutations with your gcloud credentials.
- Always blocked: `auth`, `config config-helper`, `secrets versions access`, `iam service-accounts keys create|sign-blob|sign-jwt`, `sql generate-login-token`, `kms decrypt`, `interactive`, `cloud-shell`, and the flags `--account`, `--impersonate-service-account`, `--access-token-file`, `--credential-file-override`, `--configuration`, `--flags-file`, `--log-http`.

## Metrics tools
- Only `GET`s to `monitoring.googleapis.com` (Prometheus `query`, `query_range`, `series`, `label/__name__/values`; v3 `alertPolicies`). No write endpoint is reachable.
- Auth is a `gcloud auth print-access-token` of your login, cached 5 min, sent only in the `Authorization` header; never logged or returned.
- Range window max 14d (default 1h); step raised automatically to keep <= 1500 points/series; <= 100 series and 200KB per result.
- Same `ALLOWED_PROJECTS` / project-id validation as the logs tool. Works without DB credentials.

Example — the "CockroachDB SQL connections > 100" alert: `list_alert_policies {nameRegex: "crdb_cloud_sql_conns"}` gives the expression, `query_metrics` runs it over the alert window, and `query_metrics` on `sum(go_sql_connections_open{cluster="sk-cluster-e3f9"})` shows how much of it is the app's own pool.

## SQL tools
`query_table`: clients send table, columns, filters, order and limit; the server builds the SQL. `raw_sql` (below) is the only tool that takes SQL text.
1. `tables.json` allowlist: only listed tables/columns, generated from the schema with `node scripts/gen-tables.mjs [cluster]` (metadata only; run `npm run build` first). Every table and every column is listed (pass `--redact` to drop columns that look like secrets, keys, tokens, hashes or free-form blobs); tables without `environment_id` are queryable unscoped. `events`, `auth_logs` and `tool_call_logs` are very large, so `query_table` caps them at 50 rows per call (default 50) and offset 1000; the cap is in code, so regenerating `tables.json` does not lift it. Identifiers are looked up (own-property) and quoted, never taken from client text.
2. Filters are `{column, op, value}` (fixed op enum) with `and`/`or`; every value is a bind parameter.
3. Tables with `scopeColumn` force `environmentId` as a bound `AND` that `or` filters can't escape.
4. Limit max 500 (fetches limit+1 to flag truncation), offset max 100k, depth 4, 20 conditions, 100 `in` values.
5. Each query runs in `BEGIN READ ONLY` + `SET LOCAL statement_timeout`, always rolled back. Use read-only DB roles.
6. `raw_sql` checks the statement before it runs (`src/rawsql.ts`): exactly one statement starting with `SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW` or `EXPLAIN`; rejected if `events`, `auth_logs` or `tool_call_logs` appears anywhere outside a literal or comment (as a table, column or alias, quoted or not); no `[<id> AS t]` numeric table references, no `crdb_internal.*()` functions (`crdb_internal` tables are allowed), no `set_config`/`setval`/`nextval`/`pg_sleep`, no `EXPLAIN (DEBUG)`. Unterminated literals, `U&` escapes and backslashes in `b''`/`x''` are rejected instead of guessed. The statement is wrapped as `SELECT * FROM (<sql>) LIMIT n+1` (`[<sql>]` for SHOW/EXPLAIN) so the database stops at the limit (default 100, max 500), output capped at 200KB, then run in the same read-only transaction as `query_table`. It is not tenant-scoped: filter by `environment_id` yourself. `AS OF SYSTEM TIME` isn't supported because the wrapper makes the statement non-top-level.
7. Clusters: `STAGING_*`, `PROD_US_*`, `PROD_EU_*` env vars (see `.env.example`; mirrors `scalekit/clis/env-keys-migration`). Connection failures are returned to the client as `[cluster] database error <code>: ...` with the password redacted.

## Webhooks
The MCP client (Claude) only has outbound connectivity, so external servers can't push to it directly. Instead they POST to this server (expose it with `ngrok http 8765`), deliveries land in SQLite, and Claude pulls them through `read_webhooks`.

- Enable by setting `WEBHOOK_TOKEN` (>= 16 chars, e.g. `openssl rand -hex 32`) in `.env`; unset = endpoint returns 404. This token is static and separate from the MCP key, since webhook senders can't re-read it if rotation is enabled.
- Senders POST to `/webhooks/<source>` (source = `[a-z0-9][a-z0-9_.-]{0,63}`, e.g. `github`, `stripe`) with the token as `Authorization: Bearer`, `X-Webhook-Token`, or `?token=` for senders that can't set headers. Bad token = 401 (audited), body cap 1MB.
- Stored per delivery: id, receivedAt, source, derived event (`x-github-event`-style headers, else body `event`/`event_type`/`type`/`action`), content type, remote address, headers (minus `authorization`/`cookie`/token headers — never persisted) and the raw body.
- `read_webhooks` filters: `source`, `event`, `sinceId` (cursor — pass the previous result's `lastId` to poll for new deliveries), `since`/`until` (ISO-8601), `search` (substring on body, wildcards escaped), `order`, `limit` (default 50, max 500), `offset`. Results capped at 200KB with a `truncated` flag.
- Storage: `WEBHOOKS_DB_FILE` (default `logs/webhooks.db`, gitignored); oldest rows pruned beyond `WEBHOOK_MAX_ROWS` (default 10000). Reading works even when ingestion is disabled.
