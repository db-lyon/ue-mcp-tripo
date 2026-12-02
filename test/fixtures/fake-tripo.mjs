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
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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

// whoami mirrors dist/commands/login.js: exit 3 with error JSON when no key is
// configured, else the masked key, its source, profile and region.
if (command === "whoami") {
  if (process.env.FAKE_TRIPO_WHOAMI === "out") {
    emit({ error: "no API key configured", exit_code: 3, suggestion: 'run "tripo login"' });
    process.exit(3);
  }
  if (process.env.FAKE_TRIPO_WHOAMI === "net") {
    emit({ error: "network unreachable", exit_code: 7 });
    process.exit(7);
  }
  emit({
    key: "tsk_****test",
    source: process.env.TRIPO_API_KEY ? "env:TRIPO_API_KEY" : "profile:default",
    profile: "default",
    region: "ov",
    api_base_url: "https://api.tripo3d.ai/v2/openapi",
    balance: 1200,
    frozen: 200,
    profiles: [{ name: "default", region: "ov", active: true }],
  });
  process.exit(0);
}

// login --no-wait mirrors runHeadlessLogin. FAKE_TRIPO_LOGIN_STATE is the
// parked grant (the CLI's pending-login.json); FAKE_TRIPO_LOGIN decides what a
// check finds: pending (default) | approved | expired | denied | net.
if (command === "login") {
  const stateFile = process.env.FAKE_TRIPO_LOGIN_STATE;
  const region = opt("--region");
  if (!region) {
    emit({ error: "non-interactive login needs --region", exit_code: 2 });
    process.exit(2);
  }
  const parked = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null;
  const result = process.env.FAKE_TRIPO_LOGIN ?? "pending";
  if (parked) {
    if (result === "approved") {
      unlinkSync(stateFile);
      emit({ status: "logged_in", profile: "default", region, key: "tsk_****test", balance: 1200 });
      process.exit(0);
    }
    if (result === "expired" || result === "denied") {
      unlinkSync(stateFile);
      const error = result === "expired" ? 'authorization expired - run "tripo login" again for a fresh code' : 'authorization denied - run "tripo login" again to retry';
      emit({ error, exit_code: 3 });
      process.exit(3);
    }
    if (result === "net") {
      emit({ error: "authorization service unavailable (boom); the code is still valid", exit_code: 7 });
      process.exit(7);
    }
  }
  const grant = parked ?? { user_code: process.env.FAKE_TRIPO_LOGIN_CODE ?? "ABCD-1234", expires_in: Number(process.env.FAKE_TRIPO_LOGIN_EXPIRES ?? 900) };
  if (!parked && stateFile) writeFileSync(stateFile, JSON.stringify(grant));
  emit({
    status: "pending",
    profile: "default",
    region,
    user_code: grant.user_code,
    verification_url: `https://developers.tripo3d.ai/en/cli/authorize?user_code=${grant.user_code}`,
    expires_in: grant.expires_in,
    next: `tripo login --region ${region} --no-wait`,
  });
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

// task get --download writes the raw GLB, preview.png and task.json, like downloadArtifacts.
if (command === "task" && argv[1] === "get") {
  const id = argv[2];
  const detail = {
    task_id: id,
    type: "text_to_model",
    status: "success",
    output: {
      model: `https://cdn.example/${id}/model.glb?Expires=${process.env.FAKE_TRIPO_EXPIRES ?? "1900000000"}&Signature=x`,
      rendered_image: `https://cdn.example/${id}/preview.webp?Expires=1900000000`,
    },
  };
  if (argv.includes("--download")) {
    const out = resolve(opt("-o") ?? "tripo-out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "model.glb"), "glb");
    writeFileSync(join(out, "preview.png"), "png");
    writeFileSync(join(out, "task.json"), "{}");
    emit({ ...detail, output_dir: out, files: [join(out, "model.glb"), join(out, "preview.png"), join(out, "task.json")] });
  } else {
    emit(detail);
  }
  process.exit(0);
}

// mesh smartsegment <glb> writes the segmented GLB, as the real task's download does.
if (command === "mesh" && argv[1] === "smartsegment") {
  if (process.env.FAKE_TRIPO_SEGMENT === "fail") {
    emit({ error: "segmentation failed", exit_code: 6 });
    process.exit(6);
  }
  const out = resolve(opt("-o") ?? "tripo-out");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "seg_model.glb"), "seg");
  emit({
    task_id: "seg-9",
    type: "smartsegment_model",
    status: "success",
    credits_consumed: 55,
    output_dir: out,
    files: ["seg_model.glb", "mask.png", "task.json"],
    prompt: "poncho,body",
  });
  process.exit(0);
}

if (command === "make") {
  if (argv.includes("--dry-run")) {
    const valid = mode !== "invalid-plan";
    // The chain steps, named and split as the real CLI's parseThenExpression does.
    const known = ["texture", "convert", "rig-check", "rig", "retarget", "decimate", "segment", "uv"];
    const chain = [];
    for (const part of (opt("--then") ?? "").split(",").filter(Boolean)) {
      const [head, ...rest] = part.split(":");
      if (!known.includes(head) && part.includes("=") && chain.length) {
        const [k, v] = part.split("=");
        chain[chain.length - 1].payload[k] = v;
        continue;
      }
      const payload = {};
      for (const t of rest.join(":").split(",").filter(Boolean)) {
        if (t.includes("=")) payload[t.split("=")[0]] = t.split("=")[1];
        else if (head === "convert") payload.format = t;
      }
      chain.push({ name: head, payload });
    }
    const unpriced = process.env.FAKE_TRIPO_UNPRICED === "1";
    emit({
      dry_run: true,
      valid,
      input: argv[1],
      model: opt("--model") ?? "P2-20260801",
      steps: [
        { name: "text-to-model", task_type: "text_to_model", payload: { prompt: argv[1], pbr: true, model: opt("--model") ?? "P2-20260801" } },
        ...chain,
      ],
      warnings: [],
      errors: valid ? [] : ["face_limit out of range"],
      generation_credits_estimate: valid && !unpriced ? 110 : null,
      cost_notes: valid ? ["estimated generation cost: 110 credits (official list price; chain steps not estimated)"] : [],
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

  // The convert step exists only when the chain asks for it.
  const convert = (opt("--then") ?? "").includes("convert:fbx");
  process.stderr.write("task created rig-2 (@knight-rig)\n" + (convert ? "task created convert-3 (@knight-convert)\n" : ""));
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
  const ext = convert ? "fbx" : "glb";
  writeFileSync(join(out, `model.${ext}`), ext);
  writeFileSync(join(out, "preview.png"), "png");
  emit({
    task_id: convert ? "convert-3" : "rig-2",
    type: convert ? "convert_model" : "animate_rig",
    status: "success",
    credits_consumed: convert ? 145 : 140,
    credits_breakdown: [
      { task_id: "gen-1", type: "text_to_model", credits_consumed: 110 },
      { task_id: "rig-2", type: "animate_rig", credits_consumed: 30 },
      ...(convert ? [{ task_id: "convert-3", type: "convert_model", credits_consumed: 5 }] : []),
    ],
    output_dir: out,
    files: [`model.${ext}`, "preview.png", "task.json"],
    // Relative, as the real CLI may print it: generate resolves it against its cwd.
    model_file: join(out, `model.${ext}`).slice(process.cwd().length + 1),
    preview: join(out, "preview.png"),
  });
  process.exit(0);
}

emit({ ok: true, argv });
