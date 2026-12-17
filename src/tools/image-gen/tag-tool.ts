import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import {
  formatTagForModel,
  isLowCoverage,
  type BooruTagIndex,
  type TagCategory,
  type TagFormat,
} from "./tag-index.js";

const TAG_CATEGORIES = ["character", "artist", "copyright", "general", "meta"] as const;
const TAG_FORMATS = ["anima", "novelai", "booru"] as const;

export interface ImageTagsToolConfig {
  toolName?: string;
  defaultFormat?: TagFormat;
}

interface SingleTagQuery {
  q: string;
  category?: TagCategory;
  limit?: number;
  anima_artists_only?: boolean;
}

interface ImageTagsParams {
  queries?: SingleTagQuery[];
  format?: TagFormat;
}

function formatPostCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/**
 * Local batch booru tag lookup tool (`image_tags`). Resolves 1–12 character,
 * artist, series/copyright, or general tag queries in a single sub-5ms call
 * against the local SQLite FTS5 tag index (Gelbooru + Danbooru + optional
 * model-specific artist snapshot), returning exact formatted tags, post counts,
 * alias resolutions, and coverage notes.
 */
export function createImageTagsTool(
  tagIndex: BooruTagIndex,
  cfg: ImageTagsToolConfig = {},
): AgentTool {
  const toolName = cfg.toolName ?? "image_tags";
  const defaultFormat: TagFormat = cfg.defaultFormat ?? "anima";

  const queryItemSchema = Type.Object(
    {
      q: Type.String({
        minLength: 1,
        maxLength: 120,
        description: "Tag search query (name, partial name, or alias — e.g. 'mordred', 'askzy', 'fate grand order', 'floating hair').",
      }),
      category: Type.Optional(
        Type.Unsafe<TagCategory>({
          type: "string",
          enum: [...TAG_CATEGORIES],
          description: "Optional category filter: 'character', 'artist', 'copyright', 'general', or 'meta'.",
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 15,
          description: "Max candidate tags to return for this query (default 5).",
        }),
      ),
      anima_artists_only: Type.Optional(
        Type.Boolean({
          description: "When searching artists for Anima, restrict results to the Anima 2B known artist index.",
        }),
      ),
    },
    { additionalProperties: false },
  );

  const parameters = Type.Object(
    {
      queries: Type.Array(queryItemSchema, {
        minItems: 1,
        maxItems: 12,
        description: "Batch of 1–12 tag queries to resolve in one call.",
      }),
      format: Type.Optional(
        Type.Unsafe<TagFormat>({
          type: "string",
          enum: [...TAG_FORMATS],
          description: `Output tag formatting: 'anima' (Gelbooru-preferred, spaces, escaped parens, @artist), 'novelai' (Danbooru-preferred, artist: prefix), or 'booru' (raw underscored). Default '${defaultFormat}'.`,
        }),
      ),
    },
    { additionalProperties: false },
  );

  return {
    name: toolName,
    label: "Look up anime image tags",
    description:
      "Batch-lookup exact character, series/copyright, artist, and general booru tags from the local offline tag index (instant, no rate limits). " +
      "Resolves aliases, returns post counts and model artist coverage, and formats tags ready for tag-based image generation tools.",
    parameters,
    execute: async (_toolCallId, rawParams) => {
      const params = rawParams as ImageTagsParams;
      const queries = Array.isArray(params.queries) ? params.queries : [];
      if (queries.length === 0) {
        return {
          content: [{ type: "text" as const, text: "Error: image_tags requires at least one query in 'queries'." }],
          details: { error: "empty queries" },
        };
      }
      const format: TagFormat = params.format ?? defaultFormat;
      const lines: string[] = [`## Tag lookup (format: \`${format}\`)`];
      const detailsResults: Array<{
        query: string;
        category?: TagCategory;
        matches: Array<{
          formatted: string;
          canonical: string;
          display: string;
          category: TagCategory;
          postCount: number;
          animaArtist: boolean;
          animaRank: number;
          matchedViaAlias?: string;
        }>;
      }> = [];

      for (const item of queries.slice(0, 12)) {
        const q = item.q?.trim();
        if (!q) continue;
        const limit = item.limit ?? 5;
        const matches = tagIndex.lookup(q, {
          category: item.category,
          format,
          limit,
          animaArtistsOnly: item.anima_artists_only,
        });
        const catSuffix = item.category ? ` [${item.category}]` : "";
        lines.push("", `### "${q}"${catSuffix}`);
        if (matches.length === 0) {
          lines.push("- *(no matching tags found — describe this element visually in natural language)*");
          detailsResults.push({ query: q, category: item.category, matches: [] });
          continue;
        }
        const detailMatches = [];
        for (const m of matches) {
          const formatted = formatTagForModel(m, format);
          const badges: string[] = [m.category, `${formatPostCount(m.postCount)} posts`];
          if (format === "anima" && m.category === "artist") {
            badges.push(m.animaArtist ? (m.animaRank > 0 ? `anima ✓ #${m.animaRank}` : "anima ✓") : "not in anima 59k");
          }
          if (m.matchedViaAlias) {
            badges.push(`alias of "${m.matchedViaAlias}"`);
          }
          if (isLowCoverage(m, format)) {
            badges.push("low coverage — describe visually too");
          }
          lines.push(`- \`${formatted}\` — canonical: \`${m.display}\` (${badges.join(", ")})`);
          detailMatches.push({
            formatted,
            canonical: m.name,
            display: m.display,
            category: m.category,
            postCount: m.postCount,
            animaArtist: m.animaArtist,
            animaRank: m.animaRank,
            ...(m.matchedViaAlias ? { matchedViaAlias: m.matchedViaAlias } : {}),
          });
        }
        detailsResults.push({ query: q, category: item.category, matches: detailMatches });
      }

      if (format === "anima") {
        lines.push(
          "",
          "_Tip: when using structured Anima prompt fields (`characters`, `series`, `artists`, `tags`), pass the plain `canonical` names — the tool automatically adds `@`, orders sections, and escapes parentheses for ComfyUI._",
        );
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { format, results: detailsResults },
      };
    },
  };
}
