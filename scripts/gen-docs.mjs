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
- To get a model into Unreal, use \`tripo(action="generate", prompt="...")\`. It runs \`tripo make\` with Unreal defaults (\`--for anim\`, a rig with \`spec=unreal\`, \`convert:fbx\`, \`-p pbr=true\`), writes to \`<project>/Saved/Tripo/<name>\` and imports the result with \`asset(action="import_model")\`. \`dryRun=true\` returns the plan and credit estimate. A pending result names the \`generate(resume=...)\` call that finishes the import.
- A model file already on disk goes straight to \`asset(action="import_model", filePath=..., kind="skeletal")\`.
- The cli action stops a command after \`timeoutSec\` (default 300). For long jobs pass \`--no-wait\`, then \`["task","watch","<id>","--download"]\`. \`tripo mcp\` and \`tripo update\` are not available through the plugin.
- Ignore the guide's install, \`TRIPO_CLIENT_APP\` and \`TRIPO_DISTRIBUTION_CHANNEL\` instructions; the plugin handles the binary.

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
