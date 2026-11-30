# Tripo: prompt or image to a rigged Unreal character

Needs `TRIPO_API_KEY` in the ue-mcp server environment and ue-mcp 1.4.16-beta.10 or later, which provides `asset(action="import_model")`. Run `tripo(action="setup")` first to confirm the key and read the credit balance.

## The chain

`generate` creates a Tripo generation task, then continues:

1. rig-check, which stops with Tripo's verdict when the model cannot be rigged
2. rig (model `v3.0-20260909`, `rigType=biped`, `spec=unreal` for Unreal Mannequin bone names)
3. retarget, only when `animation` or `animations` is set
4. convert to FBX with embedded textures, skipped with `format=glb`
5. download, then `asset(import_model)` with `kind=skeletal`

With `rig=false` it stops after generation (and conversion) and imports with `kind=auto`.

Each call waits up to `waitSec` (default 300). When the budget runs out the result has `status=pending`, the stage, every task id so far, and a `resume` block. Call `tripo(action="import", taskId=<resume.taskId>)` with the same rig, animation and format options to continue. A failure reports Tripo's own error text and the stages that ran.

## Recipes

```
tripo(action="generate", prompt="a stylized knight in plate armor")
tripo(action="generate", prompt="a fox", rigType="quadruped", animation="quadruped:walk")
tripo(action="generate", imagePath="C:/refs/hero.png", animation="idle", place=true)
tripo(action="generate", prompt="a wooden crate", rig=false, nanite=true)
tripo(action="generate", prompt="a robot", wait=false)   # then status, then import
tripo(action="import", filePath="C:/Downloads/knight.fbx", kind="skeletal")
```

## Parameters

| Group | Parameters |
|---|---|
| Source (one) | `prompt`, `imagePath` (uploaded), `imageUrl` |
| Generation | `model` (default `v3.1-20260211`), `negativePrompt`, `texture`, `pbr` (both default true), `textureQuality` (fast, standard, detailed, extreme), `geometryQuality`, `faceLimit`, `quad`, `smartLowPoly`, `autoSize` |
| Rig | `rig` (default true), `rigModel`, `rigType` (biped, quadruped, hexapod, octopod, avian, serpentine, aquatic, others), `spec` (unreal, tripo, mixamo, actorcore, unity, vrm; bipeds only) |
| Animation | `animation` or `animations` (up to 5); `walk` means `preset:walk`. Rig v3.0 bipeds: idle, walk, run, dive, climb, jump, slash, shoot, hurt, fall, turn. Others: `quadruped:walk`, `hexapod:walk`, `octopod:walk`, `serpentine:march`, `aquatic:march`. `animateInPlace` |
| Output | `format` (fbx default, glb), `fbxPreset`, `textureSize`, `textureFormat`, `scaleFactor`, `pivotToCenterBottom`, `downloadDir` |
| Import (passed to core) | `destination` (default `/Game/Tripo`), `name`, `kind`, `importMaterials`, `importTextures`, `importAnimations`, `createPhysicsAsset`, `nanite`, `place`, `location`, `rotation`, `onConflict`, `save` |
| Waiting | `wait` (default true), `waitSec` (default 300) |

`import` takes `taskId` (any stage: generate, rig, retarget, convert) or `filePath`, plus the same options. Continuing from a rig-check also needs `modelTaskId`. `status` takes `taskId` and returns type, status, progress, output URLs, credits and the error text of a failed task.
