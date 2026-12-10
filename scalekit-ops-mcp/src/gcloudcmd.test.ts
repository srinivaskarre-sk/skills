import test from "node:test";
import assert from "node:assert/strict";
import { buildGcloudArgs, gcloudMode } from "./gcloudcmd.js";

test("passes args through verbatim and adds json format + quiet", () => {
  assert.deepEqual(buildGcloudArgs({ args: ["run", "services", "list"], project: "sk-prod-123" }, "readonly"), [
    "run", "services", "list", "--project=sk-prod-123", "--format=json", "--quiet",
  ]);
});

test("strips a leading gcloud and keeps an explicit format", () => {
  assert.deepEqual(buildGcloudArgs({ args: ["gcloud", "compute", "instances", "list", "--format=table(name)"] }, "readonly"), [
    "compute", "instances", "list", "--format=table(name)", "--quiet",
  ]);
});

test("readonly rejects mutations, all allows them", () => {
  const del = { args: ["compute", "instances", "delete", "vm-1", "--zone=us-central1-a"] };
  assert.throws(() => buildGcloudArgs(del, "readonly"), /readonly/);
  assert.ok(buildGcloudArgs(del, "all").includes("delete"));
  assert.ok(buildGcloudArgs({ args: ["redis", "instances", "describe", "cache", "--region=us-central1"] }, "readonly"));
});

test("credential/secret commands are blocked in every mode", () => {
  for (const args of [
    ["auth", "print-access-token"],
    ["secrets", "versions", "access", "latest", "--secret=db"],
    ["iam", "service-accounts", "keys", "create", "k.json"],
    ["config", "config-helper"],
    ["beta", "sql", "generate-login-token"],
  ]) {
    assert.throws(() => buildGcloudArgs({ args }, "all"), /blocked/, args.join(" "));
  }
});

test("identity / file-reading global flags are blocked", () => {
  assert.throws(() => buildGcloudArgs({ args: ["projects", "list", "--impersonate-service-account=x@y.iam.gserviceaccount.com"] }, "all"), /not allowed/);
  assert.throws(() => buildGcloudArgs({ args: ["projects", "list", "--flags-file", "/etc/passwd"] }, "all"), /not allowed/);
  assert.throws(() => buildGcloudArgs({ args: ["projects", "list", "--log-http"] }, "all"), /not allowed/);
});

test("rejects empty, flag-first, bad project and duplicate project", () => {
  assert.throws(() => buildGcloudArgs({ args: [] }, "all"));
  assert.throws(() => buildGcloudArgs({ args: ["--version"] }, "all"));
  assert.throws(() => buildGcloudArgs({ args: ["projects", "list"], project: "Bad Project;" }, "all"));
  assert.throws(() => buildGcloudArgs({ args: ["projects", "list", "--project=a-proj"], project: "b-proj1" }, "all"));
});

test("mode parsing", () => {
  assert.equal(gcloudMode({}), "readonly");
  assert.equal(gcloudMode({ GCLOUD_COMMANDS: "  " }), "readonly");
  assert.equal(gcloudMode({ GCLOUD_COMMANDS: "ALL" }), "all");
  assert.throws(() => gcloudMode({ GCLOUD_COMMANDS: "yes" }));
});
