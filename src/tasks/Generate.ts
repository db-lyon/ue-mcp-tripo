/**
 * tripo.generate - prompt or image to a rigged, textured Unreal asset.
 *
 * Creates the Tripo generation task, then hands it to runChain: rig-check,
 * rig, optional retarget, FBX conversion, download, and core
 * asset(import_model). wait=false returns the generation task id at once.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { TripoClient } from "../shared/TripoClient.js";
import { runChain, type ChainOptions } from "../shared/pipeline.js";

export const DEFAULT_MODEL = "v3.1-20260211";

interface Options extends ChainOptions {
  prompt?: string;
  imagePath?: string;
  imageUrl?: string;
  model?: string;
  negativePrompt?: string;
  texture?: boolean;
  pbr?: boolean;
  textureQuality?: string;
  geometryQuality?: string;
  faceLimit?: number;
  quad?: boolean;
  smartLowPoly?: boolean;
  autoSize?: boolean;
  wait?: boolean;
}

export default class Generate extends UeMcpTask<Options> {
  get taskName(): string { return "tripo.generate"; }

  async execute(): Promise<TaskResult> {
    const o = this.options;
    const sources = [o.prompt, o.imagePath, o.imageUrl].filter((v) => v != null && v !== "");
    if (sources.length !== 1) throw new Error("Pass exactly one of prompt, imagePath or imageUrl.");
    if (o.animations && o.animations.length > 5) throw new Error("animations takes at most 5 presets.");

    const client = new TripoClient();
    const body: Record<string, unknown> = { model: o.model ?? DEFAULT_MODEL };
    if (o.prompt) {
      body.prompt = o.prompt;
      if (o.negativePrompt) body.negative_prompt = o.negativePrompt;
    } else {
      body.input = o.imagePath ? await client.uploadImage(o.imagePath) : o.imageUrl;
    }
    body.texture = o.texture ?? true;
    body.pbr = o.pbr ?? true;
    if (o.textureQuality) body.texture_quality = o.textureQuality;
    if (o.geometryQuality) body.geometry_quality = o.geometryQuality;
    if (o.faceLimit !== undefined) body.face_limit = o.faceLimit;
    if (o.quad !== undefined) body.quad = o.quad;
    if (o.smartLowPoly !== undefined) body.smart_low_poly = o.smartLowPoly;
    if (o.autoSize !== undefined) body.auto_size = o.autoSize;

    const type = o.prompt ? "text_to_model" : "image_to_model";
    const taskId = await client.createTask(type, body);
    this.logger?.info?.(`Tripo generate task ${taskId} created`);

    if (o.wait === false) {
      return {
        success: true,
        data: {
          status: "queued",
          stage: "generate",
          taskId,
          taskIds: { generate: taskId },
          message:
            `Generation started. Poll with tripo(action="status", taskId="${taskId}"), then finish with ` +
            `tripo(action="import", taskId="${taskId}") and the same rig/animation/format options.`,
        },
      };
    }

    return runChain(
      client,
      this.call.bind(this),
      { taskId, nameHint: o.prompt, stages: [{ stage: "generate", type, taskId, status: "queued", progress: 0 }] },
      o,
      (line) => this.logger?.info?.(line),
    );
  }
}
