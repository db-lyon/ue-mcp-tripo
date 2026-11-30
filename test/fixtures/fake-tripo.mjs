#!/usr/bin/env node
/**
 * Stands in for tripo-cli in the tests (UE_MCP_TRIPO_CLI points here). It
 * records its argv and mimics the real CLI's output contract: one JSON line on
 * stdout, progress on stderr, error JSON plus a non-zero exit on failure.
 *
 *   FAKE_TRIPO_RECORD   file to append {argv, cwd, env} lines to
 *   FAKE_TRIPO_MODE     ok (default) | fail | crash | stopped-early
 *   FAKE_TRIPO_DELAY_MS how long make takes
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const mode = process.env.FAKE_TRIPO_MODE ?? "ok";
if (process.env.FAKE_TRIPO_RECORD) {
  appendFileSync(
    process.env.FAKE_TRIPO_RECORD,
    JSON.stringify({ argv, cwd: process.cwd(), apiKey: process.env.TRIPO_API_KEY ?? null }) + "\n",
  );
}
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const command = argv[0];

if (command === "balance") {
  emit({ balance: 1200, frozen: 200 });
  process.exit(0);
}

if (command === "docs") {
  process.stdout.write("# Tripo CLI Skill\n\nplain text\n");
  process.exit(0);
}

if (command === "task" && mode === "fail") {
  process.stderr.write("\x1b[31m✗ task not found\x1b[39m\n  → check the id\n");
  emit({ error: "task not found", exit_code: 8, suggestion: "check the task id" });
  process.exit(8);
}

if (command === "make") {
  if (argv.includes("--dry-run")) {
    const valid = mode !== "fail";
    emit({
      dry_run: true,
      valid,
      input: argv[1],
      steps: [{ name: "text-to-model", payload: { prompt: argv[1], pbr: true } }],
      warnings: [],
      errors: valid ? [] : ["face_limit out of range"],
      generation_credits_estimate: valid ? 110 : null,
    });
    process.exit(valid ? 0 : 2);
  }

  process.stderr.write("── Plan ──\n");
  process.stderr.write("task created gen-1 (@knight)\n");
  await sleep(Number(process.env.FAKE_TRIPO_DELAY_MS ?? 0));

  if (mode === "crash") process.exit(1);
  if (mode === "fail") {
    process.stderr.write("\x1b[31m✗ Model topology is not supported for rigging\x1b[39m\n");
    emit({ error: "Model topology is not supported for rigging", exit_code: 6, task_id: "rig-3" });
    process.exit(6);
  }

  process.stderr.write("task created rig-2 (@knight-rig)\ntask created convert-3 (@knight-convert)\n");
  const out = resolve(opt("-o") ?? "tripo-out");
  mkdirSync(out, { recursive: true });
  if (mode === "stopped-early") {
    writeFileSync(join(out, "source.glb"), "glb");
    emit({
      task_id: "check-2",
      type: "animate_prerigcheck",
      status: "success",
      credits_consumed: 110,
      output_dir: out,
      files: ["source.glb"],
      source_model_file: join(out, "source.glb"),
    });
    process.exit(0);
  }
  writeFileSync(join(out, "model.fbx"), "fbx");
  emit({
    task_id: "convert-3",
    type: "convert_model",
    status: "success",
    credits_consumed: 145,
    credits_breakdown: [
      { task_id: "gen-1", type: "text_to_model", credits_consumed: 110 },
      { task_id: "rig-2", type: "animate_rig", credits_consumed: 30 },
      { task_id: "convert-3", type: "convert_model", credits_consumed: 5 },
    ],
    output_dir: out,
    files: ["model.fbx", "preview.png", "task.json"],
    // Relative, as the real CLI may print it: generate resolves it against its cwd.
    model_file: join(out, "model.fbx").slice(process.cwd().length + 1),
    preview: join(out, "preview.png"),
  });
  process.exit(0);
}

emit({ ok: true, argv });
