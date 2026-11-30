/**
 * What the settings view shows about Tripo access: whether an API key is set
 * and where it comes from, and the account `tripo whoami` reports. The key
 * itself, and the masked key whoami prints, are never returned.
 */
import { failureMessage, runCli, withAddedFlags, workDir } from "./cli.js";
import { keyStatus } from "./secrets.js";

/** tripo-cli exit code for authentication failures (no key, rejected key). */
export const EXIT_AUTH = 3;

export interface AuthStatus {
  /** The API key: set, and `env` (the user's own TRIPO_API_KEY) or `store` (saved through ue-mcp). */
  key: { set: boolean; source: "env" | "store" | null };
  /** Tripo calls authenticate, by the key or a `tripo login` profile. */
  signedIn: boolean;
  /** Where the working credential comes from, in words, when signed in. */
  account?: string;
  /** The site the account is on: ov (international) or cn (China mainland). */
  region?: string;
  /** Available credits, when whoami reports them. */
  balance?: number;
}

interface Whoami {
  source?: string;
  profile?: string;
  region?: string;
  balance?: number;
}

/** The current status, from the secret store and `tripo whoami --json`. */
export async function authStatus(task: object, projectDir: string | null | undefined): Promise<AuthStatus> {
  const key = keyStatus(task);
  const args = withAddedFlags(["whoami"]);
  const r = await runCli(args, { cwd: workDir(projectDir), timeoutMs: 60_000 });
  if (r.exitCode === EXIT_AUTH && !r.timedOut) return { key, signedIn: false };
  if (r.exitCode !== 0 || r.timedOut) throw new Error(failureMessage(args, r, 60_000));

  const j = (r.json ?? {}) as Whoami;
  const fromEnv = j.source?.startsWith("env:") ?? false;
  const account = fromEnv
    ? key.source === "store" ? "API key saved in ue-mcp" : "TRIPO_API_KEY environment variable"
    : j.profile ? `Tripo sign-in (profile ${j.profile})` : "Tripo sign-in";
  return {
    key,
    signedIn: true,
    account,
    ...(j.region ? { region: j.region } : {}),
    ...(typeof j.balance === "number" ? { balance: j.balance } : {}),
  };
}
