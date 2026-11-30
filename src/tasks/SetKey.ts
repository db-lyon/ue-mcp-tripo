/**
 * tripo.set_key - save a Tripo API key for this user through ue-mcp's secret
 * store, which puts it in the server's environment for the CLI at once.
 * Answers with the status afterwards, never the key. App-only: the settings
 * view calls it.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { authStatus } from "../shared/auth.js";
import { KEY_NAME, secretsOf } from "../shared/secrets.js";

interface Options {
  apiKey?: string;
}

export default class SetKey extends UeMcpTask<Options> {
  get taskName(): string { return "tripo.set_key"; }

  async execute(): Promise<TaskResult> {
    const value = typeof this.options.apiKey === "string" ? this.options.apiKey.trim() : "";
    if (!value) throw new Error("Enter a Tripo API key. Keys are created at https://developers.tripo3d.ai/en/keys.");
    await secretsOf(this).set(KEY_NAME, value);
    return { success: true, data: { ...(await authStatus(this, this.ctx?.project?.projectDir)) } };
  }
}
