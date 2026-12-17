import {
  escapeComfyParens,
  formatComfyWeightedToken,
  formatTagForModel,
  normalizeBooruTag,
  splitOuterComfyWeight,
  type BooruTagIndex,
  type TagCategory,
} from "./tag-index.js";

export type AnimaRating = "safe" | "sensitive" | "nsfw" | "explicit";

export interface AnimaStructuredPromptInput {
  prompt?: string;
  quality?: string;
  rating?: AnimaRating;
  subject?: string;
  characters?: string[];
  series?: string[];
  artists?: string[];
  tags?: string[];
  description?: string;
  negative_prompt?: string;
  replace_negative?: boolean;
}

export interface AnimaPromptAssemblyOptions {
  tagIndex?: BooruTagIndex;
  defaultQualityPrefix?: string;
  stripScoreTags?: boolean;
}

export interface AnimaPromptAssemblyResult {
  prompt: string;
  negativePromptExtra?: string;
  usedStructured: boolean;
  resolvedAliases: string[];
  warnings: string[];
}

const SCORE_TAG_RE = /(?:^|,\s*)score_[0-9](?:_up)?(?=\s*(?:,|$))/gi;

/** Remove `score_0`..`score_9` (and `score_N_up`) tokens cleanly (for models like Anima-Aesthetic v1.1). */
export function stripScoreTagsFromText(text: string): string {
  return text
    .trim()
    .replace(SCORE_TAG_RE, "")
    .replace(/(?:\s*,\s*){2,}/g, ", ")
    .replace(/^\s*,\s*|\s*,\s*$/g, "")
    .trim();
}

function cleanSpacesNotScore(raw: string): string {
  const trimmed = raw.trim();
  if (/^score_[0-9](?:_up)?$/i.test(trimmed)) return trimmed.toLowerCase();
  return trimmed.replace(/_/g, " ");
}

/** Split comma-delimited tokens outside parentheses so combined array strings still format cleanly. */
function splitCommaOutsideParens(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      const piece = raw.slice(start, i).trim();
      if (piece) out.push(piece);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * Assemble an Anima + ComfyUI prompt from structured fields (preferred) or a raw
 * `prompt` string.
 *
 * In structured mode:
 *  - Orders sections strictly per Anima's training schema:
 *      [quality] [rating] [subject] [characters] [series] [@artists] [tags]. [description]
 *  - Resolves exact aliases against `tagIndex` (Gelbooru-preferred for Anima).
 *  - Normalizes underscores to spaces, auto-prefixes `@` on artists, and auto-escapes
 *    literal parentheses (`\(` `\)`) for ComfyUI `CLIPTextEncode` while preserving
 *    explicit `(tag:weight)` syntax.
 *  - Emits actionable warnings for unknown / low-coverage character or artist tags.
 */
export function assembleAnimaPrompt(
  input: AnimaStructuredPromptInput,
  opts: AnimaPromptAssemblyOptions = {},
): AnimaPromptAssemblyResult {
  const resolvedAliases: string[] = [];
  const warnings: string[] = [];
  const tagIndex = opts.tagIndex;

  const hasStructured =
    Boolean(input.subject?.trim()) ||
    Boolean(input.characters?.length) ||
    Boolean(input.series?.length) ||
    Boolean(input.artists?.length) ||
    Boolean(input.tags?.length) ||
    Boolean(input.description?.trim()) ||
    Boolean(input.rating) ||
    input.quality !== undefined;

  const cleanNeg = (raw: string | undefined): string | undefined => {
    if (raw === undefined) return undefined;
    const stripped = opts.stripScoreTags ? stripScoreTagsFromText(raw) : raw.trim();
    return stripped;
  };

  if (!hasStructured) {
    let raw = (input.prompt ?? "").trim();
    if (opts.stripScoreTags) raw = stripScoreTagsFromText(raw);
    return {
      prompt: raw,
      negativePromptExtra: cleanNeg(input.negative_prompt),
      usedStructured: false,
      resolvedAliases,
      warnings,
    };
  }

  const tagParts: string[] = [];

  // 1. Quality prefix (defaulted unless explicitly overridden — pass quality: "" to omit)
  const qualityRaw =
    input.quality !== undefined ? input.quality.trim() : (opts.defaultQualityPrefix ?? "").trim();
  const quality = opts.stripScoreTags ? stripScoreTagsFromText(qualityRaw) : qualityRaw;
  if (quality) tagParts.push(quality);

  // 2. Safety / rating tag
  if (input.rating) {
    tagParts.push(input.rating);
  }

  // 3. Subject count (e.g. "1girl, solo")
  if (input.subject?.trim()) {
    const subjectSrc = opts.stripScoreTags ? stripScoreTagsFromText(input.subject) : input.subject.trim();
    const cleaned = splitCommaOutsideParens(subjectSrc)
      .map((s) => formatComfyWeightedToken(cleanSpacesNotScore(s.toLowerCase())))
      .filter(Boolean);
    if (cleaned.length > 0) tagParts.push(cleaned.join(", "));
  }

  // Helper to resolve & format a single categorized tag token (optionally wrapped in outer `(tag:weight)`).
  const formatOneToken = (
    rawToken: string,
    category: TagCategory,
    label: string,
    warnOnUnknown: boolean,
  ): string | undefined => {
    const trimmed = rawToken.trim();
    if (!trimmed) return undefined;

    const weighted = splitOuterComfyWeight(trimmed);
    const baseText = weighted ? weighted.inner : trimmed;
    const cleanedBase = opts.stripScoreTags ? stripScoreTagsFromText(baseText) : baseText.trim();
    if (!cleanedBase) return undefined;

    const strippedInput =
      category === "artist"
        ? cleanedBase.replace(/^@+/, "").replace(/^artist\s*:\s*/i, "").trim()
        : cleanedBase;
    if (!strippedInput) return undefined;

    const wrap = (formatted: string) => (weighted ? `(${formatted}:${weighted.weight})` : formatted);

    if (tagIndex) {
      const resolved = tagIndex.resolveExactOrAlias(strippedInput, { category, format: "anima" });
      if (resolved.matched && resolved.tag && resolved.formatted) {
        const inputDisplay = normalizeBooruTag(strippedInput).replace(/_/g, " ");
        if (resolved.resolvedFromAlias || resolved.tag.display !== inputDisplay) {
          resolvedAliases.push(`${label} "${strippedInput}" → \`${resolved.tag.display}\``);
        }
        if (resolved.lowCoverage) {
          if (category === "artist") {
            warnings.push(
              `artist "${resolved.tag.display}" is not in the Anima 2B 59k artist index (style weight may be weak).`,
            );
          } else {
            warnings.push(
              `${label} "${resolved.tag.display}" has low post count (${resolved.tag.postCount}) — make sure visual traits are also described explicitly.`,
            );
          }
        }
        return wrap(resolved.formatted);
      }
      if (warnOnUnknown) {
        const hint = resolved.suggestions.length
          ? ` Closest: ${resolved.suggestions.map((s) => `\`${formatTagForModel(s, "anima")}\` (${s.postCount} posts)`).join(", ")}.`
          : "";
        warnings.push(`${label} "${strippedInput}" not found in local tag index.${hint}`);
      }
    }

    const normalized = escapeComfyParens(cleanSpacesNotScore(strippedInput.toLowerCase()));
    return wrap(category === "artist" ? `@${normalized}` : normalized);
  };

  const processList = (
    items: string[] | undefined,
    category: TagCategory,
    label: string,
    warnOnUnknown: boolean,
  ) => {
    if (!items || items.length === 0) return;
    for (const rawItem of items) {
      for (const piece of splitCommaOutsideParens(rawItem)) {
        const out = formatOneToken(piece, category, label, warnOnUnknown);
        if (out) tagParts.push(out);
      }
    }
  };

  // 4. Characters -> 5. Series -> 6. @Artists -> 7. General tags
  processList(input.characters, "character", "character", true);
  processList(input.series, "copyright", "series", true);
  processList(input.artists, "artist", "artist", true);
  processList(input.tags, "general", "tag", false);

  // Optional extra raw prompt tags if both structured fields and prompt were supplied
  if (input.prompt?.trim()) {
    const extra = opts.stripScoreTags ? stripScoreTagsFromText(input.prompt) : input.prompt.trim();
    if (extra) tagParts.push(extra);
  }

  let assembled = tagParts.join(", ");

  // 8. Natural-language description (2+ sentences recommended by Anima)
  if (input.description?.trim()) {
    const desc = escapeComfyParens(input.description.trim());
    assembled = assembled ? `${assembled}. ${desc}` : desc;
  }

  return {
    prompt: assembled.trim(),
    negativePromptExtra: cleanNeg(input.negative_prompt),
    usedStructured: true,
    resolvedAliases,
    warnings,
  };
}
