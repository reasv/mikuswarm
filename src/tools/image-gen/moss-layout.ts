export type MossLayoutLabel = "text" | "object" | "character";
export type MossLayoutCanvas = "single" | "multi_panel" | "collage";

export interface MossLayoutItemInput {
  label: MossLayoutLabel;
  caption: string;
  text?: string;
  /** Normalized 0..1000 top-left coordinates: [x_min, y_min, x_max, y_max]. */
  bbox: readonly number[];
  palette?: string[];
}

export interface MossLayoutInput {
  meta?: string[];
  canvas?: MossLayoutCanvas;
  items: MossLayoutItemInput[];
}

export type MossLayoutCompileResult =
  | { ok: true; prompt: string; itemCount: number }
  | { ok: false; error: string };

interface CompiledMossLayoutItem {
  label: MossLayoutLabel;
  caption: string;
  text?: string;
  palette?: string[];
  bbox: [number, number, number, number];
}

const VALID_LABELS = new Set<MossLayoutLabel>(["text", "object", "character"]);
const VALID_CANVAS = new Set<MossLayoutCanvas>(["single", "multi_panel", "collage"]);

/**
 * Compile a human-friendly spatial layout specification using normalized
 * 0..1000 top-left `[x_min, y_min, x_max, y_max]` boxes into the exact
 * single-line JSON string expected by MOSS-Image (`abs_centralized`, `yxyx`,
 * pixel edges enclosing each box relative to the canvas center).
 */
export function compileMossLayoutPrompt(
  caption: string,
  layout: MossLayoutInput,
  width: number,
  height: number,
): MossLayoutCompileResult {
  const cleanCaption = caption.trim();
  if (!cleanCaption) {
    return { ok: false, error: "layout requires a non-empty 'prompt' describing the overall scene." };
  }
  if (!Number.isInteger(width) || width < 16 || !Number.isInteger(height) || height < 16) {
    return { ok: false, error: `Invalid canvas dimensions ${width}x${height} for layout compilation.` };
  }
  if (!Array.isArray(layout.items) || layout.items.length === 0) {
    return { ok: false, error: "layout.items must contain at least one element." };
  }
  if (layout.canvas !== undefined && !VALID_CANVAS.has(layout.canvas)) {
    return {
      ok: false,
      error: `Invalid layout.canvas "${String(layout.canvas)}". Valid options: single, multi_panel, collage.`,
    };
  }

  const halfH = Math.trunc(height / 2);
  const halfW = Math.trunc(width / 2);
  const compiledItems: CompiledMossLayoutItem[] = [];

  for (let idx = 0; idx < layout.items.length; idx++) {
    const item = layout.items[idx]!;
    if (!VALID_LABELS.has(item.label)) {
      return {
        ok: false,
        error: `layout.items[${idx}].label "${String(item.label)}" must be "text", "object", or "character".`,
      };
    }
    const itemCaption = (item.caption ?? "").trim();
    if (!itemCaption) {
      return { ok: false, error: `layout.items[${idx}].caption must be a non-empty string.` };
    }
    if (item.label === "text" && (!item.text || !item.text.trim())) {
      return {
        ok: false,
        error: `layout.items[${idx}] has label="text" and requires a non-empty 'text' string.`,
      };
    }
    if (!Array.isArray(item.bbox) || item.bbox.length !== 4) {
      return {
        ok: false,
        error: `layout.items[${idx}].bbox must be [x_min, y_min, x_max, y_max] in 0..1000.`,
      };
    }
    const [x0, y0, x1, y1] = item.bbox;
    if (
      !Number.isFinite(x0) ||
      !Number.isFinite(y0) ||
      !Number.isFinite(x1) ||
      !Number.isFinite(y1) ||
      x0 < 0 ||
      y0 < 0 ||
      x1 > 1000 ||
      y1 > 1000 ||
      x0 >= x1 ||
      y0 >= y1
    ) {
      return {
        ok: false,
        error: `layout.items[${idx}].bbox [${item.bbox.join(", ")}] is invalid: require 0 <= x_min < x_max <= 1000 and 0 <= y_min < y_max <= 1000.`,
      };
    }

    // Match ComfyUI MOSSImageLayoutPrompt / OpenMOSS compile_prompt.py enclosing pixel boundaries.
    const yMin = Math.floor(Number(((y0 * height) / 1000).toFixed(9))) - halfH;
    const xMin = Math.floor(Number(((x0 * width) / 1000).toFixed(9))) - halfW;
    const yMax = Math.ceil(Number(((y1 * height) / 1000).toFixed(9))) - halfH;
    const xMax = Math.ceil(Number(((x1 * width) / 1000).toFixed(9))) - halfW;
    if (yMin >= yMax || xMin >= xMax) {
      return {
        ok: false,
        error: `layout.items[${idx}].bbox collapses to zero pixels at ${width}x${height}.`,
      };
    }

    const compiled: CompiledMossLayoutItem = {
      label: item.label,
      caption: itemCaption,
      ...(item.label === "text" ? { text: item.text } : {}),
      ...(Array.isArray(item.palette) && item.palette.length > 0
        ? { palette: item.palette.map((p) => p.trim()).filter(Boolean) }
        : {}),
      bbox: [yMin, xMin, yMax, xMax],
    };
    compiledItems.push(compiled);
  }

  const meta = Array.isArray(layout.meta)
    ? layout.meta.map((m) => m.trim()).filter(Boolean)
    : undefined;

  const summary: Record<string, unknown> = {};
  if (meta && meta.length > 0) summary.meta = meta;
  if (layout.canvas) summary.canvas = layout.canvas;
  summary.caption = cleanCaption;

  const payload = {
    summary,
    items: compiledItems,
    bbox_coord_space: "abs_centralized",
    bbox_format: "yxyx",
  };

  return {
    ok: true,
    prompt: JSON.stringify(payload),
    itemCount: compiledItems.length,
  };
}
