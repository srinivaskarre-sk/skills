import test from "node:test";
import assert from "node:assert/strict";
import { buildPromRequest, compileNameRegex, parseDuration, shapePolicy, shapePromResult, MAX_POINTS_PER_SERIES } from "./metrics.js";

const NOW = 1_800_000_000;

test("range query defaults to last 1h with ~240 points", () => {
  const r = buildPromRequest({ project: "my-proj-prod", query: "up" }, NOW);
  assert.match(r.path, /\/v1\/projects\/my-proj-prod\/location\/global\/prometheus\/api\/v1\/query_range$/);
  assert.equal(r.params.start, String(NOW - 3600));
  assert.equal(r.params.end, String(NOW));
  assert.equal(r.params.step, "60s");
});

test("step is raised so no series exceeds the point cap", () => {
  const r = buildPromRequest({ project: "my-proj-prod", query: "up", lookback: "7d", step: "30s" }, NOW);
  assert.ok(r.stepRaised);
  assert.ok((7 * 86_400) / r.stepSeconds! <= MAX_POINTS_PER_SERIES);
});

test("instant query and explicit window", () => {
  const i = buildPromRequest({ project: "my-proj-prod", query: "up", instant: true, time: "2026-10-29T07:00:00Z" });
  assert.match(i.path, /\/query$/);
  assert.equal(i.params.time, String(Date.parse("2026-10-29T07:00:00Z") / 1000));
  const r = buildPromRequest({ project: "my-proj-prod", query: "up", start: "2026-10-29T05:00:00Z", end: "2026-10-29T07:00:00Z", step: "2m" });
  assert.equal(r.params.step, "120s");
});

test("rejects bad project, durations, windows and regexes", () => {
  assert.throws(() => buildPromRequest({ project: "x; rm -rf /", query: "up" }));
  assert.throws(() => buildPromRequest({ project: "my-proj-prod", query: " " }));
  assert.throws(() => buildPromRequest({ project: "my-proj-prod", query: "up", lookback: "15d" }, NOW));
  assert.throws(() => buildPromRequest({ project: "my-proj-prod", query: "up", start: "2026-10-29T05:00:00Z", lookback: "1h" }));
  assert.throws(() => buildPromRequest({ project: "my-proj-prod", query: "up", start: "2026-10-29T07:00:00Z", end: "2026-10-29T05:00:00Z" }));
  assert.throws(() => parseDuration("step", "1h --x"));
  assert.throws(() => compileNameRegex("("));
});

test("shapes matrix results with min/max/last", () => {
  const s = shapePromResult({ resultType: "matrix", result: [{ metric: { a: "1" }, values: [[NOW, "3"], [NOW + 60, "7"], [NOW + 120, "5"]] }] });
  assert.equal(s.seriesCount, 1);
  assert.deepEqual([s.series[0].min, s.series[0].max, s.series[0].last], [3, 7, 5]);
  assert.equal(s.series[0].points[0][0], new Date(NOW * 1000).toISOString());
});

test("shapes alert policies across condition kinds", () => {
  const p = shapePolicy({
    name: "projects/p/alertPolicies/123",
    displayName: "CockroachDB SQL connections > 100",
    conditions: [{ displayName: "c", conditionPrometheusQueryLanguage: { query: "sum(x) > 100", duration: "30s" } }],
  });
  assert.equal(p.id, "123");
  assert.equal(p.enabled, true);
  assert.deepEqual(p.conditions[0], { name: "c", kind: "PrometheusQueryLanguage", query: "sum(x) > 100", duration: "30s", threshold: undefined, comparison: undefined });
});
