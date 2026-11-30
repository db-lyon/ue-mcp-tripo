/**
 * tripo.setup - confirm TRIPO_API_KEY is set and accepted, and read the balance.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { API_KEY_ENV, TripoClient } from "../shared/TripoClient.js";

export default class Setup extends UeMcpTask<Record<string, never>> {
  get taskName(): string { return "tripo.setup"; }

  async execute(): Promise<TaskResult> {
    const client = new TripoClient();
    const { balance, frozen } = await client.balance();
    return {
      success: true,
      data: {
        keyEnv: API_KEY_ENV,
        keyAccepted: true,
        baseUrl: client.baseUrl,
        balance,
        frozen,
        available: balance - (frozen ?? 0),
      },
    };
  }
}
