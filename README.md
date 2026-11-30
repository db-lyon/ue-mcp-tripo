# ue-mcp-tripo

A [ue-mcp](https://github.com/db-lyon/ue-mcp) plugin that turns a prompt or an image into a rigged, textured Unreal Engine skeletal mesh with [Tripo](https://www.tripo3d.ai). It generates the model, auto-rigs it with Unreal Mannequin bone names, optionally retargets a preset animation, converts it to FBX with embedded textures, and hands the file to ue-mcp's own `asset(action="import_model")`.

## Requirements

- ue-mcp 1.4.16-beta.10 or later
- A Tripo API key with credits, from [platform.tripo3d.ai](https://platform.tripo3d.ai)

## Install

```bash
ue-mcp plugin install tripo
```

Set `TRIPO_API_KEY` in the environment of the ue-mcp server process, then restart the server. Check it with:

```
tripo(action="setup")
```

## Use

```
tripo(action="generate", prompt="a stylized knight in plate armor", animation="idle")
```

That one call runs Tripo generation, rig-check, rig, the idle animation, FBX conversion and the download, then imports the result as a skeletal mesh under `/Game/Tripo`. Add `place=true` to put it in the open level.

| Action | What it does |
|---|---|
| `generate` | Prompt or image to an imported asset. `rig=false` gives a static mesh. `wait=false` returns the generation task id at once. |
| `status` | Reads one Tripo task: status, progress, output URLs and Tripo's error text on failure. |
| `import` | Continues the chain from any task id (generate, rig, retarget, convert), or imports a model file on disk. |
| `setup` | Confirms the key and reads the credit balance. |

A full run takes a few minutes. Each call waits up to `waitSec` (default 300). If Tripo is still working when that runs out, the call returns `status=pending` with every task id so far and the `import` call that picks up where it stopped. The parameter reference and more recipes are in [knowledge/tripo.md](knowledge/tripo.md).

## Development

```bash
npm install
npm run build
npm run check   # manifest validates against the ue-mcp loader; every task resolves
npm test        # the whole chain against a mocked Tripo API and a mocked core import
```

`TRIPO_BASE_URL` points the client at another Tripo host, such as `https://openapi.tripo3d.com` for the China region.

## License

MIT
