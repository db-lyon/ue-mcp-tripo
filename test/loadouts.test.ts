/**
 * Loadouts: resolution order (built-in, then project, then the call's options),
 * the built-ins shipped in ue-mcp.plugin.yml checked against the real pinned
 * CLI offline, and the loadouts action.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import Generate from "../src/tasks/Generate.js";
import Loadouts from "../src/tasks/Loadouts.js";
import { describeLoadout, loadoutsFrom, resolveOptions, type LoadoutMap } from "../src/shared/loadouts.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE = join(ROOT, "test", "fixtures", "fake-tripo.mjs");

type Result = { success: boolean; data?: Record<string, any>; error?: Error };

/** The built-ins exactly as the manifest ships them. */
const manifest = parse(readFileSync(join(ROOT, "ue-mcp.plugin.yml"), "utf8")) as { config: { loadouts: LoadoutMap } };
const BUILTIN = manifest.config.loadouts;

/** What core hands a plugin: the built-ins deep-merged with the project's overrides (nulls remove). */
function merge(builtin: LoadoutMap, project: Record<string, Record<string, unknown> | null>): LoadoutMap {
  const out: LoadoutMap = structuredClone(builtin);
  for (const [name, v] of Object.entries(project)) {
    if (v === null) delete out[name];
    else out[name] = { ...(out[name] ?? {}), ...v };
  }
  return out;
}

let projectDir: string;
let recordFile: string;

function task<T>(Ctor: new (ctx: never, o: never) => T, options: Record<string, unknown>, loadouts?: LoadoutMap) {
  const t = new Ctor({ executionPhase: "task", project: { projectDir } } as never, options as never);
  if (loadouts) Object.defineProperty(t, "config", { value: { loadouts } });
  (t as unknown as { call: unknown }).call = vi.fn(async () => ({ success: true, data: {} }));
  return t as unknown as { run(): Promise<Result> };
}

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "tripo-lo-"));
  recordFile = join(projectDir, "record.jsonl");
  process.env.UE_MCP_TRIPO_CLI = FAKE;
  process.env.FAKE_TRIPO_RECORD = recordFile;
  process.env.TRIPO_API_KEY = "tsk_test";
});
afterEach(() => {
  delete process.env.UE_MCP_TRIPO_CLI;
  delete process.env.FAKE_TRIPO_RECORD;
  delete process.env.TRIPO_API_KEY;
});

function makeRun() {
  if (!existsSync(recordFile)) return undefined;
  return readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[] })
    .find((r) => r.argv[0] === "make" && !r.argv.includes("--dry-run"));
}

describe("resolution order", () => {
  const project = {
    // A project loadout that extends a built-in and changes two fields.
    "SLS character": { extends: "humanoid", faceLimit: 15000, animation: "idle" },
    // An override of a built-in replaces only the fields it names.
    prop: { faceLimit: 3000 },
    environment: null,
  };
  const all = merge(BUILTIN, project);

  it("takes built-in fields first, project fields over them, and the call's options last", () => {
    const r = resolveOptions({ loadout: "SLS character", faceLimit: 9000, textureQuality: "detailed" }, all);
    expect(r.options).toMatchObject({
      rig: true, rigType: "biped", spec: "unreal", format: "glb", animation: "idle", kind: "skeletal",
    });
    // face_limit: built-in humanoid 20000, project 15000, call 9000.
    expect(r.options.params).toEqual(expect.arrayContaining(["face_limit=9000", "texture_quality=detailed"]));
    expect(r.options.params).not.toContain("face_limit=15000");
    expect(r.sources).toMatchObject({
      rig: "loadout:humanoid",
      animation: "loadout:SLS character",
      "param:face_limit": "option",
      "param:texture_quality": "option",
    });
    expect(r.loadout).toBe("SLS character");
  });

  it("without a call option the project value beats the built-in it extends", () => {
    const r = resolveOptions({ loadout: "SLS character" }, all);
    expect(r.options.params).toContain("face_limit=15000");
    expect(r.sources["param:face_limit"]).toBe("loadout:SLS character");
    expect(r.sources["param:texture_quality"]).toBe("loadout:humanoid");
  });

  it("an override names only the fields it changes, and null removes a loadout", () => {
    const r = resolveOptions({ loadout: "prop" }, all);
    expect(r.options).toMatchObject({ rig: false, kind: "static" });
    expect(r.options.params).toContain("face_limit=3000");
    expect(() => resolveOptions({ loadout: "environment" }, all)).toThrow(/No loadout named "environment"/);
  });

  it("an explicit params pair overrides the loadout's face limit, and options override fields", () => {
    const r = resolveOptions({ loadout: "humanoid", params: ["face_limit=7000"], rig: false, model: "P2" }, all);
    expect(r.options.params).toContain("face_limit=7000");
    expect(r.options).toMatchObject({ rig: false, model: "P2" });
    expect(r.sources).toMatchObject({ rig: "option", model: "option" });
  });

  it("rejects an unknown name, a missing parent and a cycle, listing what exists", () => {
    expect(() => resolveOptions({ loadout: "nope" }, all)).toThrow(/Available: .*humanoid/);
    expect(() => resolveOptions({ loadout: "x" }, { x: { extends: "ghost" } })).toThrow(/extends "ghost"/);
    expect(() => resolveOptions({ loadout: "a" }, { a: { extends: "b" }, b: { extends: "a" } })).toThrow(/extends itself/);
    expect(() => resolveOptions({ loadout: "a" }, {})).toThrow(/beta\.12/);
  });

  it("warns about a field generate does not use instead of passing it on", () => {
    const r = resolveOptions({ loadout: "x" }, { x: { rig: false, bogus: 1 } });
    expect(r.warnings[0]).toContain('"bogus"');
    expect(r.options).not.toHaveProperty("bogus");
  });

  it("without a loadout the call's options pass through untouched", () => {
    const r = resolveOptions({ prompt: "a crate", faceLimit: 4000 }, {});
    expect(r.options).toMatchObject({ prompt: "a crate", params: ["face_limit=4000"] });
    expect(r.loadout).toBeUndefined();
  });
});

describe("generate with a loadout", () => {
  const all = merge(BUILTIN, { "SLS character": { extends: "humanoid", faceLimit: 15000 } });

  it("runs make with the resolved settings and reports where each came from", async () => {
    const res = await task(Generate, { prompt: "a knight", loadout: "SLS character", faceLimit: 9000 }, all).run();
    expect(res.error?.message).toBeUndefined();
    const argv = makeRun()!.argv;
    expect(argv).toContain("face_limit=9000");
    expect(argv).toContain("texture_quality=standard");
    expect(argv).toContain("H3.1");
    expect(argv.join(" ")).not.toMatch(/detailed|P2/);
    expect(res.data!.settings).toMatchObject({
      loadout: "SLS character",
      sources: { rig: "loadout:humanoid", "param:face_limit": "option", "param:texture_quality": "loadout:humanoid" },
      loadoutGuidance: expect.stringContaining("T-pose"),
    });
    expect(res.data!.import).toBeDefined();
  });

  it("a dry run lists the same sources", async () => {
    const res = await task(Generate, { prompt: "a crate", loadout: "prop", dryRun: true }, all).run();
    expect(res.data!.settings).toMatchObject({ loadout: "prop", sources: { rig: "loadout:prop", kind: "loadout:prop" } });
    expect(res.data!.import).toMatchObject({ kind: "static" });
    expect(res.data!.settings.chain).toBeUndefined();
  });

  it("passes import options from the loadout to asset(import_model)", async () => {
    const res = await task(Generate, { prompt: "a hall", loadout: "environment", dryRun: true }, all).run();
    expect(res.data!.import).toMatchObject({ kind: "static", nanite: true });
  });

  it("fails before spending when the loadout does not exist", async () => {
    const res = await task(Generate, { prompt: "a knight", loadout: "ghost" }, all).run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain('No loadout named "ghost"');
    expect(existsSync(recordFile)).toBe(false);
  });
});

describe("the built-in loadouts against the real pinned CLI", () => {
  // Offline: --dry-run needs no key and makes no network calls.
  it.each(Object.keys(BUILTIN))("%s plans a valid, cheap generation", async (name) => {
    delete process.env.UE_MCP_TRIPO_CLI;
    delete process.env.TRIPO_API_KEY;
    const res = await task(Generate, { prompt: "a test subject", loadout: name, dryRun: true }, BUILTIN).run();
    expect(res.error?.message).toBeUndefined();
    const plan = res.data!.plan as { valid: boolean; warnings: string[]; steps: Array<{ name: string; payload: Record<string, unknown> }> };
    expect(plan.valid).toBe(true);
    const gen = plan.steps[0].payload;
    expect(gen.model).toBe("v3.1-20260211");
    expect(gen.texture_quality).toBe("standard");
    expect(gen.face_limit).toBe(BUILTIN[name].faceLimit);
    expect(gen).not.toHaveProperty("geometry_quality");
    expect(plan.warnings.filter((w) => /removed|adjusted/.test(w))).toEqual([]);
    // The generation step stays cheap; the total adds the rig (25) for rigged loadouts.
    const est = res.data!.creditEstimate as { credits: number; steps: Array<{ basis?: string; credits: number }> };
    const genCredits = est.steps.find((s) => s.basis === "cli")!.credits;
    expect(genCredits).toBeLessThanOrEqual(35);
    expect(est.credits).toBe(genCredits + (BUILTIN[name].rig === true ? 25 : 0));
    expect(gen.pbr).toBe(BUILTIN[name].pbr);
    if (name === "humanoid") {
      // The verified settings reach the request intact; the CLI picks the texture version itself.
      expect(gen).toMatchObject({
        smart_low_poly: true,
        face_limit: 8000,
        pbr: false,
        delight: true,
        texture_alignment: "original_image",
        orientation: "align_image",
      });
    }
    const rigged = BUILTIN[name].rig === true;
    expect(plan.steps.some((s) => s.name === "rig")).toBe(rigged);
    if (name === "creature") expect(plan.steps.find((s) => s.name === "rig")!.payload).toMatchObject({ rig_type: "quadruped" });
    if (name === "humanoid") expect(plan.steps.find((s) => s.name === "rig")!.payload).toMatchObject({ rig_type: "biped", spec: "unreal" });
  }, 30000);
});

describe("loadouts action", () => {
  const all = merge(BUILTIN, { "SLS character": { extends: "humanoid", faceLimit: 15000 } });

  it("lists every loadout with its resolved settings and sources", async () => {
    const res = await task(Loadouts, {}, all).run();
    expect(res.error?.message).toBeUndefined();
    const list = res.data!.loadouts as ReturnType<typeof describeLoadout>[];
    expect(list.map((l) => l.name)).toEqual(["humanoid", "creature", "prop", "hero-prop", "environment", "SLS character"]);
    const sls = list.find((l) => l.name === "SLS character")!;
    expect(sls).toMatchObject({
      extends: "humanoid",
      settings: { rig: true, rigType: "biped", format: "glb" },
      params: { face_limit: "15000", texture_quality: "standard" },
      sources: { rig: "loadout:humanoid", "param:face_limit": "loadout:SLS character" },
    });
  });

  it("shows one loadout, and says so when none are configured", async () => {
    const one = await task(Loadouts, { name: "prop" }, all).run();
    expect((one.data!.loadouts as unknown[]).length).toBe(1);
    const bad = await task(Loadouts, { name: "ghost" }, all).run();
    expect(bad.error!.message).toContain("Available:");
    const none = await task(Loadouts, {}).run();
    expect(none.data!.loadouts).toEqual([]);
    expect(none.data!.message).toContain("beta.12");
  });

  it("reads the loadouts from a plugin config, skipping removed entries", () => {
    expect(Object.keys(loadoutsFrom({ loadouts: { a: { rig: false }, b: null } }))).toEqual(["a"]);
    expect(loadoutsFrom(undefined)).toEqual({});
  });
});
