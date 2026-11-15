---
name: monitor
description: Monitor GKE logs (via `gcloud logging`) for Scalekit's Full Stack Auth (FSA) and SSO login flows — session creation, SAML/OIDC authorize+callback, token exchange — after a recent `scalekit` PR release, and cross-checks LB 5xx traffic, Redis (Memorystore) memory/clients/evictions and HPA scaling so load-driven incidents with no release are caught too. Invoked as `/monitor [feature] [--env staging|production] [--since <duration>] [--tail]`. Defaults to production (pass `--env staging` to target staging instead). With no feature, runs a quick health sweep across every feature; naming a feature (fsa, sso, saml, oidc, token, m2m, connected-accounts, tools, mcp, passwordless, triggers, webhooks, scim, mgmt-api, pipelines, platform) runs that feature's recipe from the feature catalog — LB path filter, healthy baseline, alert threshold, log signatures and dependencies. Runs locally with gcloud or in a Claude cloud session through the scalekit-ops-mcp tools (URL + API key).
---

# /monitor

```
/monitor [feature] [--env staging|production] [--since <duration>] [--tail]
```

Default `feature`: none → quick health sweep across all features (see "Feature catalog"
in step 1). Valid features: `fsa`, `sso` (`saml`/`oidc`), `token`, `m2m`,
`connected-accounts`, `tools`, `mcp`, `passwordless`, `triggers`, `webhooks`, `scim`
(`directory`), `mgmt-api`, `pipelines`, `platform`.
Default `--env`: **`production`** (`sk-production-3bc1`) — that's where real login/token
regressions from a release actually show up. Only use staging (`sk-staging-dedc`) when the
developer says so (`--env staging` or mentions "staging"). Every call here is read-only
(`gcloud logging read|tail`), so no extra confirmation gate is needed before querying
production — just always pass `--project` explicitly rather than relying on the local
`gcloud` default.
Default `--since`: the merge time of the most recent `scalekit` PR touching the resolved
feature's code paths (found in step 2), falling back to `1h` if no such PR merged in the
last 7 days.
`--tail` switches step 4 from a one-shot `gcloud logging read` to a live
`gcloud logging tail` stream (Ctrl-C to stop).

This skill is **read-only**: it only issues `gcloud logging read|tail`, `gcloud redis
instances list|describe`, read-only `GET`s against the Cloud Monitoring `timeSeries` API
(step 6), `gh pr list|view`, `git log`, and the read-only `kubectl` verbs listed in step 6
("Live cluster state") — or, in a cloud session, the equivalent read-only
`scalekit-ops-mcp` tools (see "Runtime"). It never writes to or mutates GCP, GitHub, or
the cluster. The developer's kubeconfig typically has write access (`kubectl auth can-i
delete pods` → yes), so the verb allowlist in step 6 is the only guard: never run any
other `kubectl` verb.

**A bad window is not always a bad release.** The 2026-10-26 incident (see "Incident
playbook" at the bottom) had no PR merged in the preceding 6h — it was load-driven (HPA
scale-out + Redis out of memory). Don't conclude "healthy" just because step 2 found no
anchor PR; step 6 checks LB and Redis independent of any release.

## Runtime — local Mac or Claude cloud session

These skills (`/monitor`, `/monitor-release`, `/investigate`) run either on the developer's
Mac or in a Claude cloud session. Decide once, before step 0, and say which mode you used in
the report.

1. **Local mode** — `gcloud` exists and is logged in: `gcloud auth list
   --filter=status:ACTIVE --format='value(account)'` prints an account and
   `gcloud auth print-access-token >/dev/null` succeeds. Use `gcloud` and `curl` directly,
   exactly as written in the steps below. Typically `uname` = `Darwin`.
2. **MCP mode** — anything else (cloud session, no `gcloud`, or `gcloud` not logged in):
   use the `scalekit-ops-mcp` server that the developer runs on their Mac.
   - If its tools are already available natively (names like `mcp__scalekit-ops__query_metrics`),
     call them directly.
   - Otherwise you need its **URL** and **API key**. Take them from the developer's message, or
     from `OPS_MCP_URL` / `OPS_MCP_KEY` if set; if neither, ask for both and stop until you have
     them. The server binds to 127.0.0.1, so a cloud session needs the public tunnel URL
     (`ngrok http 8765` → `https://<id>.ngrok-free.app/mcp`), not `localhost`. Call tools with
     the helper next to this file:
     ```
     OPS_MCP_URL=<url> OPS_MCP_KEY=<key> ~/.claude/skills/monitor/scripts/ops-mcp.sh --list
     OPS_MCP_URL=<url> OPS_MCP_KEY=<key> ~/.claude/skills/monitor/scripts/ops-mcp.sh \
       query_metrics '{"project":"sk-production-3bc1","query":"...","lookback":"3h","step":"5m"}'
     ```
     (In a checkout without the `~/.claude/skills` symlink, the script is at
     `skills/.claude/skills/monitor/scripts/ops-mcp.sh`.)
   - The key **rotates every 10 minutes**. Exit code 2 / HTTP 401 means it rotated: ask the
     developer for the current key and retry; don't retry with the old one. Never write the key
     into a file, commit, report or memory.
   - A tool error containing `gcloud auth failed` means the **MCP host's** `gcloud` login
     expired; tell the developer to run `gcloud auth login` on that machine. It is not a
     problem with this session.
3. If neither mode works, say exactly which check failed and stop. Never run
   `gcloud auth login` yourself.

**Mapping the steps to MCP tools.** Same queries, different transport:

| local command | MCP tool | notes |
|---|---|---|
| `gcloud logging read '<filter>' --freshness=… --limit=…` | `read_gcp_logs` `{project, filter, startTime, endTime \| freshness, limit}` | **max 500 entries / 200KB / 30s per call, newest first.** Big windows don't fit: count with metrics first, then pull logs in narrow `startTime/endTime` slices (5–10 min) with tight filters (`severity>=ERROR`, a `jsonPayload.caller`, `httpRequest.status>=500`). Say in the report that log counts are samples. |
| `gcloud logging tail` (`--tail`) | none | Not available in MCP mode; poll `read_gcp_logs` with `freshness: "5m"` instead and say so. |
| Cloud Monitoring `timeSeries` via `curl` (step 6) | `query_metrics` (PromQL) | Use the PromQL equivalents below. |
| `gcloud alpha monitoring policies list` | `list_alert_policies` `{nameRegex}` | |
| metric discovery | `list_metrics` `{nameRegex}`, `describe_metric_series` `{selector}` | Run `describe_metric_series` before filtering on a label you haven't seen. |
| `gcloud redis instances list/describe` | none | Use Redis metrics; for admin actions use `read_gcp_logs` with the `protoPayload.serviceName="redis.googleapis.com"` filter from step 6. |
| `kubectl get` (step 6, "Live cluster state") | `kube_get` `{context, resource: rollouts\|pods\|hpa\|events, name?, selector?, warningsOnly?, involvedObject?}` | `context` is `prd-us` or `prd-eu`; `namespace` defaults to `scalekit`. If the tool is missing (older server), use the k8s events log query in step 6 and say "live cluster state unavailable". |
| `kubectl top pods` | `kube_top_pods` `{context, selector?}` | |
| `kubectl logs` | `kube_logs` `{context, pod, container: "scalekit", since?, tail?}` | max 200 lines / 1h. There is no MCP `describe`: use `kube_get` `events` with `involvedObject: <pod>` instead. |
| SQL against the DB | `list_tables` → `query_table` | Only allowlisted tables, environment-scoped. |
| `gh pr list/view`, `git log/diff` | — (not in MCP) | Use `gh`/`git` if the session has them and a `scalekit` checkout; otherwise report "release anchor unavailable" and continue with the infra checks. |

**PromQL equivalents for step 6** (Managed Prometheus exposes GCP metrics as
`<service>_googleapis_com:<metric_path_with_underscores>`; these are the forms the production
alert policies use, so the label names match):

| signal | PromQL (`query_metrics`, `step` = alignment period) |
|---|---|
| LB requests by class | `sum by (response_code_class) (increase(loadbalancing_googleapis_com:https_request_count{target_proxy_name=~"^gkegw1.*"}[30m]))` |
| LB 5xx by exact code | `sum by (response_code) (increase(loadbalancing_googleapis_com:https_request_count{response_code_class="500"}[5m]))` |
| LB 5xx by backend | `sum by (backend_name) (increase(loadbalancing_googleapis_com:https_request_count{response_code_class="500"}[5m]))` |
| LB backend latency (mean) | `sum by (backend_name) (rate(loadbalancing_googleapis_com:https_backend_latencies_sum[5m])) / sum by (backend_name) (rate(loadbalancing_googleapis_com:https_backend_latencies_count[5m]))` |
| Redis memory | `max by (instance_id, role) (redis_googleapis_com:stats_memory_usage_ratio)` |
| Redis clients | `max by (instance_id, role) (redis_googleapis_com:clients_connected)` |
| Redis evictions | `sum by (instance_id) (redis_googleapis_com:stats_evicted_keys)` (per-sample delta, as the "Redis key eviction spike" alert uses it) |
| Redis commands | `topk(8, sum by (cmd) (rate(redis_googleapis_com:commands_calls{instance_id=~".*sk-redis-434e"}[5m])))` |
| HPA replicas | `max by (cluster, horizontalpodautoscaler) (kube_horizontalpodautoscaler_status_current_replicas{exported_namespace="scalekit"})` |
| Pub/Sub backlog | `max by (subscription_id) (pubsub_googleapis_com:subscription_num_undelivered_messages)` |

PromQL `increase(...[W])` with `step = W` gives one bucket per window, labelled with the bucket
**end** time, the same as the v3 API. Redis `instance_id` values may be full resource paths,
so match with `=~".*<name>"`.

## Ground rules

- **Never print raw `token`, `id_token`, `access_token`, `refresh_token`, `password`, or
  OTP/magic-link values** from log payloads. These are auth logs and routinely carry
  sensitive material. Surface only IDs (`session_id`, `auth_request_id`, `connection_id`,
  `organization_id`, `environment_id` — note the backend is inconsistent between
  `environment_id` and `environmentId`, check both), HTTP status, error codes/messages, and
  counts.
- If neither runtime mode works (local `gcloud` not authenticated and no reachable
  `scalekit-ops-mcp`), or the target project isn't accessible, say so and stop. Don't run
  `gcloud auth login` on the developer's behalf without asking first.
- Production is the default target, not an opt-in — don't pause to ask permission before
  reading production logs. Just announce which project you're querying in the report.
- This skill reports; it doesn't act. It never opens a PR, rolls back a deploy, restarts a
  pod, or pages anyone — hand the verdict to the developer.

## 0. Locate the backend repo

Resolve the `scalekit` Go backend checkout relative to wherever this skill is invoked from:
try `../scalekit`, then `./scalekit`, then walk upward for a directory named `scalekit`
containing `go.mod` and `internal/oidc/`. Stop and ask if none is found — step 1 and 2 read
from it.

## 1. Resolve scope — feature → code paths → log keywords

| feature arg | code paths (in `scalekit/`) | log keyword hints |
|---|---|---|
| `sso` / `saml` / `oidc` | `internal/sp/sso.go`, `internal/sp/sso_session.go`, `internal/sp/step_organization_sso.go`, `internal/sp/redirect_handler.go`, `internal/sp/oidc_rp_client.go`, `internal/sp/oauth/*.go`, `internal/sp/post_auth.go`, `internal/sp/directory_auth.go` | `sso`, `saml`, `oidc`, `/sso/`, `/oauth/authorize` |
| `fsa` | `internal/oidc/op.go`, `internal/oidc/op_handler_service.go`, `internal/oidc/oauth_authorize_interceptor.go`, `internal/oidc/storage.go`, `internal/session/session.go`, `servers/session_server.go` | `/oauth/authorize`, `/oauth/token`, `session_id`, `hosted login` |
| `token` / `token-exchange` | `internal/token/token.go`, `internal/token/claims.go`, `internal/oidc/storage.go` (token endpoint path), `servers/tokencleanup_server.go` | `/oauth/token`, `token_exchange`, `grant_type` |
| `m2m` | `internal/oidc` client_credentials grant paths | `client_credentials`, `m2m` |
| `passwordless` | passwordless paths under `internal/sp`; see `developer-docs/src/content/docs/fsa/guides/passwordless.mdx` for expected behavior | `passwordless`, `otp`, `magic_link` |
| `scim` / `directory` | directory/SCIM service dirs | `scim`, `directory` |
| (none given) | union of all rows above | union of all rows above |

Treat this table as a starting point, not exhaustive: `rg -il <feature>` under
`scalekit/internal/` first and fold in anything new before building the filter in step 3.

### Feature catalog — how to monitor each feature

`/monitor <feature>` runs steps 2–7 scoped to that feature's recipe below; `/monitor` with no
feature runs the **quick health sweep** at the end of this section across all of them.
Every recipe has the same four parts: **LB signal** (path filter + healthy baseline + alert
threshold), **log signatures** (pod logs, step 3 base filter), **dependencies** (what else
can break it) and **gotchas**.

Baselines come from one 20-minute production sample (2026-10-26 20:00–20:20 UTC, a quiet
hour, ~12k LB entries) plus the 2026-10-26 incident. Treat them as starting points and
refresh them (re-run the sampler below) when a feature's traffic shape changes. Thresholds
marked *proposed* have not been validated against a past incident.

**Sampler** (path-level numbers; the Cloud Monitoring `request_count` metric has no path
label, so path breakdowns must come from LB logs). Pull ≤ 20 min at a time — one-hour pulls
of 40k entries fail or time out — and skip entries with no `httpRequest.requestUrl`:

```
gcloud logging read 'resource.type="http_load_balancer"
  httpRequest.requestUrl=~"<feature path regex>" timestamp>="<start>" timestamp<"<end>"' \
  --project=<project> --limit=12000 --format=json
```

Mask IDs (`res_*`, `org_*`, `env_*`, `conn_*`, UUIDs) before grouping, then report per path
`count, 2xx/3xx/4xx/5xx, p95 latency` and compare to the feature's baseline.

**The rule that matters most: 4xx is normal on some routes, 5xx never is.** About 38% of
`/oauth/token` and 58% of `/resources/*/oauth/token` responses are 4xx in steady state
(invalid_grant, bad client, retries). Alert on those routes by **5xx and latency**, and on a
*shift* in the 4xx share (±15 points), not on 4xx volume.

| feature | LB signal (path regex → healthy → alert) | log signatures / where | dependencies | gotchas |
|---|---|---|---|---|
| **`fsa`** hosted login | `/oauth/authorize`, `/auth/login`, `/oauth/callback`, `/api/v1/auth/state`, `/api/v1/auth:discovery`, `/api/v1/auth:customizations`, `/api/v1/authmethods` → authorize/login/callback are ~100% **3xx** (redirects), the `/api/v1/auth*` calls ~100% 2xx, p95 0.3–0.9 s → **any 5xx**; a drop in 3xx share or a surge of 302s per tenant without matching 200s = redirect/retry loop | `error decoding cookie values`, `error fetching cookie`, `cookie doesn't exists so, erroring out` (low-rate noise: ~5 per 40 min — alert on a step change, not presence); `session_id`, `auth_request_id` | Redis (session/auth state — the 10-26 outage returned 500 on `/api/v1/auth/state`); cookie store | A tenant's custom domain (`auth.<customer>.ai`) can be the loudest victim of a platform fault; group by `host` before blaming the tenant |
| **`sso`** / `saml` / `oidc` | `/sso/v1/oauth/{id}/callback`, `/sso/`, `/oauth/authorize` → callbacks ~100% 3xx, p95 ~0.65 s → any 5xx on `/sso/*`; 4xx on a single connection = customer IdP misconfig (not ours) | keywords `saml`, `oidc`, `/sso/`; group ERRORs by `connection_id` / `organization_id` | Customer IdP reachability, `internal/sp/oidc_rp_client.go` outbound calls, Redis state | Break down by `connection_id` — one bad IdP makes a loud but isolated error cluster |
| **`token`** (auth code, refresh, exchange) | `/oauth/token`, `/keys`, `/userinfo`, `/.well-known/openid-configuration` → `/oauth/token` ≈ 62% 2xx / 38% 4xx, p95 0.38 s; `/keys` p95 0.56 s; `/userinfo` p95 0.05 s; `/.well-known/*` ~100% 2xx → `/oauth/token` 5xx > 0.5% or p95 > 1.5 s; `/keys`, `/userinfo` any 5xx (*proposed*) | `/oauth/token`, `token_exchange`, `grant_type`; `servers/tokencleanup_server.go` ERRORs | Redis (this was the main victim on 10-26: ~80% of sampled 5xx), signing keys | LB can't see `grant_type`; split by it from app logs |
| **`m2m`** (client_credentials) | same `/oauth/token` route → same thresholds | `client_credentials`, `m2m` in app logs | Redis, DB | Clients often retry hard on failure (Scalekit-Python/2.x SDK UA seen at ~1.1k reqs in the incident window) — a 5xx here multiplies into 4xx/retry traffic |
| **`connected-accounts`** / agent OAuth | `/resources/{id}/oauth/token`, `/resources/{id}/userinfo`, `/.well-known/oauth-authorization-server/resources/{id}`, `ConnectedAccountService/Get` → token route ≈ 41% 2xx / 58% 4xx (401 heavy), p95 0.93 s; `.well-known` 100% 2xx p95 0.65 s; `Get` 100% 2xx p95 0.09 s; `userinfo` p95 0.94 s → any 5xx; token p95 > 2 s (*proposed*) | `connected_account.status_updated` webhook events; provider refresh failures in `service/tools.go` | Redis (refresh locks), upstream provider OAuth | High legitimate 401/4xx rate — don't alert on it |
| **`tools`** / agentkit | `/scalekit.v1.tools.ToolService/ExecuteTool`, `/proxy/*` (e.g. `/proxy/drive/v3/files`, `/proxy/services/Soap/...`), `/batch/` → `ExecuteTool` 100% 2xx but **p95 4.15 s** (it waits on third-party APIs); proxy p95 ~1 s → any 5xx; `ExecuteTool` p95 > 10 s (*proposed*) | `internal/tools/*`, `servers/tool_collection_server.go`, `tool_collection_run_sweeper`, `tool_search_backfill_server` ERRORs | Upstream provider latency/outages | Latency here is dominated by the provider, so use a wide threshold and check whether one provider is the outlier |
| **`mcp`** | `/mcp`, `/mcp/v3/servers/{uuid}`, `/.well-known/oauth-protected-resource/mcp` → `/mcp/v3/servers/*` ≈ 40% 2xx / 60% 4xx (unauthenticated clients doing the OAuth dance), p95 ~1 s; `/mcp` p95 ~1.8 s → any 5xx | `mcp` keyword, `mcp/` package ERRORs | Redis, token service | 4xx share is high by design; watch the 5xx and `/mcp` p95 |
| **`passwordless`** | `/api/v1/passwordless/email/send`, `/resend`, `/verify`, `/api/v1/webauthn/*` → ~100% 2xx, p95 ~0.16 s → **any 5xx** (send was 217 5xx in the 10-26 window); 4xx on `verify` is wrong-code (normal, low) | `passwordless`, `otp`, `magic_link` (never print the code/link); email-send errors | Redis (rate limit/OTP state), email provider | Fast p95 means failures here are almost always Redis/app, not the email provider |
| **`triggers`** (inbound + poll) | LB: `/triggers/v1/{id}` → 100% 2xx, p95 0.11 s → any 5xx/503 (503 seen in the 10-26 incident). Workers: `servers/trigger_poll_server.go`, `trigger_poll_worker.go`, `trigger_poll_enqueuer.go`, `trigger_tool_caller.go`, `internal/triggers/*` | `trigger_delivery_rate_limited`, `trigger_poll_item_failed`, `trigger delivery: handoff refused for rate`, `trigger delivery: could not refresh the replay key`, `OOM command not allowed under OOM prevention.` | Redis (replay key / dedupe), provider API rate limits, Svix | The rate-limit pair is **very noisy** (one Salesforce env ≈ 370 of each per 15 s, ~20k lines in 15 min on 10-26) and was *not* the incident's cause. Count by `provider`/`trigger`/`environmentId` and report a storm, but don't headline it; do alert on `OOM command not allowed` |
| **`webhooks`** (outbound, Svix) | no LB path — it's a worker (`servers/webhook_server.go`, `internal/webhook/svix.go`) and the `svix` namespace | `Failed to send message` with `svix-webserver.svix.svc.cluster.local ... connection refused` (also in steady state — alert on rate change, and cross-check `Scheduled`/`Killing` events for `svix-webserver` via the k8s events log in step 6); `webhook rate limiter unavailable, posting without it (fail open)` | Svix pods, Redis (rate limiter Lua script) | The fail-open message means the **rate limiter is silently off** — treat it as a Redis-health signal, not a webhook failure |
| **`scim`** / `directory` | `/scim/` paths and directory sync — *not present in the 20-min sample; sample a longer window before setting a baseline* | `servers/directory_poll_server.go`, `servers/scim_user_sync_server.go` ERRORs; keywords `scim`, `directory` | Customer directory APIs, DB | No LB baseline yet; treat first runs as discovery |
| **`mgmt-api`** (dashboard / SDK calls) | `/api/v1/connections`, `/api/v1/organizations`, `/api/v1/users:search`, gRPC `UserService/ListUsers`, `OrganizationService/*`, `ApiTokenService/ValidateToken` → ~100% 2xx, p95 0.06–1.0 s (`ListUsers` 0.78 s, `ValidateToken` 0.26 s) → any 5xx; p95 > 3× baseline (*proposed*) | gRPC status codes in app logs | DB | `ValidateToken` is on the hot path of every SDK call — a regression there shows up everywhere |
| **`pipelines`** (async/background) | no LB signal. Servers: `auditlog_server`, `authlog_cursor_processor`, `logstream_server`, `agentkit_logs_server`, `eventstore_server`, `billingevents_server`, `crmevents_server`, `posthog_server`, `async_job_server`, `session_server`, `tokencleanup_server`, `gateway_welcome_email_server`, `cname_verifier`, `domain_verifier`, `docs_indexer_server` | `severity>=ERROR` grouped by `jsonPayload.caller` (the file, e.g. `servers/webhook_server.go:92`) — a new caller or a 5× jump for a caller is the signal | Pub/Sub (`cloud.google.com/go/pubsub` is in `go.mod`; if a backlog metric is wanted, verify `pubsub.googleapis.com/subscription/num_undelivered_messages` exists in this project first), DB, Redis | Pods emit 10–28k steady-state ERRORs/hour, so compare per-`caller` counts to the previous hour/day, not to zero |
| **`platform`** | LB totals by class (step 6), `/healthz` → 100% 2xx but **p95 1.26 s** (slow for a health check — a jump past ~3 s is an early warning) | pod `OOMKilling`/`Unhealthy` events | Redis, HPA, node pool | Check Redis (`memory/usage_ratio` ≥ 0.9) and `ScalingReplicaSet` in every run |

**Quick health sweep** (no feature given, or "is prod ok?"): run only the cheap, high-signal
checks and report one line per feature —

1. LB 5xx for the last hour in 5-min buckets (step 6) → if flat ~0, most features are fine.
2. If any bucket has 5xx > ~100, group the failing LB entries by masked path and map each to a
   row above; those are the features to drill into with their full recipe.
3. Redis `usage_ratio`, `evicted_keys`, `clients/connected` for `sk-redis-434e` and
   `sk-redis-b2cd` (step 6) and any `ScalingReplicaSet` events.
4. `jsonPayload.caller` ERROR counts vs. the previous hour for the `pipelines` row.

Output: `feature  status(ok|degraded|down|unknown)  evidence`. Mark a feature `unknown`
(not `ok`) when there was no traffic or no baseline to compare against.

## 2. Find the recent release(s) to anchor "since"

> To verify a specific release (diff the running tag against the previous one, map changes to
> routes, compare before/after), use **`/monitor-release`**. This step is only a coarse
> time anchor for general health checks.

```
gh pr list --repo scalekit-inc/scalekit --state merged --limit 30 \
  --json number,title,mergedAt,files,url
```

Keep only PRs whose `files[].path` intersects the resolved code paths from step 1. Use the
earliest matching `mergedAt` within the lookback window (default last 7 days) as the
`--since` anchor, unless the developer passed `--since` explicitly. Report the matched
PR(s) — number, title, url, mergedAt — before moving on; this is the "recently released
PR" the monitor is watching for regressions from.

If no matching merged PR exists in the window, say so plainly and fall back to the
developer-supplied or default `--since` instead of guessing one.

## 3. Build the gcloud logging filter

Base filter — the backend runs on GKE (Argo Rollout `authentication`), **not** Cloud Run:

```
resource.type="k8s_container"
resource.labels.namespace_name="scalekit"
resource.labels.pod_name=~"authentication-.*"
```

For scoped mode, AND in an OR'd keyword group built from step 1's hints, checked against
both payload shapes (zerolog output lands in one or the other depending on sidecar config):

```
(textPayload=~"(?i)(saml|oidc|/sso/)" OR jsonPayload.message=~"(?i)(saml|oidc|/sso/)")
```

Project: `sk-production-3bc1` (production, default) or `sk-staging-dedc` (only when
`--env staging` was given). Region (`us-west2` everywhere, plus `europe-west3` for
production) is not a log-filter dimension — pods in both regions log to the same project.

## 4. Fetch

One-shot:

```
gcloud logging read '<filter from step 3>' \
  --project=<project> --freshness=<since> \
  --format=json --order=asc
```

Live, when `--tail` was passed:

```
gcloud logging tail '<filter from step 3>' --project=<project>
```

## 5. Analyze and report

From the fetched entries, group by `severity` and extract — without ever printing token
values:

- counts by severity (ERROR/WARNING/INFO), split before vs. after the anchor PR's
  `mergedAt`
- distinct HTTP status codes seen on auth endpoints (401/403/500 especially)
- a handful of representative `auth_request_id`/`session_id` values for ERROR entries, so
  the developer can pull the full trace themselves if needed
- whether the error rate changed materially after the deploy anchor (a rough before/after
  count comparison is enough — this is a monitor, not a full incident-response tool)

**Pod ERROR counts are a weak signal on their own.** The `authentication-*` pods emit
roughly 10–28k ERROR lines/hour in steady state (trigger rate-limit noise, Svix
`connection refused`, cookie-decode errors), so a raw ERROR count only shows an incident
if it's far above that. Treat **LB 5xx (step 6)** as the primary "is it broken" signal and
use pod logs to explain *why*. Also: `gcloud logging read --limit` returns newest-first, so
a 24h query that hits the limit silently covers only the most recent hours — bucket by
explicit `timestamp>= timestamp<` hour windows instead (run them in parallel with `&` +
`wait`; 24 sequential queries exceed the 10-minute tool timeout).

Group ERRORs by normalized `jsonPayload.message` / `jsonPayload.error` (strip IDs) rather
than eyeballing, and always grep the spike window for the signatures in the playbook below.

## 6. Infra signals — LB traffic, Redis, scaling (independent of any PR)

Run this every time, including when step 2 found no anchor PR. All read-only. Never echo
the access token; use it only in the `Authorization` header.

**LB request counts by status class** (the primary health signal). Project-wide, 30-min
buckets over the last 24h to locate any spike, then re-query at `60s` over the bad window:

```
T=$(gcloud auth print-access-token)
curl -s -G "https://monitoring.googleapis.com/v3/projects/<project>/timeSeries" \
  -H "Authorization: Bearer $T" \
  --data-urlencode 'filter=metric.type="loadbalancing.googleapis.com/https/request_count"' \
  --data-urlencode "interval.startTime=<ISO>" --data-urlencode "interval.endTime=<ISO>" \
  --data-urlencode "aggregation.alignmentPeriod=1800s" \
  --data-urlencode "aggregation.perSeriesAligner=ALIGN_SUM" \
  --data-urlencode "aggregation.crossSeriesReducer=REDUCE_SUM" \
  --data-urlencode "aggregation.groupByFields=metric.labels.response_code_class"
```

Add `metric.labels.response_code` to `groupByFields` for exact codes (500 vs 503 matters),
or `resource.labels.backend_target_name` to see which backend is failing (the auth service
is `gkegw1-*-scalekit-authentication-stable-8888-*`). Bucket `endTime` is the bucket *end*,
so a spike in the bucket labelled 16:37 happened 16:07–16:37.
Baseline (Oct 2026): ~10–30k 2xx, ~6–14k 4xx (mostly 400 from `/oauth/token` retries and
`/robots.txt` 404s) and **0–30 5xx** per 30 min. Hundreds of 5xx in a bucket is an incident.

**Which requests failed** — the LB request log has host, path, status, latency, remote IP
and UA. Pull a sample and aggregate (don't print individual rows):

```
gcloud logging read 'resource.type="http_load_balancer" httpRequest.status>=500
  timestamp>="<start>" timestamp<"<end>"' --project=<project> --limit=3000 --format=json
```

Group by `(status, method, path with res_/org_/env_ IDs masked)`, by `host` (affected
tenants — custom domains like `auth.<customer>.ai` show up here), and by
`remoteIp`/`userAgent` (to separate a bot or a customer retry loop from organic traffic).
`statusDetails=response_sent_by_backend` with low latency (<1s) means the app itself
returned the 500 — not an LB or timeout problem.

**Redis** — two Memorystore instances, one per region (`gcloud redis instances list
--project=<project> --region=-`): `sk-redis-434e` (us-west2, main one for the auth
service) and `sk-redis-b2cd` (europe-west3). Query `redis.googleapis.com/...` with
`crossSeriesReducer=REDUCE_NONE`, 5-min alignment, and read the series whose
`resource.labels.instance_id` matches:

| metric | aligner | what to look for |
|---|---|---|
| `stats/memory/usage_ratio` | `ALIGN_MEAN` | **≥ 0.9 is the failure threshold**; 1.0 = writes rejected |
| `stats/evicted_keys` | `ALIGN_RATE` | any non-zero → memory pressure (keys may be evicted) |
| `clients/connected` | `ALIGN_MEAN` | step-change = pod scale-out or connection leak (baseline ~50 on us-west2) |
| `commands/calls` (group by `metric.labels.cmd`) | `ALIGN_RATE` | `xadd`/`xreadgroup`/`set`/`psetex`/`evalsha` jumping 10–20× names the workload (streams = trigger/webhook delivery, `evalsha` = rate limiter) |
| `stats/cpu_utilization_main_thread` | `ALIGN_RATE` | Redis is single-threaded; sustained > ~0.8 is saturation (it stayed ≤ 0.11 in the incident, so CPU was *not* the problem) |

`stats/rejected_connections_count` does not exist in this project — infer rejects from
`clients/connected` and app-side errors. A second `role=primary` series appearing
mid-window means the instance restarted/failed over (e.g. after a resize).

Redis admin actions and the server's own log:

```
gcloud logging read 'protoPayload.serviceName="redis.googleapis.com"
  protoPayload.methodName=~"UpdateInstance|FailoverInstance|UpgradeInstance"' \
  --project=<project> --freshness=<since> --format=json
gcloud logging read 'resource.type="redis_instance"' --project=<project> --freshness=<since>
```

`UpdateInstance` with `update_mask.paths=["memory_size_gb"]` is a resize — someone already
mitigated; report who/when so the timeline reflects it (a BASIC-tier resize restarts the
instance, so expect a connection blip right after). Redis server log noise like
`Error accepting a client connection: ... unexpected eof` is just clients dropping; ignore it.

**Scaling and rollout events** — distinguish "a release caused it" from "load caused it":

```
gcloud logging read 'logName=~"events" jsonPayload.involvedObject.name=~"^authentication"
  jsonPayload.reason=~"Scaling|Killing|Scheduled|Unhealthy|OOMKilling"
  timestamp>="<start>" timestamp<"<end>"' --project=<project> --order=asc --format=json
```

A burst of `ScalingReplicaSet ... from N to M` on the *same* image tag, with no merged PR,
is an HPA scale-out (load), not a deploy. Compare the image tag in `Pulled` events with
the previous one to confirm.

**Live cluster state (`kubectl` locally, or the `kube_*` MCP tools — see the mapping table)** — what is running *right now*, which the
log-based event queries can only infer. Contexts: production US `prd-us`, production EU
`prd-eu` (verify with `kubectl config get-contexts -o name`; staging is `stg-us`). Always pass
`--context` and `-n scalekit` explicitly; never rely on the current context. Check **both**
production contexts — EU can run a different tag than US (on 2026-11-13 the release was on
US first).

**Allowed verbs only: `get`, `top`, `describe`, `logs`, `config get-contexts`,
`auth can-i`.** Never `delete`, `apply`, `patch`, `edit`, `scale`, `rollout
restart|undo|promote|abort`, `argo rollouts` mutations, `exec`, `cp`, `port-forward`,
`cordon|drain|taint`, or anything with `--force`. If a command isn't on this list, don't run
it — hand it to the developer.

```
C=prd-us   # then repeat with prd-eu
# image tag actually running + rollout progress (answers "did the release reach this region?")
kubectl --context $C -n scalekit get rollout authentication
kubectl --context $C -n scalekit get rollout authentication \
  -o jsonpath='{.spec.template.spec.containers[*].image}{"\n"}'
# pod age, readiness and restarts per pod (a fresh pod set = a rollout; restarts = crash loop)
kubectl --context $C -n scalekit get pods -l app.scalekit.com/name=authentication
# HPA: current vs max replicas and CPU target (load-driven scale-out check)
kubectl --context $C -n scalekit get hpa authentication
# live CPU/memory per pod (needs metrics-server)
kubectl --context $C -n scalekit top pods | grep '^authentication'
# last terminated reason per pod — OOMKilled / Error
kubectl --context $C -n scalekit get pods -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.containerStatuses[*].restartCount}{" "}{.status.containerStatuses[*].lastState.terminated.reason}{"\n"}{end}' | grep '^authentication'
# recent warnings (Unhealthy / BackOff / OOM / Failed)
kubectl --context $C -n scalekit get events --sort-by=.lastTimestamp | grep -iE 'Unhealthy|OOM|BackOff|Failed'
# a specific pod's startup or crash cause, last 15 minutes, capped
# (app container is `scalekit`; the pod also runs a `flagd` sidecar)
kubectl --context $C -n scalekit describe pod <pod>
kubectl --context $C -n scalekit logs <pod> -c scalekit --since=15m --tail=200
```

Interpretation: all pods `UP-TO-DATE` with the new image and restarts `0` means the rollout is
complete and stable; `DESIRED` ≠ `AVAILABLE` or `Unhealthy` events means it is still rolling
or stuck. HPA `REPLICAS` near `MAXPODS` means capacity, not a release, is the problem. Treat
`kubectl logs` output like any other log, and don't paste `describe pod` output (it prints literal env var values): the ground rules about never printing tokens, OTPs
and magic links apply, and prefer `gcloud logging read` for anything beyond a single pod's
recent lines. Report the image tag per region in the report's `Scaling:` line.

## 7. Report

```
Scope: <feature or "full">            Env: <staging|production>
Anchor PR: #<n> "<title>" merged <timestamp>   <url>     (or "none in window — infra check only")
Window: <since> → now

Severity    Before   After
ERROR       <n>      <n>
WARNING     <n>      <n>

LB (30m buckets)     2xx    4xx    5xx      <- flag any bucket with 5xx > ~100
  <bucket end>       <n>    <n>    <n>
Failing endpoints:   <status> <method> <path> x<n>, ...      Affected hosts: <top 3>
Redis (<instance>):  mem peak <ratio>  evictions <n/s>  clients <base → peak>  cpu peak <x>
Scaling:             <ReplicaSet from N to M at HH:MM, image tag same/changed>
Admin actions:       <UpdateInstance memory_size_gb by <principal> at HH:MM>

Notable errors (after anchor / in spike window):
  <timestamp>  <status>  auth_request_id=<id>  <short message, no secrets>
  ...

Verdict: <healthy | regressions detected | infra incident (Redis/scaling) | inconclusive — too few log entries>
```

Stop there once reported. If the verdict is an infra incident, point the developer at the
playbook below rather than acting on it.

## Incident playbook — 2026-10-26 Redis OOM (reference for pattern-matching)

What happened (UTC, production, us-west2):

| time | signal |
|---|---|
| 16:04–16:08 | HPA scaled `authentication` 3 → 9 pods (same image `v0.1.158.2`, revision 285 — **no deploy**, no PR merged since 10:00) |
| ~16:10 | `sk-redis-434e` (1 GB, BASIC): clients 50 → 260, `xadd`/`xack`/`xdel` 15 → 300/s, `set`/`psetex` ~10×, `ping` 60 → 956/s, memory ratio 0.40 → 0.73 |
| 16:12–16:39 | memory ratio **1.0**; LB 5xx on the auth backend 154 → ~900/min peak (16:13–16:17), ~11.8k in the 30-min bucket (baseline ≈ 0); 4xx tripled to ~26k as clients retried |
| 16:15 | evictions start (86 keys/s) |
| 16:33 | `UpdateInstance memory_size_gb` 1 → 2 GB (manual mitigation) |
| 16:39 | 5xx back to ~0 |
| 16:42 | second `UpdateInstance`; instance restart (second `role=primary` series) |
| 16:45–17:00 | near-relapse: clients 244, memory 0.9, evictions up to 194/s at 17:00, ~220 5xx in the 17:07 bucket; Salesforce trigger rate-limit storm (~20k ERROR lines 16:44–16:59) adding Redis load |

Affected: broad, not one flow — `POST /oauth/token` (~80% of sampled 5xx),
`/resources/res_*/oauth/token` (connected accounts), `/api/v1/passwordless/email/send|resend`,
`/api/v1/auth/state`, `/api/v1/webauthn/authentication:begin`, `/api/v1/auth:discovery`,
and the trigger webhook endpoint (503). Latency stayed < 1s: fast failures, not timeouts.
Tenant `auth.vonlabs.ai` was the most visible (~600 500s/min at peak), but its 302/400
volume grew *after* 16:13, so it amplified retries rather than triggering the incident.

Log signatures that confirm Redis memory exhaustion (grep the window for these):

| signature (`jsonPayload.error` / `message`) | caller | effect |
|---|---|---|
| `OOM command not allowed when used memory > 'maxmemory'` … `script: …` | `internal/webhook/svix.go` | webhook rate limiter fails **open** (`webhook rate limiter unavailable, posting without it`) — protection silently lost |
| `OOM command not allowed under OOM prevention.` | `internal/triggers/deliver.go` | trigger replay-key refresh fails |
| `trigger delivery: handoff refused for rate` / `trigger_delivery_rate_limited` / `trigger_poll_item_failed` | trigger poller | not a root cause — very noisy (one Salesforce env produced ~370 of each per 15 s); count it, don't headline it |

Ruled out: a code release (no merged PR, same image tag), Redis CPU (≤ 0.11), Redis
maintenance before 16:33, the `europe-west3` instance (`sk-redis-b2cd`: flat ~27 clients,
~0 CPU), Svix `connection refused` (also present in steady state).

Not determinable from logs/metrics (say so in the report when the pattern recurs): which
keyspace/stream grew ~600 MB in ~10 min (needs `redis-cli --bigkeys` / `MEMORY USAGE` with
network access — out of scope here); whether 2 GB is enough (it reached 0.9 again within
30 min of the resize); and why the 16:10 write burst started — it coincides with the HPA
scale-out, but whether load drove the scale-out or the scale-out drove the Redis writes
isn't established. The rate limiter fails open while other paths fail closed with a 500.
