/**
 * Small synthetic turnaround images for the tests, drawn at run time: a dark
 * rectangle standing in for the figure on a plain background.
 */
import sharp from "sharp";

export interface Figure {
  /** Source canvas size. */
  width?: number;
  height?: number;
  /** The figure's box inside the canvas. */
  box: { left: number; top: number; width: number; height: number };
  /** Background: a colour, or "transparent". */
  bg?: string | "transparent";
}

export async function drawFigure(path: string, f: Figure): Promise<string> {
  const width = f.width ?? 1000;
  const height = f.height ?? 1000;
  const transparent = f.bg === "transparent";
  const rect = await sharp({
    create: { width: f.box.width, height: f.box.height, channels: 3, background: "#203040" },
  })
    .png()
    .toBuffer();
  await sharp({
    create: {
      width,
      height,
      channels: transparent ? 4 : 3,
      background: transparent ? { r: 0, g: 0, b: 0, alpha: 0 } : (f.bg ?? "#ffffff"),
    },
  })
    .composite([{ input: rect, left: f.box.left, top: f.box.top }])
    .png()
    .toFile(path);
  return path;
}

/** Bounding box of the non-white pixels of a prepared image. */
export async function inkBox(path: string): Promise<{ left: number; top: number; right: number; bottom: number }> {
  const { data, info } = await sharp(path).raw().toBuffer({ resolveWithObject: true });
  let left = info.width, top = info.height, right = -1, bottom = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const o = (y * info.width + x) * info.channels;
      if (data[o] < 200 || data[o + 1] < 200 || data[o + 2] < 200) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  return { left, top, right, bottom };
}
