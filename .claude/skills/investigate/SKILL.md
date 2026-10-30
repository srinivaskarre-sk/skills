---
name: investigate
description: Root-cause a specific production alert or symptom for Scalekit ("got an alert that cockroach connections > 100, why?", "why did /oauth/token 5xx spike at 07:00?"). Finds the alert's exact expression, checks whether the value is actually abnormal for that resource, classifies the cause (release, app traffic, the dependency itself, one client/job, infra, metric artifact), attributes the load to its source and reports what is confirmed vs. inferred. Runs locally with gcloud or in a Claude cloud session through the scalekit-ops-mcp tools. Invoked as `/investigate <alert text or symptom> [--env staging|production] [--at <time>]`. For a general "is prod ok" sweep use `/monitor`; for "did release vX break anything" use `/monitor-release`.
---

# /investigate

```
/investigate <alert text | symptom> [--env staging|production] [--at <ISO time | "30m ago">]
```

Default `--env`: `production` (`sk-production-3bc1`); `sk-staging-dedc` only when the developer
says so. Default `--at`: the alert's most recent breach found in step 2, else now.

**Before anything else, read `~/.claude/skills/monitor/SKILL.md`** and follow its **Runtime**
section (local `gcloud` vs. `scalekit-ops-mcp` with URL + API key in a cloud session — choose the
mode first and use its tool mapping for every query below) and its **Ground rules** (read-only,
never print tokens/OTP/magic links, report only). This skill reuses `/monitor`'s **Feature
catalog**, **step 6** infra queries (and their PromQL equivalents) and **Incident playbook**.

Queries below are written as PromQL for `query_metrics` (MCP mode) — in local mode send the same
PromQL to `https://monitoring.googleapis.com/v1/projects/<project>/location/global/prometheus/api/v1/query_range`
with `curl -G -H "Authorization: Bearer $(gcloud auth print-access-token)"` (never echo the token).

This skill reports; it never changes config, restarts pods, resizes anything or edits alerts.
Fixes go in the report as suggestions for the developer.

## 1. Pin the signal

- **Alert given:** `list_alert_policies {project, nameRegex: "<distinctive words>"}` (local:
  `gcloud alpha monitoring policies list --project=<p> --format=json`). Match on the name *and*
  the query (`nameRegex` checks both). Record the policy name, the exact expression, the
  threshold, the `duration`, and sibling policies on the same metric (e.g. `> 100` and `> 300`).
  If several policies match, list them and pick the one whose threshold/name matches the alert
  text; ask only if it's still ambiguous.
- **Symptom given (no alert):** map it to a `/monitor` feature-catalog row and use that row's LB
  signal or log signature as the expression.

Strip the comparison (`> 100`) to get the **value expression**. Keep its `by (...)` grouping —
the alert fires per group (`metric_cluster`, `target_proxy_name`, `instance_id`, …), so name the
group that breached.

## 2. Is it actually abnormal?

Run the value expression twice:

1. **48h at `step: "15m"`** → daily floor, typical peaks, and how often the threshold was crossed
   before. A threshold that sits inside normal daily peaks means the alert is *noisy*, not that
   something broke — say so explicitly.
2. **±2h around `--at` at `step: "60s"`** → the exact breach start, peak, duration and shape.

Then classify the **shape** — it narrows the cause before any hypothesis:

| shape | usually means |
|---|---|
| **step** up, flat plateau, step down | a pool/client opened N connections or a worker started; plateau length ≈ an idle/lifetime timeout |
| **ramp** | load growth, leak, backlog building |
| **spike** (minutes) | traffic burst, retry storm, cron/batch job |
| oscillation at a fixed period | scheduled job (CronJob, poller, cache refresh) |
| gap / jump to 0 / series appears | metric artifact (scrape gap, series reset, new node/series) |

## 3. Hypotheses — check every row, cheapest first

| hypothesis | confirm with | rule out when |
|---|---|---|
| **Metric artifact** | `describe_metric_series {selector}` and `count by (<instance label>) (<metric>)` over the window — series appearing/vanishing, a per-node series summed with a stale one | one stable series covers the whole window |
| **Release** | `/monitor` step 2 + `/monitor-release` step 1 (rollout events, image tag) | no rollout/merge in the 6h before the breach, same image tag |
| **App traffic** | LB requests by class (PromQL table in `/monitor`), DB `rate(crdb_cloud_sql_query_count_total[2m])`, Pub/Sub `rate(pubsub_googleapis_com:subscription_ack_message_count[5m])` | LB and QPS flat across the breach start |
| **The dependency itself** (DB/Redis slow or saturated) | DB: p50/p99 `crdb_cloud_sql_service_latency_bucket`, CPU ratio, `crdb_cloud_sql_statements_active`, contention, `txn_restarts`, `requests_slow_distsender`. Redis: `/monitor` step 6 | latency and CPU unchanged, nothing active/contended |
| **One client / job** | per-source split (step 4), k8s events for CronJobs (`jsonPayload.reason=~"SuccessfulCreate|Completed"`), pod logs at the breach minute that are absent at baseline | the split shows the app's own share covers the change |
| **Infra** (scale-out, restart, node, failover) | `ScalingReplicaSet`/`Killing`/`OOMKilling` events, HPA replicas PromQL, Redis `role=primary` series count | no events, replica count flat |

Run independent queries in parallel. For "slow queries holding connections" specifically: if open
connections rise but `statements_active` stays ~0, the connections are **idle**, not stuck.

## 4. Attribute to a source

Find who owns the extra load. Compare the total against each known consumer's own metric; the
remainder belongs to someone without a metric (say "by elimination").

**CockroachDB connections / load** (clusters: `sk-production` us-west2, `auth-database-eu`
europe-west3; metrics `crdb_cloud_*`, label `metric_cluster`):

| consumer | own metric / evidence | ceiling |
|---|---|---|
| `authentication` pods, primary pool | `sum by (instance) (go_sql_connections_open{cluster="sk-cluster-e3f9"})`, `go_sql_connections_in_use`, `go_sql_connections_wait_count_total` | 40 open / 20 idle per pod, idle 300s, lifetime 1500s (`scalekit/config/config.yaml`) |
| `authentication` pods, async pool (`application_name=scalekit-async`) | not in `go_sql_*` (that is primary only) | 15 open / 10 idle per pod |
| OpenFGA (`openfga` namespace, 2 pods) | `openfga` container logs (`grpc_req_complete` Read/Check), app logs `internal/slog/http_client_logger.go` → `openfga.openfga.svc` | 30 open per pod; `ConnMaxIdleTime: 0`, `ConnMaxLifetime: 0` (config in its startup log, `jsonPayload.config.Datastore`) |
| CronJobs (`mv-refresh` every :00/:30), migrations, scripts | k8s `SuccessfulCreate`/`Completed` events | short-lived |
| humans / BI / Cockroach console | nothing exported | — |

Checks: new connections `increase(crdb_cloud_sql_new_conns_count_total[2m])` — a step of N with
~N new connections in one interval is a burst open; a step without new connections is an
artifact or reused sessions. **Coverage caveat:** `go_sql_*` was exported by only 2 of 3 auth
pods on 2026-10-29 — count the series and scale or flag it. The definitive split needs SQL
`SELECT application_name, client_address, count(*) FROM crdb_internal.cluster_sessions GROUP BY 1,2`
during the plateau; `query_table` can't run it (allowlisted tables only), so give it to the
developer as the next step.

**LB 5xx:** group by `backend_name`, `response_code` (PromQL), then sample failing requests
with `read_gcp_logs` (`resource.type="http_load_balancer" httpRequest.status>=500`, 5-min
slices) and group by masked path, host, user agent — `/monitor` step 6.

**Redis:** `commands_calls by (cmd)` names the workload (streams = triggers/webhooks,
`evalsha` = rate limiter); clients vs. HPA replicas — `/monitor` playbook.

**Pod logs at the breach minute:** pull the 2 minutes around the breach and a quiet baseline
window, *excluding the steady-state noise* so 500-entry MCP pages hold signal, e.g.
`-jsonPayload.message=("Received message" OR "ACK for message" OR "Skipping event processing for event group" OR "request served" OR "Device details resolved into context")`.
Group by `(container_name, jsonPayload.caller, normalized message)` and diff against baseline —
lines present only in the breach window name the actor.

## 5. Make the numbers add up

Before concluding, check that the parts sum to the whole and the timing matches:

- the size of each step ≈ a known ceiling (pods × pool size) or the attributed consumer's count
- new-connection / request increases match the step at the same timestamp
- per-pod sums vs. the total (and how many pods actually report)
- the drop matches a known timeout (idle time, lifetime, job end)

If they don't add up, say what's unexplained instead of forcing a story. Correct earlier
conclusions openly when new evidence contradicts them.

## 6. Report

```
Signal:     <alert name> — <expression> <op> <threshold> for <duration>   Env/project: <...>   Mode: local | MCP
Breach:     <group> peaked <value> at <time>, above threshold <start → end> (<n> min); now <value>
Normal?:    48h floor <x>, typical daily peak <y>, prior breaches <list>  → <abnormal | within normal range>

Verdict:    real incident | benign load pattern | noisy threshold | metric artifact | inconclusive

Timeline (UTC):
  HH:MM  <what changed, with numbers>

Cause:      <one paragraph>
  confirmed:          <facts backed by a metric/log>
  likely (by elimination): <...>
  not determinable here: <...> → how to settle: <query/SQL/command for the developer>

Evidence:
  | signal | before | during | read |
Ruled out:  <hypothesis — the number that rules it out>, ...

Suggestions (not done): <threshold/duration change, pool setting, follow-up query>
```

Keep the answer to what was asked ("why"); offer, don't perform, follow-ups such as alert or
config changes.

## Case library

### 2026-10-29 — "CockroachDB SQL connections > 100" (production, us-west2)

- Expression `sum by (metric_cluster) (crdb_cloud_sql_conns) > 100`, 30s; sibling `> 300`.
- 48h: floor ~20, daily peaks 60–95, one prior breach (122 at 10-27 22:04) → threshold inside the
  normal band.
- Shape: steps of +~58 at 05:21 and 06:15, each with **59–60 new connections in one 2-min
  interval**, plateaus ~30+ min, then a spike to 117 at 07:01–07:05.
- DB was not the cause: p50 2 ms, p99 13–18 ms (one 137 ms interval at 07:01), CPU 6–14% (45% at
  07:01), `statements_active` 0–3, no contention/restarts/slow RPCs, 0 connection failures → the
  connections were idle.
- 05:21 / 06:15: no LB/QPS/Pub/Sub change, no HPA or deploy; the app's own pool
  (`go_sql_connections_open`) stayed ~10 with 0 in use → not the app. The only actor present
  only in the breach minutes: OpenFGA (2 pods × 30 max = 60), driven by ~120 FGA `Read` calls
  from one workspace. Attribution is **by elimination** — OpenFGA's datastore URI isn't in its
  logged config, and `cluster_sessions` wasn't run.
- 07:00: real traffic — LB ~2×, DB QPS ~3×, Pub/Sub fan-out 2.9 → 8.1 msg/s/subscription; app
  pool 10 → 36, on top of the OpenFGA plateau.
- Suggested: raise the alert to ~200 or add `for: 10m`; cap OpenFGA
  `OPENFGA_DATASTORE_MAX_OPEN_CONNS` and set `OPENFGA_DATASTORE_CONN_MAX_IDLE_TIME`.

### 2026-10-26 — Redis OOM (production, us-west2)

See `/monitor` → "Incident playbook": HPA scale-out 3 → 9 with no deploy, Redis memory 1.0,
~11.8k 5xx in 30 min, mitigated by a 1 → 2 GB resize.
