/**
 * The Tripo chain, as a resumable state machine:
 *
 *   generate -> rig-check -> rig -> retarget (optional) -> convert (optional)
 *            -> download -> core asset(import_model)
 *
 * runChain starts from any task id in that chain, waits for it, creates the
 * next task, and so on, inside one wait budget. When the budget runs out it
 * returns a pending result naming the call that continues from where it
 * stopped, so no single MCP call has to outlast the whole job.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskResult } from "ue-mcp/task";
import { TripoClient, TripoError, TripoPending, type TaskType, type TripoTask } from "./TripoClient.js";

export interface Vec3 { x: number; y: number; z: number; }

export interface ChainOptions {
  rig?: boolean;                 // default true
  rigModel?: string;             // default v3.0-20260909
  rigType?: string;              // default biped
  spec?: string;                 // default "unreal" for biped, omitted otherwise
  animation?: string;            // one retarget preset, e.g. "walk" or "preset:walk"
  animations?: string[];         // up to 5 presets
  animateInPlace?: boolean;
  format?: "fbx" | "glb";        // default fbx
  fbxPreset?: string;            // convert_model fbx_preset
  textureSize?: number;
  textureFormat?: string;
  scaleFactor?: number;
  pivotToCenterBottom?: boolean;
  waitSec?: number;              // default 300
  downloadDir?: string;
  // Passed to asset(import_model)
  destination?: string;          // default /Game/Tripo
  name?: string;
  kind?: "auto" | "static" | "skeletal";
  importMaterials?: boolean;
  importTextures?: boolean;
  importAnimations?: boolean;
  createPhysicsAsset?: boolean;
  nanite?: boolean;
  place?: boolean;
  location?: Vec3;
  rotation?: Vec3 | { pitch: number; yaw: number; roll: number };
  onConflict?: string;
  save?: boolean;
}

export interface StageRecord {
  stage: string;
  type: string;
  taskId: string;
  status: string;
  progress?: number;
  credits?: number;
}

export type CallFn = (taskName: string, options?: Record<string, unknown>) => Promise<TaskResult>;
export type LogFn = (line: string) => void;

const STAGE_NAMES: Record<string, string> = {
  text_to_model: "generate",
  image_to_model: "generate",
  animate_prerigcheck: "rigcheck",
  animate_rig: "rig",
  animate_retarget: "retarget",
  convert_model: "convert",
};

export const DEFAULT_RIG_MODEL = "v3.0-20260909";

/** Normalize a preset name: "walk" -> "preset:walk". */
export function presetName(name: string): string {
  return name.startsWith("preset:") ? name : `preset:${name}`;
}

export function sanitizeAssetName(raw: string): string {
  const words = raw.replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  let out = words.map((w) => w[0].toUpperCase() + w.slice(1)).join("").slice(0, 48);
  if (!out) out = "TripoModel";
  if (/^[0-9]/.test(out)) out = `T${out}`;
  return out;
}

/** Whether the chain ends in a skeletal mesh. */
function wantsRig(o: ChainOptions): boolean {
  return o.rig !== false;
}

function wantsAnimation(o: ChainOptions): boolean {
  return Boolean(o.animation) || Boolean(o.animations && o.animations.length);
}

/** FBX goes through convert_model so textures arrive embedded in one file. */
function wantsConvert(o: ChainOptions): boolean {
  return (o.format ?? "fbx") === "fbx";
}

function rigBody(input: string, o: ChainOptions): Record<string, unknown> {
  const rigType = o.rigType ?? "biped";
  const body: Record<string, unknown> = {
    input,
    model: o.rigModel ?? DEFAULT_RIG_MODEL,
    rig_type: rigType,
    out_format: "glb",
  };
  const spec = o.spec ?? (rigType === "biped" ? "unreal" : undefined);
  if (spec) body.spec = spec;
  return body;
}

function retargetBody(input: string, o: ChainOptions): Record<string, unknown> {
  const body: Record<string, unknown> = { input, out_format: "glb", export_with_geometry: true };
  if (o.animations && o.animations.length) body.animations = o.animations.map(presetName);
  else body.animation = presetName(o.animation!);
  if (o.animateInPlace !== undefined) body.animate_in_place = o.animateInPlace;
  return body;
}

function convertBody(input: string, o: ChainOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    input,
    format: "FBX",
    texture_packaging: "embedded",
    with_animation: true,
  };
  if (o.fbxPreset) body.fbx_preset = o.fbxPreset;
  if (o.textureSize !== undefined) body.texture_size = o.textureSize;
  if (o.textureFormat) body.texture_format = o.textureFormat;
  if (o.scaleFactor !== undefined) body.scale_factor = o.scaleFactor;
  if (o.pivotToCenterBottom !== undefined) body.pivot_to_center_bottom = o.pivotToCenterBottom;
  if (o.animateInPlace !== undefined) body.animate_in_place = o.animateInPlace;
  return body;
}

/** The next task to create after `done` succeeds, or null when it is the model to download. */
function nextStep(done: TripoTask, modelTaskId: string, o: ChainOptions): { type: TaskType; body: Record<string, unknown> } | null {
  switch (done.type) {
    case "text_to_model":
    case "image_to_model":
      if (wantsRig(o)) return { type: "animate_prerigcheck", body: { input: done.task_id } };
      return wantsConvert(o) ? { type: "convert_model", body: convertBody(done.task_id, o) } : null;
    case "animate_prerigcheck": {
      const out = done.output ?? {};
      if (out.riggable === false) {
        throw new TripoError(
          `Tripo rig-check ${done.task_id} says model ${modelTaskId} cannot be rigged` +
            `${out.rig_type ?? out.topology ? ` (detected ${out.rig_type ?? out.topology})` : ""}. ` +
            `Try another prompt or image, set rigType to match the creature, or pass rig=false for a static mesh.`,
        );
      }
      return { type: "animate_rig", body: rigBody(modelTaskId, o) };
    }
    case "animate_rig":
      if (wantsAnimation(o)) return { type: "animate_retarget", body: retargetBody(done.task_id, o) };
      return wantsConvert(o) ? { type: "convert_model", body: convertBody(done.task_id, o) } : null;
    case "animate_retarget":
      return wantsConvert(o) ? { type: "convert_model", body: convertBody(done.task_id, o) } : null;
    case "convert_model":
      return null;
    default:
      throw new TripoError(`Tripo task ${done.task_id} has type "${done.type}", which this plugin does not continue from.`);
  }
}

function extensionOf(url: string, fallback: string): string {
  try {
    const m = /\.([a-z0-9]+)$/i.exec(new URL(url).pathname);
    if (m && ["fbx", "glb", "gltf", "obj", "zip", "usdz"].includes(m[1].toLowerCase())) return m[1].toLowerCase();
  } catch {
    // not a URL we can parse; use the fallback
  }
  return fallback;
}

export interface ChainInput {
  /** The task to continue from: any task in the chain. */
  taskId: string;
  /** The generation task, when it is known (required to continue from a rig-check). */
  modelTaskId?: string;
  /** Stages already reported by the caller, carried into the result. */
  stages?: StageRecord[];
  /** Fallback asset name source (the prompt). */
  nameHint?: string;
}

/**
 * Drive the chain from `input.taskId` to an imported asset, or to a pending
 * result when the wait budget runs out.
 */
export async function runChain(
  client: TripoClient,
  call: CallFn,
  input: ChainInput,
  o: ChainOptions,
  log: LogFn,
): Promise<TaskResult> {
  const stages: StageRecord[] = [...(input.stages ?? [])];
  const deadline = Date.now() + (o.waitSec ?? 300) * 1000;
  let current = input.taskId;
  let modelTaskId = input.modelTaskId;

  const record = (t: TripoTask) => {
    const stage = STAGE_NAMES[t.type] ?? t.type;
    const row: StageRecord = { stage, type: t.type, taskId: t.task_id, status: t.status, progress: t.progress };
    if (t.credits_consumed !== undefined) row.credits = t.credits_consumed;
    const i = stages.findIndex((s) => s.taskId === t.task_id);
    if (i >= 0) stages[i] = row;
    else stages.push(row);
  };
  const ids = () => Object.fromEntries(stages.map((s) => [s.stage, s.taskId]));
  const withStages = (e: unknown): Error => {
    const msg = e instanceof Error ? e.message : String(e);
    const trail = stages.map((s) => `${s.stage} ${s.taskId} ${s.status}`).join(", ");
    return new Error(trail ? `${msg} [stages: ${trail}]` : msg);
  };

  let finished: TripoTask;
  for (;;) {
    let task: TripoTask;
    try {
      task = await client.poll(current, {
        timeoutMs: Math.max(0, deadline - Date.now()),
        onProgress: (t) => {
          record(t);
          log(`Tripo ${STAGE_NAMES[t.type] ?? t.type} ${t.task_id}: ${t.status} ${t.progress ?? 0}%`);
        },
      });
    } catch (e) {
      if (e instanceof TripoPending) {
        record(e.task);
        return {
          success: true,
          data: {
            status: "pending",
            stage: STAGE_NAMES[e.task.type] ?? e.task.type,
            taskId: e.task.task_id,
            progress: e.task.progress ?? 0,
            taskIds: ids(),
            stages,
            resume: {
              action: "import",
              taskId: e.task.task_id,
              ...(modelTaskId ? { modelTaskId } : {}),
            },
            message:
              `Still running after the wait budget. Continue with tripo(action="import", taskId="${e.task.task_id}"` +
              `${modelTaskId ? `, modelTaskId="${modelTaskId}"` : ""}) and the same rig/animation/format options.`,
          },
        };
      }
      throw withStages(e);
    }

    if (task.type === "text_to_model" || task.type === "image_to_model") modelTaskId = task.task_id;
    if (task.type === "animate_prerigcheck" && !modelTaskId) {
      throw withStages(new TripoError(`Continuing from rig-check ${task.task_id} needs modelTaskId (the generation task id).`));
    }

    let next: ReturnType<typeof nextStep>;
    try {
      next = nextStep(task, modelTaskId ?? task.task_id, o);
    } catch (e) {
      throw withStages(e);
    }
    if (!next) {
      finished = task;
      break;
    }
    try {
      current = await client.createTask(next.type, next.body);
    } catch (e) {
      throw withStages(e);
    }
    stages.push({ stage: STAGE_NAMES[next.type], type: next.type, taskId: current, status: "queued", progress: 0 });
    log(`Tripo ${STAGE_NAMES[next.type]} task ${current} created`);
  }

  const url = finished.output?.model_url;
  if (!url) throw withStages(new TripoError(`Tripo ${finished.type} task ${finished.task_id} succeeded but returned no model_url.`));

  const ext = extensionOf(url, wantsConvert(o) && finished.type === "convert_model" ? "fbx" : "glb");
  const name = sanitizeAssetName(o.name ?? input.nameHint ?? `Tripo_${(modelTaskId ?? finished.task_id).slice(0, 8)}`);
  const dir = o.downloadDir ?? join(tmpdir(), "ue-mcp-tripo", finished.task_id);
  let localPath: string;
  try {
    localPath = await client.download(url, join(dir, `${name}.${ext}`));
  } catch (e) {
    throw withStages(e);
  }
  log(`Tripo model downloaded to ${localPath}`);

  const imported = await importFile(call, localPath, { ...o, name, kind: o.kind ?? (wantsRig(o) ? "skeletal" : "auto") });
  return {
    success: true,
    data: {
      status: "imported",
      taskIds: ids(),
      stages,
      modelTaskId,
      localModelPath: localPath,
      renderedImageUrl: finished.output?.rendered_image_url,
      ...imported,
    },
  };
}

/** Hand a file on disk to core's provider-neutral import. Throws with the path on failure so the import can be retried. */
export async function importFile(call: CallFn, filePath: string, o: ChainOptions): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = {
    filePath,
    destination: o.destination ?? "/Game/Tripo",
    kind: o.kind ?? "auto",
  };
  const pass: Array<keyof ChainOptions> = [
    "name",
    "importMaterials",
    "importTextures",
    "importAnimations",
    "createPhysicsAsset",
    "nanite",
    "place",
    "location",
    "rotation",
    "onConflict",
    "save",
  ];
  for (const k of pass) if (o[k] !== undefined) params[k] = o[k];

  const res = await call("asset.import_model", params);
  if (!res.success) {
    const why = res.error?.message ?? JSON.stringify(res.data ?? {});
    throw new Error(
      `asset(import_model) failed for ${filePath}: ${why}. The file is still on disk; retry with ` +
        `tripo(action="import", filePath="${filePath}"). import_model needs ue-mcp 1.4.16-beta.10 or later.`,
    );
  }
  return { import: res.data ?? {} };
}
