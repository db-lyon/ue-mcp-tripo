/**
 * Loadouts: named bundles of generate settings.
 *
 * ue-mcp merges them for the plugin and hands the result over as
 * `this.config.loadouts`: the built-ins from `config.loadouts` in
 * ue-mcp.plugin.yml, deep-merged with the project's
 * `ue-mcp.pluginConfig.tripo.loadouts` in the project's config. Nothing here reads a file.
 *
 * A call resolves in this order, later winning per field: the loadout (after
 * the loadouts it `extends`), then the explicit options of the call. Every
 * resolved field remembers where it came from.
 */

/** The generate options a loadout may set. */
export const LOADOUT_FIELDS = [
  "model",
  "rig",
  "rigType",
  "spec",
  "animation",
  "pbr",
  "format",
  "segmentHint",
  "fitTo",
  "faceLimit",
  "textureQuality",
  "params",
  "then",
  "kind",
  "destination",
  "importMaterials",
  "importTextures",
  "importAnimations",
  "createPhysicsAsset",
  "nanite",
  "place",
  "onConflict",
  "save",
] as const;

export type LoadoutField = (typeof LOADOUT_FIELDS)[number];

/** Fields that are about the loadout, not generate settings. */
const META = ["description", "extends", "guidance"] as const;

export interface Loadout {
  description?: string;
  /** Another loadout this one starts from. */
  extends?: string;
  /** Advice for the agent that picks it, returned with results. */
  guidance?: string;
  [field: string]: unknown;
}

export type LoadoutMap = Record<string, Loadout>;

/** Setting to the place it came from: "loadout:humanoid", "option" or "param:face_limit". */
export type Sources = Record<string, string>;

export interface Resolved {
  options: Record<string, unknown>;
  sources: Sources;
  loadout?: string;
  guidance?: string;
  warnings: string[];
}

/** The plugin's merged config as ue-mcp hands it to a task (`this.config`), or undefined on an older server. */
export function configOf(task: object): unknown {
  return (task as { config?: unknown }).config;
}

/** The loadouts in a plugin config, without removed (null) entries. */
export function loadoutsFrom(config: unknown): LoadoutMap {
  const raw = (config as { loadouts?: Record<string, unknown> } | undefined)?.loadouts;
  const out: LoadoutMap = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [name, v] of Object.entries(raw)) {
    if (v && typeof v === "object" && !Array.isArray(v)) out[name] = v as Loadout;
  }
  return out;
}

/** The chain of loadouts a name resolves through, base first. */
function chainOf(name: string, all: LoadoutMap): string[] {
  const chain: string[] = [];
  for (let cur: string | undefined = name; cur; cur = all[cur]?.extends) {
    if (chain.includes(cur)) throw new Error(`Loadout "${name}" extends itself through ${[...chain, cur].join(" -> ")}.`);
    if (!all[cur]) {
      throw new Error(
        cur === name
          ? `No loadout named "${name}". ${names(all)}`
          : `Loadout "${chain[chain.length - 1]}" extends "${cur}", which does not exist. ${names(all)}`,
      );
    }
    chain.push(cur);
  }
  return chain.reverse();
}

function names(all: LoadoutMap): string {
  const list = Object.keys(all);
  return list.length
    ? `Available: ${list.join(", ")}.`
    : "No loadouts are configured; they need ue-mcp 1.4.16-beta.12 or later, which passes the plugin its config.";
}

const PARAM_OF: Record<string, string> = { faceLimit: "face_limit", textureQuality: "texture_quality" };

/**
 * Resolve a call's options: loadout fields first, explicit options over them.
 * faceLimit, textureQuality and params all end up as one `params` list of
 * key=value pairs where the last word on a key wins.
 */
export function resolveOptions(explicit: Record<string, unknown>, all: LoadoutMap): Resolved {
  const warnings: string[] = [];
  const sources: Sources = {};
  const merged: Record<string, unknown> = {};
  const paramMap = new Map<string, string>();
  const paramSource = new Map<string, string>();
  const name = typeof explicit.loadout === "string" && explicit.loadout ? explicit.loadout : undefined;

  const apply = (values: Record<string, unknown>, source: string) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined || v === null) continue;
      if (k === "params") {
        for (const p of Array.isArray(v) ? v : [v]) {
          const [key, ...rest] = String(p).split("=");
          paramMap.set(key, rest.join("="));
          paramSource.set(key, source);
        }
      } else if (k in PARAM_OF) {
        paramMap.set(PARAM_OF[k], String(v));
        paramSource.set(PARAM_OF[k], source);
      } else {
        merged[k] = v;
        if ((LOADOUT_FIELDS as readonly string[]).includes(k)) sources[k] = source;
      }
    }
  };

  let guidance: string | undefined;
  if (name) {
    for (const link of chainOf(name, all)) {
      const def = all[link];
      const settings: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(def)) {
        if ((META as readonly string[]).includes(k)) continue;
        if (!(LOADOUT_FIELDS as readonly string[]).includes(k)) {
          warnings.push(`Loadout "${link}" sets "${k}", which generate does not use; ignored.`);
          continue;
        }
        settings[k] = v;
      }
      apply(settings, `loadout:${link}`);
      if (def.guidance) guidance = def.guidance;
    }
  }
  const { loadout: _loadout, ...rest } = explicit;
  apply(rest, "option");

  if (paramMap.size) {
    merged.params = [...paramMap].map(([k, v]) => `${k}=${v}`);
    for (const k of paramMap.keys()) sources[`param:${k}`] = paramSource.get(k)!;
  }
  return { options: merged, sources, loadout: name, guidance, warnings };
}

/** What a loadout resolves to on its own, for the loadouts action. */
export function describeLoadout(name: string, all: LoadoutMap) {
  const r = resolveOptions({ loadout: name }, all);
  const def = all[name];
  const settings: Record<string, unknown> = { ...r.options };
  const params = Array.isArray(settings.params) ? (settings.params as string[]) : [];
  delete settings.params;
  return {
    name,
    description: def.description,
    extends: def.extends,
    guidance: r.guidance,
    settings,
    params: Object.fromEntries(params.map((p) => [p.split("=")[0], p.split("=").slice(1).join("=")])),
    sources: r.sources,
    warnings: r.warnings,
  };
}
