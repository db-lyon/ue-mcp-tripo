/**
 * tripo.import - finish an existing Tripo task, or import a file, through core.
 *
 * With taskId it continues the chain from that task (any stage) and imports
 * the result. With filePath it skips Tripo and calls asset(import_model).
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { TripoClient } from "../shared/TripoClient.js";
import { importFile, runChain, type ChainOptions } from "../shared/pipeline.js";

interface Options extends ChainOptions {
  taskId?: string;
  modelTaskId?: string;
  filePath?: string;
}

export default class ImportModel extends UeMcpTask<Options> {
  get taskName(): string { return "tripo.import"; }

  async execute(): Promise<TaskResult> {
    const o = this.options;
    if (!o.taskId === !o.filePath) throw new Error("Pass exactly one of taskId or filePath.");

    if (o.filePath) {
      const imported = await importFile(this.call.bind(this), o.filePath, o);
      return { success: true, data: { status: "imported", localModelPath: o.filePath, ...imported } };
    }

    return runChain(
      new TripoClient(),
      this.call.bind(this),
      { taskId: o.taskId!, modelTaskId: o.modelTaskId },
      o,
      (line) => this.logger?.info?.(line),
    );
  }
}
