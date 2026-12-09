import test from "node:test";
import assert from "node:assert/strict";
import { buildTraceFilter, buildGetRequest, buildListRequest, shapeTrace, shapeTraceSummary } from "./traces.js";

const NOW = Date.parse("2026-11-20T10:00:00Z");
const ID = "4c8d212f4c8d212f4c8d212f4c8d212f";

test("list defaults to last 1h, newest first", () => {
  const r = buildListRequest({ project: "my-proj-prod" }, NOW);
  assert.equal(r.path, "/v1/projects/my-proj-prod/traces");
  assert.equal(r.params.endTime, "2026-11-20T10:00:00.000Z");
  assert.equal(r.params.startTime, "2026-11-20T09:00:00.000Z");
  assert.equal(r.params.orderBy, "start desc");
  assert.equal(r.params.pageSize, "20");
});

test("list caps page size and passes filter", () => {
  const r = buildListRequest({ project: "my-proj-prod", limit: 9999, filter: "+root:/oauth/token latency:1s" }, NOW);
  assert.equal(r.params.pageSize, "100");
  assert.equal(r.params.filter, "+root:/oauth/token latency:1s");
});

test("rejects bad project, trace id and windows", () => {
  assert.throws(() => buildListRequest({ project: "x; rm -rf /" }, NOW));
  assert.throws(() => buildListRequest({ project: "my-proj-prod", lookback: "30d" }, NOW));
  assert.throws(() => buildListRequest({ project: "my-proj-prod", startTime: "2026-11-20T09:00:00Z", lookback: "1h" }, NOW));
  assert.throws(() => buildListRequest({ project: "my-proj-prod", startTime: "2026-11-20T11:00:00Z", endTime: "2026-11-20T10:00:00Z" }));
  assert.throws(() => buildGetRequest("my-proj-prod", "../../etc"));
  assert.equal(buildGetRequest("my-proj-prod", ID).path, `/v1/projects/my-proj-prod/traces/${ID}`);
});

test("shapes summaries and full traces", () => {
  const spans = [
    { spanId: "2", parentSpanId: "1", name: "db", startTime: "2026-11-20T10:00:00.100Z", endTime: "2026-11-20T10:00:00.300Z" },
    { spanId: "1", name: "/oauth/token", startTime: "2026-11-20T10:00:00.000Z", endTime: "2026-11-20T10:00:00.500Z" },
  ];
  const t = { traceId: ID, projectId: "p", spans };
  assert.equal(shapeTraceSummary(t).rootSpan?.durationMs, 500);
  const full = shapeTrace(t);
  assert.deepEqual(full.spans.map((s) => s.spanId), ["1", "2"]);
  assert.equal(full.spans[1].durationMs, 200);
  assert.equal(full.truncated, false);
});

test("structured filters compose into Cloud Trace syntax", () => {
  assert.equal(buildTraceFilter({ project: "p" }), undefined);
  assert.equal(
    buildTraceFilter({ project: "p", rootSpan: "/oauth/token", method: "post", minLatency: "2s", httpStatus: 500, labels: { "/http/host": "a.b" } }),
    "+root:/oauth/token +method:POST latency:2s /http/host:a.b /http/status_code:500",
  );
  assert.equal(buildTraceFilter({ project: "p", spanName: "grpc.Sent", prefix: true, filter: "url:/x" }), "span:grpc.Sent url:/x");
});

test("structured filter values cannot inject extra terms", () => {
  assert.throws(() => buildTraceFilter({ project: "p", rootSpan: "a latency:1s" }));
  assert.throws(() => buildTraceFilter({ project: "p", url: 'x" OR "y' }));
  assert.throws(() => buildTraceFilter({ project: "p", minLatency: "1h" }));
  assert.throws(() => buildTraceFilter({ project: "p", labels: { "a b": "c" } }));
});
