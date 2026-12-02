/**
 * Reads the parts of a GLB: each node that carries a mesh, with its material,
 * vertex and triangle counts and its bounds. Only the JSON chunk is read; the
 * counts and bounds come from the accessors' count, min and max, which glTF
 * requires on POSITION.
 */
import { readFileSync } from "node:fs";

export interface GlbPart {
  /** The node's name, e.g. tripo_part_3. */
  node: string;
  /** The material of the node's first primitive; Unreal names the mesh section after it. */
  material?: string;
  /** Model-space bounds in meters, glTF axes (Y up). */
  bounds: { min: [number, number, number]; max: [number, number, number] };
  verts: number;
  tris: number;
}

type Mat4 = number[];

interface GltfNode {
  name?: string;
  mesh?: number;
  skin?: number;
  children?: number[];
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
}

interface Gltf {
  scenes?: Array<{ nodes?: number[] }>;
  scene?: number;
  nodes?: GltfNode[];
  meshes?: Array<{ name?: string; primitives: Array<{ attributes: Record<string, number>; indices?: number; material?: number; mode?: number }> }>;
  accessors?: Array<{ count: number; min?: number[]; max?: number[] }>;
  materials?: Array<{ name?: string }>;
}

/** The glTF JSON of a .glb file. */
export function readGltfJson(file: string): Gltf {
  const buf = readFileSync(file);
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) throw new Error(`${file} is not a GLB`);
  const len = buf.readUInt32LE(12);
  if (buf.readUInt32LE(16) !== 0x4e4f534a) throw new Error(`${file} has no JSON chunk first`);
  return JSON.parse(buf.subarray(20, 20 + len).toString("utf8")) as Gltf;
}

const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Column-major 4x4 multiply, a * b. */
function mul(a: Mat4, b: Mat4): Mat4 {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

function localMatrix(n: GltfNode): Mat4 {
  if (n.matrix?.length === 16) return n.matrix;
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

const round = (v: number) => Math.round(v * 1e4) / 1e4 + 0; // + 0 turns -0 into 0

function transformBox(m: Mat4, min: number[], max: number[]): GlbPart["bounds"] {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const p = [i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]];
    for (let r = 0; r < 3; r++) {
      const v = m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r];
      lo[r] = Math.min(lo[r], v);
      hi[r] = Math.max(hi[r], v);
    }
  }
  return { min: lo.map(round) as [number, number, number], max: hi.map(round) as [number, number, number] };
}

/**
 * Every mesh node of the GLB's scene, in node order. A skinned node's own
 * transform is ignored, as glTF specifies, so its bounds are the bind pose.
 */
export function readGlbParts(file: string): GlbPart[] {
  const j = readGltfJson(file);
  const nodes = j.nodes ?? [];
  const parts: GlbPart[] = [];
  const roots = j.scenes?.[j.scene ?? 0]?.nodes ?? nodes.map((_, i) => i);
  const world = new Map<number, Mat4>();
  const walk = (i: number, parent: Mat4) => {
    const m = mul(parent, localMatrix(nodes[i]));
    world.set(i, m);
    for (const c of nodes[i].children ?? []) walk(c, m);
  };
  for (const r of roots) walk(r, IDENTITY);

  nodes.forEach((n, i) => {
    if (n.mesh == null || !world.has(i)) return;
    const mesh = j.meshes?.[n.mesh];
    if (!mesh) return;
    let verts = 0;
    let tris = 0;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const p of mesh.primitives) {
      const pos = j.accessors?.[p.attributes.POSITION];
      if (!pos) continue;
      verts += pos.count;
      // Triangles only (mode 4, the default); other modes add no triangles.
      if ((p.mode ?? 4) === 4) tris += Math.floor((p.indices != null ? j.accessors?.[p.indices]?.count ?? 0 : pos.count) / 3);
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], pos.min?.[k] ?? Infinity);
        hi[k] = Math.max(hi[k], pos.max?.[k] ?? -Infinity);
      }
    }
    const matIndex = mesh.primitives[0]?.material;
    parts.push({
      node: n.name ?? mesh.name ?? `node_${i}`,
      material: matIndex != null ? j.materials?.[matIndex]?.name : undefined,
      bounds: transformBox(n.skin != null ? IDENTITY : world.get(i)!, lo, hi),
      verts,
      tris,
    });
  });
  return parts;
}
