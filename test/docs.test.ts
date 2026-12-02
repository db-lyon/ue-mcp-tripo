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

  it("points at generate's fitTo and the fit action for joining the project skeleton", () => {
    expect(afterImport).toContain("`fitTo`");
    expect(afterImport).toContain('asset(action="fit_rigged_mesh_to_skeleton")');
  });

  it("documents fitTo's fields, that pieceNodes takes node names and not labels, and the fallback", () => {
    const intro = skill.slice(0, skill.indexOf("## Making turnaround images"));
    for (const field of ["referenceMesh", "targetSkeleton", "targetHeight", "pieceNodes"]) expect(intro).toContain(field);
    expect(intro).toContain("never by smartsegment label");
    expect(intro).toContain("1.4.16-beta.16");
    expect(intro).toContain("`fitCall`");
  });

  it("gives the cost of a rigged, segmented character", () => {
    expect(afterImport).toContain("120 credits");
    expect(afterImport).toMatch(/40 for generation.*55 for smartsegment.*25 for the rig/);
  });
});
