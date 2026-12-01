/**
 * Turnaround image preparation: one shared scale and baseline, margins checked
 * on both axes, and the refusals and warnings Tripo's input limits call for.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { normalizeViews, prepareViews, resolveViews, viewFromName, viewsFromFiles } from "../src/shared/images.js";
import { drawFigure, inkBox } from "./helpers/figures.js";

let dir: string;
let out: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tripo-img-"));
  out = join(dir, "out");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

describe("prepareViews", () => {
  it("uses one scale and one baseline for every view, not each view's own bbox", async () => {
    // Same 1000 px source canvas; the side view is shorter and sits higher.
    const front = await drawFigure(join(dir, "front.png"), { box: { left: 350, top: 100, width: 300, height: 800 } });
    const left = await drawFigure(join(dir, "side.png"), { box: { left: 420, top: 250, width: 150, height: 600 } });
    const r = await prepareViews({ views: { front, left }, outDir: out });

    expect(r.canvas).toBe(1600);
    // The front is the limiting view: 800 px tall maps to 75% of 1600.
    expect(r.scale).toBeCloseTo(1200 / 800, 5);
    const [f, l] = r.views;
    expect(f.placed.height).toBe(1200);
    // The shorter view keeps the same scale, so it stays shorter.
    expect(l.placed.height).toBe(Math.round(600 * r.scale));
    expect(l.placed.width).toBe(Math.round(150 * r.scale));

    // Feet sit on the same row in the pixels, not only in the report.
    const fb = await inkBox(r.files.front!);
    const lb = await inkBox(r.files.left!);
    expect(fb.bottom).toBe(lb.bottom);
    expect(fb.bottom).toBe(r.baselineY - 1);
    // Head tops differ by exactly the height difference: nothing was re-fitted per view.
    expect(lb.top - fb.top).toBe(f.placed.height - l.placed.height);
    expect(r.warnings.join(" ")).toContain("Head tops differ");
  });

  it("checks the margin against width as well as height for a T-pose", async () => {
    const front = await drawFigure(join(dir, "front.png"), { box: { left: 0 + 50, top: 300, width: 900, height: 400 } });
    const back = await drawFigure(join(dir, "back.png"), { box: { left: 50, top: 300, width: 900, height: 400 } });
    const r = await prepareViews({ views: { front, back }, outDir: out });

    const b = await inkBox(r.files.front!);
    const width = b.right - b.left + 1;
    expect(width).toBe(1200);
    expect(width / r.canvas).toBeCloseTo(0.75, 2);
    // Margin on both sides: 200 px of white left and right.
    expect(b.left).toBe(200);
    expect(r.canvas - 1 - b.right).toBe(200);
    // Height alone would have allowed a far larger scale.
    expect(r.scale).toBeCloseTo(1200 / 900, 5);
  });

  it("flattens transparency onto white, in one lossless PNG size per view", async () => {
    const front = await drawFigure(join(dir, "front.png"), { box: { left: 300, top: 100, width: 400, height: 800 }, bg: "transparent" });
    const back = await drawFigure(join(dir, "back.png"), { box: { left: 300, top: 100, width: 400, height: 800 }, bg: "#f2f2f2" });
    const r = await prepareViews({ views: { front, back }, outDir: out, canvas: 1200 });
    for (const file of Object.values(r.files)) {
      const meta = await sharp(file).metadata();
      expect([meta.format, meta.width, meta.height, meta.channels]).toEqual(["png", 1200, 1200, 3]);
      const { data } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
      expect([data[0], data[1], data[2]]).toEqual([255, 255, 255]);
    }
    expect(Object.keys(r.files).map((f) => f.toString())).toEqual(["front", "back"]);
  });

  it("never modifies the originals and refuses to write over one", async () => {
    const front = await drawFigure(join(dir, "front.png"), { box: { left: 300, top: 100, width: 400, height: 800 } });
    const back = await drawFigure(join(dir, "back.png"), { box: { left: 300, top: 100, width: 400, height: 800 } });
    const before = [sha(front), sha(back)];
    await prepareViews({ views: { front, back }, outDir: out });
    expect([sha(front), sha(back)]).toEqual(before);
    await expect(prepareViews({ views: { front, back }, outDir: dir })).rejects.toThrow(/originals are never overwritten/);
    expect([sha(front), sha(back)]).toEqual(before);
  });

  it("refuses a source under 256 px and one over 20 MB, naming the view", async () => {
    const good = await drawFigure(join(dir, "back.png"), { box: { left: 300, top: 100, width: 400, height: 800 } });
    const tiny = await drawFigure(join(dir, "front.png"), { width: 200, height: 200, box: { left: 60, top: 20, width: 80, height: 160 } });
    await expect(prepareViews({ views: { front: tiny, back: good }, outDir: out })).rejects.toThrow(/front: .*at least 256 px/);

    const huge = join(dir, "huge.png");
    writeFileSync(huge, "");
    truncateSync(huge, 21 * 1024 * 1024);
    await expect(prepareViews({ views: { front: huge, back: good }, outDir: out })).rejects.toThrow(/front: .*at most 20 MB/);
  });

  it("warns below 1024 px, and when the subject touches the source edge", async () => {
    const small = await drawFigure(join(dir, "front.png"), { width: 600, height: 800, box: { left: 150, top: 50, width: 300, height: 700 } });
    const clipped = await drawFigure(join(dir, "back.png"), { width: 600, height: 800, box: { left: 150, top: 0, width: 300, height: 700 } });
    const r = await prepareViews({ views: { front: small, back: clipped }, outDir: out });
    const text = r.warnings.join("\n");
    expect(text).toContain("front: 600x800 is below 1024 px");
    expect(text).toContain("back: 600x800 is below 1024 px");
    expect(text).toContain("back: the subject touches the image edge");
    expect(text).not.toContain("front: the subject touches");
  });

  it("warns that one shared scale assumes the views came from the same canvas", async () => {
    const front = await drawFigure(join(dir, "front.png"), { box: { left: 350, top: 100, width: 300, height: 800 } });
    const back = await drawFigure(join(dir, "back.png"), { width: 1400, height: 1400, box: { left: 500, top: 100, width: 400, height: 1100 } });
    const r = await prepareViews({ views: { front, back }, outDir: out });
    expect(r.warnings.join("\n")).toContain("different source sizes");
  });

  it("refuses an image with no subject", async () => {
    const blank = await drawFigure(join(dir, "front.png"), { box: { left: 0, top: 0, width: 1, height: 1 }, bg: "#ffffff" });
    const ok = await drawFigure(join(dir, "back.png"), { box: { left: 300, top: 100, width: 400, height: 800 } });
    await expect(prepareViews({ views: { front: blank, back: ok }, outDir: out })).rejects.toThrow(/front: no subject found/);
  });
});

describe("naming views", () => {
  it("needs a front view and at least one other", () => {
    expect(() => normalizeViews({ back: "b.png", left: "l.png" })).toThrow(/needs a front view/);
    expect(() => normalizeViews({ front: "f.png" })).toThrow(/at least one other/);
    expect(() => normalizeViews({ front: "f.png", side: "s.png" })).toThrow(/Unknown view "side"/);
    expect(normalizeViews({ Front: "f.png", RIGHT: "r.png" })).toEqual({ front: "f.png", right: "r.png" });
  });

  it("reads the view from a file name, and fills unnamed files in front, left, back, right order", () => {
    expect(viewFromName("/a/Hero_Back.png")).toBe("back");
    expect(viewFromName("/a/hero.png")).toBeNull();
    expect(viewFromName("/a/frontier.png")).toBeNull();
    expect(viewsFromFiles(["/a/hero_left.png", "/a/one.png", "/a/two.png"])).toEqual({
      left: "/a/hero_left.png",
      front: "/a/one.png",
      back: "/a/two.png",
    });
    expect(() => viewsFromFiles(["a", "b", "c", "d", "e"])).toThrow(/at most 4/);
  });

  it("takes a views map or 2 to 4 files, and a single image is not a turnaround", () => {
    expect(resolveViews({ front: "f.png", left: "l.png" }, undefined)).toEqual({ views: { front: "f.png", left: "l.png" }, remote: false });
    expect(resolveViews(undefined, ["front.png", "back.png"])?.views).toEqual({ front: "front.png", back: "back.png" });
    expect(resolveViews(undefined, ["https://x/f.png", "https://x/b.png"])?.remote).toBe(true);
    expect(resolveViews(undefined, ["only.png"])).toBeNull();
    expect(resolveViews(undefined, undefined)).toBeNull();
  });
});
