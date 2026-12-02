/**
 * Credit prices for every step a generate job runs, so the estimate is the
 * job's total and not only its generation step.
 *
 * The CLI prices the generation step itself (generation_credits_estimate in
 * its dry run). Every other step is priced here from Tripo's published API
 * price list (developers.tripo3d.com/en/pricing), which quotes yuan; one
 * credit is 0.07 yuan there, the rate at which the CLI's own generation table
 * matches that page (H3.1 text-to-model without texture: 0.70 yuan, 10
 * credits). A step the list does not price, or prices by options this module
 * does not read, is reported unpriced, and the total becomes a minimum.
 */

export interface PricedStep {
  /** The chain step name (rig, retarget, ...) or the generation task type. */
  step: string;
  /** The Tripo task type the step creates, as credits_breakdown names it. */
  type?: string;
  credits: number | null;
  unpriced?: true;
  /** Where the price comes from: the CLI's own estimate, Tripo's list, a billed job, or a step that runs in the editor for nothing. */
  basis?: "cli" | "list" | "observed" | "editor";
  note?: string;
}

export interface CreditEstimate {
  /** The sum of every priced step. */
  credits: number;
  /** True when a step has no known price, so the job costs at least `credits`. */
  minimum: boolean;
  steps: PricedStep[];
  notes: string[];
  scope: string;
}

export const ESTIMATE_SCOPE =
  "The estimate is the total of every step the job runs, at Tripo's list prices: generation as the CLI prices it, " +
  "then segmentation, rig, retarget, texture and convert. A step with no published price is listed with credits null " +
  "and unpriced true, and then the total is a minimum.";

/** The task type each chain step creates. */
const STEP_TYPE: Record<string, string> = {
  texture: "texture_model",
  convert: "convert_model",
  import: "import_model",
  "rig-check": "animate_prerigcheck",
  rig: "animate_rig",
  retarget: "animate_retarget",
  segment: "mesh_segmentation",
  complete: "mesh_completion",
  decimate: "highpoly_to_lowpoly",
  uv: "mesh_uv",
  edit: "mesh_edit",
  smartsegment: "smartsegment_model",
};

const ALIASES: Record<string, string> = { check: "rig-check", rigcheck: "rig-check", animate: "retarget", lowpoly: "decimate" };

/** The chain step a task type belongs to, or the type itself for a generation task. */
export function stepOfType(type: string | undefined): string | undefined {
  if (!type) return undefined;
  if (type.startsWith("smartsegment_")) return "smartsegment";
  return Object.keys(STEP_TYPE).find((k) => STEP_TYPE[k] === type) ?? type;
}

/**
 * The convert options that bill the advanced tier (the price list, mirrored by
 * the CLI): any face limit, or a non-default value of one of these.
 */
const ADVANCED_CONVERT_DEFAULTS: Record<string, unknown> = {
  quad: false,
  flatten_bottom: false,
  flatten_bottom_threshold: 0.01,
  texture_size: 4096,
  texture_format: "JPEG",
  pivot_to_center_bottom: false,
  scale_factor: 1,
};

function advancedConvert(p: Record<string, unknown>): boolean {
  return p.face_limit !== undefined || p.quadface_limit !== undefined ||
    Object.entries(ADVANCED_CONVERT_DEFAULTS).some(([k, d]) => p[k] !== undefined && String(p[k]).toUpperCase() !== String(d).toUpperCase());
}

const unpriced = (step: string, note: string): PricedStep =>
  ({ step, type: STEP_TYPE[step], credits: null, unpriced: true, note });

/** The list price of one chain step from its payload. */
export function priceStep(name: string, payload: Record<string, unknown> = {}): PricedStep {
  const step = ALIASES[name] ?? name;
  const list = (credits: number, note?: string): PricedStep =>
    ({ step, type: STEP_TYPE[step], credits, basis: "list", ...(note ? { note } : {}) });
  switch (step) {
    case "rig-check":
      return list(0);
    case "rig":
      return list(25);
    case "retarget": {
      const n = Array.isArray(payload.animations) ? payload.animations.length : 1;
      return list(10 * n, n > 1 ? `${n} animations at 10 each` : undefined);
    }
    case "texture": {
      const q = String(payload.texture_quality ?? "standard");
      const credits = q === "extreme" ? 30 : q === "detailed" ? 20 : 10;
      return list(credits, payload.pbr === true ? "The list prices the texture step by quality only; PBR has no separate price on it." : undefined);
    }
    case "convert":
      return advancedConvert(payload) ? list(10, "non-default convert options bill the advanced tier") : list(5);
    case "segment":
      return list(40);
    case "uv":
      return list(20);
    case "smartsegment":
      return payload.seg_type === "image"
        ? { ...list(85), type: "smartsegment_image" }
        : list(55);
    case "import":
      // Not on the price list. A rigged, segmented job billed 40 + 55 + 25 with
      // the segmented file's import in it, so the import itself cost nothing.
      return { step, type: STEP_TYPE.import, credits: 0, basis: "observed", note: "not on the price list; billed 0 in observed jobs" };
    case "decimate":
      return unpriced(step, "priced by retopology version and face type, which the plugin does not read");
    case "complete":
      return unpriced(step, "priced by completion mode, which the plugin does not read");
    default:
      return unpriced(step, "no published price");
  }
}

/** Splits a --then chain the way the CLI does: a part with a known step name starts a step, a bare k=v continues it. */
export function parseChain(chain: string): Array<{ name: string; payload: Record<string, unknown> }> {
  const out: Array<{ name: string; payload: Record<string, unknown> }> = [];
  for (const part of chain.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [head, ...rest] = part.split(":");
    const name = ALIASES[head.trim().toLowerCase()] ?? head.trim().toLowerCase();
    const known = name in STEP_TYPE;
    if (!known && part.includes("=") && out.length) {
      assign(out[out.length - 1].payload, part);
      continue;
    }
    const payload: Record<string, unknown> = {};
    for (const token of rest.join(":").split(/[,;]/).map((t) => t.trim()).filter(Boolean)) {
      if (token.includes("=")) assign(payload, token);
      else if (name === "convert") payload.format = token;
      else if (name === "retarget") payload.animation = token;
    }
    out.push({ name, payload });
  }
  return out;
}

function assign(payload: Record<string, unknown>, token: string): void {
  const eq = token.indexOf("=");
  const raw = token.slice(eq + 1).trim();
  payload[token.slice(0, eq).trim()] = raw === "true" ? true : raw === "false" ? false : /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
}

/** Sums the steps into an estimate. */
export function totalOf(steps: PricedStep[], notes: string[]): CreditEstimate {
  const credits = steps.reduce((sum, s) => sum + (s.credits ?? 0), 0);
  return { credits, minimum: steps.some((s) => s.unpriced), steps, notes, scope: ESTIMATE_SCOPE };
}

/** "120 credits (multiview_to_model 40, smartsegment 55, rig 25)", or "at least ..." with the unpriced steps named. */
export function describeEstimate(e: CreditEstimate): string {
  const parts = e.steps.filter((s) => s.credits !== 0).map((s) => `${s.step} ${s.credits ?? "unpriced"}`).join(", ");
  const missing = e.steps.filter((s) => s.unpriced).map((s) => s.step);
  return e.minimum
    ? `at least ${e.credits} credits (${parts}); ${missing.join(" and ")} ${missing.length > 1 ? "have" : "has"} no known price, so the total is a minimum`
    : `${e.credits} credits (${parts})`;
}

/**
 * credits_breakdown with each entry named by its step and set beside the
 * estimate's price for that step, so actual and estimate can be compared.
 */
export function annotateBreakdown(
  breakdown: Array<Record<string, unknown>>,
  estimate: CreditEstimate | undefined,
): Array<Record<string, unknown>> {
  const left = [...(estimate?.steps ?? [])];
  return breakdown.map((b) => {
    const type = b.type as string | undefined;
    const i = left.findIndex((s) => s.type === type);
    const match = i >= 0 ? left.splice(i, 1)[0] : undefined;
    return { ...b, step: match?.step ?? stepOfType(type), ...(estimate ? { estimated: match ? match.credits : null } : {}) };
  });
}
