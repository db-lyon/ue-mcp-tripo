/**
 * tripo.clear_key - remove the Tripo API key saved through ue-mcp. A
 * TRIPO_API_KEY the user set in the environment is left alone and still
 * applies. Answers with the status afterwards. App-only: the settings view
 * calls it.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { authStatus } from "../shared/auth.js";
import { KEY_NAME, secretsOf } from "../shared/secrets.js";

export default class ClearKey extends UeMcpTask<Record<string, never>> {
  get taskName(): string { return "tripo.clear_key"; }

  async execute(): Promise<TaskResult> {
    await secretsOf(this).clear(KEY_NAME);
    return { success: true, data: { ...(await authStatus(this, this.ctx?.project?.projectDir)) } };
  }
}
