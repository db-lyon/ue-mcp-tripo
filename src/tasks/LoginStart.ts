/**
 * tripo.login_start - begin Tripo's browser device sign-in without blocking.
 *
 * Runs `tripo login --region <r> --no-wait`, which prints the verification URL
 * and one-time code and exits. A sign-in already begun and still valid resumes
 * with the same code.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { failureMessage, runCli, withAddedFlags, workDir } from "../shared/cli.js";
import { parseRegion, writeLoginState } from "../shared/login.js";

interface Options {
  region?: string;
}

interface PendingJson {
  status?: string;
  user_code?: string;
  verification_url?: string;
  expires_in?: number;
}

export const POLL_AFTER_MS = 5000;

export default class LoginStart extends UeMcpTask<Options> {
  get taskName(): string { return "tripo.login_start"; }

  async execute(): Promise<TaskResult> {
    const region = parseRegion(this.options.region);
    const dir = workDir(this.ctx?.project?.projectDir);
    const args = withAddedFlags(["login", "--region", region, "--no-wait"]);
    const r = await runCli(args, { cwd: dir, timeoutMs: 60_000 });
    if (r.exitCode !== 0 || r.timedOut) throw new Error(failureMessage(args, r, 60_000));

    const j = (r.json ?? {}) as PendingJson;
    if (j.status === "logged_in") {
      // A sign-in begun earlier was approved in the meantime; login_poll reports done.
      writeLoginState(dir, { region, userCode: "", expiresAt: Date.now(), completed: true });
      return { success: true, data: { url: "", pollAfterMs: 0 } };
    }
    if (j.status !== "pending" || !j.user_code || !j.verification_url) {
      throw new Error(`tripo login returned an unexpected result: ${r.stdout.trim().slice(0, 300) || "no output"}`);
    }

    const expiresAt = Date.now() + (j.expires_in && j.expires_in > 0 ? j.expires_in : 900) * 1000;
    writeLoginState(dir, { region, userCode: j.user_code, expiresAt });
    return {
      success: true,
      data: {
        url: j.verification_url,
        code: j.user_code,
        expiresAt: new Date(expiresAt).toISOString(),
        pollAfterMs: POLL_AFTER_MS,
      },
    };
  }
}
