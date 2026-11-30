/**
 * tripo.login_poll - finish or check the sign-in login_start began.
 *
 * Re-runs `tripo login --region <r> --no-wait`: with the parked grant it
 * checks once and saves the key when the human approved (status=logged_in),
 * or reports status=pending with the same code. A denied or expired grant
 * exits non-zero.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { runCli, withAddedFlags, workDir } from "../shared/cli.js";
import { clearLoginState, readLoginState } from "../shared/login.js";

type State = "pending" | "done" | "expired" | "error";

export default class LoginPoll extends UeMcpTask<Record<string, never>> {
  get taskName(): string { return "tripo.login_poll"; }

  async execute(): Promise<TaskResult> {
    const dir = workDir(this.ctx?.project?.projectDir);
    return { success: true, data: await this.check(dir) };
  }

  private async check(dir: string): Promise<{ state: State; message?: string }> {
    const saved = readLoginState(dir);
    if (!saved) return { state: "error", message: "No sign-in is in progress. Call login_start first." };
    if (saved.completed) {
      clearLoginState(dir);
      return { state: "done" };
    }
    if (Date.now() >= saved.expiresAt) {
      clearLoginState(dir);
      return { state: "expired", message: "The code expired. Call login_start for a new one." };
    }

    const args = withAddedFlags(["login", "--region", saved.region, "--no-wait"]);
    const r = await runCli(args, { cwd: dir, timeoutMs: 60_000 });

    if (r.exitCode === 0 && !r.timedOut) {
      const j = (r.json ?? {}) as { status?: string; user_code?: string };
      if (j.status === "logged_in") {
        clearLoginState(dir);
        return { state: "done" };
      }
      if (j.status === "pending") {
        if (j.user_code && saved.userCode && j.user_code !== saved.userCode) {
          clearLoginState(dir);
          return { state: "expired", message: "The code expired. Call login_start for a new one." };
        }
        return { state: "pending" };
      }
      return { state: "error", message: `tripo login returned an unexpected result: ${r.stdout.trim().slice(0, 300) || "no output"}` };
    }

    const error = ((r.json ?? {}) as { error?: string }).error ?? (r.timedOut ? "tripo login timed out" : `tripo login exited ${r.exitCode}`);
    if (/expired/i.test(error)) {
      clearLoginState(dir);
      return { state: "expired", message: "The code expired. Call login_start for a new one." };
    }
    if (/denied/i.test(error)) {
      clearLoginState(dir);
      return { state: "error", message: "Authorization was denied. Call login_start to try again." };
    }
    // Network and service errors leave the grant parked, so a later poll can still finish it.
    return { state: "error", message: error };
  }
}
