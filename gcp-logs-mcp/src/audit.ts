import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const AUDIT_LOG_FILE = resolve(process.env.AUDIT_LOG_FILE ?? "logs/audit.log");

mkdirSync(dirname(AUDIT_LOG_FILE), { recursive: true });

/** Append one JSON line. Never pass API keys here. Failures must not break requests. */
export function audit(event: Record<string, unknown>) {
  try {
    appendFileSync(AUDIT_LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 });
  } catch (e) {
    console.error(`audit write failed: ${(e as Error).message}`);
  }
}
