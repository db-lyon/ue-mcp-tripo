# ue-mcp-tripo

A [ue-mcp](https://github.com/db-lyon/ue-mcp) plugin that brings [Tripo](https://www.tripo3d.ai) into Unreal Engine through Tripo's own command-line tool, [tripo-cli](https://www.npmjs.com/package/tripo-cli). One call turns a prompt or an image into a rigged, textured skeletal mesh with Unreal Mannequin bone names, and every other CLI command is available through a passthrough.

The plugin pins an exact tripo-cli version as a dependency and runs it from its own `node_modules`, so there is nothing else to install.

## Requirements

- ue-mcp 1.4.16-beta.11 or later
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

```
tripo(action="generate", prompt="a stylized knight in plate armor", animation="idle")
```

This runs a single `tripo make` with Unreal defaults, writes its output to `<project>/Saved/Tripo/<name>`, and imports the model with ue-mcp's `asset(action="import_model")`. For the call above, the command is:

```
tripo make "a stylized knight in plate armor" --for anim
  --then "rig-check,rig:rig_type=biped,spec=unreal,retarget:animation=preset:idle,convert:fbx"
  -p pbr=true -o <project>/Saved/Tripo/AStylizedKnightInPlateArmor --json --yes --no-open
```

The result carries the Tripo task ids, the credits spent, the import result and the import's warnings.

| Option | Effect |
|---|---|
| `prompt`, `images` or `task` | The input: text, one image or 2 to 4 views (absolute paths or URLs), or an existing task id to continue from. |
| `rig=false` | Uses `--for game-pc` and imports a static mesh. |
| `rigType` | `biped` (default, with `spec=unreal`), another body type, or `auto` to let rig-check decide. |
| `animation` | One preset animation, such as `walk`. |
| `format=glb` | Skips the FBX conversion. |
| `params`, `model`, `then` | Extra `-p key=value` pairs, a generation model, or a replacement `--then` chain. |
| `dryRun=true` | Returns the plan and the credit estimate without spending anything. |
| `place`, `location`, `destination`, `name`, ... | Passed to `asset(import_model)`. |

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
