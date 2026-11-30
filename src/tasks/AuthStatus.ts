/**
 * tripo.auth_status - whether a Tripo API key is set (and from where) and the
 * account Tripo calls use. Signed out is a result, not an error. App-only:
 * the settings view calls it.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { authStatus } from "../shared/auth.js";

export default class AuthStatus extends UeMcpTask<Record<string, never>> {
  get taskName(): string { return "tripo.auth_status"; }

  async execute(): Promise<TaskResult> {
    return { success: true, data: { ...(await authStatus(this, this.ctx?.project?.projectDir)) } };
  }
}
