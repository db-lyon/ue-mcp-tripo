# ue-mcp-tripo

A [ue-mcp](https://github.com/db-lyon/ue-mcp) plugin that brings [Tripo](https://www.tripo3d.ai) into Unreal Engine through Tripo's own command-line tool, [tripo-cli](https://www.npmjs.com/package/tripo-cli). One call turns a prompt or an image into a rigged, textured skeletal mesh with Unreal Mannequin bone names, and every other CLI command is available through a passthrough.

The plugin pins an exact tripo-cli version as a dependency and runs it from its own `node_modules`, so there is nothing else to install.

## Requirements

- ue-mcp 1.4.16-beta.13 or later
- A Tripo account with credits

## Install

```bash
ue-mcp plugin install tripo
```

## Sign in

In Studio, open **Settings**, find Tripo Connector under the installed plugins, and select **Settings** on its row. Paste an API key from [Tripo's API keys page](https://developers.tripo3d.ai/en/keys), or select **Sign in with Tripo** and approve the one-time code in your browser. ue-mcp keeps a saved key for your user account only and passes it to the Tripo CLI. A `TRIPO_API_KEY` set in the ue-mcp server environment takes priority over a saved key.

Without Studio, sign in through the CLI's device login. It prints a URL and a one-time code; approve the code in the browser, then run the same call again to finish:

```
tripo(action="cli", args=["login", "--region", "ov", "--no-wait"])
```

Use `--region cn` for an account on the China site. Confirm the key, network and balance with:

```
tripo(action="cli", args=["doctor"])
```

## Generate

Generating spends Tripo credits, so run the call with `dryRun=true` first. It returns the exact settings and the credit estimate and spends nothing; the same call without `dryRun` then generates.

```
tripo(action="generate", prompt="a stylized knight in plate armor", animation="idle", dryRun=true)
tripo(action="generate", prompt="a stylized knight in plate armor", animation="idle")
```

This runs a single `tripo make`, writes its output to `<project>/Saved/Tripo/<name>`, and imports the model with ue-mcp's `asset(action="import_model")`. For the call above, the command is:

```
tripo make "a stylized knight in plate armor" --for anim
  --then "rig-check,rig:rig_type=biped,spec=unreal,out_format=glb,retarget:animation=preset:idle,out_format=glb"
  -p pbr=false --model H3.1 -o <project>/Saved/Tripo/AStylizedKnightInPlateArmor --json --yes --no-open
```

Defaults are the cheapest the CLI can price: model H3.1, GLB output and no PBR (`pbr=true` turns it on), the same as Tripo's own guidance. The plugin deliberately does not follow the Tripo skill's rule of defaulting to P2. A premium model, `texture_quality=detailed` or `geometry_quality=detailed` is used only when you pass it through `model` or `params`. GLB is the default because the FBX conversion produced tiny scale and cracked meshes that the same task as GLB did not have.

The result lists the settings used, the credit estimate, the Tripo task ids and the credits spent. `creditEstimate.credits` is the total for every step the job runs: generation as the CLI prices it, and smartsegment, rig, retarget, texture and convert at Tripo's [list prices](https://developers.tripo3d.com/en/pricing). `creditEstimate.steps` gives each step's price, and a step without a known price (such as `decimate`) appears there as `{ step, credits: null, unpriced: true }`, which makes the total a minimum, as the message says. For example, a rigged, segmented character from a turnaround with the `humanoid` loadout costs 120 credits: 40 for generation, 55 for smartsegment and 25 for the rig. The finished result's `creditsBreakdown` lists every task that was billed, with its step and the estimate for that step beside what it cost. The raw GLB and `preview.png` are saved to the job folder with `tripo task get --download`, and the result gives their paths and when Tripo's download links expire. If the import cannot run, for example when ue-mcp does not give the plugin access to `asset(import_model)`, the call still succeeds with `status=generated` and the ready `asset(action="import_model", ...)` call to make next.

| Option | Effect |
|---|---|
| `prompt`, `images`, `views` or `task` | The input: text, one image or 2 to 4 views (absolute paths or URLs), a map of named turnaround views, or an existing task id to continue from. |
| `rig=false` | Skips rigging and imports a static mesh. |
| `rigType` | `biped` (default, with `spec=unreal`), another body type, or `auto` to let rig-check decide. |
| `animation` | One preset animation, such as `walk`. |
| `format=fbx` | Adds `convert:fbx` as the last step. The default is `glb`. |
| `params`, `model`, `then` | Extra `-p key=value` pairs, a generation model, or a replacement `--then` chain. |
| `dryRun=true` | Returns the settings and the job's total credit estimate without spending anything. |
| `prepareImages=false` | Sends multiview images as they are instead of preparing them. |
| `fitTo` | Fits the rigged model onto a project skeleton instead of importing it on its own. See [Fitting to a project skeleton](#fitting-to-a-project-skeleton). |
| `place`, `location`, `destination`, `name`, ... | Passed to `asset(import_model)`. |

### Loadouts

A loadout is a named bundle of generate settings, chosen by subject. `tripo(action="generate", loadout="humanoid", prompt="...")` applies it, and any option in the call overrides the loadout field by field. All built-ins use model H3.1 and standard texture quality.

| Loadout | Settings |
|---|---|
| `humanoid` | `smart_low_poly`, face limit 8000, no PBR, `delight`, `texture_alignment=original_image`, `orientation=align_image`, biped rig with `spec=unreal`, GLB, skeletal import with a physics asset. The CLI selects the texture version `delight` needs; the plan shows it, and about 30 credits for generation. |
| `creature` | Quadruped rig, GLB, face limit 20000, no PBR, skeletal import with a physics asset. |
| `prop` | No rig, face limit 5000, no PBR, static import. |
| `hero-prop` | No rig, face limit 30000, PBR, static import. |
| `environment` | No rig, face limit 50000, PBR, static import with Nanite on. |

`tripo(action="loadouts")` is free and lists every loadout with its resolved settings. The dry run and every result list the resolved settings and where each came from: a loadout, or the call's own option.

A project adds or changes loadouts under `ue-mcp.pluginConfig.tripo.loadouts` in the project's config (`tripo` is the plugin's name without the `ue-mcp-` prefix), and every agent on the project gets them. An override replaces only the fields it names, a new name adds a loadout, `null` removes one, and `extends` starts from another loadout:

```yaml
ue-mcp:
  pluginConfig:
    tripo:
      loadouts:
        SLS character:
          extends: humanoid
          faceLimit: 15000
          animation: idle
        environment: null
```

Fields: `model`, `rig`, `rigType`, `spec`, `animation`, `pbr`, `format`, `segmentHint`, `fitTo`, `faceLimit`, `textureQuality`, `params`, `then`, and the import options `kind`, `destination`, `importMaterials`, `importTextures`, `importAnimations`, `createPhysicsAsset`, `nanite`, `place`, `onConflict` and `save`, plus `description` and `guidance` text. Loadouts need ue-mcp 1.4.16-beta.12 or later.

### Separating garments

`segmentHint="poncho, body"` (also a loadout field) separates parts that generation fused. make's `--then` chain has no smartsegment step, so after generating, the plugin runs `tripo mesh smartsegment` on the raw GLB with the hint, then rigs the segmented model with the usual chain. Plain `mesh segment` fused a poncho that smartsegment separated. It costs 55 credits at list price, which the estimate includes along with the rig of the segmented model. It is off by default, and cannot be combined with `task` or `then`. The result's `segmentation` block has the hint, task id, credits and smartsegment's part labels (`labels`). The result's `parts` lists each part of the imported model as `{ node, label, material, bounds, verts, tris }`, with bounds in meters on glTF axes (Y up). Tripo names the parts `tripo_part_0` onwards and keeps those names and their order through the rig. smartsegment does not say which label belongs to which part, and in real jobs the label order differed from the part order, so the plugin leaves the nodes named as they are and sets each `label` to null. Match labels to parts by their bounds, and find a part's Unreal section by its material. Tripo rescales a file it re-imports for rigging; the result warns with the factor when it is not 1. If a stage fails, the call still succeeds with the model it has and a warning.

### Fitting to a project skeleton

A `spec=unreal` rig has the mannequin's bone names but its own bone frames, size (1 m) and forward axis (+X), so it cannot play the project's mannequin animations or join the project skeleton as it is. `fitTo` fixes that after rigging: generate passes the rigged model to ue-mcp's `asset(fit_rigged_mesh_to_skeleton)`, which imports it as SkeletalMeshes on the project skeleton in place of `asset(import_model)`.

```
tripo(action="generate", loadout="humanoid", views={...}, segmentHint="poncho, body",
      fitTo={ referenceMesh: "/Game/Characters/Mannequins/Meshes/SKM_Manny",
              targetSkeleton: "/Game/Characters/Mannequins/Meshes/SK_Mannequin",
              targetHeight: "match" })
```

| Field | Meaning |
|---|---|
| `referenceMesh` | A SkeletalMesh on the project skeleton. Required. |
| `targetSkeleton` | That mesh's Skeleton, which the fitted meshes use. Required. |
| `targetHeight` | `"match"` (default) takes the reference mesh's height, `"source"` keeps the model's, and a number is the height in cm. |
| `pieceNodes` | Splits the model into several meshes: `{ Body: ["tripo_part_0"], Poncho: ["tripo_part_3", "tripo_part_4"] }`. Leave it out for one mesh. |
| `destination` | Content folder for the fitted meshes. Defaults to generate's `destination`. |
| `namePrefix` | Defaults to `SKM_`, which names one mesh `SKM_<name>`, or `SKM_<name>_` with pieces, which gives `SKM_<name>_Body`. |
| `replaceExisting` | Replaces a mesh already at an output path when nothing references it. Defaults to false. |

`pieceNodes` names each part by its GLB node (`tripo_part_N`) or its material slot (`Material_tripo_part_N`). smartsegment's labels cannot be used there, because nothing in its output ties a label to a part. The node numbers differ between jobs, so the usual route is to generate without `pieceNodes`, identify the parts from their bounds in the result's `parts` (hair highest, feet lowest), and run the result's `fit.call` again with `pieceNodes` added. A fit job lists `parts` even when it was not segmented. The dry run warns about a name that does not look like a part name, and the fit refuses a name the model does not have, so check the names before spending credits.

The fit runs in the editor and costs no Tripo credits; the dry run lists it as a step at 0 credits along with the call it will make. The result's `fit` block has the fitted `assets` (each with its `piece`, `assetPath` and `skeleton`), `finalHeightCm` and the fit `report`, which includes `jointErrorSummary.maxErrorCm`, `unmatchedWeightGroups` and `placedBones`. The fit needs ue-mcp 1.4.16-beta.16 or later. When it cannot run, because ue-mcp is older or the fit refused the input, the rigged model is imported as it is and the call still succeeds, with a warning and the ready call in `fitCall`. `fitTo` also works as a loadout field, so a project can name its skeleton once.

### Garments as cloth

Generated garments are often double-walled, and two walls simulate as two sheets that balloon and clip. The plugin's agent guidance walks through simulating a single-layer sheet in the garment's place with core ue-mcp actions:

1. Generate with `segmentHint` so the garment is its own section.
2. Check its skin weight shares with `asset(read_skeletal_mesh_weight_report)` and move weight off the arms with `asset(restrict_skeletal_mesh_influences)`.
3. Check penetration with `asset(measure_section_penetration)` and push the garment out with `asset(offset_section_outward)`.
4. Check the collision bodies with `animation(check_physics_asset_fit)`.
5. Measure the double walls with `asset(measure_section_layers)`.
6. Build the sheet with `asset(build_garment_proxy_section)`. A sheet below its quality thresholds is refused without writing anything, and the result carries the report saying which check failed.
7. Create clothing from the sheet with `asset(create_clothing_from_section)` and `removeFromMesh=true`.
8. Bind that clothing to the render garment's section with `asset(bind_cloth_to_section)`, so the sheet drives the thick garment.

### Turnaround images

For a character turnaround, pass `views={front: ..., left: ..., back: ..., right: ...}` (front plus at least one other) or `images` with files named by view. Generate prepares the views before upload and writes them to `<jobDir>/views` as `front.png`, `left.png` and so on, which is how the CLI reads each view. Your originals are not changed. Preparation:

- flattens each view onto white and puts all of them on one 1600 px square canvas;
- applies one shared scale and one shared baseline, so heads and feet line up across views, with the largest subject filling 75% of the frame in its limiting dimension;
- refuses a view under 256 px or over 20 MB, and warns below 1024 px and when a subject touches the image edge.

`tripo(action="prepare_images", views={...})` runs the same step on its own, for free, so you can look at the files before spending credits. The plugin's knowledge file has a short guide to making the source images.

A full run takes a few minutes. The call waits up to `waitSec` (default 300); `wait=false` returns at once. If `make` is still running, the result is `status=pending` with a `jobDir`, and `tripo(action="generate", resume="<jobDir>")` waits for it and imports the model. The CLI keeps running on its own in the meantime.

A model file already on disk does not need Tripo at all: import it with `asset(action="import_model", filePath="...", kind="skeletal")`.

## Any other CLI command

`tripo(action="cli", args=[...])` runs the pinned CLI with the given arguments plus `--json --yes --no-open`, and returns the parsed JSON result. A failed command returns the CLI's error message and the end of its stderr.

```
tripo(action="cli", args=["balance"])
tripo(action="cli", args=["task", "get", "<task id>"])
tripo(action="cli", args=["anim", "retarget", "<task id>", "-p", "animation=preset:run"])
```

Commands stop after `timeoutSec` (default 300). For long jobs, pass `--no-wait` and follow up with `["task", "watch", "<id>", "--download"]`.

Tripo's agent guide, generated from `tripo docs` of the pinned version, ships as the plugin's knowledge file and as a `tripo-cli` skill.

## Development

```bash
npm install
npm run build   # compiles, then generates knowledge/ and skills/ from `tripo docs`
npm run check   # the manifest validates against the ue-mcp loader; every task resolves
npm test        # both actions against a fake CLI, plus offline dry runs of the real one
```

## License

MIT
