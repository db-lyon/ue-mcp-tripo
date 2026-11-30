/**
 * tripo.cli - run any tripo-cli command and return its JSON result.
 *
 * Adds --json --yes --no-open unless already present. The server's
 * environment passes through, so TRIPO_API_KEY or a stored `tripo login`
 * profile both work.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { failureMessage, refusal, runCli, withAddedFlags, workDir } from "../shared/cli.js";

interface Options {
  args?: string[];
  timeoutSec?: number;
}

export const DEFAULT_CLI_TIMEOUT_SEC = 300;

export default class Cli extends UeMcpTask<Options> {
  get taskName(): string { return "tripo.cli"; }

  async execute(): Promise<TaskResult> {
    const raw = this.options.args;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error('Pass args, the tripo command line as an array, e.g. args=["doctor"] or args=["balance"].');
    }
    const args = raw.map(String);
    const refused = refusal(args);
    if (refused) throw new Error(refused);

    const full = withAddedFlags(args);
    const timeoutMs = (this.options.timeoutSec ?? DEFAULT_CLI_TIMEOUT_SEC) * 1000;
    const r = await runCli(full, { cwd: workDir(this.ctx?.project?.projectDir), timeoutMs });
    if (r.exitCode !== 0 || r.timedOut) throw new Error(failureMessage(args, r, timeoutMs));

    return {
      success: true,
      data: r.json !== undefined ? { args: full, result: r.json } : { args: full, output: r.stdout.trim() },
    };
  }
}
