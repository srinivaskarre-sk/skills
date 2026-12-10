import test from "node:test";
import assert from "node:assert/strict";
import { LARGE_TABLE_MAX_LIMIT, LARGE_TABLE_MAX_OFFSET, LARGE_TABLES, buildSelect, validateSchema, type Schema } from "./query.js";

const schema: Schema = {
  environments: { columns: ["id", "env_type", "domain"] },
  organizations: { columns: ["id", "environment_id", "display_name"], scopeColumn: "environment_id" },
};
validateSchema(schema);

test("builds parameterized select with quoted identifiers", () => {
  const q = buildSelect(schema, {
    table: "environments",
    columns: ["id", "domain"],
    where: { and: [{ column: "env_type", op: "eq", value: "PROD" }, { column: "id", op: "in", value: [1, 2] }] },
    orderBy: [{ column: "id", direction: "desc" }],
    limit: 10,
  });
  assert.equal(q.text, 'SELECT "id", "domain" FROM "environments" WHERE ("env_type" = $1 AND "id" IN ($2, $3)) ORDER BY "id" DESC LIMIT 11');
  assert.deepEqual(q.values, ["PROD", 1, 2]);
});

test("injection in values never reaches SQL text", () => {
  const evil = "'; DROP TABLE environments; --";
  const q = buildSelect(schema, { table: "environments", columns: ["id"], where: { column: "domain", op: "like", value: evil } });
  assert.ok(!q.text.includes("DROP"));
  assert.deepEqual(q.values, [evil]);
});

test("injection in identifiers is rejected", () => {
  assert.throws(() => buildSelect(schema, { table: 'environments"; DROP TABLE x;--', columns: ["id"] }), /table not allowed/);
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id, (select 1)"] }), /column not allowed/);
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["*"] }), /column not allowed/);
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], orderBy: [{ column: "id; --" }] }), /column not allowed/);
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], where: { column: "id", op: "= 1 OR 1=1 --" as never, value: 1 } }), /operator not allowed/);
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], orderBy: [{ column: "id", direction: "asc; x" as never }] }), /invalid direction/);
});

test("prototype keys are not tables or columns", () => {
  assert.throws(() => buildSelect(schema, { table: "constructor", columns: ["id"] }), /table not allowed/);
  assert.throws(() => buildSelect(schema, { table: "__proto__", columns: ["id"] }), /table not allowed/);
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["__proto__"] }), /column not allowed/);
});

test("scoped tables force environmentId as a bound parameter", () => {
  assert.throws(() => buildSelect(schema, { table: "organizations", columns: ["id"] }), /environmentId is required/);
  const q = buildSelect(schema, { table: "organizations", columns: ["id"], environmentId: 42, where: { or: [{ column: "id", op: "eq", value: "a" }] } });
  assert.equal(q.text, 'SELECT "id" FROM "organizations" WHERE "environment_id" = $1 AND ("id" = $2) LIMIT 101');
  assert.deepEqual(q.values, ["42", "a"]);
});

test("an OR filter cannot escape the scope clause", () => {
  const q = buildSelect(schema, { table: "organizations", columns: ["id"], environmentId: "e1", where: { or: [{ column: "id", op: "eq", value: "x" }, { column: "id", op: "is_not_null" }] } });
  assert.match(q.text, /WHERE "environment_id" = \$1 AND \(/);
});

test("limits, offsets, depth, counts and null handling", () => {
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], limit: 501 }));
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], limit: "5; x" as never }));
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], offset: -1 }));
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], where: { column: "id", op: "eq", value: null } }), /is_null/);
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], where: { column: "id", op: "eq", value: { a: 1 } as never } }), /single value|string, number/);
  let deep: any = { column: "id", op: "is_not_null" };
  for (let i = 0; i < 6; i++) deep = { and: [deep] };
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], where: deep }), /deeper/);
  const many = { and: Array.from({ length: 21 }, () => ({ column: "id", op: "is_not_null" as const })) };
  assert.throws(() => buildSelect(schema, { table: "environments", columns: ["id"], where: many }), /conditions/);
});

test("schema validation rejects bad config", () => {
  assert.throws(() => validateSchema({ 'x"y': { columns: ["a"] } }));
  assert.throws(() => validateSchema({ t: { columns: ["a b"] } }));
  assert.throws(() => validateSchema({ t: { columns: ["a"], scopeColumn: "b" } }));
});

test("large activity tables get a smaller default and max limit and a shallow offset", () => {
  for (const t of LARGE_TABLES) {
    const s: Schema = { [t]: { columns: ["id", "environment_id"], scopeColumn: "environment_id" } };
    const base = { table: t, columns: ["id"], environmentId: "env_1" };
    assert.match(buildSelect(s, base).text, new RegExp(`LIMIT ${LARGE_TABLE_MAX_LIMIT + 1}$`));
    assert.match(buildSelect(s, { ...base, limit: LARGE_TABLE_MAX_LIMIT }).text, new RegExp(`LIMIT ${LARGE_TABLE_MAX_LIMIT + 1}$`));
    assert.throws(() => buildSelect(s, { ...base, limit: LARGE_TABLE_MAX_LIMIT + 1 }), /limit must be an integer 1-50/);
    assert.throws(() => buildSelect(s, { ...base, offset: LARGE_TABLE_MAX_OFFSET + 1 }), /offset must be an integer 0-1000/);
  }
  // Other tables keep the normal caps.
  assert.match(buildSelect(schema, { table: "environments", columns: ["id"], limit: 500 }).text, /LIMIT 501$/);
});
