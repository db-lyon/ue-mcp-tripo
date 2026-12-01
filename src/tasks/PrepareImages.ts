/**
 * tripo.prepare_images - turnaround views to matching images, spending nothing.
 *
 * The same preparation generate runs before it uploads multiview inputs, so an
 * agent can look at the files first. Writes to <project>/Saved/Tripo/<name>/views.
 */
import { isAbsolute, join, resolve } from "node:path";
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { workDir } from "../shared/cli.js";
import { prepareViews, resolveViews } from "../shared/images.js";
import { sanitizeAssetName } from "./Generate.js";

interface Options {
  views?: Record<string, string>;
  images?: string[] | string;
  name?: string;
  outDir?: string;
  canvas?: number;
  fill?: number;
}

export default class PrepareImages extends UeMcpTask<Options> {
  get taskName(): string { return "tripo.prepare_images"; }

  async execute(): Promise<TaskResult> {
    const o = this.options;
    const found = resolveViews(o.views, o.images);
    if (!found) throw new Error("Pass views={front: ..., left: ..., back: ..., right: ...} or images with 2 to 4 files named by view.");
    if (found.remote) throw new Error("prepare_images works on local files. Download the URLs first.");

    const base = workDir(this.ctx?.project?.projectDir);
    const outDir = o.outDir
      ? isAbsolute(o.outDir) ? o.outDir : resolve(base, o.outDir)
      : join(base, sanitizeAssetName(o.name ?? "Turnaround"), "views");
    const r = await prepareViews({ views: found.views, outDir, canvas: o.canvas, fill: o.fill });
    return {
      success: true,
      data: {
        ...r,
        message:
          `Prepared ${r.views.length} views into ${r.outDir}; the originals are untouched. Look at them, then pass views={...} ` +
          `to tripo(action="generate") with these files (prepareImages=false, they are ready) or the original files (they are prepared again).`,
      },
    };
  }
}
