import test from "node:test";
import assert from "node:assert/strict";
import { buildGetArgs, buildLogsArgs, buildTopArgs } from "./kube.js";

const prd = { context: "prd-us" };

test("get builds a read-only fully-qualified query", () => {
  const a = buildGetArgs({ ...prd, resource: "rollouts", name: "authentication" });
  assert.deepEqual(a.slice(0, 6), ["--context", "prd-us", "--namespace", "scalekit", "--request-timeout=20s", "get"]);
  assert.equal(a[6], "rollouts.argoproj.io");
  assert.ok(a.some((x) => x.startsWith("custom-columns=") && x.includes("IMAGES")));
});

test("events accept warning and involvedObject filters, other resources reject them", () => {
  const a = buildGetArgs({ ...prd, resource: "events", warningsOnly: true, involvedObject: "authentication-69b9698b5d-hhxbp" });
  assert.ok(a.includes("--field-selector=type=Warning,involvedObject.name=authentication-69b9698b5d-hhxbp"));
  assert.ok(a.includes("--sort-by=.lastTimestamp"));
  assert.throws(() => buildGetArgs({ ...prd, resource: "pods", warningsOnly: true }));
});

test("only allowlisted contexts, namespaces and resources", () => {
  assert.throws(() => buildGetArgs({ context: "stg-us", resource: "pods" }), /KUBE_CONTEXTS/);
  assert.throws(() => buildGetArgs({ ...prd, namespace: "kube-system", resource: "pods" }), /KUBE_NAMESPACES/);
  assert.throws(() => buildGetArgs({ ...prd, resource: "secrets" as never }), /resource must be one of/);
});

test("rejects flag-like or malformed names and selectors", () => {
  assert.throws(() => buildGetArgs({ ...prd, resource: "pods", name: "--all-namespaces" }));
  assert.throws(() => buildGetArgs({ ...prd, resource: "pods", name: "a; rm -rf /" }));
  assert.throws(() => buildGetArgs({ ...prd, resource: "pods", selector: "-A" }));
  assert.throws(() => buildTopArgs({ ...prd, selector: "app=x --all-namespaces\n" }));
});

test("logs clamps tail and caps the window at 1h", () => {
  const a = buildLogsArgs({ ...prd, pod: "authentication-abc", container: "scalekit", since: "30m", tail: 99999 });
  assert.ok(a.includes("--tail=200") && a.includes("--since=30m") && a.includes("logs"));
  assert.throws(() => buildLogsArgs({ ...prd, pod: "p", container: "c", since: "2h" }), /max 1h/);
  assert.throws(() => buildLogsArgs({ ...prd, pod: "p", container: "c", since: "15m --follow" }));
  assert.throws(() => buildLogsArgs({ ...prd, pod: "--previous", container: "c" }));
});

test("top is pods only", () => {
  assert.deepEqual(buildTopArgs(prd).slice(-2), ["top", "pods"]);
});
