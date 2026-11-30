/**
 * Runs the tripo-cli binary this package pins.
 *
 * The binary is resolved from the plugin's own node_modules and started with
 * the server's own Node (process.execPath): no global install, no npx, no
 * shell. UE_MCP_TRIPO_CLI points at another script, which the tests use for a
 * fake CLI.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Flags the plugin adds to every command unless the caller already passed them. */
export const ADDED_FLAGS = ["--json", "--yes", "--no-open"] as const;

/** Commands the passthrough refuses, with the way to get the same result. */
const REFUSED: Record<string, string> = {
  mcp: "`tripo mcp` starts a stdio server that never exits. Run the individual commands through tripo(action=\"cli\") instead.",
  update:
    "`tripo update` installs tripo-cli globally, which this plugin does not use. Update the plugin instead: ue-mcp plugin update tripo.",
};

export function cliPath(): string {
  const override = process.env.UE_MCP_TRIPO_CLI;
  if (override) return override;
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve("tripo-cli/package.json");
  const pkg = require(pkgPath) as { bin?: string | Record<string, string> };
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.tripo;
  if (!bin) throw new Error(`tripo-cli at ${dirname(pkgPath)} declares no "tripo" bin.`);
  return join(dirname(pkgPath), bin);
}

/** The pinned tripo-cli version, or null when it cannot be read (an override path). */
export function cliVersion(): string | null {
  try {
    const require = createRequire(import.meta.url);
    return (require("tripo-cli/package.json") as { version: string }).version;
  } catch {
    return null;
  }
}

/** Append --json, --yes and --no-open, skipping any the caller already passed. */
export function withAddedFlags(args: string[]): string[] {
  const out = [...args];
  for (const f of ADDED_FLAGS) if (!out.includes(f)) out.push(f);
  return out;
}

export function refusal(args: string[]): string | null {
  const command = args.find((a) => !a.startsWith("-"));
  return command && REFUSED[command] ? REFUSED[command] : null;
}

export interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** stdout parsed as JSON, or undefined when it is not JSON (docs, completion). */
  json?: unknown;
  timedOut: boolean;
}

/** Parse the last non-empty stdout line as JSON; the CLI prints exactly one result line. */
export function parseJsonLine(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    try {
      return JSON.parse(lines[lines.length - 1]);
    } catch {
      return undefined;
    }
  }
}

export function tail(text: string, lines = 20): string {
  return text.split(/\r?\n/).filter((l) => l.trim()).slice(-lines).join("\n");
}

const ANSI = /\x1b\[[0-9;]*m/g;
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** Run the CLI to completion (or until the timeout), capturing stdout and stderr. */
export function runCli(args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath(), ...args], {
      cwd: opts.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout!.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, opts.timeoutMs)
      : undefined;
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr: stripAnsi(stderr), json: parseJsonLine(stdout), timedOut });
    });
  });
}

/** Message for a failed run: the CLI's own error JSON, its suggestion, and a stderr tail. */
export function failureMessage(args: string[], r: CliResult, timeoutMs?: number): string {
  const j = (r.json ?? {}) as { error?: string; suggestion?: string; task_id?: string };
  const head = r.timedOut
    ? `tripo ${args[0] ?? ""} did not finish within ${Math.round((timeoutMs ?? 0) / 1000)}s and was stopped. ` +
      `A task it already submitted keeps running on Tripo's side: find it with tripo(action="cli", args=["history"]), ` +
      `or pass --no-wait and follow up with ["task","watch","<id>"].`
    : `tripo ${args[0] ?? ""} exited ${r.exitCode}: ${j.error ?? "no error message"}`;
  const parts = [head];
  if (j.suggestion) parts.push(`Suggestion: ${j.suggestion}`);
  if (j.task_id) parts.push(`Task: ${j.task_id}`);
  const err = tail(r.stderr);
  if (err) parts.push(`stderr:\n${err}`);
  return parts.join("\n");
}

/**
 * Start the CLI detached, with stdout and stderr going to files, so it keeps
 * running when the MCP call (or the server) goes away.
 */
export function startDetached(args: string[], opts: { cwd?: string; stdoutFile: string; stderrFile: string }): ChildProcess {
  const out = openSync(opts.stdoutFile, "w");
  const err = openSync(opts.stderrFile, "w");
  try {
    const child = spawn(process.execPath, [cliPath(), ...args], {
      cwd: opts.cwd,
      env: process.env,
      stdio: ["ignore", out, err],
      detached: true,
      windowsHide: true,
    });
    child.unref();
    return child;
  } finally {
    closeSync(out);
    closeSync(err);
  }
}

/**
 * Where the CLI runs: <project>/Saved/Tripo, so its `.tripo` directory
 * context and default output stay out of the project root and `@last`
 * resolves the same way for every call. Without a project, a temp folder.
 */
export function workDir(projectDir: string | null | undefined): string {
  const dir = projectDir ? join(projectDir, "Saved", "Tripo") : join(tmpdir(), "ue-mcp-tripo");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
