/**
 * Builds the settings view into one self-contained file, dist/ui/settings.html:
 * src/ui/settings.ts bundled with the ext-apps App class into one script and
 * inlined into src/ui/settings.html. ue-mcp serves the file as
 * ui://tripo/settings.html, and a view may load nothing from elsewhere.
 */
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = await build({
  entryPoints: [join(root, "src", "ui", "settings.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  minify: true,
  write: false,
  legalComments: "none",
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const template = readFileSync(join(root, "src", "ui", "settings.html"), "utf8");
if (!template.includes("/*__BUNDLE__*/")) throw new Error("src/ui/settings.html has no /*__BUNDLE__*/ placeholder");
const html = template.replace("/*__BUNDLE__*/", () => js);
mkdirSync(join(root, "dist", "ui"), { recursive: true });
writeFileSync(join(root, "dist", "ui", "settings.html"), html);
console.log(`build-ui: dist/ui/settings.html (${(Buffer.byteLength(html) / 1024).toFixed(0)} KiB)`);
