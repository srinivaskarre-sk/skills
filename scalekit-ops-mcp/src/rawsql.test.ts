import test from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_TABLES, checkRawSql, wrapWithLimit } from "./rawsql.js";

const ok = (sql: string) => checkRawSql(sql);
const bad = (sql: string, re: RegExp) => assert.throws(() => checkRawSql(sql), re, sql);

test("plain reads pass and are wrapped with a database-side limit", () => {
  const c = ok("SELECT id, name FROM organizations WHERE environment_id = 'env_1' ORDER BY id;");
  assert.equal(c.body, "SELECT id, name FROM organizations WHERE environment_id = 'env_1' ORDER BY id");
  assert.equal(wrapWithLimit(c, 10), "SELECT * FROM (SELECT id, name FROM organizations WHERE environment_id = 'env_1' ORDER BY id\n) AS raw_sql LIMIT 11");
  assert.equal(ok("with x as (select 1) select * from x").kind, "query");
  assert.equal(wrapWithLimit(ok("SHOW TABLES"), 5), "SELECT * FROM [SHOW TABLES\n] AS raw_sql LIMIT 6");
  assert.equal(ok("EXPLAIN SELECT 1").kind, "show");
  // crdb_internal tables and shard columns are fine.
  ok("SELECT * FROM crdb_internal.cluster_queries");
  ok("SELECT crdb_internal_id_shard_16 FROM users");
  // A trailing line comment can't swallow the wrapper's closing bracket.
  assert.match(wrapWithLimit(ok("SELECT 1 -- done"), 1), /-- done\n\) AS raw_sql/);
});

test("blocked tables are rejected however they are spelled", () => {
  for (const t of BLOCKED_TABLES) {
    bad(`SELECT * FROM ${t}`, /not available through raw_sql/);
    bad(`select * from public.${t.toUpperCase()}`, /not available/);
    bad(`SELECT * FROM "${t}"`, /not available/);
    bad(`SELECT * FROM public."${t.toUpperCase()}"`, /not available/);
    bad(`SELECT * FROM users u JOIN ${t} e ON e.id = u.id`, /not available/);
    bad(`SELECT * FROM users WHERE id IN (SELECT id FROM ${t})`, /not available/);
    bad(`WITH x AS (SELECT * FROM ${t}) SELECT * FROM x`, /not available/);
    bad(`TABLE ${t}`, /not available/);
    bad(`SHOW CREATE TABLE ${t}`, /not available/);
    bad(`EXPLAIN SELECT * FROM ${t}`, /not available/);
    bad(`SELECT * FROM/**/${t}`, /not available/);
  }
});

test("names inside literals and comments are ignored, but literals can't hide a real reference", () => {
  ok("SELECT 'events', 'auth_logs' AS label -- events\n FROM users /* tool_call_logs */");
  ok("SELECT $$ events $$, $t$tool_call_logs$t$");
  ok("SELECT E'it\\'s events'");
  // Quote tricks that would end the literal earlier for the database than for a naive check.
  // '' is an escaped quote: this is one literal and names no table.
  ok("SELECT 'a'' FROM events --'");
  // In a plain string a backslash is literal, so the string ends at \' and events is a real reference.
  bad("SELECT 'a\\' FROM events --'", /not available/);
  bad("SELECT E'\\\\' FROM events --'", /not available/);
  bad("SELECT /* /* nested */ */ * FROM events", /not available/);
});

test("ambiguous or unterminated input is rejected", () => {
  bad("SELECT 'abc", /unterminated/);
  bad('SELECT "abc', /unterminated/);
  bad("SELECT /* x", /unterminated/);
  bad("SELECT $q$ x", /unterminated/);
  bad('SELECT * FROM U&"\\0065vents"', /U&/);
  bad("SELECT b'\\x41' ", /backslashes/);
});

test("one read statement only", () => {
  bad("SELECT 1; DELETE FROM users", /one statement/);
  bad("SELECT 1;;SELECT 2", /one statement/);
  for (const s of ["DELETE FROM users", "UPDATE users SET a=1", "INSERT INTO x VALUES (1)", "DROP TABLE users", "SET statement_timeout = 0", "BEGIN", "COMMIT", "DO $$ begin end $$", "COPY users TO STDOUT"]) {
    bad(s, /must start with/);
  }
  bad("", /empty/);
  bad(" ;; ", /empty/);
  bad("SELECT (1", /unbalanced/);
  bad("SELECT 1) FROM (SELECT 2", /unbalanced/);
  assert.equal(ok("SELECT 1 ;  ; ").body, "SELECT 1 ");
});

test("indirect access is rejected", () => {
  bad("SELECT * FROM [123 AS t]", /numeric table references/);
  bad("SELECT * FROM crdb_internal.scan('a', 'b')", /crdb_internal functions/);
  bad("SELECT set_config('statement_timeout', '0', false)", /set_config/);
  bad("SELECT pg_sleep(100)", /pg_sleep/);
  bad("SELECT nextval('s')", /nextval/);
  bad("EXPLAIN ANALYZE (DEBUG) SELECT 1", /DEBUG/);
  // Array subscripts are not table references.
  ok("SELECT ids[1] FROM users");
});

test("limit is validated", () => {
  assert.throws(() => wrapWithLimit(ok("SELECT 1"), 0), /limit/);
  assert.throws(() => wrapWithLimit(ok("SELECT 1"), 501), /limit/);
});
