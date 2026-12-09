import { randomBytes, timingSafeEqual } from "node:crypto";

/** What a bearer token may do. `tools: null` = every registered tool (the operator key printed at start). */
export interface Principal {
  id: string;
  label: string;
  tools: ReadonlySet<string> | null;
  expiresAt: number;
}

export const MAX_LIVE_TOKENS = 100;

export function newSecret(): string {
  return randomBytes(32).toString("hex");
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** In-memory only; nothing is persisted, so a restart revokes everything. */
export class TokenStore {
  private tokens = new Map<string, Principal & { secret: string }>();

  constructor(private now: () => number = Date.now) {}

  add(p: Omit<Principal, "id">, secret = newSecret()): { token: string; principal: Principal } {
    this.prune();
    if (this.tokens.size >= MAX_LIVE_TOKENS) throw new Error(`too many live tokens (max ${MAX_LIVE_TOKENS})`);
    const id = randomBytes(6).toString("hex");
    const principal = { ...p, id };
    this.tokens.set(id, { ...principal, secret });
    return { token: secret, principal };
  }

  remove(id: string) {
    this.tokens.delete(id);
  }

  /** Constant-time compare against every live token; expired ones never match. */
  verify(presented: string): Principal | null {
    if (!presented) return null;
    const t = this.now();
    let found: Principal | null = null;
    for (const p of this.tokens.values()) {
      if (sameSecret(presented, p.secret) && p.expiresAt > t) found = { id: p.id, label: p.label, tools: p.tools, expiresAt: p.expiresAt };
    }
    return found;
  }

  prune() {
    const t = this.now();
    for (const [id, p] of this.tokens) if (p.expiresAt <= t) this.tokens.delete(id);
  }

  get size() {
    this.prune();
    return this.tokens.size;
  }
}

export interface MintRequest {
  tools?: unknown;
  ttlSeconds?: unknown;
  label?: unknown;
}

export interface MintPolicy {
  /** Tools a minted token may ever include (AGENT_ALLOWED_TOOLS, intersected with what is registered). */
  ceiling: ReadonlySet<string>;
  defaultTtlSeconds: number;
  maxTtlSeconds: number;
}

/** Validates a mint request; throws with a client-facing message. The agent must name every tool: no wildcard. */
export function parseMintRequest(req: MintRequest, policy: MintPolicy): { tools: Set<string>; ttlSeconds: number; label: string } {
  if (!Array.isArray(req.tools) || req.tools.length === 0) throw new Error("tools must be a non-empty array of tool names");
  const tools = new Set<string>();
  for (const t of req.tools) {
    if (typeof t !== "string") throw new Error("tools must be strings");
    if (!policy.ceiling.has(t)) throw new Error(`tool not allowed for agent tokens: ${t} (allowed: ${[...policy.ceiling].sort().join(", ")})`);
    tools.add(t);
  }
  let ttlSeconds = policy.defaultTtlSeconds;
  if (req.ttlSeconds !== undefined) {
    if (typeof req.ttlSeconds !== "number" || !Number.isInteger(req.ttlSeconds) || req.ttlSeconds < 1) throw new Error("ttlSeconds must be a positive integer");
    ttlSeconds = req.ttlSeconds;
  }
  ttlSeconds = Math.min(ttlSeconds, policy.maxTtlSeconds);
  if (ttlSeconds < 1) throw new Error("server is about to shut down; restart it");
  let label = "agent";
  if (req.label !== undefined) {
    if (typeof req.label !== "string" || !/^[\w.:-]{1,64}$/.test(req.label)) throw new Error("label must match [A-Za-z0-9_.:-]{1,64}");
    label = req.label;
  }
  return { tools, ttlSeconds, label };
}
