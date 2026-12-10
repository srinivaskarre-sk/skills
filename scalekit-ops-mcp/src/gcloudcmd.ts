import { execFile } from "node:child_process";

/**
 * Generic `gcloud <args>` runner. execFile, no shell: the args array is passed verbatim, so only that one
 * gcloud command runs. Scope is set by GCLOUD_COMMANDS:
 *   readonly (default) - only list/describe/get/read-style commands
 *   all                - any gcloud command (mutations included)
 * Credential/secret-printing commands and auth-altering global flags are blocked in every mode.
 */
export type GcloudMode = "readonly" | "all";

export const MAX_ARGS = 64;
const MAX_ARG_LEN = 2000;
const TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 200_000;

export function gcloudMode(env: NodeJS.ProcessEnv = process.env): GcloudMode {
  const v = (env.GCLOUD_COMMANDS?.trim() || "readonly").toLowerCase();
  if (v === "all" || v === "readonly") return v;
  throw new Error(`GCLOUD_COMMANDS must be "readonly" or "all", got: ${env.GCLOUD_COMMANDS}`);
}

const READ_VERBS = new Set([
  "list", "describe", "get", "read", "tail", "search", "lookup", "show",
  "get-iam-policy", "get-value", "get-history", "list-grantable-roles", "list-testable-permissions",
  "list-tags", "list-instances", "list-logs", "list-usable", "list-versions", "query", "explain",
  "version", "info", "export",
]);

// Commands whose purpose is to print credentials or secret material. Matched as a contiguous run of path tokens.
const BLOCKED_PATHS: string[][] = [
  ["auth"],
  ["config", "config-helper"],
  ["secrets", "versions", "access"],
  ["iam", "service-accounts", "keys", "create"],
  ["iam", "service-accounts", "sign-blob"],
  ["iam", "service-accounts", "sign-jwt"],
  ["sql", "generate-login-token"],
  ["kms", "decrypt"],
  ["kms", "asymmetric-decrypt"],
  ["interactive"],
  ["cloud-shell"],
];

// Global flags that switch identity, read arbitrary local files, or dump auth headers.
const BLOCKED_FLAGS = [
  "--access-token-file", "--impersonate-service-account", "--flags-file", "--log-http",
  "--configuration", "--credential-file-override", "--account",
];

export interface GcloudRequest {
  args: string[];
  project?: string;
}

/** Validates and normalises a request into the exact argv passed to gcloud. Throws on anything out of scope. */
export function buildGcloudArgs(req: GcloudRequest, mode: GcloudMode): string[] {
  let args = [...req.args];
  if (args[0] === "gcloud") args = args.slice(1);
  if (args.length === 0) throw new Error("args is empty; pass the gcloud arguments, e.g. [\"run\",\"services\",\"list\"]");
  if (args.length > MAX_ARGS) throw new Error(`at most ${MAX_ARGS} args`);
  for (const a of args) {
    if (typeof a !== "string" || a.length > MAX_ARG_LEN || a.includes("\0")) throw new Error("invalid argument");
  }

  for (const a of args) {
    const flag = a.split("=", 1)[0];
    if (BLOCKED_FLAGS.includes(flag)) throw new Error(`flag ${flag} is not allowed`);
  }

  // Command path = leading positional tokens (groups, command, then positionals like resource names).
  const path: string[] = [];
  for (const a of args) {
    if (a.startsWith("-")) break;
    path.push(a.toLowerCase());
  }
  if (path.length === 0) throw new Error("args must start with a gcloud command group, not a flag");
  for (const blocked of BLOCKED_PATHS) {
    for (let i = 0; i + blocked.length <= path.length; i++) {
      if (blocked.every((t, j) => path[i + j] === t)) throw new Error(`\`gcloud ${blocked.join(" ")}\` is blocked (prints credentials or secrets, or is interactive)`);
    }
  }

  if (mode === "readonly" && !path.some((t) => READ_VERBS.has(t))) {
    throw new Error(
      `GCLOUD_COMMANDS=readonly allows only read commands (${[...READ_VERBS].slice(0, 8).join(", ")}, ...); ` +
        `\`gcloud ${path.join(" ")}\` is not one. Set GCLOUD_COMMANDS=all on the server to allow it.`,
    );
  }

  if (req.project !== undefined) {
    if (!/^[a-z][a-z0-9-]{4,29}$/.test(req.project)) throw new Error(`invalid project id: ${req.project}`);
    if (args.some((a) => a === "--project" || a.startsWith("--project="))) throw new Error("pass project either as the field or as --project, not both");
    args.push(`--project=${req.project}`);
  }
  if (!args.some((a) => a === "--format" || a.startsWith("--format="))) args.push("--format=json");
  if (!args.includes("--quiet") && !args.includes("-q")) args.push("--quiet");
  return args;
}

export interface GcloudResult {
  output: string;
  truncated: boolean;
  command: string;
}

export function runGcloud(args: string[]): Promise<GcloudResult> {
  const command = `gcloud ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`;
  return new Promise((resolve, reject) => {
    execFile(
      "gcloud",
      args,
      { timeout: TIMEOUT_MS, maxBuffer: 50 * 1024 * 1024, env: { ...process.env, CLOUDSDK_CORE_DISABLE_PROMPTS: "1" } },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`gcloud failed: ${stderr?.trim() || err.message}`));
        const truncated = stdout.length > MAX_OUTPUT_BYTES;
        resolve({ output: truncated ? stdout.slice(0, MAX_OUTPUT_BYTES) : stdout, truncated, command });
      },
    );
  });
}
