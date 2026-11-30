/**
 * Shared pieces of the non-blocking device sign-in (login_start, login_poll,
 * login_status).
 *
 * The CLI parks the pending grant itself (~/.tripo/pending-login.json), so
 * `tripo login --region <r> --no-wait` run again finishes the sign-in once the
 * human approved. The only state kept here is what the CLI does not expose:
 * the region and code login_start returned and when it expires, so login_poll
 * can tell "still pending" from "that code lapsed and the CLI issued a new one".
 * It holds no key or device code.
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Region = "ov" | "cn";

export interface LoginState {
  region: Region;
  userCode: string;
  /** Epoch ms. */
  expiresAt: number;
  /** login_start found the sign-in already approved. */
  completed?: boolean;
}

export function parseRegion(value: unknown): Region {
  if (value === undefined || value === null || value === "") return "ov";
  const v = String(value).toLowerCase();
  if (v === "ov" || v === "cn") return v;
  throw new Error(`region must be "ov" (international) or "cn" (China mainland), got "${String(value)}".`);
}

function stateFile(workDir: string): string {
  return join(workDir, "login-state.json");
}

export function readLoginState(workDir: string): LoginState | null {
  try {
    const s = JSON.parse(readFileSync(stateFile(workDir), "utf8")) as LoginState;
    return s && typeof s.region === "string" ? s : null;
  } catch {
    return null;
  }
}

export function writeLoginState(workDir: string, state: LoginState): void {
  const file = stateFile(workDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state) + "\n");
}

export function clearLoginState(workDir: string): void {
  try {
    unlinkSync(stateFile(workDir));
  } catch {
    // already gone
  }
}
