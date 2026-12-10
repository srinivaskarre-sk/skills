// Checks a client-written SQL statement before raw_sql runs it. The database enforces read-only
// (BEGIN READ ONLY, always rolled back); this module enforces the rest:
//   - exactly one statement, starting with SELECT / WITH / VALUES / TABLE / SHOW / EXPLAIN
//   - never names a blocked table (events, auth_logs, tool_call_logs), in any position
//   - no CockroachDB numeric table reference ([123 AS t]) that could reach a table by id
//   - no crdb_internal.* function (e.g. crdb_internal.scan reads raw KV, bypassing table names)
//   - no session-changing or sequence functions (set_config would leak into pooled connections)
// The lexer understands comments, string literals, quoted identifiers and dollar quotes, so a
// table name can't be hidden from the check while staying visible to the database. Anything it
// can't classify with certainty (unterminated literals, U&"..." escapes, backslashes in b''/x'')
// is rejected rather than guessed.

export const BLOCKED_TABLES: readonly string[] = ["events", "auth_logs", "tool_call_logs"];
export const MAX_SQL_LENGTH = 20_000;
export const RAW_DEFAULT_LIMIT = 100;
export const RAW_MAX_LIMIT = 500;

const ALLOWED_FIRST = new Set(["select", "with", "values", "table", "show", "explain"]);
const BLOCKED_FUNCTIONS = new Set(["set_config", "setval", "nextval", "pg_sleep"]);

type Kind = "ident" | "qident" | "num" | "semi" | "op";
interface Tok {
  kind: Kind;
  v: string;
  /** Offset of the token's first character in the original text. */
  pos: number;
}

const isIdentStart = (c: string) => /[A-Za-z_]/.test(c) || c.charCodeAt(0) >= 0x80;
const isIdentPart = (c: string) => /[A-Za-z0-9_$]/.test(c) || c.charCodeAt(0) >= 0x80;

/** Tokenizes SQL, dropping comments and literals. Throws on anything ambiguous. */
export function lex(sql: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const n = sql.length;

  const readQuoted = (quote: string, backslashEscapes: boolean, rejectBackslash: boolean): string => {
    // sql[i] is the opening quote.
    let out = "";
    i++;
    for (;;) {
      if (i >= n) throw new Error("unterminated quoted literal");
      const c = sql[i]!;
      if (c === "\\" && rejectBackslash) throw new Error("backslashes are not allowed in b'' / x'' literals");
      if (c === "\\" && backslashEscapes) {
        i += 2;
        continue;
      }
      if (c === quote) {
        if (sql[i + 1] === quote) {
          out += quote;
          i += 2;
          continue;
        }
        i++;
        return out;
      }
      out += c;
      i++;
    }
  };

  while (i < n) {
    const c = sql[i]!;
    const pos = i;
    if (/\s/.test(c)) {
      i++;
    } else if (c === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
    } else if (c === "/" && sql[i + 1] === "*") {
      // Postgres block comments nest.
      let depth = 1;
      i += 2;
      while (depth > 0) {
        if (i >= n) throw new Error("unterminated comment");
        if (sql[i] === "/" && sql[i + 1] === "*") (depth++, (i += 2));
        else if (sql[i] === "*" && sql[i + 1] === "/") (depth--, (i += 2));
        else i++;
      }
    } else if (c === "'") {
      readQuoted("'", false, false);
    } else if (c === '"') {
      toks.push({ kind: "qident", v: readQuoted('"', false, false).toLowerCase(), pos });
    } else if (c === "$" && /[0-9]/.test(sql[i + 1] ?? "")) {
      i++;
      while (i < n && /[0-9]/.test(sql[i]!)) i++;
      toks.push({ kind: "op", v: "$n", pos });
    } else if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (!m) throw new Error("unexpected $");
      const tag = m[0];
      const end = sql.indexOf(tag, i + tag.length);
      if (end < 0) throw new Error("unterminated dollar-quoted literal");
      i = end + tag.length;
    } else if (isIdentStart(c)) {
      const start = i;
      while (i < n && isIdentPart(sql[i]!)) i++;
      const word = sql.slice(start, i).toLowerCase();
      if (sql[i] === "'" && ["e", "b", "x", "n"].includes(word)) {
        // Prefixed string literal: E'..' processes backslash escapes; reject backslashes in b''/x''
        // instead of guessing how the server reads them.
        readQuoted("'", word === "e", word === "b" || word === "x");
      } else if (word === "u" && sql[i] === "&") {
        throw new Error('U&"..." / U&\'...\' escapes are not allowed');
      } else {
        toks.push({ kind: "ident", v: word, pos });
      }
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(sql[i + 1] ?? ""))) {
      const start = i;
      while (i < n && /[0-9A-Za-z_.]/.test(sql[i]!)) i++;
      toks.push({ kind: "num", v: sql.slice(start, i), pos });
    } else if (c === ";") {
      toks.push({ kind: "semi", v: ";", pos });
      i++;
    } else {
      toks.push({ kind: "op", v: c, pos });
      i++;
    }
  }
  return toks;
}

export type StatementKind = "query" | "show";

export interface CheckedSql {
  /** The statement without trailing semicolons. */
  body: string;
  kind: StatementKind;
}

/** Validates a raw statement; throws with the reason if it must not run. */
export function checkRawSql(sql: string): CheckedSql {
  if (typeof sql !== "string" || !sql.trim()) throw new Error("sql is empty");
  if (sql.length > MAX_SQL_LENGTH) throw new Error(`sql longer than ${MAX_SQL_LENGTH} characters`);
  const toks = lex(sql);

  // Trailing semicolons are fine; any other one means a second statement.
  let end = toks.length;
  while (end > 0 && toks[end - 1]!.kind === "semi") end--;
  if (toks.slice(0, end).some((t) => t.kind === "semi")) throw new Error("only one statement per call");
  if (end === 0) throw new Error("sql is empty");

  const first = toks[0]!;
  if (first.kind !== "ident" || !ALLOWED_FIRST.has(first.v)) {
    throw new Error(`statement must start with one of: ${[...ALLOWED_FIRST].join(", ")}`);
  }

  let depth = 0;
  for (let k = 0; k < end; k++) {
    const t = toks[k]!;
    const next = toks[k + 1];
    if (t.kind === "op" && t.v === "(") depth++;
    if (t.kind === "op" && t.v === ")" && --depth < 0) throw new Error("unbalanced parentheses");
    if ((t.kind === "ident" || t.kind === "qident") && BLOCKED_TABLES.includes(t.v)) {
      throw new Error(`table ${t.v} is not available through raw_sql (blocked: ${BLOCKED_TABLES.join(", ")}). ` +
        `The name is rejected anywhere in the statement, including as a column or alias.`);
    }
    if (t.kind === "op" && t.v === "[" && next?.kind === "num" && toks[k + 2]?.kind === "ident" && toks[k + 2]!.v === "as") {
      throw new Error("numeric table references ([<id> AS t]) are not allowed");
    }
    if (t.kind === "ident" && BLOCKED_FUNCTIONS.has(t.v) && next?.kind === "op" && next.v === "(") {
      throw new Error(`function ${t.v}() is not allowed`);
    }
    if ((t.kind === "ident" || t.kind === "qident") && t.v === "crdb_internal" && next?.v === "." &&
      toks[k + 3]?.kind === "op" && toks[k + 3]!.v === "(") {
      throw new Error("crdb_internal functions are not allowed (crdb_internal tables are)");
    }
    if (first.v === "explain" && t.kind === "ident" && t.v === "debug") throw new Error("EXPLAIN ... (DEBUG) is not allowed");
  }
  if (depth !== 0) throw new Error("unbalanced parentheses");

  // Cut the original text at the first trailing semicolon (a real token, so never inside a literal).
  const body = end < toks.length ? sql.slice(0, toks[end]!.pos) : sql;
  return { body, kind: first.v === "show" || first.v === "explain" ? "show" : "query" };
}

/**
 * Wraps the checked statement so the database itself stops at limit+1 rows. SELECT/WITH/VALUES/TABLE
 * go into a derived table; SHOW/EXPLAIN use CockroachDB's [ ... ] statement source.
 */
export function wrapWithLimit(checked: CheckedSql, limit: number): string {
  if (!Number.isInteger(limit) || limit < 1 || limit > RAW_MAX_LIMIT) throw new Error(`limit must be an integer 1-${RAW_MAX_LIMIT}`);
  // The newline ends any trailing `--` comment in the body before the closing bracket.
  const inner = checked.kind === "show" ? `[${checked.body}\n]` : `(${checked.body}\n)`;
  return `SELECT * FROM ${inner} AS raw_sql LIMIT ${limit + 1}`;
}
