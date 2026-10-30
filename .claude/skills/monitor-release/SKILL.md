---
name: monitor-release
description: Verify a Scalekit backend release in production. Resolves the version actually running (from GKE rollout events), diffs it against the previous tag, maps every changed file to the features and routes it can affect, then compares those routes' LB 5xx/latency and pod error signatures before vs. after the rollout and against the same hour yesterday. Reports per-change status and an explicit coverage line — never a blanket "all good". Invoked as `/monitor-release [tag] [--prev <tag>] [--env staging|production]`. Use after a deploy or when asked "did release vX break anything / is the new release healthy". For general health with no release in mind, use `/monitor` instead. Runs locally with gcloud or in a Claude cloud session through the scalekit-ops-mcp tools.
---

# /monitor-release

```
/monitor-release [tag] [--prev <tag>] [--env staging|production]
```

Default `tag`: the newest tag that is **actually running** (step 1) — not merely the newest git
tag. Default `--prev`: the tag that was running before it, else the previous git tag.
Default `--env`: `production` (`sk-production-3bc1`); staging is `sk-staging-dedc` only when the
developer says so. Always pass `--project` explicitly.

Same rules as `/monitor` — read `~/.claude/skills/monitor/SKILL.md` first and follow its
**Runtime** section (local `gcloud` vs. `scalekit-ops-mcp` in a cloud session — pick the mode
first and use its tool mapping for every command below) and its
**Ground rules** (read-only, never print tokens/OTP/magic links, stop if `gcloud` is not
authenticated and don't run `gcloud auth login` yourself). This skill reuses `/monitor`'s
**Feature catalog** (baselines, thresholds, log signatures per feature) and its **step 6**
(LB, Redis, scaling queries) instead of duplicating them — read those sections when you reach
them below. Additional read-only commands used here: `git tag|log|diff` in the backend repo and
`gh pr view`.

This skill reports; it never rolls back, restarts or pages anyone.

## 0. Locate the backend repo

Same as `/monitor` step 0 (`../scalekit` containing `go.mod` and `internal/oidc/`). Run
This skill never runs `git fetch`; if a tag isn't present locally, say so and ask the
developer to fetch it.

## 1. Which version is running, and has the rollout finished?

Image tags are the git tags (verified: running image `authentication:v0.1.158.2` ↔ git tag
`v0.1.158.2`). Read them from the k8s events log:

```
gcloud logging read 'logName=~"events" jsonPayload.involvedObject.name=~"^authentication"
  jsonPayload.reason=~"Pulled|Scheduled|ScalingReplicaSet|Killing"
  timestamp>="<now-7d>"' --project=<project> --order=asc --format=json
```

**Resolve per cluster, never project-wide.** Production has two clusters that log into the same
project and roll out independently, often on *different versions at the same time*:
`sk-cluster-e3f9` (`us-west2`) and `sk-cluster-94ba` (`europe-west3`). Group events by
`resource.labels.cluster_name` / `resource.labels.location` and by ReplicaSet hash
(`authentication-<hash>-…`; revision numbers also differ per cluster). Observed 2026-10-23→27:
EU went `158.1 → 158.2 → 159.0` while US ran `157.0 → 158.2`. Report one running/previous
pair **per region** and judge each region's traffic against its own rollout.

Extract, from the `Pulled` messages, each `scalekit/authentication:vX.Y.Z.N` tag with the
first time a pod using it was `Scheduled`, and from `ScalingReplicaSet`/`Killing` the time the
old ReplicaSet reached 0. Rollouts are **progressive** (EU `v0.1.159.0`: 1 pod at 15:24, 2nd
pod at 17:36, old ReplicaSet to 0 at 17:54 — ~2.5 h): *rollout start* is the first new pod,
*rollout end* is the old ReplicaSet reaching 0, and everything in between is a canary window
where both versions serve traffic (use the per-ReplicaSet split in step 4). From that produce:

- **running tag** and **previous tag**, **rollout start** (first new-tag pod scheduled) and
  **rollout end** (old ReplicaSet scaled to 0 and all current pods on the new tag)
- whether the rollout is **still in progress** or was **paused/aborted** (two ReplicaSets live
  with no scaling for a long time) — say so and treat results as canary-only
- **the newest git tag** (`git tag --sort=-v:refname | head -1`). If it is newer than the
  running tag, report `vX tagged <date> but NOT deployed; running vY` and monitor the *running*
  tag. Never report a release healthy that isn't deployed.
- other deployables moved by the same release (`dashboard`, `db-migrations` job): check their
  `Pulled`/`Scheduled` events and that the `db-migrations` pod completed. A failed or skipped
  migration is itself a finding.

An HPA `ScalingReplicaSet` on the same tag is scale-out, not a deploy (see `/monitor`
incident playbook).

## 2. Inventory the change set

```
git log --format='%h %s' <prev>..<tag>          # PR numbers are in the subjects: (#2831)
git diff --name-only <prev> <tag>
gh pr view <n> --repo scalekit-inc/scalekit --json title,body,files   # for the risky ones
```

Ignore pure noise when mapping (`api_collection/`, `devmock/`, tests, docs, `*.md`) but count
it. Flag separately: `db-migrations/` (schema), `proto/` and `pkg/grpc/` (public API surface —
derive the route `/scalekit.v1.<pkg>.<Service>/<Method>` from the changed service/method),
`go.mod` (dependency bumps), config/feature-flag files.

## 3. Map each change to features and routes

Use `/monitor`'s feature catalog for the routes and baselines. Path → feature:

| changed path | feature(s) to verify |
|---|---|
| `internal/oidc/`, `internal/token/`, `internal/session/`, `internal/cookie*` | `fsa`, `token`, `m2m` |
| `internal/sp/` | `sso`, `fsa` |
| `internal/passwordless/`, `internal/email/` | `passwordless` (and any email-sending path) |
| `internal/triggers/`, `servers/trigger_*` | `triggers` |
| `internal/webhook/`, `servers/webhook_server.go` | `webhooks` |
| `internal/tools/`, `service/tools.go`, `internal/connect/` | `tools`, `connected-accounts` |
| `service/mcp/`, `mcp/` | `mcp` |
| `internal/billing/`, `servers/billingevents_server.go` | `mgmt-api`, `pipelines` |
| `internal/rate/`, `internal/interceptors/`, `internal/middleware/`, `cmd/http.go`, `cmd/grpc.go`, `go.mod` | **cross-cutting → run the full `/monitor` quick sweep** |
| `deploy/overlays/<env>/<region>/…` (kustomization, `config.yaml`) | **config-only release** — no Go code changed. Read the diff and the commit/revert subject to see *what config* moved (e.g. `v0.1.158.2` reverted an EU CNAME for Scalekit social login → check social login / hosted-auth routes on EU hosts only). Scope verification to the region in the path (`eu`/`us`); `staging` overlay changes have no production effect |
| `db/`, `db-migrations/` | `mgmt-api` + the feature owning the table; check migration job |
| `servers/<x>.go` | `pipelines` (compare `jsonPayload.caller` counts for that file) |
| `service/<x>.go` (gRPC handlers) | the matching gRPC route + `mgmt-api` |

Anything that maps to no row is listed under **unmapped changes** in the report — do not drop
it silently. A change with no observable route (e.g. a script, a refactor) is `no runtime
effect expected`, said explicitly.

## 4. Measure before vs. after

Windows (all UTC): **after** = rollout end → now; **before** = an equal-length window ending at
rollout start; **control** = the same clock window the previous day (absorbs diurnal traffic).
Require the *after* window to be ≥ 15 min and ≥ ~100 requests on a route before judging it;
recommend ≥ 30 min and rechecking after a peak hour. Shorter → `unverified`, not `ok`.

**Split by region.** The Monitoring `request_count` metric accepts
`resource.labels.backend_target_name` / `forwarding_rule_name` in `groupByFields`; the US and EU
gateways have different frontend IPs, and LB log entries carry `serverIp`/host, so group before
and after per region and compare each against *its own* rollout window. A region that did not
roll out is a free control group. Redis is per region too (`sk-redis-434e` us-west2,
`sk-redis-b2cd` europe-west3).

For each affected route (LB sampler from `/monitor`, ≤ 20-min pulls, mask IDs): count,
2xx/3xx/4xx/5xx, p95. Judge with the feature's own rules — remember 4xx is normal on token
routes, so use the 5xx rate and the 4xx *share shift* there.

Pod logs, base filter from `/monitor` step 3:

- **per-ReplicaSet split during rollout**: group ERROR/WARNING counts by the pod-name hash
  (`authentication-<hash>-…`). New-hash pods erroring more than old-hash pods in the same
  minute is the cleanest release-caused signal (old pods are the live control).
- **new error signatures**: normalize `jsonPayload.message`/`error` (strip IDs), then list
  signatures present *after* but absent in *before* and *control*, with counts and `caller`
  (`file.go:line`). Cross-check the caller file against the diff — a new error from a file the
  release touched is strong evidence.
- ignore known noise (`/monitor` catalog: trigger rate-limit pair, Svix `connection refused`,
  cookie decode errors) unless its rate changed.

Then run `/monitor` **step 6** (LB totals, Redis `usage_ratio`/`evicted_keys`/clients, scaling
events) over the same windows to separate *release* from *load or infra*. If 5xx rose but Redis
was ≥ 0.9 or an HPA scale-out/Redis admin action coincides, attribute to infra (see the
2026-10-26 playbook: that outage had no release at all) and say so.

## 5. Judge

Per change (a PR, or a cluster of files):

| status | meaning |
|---|---|
| `ok` | route has enough traffic; 5xx not above before/control; p95 ≤ ~1.25× before; no new signatures from touched files |
| `regression` | 5xx rate up (proposed: > max(2× before, before + 0.5 pts) with ≥ 20 errors), or p95 > ~1.5×, or new error signature from a touched file, or new-RS pods worse than old-RS pods |
| `infra-confounded` | worse, but Redis/scaling/Redis-admin signal explains it better than the diff |
| `unverified` | too little traffic or too short a window to tell |
| `no runtime effect` / `unmapped` | stated explicitly |

Overall verdict: `healthy` only if every mapped change is `ok` **and** coverage is stated;
`regression suspected` if any is `regression`; else `inconclusive`.

## 6. Report

```
Release: <prev> → <tag>   Env: <env>   Project: <project>
Rollout: start <time>  end <time>  state <complete|in progress|paused>   Newest git tag: <tag> (deployed|NOT deployed)
Migrations: <db-migrations job completed|failed|none>
Windows: after <t0>–now (<n> min)   before <t> (<n> min)   control <t> (yesterday)

Change                         Feature(s)        Route(s) checked      5xx before→after  p95 before→after   Status
#2831 fix(email) template vars passwordless      /api/v1/passwordless/…  0 → 0            0.16 → 0.17 s      ok
…

New error signatures (after only):  <count>  <caller> <short message, no secrets>
Old-RS vs new-RS errors/min:        <n> vs <n>
Infra: Redis peak <ratio>, evictions <n>, scaling <events>

Coverage: <k> of <n> changes verified by live traffic; <u> unverified (<why>); <m> unmapped; <z> no runtime effect
Verdict: <healthy | regression suspected | inconclusive>
```

State the coverage line every time. Stop once reported; hand the verdict to the developer.

## What this cannot see

Say these in the report when relevant; don't imply certainty past them:

- **Silent or fail-open behaviour** (200 with wrong data; the webhook rate limiter failing
  open) — LB codes and error logs won't show it.
- **Code behind feature flags** (`flagd` runs as a sidecar): a flag flip changes behaviour with
  no deploy and unexercised new code won't show until the flag is on.
- **Time-delayed effects** (cache expiry, cron, token TTLs) beyond the observed window.
- **Frontend**: `scalekit-web-ui` ships its own version (assets served under `/v1/v0.1.x.y/`),
  separate from the backend tag; this skill covers the backend release only.
- **Low-traffic routes**: reported `unverified`, never `ok`.
