/**
 * The generated cli skill (scripts/gen-docs.mjs, run by the build) keeps the
 * facts its "After import" section exists to pass on.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("the cli skill", () => {
  execFileSync(process.execPath, [join(root, "scripts", "gen-docs.mjs")], { cwd: root, windowsHide: true });
  const skill = readFileSync(join(root, "skills", "cli", "SKILL.md"), "utf8");
  const afterImport = skill.slice(skill.indexOf("## After import"), skill.indexOf("## Garments as cloth"));

  it("says how big Tripo models are and which way they face", () => {
    expect(afterImport).toContain("1 m tall");
    expect(afterImport).toContain("face +X");
  });

  it("says a spec=unreal rig shares bone names but not bone frames, so animations need a fit or an IK Retargeter", () => {
    expect(afterImport).toMatch(/spec=unreal.*bone names but not its bone frames/);
    expect(afterImport).toContain("IK Retargeter");
  });

  it("gives the cost of a rigged, segmented character", () => {
    expect(afterImport).toContain("120 credits");
    expect(afterImport).toMatch(/40 for generation.*55 for smartsegment.*25 for the rig/);
  });
});
