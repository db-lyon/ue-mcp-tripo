/**
 * tripo.status - read one Tripo task without waiting on it.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { TripoClient, failureText, isTerminal } from "../shared/TripoClient.js";

interface Options {
  taskId: string;
}

export default class Status extends UeMcpTask<Options> {
  get taskName(): string { return "tripo.status"; }

  async execute(): Promise<TaskResult> {
    const { taskId } = this.options;
    if (!taskId) throw new Error("taskId is required.");
    const t = await new TripoClient().getTask(taskId);
    const failed = isTerminal(t.status) && t.status !== "success";
    return {
      success: true,
      data: {
        taskId: t.task_id,
        type: t.type,
        status: t.status,
        progress: t.progress ?? 0,
        done: isTerminal(t.status),
        output: t.output,
        credits: t.credits_consumed,
        ...(failed ? { error: failureText(t), errorCode: t.error_code } : {}),
      },
    };
  }
}
