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
- To get a model into Unreal, use \`tripo(action="generate", prompt="...")\`. It spends credits, so call it with \`dryRun=true\` first: the dry run returns the exact settings and the credit estimate for nothing, and the same call without \`dryRun\` generates. Without options it runs \`tripo make\` with \`--model H3.1\` (the cheapest model the CLI can price), GLB output, \`-p pbr=false\`, \`--for anim\` and a rig (\`rig-check\`, then \`rig\` with \`spec=unreal\` and \`out_format=glb\`); there is no convert step. It never picks a premium model, \`texture_quality=detailed\` or \`geometry_quality=detailed\`; pass \`model\` or \`params\` for those, only when the user asks. \`format="fbx"\` adds \`convert:fbx\` as the last step, but the conversion has produced tiny scale and cracked meshes that the same task as GLB did not, so leave it off unless FBX is required. The raw GLB and \`preview.png\` are saved under the job folder, and the result lists their paths, the settings used, the credits and when Tripo's download links expire (about 8 days). The result imports the model with \`asset(action="import_model")\`; when that cannot run it still returns success with \`status="generated"\` and the \`importCall\` to make next. A pending result names the \`generate(resume=...)\` call that finishes the import.
- Prefer a loadout when the subject is known: \`generate(loadout="humanoid" | "creature" | "prop" | "hero-prop" | "environment", ...)\` applies a bundle of model, face limit, rig and import settings, and options in the call override it field by field. \`tripo(action="loadouts")\` lists them for free with their resolved settings, including any the project defines under \`ue-mcp.pluginConfig.tripo.loadouts\` in the project's config. The dry run and every result say which loadout or option each setting came from. Built-ins use the cheapest model and standard texture quality, so a premium setting still needs an explicit option.
- **This overrides rule 7 of the Tripo guide below ("default to P2").** Through this plugin, generate defaults to H3.1 and the cheap settings (no PBR, standard texture quality, no \`geometry_quality\`). Use P2 only when the user asks for it, with \`model="P2"\`. Do not pass \`--model P2\` to \`tripo(action="cli")\` or switch generate to P2 on your own.
- \`segmentHint="poncho, body"\` separates garments after generation: it runs \`mesh smartsegment\` (55 credits at list price) on the raw GLB, then rigs the segmented model. Plain \`mesh segment\` fused a poncho that smartsegment separated. It is off by default and cannot be combined with \`task\` or \`then\`.
- \`fitTo={ referenceMesh, targetSkeleton, targetHeight?, pieceNodes?, destination?, namePrefix?, replaceExisting? }\` fits the rigged model onto a project skeleton after rigging, through core's \`asset(fit_rigged_mesh_to_skeleton)\` in place of \`asset(import_model)\`, so the character plays the project's animations. It costs 0 credits, and the dry run lists it as a step. \`targetHeight\` is \`"match"\` (default, the reference mesh's height), \`"source"\` or cm. \`pieceNodes\` (\`{ Body: ["tripo_part_0"], Hair: ["tripo_part_3"] }\`) splits the model into meshes named by GLB node or material slot (\`Material_tripo_part_N\`), never by smartsegment label, since labels are tied to no part; omit it for one mesh named \`SKM_<name>\`. To split by parts whose numbers you do not know yet, generate without \`pieceNodes\`, read the parts' bounds in \`parts\`, then run the result's \`fit.call\` again with \`pieceNodes\`. The result's \`fit\` has \`assets\` per piece, \`finalHeightCm\` and the \`report\` (\`jointErrorSummary.maxErrorCm\`, \`unmatchedWeightGroups\`, \`placedBones\`). It needs ue-mcp 1.4.16-beta.16 or later; when the fit cannot run, the rigged model is imported as it is, with a warning and the ready \`fitCall\`. It needs \`rig=true\` and works as a loadout field.
- \`creditEstimate.credits\` is the total for every step the job runs: generation as the CLI prices it, plus smartsegment (55), rig (25), retarget (10 per animation), texture and convert at Tripo's list prices. \`creditEstimate.steps\` prices each step; a step with no known price has \`credits: null, unpriced: true\`, and then the total is a minimum and the message says so. Quote the total to the user, not the generation price. The finished result's \`creditsBreakdown\` names each billed task's step beside its estimate.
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

## After import

These come from a project's character and cloth work, observed in its editor and files unless marked unverified.

- Tripo models are 1 m tall (100 cm in Unreal) and face +X. Scale and turn them to match the project's characters before comparing them with the mannequin or placing them beside it.
- A \`spec=unreal\` rig has the mannequin's bone names but not its bone frames. The project's mannequin animations therefore twist on it, and it cannot join the mannequin skeleton as it is. Fit the mesh to the project skeleton (generate's \`fitTo\`, or \`asset(action="fit_rigged_mesh_to_skeleton")\` on a model already on disk), or retarget the animations with an IK Retargeter, before playing them.
- A rigged, segmented character costs 120 credits: 40 for generation (the \`humanoid\` loadout from a turnaround), 55 for smartsegment and 25 for the rig. The dry run's estimate includes all three.
- Inspect the raw GLB (scale in cm, part count, cracks, one fused shell or separate parts) before any conversion. Tripo's FBX convert caused tiny scale and cracks that the same task as GLB did not have.
- Tripo's auto-skin puts garment weight on arm bones (one poncho had 48% on them). Cloth input follows the skinned pose, so a garment that hangs from the shoulders balloons or spikes when the arms move, even with simulation off. Reweight such garments to the clavicles, spine and neck, and check that the share on arm bones is 0, before any clothing data is made.
- Tripo's auto physics asset had 12 bodies with no clavicle, neck or lower-arm bodies. Its radii looked large for a 100 cm character (unverified: the capsules were not visualized). Look at them before tuning cloth.
- The Unreal section index is not the Tripo part number. Read the material of each section: one poncho was section 4 and section 3 was the head, and binding to the wrong section is silent.
- smartsegment's labels (\`segmentation.labels\`) are not in part order: for "hair, head, shirt, arms, hands, leggings, feet", \`tripo_part_2\` was the feet and \`tripo_part_4\` the shirt. The result's \`parts\` gives each part's node, material, bounds (meters, Y up), vertex and triangle counts, with \`label\` null; assign labels from the bounds (hair highest, feet lowest, arms widest) before acting on a part.
- Garments need to be their own part and their own material section to simulate, so use \`segmentHint\` when generation fuses them. A double-walled garment balloons and clips when simulated as it is; the route below simulates a single-layer sheet in its place.

## Garments as cloth

Generated garments are often double-walled: two sheets a short way apart that simulate separately. Simulate a single-layer sheet built from the garment and let it drive the thick garment you render. Needs ue-mcp 1.4.16-beta.13 or later. Every call below is a core ue-mcp action on the imported SkeletalMesh; each action's schema names its mesh parameter.

1. Generate with \`segmentHint\` (for example \`"poncho, body"\`) so each garment comes out as its own part and its own section. Find the garment's section by its material, not by the Tripo part number.
2. Check the skin weights: \`asset(action="read_skeletal_mesh_weight_report", sectionIndex=<garment>, boneGroups=...)\` gives each bone's share of the garment's weight. If the arms carry any of it, move it to the clavicles, spine and neck with \`asset(action="restrict_skeletal_mesh_influences", sectionIndex=<garment>, allowedBones=[...], includeChildBones=...)\`; \`restore_skeletal_mesh_snapshot\` undoes it.
3. Check penetration: \`asset(action="measure_section_penetration", garmentSection=<garment>, bodySections=[...])\`, and push the garment out with \`asset(action="offset_section_outward", ...)\` when vertices are inside the body.
4. Check the collision bodies: \`animation(action="check_physics_asset_fit", garmentSection=<garment>)\` lists bodies that are too large or too small and the bones that carry garment weight with no body, each with a capsule for \`animation(action="add_physics_asset_body")\`. \`animation(action="capture_physics_asset_bodies")\` renders them over the mesh.
5. Measure the double walls: \`asset(action="measure_section_layers", garmentSection=<garment>)\` returns \`doubleWalledShare\` and \`doubleWalledAreaShare\`.
6. Build the sheet: \`asset(action="build_garment_proxy_section", garmentSection=<garment>, bodySections=[...])\`. Run it with \`dryRun=true\` first. A sheet that misses a quality threshold is refused, nothing is written, and the result carries its report under \`quality\`, with \`quality.checks\` saying which check failed and the \`max*\`/\`min*\` parameter that loosens it. A passing sheet becomes a new render section; \`remove_skeletal_mesh_section\` removes it.
7. Create clothing from the sheet: \`asset(action="create_clothing_from_section", lodIndex=0, sectionIndex=<sheet>, removeFromMesh=true, physicsAssetPath=...)\`. The sheet stops rendering and becomes the simulated proxy.
8. Proxy-drive the render garment: \`asset(action="bind_cloth_to_section", lodIndex=0, sectionIndex=<garment>, clothingAsset=<the new asset's name>)\`. The result's \`clothMappingVertexCount\` is how many render vertices the proxy drives; it should match the garment section's vertex count.

Paint the sheet's max distance with \`asset(action="set_cloth_weight_map")\` and read it back with \`read_cloth_weight_map\`. \`remove_clothing_asset\` undoes step 7.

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
