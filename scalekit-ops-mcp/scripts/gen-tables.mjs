// Regenerates tables.json from information_schema on one cluster (metadata only, no row reads).
// Usage: node scripts/gen-tables.mjs [staging|prod-us|prod-eu]   (default: staging)
import { writeFileSync } from "node:fs";
import pg from "pg";
import { CLUSTERS, connectionString } from "../dist/db.js";

process.loadEnvFile(".env");
const cluster = process.argv[2] ?? "staging";
if (!(cluster in CLUSTERS)) throw new Error(`unknown cluster ${cluster}`);

// Columns never exposed: secrets, tokens, key material and free-form blobs.
const SENSITIVE = /(secret|token|password|passwd|hash|cipher|credential|private|_key$|^key$|^key_|salt|nonce|signature|cert|otp|pin_code|session_id|api_key|^settings$|metadata|attributes|details|^context$|^flags$|payload|^config$|dek|backup_codes|^data$|_data$|^phone_number$)/i;
const IDENT = /^[a-z_][a-z0-9_]*$/;

const client = new pg.Client({ connectionString: connectionString(cluster) });
await client.connect();
const { rows } = await client.query(
  `SELECT c.table_name, c.column_name FROM information_schema.columns c
   JOIN information_schema.tables t USING (table_schema, table_name)
   WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
   ORDER BY c.table_name, c.ordinal_position`,
);
await client.end();

const tables = {};
const skipped = [];
for (const { table_name: t, column_name: c } of rows) {
  if (!IDENT.test(t) || !IDENT.test(c)) {
    skipped.push(`${t}.${c}`);
    continue;
  }
  (tables[t] ??= { all: [] }).all.push(c);
}

const out = {};
const dropped = {};
const unscoped = [];
for (const [t, { all }] of Object.entries(tables).sort(([a], [b]) => a.localeCompare(b))) {
  const columns = all.filter((c) => !SENSITIVE.test(c));
  const drop = all.filter((c) => SENSITIVE.test(c));
  if (drop.length) dropped[t] = drop;
  if (columns.length === 0) continue;
  out[t] = { ...(all.includes("environment_id") ? { scopeColumn: "environment_id" } : {}), columns };
  if (!all.includes("environment_id")) unscoped.push(t);
}
writeFileSync("tables.json", JSON.stringify({ tables: out }, null, 2) + "\n");
console.log(`tables: ${Object.keys(out).length}, unscoped: ${unscoped.length}`);
console.log("unscoped:", unscoped.join(", "));
console.log("dropped columns:", JSON.stringify(dropped, null, 1));
if (skipped.length) console.log("skipped (bad identifiers):", skipped.join(", "));
