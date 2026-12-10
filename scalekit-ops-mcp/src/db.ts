import pg from "pg";
import type { BuiltQuery } from "./query.js";

export const STATEMENT_TIMEOUT_MS = Number(process.env.STATEMENT_TIMEOUT_MS ?? 10_000);
export const CONNECT_TIMEOUT_MS = Number(process.env.CONNECT_TIMEOUT_MS ?? 5_000);

/** Cluster name -> env var prefix. Each cluster has its own credentials in .env. */
export const CLUSTERS = { staging: "STAGING_", "prod-us": "PROD_US_", "prod-eu": "PROD_EU_" } as const;
export type Cluster = keyof typeof CLUSTERS;
export const CLUSTER_NAMES = Object.keys(CLUSTERS) as [Cluster, ...Cluster[]];

/**
 * Same shape as clis/env-keys-migration/config.go: non-secret parts plus password.
 * Per cluster: <PREFIX>DATABASE_URL, or <PREFIX>DB_USER / DB_PASSWORD / DB_HOST / DB_NAME / DB_PARAMS.
 */
export function connectionString(cluster: Cluster, env: NodeJS.ProcessEnv = process.env): string {
  const p = CLUSTERS[cluster];
  const url = env[`${p}DATABASE_URL`];
  if (url) return url;
  const need = (k: string) => {
    const v = env[p + k];
    if (!v) throw new Error(`cluster ${cluster} is not configured: ${p}${k} is missing in .env`);
    return v;
  };
  const user = need("DB_USER");
  const password = need("DB_PASSWORD");
  const host = need("DB_HOST");
  const name = env[`${p}DB_NAME`] ?? "scalekit";
  let params = env[`${p}DB_PARAMS`] ?? "sslmode=require";
  // lib/pq (the Go CLI) treats sslmode=require as "encrypt, don't verify"; node-pg treats it as
  // verify-full, which fails through a localhost port-forward (cert is for *.cockroachlabs.cloud).
  // uselibpqcompat restores the libpq meaning so the same DB_PARAMS work in both.
  if (/(^|&)sslmode=require(&|$)/.test(params) && !/(^|&)uselibpqcompat=/.test(params)) params += "&uselibpqcompat=true";
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}/${name}?${params}`;
}

export function configuredClusters(env: NodeJS.ProcessEnv = process.env): Cluster[] {
  return CLUSTER_NAMES.filter((c) => {
    try {
      connectionString(c, env);
      return true;
    } catch {
      return false;
    }
  });
}

const pools = new Map<Cluster, pg.Pool>();

function poolFor(cluster: Cluster): pg.Pool {
  let pool = pools.get(cluster);
  if (!pool) {
    pool = new pg.Pool({
      connectionString: connectionString(cluster),
      max: 4,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });
    // An idle client dying (e.g. port-forward dropped) must not crash the process.
    pool.on("error", (e) => console.error(`[${cluster}] idle client error: ${e.message}`));
    pools.set(cluster, pool);
  }
  return pool;
}

export async function closePools(): Promise<void> {
  await Promise.allSettled([...pools.values()].map((p) => p.end()));
}

/** Error text for the caller: says which cluster failed, never includes the password. */
function describe(cluster: Cluster, e: unknown): Error {
  const err = e as NodeJS.ErrnoException & { code?: string };
  let msg = err.message ?? String(e);
  const secret = process.env[`${CLUSTERS[cluster]}DB_PASSWORD`];
  if (secret) msg = msg.split(secret).join("***");
  msg = msg.replace(/postgres(ql)?:\/\/[^@\s]*@/g, "postgres://***@");
  const host = process.env[`${CLUSTERS[cluster]}DB_HOST`];
  const hint = ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND"].includes(err.code ?? "") || /timeout/i.test(msg)
    ? ` (is the port-forward / network path to ${host ?? "the cluster"} up?)`
    : "";
  return new Error(`[${cluster}] database error${err.code ? ` ${err.code}` : ""}: ${msg}${hint}`);
}

export interface Result {
  rows: Record<string, unknown>[];
  truncated: boolean;
}

/** Runs fn on one pooled client inside a READ ONLY transaction with a statement timeout, always rolled back. */
async function inReadOnlyTx<T>(cluster: Cluster, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  let client: pg.PoolClient | undefined;
  try {
    client = await poolFor(cluster).connect();
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${Math.trunc(STATEMENT_TIMEOUT_MS)}`);
    return await fn(client);
  } catch (e) {
    throw describe(cluster, e);
  } finally {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // connection already broken; release below discards it
      } finally {
        client.release();
      }
    }
  }
}

/** Runs one built query on the chosen cluster inside a READ ONLY transaction, always rolled back. */
export async function execute(cluster: Cluster, q: BuiltQuery): Promise<Result> {
  return inReadOnlyTx(cluster, async (client) => {
    const res = await client.query(q.text, q.values);
    const truncated = res.rows.length > q.limit;
    return { rows: truncated ? res.rows.slice(0, q.limit) : res.rows, truncated };
  });
}

export const RAW_MAX_BYTES = 200_000;

export interface RawResult {
  columns: string[];
  rows: unknown[][];
  /** "rows" = more than limit rows; "bytes" = output cut at RAW_MAX_BYTES. */
  truncated: false | "rows" | "bytes";
}

const cell = (v: unknown): unknown => (Buffer.isBuffer(v) ? `\\x${v.toString("hex")}` : v);

/**
 * Runs an already-checked, limit-wrapped raw statement (see rawsql.ts) in the same read-only
 * transaction. Rows come back as arrays so duplicate column names survive.
 */
export async function executeRaw(cluster: Cluster, text: string, limit: number): Promise<RawResult> {
  return inReadOnlyTx(cluster, async (client) => {
    const res = await client.query({ text, rowMode: "array" });
    const columns = res.fields.map((f) => f.name);
    let truncated: RawResult["truncated"] = res.rows.length > limit ? "rows" : false;
    const rows: unknown[][] = [];
    let bytes = JSON.stringify(columns).length;
    for (const r of (res.rows as unknown[][]).slice(0, limit)) {
      const row = r.map(cell);
      bytes += JSON.stringify(row).length + 1;
      if (bytes > RAW_MAX_BYTES) {
        truncated = "bytes";
        break;
      }
      rows.push(row);
    }
    return { columns, rows, truncated };
  });
}
