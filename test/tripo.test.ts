/**
 * The plugin against a mocked Tripo v3 API and a mocked core import. Nothing
 * here reaches the real Tripo service or an editor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Generate from "../src/tasks/Generate.js";
import ImportModel from "../src/tasks/ImportModel.js";
import Status from "../src/tasks/Status.js";
import Setup from "../src/tasks/Setup.js";

const BASE = "https://tripo.test";
const CDN = "https://cdn.tripo.test";

interface FakeTask {
  task_id: string;
  type: string;
  body: Record<string, unknown>;
  polls: number;
  fail?: string;
  output?: Record<string, unknown>;
}

interface Request {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  form?: boolean;
  auth?: string | null;
}

const ROUTE_TYPES: Record<string, string> = {
  "/v3/generation/text-to-model": "text_to_model",
  "/v3/generation/image-to-model": "image_to_model",
  "/v3/animations/rig-check": "animate_prerigcheck",
  "/v3/animations/rig": "animate_rig",
  "/v3/animations/retarget": "animate_retarget",
  "/v3/models/convert": "convert_model",
};

/** A minimal stand-in for Tripo: tasks run for one poll, then succeed (or fail when told to). */
class FakeTripo {
  tasks = new Map<string, FakeTask>();
  requests: Request[] = [];
  next = 1;
  /** Task type -> failure message for the next task of that type. */
  failures: Record<string, string> = {};
  /** Overrides for a type's success output. */
  outputs: Record<string, Record<string, unknown>> = {};
  /** Route -> error response for creation. */
  createErrors: Record<string, { status: number; body: unknown }> = {};
  /** Polls a task needs before it finishes. */
  pollsToFinish = 1;

  fetch = async (input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin === CDN) return new Response(`model-bytes:${url.pathname}`, { status: 200 });
    if (url.origin !== BASE) throw new Error(`unexpected host ${url.origin}`);

    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const isForm = init?.body instanceof FormData;
    const body = !isForm && typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path: url.pathname, body, form: isForm, auth: headers.get("authorization") });

    if (method === "POST" && url.pathname === "/v3/files") {
      const file = (init!.body as FormData).get("file");
      expect(file).toBeInstanceOf(Blob);
      return json({ code: 0, data: { file_token: "file_abc123" } });
    }
    if (method === "GET" && url.pathname === "/v3/account/balance") {
      return json({ code: 0, data: { balance: 1200, frozen: 200 } });
    }
    if (method === "POST" && ROUTE_TYPES[url.pathname]) {
      const err = this.createErrors[url.pathname];
      if (err) return json(err.body, err.status);
      const type = ROUTE_TYPES[url.pathname];
      const task_id = `${type}-${this.next++}`;
      const fail = this.failures[type];
      delete this.failures[type];
      this.tasks.set(task_id, { task_id, type, body: body!, polls: 0, fail });
      return json({ code: 0, data: { task_id } });
    }
    const m = /^\/v3\/tasks\/(.+)$/.exec(url.pathname);
    if (method === "GET" && m) {
      const t = this.tasks.get(decodeURIComponent(m[1]));
      if (!t) return json({ code: 2001, message: "Task not found", suggestion: "Check the task id" }, 404);
      t.polls++;
      if (t.polls <= this.pollsToFinish) {
        return json({ code: 0, data: { task_id: t.task_id, type: t.type, status: "running", progress: 50 } });
      }
      if (t.fail) {
        return json({
          code: 0,
          data: { task_id: t.task_id, type: t.type, status: "failed", progress: 100, error_code: 3001, error_message: t.fail },
        });
      }
      return json({
        code: 0,
        data: { task_id: t.task_id, type: t.type, status: "success", progress: 100, credits_consumed: 10, output: this.outputFor(t) },
      });
    }
    return json({ code: 4001, message: `no route ${method} ${url.pathname}` }, 404);
  };

  outputFor(t: FakeTask): Record<string, unknown> {
    if (this.outputs[t.type]) return this.outputs[t.type];
    if (t.type === "animate_prerigcheck") return { riggable: true, rig_type: "biped" };
    const ext = t.type === "convert_model" ? "fbx" : "glb";
    return { model_url: `${CDN}/${t.task_id}/model.${ext}?sig=x`, rendered_image_url: `${CDN}/${t.task_id}/render.webp` };
  }

  created(): Array<{ path: string; body: Record<string, unknown> }> {
    return this.requests
      .filter((r) => r.method === "POST" && ROUTE_TYPES[r.path])
      .map((r) => ({ path: r.path, body: r.body! }));
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type AnyTask = { run(): Promise<{ success: boolean; data?: Record<string, unknown>; error?: Error }> };

/** Build a task with core's asset(import_model) mocked. */
function make<T>(Ctor: new (ctx: never, o: never) => T, options: Record<string, unknown>, importResult?: { success: boolean; data?: unknown; error?: Error }) {
  const task = new Ctor({ executionPhase: "task" } as never, options as never);
  const call = vi.fn(async (_name: string, params: Record<string, unknown>) =>
    importResult ?? { success: true, data: { kind: params.kind === "skeletal" ? "skeletal" : "static", mesh: `/Game/Tripo/${params.name}`, warnings: [] } },
  );
  (task as unknown as { call: typeof call }).call = call;
  return { task: task as unknown as AnyTask, call };
}

let tripo: FakeTripo;
let downloadDir: string;

beforeEach(() => {
  tripo = new FakeTripo();
  vi.stubGlobal("fetch", tripo.fetch);
  process.env.TRIPO_API_KEY = "tsk_test";
  process.env.TRIPO_BASE_URL = BASE;
  process.env.TRIPO_POLL_INTERVAL_MS = "1";
  downloadDir = mkdtempSync(join(tmpdir(), "tripo-test-"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.TRIPO_API_KEY;
  delete process.env.TRIPO_BASE_URL;
  delete process.env.TRIPO_POLL_INTERVAL_MS;
});

describe("generate", () => {
  it("runs generate, rig-check, rig, retarget and convert, downloads the FBX, and imports it through core as skeletal", async () => {
    const { task, call } = make(Generate, {
      prompt: "a cartoon knight",
      animation: "walk",
      place: true,
      location: { x: 0, y: 0, z: 100 },
      downloadDir,
    });
    const res = await task.run();
    expect(res.error?.message).toBeUndefined();
    expect(res.success).toBe(true);

    const created = tripo.created();
    expect(created.map((c) => c.path)).toEqual([
      "/v3/generation/text-to-model",
      "/v3/animations/rig-check",
      "/v3/animations/rig",
      "/v3/animations/retarget",
      "/v3/models/convert",
    ]);
    const [gen, check, rig, retarget, convert] = created;
    expect(gen.body).toMatchObject({ prompt: "a cartoon knight", model: "v3.1-20260211", texture: true, pbr: true });
    expect(check.body).toEqual({ input: "text_to_model-1" });
    expect(rig.body).toMatchObject({ input: "text_to_model-1", model: "v3.0-20260909", rig_type: "biped", spec: "unreal", out_format: "glb" });
    expect(retarget.body).toMatchObject({ input: "animate_rig-3", animation: "preset:walk", export_with_geometry: true });
    expect(convert.body).toMatchObject({ input: "animate_retarget-4", format: "FBX", texture_packaging: "embedded", with_animation: true });
    expect(tripo.requests.every((r) => r.auth === "Bearer tsk_test")).toBe(true);

    const data = res.data!;
    expect(data.status).toBe("imported");
    expect(data.taskIds).toEqual({
      generate: "text_to_model-1",
      rigcheck: "animate_prerigcheck-2",
      rig: "animate_rig-3",
      retarget: "animate_retarget-4",
      convert: "convert_model-5",
    });
    expect((data.stages as Array<{ status: string }>).every((s) => s.status === "success")).toBe(true);

    const localPath = data.localModelPath as string;
    expect(localPath).toBe(join(downloadDir, "ACartoonKnight.fbx"));
    expect(readFileSync(localPath, "utf8")).toBe("model-bytes:/convert_model-5/model.fbx");

    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("asset.import_model", {
      filePath: localPath,
      destination: "/Game/Tripo",
      kind: "skeletal",
      name: "ACartoonKnight",
      place: true,
      location: { x: 0, y: 0, z: 100 },
    });
    expect(data.import).toMatchObject({ kind: "skeletal", mesh: "/Game/Tripo/ACartoonKnight" });
  });

  it("uploads a local image and passes its file token as the image_to_model input", async () => {
    const img = join(downloadDir, "ref.png");
    writeFileSync(img, "png-bytes");
    const { task } = make(Generate, { imagePath: img, downloadDir, name: "Hero" });
    const res = await task.run();
    expect(res.success).toBe(true);
    const upload = tripo.requests.find((r) => r.path === "/v3/files");
    expect(upload?.form).toBe(true);
    expect(tripo.created()[0]).toMatchObject({ path: "/v3/generation/image-to-model", body: { input: "file_abc123" } });
  });

  it("skips rigging and conversion for rig=false format=glb and imports with kind auto", async () => {
    const { task, call } = make(Generate, { prompt: "a crate", rig: false, format: "glb", downloadDir });
    const res = await task.run();
    expect(res.success).toBe(true);
    expect(tripo.created().map((c) => c.path)).toEqual(["/v3/generation/text-to-model"]);
    expect(call.mock.calls[0][1]).toMatchObject({ kind: "auto", filePath: join(downloadDir, "ACrate.glb") });
  });

  it("returns the generation task id at once with wait=false", async () => {
    const { task, call } = make(Generate, { prompt: "a tree", wait: false });
    const res = await task.run();
    expect(res.data).toMatchObject({ status: "queued", taskId: "text_to_model-1" });
    expect(tripo.requests.filter((r) => r.method === "GET")).toHaveLength(0);
    expect(call).not.toHaveBeenCalled();
  });

  it("fails with a message naming TRIPO_API_KEY when the key is missing", async () => {
    delete process.env.TRIPO_API_KEY;
    const { task } = make(Generate, { prompt: "a cat" });
    const res = await task.run();
    expect(res.success).toBe(false);
    expect(res.error?.message).toContain("TRIPO_API_KEY is not set");
    expect(tripo.requests).toHaveLength(0);
  });

  it("reports Tripo's own error text and the stages so far when a task fails", async () => {
    tripo.failures.animate_rig = "Model topology is not supported for rigging";
    const { task, call } = make(Generate, { prompt: "a blob", downloadDir });
    const res = await task.run();
    expect(res.success).toBe(false);
    const msg = res.error!.message;
    expect(msg).toContain("Model topology is not supported for rigging");
    expect(msg).toContain("animate_rig task animate_rig-3 ended failed (error_code 3001)");
    expect(msg).toContain("generate text_to_model-1 success");
    expect(call).not.toHaveBeenCalled();
  });

  it("reports Tripo's error body when task creation is refused", async () => {
    tripo.createErrors["/v3/generation/text-to-model"] = {
      status: 403,
      body: { code: 2010, status: "error", message: "Insufficient credits", suggestion: "Top up your account" },
    };
    const { task } = make(Generate, { prompt: "a dragon" });
    const res = await task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("HTTP 403, code 2010): Insufficient credits Suggestion: Top up your account");
  });

  it("stops when rig-check says the model cannot be rigged", async () => {
    tripo.outputs.animate_prerigcheck = { riggable: false, rig_type: "others" };
    const { task } = make(Generate, { prompt: "a rock", downloadDir });
    const res = await task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("cannot be rigged (detected others)");
    expect(tripo.created().map((c) => c.path)).not.toContain("/v3/animations/rig");
  });

  it("returns a pending result with the continuing call when the wait budget runs out, and import finishes it", async () => {
    tripo.pollsToFinish = 2;
    const first = make(Generate, { prompt: "a robot", waitSec: 0, downloadDir });
    const pending = await first.task.run();
    expect(pending.success).toBe(true);
    expect(pending.data).toMatchObject({
      status: "pending",
      stage: "generate",
      taskId: "text_to_model-1",
      resume: { action: "import", taskId: "text_to_model-1" },
    });
    expect(first.call).not.toHaveBeenCalled();

    const second = make(ImportModel, { taskId: "text_to_model-1", downloadDir, name: "Robot" });
    const done = await second.task.run();
    expect(done.error?.message).toBeUndefined();
    expect(done.data).toMatchObject({ status: "imported", taskIds: { generate: "text_to_model-1", convert: "convert_model-4" } });
    expect(second.call.mock.calls[0][1]).toMatchObject({ kind: "skeletal", name: "Robot" });
  });

  it("surfaces a core import failure with the downloaded path to retry from", async () => {
    const { task } = make(Generate, { prompt: "a lamp", rig: false, downloadDir }, { success: false, error: new Error("Unknown action import_model") });
    const res = await task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain("asset(import_model) failed");
    expect(res.error!.message).toContain(`tripo(action="import", filePath="${join(downloadDir, "ALamp.fbx")}")`);
  });
});

describe("import", () => {
  it("imports a file on disk through core without calling Tripo", async () => {
    const { task, call } = make(ImportModel, { filePath: "C:/models/knight.fbx", kind: "skeletal", destination: "/Game/Chars" });
    const res = await task.run();
    expect(res.success).toBe(true);
    expect(tripo.requests).toHaveLength(0);
    expect(call).toHaveBeenCalledWith("asset.import_model", { filePath: "C:/models/knight.fbx", destination: "/Game/Chars", kind: "skeletal" });
  });

  it("continues from a rig task straight to conversion", async () => {
    tripo.tasks.set("rig-x", { task_id: "rig-x", type: "animate_rig", body: {}, polls: 5 });
    const { task } = make(ImportModel, { taskId: "rig-x", downloadDir, name: "Knight" });
    const res = await task.run();
    expect(res.success).toBe(true);
    expect(tripo.created()).toEqual([{ path: "/v3/models/convert", body: expect.objectContaining({ input: "rig-x", format: "FBX" }) }]);
  });
});

describe("status and setup", () => {
  it("status reads one task without waiting", async () => {
    tripo.tasks.set("t1", { task_id: "t1", type: "animate_rig", body: {}, polls: 5, fail: "Rig failed: no humanoid detected" });
    const { task } = make(Status, { taskId: "t1" });
    const res = await task.run();
    expect(res.data).toMatchObject({ taskId: "t1", status: "failed", done: true, errorCode: 3001 });
    expect(res.data!.error).toContain("Rig failed: no humanoid detected");
  });

  it("setup reads the balance", async () => {
    const { task } = make(Setup, {});
    const res = await task.run();
    expect(res.data).toMatchObject({ keyAccepted: true, balance: 1200, frozen: 200, available: 1000 });
  });

  it("setup names the variable when the key is missing", async () => {
    delete process.env.TRIPO_API_KEY;
    const { task } = make(Setup, {});
    const res = await task.run();
    expect(res.success).toBe(false);
    expect(res.error!.message).toMatch(/^TRIPO_API_KEY is not set/);
  });
});
