/**
 * tripo.login_status - whether Tripo calls will authenticate, from
 * `tripo whoami --json`. A TRIPO_API_KEY in the environment counts: whoami
 * reports it as the key source. Signed out is a result, not an error. The
 * masked key whoami prints is never returned.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { failureMessage, runCli, withAddedFlags, workDir } from "../shared/cli.js";

/** tripo-cli exit code for authentication failures (no key, rejected key). */
const EXIT_AUTH = 3;

interface Whoami {
  source?: string;
  profile?: string;
  region?: string;
}

export default class LoginStatus extends UeMcpTask<Record<string, never>> {
  get taskName(): string { return "tripo.login_status"; }

  async execute(): Promise<TaskResult> {
    const args = withAddedFlags(["whoami"]);
    const r = await runCli(args, { cwd: workDir(this.ctx?.project?.projectDir), timeoutMs: 60_000 });
    if (r.exitCode === EXIT_AUTH && !r.timedOut) return { success: true, data: { signedIn: false } };
    if (r.exitCode !== 0 || r.timedOut) throw new Error(failureMessage(args, r, 60_000));

    const j = (r.json ?? {}) as Whoami;
    const where = j.source?.startsWith("env:") ? "TRIPO_API_KEY" : j.profile ? `profile ${j.profile}` : undefined;
    const account = where ? (j.region ? `${where} (${j.region})` : where) : undefined;
    return { success: true, data: account ? { signedIn: true, account } : { signedIn: true } };
  }
}
