// Builds a parameterized, SELECT-only statement from a structured request. Nothing from the
// client is ever concatenated into SQL as a value: table and column names are resolved against
// the allowlist (so only config-supplied identifiers reach the SQL text), and every value is a
// bind parameter.

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 500;
export const MAX_OFFSET = 100_000;
export const MAX_CONDITIONS = 20;
export const MAX_DEPTH = 4;
export const MAX_IN_VALUES = 100;

// Very large per-request activity tables. Queryable, but with a much smaller page and shallow
// offset so one call cannot scan or return a huge slice. Applied here, not in tables.json, so
// regenerating or overriding the schema file cannot lift it.
export const LARGE_TABLES: readonly string[] = ["events", "auth_logs", "tool_call_logs"];
export const LARGE_TABLE_MAX_LIMIT = 50;
export const LARGE_TABLE_MAX_OFFSET = 1_000;

export interface TableConfig {
  columns: string[];
  /** If set, every query is forced to `scopeColumn = <environmentId>` (the tenant boundary). */
  scopeColumn?: string;
}
export type Schema = Record<string, TableConfig>;

export type Scalar = string | number | boolean | null;
export const OPS = ["eq", "ne", "lt", "lte", "gt", "gte", "in", "like", "ilike", "is_null", "is_not_null"] as const;
export type Op = (typeof OPS)[number];

export type Filter =
  | { column: string; op: Op; value?: Scalar | Scalar[] }
  | { and: Filter[] }
  | { or: Filter[] };

export interface QueryRequest {
  table: string;
  columns: string[];
  environmentId?: string | number;
  where?: Filter;
  orderBy?: { column: string; direction?: "asc" | "desc" }[];
  limit?: number;
  offset?: number;
}

export interface BuiltQuery {
  text: string;
  values: Scalar[];
  limit: number;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
const SQL_OPS: Record<string, string> = { eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=", like: "LIKE", ilike: "ILIKE" };

// Own-property lookup: "constructor" or "__proto__" must never resolve to a table or column.
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const quote = (id: string) => `"${id}"`;

/** Validates the schema config itself at startup so a bad tables.json fails before serving. */
export function validateSchema(schema: Schema): void {
  const names = Object.keys(schema);
  if (names.length === 0) throw new Error("schema has no tables");
  for (const [t, cfg] of Object.entries(schema)) {
    if (!IDENT.test(t)) throw new Error(`invalid table name in schema: ${t}`);
    if (!Array.isArray(cfg.columns) || cfg.columns.length === 0) throw new Error(`table ${t} has no columns`);
    for (const c of cfg.columns) if (!IDENT.test(c)) throw new Error(`invalid column ${t}.${c}`);
    if (cfg.scopeColumn !== undefined && !cfg.columns.includes(cfg.scopeColumn)) {
      throw new Error(`scopeColumn ${t}.${cfg.scopeColumn} must be in columns`);
    }
  }
}

export function buildSelect(schema: Schema, req: QueryRequest): BuiltQuery {
  if (typeof req.table !== "string" || !has(schema, req.table)) throw new Error(`table not allowed: ${String(req.table)}`);
  const cfg = schema[req.table]!;
  const col = (name: unknown): string => {
    if (typeof name !== "string" || !cfg.columns.includes(name)) throw new Error(`column not allowed on ${req.table}: ${String(name)}`);
    return quote(name);
  };

  if (!Array.isArray(req.columns) || req.columns.length === 0) throw new Error("columns must be a non-empty list (no *)");
  const select = [...new Set(req.columns)].map(col).join(", ");

  const values: Scalar[] = [];
  const bind = (v: Scalar): string => {
    if (v !== null && !["string", "number", "boolean"].includes(typeof v)) throw new Error("filter values must be string, number, boolean or null");
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error("filter numbers must be finite");
    values.push(v);
    return `$${values.length}`;
  };

  const clauses: string[] = [];
  if (cfg.scopeColumn) {
    if (req.environmentId === undefined || req.environmentId === "") throw new Error(`environmentId is required for table ${req.table}`);
    clauses.push(`${quote(cfg.scopeColumn)} = ${bind(String(req.environmentId))}`);
  }

  let conditions = 0;
  const walk = (f: Filter, depth: number): string => {
    if (depth > MAX_DEPTH) throw new Error(`filter nested deeper than ${MAX_DEPTH}`);
    if (typeof f !== "object" || f === null) throw new Error("invalid filter");
    if ("and" in f || "or" in f) {
      const [key, list] = "and" in f ? (["AND", f.and] as const) : (["OR", (f as { or: Filter[] }).or] as const);
      if (!Array.isArray(list) || list.length === 0) throw new Error("and/or needs a non-empty list");
      return `(${list.map((c) => walk(c, depth + 1)).join(` ${key} `)})`;
    }
    if (++conditions > MAX_CONDITIONS) throw new Error(`more than ${MAX_CONDITIONS} conditions`);
    const c = col(f.column);
    if (!(OPS as readonly string[]).includes(f.op)) throw new Error(`operator not allowed: ${String(f.op)}`);
    switch (f.op) {
      case "is_null":
        return `${c} IS NULL`;
      case "is_not_null":
        return `${c} IS NOT NULL`;
      case "in": {
        if (!Array.isArray(f.value) || f.value.length === 0 || f.value.length > MAX_IN_VALUES) throw new Error(`in needs 1-${MAX_IN_VALUES} values`);
        return `${c} IN (${f.value.map(bind).join(", ")})`;
      }
      case "like":
      case "ilike":
        if (typeof f.value !== "string") throw new Error(`${f.op} needs a string value`);
        return `${c} ${SQL_OPS[f.op]} ${bind(f.value)}`;
      default: {
        if (Array.isArray(f.value) || f.value === undefined) throw new Error(`${f.op} needs a single value`);
        // `= NULL` is never true; make callers say what they mean.
        if (f.value === null) throw new Error(`use is_null/is_not_null to compare with null`);
        return `${c} ${SQL_OPS[f.op]} ${bind(f.value)}`;
      }
    }
  };
  if (req.where) clauses.push(walk(req.where, 1));

  const order = (req.orderBy ?? []).map((o) => {
    const dir = o.direction ?? "asc";
    if (dir !== "asc" && dir !== "desc") throw new Error(`invalid direction: ${String(dir)}`);
    return `${col(o.column)} ${dir.toUpperCase()}`;
  });

  const large = LARGE_TABLES.includes(req.table);
  const maxLimit = large ? LARGE_TABLE_MAX_LIMIT : MAX_LIMIT;
  const maxOffset = large ? LARGE_TABLE_MAX_OFFSET : MAX_OFFSET;
  const limit = req.limit ?? Math.min(DEFAULT_LIMIT, maxLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) throw new Error(`limit must be an integer 1-${maxLimit} for ${req.table}`);
  const offset = req.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0 || offset > maxOffset) throw new Error(`offset must be an integer 0-${maxOffset} for ${req.table}`);

  // limit/offset are validated integers, so inlining them is safe. Fetch limit+1 to detect truncation.
  let text = `SELECT ${select} FROM ${quote(req.table)}`;
  if (clauses.length) text += ` WHERE ${clauses.join(" AND ")}`;
  if (order.length) text += ` ORDER BY ${order.join(", ")}`;
  text += ` LIMIT ${limit + 1}`;
  if (offset) text += ` OFFSET ${offset}`;
  return { text, values, limit };
}
