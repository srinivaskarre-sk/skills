import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateSchema, type Schema } from "./query.js";

const schema: Schema = JSON.parse(readFileSync(resolve(process.cwd(), "tables.json"), "utf8")).tables;

test("tables.json passes schema validation and covers the expected tables", () => {
  validateSchema(schema);
  for (const t of ["organizations", "users", "user_profiles", "memberships", "invites", "links", "environment_settings", "connections", "environments"]) {
    assert.ok(schema[t], t);
  }
});

test("every tenant table is forced to an environment scope", () => {
  for (const [t, c] of Object.entries(schema)) if (t !== "environments") assert.equal(c.scopeColumn, "environment_id", t);
});

test("secret, token and free-form columns are never exposed", () => {
  const forbidden = ["key_id", "key_hash", "key_ciphertext", "settings", "metadata", "custom_attributes", "raw_attributes", "verification_details", "txt_record_secret", "context", "flags"];
  for (const [t, c] of Object.entries(schema)) for (const col of c.columns) assert.ok(!forbidden.includes(col), `${t}.${col}`);
});

test("no column that the tables do not have (they carry updated_at only)", () => {
  for (const [t, c] of Object.entries(schema)) {
    assert.ok(!c.columns.includes("created_at"), `${t}.created_at`);
    assert.ok(!c.columns.includes("display_name"), `${t}.display_name`);
  }
});
