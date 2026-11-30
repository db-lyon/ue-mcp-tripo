/**
 * TripoClient - the single place that knows the Tripo OpenAPI contract (v3).
 *
 * Every endpoint, header and response field the plugin depends on lives here,
 * so a contract change is a one-file edit. Task code never talks to Tripo
 * directly.
 *
 * Contract (https://developers.tripo3d.ai/en/docs; v2 was retired 2026-10-31):
 *   POST /v3/generation/text-to-model   { model, prompt, ... }      -> { code: 0, data: { task_id } }
 *   POST /v3/generation/image-to-model  { model, input, ... }
 *   POST /v3/animations/rig-check       { input }
 *   POST /v3/animations/rig             { input, model, rig_type, spec, out_format }
 *   POST /v3/animations/retarget        { input, animation, out_format, ... }
 *   POST /v3/models/convert             { input, format, ... }
 *   GET  /v3/tasks/{task_id}                                        -> { code: 0, data: TripoTask }
 *   POST /v3/files                      multipart "file"            -> { code: 0, data: { file_token } }
 *   GET  /v3/account/balance                                        -> { code: 0, data: { balance, frozen } }
 *   Errors                                                          -> { code, message, suggestion }
 *
 * `input` is one string: a task id, a file token or a public URL.
 */
import { createWriteStream } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const API_KEY_ENV = "TRIPO_API_KEY";
const DEFAULT_BASE_URL = "https://openapi.tripo3d.ai";

/** Task type (as Tripo reports it in GET /tasks) to its creation route. */
export const ROUTES = {
  text_to_model: "/v3/generation/text-to-model",
  image_to_model: "/v3/generation/image-to-model",
  animate_prerigcheck: "/v3/animations/rig-check",
  animate_rig: "/v3/animations/rig",
  animate_retarget: "/v3/animations/retarget",
  convert_model: "/v3/models/convert",
} as const;

export type TaskType = keyof typeof ROUTES;

export type TripoStatus = "queued" | "running" | "success" | "failed" | "cancelled" | "banned" | "expired" | "unknown";

export interface TripoTask {
  task_id: string;
  type: string;
  status: TripoStatus;
  progress?: number;
  output?: {
    model_url?: string;
    rendered_image_url?: string;
    riggable?: boolean;
    rig_type?: string;
    topology?: string;
    [key: string]: unknown;
  };
  error_code?: number;
  error_message?: string;
  error_msg?: string;
  credits_consumed?: number;
  created_at?: string;
  completed_at?: string;
}

export interface Balance {
  balance: number;
  frozen: number;
}

export interface PollOptions {
  /** Stop waiting after this long. The task keeps running on Tripo's side. */
  timeoutMs: number;
  intervalMs?: number;
  onProgress?: (task: TripoTask) => void;
}

/** Statuses after which a task never changes again. `unknown` is not one of them. */
const TERMINAL: ReadonlySet<string> = new Set(["success", "failed", "cancelled", "banned", "expired"]);

export function isTerminal(status: string): boolean {
  return TERMINAL.has(status);
}

export class TripoError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
    readonly code?: number,
    readonly suggestion?: string,
  ) {
    super(message);
    this.name = "TripoError";
  }
}

/** Thrown by poll() when the wait budget runs out before the task finishes. */
export class TripoPending extends Error {
  constructor(readonly task: TripoTask) {
    super(`Tripo task ${task.task_id} (${task.type}) is still ${task.status} at ${task.progress ?? 0}%`);
    this.name = "TripoPending";
  }
}

export class TripoClient {
  private readonly apiKey: string;
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pollIntervalMs: number;

  constructor(opts: { apiKey?: string; baseUrl?: string; fetchImpl?: typeof fetch; pollIntervalMs?: number } = {}) {
    const key = opts.apiKey ?? process.env[API_KEY_ENV];
    if (!key) {
      throw new TripoError(
        `${API_KEY_ENV} is not set. Create a key at https://platform.tripo3d.ai (API keys), set ` +
          `${API_KEY_ENV} in the environment of the ue-mcp server process, and restart the server.`,
      );
    }
    this.apiKey = key;
    this.baseUrl = (opts.baseUrl ?? process.env.TRIPO_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.pollIntervalMs = opts.pollIntervalMs ?? (Number(process.env.TRIPO_POLL_INTERVAL_MS) || 3000);
  }

  /** Create a task. Returns its id. Never retried: a retry would bill twice. */
  async createTask(type: TaskType, body: Record<string, unknown>): Promise<string> {
    const data = await this.json<{ task_id?: string }>("POST", ROUTES[type], body);
    if (!data.task_id) throw new TripoError(`Tripo created no task id for ${type}: ${JSON.stringify(data)}`);
    return data.task_id;
  }

  async getTask(taskId: string): Promise<TripoTask> {
    return this.json<TripoTask>("GET", `/v3/tasks/${encodeURIComponent(taskId)}`);
  }

  async balance(): Promise<Balance> {
    return this.json<Balance>("GET", "/v3/account/balance");
  }

  /** Upload a local image. Returns the file token an image_to_model `input` takes. */
  async uploadImage(path: string): Promise<string> {
    const mime = imageMime(path);
    const bytes = await readFile(path);
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mime }), basename(path));
    const data = await this.json<{ file_token?: string }>("POST", "/v3/files", form);
    if (!data.file_token) throw new TripoError(`Tripo upload returned no file_token: ${JSON.stringify(data)}`);
    return data.file_token;
  }

  /**
   * Poll until the task is terminal. Returns the successful task, throws
   * TripoError carrying Tripo's own text on failure, and throws TripoPending
   * when the budget runs out first.
   */
  async poll(taskId: string, opts: PollOptions): Promise<TripoTask> {
    const deadline = Date.now() + opts.timeoutMs;
    const interval = opts.intervalMs ?? this.pollIntervalMs;
    for (;;) {
      const task = await this.getTask(taskId);
      opts.onProgress?.(task);
      if (isTerminal(task.status)) {
        if (task.status !== "success") throw new TripoError(failureText(task), undefined, task.error_code);
        return task;
      }
      if (Date.now() + interval > deadline) throw new TripoPending(task);
      await delay(interval);
    }
  }

  /** Stream a Tripo output URL to disk. Output URLs are signed, so no auth header. */
  async download(url: string, destPath: string): Promise<string> {
    await mkdir(dirname(destPath), { recursive: true });
    const res = await this.fetchImpl(url);
    if (!res.ok || !res.body) throw new TripoError(`Download failed (HTTP ${res.status}) for ${url}`, res.status);
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(destPath));
    return destPath;
  }

  private async json<T>(method: "GET" | "POST", path: string, body?: Record<string, unknown> | FormData): Promise<T> {
    const isForm = body instanceof FormData;
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body && !isForm ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: { code?: number; status?: string; data?: T; message?: string; suggestion?: string } | undefined;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    const apiError = parsed && ((typeof parsed.code === "number" && parsed.code !== 0) || parsed.status === "error");
    if (!res.ok || apiError) {
      const detail = parsed?.message ?? (text.slice(0, 500) || res.statusText);
      const hint = parsed?.suggestion ? ` Suggestion: ${parsed.suggestion}` : "";
      const code = parsed?.code !== undefined ? `, code ${parsed.code}` : "";
      throw new TripoError(
        `Tripo ${method} ${path} failed (HTTP ${res.status}${code}): ${detail}${hint}`,
        res.status,
        parsed?.code,
        parsed?.suggestion,
      );
    }
    if (!parsed || parsed.data === undefined) {
      throw new TripoError(`Tripo ${method} ${path} returned no data: ${text.slice(0, 300)}`, res.status);
    }
    return parsed.data;
  }
}

/** Tripo's own words for why a task stopped. */
export function failureText(task: TripoTask): string {
  const why = task.error_message ?? task.error_msg;
  const code = task.error_code !== undefined ? ` (error_code ${task.error_code})` : "";
  return `Tripo ${task.type} task ${task.task_id} ended ${task.status}${code}${why ? `: ${why}` : ""}`;
}

function imageMime(path: string): string {
  const ext = extname(path).slice(1).toLowerCase();
  const mime: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
  const hit = mime[ext];
  if (!hit) throw new TripoError(`Unsupported image type ".${ext}" for ${path}; use png, jpg or webp.`);
  return hit;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
