/**
 * tripo.generate - prompt, image(s) or a task ref to an imported Unreal asset.
 *
 * Builds one `tripo make` command with Unreal defaults, runs it detached with
 * its output under <project>/Saved/Tripo/<name>, and hands the downloaded
 * model to core asset(import_model). When make outlasts the call's wait, the
 * result is pending and `generate(resume=<jobDir>)` picks it up later; the
 * CLI process keeps running on its own in the meantime.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
}

/** What job.json records, so resume needs nothing but the job folder. */
interface Job {
  name: string;
  args: string[];
  cwd: string;
  pid?: number;
  startedAt: string;
  import: Record<string, unknown>;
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

/** The --then chain for these options, or "" when make needs none. */
export function chainFor(o: Options): string {
  if (o.then != null) return o.then;
  const steps: string[] = [];
  const pbr = o.pbr !== false;
  if (o.retexture) steps.push(pbr ? "texture:pbr=true" : "texture");
  if (o.rig !== false) {
    steps.push("rig-check");
    const rigType = o.rigType ?? "biped";
    if (rigType === "auto") steps.push("rig");
    else if (rigType === "biped") steps.push(`rig:rig_type=biped,spec=${o.spec ?? "unreal"}`);
    else steps.push(`rig:rig_type=${rigType}`);
    if (o.animation) steps.push(`retarget:animation=${presetName(o.animation)}`);
  }
  if ((o.format ?? "fbx") === "fbx") steps.push("convert:fbx");
  return steps.join(",");
}

/** The full `tripo make` argument list generate runs. */
export function makeArgs(o: Options, outDir: string): string[] {
  const inputs = o.prompt ? [o.prompt] : o.task ? [o.task] : imagesOf(o);
  const args = ["make", ...inputs];
  const chain = chainFor(o);
  // --for sets generation defaults; it means nothing for a task ref, and with
  // rig=false and glb its own convert step is not wanted.
  if (!o.task && (chain || o.rig !== false)) args.push("--for", o.rig !== false ? "anim" : "game-pc");
  if (chain) args.push("--then", chain);
  args.push("-p", `pbr=${o.pbr !== false}`);
  if (o.model) args.push("--model", o.model);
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
    const o = this.options;
    const waitMs = o.wait === false ? 0 : (o.waitSec ?? DEFAULT_WAIT_SEC) * 1000;

    if (o.resume) return this.resume(o, waitMs);

    const images = imagesOf(o);
    const given = [o.prompt ? 1 : 0, images.length ? 1 : 0, o.task ? 1 : 0].reduce((a, b) => a + b, 0);
    if (given !== 1) throw new Error("Pass exactly one of prompt, images or task.");
    if (images.length > 4) throw new Error("images takes one image, or 2 to 4 views of the same object.");
    if (o.task && !chainFor(o)) {
      throw new Error("A task ref needs at least one step: keep rig=true, set format=fbx, retexture=true, or pass then.");
    }

    const base = workDir(this.ctx?.project?.projectDir);
    const hint = o.name ?? o.prompt ?? (images[0] ? basename(images[0], extname(images[0])) : `Tripo_${o.task!.slice(0, 8)}`);
    const jobDir = freshJobDir(base, sanitizeAssetName(hint));
    const name = basename(jobDir);
    const args = makeArgs(o, jobDir);

    if (o.dryRun) {
      const r = await runCli(args, { cwd: base, timeoutMs: 60_000 });
      const plan = r.json as Record<string, unknown> | undefined;
      if (!plan || plan.dry_run !== true) {
        throw new Error(`tripo make --dry-run exited ${r.exitCode} without a plan.\n${tail(r.stderr)}`);
      }
      const data = { status: "dry_run", args, plan, import: importOptions(o, name) };
      if (plan.valid === false) {
        return { success: false, data, error: new Error(`The plan is not valid: ${(plan.errors as string[] | undefined)?.join("; ")}`) };
      }
      return { success: true, data };
    }

    mkdirSync(jobDir, { recursive: true });
    const child = startDetached(args, { cwd: base, stdoutFile: join(jobDir, "make.json"), stderrFile: join(jobDir, "make.log") });
    const job: Job = { name, args, cwd: base, pid: child.pid, startedAt: new Date().toISOString(), import: importOptions(o, name) };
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

    const warnings: string[] = [];
    let modelFile = result.model_file as string | undefined;
    const params: Record<string, unknown> = { ...job.import };
    for (const k of IMPORT_PASS) if (o[k] !== undefined) params[k] = o[k];
    if (o.destination) params.destination = o.destination;
    if (o.kind) params.kind = o.kind;

    if (!modelFile && result.source_model_file) {
      modelFile = result.source_model_file as string;
      warnings.push("The chain stopped early (the model may not be riggable), so the unrigged source model is imported as a static mesh.");
      params.kind = "static";
    }
    if (!modelFile) throw new Error(`tripo make succeeded but reported no model_file: ${JSON.stringify(result)}`);
    modelFile = resolve(job.cwd, modelFile);
    params.filePath = modelFile;

    const breakdown = (result.credits_breakdown as Array<{ task_id: string }> | undefined) ?? [];
    const taskIds = breakdown.length ? breakdown.map((b) => b.task_id) : ids.length ? ids : [result.task_id];
    const summary = {
      name: job.name,
      jobDir,
      modelFile,
      preview: result.preview,
      taskId: result.task_id,
      taskIds,
      credits: result.credits_consumed,
      creditsBreakdown: result.credits_breakdown,
    };

    const res = await this.call("asset.import_model", params);
    if (!res.success) {
      const why = res.error?.message ?? JSON.stringify(res.data ?? {});
      throw new Error(
        `asset(import_model) failed for ${modelFile}: ${why}. The file is still on disk; retry with ` +
          `asset(action="import_model", filePath=${JSON.stringify(modelFile)}, kind="${params.kind}"). ` +
          `import_model needs ue-mcp 1.4.16-beta.10 or later.`,
      );
    }
    const imported = (res.data ?? {}) as Record<string, unknown>;
    if (Array.isArray(imported.warnings)) warnings.push(...imported.warnings.map(String));
    return { success: true, data: { status: "imported", ...summary, import: imported, warnings } };
  }
}
