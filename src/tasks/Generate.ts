/**
 * tripo.generate - prompt, image(s) or a task ref to an imported Unreal asset.
 *
 * Builds one `tripo make` command with Unreal defaults, runs it detached with
 * its output under <project>/Saved/Tripo/<name>, and hands the downloaded
 * model to core asset(import_model). When make outlasts the call's wait, the
 * result is pending and `generate(resume=<jobDir>)` picks it up later; the
 * CLI process keeps running on its own in the meantime.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import {
  isAlive,
  parseJsonLine,
  runCli,
  startDetached,
  stripAnsi,
  tail,
  withAddedFlags,
  workDir,
} from "../shared/cli.js";
import { configOf, loadoutsFrom, resolveOptions, type Sources } from "../shared/loadouts.js";
import { prepareViews, resolveViews, VIEW_KEYS, type PrepareResult } from "../shared/images.js";
import { readGlbParts } from "../shared/glb.js";
import {
  annotateBreakdown,
  describeEstimate,
  parseChain,
  priceStep,
  totalOf,
  type CreditEstimate,
  type PricedStep,
} from "../shared/pricing.js";

/**
 * The generation model when the caller names none. H3.1 is the cheapest model
 * the CLI can price (its dry run estimates it), and no --for scenario is used
 * for non-rigged output because the scenarios raise texture quality and pick
 * the premium P2 model on their own.
 */
export const DEFAULT_MODEL = "H3.1";

/** Download links stay valid about this long when the API does not say. */
const LINK_LIFETIME_MS = 8 * 24 * 3600 * 1000;

export interface Vec3 { x: number; y: number; z: number; }

/** Options passed through to asset(import_model) as given. */
const IMPORT_PASS = [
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
] as const;

interface Options {
  prompt?: string;
  images?: string[] | string;
  views?: Record<string, string>;
  prepareImages?: boolean;
  task?: string;
  rig?: boolean;
  rigType?: string;
  spec?: string;
  animation?: string;
  retexture?: boolean;
  pbr?: boolean;
  format?: "fbx" | "glb";
  model?: string;
  params?: string[];
  then?: string;
  name?: string;
  wait?: boolean;
  waitSec?: number;
  dryRun?: boolean;
  resume?: string;
  destination?: string;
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
  loadout?: string;
  segmentHint?: string;
  faceLimit?: number;
  textureQuality?: string;
  fitTo?: FitTo;
}

/**
 * Fit the rigged model onto a project skeleton after rigging, through core's
 * asset(fit_rigged_mesh_to_skeleton). Field names are that action's own, so a
 * fitTo block and the fit call it becomes read the same.
 */
export interface FitTo {
  /** A SkeletalMesh on the project skeleton, e.g. /Game/Characters/Mannequins/Meshes/SKM_Manny. */
  referenceMesh: string;
  /** That mesh's Skeleton, which the fitted pieces are built on. */
  targetSkeleton: string;
  /** "match" (default) takes referenceMesh's height, "source" keeps the model's, a number is cm. */
  targetHeight?: "match" | "source" | number;
  /**
   * Piece name to the GLB node names (tripo_part_N) or material slot names
   * (Material_tripo_part_N) that make it up. Omit it for one mesh. smartsegment's
   * labels cannot be used here: they are not tied to any node.
   */
  pieceNodes?: Record<string, string[]>;
  /** Content folder for the fitted meshes (default generate's destination). */
  destination?: string;
  /** Asset name prefix (default SKM_<name>_ with pieceNodes, else SKM_, giving SKM_<name>). */
  namePrefix?: string;
  /** Replace a mesh already at an output path when nothing references it (default false). */
  replaceExisting?: boolean;
}

/** The core action fitTo calls, and the first ue-mcp version that has it. */
export const FIT_ACTION = "asset.fit_rigged_mesh_to_skeleton";
export const FIT_MIN_SERVER = "1.4.16-beta.16";

const FIT_KEYS = ["referenceMesh", "targetSkeleton", "targetHeight", "pieceNodes", "destination", "namePrefix", "replaceExisting"];

/** The names a Tripo part goes by in its GLB: tripo_part_N nodes, tripo_mesh_N meshes, Material_tripo_part_N slots. */
const PART_NAME = /tripo_(part|mesh)_\d+/i;

/**
 * Checks a fitTo block before anything is spent. Throws on a block the fit
 * action would refuse; returns warnings for piece names that do not look like
 * Tripo part names, since smartsegment's labels match no node.
 */
export function checkFitTo(raw: unknown, o: { rig?: boolean }): { fit: FitTo; warnings: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("fitTo must be an object: { referenceMesh, targetSkeleton, targetHeight?, pieceNodes?, destination?, namePrefix?, replaceExisting? }.");
  }
  const f = raw as Record<string, unknown>;
  const renamed: Record<string, string> = { height: "targetHeight", pieces: "pieceNodes" };
  for (const k of Object.keys(f)) {
    if (renamed[k]) throw new Error(`fitTo takes ${renamed[k]}, the fit action's own name, in place of ${k}.`);
    if (!FIT_KEYS.includes(k)) throw new Error(`fitTo has no field "${k}". Its fields are ${FIT_KEYS.join(", ")}.`);
  }
  for (const k of ["referenceMesh", "targetSkeleton"]) {
    if (typeof f[k] !== "string" || !f[k]) throw new Error(`fitTo.${k} is required: the asset path of the project's ${k === "referenceMesh" ? "SkeletalMesh" : "Skeleton"}.`);
  }
  if (o.rig === false) throw new Error("fitTo fits a rigged model onto a project skeleton, so it cannot be combined with rig=false.");
  const h = f.targetHeight;
  if (h !== undefined && h !== "match" && h !== "source" && !(typeof h === "number" && Number.isFinite(h) && h > 0)) {
    throw new Error('fitTo.targetHeight is "match" (the reference mesh\'s height), "source" (the model\'s own) or a number of cm above 0.');
  }
  for (const k of ["destination", "namePrefix"]) {
    if (f[k] !== undefined && typeof f[k] !== "string") throw new Error(`fitTo.${k} must be a string.`);
  }
  if (f.replaceExisting !== undefined && typeof f.replaceExisting !== "boolean") throw new Error("fitTo.replaceExisting must be true or false.");
  const warnings: string[] = [];
  if (f.pieceNodes !== undefined) {
    const p = f.pieceNodes;
    if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).length === 0) {
      throw new Error("fitTo.pieceNodes maps each piece name to a list of node or material slot names, e.g. { Body: [\"tripo_part_0\"], Hair: [\"tripo_part_3\"] }. Omit it for one mesh.");
    }
    for (const [piece, nodes] of Object.entries(p as Record<string, unknown>)) {
      if (!Array.isArray(nodes) || nodes.length === 0 || nodes.some((n) => typeof n !== "string" || !n)) {
        throw new Error(`fitTo.pieceNodes.${piece} must be a non-empty list of node or material slot names.`);
      }
      const odd = (nodes as string[]).filter((n) => !PART_NAME.test(n));
      if (odd.length) {
        warnings.push(
          `fitTo.pieceNodes.${piece} names ${odd.map((n) => JSON.stringify(n)).join(", ")}, which ${odd.length > 1 ? "are" : "is"} not a Tripo part name. ` +
            `Name parts by node (tripo_part_N) or material slot (Material_tripo_part_N): smartsegment's labels are tied to no node, ` +
            `and the fit refuses a name the model does not have (the rigged model is then imported as it is, with the fit call to retry).`,
        );
      }
    }
  }
  return { fit: f as unknown as FitTo, warnings };
}

/** The fit's line in the estimate: it runs in the editor, so it costs no Tripo credits. */
const FIT_STEP: PricedStep = {
  step: "fit",
  type: "fit_rigged_mesh_to_skeleton",
  credits: 0,
  basis: "editor",
  note: "asset(fit_rigged_mesh_to_skeleton) runs in the editor through ue-mcp; no Tripo credits",
};

/** What job.json records, so resume needs nothing but the job folder. */
interface Job {
  name: string;
  args: string[];
  cwd: string;
  pid?: number;
  startedAt: string;
  import: Record<string, unknown>;
  /** What the pre-flight dry run said this job costs and sends. */
  plan?: PlanSummary;
  /** The whole job's credit estimate, every step priced. */
  estimate?: CreditEstimate;
  warnings?: string[];
  /** Garment separation: smartsegment on the generated GLB, then the rig chain on the result. */
  segment?: { hint: string; chain: string; rig: boolean };
  /** fitTo, checked: fit the rigged model onto this skeleton instead of importing it as it is. */
  fit?: FitTo;
  settings?: Record<string, unknown>;
  prepared?: PrepareSummary;
}

interface PlanSummary {
  model?: string;
  steps: Array<{ name: string; task_type?: string; payload: Record<string, unknown> }>;
  /** The CLI's estimate for the generation step alone. */
  creditEstimate: number | null;
  notes: string[];
  warnings: string[];
}

interface PrepareSummary {
  outDir: string;
  files: PrepareResult["files"];
  canvas: number;
  scale: number;
  warnings: string[];
}

const DEFAULT_WAIT_SEC = 300;
const POLL_MS = 1000;

export function sanitizeAssetName(raw: string): string {
  const words = raw.replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  let out = words.map((w) => w[0].toUpperCase() + w.slice(1)).join("").slice(0, 48);
  if (!out) out = "TripoModel";
  if (/^[0-9]/.test(out)) out = `T${out}`;
  return out;
}

/** "walk" -> "preset:walk"; anything already prefixed passes through. */
export function presetName(name: string): string {
  return name.startsWith("preset:") ? name : `preset:${name}`;
}

function imagesOf(o: Options): string[] {
  if (o.images == null) return [];
  return (Array.isArray(o.images) ? o.images : [o.images]).filter((s) => s !== "");
}

/** PBR is off unless asked for, as in Tripo's own guidance. */
const pbrOn = (o: Options) => o.pbr === true;

function rigSteps(o: Options): string[] {
  if (o.rig === false) return [];
  const steps = ["rig-check"];
  const rigType = o.rigType ?? "biped";
  // The rig and retarget steps write GLB, the same format the generation
  // step makes, so no conversion sits between the model and the import.
  if (rigType === "auto") steps.push("rig:out_format=glb");
  else if (rigType === "biped") steps.push(`rig:rig_type=biped,spec=${o.spec ?? "unreal"},out_format=glb`);
  else steps.push(`rig:rig_type=${rigType},out_format=glb`);
  if (o.animation) steps.push(`retarget:animation=${presetName(o.animation)},out_format=glb`);
  return steps;
}

// GLB is the default. The FBX conversion runs last and only when asked for.
const convertSteps = (o: Options): string[] => (o.format === "fbx" ? ["convert:fbx"] : []);

/**
 * The --then chain for these options, or "" when make needs none. With
 * segmentHint the rig and convert steps wait for the segmentation: they run in
 * a second make on the segmented model (see afterSegmentChain).
 */
export function chainFor(o: Options): string {
  if (o.then != null) return o.then;
  const steps: string[] = [];
  if (o.retexture) steps.push(pbrOn(o) ? "texture:pbr=true" : "texture");
  if (!o.segmentHint) steps.push(...rigSteps(o), ...convertSteps(o));
  return steps.join(",");
}

/** The chain that runs on the segmented model: rig, retarget, then the FBX convert. */
export function afterSegmentChain(o: Options): string {
  return [...rigSteps(o), ...convertSteps(o)].join(",");
}

/**
 * The full `tripo make` argument list generate runs. `views` replaces the
 * images when a turnaround was prepared, in front, left, back, right order.
 */
export function makeArgs(o: Options, outDir: string, views?: string[]): string[] {
  const inputs = o.prompt ? [o.prompt] : o.task ? [o.task] : views ?? imagesOf(o);
  const args = ["make", ...inputs];
  const chain = chainFor(o);
  // --for anim sets the animation defaults. The other scenarios raise texture
  // quality and are never used; a task ref has no generation step to default.
  if (!o.task && o.rig !== false && !o.segmentHint) args.push("--for", "anim");
  if (chain) args.push("--then", chain);
  args.push("-p", `pbr=${pbrOn(o)}`);
  if (o.model) args.push("--model", o.model);
  else if (!o.task) args.push("--model", DEFAULT_MODEL);
  for (const p of o.params ?? []) args.push("-p", String(p));
  args.push("-o", outDir);
  if (o.dryRun) args.push("--dry-run");
  return withAddedFlags(args);
}

function importOptions(o: Options, name: string): Record<string, unknown> {
  const params: Record<string, unknown> = {
    destination: o.destination ?? "/Game/Tripo",
    name,
    kind: o.kind ?? (o.rig !== false ? "skeletal" : "static"),
  };
  for (const k of IMPORT_PASS) if (o[k] !== undefined) params[k] = o[k];
  return params;
}

/** A job folder under base that is not already in use: Knight, Knight_2, ... */
function freshJobDir(base: string, name: string): string {
  let dir = join(base, name);
  for (let i = 2; existsSync(join(dir, "job.json")); i++) dir = join(base, `${name}_${i}`);
  return dir;
}

function taskIdsInLog(log: string): string[] {
  return [...stripAnsi(log).matchAll(/task created (\S+)/g)].map((m) => m[1]);
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** Every http(s) URL in a task's output map. */
function urlsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (/^https?:\/\//.test(value)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) urlsIn(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) urlsIn(v, out);
  }
  return out;
}

/**
 * When the download links of a task stop working: read from the signed URLs
 * the API returned (an expiry timestamp, or a signing date plus a lifetime),
 * else about 8 days from now.
 */
export function linkExpiry(output: unknown, now = Date.now()): { expiresAt: string; fromApi: boolean } {
  const found: number[] = [];
  for (const raw of urlsIn(output)) {
    let q: URLSearchParams;
    try {
      q = new URL(raw).searchParams;
    } catch {
      continue;
    }
    const get = (k: string) => [...q.entries()].find(([n]) => n.toLowerCase() === k)?.[1];
    const abs = get("expires") ?? get("x-expires");
    if (abs && /^\d+$/.test(abs)) {
      const n = Number(abs);
      found.push(n < 1e12 ? n * 1000 : n);
      continue;
    }
    for (const p of ["x-amz", "x-tos"]) {
      const life = get(`${p}-expires`);
      const date = get(`${p}-date`);
      const m = date?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
      if (life && m && /^\d+$/.test(life)) {
        found.push(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + Number(life) * 1000);
        break;
      }
    }
  }
  if (found.length) return { expiresAt: new Date(Math.min(...found)).toISOString(), fromApi: true };
  return { expiresAt: new Date(now + LINK_LIFETIME_MS).toISOString(), fromApi: false };
}

function planSummary(plan: Record<string, unknown>): PlanSummary {
  const steps = (plan.steps as Array<{ name: string; task_type?: string; payload: Record<string, unknown> }> | undefined) ?? [];
  const estimate = plan.generation_credits_estimate;
  return {
    model: plan.model as string | undefined,
    steps: steps.map((s) => ({ name: s.name, task_type: s.task_type, payload: s.payload })),
    creditEstimate: typeof estimate === "number" ? estimate : null,
    // The CLI prices generation only and says so; this plugin prices the chain too.
    notes: ((plan.cost_notes as string[] | undefined) ?? []).map((n) => n.replace("; chain steps not estimated", "")),
    warnings: [...((plan.warnings as string[] | undefined) ?? [])],
  };
}

/** Chain step names, as opposed to the generation step the CLI names by its task type. */
const CHAIN_STEPS = new Set(["texture", "convert", "rig-check", "rig", "retarget", "segment", "complete", "decimate", "uv", "edit", "smartsegment"]);

/**
 * Every step the job runs, priced: the CLI's plan (generation, then its
 * chain), and with segmentHint the smartsegment task and the second make that
 * imports the segmented file and runs the rig chain on it.
 */
export function estimateFor(o: Options, plan: PlanSummary): CreditEstimate {
  const steps: PricedStep[] = [];
  for (const s of plan.steps) {
    if (CHAIN_STEPS.has(s.name)) {
      steps.push(priceStep(s.name, s.payload));
      continue;
    }
    const type = s.task_type ?? s.name.replace(/-/g, "_");
    if (type === "import_model") steps.push(priceStep("import"));
    else if (plan.creditEstimate != null) steps.push({ step: type, type, credits: plan.creditEstimate, basis: "cli" });
    else steps.push({ step: type, type, credits: null, unpriced: true, note: "the CLI publishes no price for this model" });
  }
  const notes = [...plan.notes];
  if (o.segmentHint) {
    steps.push(priceStep("smartsegment", { seg_type: "model" }));
    const after = parseChain(afterSegmentChain(o));
    if (after.length) steps.push(priceStep("import"), ...after.map((s) => priceStep(s.name, s.payload)));
    notes.push(SEGMENT_COST_NOTE);
  }
  if (o.fitTo) steps.push({ ...FIT_STEP });
  return totalOf(steps, notes);
}

const SEGMENT_TIMEOUT_MS = 15 * 60_000;
const RIG_TIMEOUT_MS = 20 * 60_000;

const SEGMENT_COST_NOTE =
  "segmentHint adds a mesh smartsegment task on the generated GLB (55 credits at list price), then rigs the segmented file; both are in the estimate.";

/** smartsegment's comma-separated labels as a list, or undefined when it returned none. */
export function labelsOf(prompt: unknown): string[] | undefined {
  if (typeof prompt !== "string") return undefined;
  const labels = prompt.split(",").map((s) => s.trim()).filter(Boolean);
  return labels.length ? labels : undefined;
}

/**
 * smartsegment returns its labels in one list and the parts as GLB nodes
 * named tripo_part_N, with nothing that ties one to the other. In real jobs
 * the node order differed from the label order (for "hair, head, shirt, arms,
 * hands, leggings, feet", tripo_part_2 was the feet and tripo_part_4 the
 * shirt), so the plugin does not rename nodes or guess a label per part.
 */
export const LABEL_ORDER_NOTE =
  "smartsegment's labels are not in node order, so each part's label is null. Match a label to a part by its bounds " +
  "(meters, glTF axes: Y up, the model faces +X) or by looking at it; the material names the Unreal section.";

/**
 * The parts of the imported model: its GLB when the model is one (the rig
 * keeps tripo_part_N and the part order), else the segmented GLB.
 */
function partsOf(modelFile: string, segmentedGlb: string, warnings: string[]): Record<string, unknown>[] | undefined {
  const file = extname(modelFile).toLowerCase() === ".glb" ? modelFile : segmentedGlb;
  try {
    return readGlbParts(file).map((p) => ({ node: p.node, label: null, material: p.material, bounds: p.bounds, verts: p.verts, tris: p.tris }));
  } catch (e) {
    warnings.push(`Could not read the parts of ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

/** The estimate a job recorded, or for a job.json written before every step was priced, its generation estimate. */
function estimateOf(job: Job): Record<string, unknown> | undefined {
  if (job.estimate) return { ...job.estimate };
  return job.plan ? { credits: job.plan.creditEstimate, notes: job.plan.notes, scope: "generation step only (recorded by an earlier version)" } : undefined;
}

/** The settings a run uses, exactly as sent: the options that shape it plus the CLI's own request bodies. */
function settingsOf(
  o: Options,
  args: string[],
  plan: PlanSummary | undefined,
  from?: { loadout?: string; sources: Sources },
): Record<string, unknown> {
  return {
    loadout: from?.loadout,
    sources: from?.sources,
    model: plan?.model ?? o.model ?? (o.task ? "(set by the task being continued)" : DEFAULT_MODEL),
    modelChoice: o.model ? "explicit" : "default: the cheapest model the CLI can price",
    format: o.format ?? "glb",
    rig: o.rig !== false,
    rigType: o.rig !== false ? (o.rigType ?? "biped") : undefined,
    spec: o.rig !== false && (o.rigType ?? "biped") === "biped" ? (o.spec ?? "unreal") : undefined,
    animation: o.animation,
    pbr: pbrOn(o),
    segmentHint: o.segmentHint,
    fitTo: o.fitTo,
    scenario: args.includes("--for") ? args[args.indexOf("--for") + 1] : undefined,
    chain: args.includes("--then") ? args[args.indexOf("--then") + 1] : undefined,
    params: o.params,
    steps: plan?.steps,
    command: ["tripo", ...args].join(" "),
  };
}

/** The asset(import_model) call that imports a file, ready to run. */
export function importCallFor(params: Record<string, unknown>): string {
  return assetCall("import_model", params, ["filePath", "kind", "destination", "name"]);
}

/** The asset(fit_rigged_mesh_to_skeleton) call fitTo makes, ready to run. */
export function fitCallFor(params: Record<string, unknown>): string {
  return assetCall("fit_rigged_mesh_to_skeleton", params, ["sourceFile", "referenceMesh", "targetSkeleton", "destination", "targetHeight", "pieceNodes", "namePrefix"]);
}

function assetCall(action: string, params: Record<string, unknown>, order: string[]): string {
  const keys = [...order.filter((k) => params[k] !== undefined), ...Object.keys(params).filter((k) => !order.includes(k) && params[k] !== undefined)];
  return `asset(action="${action}", ${keys.map((k) => `${k}=${JSON.stringify(params[k])}`).join(", ")})`;
}

/**
 * The fit action's parameters for fitTo. Without pieceNodes the action names
 * its one mesh after the source file, so the caller passes a copy named after
 * the job (giving SKM_<name>); with pieces the prefix carries the job name.
 */
export function fitParamsFor(
  fit: FitTo,
  sourceFile: string,
  name: string,
  importParams: Record<string, unknown>,
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    sourceFile,
    referenceMesh: fit.referenceMesh,
    targetSkeleton: fit.targetSkeleton,
    destination: fit.destination ?? importParams.destination ?? "/Game/Tripo",
    targetHeight: fit.targetHeight ?? "match",
  };
  if (fit.pieceNodes) params.pieceNodes = fit.pieceNodes;
  params.namePrefix = fit.namePrefix ?? (fit.pieceNodes ? `SKM_${name}_` : "SKM_");
  if (fit.replaceExisting !== undefined) params.replaceExisting = fit.replaceExisting;
  if (importParams.save !== undefined) params.save = importParams.save;
  return params;
}

function waitForExit(child: ChildProcess | undefined, pid: number | undefined, ms: number): Promise<boolean> {
  if (child) {
    if (child.exitCode !== null) return Promise.resolve(true);
    return new Promise((done) => {
      const timer = setTimeout(() => done(false), ms);
      child.once("exit", () => {
        clearTimeout(timer);
        done(true);
      });
    });
  }
  return new Promise((done) => {
    const until = Date.now() + ms;
    const tick = () => {
      if (!isAlive(pid)) return done(true);
      if (Date.now() >= until) return done(false);
      setTimeout(tick, Math.min(POLL_MS, Math.max(0, until - Date.now())));
    };
    tick();
  });
}

export default class Generate extends UeMcpTask<Options> {
  get taskName(): string { return "tripo.generate"; }

  async execute(): Promise<TaskResult> {
    // A loadout supplies defaults; the call's own options win over it.
    const resolved = resolveOptions(this.options as Record<string, unknown>, loadoutsFrom(configOf(this)));
    const o = resolved.options as Options;
    const waitMs = o.wait === false ? 0 : (o.waitSec ?? DEFAULT_WAIT_SEC) * 1000;

    if (o.resume) return this.resume(o, waitMs);

    const images = imagesOf(o);
    const viewsGiven = o.views && Object.keys(o.views).length > 0;
    const given = [o.prompt ? 1 : 0, images.length ? 1 : 0, viewsGiven ? 1 : 0, o.task ? 1 : 0].reduce((a, b) => a + b, 0);
    if (given !== 1) throw new Error("Pass exactly one of prompt, images, views or task.");
    if (images.length > 4) throw new Error("images takes one image, or 2 to 4 views of the same object.");
    if (o.segmentHint && (o.task || o.then != null)) {
      throw new Error("segmentHint segments the model this call generates, so it cannot be combined with task or then.");
    }
    if (o.task && !chainFor(o)) {
      throw new Error("A task ref needs at least one step: keep rig=true, set format=fbx, retexture=true, or pass then.");
    }
    const fitCheck = o.fitTo !== undefined ? checkFitTo(o.fitTo, o) : undefined;

    const base = workDir(this.ctx?.project?.projectDir);
    const firstImage = images[0] ?? (viewsGiven ? Object.values(o.views!)[0] : undefined);
    const hint = o.name ?? o.prompt ?? (firstImage ? basename(firstImage, extname(firstImage)) : `Tripo_${o.task!.slice(0, 8)}`);
    const jobDir = freshJobDir(base, sanitizeAssetName(hint));
    const name = basename(jobDir);

    // Multiview inputs: named by view, prepared into the job folder before upload.
    const warnings: string[] = [];
    let viewFiles: string[] | undefined;
    let prepared: PrepareSummary | undefined;
    const found = resolveViews(o.views, images);
    if (found) {
      const viewsDir = join(jobDir, "views");
      if (found.remote) {
        viewFiles = VIEW_KEYS.filter((k) => found.views[k]).map((k) => found.views[k]!);
        warnings.push("A view is a URL, so the images were not prepared. Download them to run prepare_images first.");
      } else if (o.prepareImages !== false) {
        const r = await prepareViews({ views: found.views, outDir: viewsDir });
        viewFiles = VIEW_KEYS.filter((k) => r.files[k]).map((k) => r.files[k]!);
        prepared = { outDir: r.outDir, files: r.files, canvas: r.canvas, scale: r.scale, warnings: r.warnings };
        warnings.push(...r.warnings);
      } else {
        // Unprepared: copy under the view's name so the CLI reads the view from
        // the file name, never from the position.
        mkdirSync(viewsDir, { recursive: true });
        viewFiles = [];
        for (const k of VIEW_KEYS) {
          const src = found.views[k];
          if (!src) continue;
          const dest = join(viewsDir, `${k}${extname(src) || ".png"}`);
          copyFileSync(src, dest);
          viewFiles.push(dest);
        }
      }
    }
    const args = makeArgs(o, jobDir, viewFiles);

    // Free pre-flight: the CLI's own plan, with no upload and no credits.
    const planRun = await runCli([...args, "--dry-run"], { cwd: base, timeoutMs: 60_000 });
    const rawPlan = planRun.json as Record<string, unknown> | undefined;
    const havePlan = !!rawPlan && rawPlan.dry_run === true;
    const plan = havePlan ? planSummary(rawPlan!) : undefined;
    warnings.push(...resolved.warnings, ...(fitCheck?.warnings ?? []));
    const settings = settingsOf(o, args, plan, { loadout: resolved.loadout, sources: resolved.sources });
    if (resolved.guidance) settings.loadoutGuidance = resolved.guidance;
    const estimate = plan ? estimateFor(o, plan) : undefined;

    if (o.dryRun) {
      if (!havePlan) throw new Error(`tripo make --dry-run exited ${planRun.exitCode} without a plan.\n${tail(planRun.stderr)}`);
      const data = {
        status: "dry_run",
        args: [...args, "--dry-run"],
        plan: rawPlan,
        settings,
        creditEstimate: estimate,
        preparedImages: prepared,
        warnings,
        import: importOptions(o, name),
        fit: fitCheck ? this.fitPlan(fitCheck.fit, jobDir, name, importOptions(o, name)) : undefined,
        message:
          `Nothing was spent. The whole job is estimated at ${describeEstimate(estimate!)}, at Tripo's list prices. ` +
          (fitCheck
            ? `After rigging, asset(fit_rigged_mesh_to_skeleton) fits the model onto ${fitCheck.fit.targetSkeleton} in the editor, for 0 credits (it needs ue-mcp ${FIT_MIN_SERVER} or later). `
            : "") +
          `Run the same call without dryRun to generate.`,
      };
      if (rawPlan!.valid === false) {
        return { success: false, data, error: new Error(`The plan is not valid: ${(rawPlan!.errors as string[] | undefined)?.join("; ")}`) };
      }
      return { success: true, data };
    }
    if (havePlan && rawPlan!.valid === false) {
      throw new Error(`The plan is not valid, so nothing was submitted: ${(rawPlan!.errors as string[] | undefined)?.join("; ")}`);
    }
    if (!havePlan) warnings.push("The pre-flight plan was unavailable, so this run has no credit estimate.");

    mkdirSync(jobDir, { recursive: true });
    const child = startDetached(args, { cwd: base, stdoutFile: join(jobDir, "make.json"), stderrFile: join(jobDir, "make.log") });
    const job: Job = {
      name, args, cwd: base, pid: child.pid, startedAt: new Date().toISOString(), import: importOptions(o, name),
      plan, estimate, settings, prepared, warnings,
      segment: o.segmentHint ? { hint: o.segmentHint, chain: afterSegmentChain(o), rig: o.rig !== false } : undefined,
      fit: fitCheck?.fit,
    };
    writeFileSync(join(jobDir, "job.json"), JSON.stringify(job, null, 2));
    this.logger?.info?.(`tripo make started (pid ${child.pid}) into ${jobDir}`);

    const done = await waitForExit(child, child.pid, waitMs);
    return done ? this.finish(jobDir, job, o) : this.pending(jobDir, job);
  }

  private async resume(o: Options, waitMs: number): Promise<TaskResult> {
    const base = workDir(this.ctx?.project?.projectDir);
    const jobDir = isAbsolute(o.resume!) ? o.resume! : resolve(base, o.resume!);
    const jobFile = join(jobDir, "job.json");
    if (!existsSync(jobFile)) {
      throw new Error(`No generate job at ${jobDir}. Pass the jobDir a pending generate returned.`);
    }
    const job = JSON.parse(readFileSync(jobFile, "utf8")) as Job;
    const done = await waitForExit(undefined, job.pid, waitMs);
    return done ? this.finish(jobDir, job, o) : this.pending(jobDir, job);
  }

  private pending(jobDir: string, job: Job): TaskResult {
    const ids = taskIdsInLog(readText(join(jobDir, "make.log")));
    const last = ids[ids.length - 1];
    return {
      success: true,
      data: {
        status: "pending",
        name: job.name,
        jobDir,
        pid: job.pid,
        taskIds: ids,
        settings: job.settings,
        creditEstimate: estimateOf(job),
        preparedImages: job.prepared,
        resume: { action: "generate", resume: jobDir },
        message:
          `tripo make is still running and keeps going on its own. ` +
          `tripo(action="generate", resume=${JSON.stringify(jobDir)}) waits for it and imports the model.` +
          (last ? ` tripo(action="cli", args=["task","get","${last}"]) shows the current task.` : ""),
      },
    };
  }

  private async finish(jobDir: string, job: Job, o: Options): Promise<TaskResult> {
    const log = readText(join(jobDir, "make.log"));
    const ids = taskIdsInLog(log);
    const result = parseJsonLine(readText(join(jobDir, "make.json"))) as Record<string, unknown> | undefined;

    if (!result) {
      throw new Error(
        `tripo make ended without a result.` +
          (ids.length ? ` Tasks it created: ${ids.join(", ")}. Download the last one with ` +
            `tripo(action="cli", args=["task","get","${ids[ids.length - 1]}","--download","-o",${JSON.stringify(jobDir)}]), ` +
            `then import it with asset(action="import_model").` : "") +
          `\nlog:\n${tail(stripAnsi(log))}`,
      );
    }
    if (result.error) {
      const parts = [`tripo make failed (exit ${result.exit_code ?? "?"}): ${result.error}`];
      if (result.suggestion) parts.push(`Suggestion: ${result.suggestion}`);
      const taskId = (result.task_id as string | undefined) ?? ids[ids.length - 1];
      if (taskId) {
        parts.push(
          `Task: ${taskId}. If it is still running or only the download failed, ` +
            `tripo(action="cli", args=["task","watch","${taskId}","--download","-o",${JSON.stringify(jobDir)}]) fetches it, ` +
            `then asset(action="import_model") imports the file.`,
        );
      }
      parts.push(`log:\n${tail(stripAnsi(log))}`);
      throw new Error(parts.join("\n"));
    }

    const warnings: string[] = [...(job.warnings ?? [])];
    let modelFile = result.model_file as string | undefined;
    const params: Record<string, unknown> = { ...job.import };
    for (const k of IMPORT_PASS) if (o[k] !== undefined) params[k] = o[k];
    if (o.destination) params.destination = o.destination;
    if (o.kind) params.kind = o.kind;

    // Whether the file imported last carries the rig, which a fit needs.
    // With segmentHint the first make does not rig; the segment stage says whether its make did.
    let rigged = !job.segment && job.settings?.rig !== false;
    if (!modelFile && result.source_model_file) {
      modelFile = result.source_model_file as string;
      warnings.push("The chain stopped early (the model may not be riggable), so the unrigged source model is imported as a static mesh.");
      params.kind = "static";
      rigged = false;
    }
    if (!modelFile) throw new Error(`tripo make succeeded but reported no model_file: ${JSON.stringify(result)}`);
    modelFile = resolve(job.cwd, modelFile);
    params.filePath = modelFile;

    const breakdown = (result.credits_breakdown as Array<{ task_id: string }> | undefined) ?? [];
    const taskIds = breakdown.length ? breakdown.map((b) => b.task_id) : ids.length ? ids : [result.task_id];
    // Save the raw generation task's files (the GLB and preview.png) before
    // anything else, independent of any conversion the chain ran.
    const raw = await this.saveRaw(String(taskIds[0] ?? result.task_id), taskIds.length > 1 ? join(jobDir, "source") : jobDir, job.cwd, warnings);
    const previewFile = raw.preview ?? (result.preview ? resolve(job.cwd, String(result.preview)) : undefined);
    let credits = result.credits_consumed as number | undefined;
    // The CLI lists a breakdown only when more than one task billed; a single
    // task still goes in, so the breakdown names every step that was paid for.
    let creditsBreakdown: Array<Record<string, unknown>> = breakdown.length
      ? (breakdown as unknown as Array<Record<string, unknown>>)
      : typeof credits === "number"
        ? [{ task_id: result.task_id, type: result.type, credits_consumed: credits }]
        : [];
    let segmentation: Record<string, unknown> | undefined;
    if (job.segment) {
      const glb = raw.glb ?? (extname(modelFile).toLowerCase() === ".glb" ? modelFile : undefined);
      const seg = await this.segmentStage(job.segment, glb, jobDir, job.cwd, warnings);
      segmentation = seg.segmentation;
      if (seg.modelFile) {
        modelFile = seg.modelFile;
        params.filePath = modelFile;
        if (!seg.rigged && job.segment.rig) params.kind = "static";
        rigged = seg.rigged;
      }
      if (seg.credits) {
        credits = (credits ?? 0) + seg.credits;
        creditsBreakdown = [...creditsBreakdown, ...(seg.breakdown as Array<Record<string, unknown>>)];
      }
    }
    const estimate = job.estimate;
    const files = { glb: raw.glb, preview: previewFile, modelFile, jobDir };
    // fitTo's pieceNodes name parts by node, so a fit job lists them even unsegmented.
    const parts = segmentation?.file
      ? partsOf(modelFile, String(segmentation.file), warnings)
      : job.fit && extname(modelFile).toLowerCase() === ".glb"
        ? partsOf(modelFile, modelFile, warnings)
        : undefined;

    const summary = {
      name: job.name,
      jobDir,
      modelFile,
      glb: raw.glb,
      preview: previewFile,
      files,
      downloadLinks: raw.expiry
        ? {
            expiresAt: raw.expiry.expiresAt,
            note: raw.expiry.fromApi
              ? "The signed download links Tripo returned stop working at expiresAt. The files are already on disk."
              : "Tripo's download links last about 8 days. The files are already on disk.",
          }
        : undefined,
      taskId: result.task_id,
      taskIds,
      credits,
      creditsBreakdown: annotateBreakdown(creditsBreakdown, estimate),
      segmentation,
      parts,
      settings: job.settings,
      creditEstimate: estimateOf(job),
      preparedImages: job.prepared,
    };

    // fitTo: the fit action imports the rigged model onto the project skeleton
    // in place of import_model. When it cannot run, the model is imported as it
    // is below, and the result carries the fit call to make next.
    let fit: Record<string, unknown> | undefined;
    if (job.fit) {
      fit = await this.fitStage(job.fit, job.name, modelFile, jobDir, params, rigged, parts, warnings);
      if (fit.status === "fitted") {
        const assets = (fit.assets as Array<{ assetPath?: string }> | undefined) ?? [];
        return {
          success: true,
          data: {
            status: "imported",
            ...summary,
            import: { kind: "skeletal", via: "asset(fit_rigged_mesh_to_skeleton)", skeleton: job.fit.targetSkeleton, assets: assets.map((a) => a.assetPath) },
            fit,
            warnings,
          },
        };
      }
    }

    // Credits are spent by now, so an import problem never throws: the files
    // and the exact call that imports them go back to the agent instead.
    let imported: Record<string, unknown> | undefined;
    let importError: string | undefined;
    try {
      const res = await this.call("asset.import_model", params);
      if (res.success) imported = (res.data ?? {}) as Record<string, unknown>;
      else importError = res.error?.message ?? JSON.stringify(res.data ?? {});
    } catch (e) {
      importError = e instanceof Error ? e.message : String(e);
    }

    if (!imported) {
      const importCall = importCallFor(params);
      return {
        success: true,
        data: {
          status: "generated",
          ...summary,
          importCall,
          importParams: params,
          importError,
          fit,
          fitCall: fit?.call,
          warnings,
          message:
            `Generated and saved to ${jobDir}; ${summary.credits ?? "?"} credits were spent. The automatic import did not run (${importError}). ` +
            (fit?.call
              ? `Fit it onto the project skeleton next with ${fit.call}, which imports it; or import it as it is with ${importCall}.`
              : `Import it next with ${importCall}.`) +
            ` asset(import_model) needs ue-mcp 1.4.16-beta.10 or later.`,
        },
      };
    }
    if (Array.isArray(imported.warnings)) warnings.push(...imported.warnings.map(String));
    return { success: true, data: { status: "imported", ...summary, import: imported, fit, fitCall: fit?.call, warnings } };
  }

  /** What the dry run says the fit will do: the call it makes once the rigged model exists. */
  private fitPlan(fit: FitTo, jobDir: string, name: string, importParams: Record<string, unknown>): Record<string, unknown> {
    const params = fitParamsFor(fit, join(jobDir, "fit", `${name}.glb`), name, importParams);
    return {
      action: "asset(fit_rigged_mesh_to_skeleton)",
      credits: 0,
      minServerVersion: FIT_MIN_SERVER,
      params,
      note:
        "Runs after rigging, on a copy of the rigged model named after the job, in place of asset(import_model). " +
        "If the action is missing or fails, the rigged model is imported as it is and the result carries this call to make next.",
    };
  }

  /**
   * Runs the fit on the rigged model. Never throws: credits are spent by now,
   * so a fit that cannot run comes back as status not_fitted (or skipped) with
   * the reason and the ready call, and the caller imports the model as it is.
   */
  private async fitStage(
    fit: FitTo,
    name: string,
    modelFile: string,
    jobDir: string,
    importParams: Record<string, unknown>,
    rigged: boolean,
    parts: Record<string, unknown>[] | undefined,
    warnings: string[],
  ): Promise<Record<string, unknown>> {
    if (!rigged) {
      const reason = "the model that came back is not rigged, and the fit needs a rigged model";
      warnings.push(`fitTo did not run: ${reason}. It is imported as it is.`);
      return { status: "skipped", reason };
    }
    // Without pieceNodes the fit names its one mesh after the file, so it gets
    // a copy named after the job rather than Tripo's model.glb.
    let sourceFile = modelFile;
    if (!fit.pieceNodes) {
      try {
        const dir = join(jobDir, "fit");
        mkdirSync(dir, { recursive: true });
        sourceFile = join(dir, `${name}${extname(modelFile)}`);
        copyFileSync(modelFile, sourceFile);
      } catch (e) {
        sourceFile = modelFile;
        warnings.push(`Could not copy the rigged model for the fit (${e instanceof Error ? e.message : String(e)}), so its mesh is named after ${basename(modelFile)}.`);
      }
    }
    const params = fitParamsFor(fit, sourceFile, name, importParams);
    const call = fitCallFor(params);

    // A piece name the model does not have makes the fit refuse; say which
    // names it has, from the parts list, before the call is made.
    if (fit.pieceNodes && parts) {
      const known = new Set(parts.flatMap((p) => [p.node, p.material].filter((v): v is string => typeof v === "string")));
      const missing = Object.values(fit.pieceNodes).flat().filter((n) => !known.has(n));
      if (missing.length) {
        warnings.push(`fitTo.pieceNodes names ${missing.join(", ")}, which the model's parts do not have. Its parts are ${[...known].join(", ")}.`);
      }
    }

    let error: string;
    try {
      const res = await this.call(FIT_ACTION, params);
      if (res.success) {
        const data = { ...((res.data ?? {}) as Record<string, unknown>) };
        if (Array.isArray(data.warnings)) warnings.push(...data.warnings.map(String));
        const { assets, finalHeightCm, warnings: _w, ...report } = data;
        return { status: "fitted", assets, finalHeightCm, report, params, call };
      }
      error = res.error?.message ?? JSON.stringify(res.data ?? {});
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    warnings.push(
      `fitTo did not run (${error}). The rigged model is imported as it is, on its own skeleton. ` +
        `Fit it onto ${fit.targetSkeleton} next with ${call}. asset(fit_rigged_mesh_to_skeleton) needs ue-mcp ${FIT_MIN_SERVER} or later.`,
    );
    return { status: "not_fitted", error, params, call };
  }

  /**
   * Garment separation. make's --then chain has no smartsegment step, so it runs
   * as its own CLI calls: `mesh smartsegment` on the generated GLB, then a make
   * of the segmented file with the rig chain. Credits are already spent by now,
   * so a failure here returns what exists instead of throwing.
   */
  private async segmentStage(
    seg: NonNullable<Job["segment"]>,
    glb: string | undefined,
    jobDir: string,
    cwd: string,
    warnings: string[],
  ): Promise<{ segmentation: Record<string, unknown>; modelFile?: string; rigged: boolean; credits: number; breakdown: unknown[] }> {
    const none = { rigged: false, credits: 0, breakdown: [] as unknown[] };
    if (!glb) {
      warnings.push("segmentHint did not run: the generation produced no GLB to segment.");
      return { ...none, segmentation: { status: "skipped", hint: seg.hint } };
    }
    const segDir = join(jobDir, "segment");
    const r = await runCli(
      withAddedFlags(["mesh", "smartsegment", glb, "--seg-type", "model", "--hint", seg.hint, "-o", segDir]),
      { cwd, timeoutMs: SEGMENT_TIMEOUT_MS },
    ).catch((e: Error) => ({ exitCode: -1, stdout: "", stderr: e.message, json: undefined, timedOut: false }));
    const sj = r.json as Record<string, any> | undefined;
    if (r.exitCode !== 0 || !sj || sj.error) {
      const why = sj?.error ?? (tail(r.stderr) || `exit ${r.exitCode}`);
      warnings.push(`mesh smartsegment failed (${why}). The unsegmented model is imported and the rig steps did not run; ` +
        `tripo(action="cli", args=["mesh","smartsegment","${glb}","--seg-type","model","--hint",${JSON.stringify(seg.hint)}]) retries it.`);
      return { ...none, segmentation: { status: "failed", hint: seg.hint, error: String(why) }, modelFile: glb };
    }
    const outDir = resolve(cwd, String(sj.output_dir ?? segDir));
    const segFiles = ((sj.files as string[] | undefined) ?? []).map((f) => resolve(outDir, f));
    const segGlb = segFiles.find((f) => extname(f).toLowerCase() === ".glb") ??
      (sj.model_file ? resolve(cwd, String(sj.model_file)) : undefined);
    const segCredits = Number(sj.credits_consumed ?? 0);
    const breakdown: unknown[] = [{ task_id: sj.task_id, type: sj.type ?? "smartsegment_model", credits_consumed: segCredits }];
    // The labels are the task's output.prompt, which the smartsegment command's
    // own result leaves out; task get returns it, free.
    const prompt = typeof sj.prompt === "string" ? sj.prompt : await this.segmentLabels(String(sj.task_id), cwd);
    const segmentation: Record<string, unknown> = {
      status: "segmented", hint: seg.hint, taskId: sj.task_id, credits: segCredits, file: segGlb, prompt,
      labels: labelsOf(prompt),
      labelOrder: LABEL_ORDER_NOTE,
    };
    if (!segGlb) {
      warnings.push("mesh smartsegment succeeded but returned no GLB, so the unsegmented model is imported and the rig steps did not run.");
      return { rigged: false, credits: segCredits, breakdown, segmentation, modelFile: glb };
    }
    if (!seg.chain) return { rigged: false, credits: segCredits, breakdown, segmentation, modelFile: segGlb };

    const rigDir = join(jobDir, "rigged");
    const m = await runCli(withAddedFlags(["make", segGlb, "--then", seg.chain, "-o", rigDir]), { cwd, timeoutMs: RIG_TIMEOUT_MS })
      .catch((e: Error) => ({ exitCode: -1, stdout: "", stderr: e.message, json: undefined, timedOut: false }));
    const mj = m.json as Record<string, any> | undefined;
    if (m.exitCode !== 0 || !mj || mj.error || !mj.model_file) {
      const why = mj?.error ?? (tail(m.stderr) || `exit ${m.exitCode}`);
      warnings.push(`Rigging the segmented model failed (${why}). The segmented GLB is imported as a static mesh; ` +
        `tripo(action="cli", args=["make","${segGlb}","--then","${seg.chain}"]) retries the rig.`);
      segmentation.rigError = String(why);
      return { rigged: false, credits: segCredits + Number(mj?.credits_consumed ?? 0), breakdown, segmentation, modelFile: segGlb };
    }
    const rigCredits = Number(mj.credits_consumed ?? 0);
    breakdown.push(...((mj.credits_breakdown as unknown[] | undefined) ?? [{ task_id: mj.task_id, type: mj.type, credits_consumed: rigCredits }]));
    if (typeof mj.normalize_scale === "number") {
      segmentation.normalizeScale = mj.normalize_scale;
      if (mj.normalize_scale !== 1) {
        warnings.push(`Tripo re-imported the segmented file for rigging and rescaled it by ${mj.normalize_scale} (final size = original size x ${mj.normalize_scale}). Check the scale after import.`);
      }
    }
    return {
      rigged: seg.rig,
      credits: segCredits + rigCredits,
      breakdown,
      segmentation: { ...segmentation, rigCredits },
      modelFile: resolve(cwd, String(mj.model_file)),
    };
  }

  /** smartsegment's part labels (its output.prompt), or undefined when task get cannot say. */
  private async segmentLabels(taskId: string, cwd: string): Promise<string | undefined> {
    try {
      const r = await runCli(withAddedFlags(["task", "get", taskId]), { cwd, timeoutMs: 60_000 });
      const out = (r.json as { output?: { prompt?: unknown } } | undefined)?.output;
      return typeof out?.prompt === "string" ? out.prompt : undefined;
    } catch {
      return undefined;
    }
  }

  /** `tripo task get <id> --download` into dir. Never throws: the run already succeeded. */
  private async saveRaw(
    taskId: string,
    dir: string,
    cwd: string,
    warnings: string[],
  ): Promise<{ glb?: string; preview?: string; expiry?: { expiresAt: string; fromApi: boolean } }> {
    try {
      const r = await runCli(withAddedFlags(["task", "get", taskId, "--download", "-o", dir]), { cwd, timeoutMs: 120_000 });
      const detail = r.json as { files?: string[]; output?: unknown; error?: string } | undefined;
      if (r.exitCode !== 0 || !detail || detail.error) {
        warnings.push(`Saving task ${taskId}'s files failed: ${detail?.error ?? (tail(r.stderr) || `exit ${r.exitCode}`)}. ` +
          `tripo(action="cli", args=["task","get","${taskId}","--download","-o",${JSON.stringify(dir)}]) retries it.`);
        return {};
      }
      const files = (detail.files ?? []).map((f) => resolve(cwd, f));
      return {
        glb: files.find((f) => extname(f).toLowerCase() === ".glb"),
        preview: files.find((f) => basename(f).toLowerCase() === "preview.png"),
        expiry: linkExpiry(detail.output),
      };
    } catch (e) {
      warnings.push(`Saving task ${taskId}'s files failed: ${e instanceof Error ? e.message : String(e)}`);
      return {};
    }
  }
}
