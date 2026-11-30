/**
 * Pre-publish sanity check: the manifest validates against the ue-mcp loader's
 * own schema with nothing dropped, and every task `class_path` has a compiled
 * file under dist/. Mirrors the loader's resolution (dist/<path>.js then
 * dist/tasks/<path>.js) so a missing build fails here, not at a user's server
 * boot with "class_path could not be resolved".
 *
 * Run after `npm run build`.
 */
import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// The loader's validator is not a public export, so load it by path from the dev dependency.
const { loadManifest } = await import(
  pathToFileURL(join(root, "node_modules", "ue-mcp", "dist", "extensions", "manifest.js")).href
);
const manifest = readFileSync(join(root, "ue-mcp.plugin.yml"), "utf8");

const parsed = loadManifest(root);
if (parsed.dropped.length) {
  console.error("check: the ue-mcp loader would drop part of the manifest:");
  for (const d of parsed.dropped) console.error(`  - ${d.path}: ${d.reason}`);
  process.exit(1);
}

const classPaths = [...manifest.matchAll(/class_path:\s*([^\s#]+)/g)].map((m) => m[1]);
if (classPaths.length === 0) {
  console.error("check: no class_path entries found in ue-mcp.plugin.yml");
  process.exit(1);
}

const missing = classPaths.filter((p) => {
  const a = join(root, "dist", `${p}.js`);
  const b = join(root, "dist", "tasks", `${p}.js`);
  return !existsSync(a) && !existsSync(b);
});

if (missing.length) {
  console.error(`check: ${missing.length} class_path(s) have no compiled dist file:`);
  for (const p of missing) console.error(`  - ${p}  (run "npm run build")`);
  process.exit(1);
}

// Every view the manifest declares is a built file the loader can serve (at most 2 MB).
const views = Object.entries(parsed.manifest.ui?.views ?? {});
const badViews = views.filter(([, v]) => {
  const file = join(root, v.entry);
  return !existsSync(file) || statSync(file).size > 2 * 1024 * 1024;
});
if (badViews.length) {
  console.error(`check: ${badViews.length} view(s) are missing or over 2 MB:`);
  for (const [name, v] of badViews) console.error(`  - ${name}: ${v.entry}  (run "npm run build")`);
  process.exit(1);
}

console.log(`check: OK - ${classPaths.length} task class_path(s) resolve under dist/, ${views.length} view(s) built.`);
