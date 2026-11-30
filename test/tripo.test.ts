/**
 * The plugin against a fake tripo-cli (test/fixtures/fake-tripo.mjs) and a
 * mocked core import. Nothing here reaches Tripo or an editor; the fake
 * mimics the real CLI's output contract as documented by `tripo docs`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Cli from "../src/tasks/Cli.js";
import Generate, { chainFor, makeArgs } from "../src/tasks/Generate.js";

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

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "tripo-proj-"));
  saved = join(projectDir, "Saved", "Tripo");
  recordFile = join(projectDir, "record.jsonl");
  process.env.UE_MCP_TRIPO_CLI = FAKE;
  process.env.FAKE_TRIPO_RECORD = recordFile;
  process.env.TRIPO_API_KEY = "tsk_test";
});

afterEach(() => {
  for (const k of ["UE_MCP_TRIPO_CLI", "FAKE_TRIPO_RECORD", "FAKE_TRIPO_MODE", "FAKE_TRIPO_DELAY_MS", "TRIPO_API_KEY"]) {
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
  it("defaults to a rigged Unreal biped with PBR and FBX", () => {
    expect(makeArgs({ prompt: "a knight", animation: "walk" }, "/out")).toEqual([
      "make", "a knight",
      "--for", "anim",
      "--then", "rig-check,rig:rig_type=biped,spec=unreal,retarget:animation=preset:walk,convert:fbx",
      "-p", "pbr=true",
      "-o", "/out",
      "--json", "--yes", "--no-open",
    ]);
  });

  it("uses game-pc and only convert:fbx for rig=false", () => {
    expect(makeArgs({ prompt: "a crate", rig: false }, "/out").slice(0, 6)).toEqual(["make", "a crate", "--for", "game-pc", "--then", "convert:fbx"]);
  });

  it("drops --for and --then for rig=false format=glb", () => {
    expect(makeArgs({ prompt: "a crate", rig: false, format: "glb" }, "/out")).toEqual([
      "make", "a crate", "-p", "pbr=true", "-o", "/out", "--json", "--yes", "--no-open",
    ]);
  });

  it("leaves rig type and spec to rig-check with rigType=auto, and skips spec for other body types", () => {
    expect(chainFor({ rigType: "auto" })).toBe("rig-check,rig,convert:fbx");
    expect(chainFor({ rigType: "quadruped", animation: "preset:quadruped:walk" })).toBe(
      "rig-check,rig:rig_type=quadruped,retarget:animation=preset:quadruped:walk,convert:fbx",
    );
  });

  it("continues a task ref without --for, with an optional PBR texture step, model and extra params", () => {
    expect(makeArgs({ task: "abc", retexture: true, model: "H3.1", params: ["face_limit=20000"] }, "/out")).toEqual([
      "make", "abc",
      "--then", "texture:pbr=true,rig-check,rig:rig_type=biped,spec=unreal,convert:fbx",
      "-p", "pbr=true",
      "--model", "H3.1",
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
    if (o.rig !== false && !o.rigType) expect(rig?.payload).toMatchObject({ rig_type: "biped", spec: "unreal" });
    if (o.prompt) expect(plan.steps[0].payload.pbr).toBe(true);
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
    const [run] = recorded();
    expect(run.cwd).toBe(saved);
    expect(run.argv).toEqual([
      "make", "a cartoon knight",
      "--for", "anim",
      "--then", "rig-check,rig:rig_type=biped,spec=unreal,retarget:animation=preset:walk,convert:fbx",
      "-p", "pbr=true",
      "-o", jobDir,
      "--json", "--yes", "--no-open",
    ]);

    const modelFile = join(jobDir, "model.fbx");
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
      taskId: "convert-3",
      taskIds: ["gen-1", "rig-2", "convert-3"],
      credits: 145,
      import: { kind: "skeletal", mesh: "/Game/Tripo/ACartoonKnight" },
      warnings: ["no materials found"],
    });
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
    expect(done.data).toMatchObject({ status: "imported", modelFile: join(jobDir, "model.fbx") });
    expect(second.call.mock.calls[0][1]).toMatchObject({ kind: "skeletal", name: "AKnight", filePath: join(jobDir, "model.fbx") });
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
    process.env.FAKE_TRIPO_MODE = "fail";
    const res = await make(Generate, { prompt: "a knight", dryRun: true }).task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("face_limit out of range");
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

  it("keeps the file and names the retry call when the import fails", async () => {
    const { task } = make(Generate, { prompt: "a knight" }, { success: false, error: new Error("Unknown action import_model") });
    const res = await task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("Unknown action import_model");
    expect(res.error!.message).toContain('asset(action="import_model", filePath=');
  });

  it("requires exactly one of prompt, images or task", async () => {
    const res = await make(Generate, { prompt: "a", task: "b" }).task.run();
    expect(res.error!.message).toContain("exactly one of prompt, images or task");
  });
});
