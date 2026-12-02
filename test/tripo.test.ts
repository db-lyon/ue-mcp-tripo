/**
 * The plugin against a fake tripo-cli (test/fixtures/fake-tripo.mjs) and a
 * mocked core import. Nothing here reaches Tripo or an editor; the fake
 * mimics the real CLI's output contract as documented by `tripo docs`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Cli from "../src/tasks/Cli.js";
import LoginStart from "../src/tasks/LoginStart.js";
import LoginPoll from "../src/tasks/LoginPoll.js";
import AuthStatus from "../src/tasks/AuthStatus.js";
import SetKey from "../src/tasks/SetKey.js";
import ClearKey from "../src/tasks/ClearKey.js";
import Generate, { afterSegmentChain, chainFor, labelsOf, linkExpiry, makeArgs } from "../src/tasks/Generate.js";
import { readGlbParts } from "../src/shared/glb.js";
import PrepareImages from "../src/tasks/PrepareImages.js";
import { drawFigure } from "./helpers/figures.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-tripo.mjs");

type Result = { success: boolean; data?: Record<string, unknown>; error?: Error };
type AnyTask = { run(): Promise<Result> };

let projectDir: string;
let recordFile: string;
let saved: string;

function make<T>(
  Ctor: new (ctx: never, o: never) => T,
  options: Record<string, unknown>,
  importResult?: { success: boolean; data?: unknown; error?: Error },
) {
  const task = new Ctor({ executionPhase: "task", project: { projectDir } } as never, options as never);
  const call = vi.fn(async (_name: string, params: Record<string, unknown>) =>
    importResult ?? {
      success: true,
      data: { kind: params.kind, mesh: `/Game/Tripo/${params.name}`, warnings: ["no materials found"] },
    },
  );
  (task as unknown as { call: typeof call }).call = call;
  return { task: task as unknown as AnyTask, call };
}

function recorded(): Array<{ argv: string[]; cwd: string; apiKey: string | null }> {
  if (!existsSync(recordFile)) return [];
  return readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
}

/** The `tripo make` that generate really ran, not its dry-run pre-flight. */
function makeRun() {
  return recorded().find((r) => r.argv[0] === "make" && !r.argv.includes("--dry-run"))!;
}

beforeEach(() => {
  projectDir =mkdtempSync(join(tmpdir(), "tripo-proj-"));
  saved = join(projectDir, "Saved", "Tripo");
  recordFile = join(projectDir, "record.jsonl");
  process.env.UE_MCP_TRIPO_CLI = FAKE;
  process.env.FAKE_TRIPO_RECORD = recordFile;
  process.env.TRIPO_API_KEY = "tsk_test";
});

afterEach(() => {
  for (const k of [
    "UE_MCP_TRIPO_CLI", "FAKE_TRIPO_RECORD", "FAKE_TRIPO_MODE", "FAKE_TRIPO_DELAY_MS", "TRIPO_API_KEY",
    "FAKE_TRIPO_LOGIN_STATE", "FAKE_TRIPO_LOGIN", "FAKE_TRIPO_LOGIN_EXPIRES", "FAKE_TRIPO_WHOAMI", "FAKE_TRIPO_UNPRICED",
    "FAKE_TRIPO_SEGMENT",
  ]) {
    delete process.env[k];
  }
});

describe("cli passthrough", () => {
  it("adds --json --yes --no-open, runs in Saved/Tripo with the server env, and returns the parsed JSON", async () => {
    const { task } = make(Cli, { args: ["balance"] });
    const res = await task.run();
    expect(res.error?.message).toBeUndefined();
    expect(res.data).toEqual({ args: ["balance", "--json", "--yes", "--no-open"], result: { balance: 1200, frozen: 200 } });
    const [run] = recorded();
    expect(run.argv).toEqual(["balance", "--json", "--yes", "--no-open"]);
    expect(run.cwd).toBe(saved);
    expect(run.apiKey).toBe("tsk_test");
  });

  it("does not repeat a flag the caller already passed", async () => {
    const { task } = make(Cli, { args: ["task", "list", "--json", "--no-open"] });
    await task.run();
    expect(recorded()[0].argv).toEqual(["task", "list", "--json", "--no-open", "--yes"]);
  });

  it("returns the CLI's error, suggestion and a stderr tail without color codes on a non-zero exit", async () => {
    process.env.FAKE_TRIPO_MODE = "fail";
    const { task } = make(Cli, { args: ["task", "get", "nope"] });
    const res = await task.run();
    expect(res.success).toBe(false);
    const msg = res.error!.message;
    expect(msg).toContain("tripo task exited 8: task not found");
    expect(msg).toContain("Suggestion: check the task id");
    expect(msg).toContain("✗ task not found");
    expect(msg).not.toContain("\x1b[");
  });

  it("stops the CLI at timeoutSec and says how to find the task", async () => {
    process.env.FAKE_TRIPO_DELAY_MS = "10000";
    const { task } = make(Cli, { args: ["make", "a tree"], timeoutSec: 0.5 });
    const started = Date.now();
    const res = await task.run();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("did not finish within");
    expect(res.error!.message).toContain("--no-wait");
  });

  it("returns plain text for commands that print text", async () => {
    const { task } = make(Cli, { args: ["docs"] });
    const res = await task.run();
    expect(res.data?.output).toContain("# Tripo CLI Skill");
  });

  it("refuses tripo mcp and tripo update with what to do instead", async () => {
    const mcp = await make(Cli, { args: ["mcp"] }).task.run();
    expect(mcp.error!.message).toContain("never exits");
    const upd = await make(Cli, { args: ["update"] }).task.run();
    expect(upd.error!.message).toContain("ue-mcp plugin update tripo");
    expect(recorded()).toHaveLength(0);
  });

  it("requires args", async () => {
    const res = await make(Cli, {}).task.run();
    expect(res.error!.message).toContain('args=["doctor"]');
  });
});

describe("generate args", () => {
  it("defaults to a rigged Unreal biped as GLB without PBR and the cheapest priced model", () => {
    expect(makeArgs({ prompt: "a knight", animation: "walk" }, "/out")).toEqual([
      "make", "a knight",
      "--for", "anim",
      "--then", "rig-check,rig:rig_type=biped,spec=unreal,out_format=glb,retarget:animation=preset:walk,out_format=glb",
      "-p", "pbr=false",
      "--model", "H3.1",
      "-o", "/out",
      "--json", "--yes", "--no-open",
    ]);
  });

  it("runs convert:fbx last, and only for format=fbx", () => {
    expect(chainFor({ format: "fbx", animation: "walk" })).toBe(
      "rig-check,rig:rig_type=biped,spec=unreal,out_format=glb,retarget:animation=preset:walk,out_format=glb,convert:fbx",
    );
    expect(chainFor({ animation: "walk" })).not.toContain("convert");
    expect(makeArgs({ prompt: "a crate", rig: false, format: "fbx" }, "/out").slice(0, 4)).toEqual(["make", "a crate", "--then", "convert:fbx"]);
  });

  it("never picks a --for scenario but anim, so no premium texture or model default sneaks in", () => {
    const args = makeArgs({ prompt: "a crate", rig: false, format: "fbx" }, "/out");
    expect(args).not.toContain("game-pc");
    expect(args).not.toContain("--for");
    expect(args.join(" ")).not.toMatch(/texture_quality|geometry_quality|P2/);
  });

  it("sends only the model and PBR for rig=false format=glb, and a premium model only when asked", () => {
    expect(makeArgs({ prompt: "a crate", rig: false }, "/out")).toEqual([
      "make", "a crate", "-p", "pbr=false", "--model", "H3.1", "-o", "/out", "--json", "--yes", "--no-open",
    ]);
    expect(makeArgs({ prompt: "a crate", rig: false, pbr: true }, "/out")).toContain("pbr=true");
    expect(makeArgs({ prompt: "a crate", rig: false, model: "P2" }, "/out")).toContain("P2");
    expect(makeArgs({ prompt: "a crate", rig: false, model: "P2" }, "/out")).not.toContain("H3.1");
  });

  it("leaves rig type and spec to rig-check with rigType=auto, and skips spec for other body types", () => {
    expect(chainFor({ rigType: "auto" })).toBe("rig-check,rig:out_format=glb");
    expect(chainFor({ rigType: "quadruped", animation: "preset:quadruped:walk" })).toBe(
      "rig-check,rig:rig_type=quadruped,out_format=glb,retarget:animation=preset:quadruped:walk,out_format=glb",
    );
  });

  it("continues a task ref without --for or a default model, with a plain texture step unless PBR is asked for", () => {
    expect(chainFor({ task: "abc", retexture: true, rig: false })).toBe("texture");
    expect(makeArgs({ task: "abc", retexture: true, pbr: true, format: "fbx", params: ["face_limit=20000"] }, "/out")).toEqual([
      "make", "abc",
      "--then", "texture:pbr=true,rig-check,rig:rig_type=biped,spec=unreal,out_format=glb,convert:fbx",
      "-p", "pbr=true",
      "-p", "face_limit=20000",
      "-o", "/out",
      "--json", "--yes", "--no-open",
    ]);
  });

  it("passes 2 to 4 images as separate inputs", () => {
    expect(makeArgs({ images: ["/a/front.png", "/a/back.png"] }, "/out").slice(0, 3)).toEqual(["make", "/a/front.png", "/a/back.png"]);
  });
});

describe("the real pinned tripo-cli", () => {
  // Offline: --dry-run makes no network calls and needs no key.
  it.each([
    { prompt: "a knight", animation: "walk" },
    { prompt: "a crate", rig: false },
    { prompt: "a crate", rig: false, format: "fbx" },
    { prompt: "a knight", format: "fbx" },
    { prompt: "a fox", rigType: "quadruped" },
    { task: "1ec04de3-5a0b-4e1c-9d1e-2f6a7b8c9d0e", retexture: true },
  ])("validates generate's make args for %o", async (o) => {
    delete process.env.UE_MCP_TRIPO_CLI;
    delete process.env.TRIPO_API_KEY;
    const res = await make(Generate, { ...o, dryRun: true }).task.run();
    expect(res.error?.message).toBeUndefined();
    const plan = res.data!.plan as { valid: boolean; steps: Array<{ name: string; payload: Record<string, unknown> }> };
    expect(plan.valid).toBe(true);
    const rig = plan.steps.find((s) => s.name === "rig");
    if (o.rig !== false && !o.rigType) expect(rig?.payload).toMatchObject({ rig_type: "biped", spec: "unreal", out_format: "glb" });
    if (o.prompt) expect(plan.steps[0].payload.pbr).toBe(false);
    // The rigged result is GLB, like `anim rig --out-format glb`, with no convert unless FBX was asked for.
    if (rig) expect(rig.payload.out_format).toBe("glb");
    if (o.prompt) {
      // The cheapest priced model, and none of the premium options.
      expect(plan.steps[0].payload.model).toBe("v3.1-20260211");
      expect(plan.steps[0].payload).not.toHaveProperty("texture_quality");
      expect(plan.steps[0].payload).not.toHaveProperty("geometry_quality");
    }
    const convert = plan.steps.findIndex((s) => s.name === "convert");
    if (o.format === "fbx") expect(convert).toBe(plan.steps.length - 1);
    else expect(convert).toBe(-1);
    expect(res.data!.creditEstimate).toHaveProperty("credits");
  }, 30000);

  it("totals generation, smartsegment and the rig for a segmented character, offline", async () => {
    delete process.env.UE_MCP_TRIPO_CLI;
    delete process.env.TRIPO_API_KEY;
    const res = await make(Generate, { prompt: "a knight", segmentHint: "hair, body", dryRun: true }).task.run();
    expect(res.error?.message).toBeUndefined();
    const gen = (res.data!.plan as { generation_credits_estimate: number }).generation_credits_estimate;
    expect(gen).toBeGreaterThan(0);
    const est = res.data!.creditEstimate as { credits: number; minimum: boolean; steps: Array<{ step: string; credits: number | null }> };
    expect(est.steps.map((s) => s.step)).toEqual(["text_to_model", "smartsegment", "import", "rig-check", "rig"]);
    expect(est).toMatchObject({ credits: gen + 55 + 25, minimum: false });
  }, 30000);
});

describe("the real pinned tripo-cli with a turnaround", () => {
  it("reads each prepared file as its view and plans a multiview run, offline", async () => {
    delete process.env.UE_MCP_TRIPO_CLI;
    delete process.env.TRIPO_API_KEY;
    const box = { left: 350, top: 100, width: 300, height: 800 };
    const views = {
      front: await drawFigure(join(projectDir, "a.png"), { box }),
      right: await drawFigure(join(projectDir, "b.png"), { box }),
      left: await drawFigure(join(projectDir, "c.png"), { box }),
    };
    const res = await make(Generate, { views, rig: false, dryRun: true }).task.run();
    expect(res.error?.message).toBeUndefined();
    const plan = res.data!.plan as { valid: boolean; pending_uploads: string[]; steps: Array<{ name: string; payload: { input?: unknown } }> };
    expect(plan.valid).toBe(true);
    expect(plan.steps[0].name).toBe("multiview-to-model");
    // front, left, right in view order, each uploaded from its view-named file.
    expect(plan.pending_uploads.map((p) => p.replace(/\\/g, "/").split("/").pop())).toEqual(["front.png", "left.png", "right.png"]);
    expect(JSON.stringify(plan.steps[0].payload)).toMatch(/front[\s\S]*left[\s\S]*right/);
  }, 30000);
});

describe("generate", () => {
  it("runs make into Saved/Tripo/<name> and imports the model through core as skeletal", async () => {
    const { task, call } = make(Generate, {
      prompt: "a cartoon knight",
      animation: "walk",
      place: true,
      location: { x: 0, y: 0, z: 100 },
    });
    const res = await task.run();
    expect(res.error?.message).toBeUndefined();

    const jobDir = join(saved, "ACartoonKnight");
    const run = makeRun();
    expect(run.cwd).toBe(saved);
    expect(run.argv).toEqual([
      "make", "a cartoon knight",
      "--for", "anim",
      "--then", "rig-check,rig:rig_type=biped,spec=unreal,out_format=glb,retarget:animation=preset:walk,out_format=glb",
      "-p", "pbr=false",
      "--model", "H3.1",
      "-o", jobDir,
      "--json", "--yes", "--no-open",
    ]);

    const modelFile = join(jobDir, "model.glb");
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("asset.import_model", {
      filePath: modelFile,
      destination: "/Game/Tripo",
      name: "ACartoonKnight",
      kind: "skeletal",
      place: true,
      location: { x: 0, y: 0, z: 100 },
    });
    expect(res.data).toMatchObject({
      status: "imported",
      name: "ACartoonKnight",
      jobDir,
      modelFile,
      taskId: "rig-2",
      taskIds: ["gen-1", "rig-2"],
      credits: 140,
      import: { kind: "skeletal", mesh: "/Game/Tripo/ACartoonKnight" },
      warnings: ["no materials found"],
    });
  });

  it("saves the raw GLB and preview with task get --download and returns the paths and link expiry", async () => {
    const { task } = make(Generate, { prompt: "a cartoon knight", format: "fbx" });
    const res = await task.run();
    const jobDir = join(saved, "ACartoonKnight");
    const get = recorded().find((r) => r.argv[0] === "task" && r.argv[1] === "get")!;
    expect(get.argv.slice(0, 5)).toEqual(["task", "get", "gen-1", "--download", "-o"]);
    expect(get.argv[5]).toBe(join(jobDir, "source"));
    expect(res.data).toMatchObject({
      glb: join(jobDir, "source", "model.glb"),
      preview: join(jobDir, "source", "preview.png"),
      modelFile: join(jobDir, "model.fbx"),
      downloadLinks: { expiresAt: new Date(1900000000 * 1000).toISOString() },
    });
    expect(existsSync(join(jobDir, "source", "model.glb"))).toBe(true);
    // The convert ran last, after the generation and rig steps.
    expect(makeRun().argv[makeRun().argv.indexOf("--then") + 1].endsWith(",convert:fbx")).toBe(true);
  });

  it("falls back to about 8 days when the links carry no expiry", () => {
    const now = Date.UTC(2026, 0, 1);
    expect(linkExpiry({ model: "https://x/m.glb" }, now)).toEqual({ expiresAt: new Date(now + 8 * 86400_000).toISOString(), fromApi: false });
    expect(linkExpiry({ a: "https://x/m.glb?X-Amz-Date=20260101T000000Z&X-Amz-Expires=3600" }, now)).toEqual({
      expiresAt: "2026-01-01T01:00:00.000Z",
      fromApi: true,
    });
  });

  it("lists the exact settings and the credit estimate in every result", async () => {
    const res = await make(Generate, { prompt: "a knight" }).task.run();
    expect(res.data).toMatchObject({
      settings: { model: "H3.1", modelChoice: expect.stringContaining("default"), format: "glb", pbr: false, rig: true, spec: "unreal" },
      // Generation 110 (the fake's CLI estimate), rig-check 0, rig 25.
      creditEstimate: { credits: 135, minimum: false, scope: expect.stringContaining("every step") },
    });
    const dry = await make(Generate, { prompt: "a knight", dryRun: true }).task.run();
    expect(dry.data).toMatchObject({
      settings: { model: "H3.1", format: "glb", command: expect.stringContaining("--model H3.1") },
      creditEstimate: { credits: 135 },
      message: expect.stringContaining("135 credits (text_to_model 110, rig 25)"),
    });
  });

  it("totals every step of the job in the estimate, at list prices", async () => {
    const dry = await make(Generate, { prompt: "a knight", animation: "walk", format: "fbx", dryRun: true }).task.run();
    const est = dry.data!.creditEstimate as { credits: number; minimum: boolean; steps: Array<Record<string, unknown>> };
    expect(est.steps).toEqual([
      { step: "text_to_model", type: "text_to_model", credits: 110, basis: "cli" },
      { step: "rig-check", type: "animate_prerigcheck", credits: 0, basis: "list" },
      { step: "rig", type: "animate_rig", credits: 25, basis: "list" },
      { step: "retarget", type: "animate_retarget", credits: 10, basis: "list" },
      { step: "convert", type: "convert_model", credits: 5, basis: "list" },
    ]);
    expect(est).toMatchObject({ credits: 150, minimum: false });
    expect((dry.data!.creditEstimate as { notes: string[] }).notes.join(" ")).not.toContain("chain steps not estimated");
  });

  it("lists a step with no known price as unpriced and calls the total a minimum", async () => {
    process.env.FAKE_TRIPO_UNPRICED = "1";
    const dry = await make(Generate, { prompt: "a knight", then: "decimate:face_limit=5000,rig", dryRun: true }).task.run();
    const est = dry.data!.creditEstimate as { credits: number; minimum: boolean; steps: Array<Record<string, unknown>> };
    expect(est.steps).toEqual([
      expect.objectContaining({ step: "text_to_model", credits: null, unpriced: true }),
      expect.objectContaining({ step: "decimate", credits: null, unpriced: true }),
      expect.objectContaining({ step: "rig", credits: 25 }),
    ]);
    expect(est).toMatchObject({ credits: 25, minimum: true });
    expect(dry.data!.message).toContain("at least 25 credits");
    expect(dry.data!.message).toContain("the total is a minimum");
  });

  it("names every billed step in the finished breakdown beside its estimate", async () => {
    const res = await make(Generate, { prompt: "a knight" }).task.run();
    expect(res.data!.creditsBreakdown).toEqual([
      { task_id: "gen-1", type: "text_to_model", credits_consumed: 110, step: "text_to_model", estimated: 110 },
      { task_id: "rig-2", type: "animate_rig", credits_consumed: 30, step: "rig", estimated: 25 },
    ]);
  });

  it("returns a ready import call instead of throwing when the core import has no registry", async () => {
    const { task, call } = make(Generate, { prompt: "a knight", place: true });
    call.mockRejectedValue(new Error('Cannot resolve task "asset.import_model" — no registry in context'));
    const res = await task.run();
    const modelFile = join(saved, "AKnight", "model.glb");
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ status: "generated", modelFile, credits: 140, importError: expect.stringContaining("no registry") });
    expect(res.data?.importCall).toBe(
      `asset(action="import_model", filePath=${JSON.stringify(modelFile)}, kind="skeletal", destination="/Game/Tripo", name="AKnight", place=true)`,
    );
    expect(res.data?.message).toContain(res.data!.importCall as string);
  });

  it("imports rig=false as a static mesh", async () => {
    const { task, call } = make(Generate, { prompt: "a crate", rig: false });
    await task.run();
    expect(call.mock.calls[0][1]).toMatchObject({ kind: "static", name: "ACrate" });
  });

  it("picks a fresh job folder and asset name when the name is taken", async () => {
    await make(Generate, { prompt: "a crate", rig: false }).task.run();
    const { task, call } = make(Generate, { prompt: "a crate", rig: false });
    const res = await task.run();
    expect(res.data?.jobDir).toBe(join(saved, "ACrate_2"));
    expect(call.mock.calls[0][1]).toMatchObject({ name: "ACrate_2" });
  });

  it("returns pending with the resume call when make outlasts waitSec, and resume imports it", async () => {
    process.env.FAKE_TRIPO_DELAY_MS = "2500";
    const first = make(Generate, { prompt: "a knight", waitSec: 0.3 });
    const res = await first.task.run();
    expect(res.success).toBe(true);
    const jobDir = join(saved, "AKnight");
    expect(res.data).toMatchObject({
      status: "pending",
      jobDir,
      taskIds: ["gen-1"],
      resume: { action: "generate", resume: jobDir },
    });
    expect(res.data?.message).toContain(`tripo(action="generate", resume=${JSON.stringify(jobDir)})`);
    expect(res.data?.message).toContain('args=["task","get","gen-1"]');
    expect(first.call).not.toHaveBeenCalled();

    const second = make(Generate, { resume: jobDir, waitSec: 15 });
    const done = await second.task.run();
    expect(done.error?.message).toBeUndefined();
    expect(done.data).toMatchObject({ status: "imported", modelFile: join(jobDir, "model.glb") });
    expect(second.call.mock.calls[0][1]).toMatchObject({ kind: "skeletal", name: "AKnight", filePath: join(jobDir, "model.glb") });
  }, 20000);

  it("returns pending at once with wait=false", async () => {
    process.env.FAKE_TRIPO_DELAY_MS = "1500";
    const { task, call } = make(Generate, { prompt: "a tree", wait: false });
    const started = Date.now();
    const res = await task.run();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(res.data?.status).toBe("pending");
    expect(call).not.toHaveBeenCalled();
    // Let the detached fake finish before the temp project goes away.
    const done = await make(Generate, { resume: res.data!.jobDir, waitSec: 10 }).task.run();
    expect(done.data?.status).toBe("imported");
  }, 15000);

  it("dryRun passes --dry-run and returns the plan without importing or creating a job", async () => {
    const { task, call } = make(Generate, { prompt: "a knight", dryRun: true });
    const res = await task.run();
    expect(res.success).toBe(true);
    expect(recorded()[0].argv).toContain("--dry-run");
    expect(res.data).toMatchObject({ status: "dry_run", plan: { valid: true, generation_credits_estimate: 110 } });
    expect(call).not.toHaveBeenCalled();
    expect(existsSync(join(saved, "AKnight"))).toBe(false);
  });

  it("dryRun reports an invalid plan's errors", async () => {
    process.env.FAKE_TRIPO_MODE = "invalid-plan";
    const res = await make(Generate, { prompt: "a knight", dryRun: true }).task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("face_limit out of range");
  });

  it("refuses to submit a plan the pre-flight dry run rejects", async () => {
    process.env.FAKE_TRIPO_MODE = "invalid-plan";
    const res = await make(Generate, { prompt: "a knight" }).task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("nothing was submitted");
    expect(makeRun()).toBeUndefined();
  });

  it("reports the CLI's error, the task, and how to fetch it when make fails", async () => {
    process.env.FAKE_TRIPO_MODE = "fail";
    const { task, call } = make(Generate, { prompt: "a blob" });
    const res = await task.run();
    expect(res.success).toBe(false);
    const msg = res.error!.message;
    expect(msg).toContain("tripo make failed (exit 6): Model topology is not supported for rigging");
    expect(msg).toContain('args=["task","watch","rig-3","--download"');
    expect(call).not.toHaveBeenCalled();
  });

  it("names the created tasks when make dies without a result", async () => {
    process.env.FAKE_TRIPO_MODE = "crash";
    const res = await make(Generate, { prompt: "a blob" }).task.run();
    expect(res.error!.message).toContain("ended without a result");
    expect(res.error!.message).toContain("gen-1");
  });

  it("imports the unrigged source as static when the chain stops early", async () => {
    process.env.FAKE_TRIPO_MODE = "stopped-early";
    const { task, call } = make(Generate, { prompt: "a blob" });
    const res = await task.run();
    expect(call.mock.calls[0][1]).toMatchObject({ kind: "static", filePath: join(saved, "ABlob", "source.glb") });
    expect((res.data?.warnings as string[])[0]).toContain("stopped early");
  });

  it("keeps the file and returns the retry call when the import fails", async () => {
    const { task } = make(Generate, { prompt: "a knight" }, { success: false, error: new Error("Unknown action import_model") });
    const res = await task.run();
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ status: "generated", importError: "Unknown action import_model" });
    expect(res.data?.importCall).toContain('asset(action="import_model", filePath=');
  });

  it("requires exactly one of prompt, images, views or task", async () => {
    const res = await make(Generate, { prompt: "a", task: "b" }).task.run();
    expect(res.error!.message).toContain("exactly one of prompt, images, views or task");
  });
});

describe("turnaround input", () => {
  async function views() {
    const front = await drawFigure(join(projectDir, "hero_front.png"), { box: { left: 350, top: 100, width: 300, height: 800 } });
    const back = await drawFigure(join(projectDir, "hero_back.png"), { box: { left: 350, top: 100, width: 300, height: 800 } });
    return { front, back };
  }

  it("prepares the views into the job folder and passes them to make by view-keyed file name", async () => {
    const v = await views();
    const res = await make(Generate, { views: v, rig: false }).task.run();
    expect(res.error?.message).toBeUndefined();
    const jobDir = join(saved, "HeroFront");
    expect(makeRun().argv.slice(0, 3)).toEqual(["make", join(jobDir, "views", "front.png"), join(jobDir, "views", "back.png")]);
    expect(res.data).toMatchObject({ preparedImages: { outDir: join(jobDir, "views"), canvas: 1600 } });
    expect(existsSync(join(jobDir, "views", "front.png"))).toBe(true);
    expect(readFileSync(v.front).length).toBeGreaterThan(0);
  });

  it("names unnamed images by position in front, left, back, right order", async () => {
    const a = await drawFigure(join(projectDir, "a.png"), { box: { left: 350, top: 100, width: 300, height: 800 } });
    const b = await drawFigure(join(projectDir, "b.png"), { box: { left: 350, top: 100, width: 300, height: 800 } });
    await make(Generate, { images: [a, b], rig: false, dryRun: true }).task.run();
    const jobDir = join(saved, "A");
    expect(recorded()[0].argv.slice(0, 3)).toEqual(["make", join(jobDir, "views", "front.png"), join(jobDir, "views", "left.png")]);
  });

  it("prepareImages=false sends the originals, copied under their view names", async () => {
    const v = await views();
    const res = await make(Generate, { views: v, rig: false, prepareImages: false }).task.run();
    const jobDir = join(saved, "HeroFront");
    expect(makeRun().argv.slice(1, 3)).toEqual([join(jobDir, "views", "front.png"), join(jobDir, "views", "back.png")]);
    expect(readFileSync(join(jobDir, "views", "front.png"))).toEqual(readFileSync(v.front));
    expect(res.data?.preparedImages).toBeUndefined();
  });

  it("refuses a turnaround with no front view before anything runs", async () => {
    const v = await views();
    const res = await make(Generate, { views: { back: v.back, left: v.front }, rig: false }).task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("needs a front view");
    expect(recorded()).toHaveLength(0);
  });

  it("prepare_images writes the views without calling the CLI", async () => {
    const v = await views();
    const res = await make(PrepareImages, { views: v, name: "Hero" }).task.run();
    expect(res.error?.message).toBeUndefined();
    const outDir = join(saved, "Hero", "views");
    expect(res.data).toMatchObject({ outDir, files: { front: join(outDir, "front.png"), back: join(outDir, "back.png") }, canvas: 1600 });
    expect(recorded()).toHaveLength(0);
  });
});

describe("garment separation (segmentHint)", () => {
  function runs() {
    return recorded().map((r) => r.argv);
  }

  it("generates first, segments the GLB, then rigs the segmented file and imports that", async () => {
    const { task, call } = make(Generate, { prompt: "an elf in a poncho", segmentHint: "poncho, body", animation: "idle" });
    const res = await task.run();
    expect(res.error?.message).toBeUndefined();
    const jobDir = join(saved, "AnElfInAPoncho");

    // Stage 1: generation only. Rigging waits for the segmentation.
    const first = makeRun().argv;
    expect(first).not.toContain("--for");
    expect(first).not.toContain("--then");

    const seg = runs().find((a) => a[0] === "mesh")!;
    expect(seg.slice(0, 2)).toEqual(["mesh", "smartsegment"]);
    // The raw GLB saved by task get --download, not a converted file.
    expect(seg[2]).toBe(join(jobDir, "source", "model.glb"));
    expect(seg).toEqual(expect.arrayContaining(["--seg-type", "model", "--hint", "poncho, body"]));

    // Stage 2: the rig chain on the segmented file, GLB out, no convert.
    const second = runs().filter((a) => a[0] === "make" && !a.includes("--dry-run"))[1];
    expect(second[1]).toBe(join(jobDir, "segment", "seg_model.glb"));
    expect(second[second.indexOf("--then") + 1]).toBe(
      "rig-check,rig:rig_type=biped,spec=unreal,out_format=glb,retarget:animation=preset:idle,out_format=glb",
    );

    expect(call.mock.calls[0][1]).toMatchObject({ filePath: join(jobDir, "rigged", "model.glb"), kind: "skeletal" });
    expect(res.data).toMatchObject({
      status: "imported",
      segmentation: { status: "segmented", hint: "poncho, body", credits: 55, taskId: "seg-9" },
      // The fake bills 140 for each of its two makes, plus 55 for the segmentation.
      credits: 140 + 55 + 140,
    });
    expect(res.data!.creditsBreakdown).toEqual(expect.arrayContaining([expect.objectContaining({ type: "smartsegment_model", credits_consumed: 55 })]));
  });

  it("returns smartsegment's labels and the imported model's parts, without claiming which label is which part", async () => {
    const res = await make(Generate, { prompt: "an elf in a poncho", segmentHint: "poncho, body" }).task.run();
    // The labels come from task get, since the smartsegment command's result has none.
    expect(runs().some((a) => a[0] === "task" && a[1] === "get" && a[2] === "seg-9" && !a.includes("--download"))).toBe(true);
    expect(res.data!.segmentation).toMatchObject({
      prompt: "body, poncho",
      labels: ["body", "poncho"],
      labelOrder: expect.stringContaining("not in node order"),
    });
    // Read from the rigged GLB: skinned parts keep their model-space bounds.
    expect(res.data!.parts).toEqual([
      { node: "tripo_part_0", label: null, material: "Material_tripo_part_0", bounds: { min: [-0.1, -0.5, -0.2], max: [0.1, 0.5, 0.2] }, verts: 300, tris: 300 },
      { node: "tripo_part_1", label: null, material: "Material_tripo_part_1", bounds: { min: [-0.15, -0.2, -0.3], max: [0.15, 0.2, 0.3] }, verts: 120, tris: 120 },
    ]);
  });

  it("reads the parts from the segmented GLB, node translations applied, when there is no rig", async () => {
    const res = await make(Generate, { prompt: "a cape", rig: false, segmentHint: "cape" }).task.run();
    expect((res.data!.parts as Array<{ node: string; bounds: unknown }>).map((p) => [p.node, p.bounds])).toEqual([
      ["tripo_part_0", { min: [-0.1, 0, -0.2], max: [0.1, 1, 0.2] }],
      ["tripo_part_1", { min: [-0.15, 0.4, -0.3], max: [0.15, 0.8, 0.3] }],
    ]);
  });

  it("has no parts when nothing was segmented", async () => {
    const res = await make(Generate, { prompt: "a knight" }).task.run();
    expect(res.data!.parts).toBeUndefined();
  });

  it("states the segmentation cost before spending, and is off unless asked for", async () => {
    const dry = await make(Generate, { prompt: "an elf", segmentHint: "poncho", dryRun: true }).task.run();
    expect(dry.data!.creditEstimate.notes.join(" ")).toContain("55 credits");
    expect(dry.data!.settings).toMatchObject({ segmentHint: "poncho" });
    const plain = await make(Generate, { prompt: "an elf", dryRun: true }).task.run();
    expect(plain.data!.creditEstimate.notes.join(" ")).not.toContain("smartsegment");
    expect(chainFor({ prompt: "an elf" })).toContain("rig");
  });

  it("puts the segmentation and the rig of the segmented file in the estimate's total", async () => {
    const dry = await make(Generate, { prompt: "an elf", segmentHint: "poncho", dryRun: true }).task.run();
    const est = dry.data!.creditEstimate as { credits: number; steps: Array<{ step: string; credits: number | null }> };
    expect(est.steps.map((s) => [s.step, s.credits])).toEqual([
      ["text_to_model", 110], ["smartsegment", 55], ["import", 0], ["rig-check", 0], ["rig", 25],
    ]);
    expect(est.credits).toBe(110 + 55 + 25);
    expect(dry.data!.message).toContain("190 credits (text_to_model 110, smartsegment 55, rig 25)");
  });

  it("lists every billed step of a segmented job, the generation included", async () => {
    const res = await make(Generate, { prompt: "an elf in a poncho", segmentHint: "poncho, body" }).task.run();
    const steps = (res.data!.creditsBreakdown as Array<{ step: string; estimated?: number | null }>).map((b) => [b.step, b.estimated]);
    // The fake's makes each report generation and rig; the estimate has one generation, so the second has none to compare.
    expect(steps).toEqual([["text_to_model", 110], ["rig", 25], ["smartsegment", 55], ["text_to_model", null], ["rig", null]]);
  });

  it("splits smartsegment's prompt into labels", () => {
    expect(labelsOf("hair, head, shirt, arms, hands, leggings, feet")).toEqual(["hair", "head", "shirt", "arms", "hands", "leggings", "feet"]);
    expect(labelsOf(" , ")).toBeUndefined();
    expect(labelsOf(undefined)).toBeUndefined();
  });

  it("applies rotation and scale from the node hierarchy to unskinned parts", () => {
    const file = join(projectDir, "rot.glb");
    const json = Buffer.from(JSON.stringify({
      scenes: [{ nodes: [1] }],
      nodes: [
        { name: "p", mesh: 0 },
        // 90 degrees about X, then 2x: +Y becomes +Z.
        { name: "root", children: [0], rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2], scale: [2, 2, 2], translation: [1, 0, 0] },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ count: 6, min: [0, 0, 0], max: [1, 1, 0] }],
    }));
    const pad = Buffer.alloc((4 - (json.length % 4)) % 4, 0x20);
    const head = Buffer.alloc(20);
    head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + json.length + pad.length, 8);
    head.writeUInt32LE(json.length + pad.length, 12); head.writeUInt32LE(0x4e4f534a, 16);
    writeFileSync(file, Buffer.concat([head, json, pad]));
    expect(readGlbParts(file)).toEqual([{ node: "p", material: undefined, bounds: { min: [1, 0, 0], max: [3, 0, 2] }, verts: 6, tris: 2 }]);
  });

  it("converts to FBX last in the second stage only for format=fbx", () => {
    expect(chainFor({ segmentHint: "x", format: "fbx" })).toBe("");
    expect(afterSegmentChain({ segmentHint: "x", format: "fbx", rig: false })).toBe("convert:fbx");
    expect(afterSegmentChain({ segmentHint: "x" }).endsWith("out_format=glb")).toBe(true);
  });

  it("imports the segmented mesh as static when no rig was asked for, without a second make", async () => {
    const { task, call } = make(Generate, { prompt: "a cape", rig: false, segmentHint: "cape" });
    await task.run();
    expect(runs().filter((a) => a[0] === "make" && !a.includes("--dry-run"))).toHaveLength(1);
    expect(call.mock.calls[0][1]).toMatchObject({ kind: "static", filePath: join(saved, "ACape", "segment", "seg_model.glb") });
    // No rig and no FBX: the segmented GLB is the model.
  });

  it("keeps the generated model and succeeds when the segmentation fails", async () => {
    process.env.FAKE_TRIPO_SEGMENT = "fail";
    const { task, call } = make(Generate, { prompt: "an elf", segmentHint: "poncho" });
    const res = await task.run();
    delete process.env.FAKE_TRIPO_SEGMENT;
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ segmentation: { status: "failed" }, credits: 140 });
    expect((res.data!.warnings as string[]).join(" ")).toContain("smartsegment failed");
    expect(call.mock.calls[0][1]).toMatchObject({ kind: "static", filePath: join(saved, "AnElf", "source", "model.glb") });
  });

  it("refuses segmentHint with a task ref or a replaced chain", async () => {
    const a = await make(Generate, { task: "abc", segmentHint: "x" }).task.run();
    expect(a.error!.message).toContain("cannot be combined");
    const b = await make(Generate, { prompt: "a", segmentHint: "x", then: "rig" }).task.run();
    expect(b.error!.message).toContain("cannot be combined");
  });
});

describe("fitTo", () => {
  const FIT = { referenceMesh: "/Game/Characters/SKM_Manny", targetSkeleton: "/Game/Characters/SK_Mannequin" };

  /** What asset(fit_rigged_mesh_to_skeleton) returns, in the shape core ships. */
  function fitResult(params: Record<string, unknown>) {
    const pieces = (params.pieceNodes as Record<string, string[]> | undefined) ?? { [String(params.sourceFile).replace(/^.*[\\/]|\.[^.]+$/g, "")]: ["tripo_part_0"] };
    return {
      success: true,
      data: {
        assets: Object.entries(pieces).map(([piece, nodes]) => ({
          piece, assetPath: `${params.destination}/${params.namePrefix}${piece}`, nodes, vertexCount: 300, heightCm: 180, skeleton: params.targetSkeleton,
        })),
        finalHeightCm: 180.4,
        targetHeightCm: 180.4,
        heightMode: "match",
        jointErrorSummary: { maxErrorCm: 0.3, meanErrorCm: 0.1, maxErrorBone: "hand_l" },
        unmatchedWeightGroups: [],
        placedBones: [{ bone: "ik_foot_root", rule: "ik" }],
        keptBones: ["root", "pelvis"],
        warnings: ["2 bones were placed"],
      },
    };
  }

  /** A call mock that answers the fit with `fit` and the import as core does. */
  function withCalls(
    call: ReturnType<typeof vi.fn>,
    fit: (params: Record<string, unknown>) => unknown = fitResult,
    imp?: () => unknown,
  ) {
    call.mockImplementation(async (name: string, params: Record<string, unknown>) => {
      if (name === "asset.fit_rigged_mesh_to_skeleton") return fit(params);
      if (imp) return imp();
      return { success: true, data: { kind: params.kind, mesh: `/Game/Tripo/${params.name}` } };
    });
  }

  it("fits the rigged model onto the project skeleton in place of the plain import", async () => {
    const { task, call } = make(Generate, { prompt: "a knight", fitTo: FIT });
    withCalls(call);
    const res = await task.run();
    expect(res.error?.message).toBeUndefined();
    const jobDir = join(saved, "AKnight");

    expect(call).toHaveBeenCalledTimes(1);
    const [name, params] = call.mock.calls[0];
    expect(name).toBe("asset.fit_rigged_mesh_to_skeleton");
    // A copy of the rigged GLB named after the job, so the one mesh is SKM_AKnight, not SKM_model.
    expect(params).toEqual({
      sourceFile: join(jobDir, "fit", "AKnight.glb"),
      referenceMesh: FIT.referenceMesh,
      targetSkeleton: FIT.targetSkeleton,
      destination: "/Game/Tripo",
      targetHeight: "match",
      namePrefix: "SKM_",
    });
    expect(readFileSync(join(jobDir, "fit", "AKnight.glb"), "utf8")).toBe(readFileSync(join(jobDir, "model.glb"), "utf8"));

    expect(res.data).toMatchObject({
      status: "imported",
      import: { kind: "skeletal", via: "asset(fit_rigged_mesh_to_skeleton)", skeleton: FIT.targetSkeleton, assets: ["/Game/Tripo/SKM_AKnight"] },
      fit: {
        status: "fitted",
        assets: [{ piece: "AKnight", assetPath: "/Game/Tripo/SKM_AKnight", skeleton: FIT.targetSkeleton }],
        finalHeightCm: 180.4,
        report: {
          jointErrorSummary: { maxErrorCm: 0.3 },
          unmatchedWeightGroups: [],
          placedBones: [{ bone: "ik_foot_root", rule: "ik" }],
          heightMode: "match",
        },
        call: expect.stringContaining('asset(action="fit_rigged_mesh_to_skeleton", sourceFile='),
      },
    });
    expect(res.data!.warnings).toContain("2 bones were placed");
    // Resume reads the fit from the job folder, so a pending job still fits.
    expect(JSON.parse(readFileSync(join(jobDir, "job.json"), "utf8")).fit).toEqual(FIT);
  });

  it("fits a segmented model's parts as pieces named by node, with the job name in the prefix", async () => {
    const fitTo = { ...FIT, targetHeight: 175, pieceNodes: { Body: ["tripo_part_0"], Poncho: ["Material_tripo_part_1"] }, destination: "/Game/Player", replaceExisting: true };
    const { task, call } = make(Generate, { prompt: "an elf", segmentHint: "poncho, body", fitTo, save: false });
    withCalls(call);
    const res = await task.run();
    expect(res.error?.message).toBeUndefined();
    const jobDir = join(saved, "AnElf");
    expect(call.mock.calls[0][1]).toEqual({
      sourceFile: join(jobDir, "rigged", "model.glb"),
      referenceMesh: FIT.referenceMesh,
      targetSkeleton: FIT.targetSkeleton,
      destination: "/Game/Player",
      targetHeight: 175,
      pieceNodes: fitTo.pieceNodes,
      namePrefix: "SKM_AnElf_",
      replaceExisting: true,
      save: false,
    });
    expect((res.data!.fit as { assets: Array<{ assetPath: string }> }).assets.map((a) => a.assetPath)).toEqual([
      "/Game/Player/SKM_AnElf_Body", "/Game/Player/SKM_AnElf_Poncho",
    ]);
    expect(res.data!.parts).toHaveLength(2);
    expect((res.data!.warnings as string[]).join(" ")).not.toContain("do not have");
  });

  it("says which part names the model has when pieceNodes names one it lacks", async () => {
    const fitTo = { ...FIT, pieceNodes: { Hair: ["tripo_part_7"] } };
    const { task, call } = make(Generate, { prompt: "an elf", segmentHint: "poncho, body", fitTo });
    withCalls(call, () => ({ success: false, error: new Error("pieceNodes.Hair names 'tripo_part_7', which is neither a mesh node nor a material slot of the file") }));
    const res = await task.run();
    const warnings = (res.data!.warnings as string[]).join("\n");
    expect(warnings).toContain("tripo_part_7, which the model's parts do not have. Its parts are tripo_part_0, Material_tripo_part_0, tripo_part_1, Material_tripo_part_1");
    expect(res.data!.fit).toMatchObject({ status: "not_fitted", error: expect.stringContaining("neither a mesh node") });
  });

  it("imports the rigged model as it is, with a warning and the ready fit call, when ue-mcp lacks the action", async () => {
    const { task, call } = make(Generate, { prompt: "a knight", fitTo: FIT });
    withCalls(call, () => {
      throw new Error('Cannot resolve task "asset.fit_rigged_mesh_to_skeleton"');
    });
    const res = await task.run();
    expect(res.success).toBe(true);
    const jobDir = join(saved, "AKnight");
    expect(call.mock.calls.map((c) => c[0])).toEqual(["asset.fit_rigged_mesh_to_skeleton", "asset.import_model"]);
    expect(call.mock.calls[1][1]).toMatchObject({ filePath: join(jobDir, "model.glb"), kind: "skeletal", name: "AKnight" });
    const fitCall =
      `asset(action="fit_rigged_mesh_to_skeleton", sourceFile=${JSON.stringify(join(jobDir, "fit", "AKnight.glb"))}, ` +
      `referenceMesh="/Game/Characters/SKM_Manny", targetSkeleton="/Game/Characters/SK_Mannequin", destination="/Game/Tripo", targetHeight="match", namePrefix="SKM_")`;
    expect(res.data).toMatchObject({
      status: "imported",
      import: { kind: "skeletal", mesh: "/Game/Tripo/AKnight" },
      fit: { status: "not_fitted", error: expect.stringContaining("Cannot resolve task"), call: fitCall },
      fitCall,
    });
    const warning = (res.data!.warnings as string[]).find((w) => w.startsWith("fitTo did not run"))!;
    expect(warning).toContain(fitCall);
    expect(warning).toContain("ue-mcp 1.4.16-beta.16 or later");
  });

  it("returns both ready calls when neither the fit nor the import can run", async () => {
    const { task, call } = make(Generate, { prompt: "a knight", fitTo: FIT });
    withCalls(call, () => ({ success: false, error: new Error("Unknown action") }), () => ({ success: false, error: new Error("Unknown action") }));
    const res = await task.run();
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ status: "generated", importError: "Unknown action", fitCall: expect.stringContaining("fit_rigged_mesh_to_skeleton") });
    expect(res.data!.message).toContain("Fit it onto the project skeleton next with asset(action=\"fit_rigged_mesh_to_skeleton\"");
    expect(res.data!.message).toContain('asset(action="import_model"');
  });

  it("skips the fit and imports as today when the chain stopped before the rig", async () => {
    process.env.FAKE_TRIPO_MODE = "stopped-early";
    const { task, call } = make(Generate, { prompt: "a blob", fitTo: FIT });
    withCalls(call);
    const res = await task.run();
    expect(call.mock.calls.map((c) => c[0])).toEqual(["asset.import_model"]);
    expect(call.mock.calls[0][1]).toMatchObject({ kind: "static" });
    expect(res.data!.fit).toMatchObject({ status: "skipped" });
  });

  it("lists the fit step at 0 credits in the dry run, with the call it will make", async () => {
    const { task, call } = make(Generate, { prompt: "a knight", fitTo: FIT, dryRun: true });
    const res = await task.run();
    expect(res.success).toBe(true);
    expect(call).not.toHaveBeenCalled();
    const est = res.data!.creditEstimate as { credits: number; steps: Array<Record<string, unknown>> };
    expect(est.steps[est.steps.length - 1]).toMatchObject({ step: "fit", type: "fit_rigged_mesh_to_skeleton", credits: 0, basis: "editor" });
    expect(est.credits).toBe(135);
    expect(res.data!.fit).toMatchObject({
      action: "asset(fit_rigged_mesh_to_skeleton)",
      credits: 0,
      minServerVersion: "1.4.16-beta.16",
      params: { referenceMesh: FIT.referenceMesh, targetSkeleton: FIT.targetSkeleton, targetHeight: "match", namePrefix: "SKM_" },
    });
    expect(res.data!.message).toContain(`fits the model onto ${FIT.targetSkeleton} in the editor, for 0 credits`);
    expect(res.data!.settings).toMatchObject({ fitTo: FIT });
  });

  it("warns in the dry run when pieceNodes uses smartsegment labels instead of part names", async () => {
    const res = await make(Generate, { prompt: "an elf", segmentHint: "hair, body", fitTo: { ...FIT, pieceNodes: { Hair: ["hair"] } }, dryRun: true }).task.run();
    expect(res.success).toBe(true);
    expect((res.data!.warnings as string[]).join(" ")).toContain('fitTo.pieceNodes.Hair names "hair", which is not a Tripo part name');
  });

  it("refuses a fitTo it cannot run before anything is spent", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ fitTo: FIT, rig: false }, "cannot be combined with rig=false"],
      [{ fitTo: { targetSkeleton: FIT.targetSkeleton } }, "fitTo.referenceMesh is required"],
      [{ fitTo: { ...FIT, height: "match" } }, "takes targetHeight"],
      [{ fitTo: { ...FIT, pieces: { Hair: ["hair"] } } }, "takes pieceNodes"],
      [{ fitTo: { ...FIT, targetHeight: -4 } }, "fitTo.targetHeight"],
      [{ fitTo: { ...FIT, pieceNodes: { Hair: [] } } }, "fitTo.pieceNodes.Hair must be a non-empty list"],
      [{ fitTo: { ...FIT, skeleton: "x" } }, 'fitTo has no field "skeleton"'],
    ];
    for (const [opts, msg] of cases) {
      const res = await make(Generate, { prompt: "a knight", ...opts }).task.run();
      expect(res.success, msg).toBe(false);
      expect(res.error!.message).toContain(msg);
    }
    expect(recorded()).toHaveLength(0);
  });

  it("takes fitTo from a loadout, so a project can name its skeleton once", async () => {
    const { task, call } = make(Generate, { prompt: "a knight", loadout: "player" });
    Object.defineProperty(task, "config", { value: { loadouts: { player: { rig: true, fitTo: FIT } } } });
    withCalls(call);
    const res = await task.run();
    expect(call.mock.calls[0][0]).toBe("asset.fit_rigged_mesh_to_skeleton");
    expect(res.data!.settings).toMatchObject({ sources: { fitTo: "loadout:player" } });
  });

  it("leaves a call without fitTo unchanged: one plain import and no fit block", async () => {
    const { task, call } = make(Generate, { prompt: "a knight" });
    const res = await task.run();
    expect(call.mock.calls.map((c) => c[0])).toEqual(["asset.import_model"]);
    expect(res.data!.fit).toBeUndefined();
    expect(res.data!.fitCall).toBeUndefined();
    expect(res.data!.parts).toBeUndefined();
  });
});

describe("login", () => {
  beforeEach(() => {
    process.env.FAKE_TRIPO_LOGIN_STATE = join(projectDir, "parked-grant.json");
  });

  it("login_start runs a non-blocking device login and returns the url, code and expiry", async () => {
    const res = await make(LoginStart, {}).task.run();
    expect(res.error?.message).toBeUndefined();
    const data = res.data as { url: string; code: string; expiresAt: string; pollAfterMs: number };
    expect(data.url).toBe("https://developers.tripo3d.ai/en/cli/authorize?user_code=ABCD-1234");
    expect(data.code).toBe("ABCD-1234");
    expect(Date.parse(data.expiresAt)).toBeGreaterThan(Date.now() + 800_000);
    expect(data.pollAfterMs).toBeGreaterThan(0);
    expect(recorded()[0].argv).toEqual(["login", "--region", "ov", "--no-wait", "--json", "--yes", "--no-open"]);
    expect(recorded()[0].cwd).toBe(saved);
  });

  it("login_start passes region and rejects an unknown one", async () => {
    await make(LoginStart, { region: "cn" }).task.run();
    expect(recorded()[0].argv.slice(0, 4)).toEqual(["login", "--region", "cn", "--no-wait"]);
    const bad = await make(LoginStart, { region: "eu" }).task.run();
    expect(bad.error!.message).toContain('region must be "ov"');
  });

  it("login_start returns the same code while a sign-in is pending", async () => {
    const first = await make(LoginStart, {}).task.run();
    const again = await make(LoginStart, {}).task.run();
    expect(again.data?.code).toBe(first.data?.code);
  });

  it("login_poll is pending until approved, then done", async () => {
    await make(LoginStart, {}).task.run();
    const pending = await make(LoginPoll, {}).task.run();
    expect(pending.data).toEqual({ state: "pending" });
    process.env.FAKE_TRIPO_LOGIN = "approved";
    const done = await make(LoginPoll, {}).task.run();
    expect(done.data).toEqual({ state: "done" });
    const after = await make(LoginPoll, {}).task.run();
    expect(after.data?.state).toBe("error");
  });

  it("login_poll reports expired when the CLI says the grant expired", async () => {
    await make(LoginStart, {}).task.run();
    process.env.FAKE_TRIPO_LOGIN = "expired";
    const res = await make(LoginPoll, {}).task.run();
    expect(res.data?.state).toBe("expired");
    expect(res.data?.message).toContain("login_start");
  });

  it("login_poll reports expired when the stored expiry has passed, without calling the CLI", async () => {
    process.env.FAKE_TRIPO_LOGIN_EXPIRES = "1";
    await make(LoginStart, {}).task.run();
    await new Promise((r) => setTimeout(r, 1100));
    const before = recorded().length;
    const res = await make(LoginPoll, {}).task.run();
    expect(res.data?.state).toBe("expired");
    expect(recorded()).toHaveLength(before);
  });

  it("login_poll reports error for a denied grant, a service failure, and no sign-in in progress", async () => {
    const none = await make(LoginPoll, {}).task.run();
    expect(none.data).toEqual({ state: "error", message: expect.stringContaining("login_start") });

    await make(LoginStart, {}).task.run();
    process.env.FAKE_TRIPO_LOGIN = "net";
    const net = await make(LoginPoll, {}).task.run();
    expect(net.data?.state).toBe("error");
    expect(net.data?.message).toContain("unavailable");

    process.env.FAKE_TRIPO_LOGIN = "denied";
    const denied = await make(LoginPoll, {}).task.run();
    expect(denied.data?.state).toBe("error");
    expect(denied.data?.message).toContain("denied");
  });

});

/**
 * A stand-in for ue-mcp's plugin secret store as a task sees it on
 * `this.secrets`: values per name, delivered into process.env unless the
 * user's own variable holds it, which wins.
 */
function fakeSecrets(userEnv: boolean) {
  const stored = new Map<string, string>();
  return {
    stored,
    async set(name: string, value: string) {
      stored.set(name, value);
      if (!userEnv) process.env[name] = value;
    },
    async clear(name: string) {
      stored.delete(name);
      if (!userEnv) delete process.env[name];
    },
    status(name: string) {
      const source = userEnv ? "env" : stored.has(name) ? "store" : null;
      return { name, label: "Tripo API key", set: source !== null, source };
    },
  };
}

function withSecrets<T>(Ctor: new (ctx: never, o: never) => T, options: Record<string, unknown>, secrets: ReturnType<typeof fakeSecrets>) {
  const made = make(Ctor, options);
  Object.defineProperty(made.task, "secrets", { value: secrets });
  return made;
}

describe("api key and status", () => {
  beforeEach(() => {
    delete process.env.TRIPO_API_KEY;
  });

  it("auth_status reports no key and signed out, as a result rather than an error", async () => {
    process.env.FAKE_TRIPO_WHOAMI = "out";
    const res = await withSecrets(AuthStatus, {}, fakeSecrets(false)).task.run();
    expect(res.success).toBe(true);
    expect(res.data).toEqual({ key: { set: false, source: null }, signedIn: false });
    expect(recorded()[0].argv).toEqual(["whoami", "--json", "--yes", "--no-open"]);
  });

  it("set_key saves the key through the secret store, the CLI sees it, and the key is never returned", async () => {
    const secrets = fakeSecrets(false);
    const res = await withSecrets(SetKey, { apiKey: "  tsk_saved_value  " }, secrets).task.run();
    expect(res.error?.message).toBeUndefined();
    expect(secrets.stored.get("TRIPO_API_KEY")).toBe("tsk_saved_value");
    expect(res.data).toEqual({ key: { set: true, source: "store" }, signedIn: true, account: "API key saved in ue-mcp", region: "ov", balance: 1200 });
    expect(JSON.stringify(res.data)).not.toContain("tsk_");
    expect(recorded()[0].apiKey).toBe("tsk_saved_value");
  });

  it("set_key refuses an empty key", async () => {
    const res = await withSecrets(SetKey, { apiKey: "  " }, fakeSecrets(false)).task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("developers.tripo3d.ai/en/keys");
  });

  it("clear_key removes the saved key", async () => {
    const secrets = fakeSecrets(false);
    await withSecrets(SetKey, { apiKey: "tsk_saved_value" }, secrets).task.run();
    process.env.FAKE_TRIPO_WHOAMI = "out";
    const res = await withSecrets(ClearKey, {}, secrets).task.run();
    expect(secrets.stored.size).toBe(0);
    expect(process.env.TRIPO_API_KEY).toBeUndefined();
    expect(res.data).toEqual({ key: { set: false, source: null }, signedIn: false });
  });

  it("auth_status names the user's own TRIPO_API_KEY when it supplies the key", async () => {
    process.env.TRIPO_API_KEY = "tsk_user_env";
    const res = await withSecrets(AuthStatus, {}, fakeSecrets(true)).task.run();
    expect(res.data).toMatchObject({ key: { set: true, source: "env" }, signedIn: true, account: "TRIPO_API_KEY environment variable" });
  });

  it("auth_status names a tripo login profile when no key is set", async () => {
    const res = await withSecrets(AuthStatus, {}, fakeSecrets(false)).task.run();
    expect(res.data).toMatchObject({ key: { set: false, source: null }, signedIn: true, account: "Tripo sign-in (profile default)" });
  });

  it("auth_status still fails on a network error", async () => {
    process.env.FAKE_TRIPO_WHOAMI = "net";
    const res = await withSecrets(AuthStatus, {}, fakeSecrets(false)).task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("network unreachable");
  });

  it("explains a ue-mcp without a secret store", async () => {
    const res = await make(SetKey, { apiKey: "tsk_x" }).task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("no plugin secret store");
  });
});
