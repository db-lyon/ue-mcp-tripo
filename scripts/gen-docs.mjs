/**
 * Generates the plugin's knowledge file and skill from `tripo docs` of the
 * pinned tripo-cli, so Tripo's agent guide is never copied by hand. Runs as
 * part of `npm run build`; the outputs are build artifacts (gitignored).
 *
 *   knowledge/tripo.md      attached to the `tripo` tool's docs
 *   skills/cli/SKILL.md     installed into .claude/skills as tripo-cli
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "package.json"));
const pkgPath = require.resolve("tripo-cli/package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const bin = join(dirname(pkgPath), typeof pkg.bin === "string" ? pkg.bin : pkg.bin.tripo);

const raw = execFileSync(process.execPath, [bin, "docs"], { encoding: "utf8", windowsHide: true });
// Drop the CLI skill's own frontmatter; the plugin writes its own.
const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();

const header = `# Tripo through ue-mcp

This plugin runs tripo-cli ${pkg.version}, pinned in its package, so nothing needs installing. Every \`tripo ...\` command in the guide below is a call to \`tripo(action="cli", args=[...])\` with the words after \`tripo\` as the array: \`tripo balance\` is \`tripo(action="cli", args=["balance"])\`, and \`tripo task get <id>\` is \`tripo(action="cli", args=["task","get","<id>"])\`. The plugin adds \`--json\`, \`--yes\` and \`--no-open\` to every command and returns the parsed JSON result. Relative paths resolve against \`<project>/Saved/Tripo\`, so pass absolute paths.

- Sign in with \`tripo(action="cli", args=["login","--region","ov","--no-wait"])\` (\`cn\` for the China site), or set \`TRIPO_API_KEY\` in the ue-mcp server environment. Then check with \`tripo(action="cli", args=["doctor"])\`.
- To get a model into Unreal, use \`tripo(action="generate", prompt="...")\`. It spends credits, so call it with \`dryRun=true\` first: the dry run returns the exact settings and the credit estimate for nothing, and the same call without \`dryRun\` generates. Without options it runs \`tripo make\` with \`--model H3.1\` (the cheapest model the CLI can price), GLB output, \`-p pbr=true\`, \`--for anim\` and a rig with \`spec=unreal\`. It never picks a premium model, \`texture_quality=detailed\` or \`geometry_quality=detailed\`; pass \`model\` or \`params\` for those, only when the user asks. \`format="fbx"\` adds \`convert:fbx\` as the last step, but the conversion has produced tiny scale and cracked meshes that the same task as GLB did not, so leave it off unless FBX is required. The raw GLB and \`preview.png\` are saved under the job folder, and the result lists their paths, the settings used, the credits and when Tripo's download links expire (about 8 days). The result imports the model with \`asset(action="import_model")\`; when that cannot run it still returns success with \`status="generated"\` and the \`importCall\` to make next. A pending result names the \`generate(resume=...)\` call that finishes the import.
- The estimate covers the generation step only. Rig, retarget, texture and convert steps are billed on top.
- A model file already on disk goes straight to \`asset(action="import_model", filePath=..., kind="skeletal")\`.
- The cli action stops a command after \`timeoutSec\` (default 300). For long jobs pass \`--no-wait\`, then \`["task","watch","<id>","--download"]\`. \`tripo mcp\` and \`tripo update\` are not available through the plugin.
- Ignore the guide's install, \`TRIPO_CLIENT_APP\` and \`TRIPO_DISTRIBUTION_CHANNEL\` instructions; the plugin handles the binary.

## Making turnaround images

A character turnaround goes to \`tripo(action="generate", views={front: ..., left: ..., back: ..., right: ...})\`, or to \`images\` with files named by view. Generate prepares the views first, and \`tripo(action="prepare_images", views={...})\` does the same for free so the files can be checked before credits are spent. Files go to the job folder as lossless PNGs named \`front.png\`, \`left.png\`, \`back.png\` and \`right.png\`, which is how the CLI reads each view; originals are never changed. \`prepareImages=false\` sends them as they are.

Marked (Tripo) are Tripo's own guidance; the rest is what the preparation step does or what the plugin recommends.

- Format and size (Tripo): PNG, at least 1024 px, about 1600 px on the long edge recommended, 256 px minimum, 20 MB maximum. Preparation refuses a view under 256 px or over 20 MB, and warns below 1024 px.
- Framing (Tripo): the subject at 70-85% of the frame, centered, with margin on every side. Check the margin on width, not only height, so the fingertips of a T-pose keep clear space. Preparation targets 75% in the limiting dimension and warns when a subject touches the source edge.
- Pose (Tripo): T-pose when rigging is the priority, A-pose for cloth. Use the same pose in every view, limbs separated from the torso, and a neutral face.
- Consistency (Tripo): the same canvas and scale in every view, head and feet aligned across views, left and right as true mirrors, and the same details in every view. Preparation applies one scale and one baseline to all views, which assumes the views were drawn at the same scale; it warns when their source sizes differ.
- Background and light (Tripo): a plain white or light gray background, even diffuse light, no cast or ground shadows, and a level camera, ideally orthographic.
- Views (Tripo): front is required, two views are the minimum and four are recommended. Name the files by view.
- Style: a stylized reference gives stylized output, but expect the texture to come back smoother.
- Checking results: inspect the raw GLB (the result's \`glb\` path) before any conversion. Change one variable at a time, and pass a fixed seed (\`params=["model_seed=123"]\`) to compare runs.

---

`;

const out = header + body + "\n";
mkdirSync(join(root, "knowledge"), { recursive: true });
writeFileSync(join(root, "knowledge", "tripo.md"), out);

const skill = `---
name: cli
description: Generate, rig, animate, convert and import 3D models with Tripo through ue-mcp's tripo tool. Use when the user wants a 3D asset made with Tripo, asks about Tripo credits or tasks, or wants an AI-generated character in Unreal.
---

${out}`;
mkdirSync(join(root, "skills", "cli"), { recursive: true });
writeFileSync(join(root, "skills", "cli", "SKILL.md"), skill);

console.log(`gen-docs: wrote knowledge/tripo.md and skills/cli/SKILL.md from tripo-cli ${pkg.version}`);
