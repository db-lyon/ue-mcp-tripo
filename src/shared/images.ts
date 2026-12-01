/**
 * Turnaround image preparation for multiview generation.
 *
 * Reads the views a caller names, checks them against Tripo's input limits and
 * writes a matching set into a job folder: one white canvas size, one shared
 * scale and one shared baseline, so head and feet sit at the same heights in
 * every view. Originals are never modified. The outputs are named front.png,
 * left.png, back.png and right.png, which is how tripo-cli reads the view of
 * each input.
 */
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import sharp from "sharp";

export const VIEW_KEYS = ["front", "left", "back", "right"] as const;
export type ViewKey = (typeof VIEW_KEYS)[number];
export type ViewMap = Partial<Record<ViewKey, string>>;

export const MIN_EDGE_PX = 256;
export const WARN_EDGE_PX = 1024;
export const MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_CANVAS_PX = 1600;
export const DEFAULT_FILL = 0.75;

/** Pixels this far from the background (max channel difference) count as subject. */
const SUBJECT_DIFF = 28;
/** Alpha at or above this counts as subject when the source has transparency. */
const SUBJECT_ALPHA = 32;
/** A row or column needs this many subject pixels to count, which ignores specks. */
const MIN_RUN = 2;
/** Head tops further apart than this fraction of the canvas are reported. */
const HEAD_DRIFT = 0.02;

export interface PrepareOptions {
  views: ViewMap;
  outDir: string;
  /** Square canvas edge in pixels (default 1600). */
  canvas?: number;
  /** Fraction of the canvas the subject fills in its limiting dimension (default 0.75). */
  fill?: number;
}

export interface PreparedView {
  view: ViewKey;
  source: string;
  output: string;
  sourceSize: { width: number; height: number };
  /** Subject box in the source, in pixels. */
  subject: { left: number; top: number; width: number; height: number };
  /** Subject box on the output canvas. */
  placed: { left: number; top: number; width: number; height: number };
  /** Share of the canvas width and height the subject covers. */
  fillWidth: number;
  fillHeight: number;
}

export interface PrepareResult {
  outDir: string;
  files: ViewMap;
  canvas: number;
  scale: number;
  /** Canvas row where every view's feet sit. */
  baselineY: number;
  views: PreparedView[];
  warnings: string[];
}

/** Whether a name is one of the four view keys. */
export function isViewKey(s: string): s is ViewKey {
  return (VIEW_KEYS as readonly string[]).includes(s);
}

/** The view a file name says it is (front.png, hero_Left.jpg), or null. */
export function viewFromName(path: string): ViewKey | null {
  const stem = basename(path, extname(path)).toLowerCase();
  const hits = VIEW_KEYS.filter((k) => new RegExp(`(^|[^a-z])${k}([^a-z]|$)`).test(stem));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Name a list of image files by view: a file name that says its view keeps it,
 * the rest take the free slots in front, left, back, right order (the order
 * tripo-cli uses for unnamed inputs).
 */
export function viewsFromFiles(files: string[]): ViewMap {
  const out: ViewMap = {};
  const unnamed: string[] = [];
  for (const f of files) {
    const v = viewFromName(f);
    if (v && !out[v]) out[v] = f;
    else unnamed.push(f);
  }
  for (const f of unnamed) {
    const slot = VIEW_KEYS.find((k) => !out[k]);
    if (!slot) throw new Error("A turnaround takes at most 4 views: front, left, back, right.");
    out[slot] = f;
  }
  return out;
}

/** The views as given, checked for names and the front-plus-one rule. */
export function normalizeViews(views: Record<string, unknown>): ViewMap {
  const out: ViewMap = {};
  for (const [k, v] of Object.entries(views)) {
    const key = k.toLowerCase();
    if (!isViewKey(key)) throw new Error(`Unknown view "${k}". Name views front, left, back or right.`);
    if (typeof v !== "string" || !v) throw new Error(`View "${k}" needs an image file path.`);
    out[key] = v;
  }
  if (!out.front) throw new Error("A turnaround needs a front view.");
  if (Object.keys(out).length < 2) throw new Error("A turnaround needs the front view plus at least one other (left, back or right).");
  return out;
}

const isUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);

/**
 * The views a call names, as a map or as files: null when none are given, and
 * `remote` when a file is a URL (those cannot be prepared locally).
 */
export function resolveViews(
  views: Record<string, unknown> | undefined,
  images: string[] | string | undefined,
): { views: ViewMap; remote: boolean } | null {
  if (views && Object.keys(views).length) return { views: normalizeViews(views), remote: Object.values(views).some((v) => isUrl(String(v))) };
  const list = images == null ? [] : (Array.isArray(images) ? images : [images]).filter((s) => s !== "");
  if (list.length < 2) return null;
  const map = viewsFromFiles(list);
  if (!map.front) throw new Error("A turnaround needs a front view. Name the front file front.png, or pass views={front: ...}.");
  return { views: map, remote: list.some(isUrl) };
}

interface Analysis {
  rgb: Buffer;
  width: number;
  height: number;
  bbox: { left: number; top: number; width: number; height: number };
  touchesEdge: boolean;
  warnings: string[];
}

/** Composite the source onto white and find the subject's bounding box. */
async function analyze(view: ViewKey, file: string): Promise<Analysis> {
  const { data, info } = await sharp(file).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const warnings: string[] = [];
  const n = width * height;
  const mask = new Uint8Array(n);
  const rgb = Buffer.alloc(n * 3);

  let hasAlpha = false;
  for (let i = 0; i < n; i++) {
    if (data[i * 4 + 3] < 250) {
      hasAlpha = true;
      break;
    }
  }

  if (hasAlpha) {
    for (let i = 0; i < n; i++) {
      const a = data[i * 4 + 3] / 255;
      for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.round(data[i * 4 + c] * a + 255 * (1 - a));
      mask[i] = data[i * 4 + 3] >= SUBJECT_ALPHA ? 1 : 0;
    }
  } else {
    // Opaque source: the background is the mean colour of the border.
    const sum = [0, 0, 0];
    let count = 0;
    const border = (x: number, y: number) => {
      const o = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) sum[c] += data[o + c];
      count++;
    };
    for (let x = 0; x < width; x++) {
      border(x, 0);
      border(x, height - 1);
    }
    for (let y = 1; y < height - 1; y++) {
      border(0, y);
      border(width - 1, y);
    }
    const bg = sum.map((s) => s / count);
    let offBg = 0;
    const diff = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      let d = 0;
      for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(data[i * 4 + c] - bg[c]));
      diff[i] = d;
    }
    const borderIdx = (i: number) => {
      const x = i % width;
      const y = (i - x) / width;
      return x === 0 || y === 0 || x === width - 1 || y === height - 1;
    };
    for (let i = 0; i < n; i++) if (borderIdx(i) && diff[i] > SUBJECT_DIFF) offBg++;
    const uniform = offBg <= count * 0.02;
    const nearWhite = bg.every((v) => v >= 245);
    if (!nearWhite && !uniform) {
      warnings.push(`${view}: the background is not a plain colour, so it is kept as is. Remove it or use a plain white or light gray one.`);
    }
    for (let i = 0; i < n; i++) {
      mask[i] = diff[i] > SUBJECT_DIFF ? 1 : 0;
      if (nearWhite || !uniform) {
        for (let c = 0; c < 3; c++) rgb[i * 3 + c] = data[i * 4 + c];
      } else {
        // Plain non-white background: blend it out to white by distance.
        const t = Math.min(1, Math.max(0, (diff[i] - 6) / 22));
        for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.round(data[i * 4 + c] * t + 255 * (1 - t));
      }
    }
  }

  const rows = new Uint32Array(height);
  const cols = new Uint32Array(width);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x]) {
        rows[y]++;
        cols[x]++;
      }
    }
  }
  const first = (arr: Uint32Array) => arr.findIndex((v) => v >= MIN_RUN);
  const last = (arr: Uint32Array) => {
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i] >= MIN_RUN) return i;
    return -1;
  };
  const top = first(rows);
  const bottom = last(rows);
  const left = first(cols);
  const right = last(cols);
  if (top < 0 || left < 0) throw new Error(`${view}: no subject found. The image is empty or matches its background.`);
  return {
    rgb,
    width,
    height,
    bbox: { left, top, width: right - left + 1, height: bottom - top + 1 },
    touchesEdge: top === 0 || left === 0 || bottom === height - 1 || right === width - 1,
    warnings,
  };
}

/** Checks that need no pixels: the file exists, is within limits, and is an image. */
export async function inspectSource(view: ViewKey, file: string): Promise<{ width: number; height: number; warnings: string[] }> {
  if (!existsSync(file)) throw new Error(`${view}: ${file} does not exist.`);
  const bytes = statSync(file).size;
  if (bytes > MAX_BYTES) {
    throw new Error(`${view}: ${file} is ${(bytes / 1048576).toFixed(1)} MB; Tripo accepts at most 20 MB per image.`);
  }
  let meta;
  try {
    meta = await sharp(file).metadata();
  } catch (e) {
    throw new Error(`${view}: ${file} is not a readable image (${(e as Error).message}).`);
  }
  const rotated = (meta.orientation ?? 1) >= 5;
  const width = (rotated ? meta.height : meta.width) ?? 0;
  const height = (rotated ? meta.width : meta.height) ?? 0;
  if (Math.min(width, height) < MIN_EDGE_PX) {
    throw new Error(`${view}: ${file} is ${width}x${height}; Tripo needs at least ${MIN_EDGE_PX} px on every side.`);
  }
  const warnings: string[] = [];
  if (Math.max(width, height) < WARN_EDGE_PX) {
    warnings.push(`${view}: ${width}x${height} is below ${WARN_EDGE_PX} px; detail will be soft. Tripo recommends at least ${WARN_EDGE_PX} px.`);
  }
  return { width, height, warnings };
}

/** Prepare the views into outDir. Nothing is written when validation fails. */
export async function prepareViews(opts: PrepareOptions): Promise<PrepareResult> {
  const views = normalizeViews(opts.views);
  const canvas = Math.round(opts.canvas ?? DEFAULT_CANVAS_PX);
  const fill = opts.fill ?? DEFAULT_FILL;
  if (canvas < MIN_EDGE_PX) throw new Error(`canvas must be at least ${MIN_EDGE_PX} px.`);
  if (!(fill > 0 && fill <= 0.95)) throw new Error("fill must be between 0 and 0.95.");
  const outDir = resolve(opts.outDir);

  const warnings: string[] = [];
  const entries = Object.entries(views) as Array<[ViewKey, string]>;
  const sources = new Map<ViewKey, string>();
  for (const [view, file] of entries) {
    const abs = resolve(file);
    if (join(outDir, `${view}.png`).toLowerCase() === abs.toLowerCase()) {
      throw new Error(`${view}: the output folder holds the source file ${abs}. Pick another outDir; originals are never overwritten.`);
    }
    sources.set(view, abs);
  }

  const analyses = new Map<ViewKey, Analysis>();
  const sizes = new Map<ViewKey, { width: number; height: number }>();
  for (const view of VIEW_KEYS) {
    const file = sources.get(view);
    if (!file) continue;
    const info = await inspectSource(view, file);
    warnings.push(...info.warnings);
    sizes.set(view, info);
    const a = await analyze(view, file);
    warnings.push(...a.warnings);
    if (a.touchesEdge) {
      warnings.push(`${view}: the subject touches the image edge, so it may be cropped. Re-export with margin on every side.`);
    }
    analyses.set(view, a);
  }

  const distinct = new Set([...sizes.values()].map((s) => `${s.width}x${s.height}`));
  if (distinct.size > 1) {
    warnings.push(
      `The views have different source sizes (${[...distinct].join(", ")}). One shared scale assumes they were drawn at the same scale; ` +
        `export every view from the same canvas for matching heights.`,
    );
  }

  // One scale for every view: the largest subject lands at `fill` of the canvas
  // in its limiting dimension, and every other view keeps its size relative to it.
  const box = canvas * fill;
  let scale = Infinity;
  for (const a of analyses.values()) scale = Math.min(scale, box / a.bbox.width, box / a.bbox.height);

  // One baseline: the tallest figure is centred vertically and every view's
  // feet sit on the same row.
  const tallest = Math.max(...[...analyses.values()].map((a) => a.bbox.height * scale));
  const baselineY = Math.round((canvas + tallest) / 2);

  mkdirSync(outDir, { recursive: true });
  const prepared: PreparedView[] = [];
  const files: ViewMap = {};
  for (const view of VIEW_KEYS) {
    const a = analyses.get(view);
    if (!a) continue;
    const w = Math.max(1, Math.round(a.bbox.width * scale));
    const h = Math.max(1, Math.round(a.bbox.height * scale));
    const crop = await sharp(a.rgb, { raw: { width: a.width, height: a.height, channels: 3 } })
      .extract({ left: a.bbox.left, top: a.bbox.top, width: a.bbox.width, height: a.bbox.height })
      .resize(w, h, { kernel: "lanczos3", fit: "fill" })
      .png()
      .toBuffer();
    const left = Math.min(canvas - w, Math.max(0, Math.round((canvas - w) / 2)));
    const top = Math.max(0, baselineY - h);
    const output = join(outDir, `${view}.png`);
    await sharp({ create: { width: canvas, height: canvas, channels: 3, background: "#ffffff" } })
      .composite([{ input: crop, left, top }])
      .removeAlpha()
      .png({ compressionLevel: 9 })
      .toFile(output);
    files[view] = output;
    prepared.push({
      view,
      source: sources.get(view)!,
      output,
      sourceSize: sizes.get(view)!,
      subject: a.bbox,
      placed: { left, top, width: w, height: h },
      fillWidth: w / canvas,
      fillHeight: h / canvas,
    });
  }

  const tops = prepared.map((p) => p.placed.top);
  if (Math.max(...tops) - Math.min(...tops) > canvas * HEAD_DRIFT) {
    warnings.push(
      `Head tops differ between views by ${Math.max(...tops) - Math.min(...tops)} px. Feet share a baseline, but the figures are not the same height; ` +
        `check that every view shows the same pose and scale.`,
    );
  }

  return { outDir, files, canvas, scale, baselineY, views: prepared, warnings };
}
