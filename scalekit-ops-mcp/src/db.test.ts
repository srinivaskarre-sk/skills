import test from "node:test";
import assert from "node:assert/strict";
import { configuredClusters, connectionString, execute } from "./db.js";

test("per-cluster credentials, missing ones are reported by name", () => {
  const env = { STAGING_DB_USER: "u", STAGING_DB_PASSWORD: "p@ss/w", STAGING_DB_HOST: "localhost:5433", PROD_EU_DATABASE_URL: "postgres://x@h/db" };
  assert.equal(connectionString("staging", env), "postgres://u:p%40ss%2Fw@localhost:5433/scalekit?sslmode=require&uselibpqcompat=true");
  assert.equal(connectionString("prod-eu", env), "postgres://x@h/db");
  assert.throws(() => connectionString("prod-us", env), /prod-us is not configured: PROD_US_DB_USER/);
  assert.deepEqual(configuredClusters(env), ["staging", "prod-eu"]);
});

test("unreachable db returns a cluster-tagged error without leaking the password", async () => {
  process.env.STAGING_DB_USER = "u";
  process.env.STAGING_DB_PASSWORD = "s3cret-pw";
  process.env.STAGING_DB_HOST = "127.0.0.1:1";
  process.env.STAGING_DB_PARAMS = "sslmode=disable";
  await assert.rejects(execute("staging", { text: 'SELECT 1 FROM "t" LIMIT 2', values: [], limit: 1 }), (e: Error) => {
    assert.match(e.message, /^\[staging\] database error/);
    assert.ok(!e.message.includes("s3cret-pw"));
    return true;
  });
});

test("sslmode=require gets libpq semantics, explicit settings are left alone", () => {
  const base = { STAGING_DB_USER: "u", STAGING_DB_PASSWORD: "p", STAGING_DB_HOST: "h" };
  assert.match(connectionString("staging", { ...base, STAGING_DB_PARAMS: "options=--cluster%3Dx&sslmode=require" }), /sslmode=require&uselibpqcompat=true$/);
  assert.match(connectionString("staging", { ...base, STAGING_DB_PARAMS: "sslmode=verify-full" }), /sslmode=verify-full$/);
});
