import Database from "better-sqlite3";

export type TagCategory = "general" | "artist" | "copyright" | "character" | "meta";
export type TagFormat = "anima" | "novelai" | "booru";

export interface TagEntry {
  name: string;
  display: string;
  category: TagCategory;
  gelbooruCount: number;
  danbooruCount: number;
  postCount: number;
  source: string;
  animaArtist: boolean;
  animaRank: number;
  matchedViaAlias?: string;
}

export interface TagLookupOptions {
  category?: TagCategory;
  format?: TagFormat;
  limit?: number;
  animaArtistsOnly?: boolean;
}

export interface TagResolveOutcome {
  matched: boolean;
  tag?: TagEntry;
  formatted?: string;
  resolvedFromAlias?: string;
  lowCoverage?: boolean;
  suggestions: TagEntry[];
}

interface RawTagRow {
  name: string;
  display: string;
  category: string;
  gelbooru_count: number;
  danbooru_count: number;
  post_count: number;
  source: string;
  anima_artist: number;
  anima_rank?: number;
}

const VALID_CATEGORIES = new Set<string>(["general", "artist", "copyright", "character", "meta"]);
const SINK_TAGS = new Set<string>(["bad_tag"]);
const MAX_QUERY_CHARS = 120;
const MAX_FTS_TOKENS = 8;

/** Normalize a raw user/agent tag string to canonical underscored lowercase form. */
export function normalizeBooruTag(raw: string): string {
  return raw
    .slice(0, MAX_QUERY_CHARS)
    .trim()
    .replace(/^@+/, "")
    .replace(/^artist\s*:\s*/i, "")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .toLowerCase()
    .replace(/\s+/g, "_");
}

/** Escape literal parentheses for ComfyUI CLIPTextEncode without double-escaping. */
export function escapeComfyParens(text: string): string {
  return text.replace(/(?<!\\)\(/g, "\\(").replace(/(?<!\\)\)/g, "\\)");
}

/**
 * Parse a balanced outer ComfyUI attention-weight wrapper `(inner:1.5)`.
 * Verifies that the opening `(` at index 0 closes ONLY at the final character,
 * so comma-separated pairs like `(a:1.5), (b:1.3)` are never greedily merged.
 */
export function splitOuterComfyWeight(raw: string): { inner: string; weight: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return undefined;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length) {
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0 && i < trimmed.length - 1) return undefined;
      if (depth < 0) return undefined;
    }
  }
  if (depth !== 0) return undefined;
  const body = trimmed.slice(1, -1);
  const m = /^(.+):(\s*\d+(?:\.\d+)?)$/.exec(body);
  if (!m) return undefined;
  return { inner: m[1]!.trim(), weight: m[2]!.trim() };
}

/**
 * Format a single tag token for ComfyUI CLIPTextEncode:
 *  - Preserves balanced outer attention weights like `(tag name:1.8)` while escaping
 *    any literal parentheses inside the weighted body (`(mordred (fate):1.5)` -> `(mordred \(fate\):1.5)`).
 *  - Otherwise escapes all literal parentheses (`mordred (fate)` -> `mordred \(fate\)`).
 */
export function formatComfyWeightedToken(raw: string): string {
  const trimmed = raw.trim();
  const weighted = splitOuterComfyWeight(trimmed);
  if (weighted) {
    return `(${escapeComfyParens(weighted.inner)}:${weighted.weight})`;
  }
  return escapeComfyParens(trimmed);
}

/** Format a canonical tag entry for a specific target image model. */
export function formatTagForModel(
  tag: Pick<TagEntry, "name" | "display" | "category">,
  format: TagFormat,
): string {
  if (format === "booru") {
    return tag.name;
  }
  if (format === "novelai") {
    const base = tag.display;
    return tag.category === "artist" ? `artist:${base}` : base;
  }
  // format === "anima" (Gelbooru/Danbooru space-separated + ComfyUI escaped parens + @artist)
  const escaped = escapeComfyParens(tag.display);
  return tag.category === "artist" ? `@${escaped}` : escaped;
}

function rowToEntry(row: RawTagRow, matchedViaAlias?: string): TagEntry {
  const cat = VALID_CATEGORIES.has(row.category) ? (row.category as TagCategory) : "general";
  return {
    name: row.name,
    display: row.display,
    category: cat,
    gelbooruCount: row.gelbooru_count ?? 0,
    danbooruCount: row.danbooru_count ?? 0,
    postCount: row.post_count ?? 0,
    source: row.source ?? "unknown",
    animaArtist: Boolean(row.anima_artist),
    animaRank: row.anima_rank ?? 0,
    ...(matchedViaAlias ? { matchedViaAlias } : {}),
  };
}

/** Tokenize a query string into safe FTS5 terms (no FTS5 operator injection, bounded count). */
function tokenizeForFts(query: string): string[] {
  const cleaned = query
    .slice(0, MAX_QUERY_CHARS)
    .trim()
    .replace(/^@+/, "")
    .replace(/^artist\s*:\s*/i, "")
    .replace(/\\\(/g, " ")
    .replace(/\\\)/g, " ")
    .toLowerCase()
    .replace(/[_\(\)\[\]\{\}"'^~*:,;!?]+/g, " ")
    .trim();
  if (!cleaned) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of cleaned.split(/\s+/)) {
    const t = part.replace(/^[-/]+|[-/]+$/g, "");
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_FTS_TOKENS) break;
  }
  return out;
}

function ftsPhraseToken(term: string, prefix = true): string {
  const escaped = term.replace(/"/g, '""');
  return prefix ? `"${escaped}"*` : `"${escaped}"`;
}

/**
 * Read-only SQLite FTS5 booru tag index for fast local tag lookup and alias
 * resolution across Gelbooru, Danbooru, and optional model-specific artist lists.
 */
export class BooruTagIndex {
  private readonly db: Database.Database;
  private readonly hasAnimaRank: boolean;
  private readonly selectCols: string;

  constructor(db: Database.Database) {
    this.db = db;
    const cols = db.prepare("PRAGMA table_info(tags)").all() as Array<{ name: string }>;
    if (cols.length === 0) {
      throw new Error("SQLite tag index is missing required 'tags' table.");
    }
    this.hasAnimaRank = cols.some((c) => c.name === "anima_rank");
    this.selectCols = this.hasAnimaRank
      ? "t.name, t.display, t.category, t.gelbooru_count, t.danbooru_count, t.post_count, t.source, t.anima_artist, t.anima_rank"
      : "t.name, t.display, t.category, t.gelbooru_count, t.danbooru_count, t.post_count, t.source, t.anima_artist, 0 AS anima_rank";
  }

  static openReadOnly(dbPath: string): BooruTagIndex {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    return new BooruTagIndex(db);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore close errors */
    }
  }

  getMeta(): Record<string, string> {
    try {
      const rows = this.db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    } catch {
      return {};
    }
  }

  /**
   * Look up candidate tags matching `rawQuery` (ranked exact -> alias -> prefix -> FTS5).
   * Sub-5ms locally; supports Gelbooru-preferred resolution for `anima` and
   * Danbooru-preferred resolution for `novelai`.
   */
  lookup(rawQuery: string, opts: TagLookupOptions = {}): TagEntry[] {
    const limit = Math.max(1, Math.min(20, opts.limit ?? 8));
    const format: TagFormat = opts.format ?? "anima";
    const category = opts.category;
    const animaOnly = Boolean(opts.animaArtistsOnly);
    const preferredSource = format === "anima" ? "gelbooru" : "danbooru";
    const norm = normalizeBooruTag(rawQuery);
    if (!norm) return [];
    const disp = norm.replace(/_/g, " ");

    const seen = new Set<string>();
    const results: TagEntry[] = [];
    const pushIfAllowed = (entry: TagEntry | undefined) => {
      if (!entry) return;
      if (category && entry.category !== category) return;
      if (animaOnly && !entry.animaArtist) return;
      if (seen.has(entry.name)) return;
      seen.add(entry.name);
      results.push(entry);
    };

    // 1. Exact canonical match (plus taxonomy-preferred alias redirect, e.g. Danbooru -> Gelbooru for Anima)
    const exact = this.findByName(norm);
    if (exact) {
      const redirected = this.findTaxonomyRedirect(exact.name, preferredSource);
      if (redirected) {
        pushIfAllowed(redirected);
      }
      pushIfAllowed(exact);
    }

    // 2. Exact alias matches (prefer target taxonomy first)
    const aliasRows = this.findAliases(norm, disp, preferredSource);
    for (const a of aliasRows) {
      pushIfAllowed(a);
      if (results.length >= limit) return results;
    }

    // 3. Direct prefix match on display name (skip 1-char prefixes to avoid wide scans)
    if (results.length < limit && disp.length >= 2) {
      const prefixRows = this.queryPrefix(disp, category, animaOnly, format, limit * 2);
      for (const r of prefixRows) {
        pushIfAllowed(r);
        if (results.length >= limit) return results;
      }
    }

    // 4. FTS5 token search (AND all tokens first; fall back to OR only when zero matches found)
    const tokens = tokenizeForFts(rawQuery);
    if (results.length < limit && tokens.length > 0) {
      const andExpr = tokens.map((t) => ftsPhraseToken(t, true)).join(" AND ");
      for (const r of this.queryFts(andExpr, category, animaOnly, format, limit * 3)) {
        pushIfAllowed(r);
        if (results.length >= limit) return results;
      }
      if (results.length === 0 && tokens.length > 1) {
        // Fallback when no exact/prefix/AND match exists (e.g. "mordred pendragon" -> "mordred (fate)").
        // Drop 1-char tokens from OR expansion to prevent scanning tens of thousands of rows.
        const orTokens = tokens.filter((t) => t.length >= 2).slice(0, 4);
        if (orTokens.length > 0) {
          const orExpr = orTokens.map((t) => ftsPhraseToken(t, true)).join(" OR ");
          for (const r of this.queryFts(orExpr, category, animaOnly, format, limit * 3)) {
            pushIfAllowed(r);
            if (results.length >= limit) return results;
          }
        }
      }
    }

    return results.slice(0, limit);
  }

  /**
   * Resolve a tag string strictly against exact canonical names or exact aliases.
   * Used during structured prompt assembly so known aliases auto-resolve cleanly
   * while unknown/typo'd tags still surface top suggestions without guessing blindly.
   */
  resolveExactOrAlias(
    raw: string,
    opts: { category?: TagCategory; format?: TagFormat } = {},
  ): TagResolveOutcome {
    const format: TagFormat = opts.format ?? "anima";
    const category = opts.category;
    const preferredSource = format === "anima" ? "gelbooru" : "danbooru";
    const norm = normalizeBooruTag(raw);
    if (!norm) return { matched: false, suggestions: [] };
    const disp = norm.replace(/_/g, " ");

    // 1. Exact canonical match (with optional taxonomy redirect)
    const exact = this.findByName(norm);
    if (exact && (!category || exact.category === category)) {
      const redirected = this.findTaxonomyRedirect(exact.name, preferredSource);
      const chosen = redirected && (!category || redirected.category === category) ? redirected : exact;
      return {
        matched: true,
        tag: chosen,
        formatted: formatTagForModel(chosen, format),
        resolvedFromAlias: chosen.name !== exact.name ? exact.display : undefined,
        lowCoverage: isLowCoverage(chosen, format),
        suggestions: [],
      };
    }

    // 2. Exact alias match
    const aliases = this.findAliases(norm, disp, preferredSource).filter(
      (e) => !category || e.category === category,
    );
    if (aliases.length > 0) {
      const best = aliases[0]!;
      return {
        matched: true,
        tag: best,
        formatted: formatTagForModel(best, format),
        resolvedFromAlias: disp,
        lowCoverage: isLowCoverage(best, format),
        suggestions: [],
      };
    }

    // 3. Unmatched — fetch top fuzzy suggestions to help the caller recover
    const suggestions = this.lookup(raw, { category, format, limit: 3 });
    return { matched: false, suggestions };
  }

  private findByName(name: string): TagEntry | undefined {
    const row = this.db
      .prepare(`SELECT ${this.selectCols} FROM tags t WHERE t.name = ? LIMIT 1`)
      .get(name) as RawTagRow | undefined;
    return row ? rowToEntry(row) : undefined;
  }

  private findTaxonomyRedirect(name: string, preferredSource: "gelbooru" | "danbooru"): TagEntry | undefined {
    const row = this.db
      .prepare(
        `SELECT ${this.selectCols}
         FROM aliases a
         JOIN tags t ON t.name = a.target_name
         WHERE a.alias = ? AND a.source = ?
         LIMIT 1`,
      )
      .get(name, preferredSource) as RawTagRow | undefined;
    if (!row || row.name === name || SINK_TAGS.has(row.name)) return undefined;
    if (preferredSource === "gelbooru" && row.gelbooru_count <= 0) return undefined;
    if (preferredSource === "danbooru" && row.danbooru_count <= 0) return undefined;
    return rowToEntry(row, name.replace(/_/g, " "));
  }

  private findAliases(
    norm: string,
    disp: string,
    preferredSource: "gelbooru" | "danbooru",
  ): TagEntry[] {
    const rows = this.db
      .prepare(
        `SELECT ${this.selectCols}, a.alias_display AS matched_alias
         FROM aliases a
         JOIN tags t ON t.name = a.target_name
         WHERE a.alias = ? OR a.alias_display = ?
         ORDER BY (a.source = ?) DESC, t.anima_artist DESC, t.post_count DESC
         LIMIT 8`,
      )
      .all(norm, disp, preferredSource) as Array<RawTagRow & { matched_alias: string }>;
    return rows.filter((r) => !SINK_TAGS.has(r.name)).map((r) => rowToEntry(r, r.matched_alias));
  }

  private orderByClause(category: TagCategory | undefined, animaOnly: boolean, format: TagFormat): string {
    if (format === "anima" && (category === "artist" || animaOnly)) {
      return this.hasAnimaRank
        ? "t.anima_artist DESC, (CASE WHEN t.anima_rank > 0 THEN t.anima_rank ELSE 9999999 END) ASC, t.post_count DESC"
        : "t.anima_artist DESC, t.post_count DESC";
    }
    return "t.post_count DESC";
  }

  private queryPrefix(
    disp: string,
    category: TagCategory | undefined,
    animaOnly: boolean,
    format: TagFormat,
    limit: number,
  ): TagEntry[] {
    const upper = disp + "\uffff";
    const where: string[] = ["t.display >= ? AND t.display < ?"];
    const params: unknown[] = [disp, upper];
    if (category) {
      where.push("t.category = ?");
      params.push(category);
    }
    if (animaOnly) {
      where.push("t.anima_artist = 1");
    }
    const orderBy = this.orderByClause(category, animaOnly, format);
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT ${this.selectCols} FROM tags t WHERE ${where.join(" AND ")} ORDER BY ${orderBy} LIMIT ?`)
      .all(...params) as RawTagRow[];
    return rows.map((r) => rowToEntry(r));
  }

  private queryFts(
    matchExpr: string,
    category: TagCategory | undefined,
    animaOnly: boolean,
    format: TagFormat,
    limit: number,
  ): TagEntry[] {
    try {
      const where: string[] = ["tags_fts MATCH ?"];
      const params: unknown[] = [matchExpr];
      if (category) {
        where.push("t.category = ?");
        params.push(category);
      }
      if (animaOnly) {
        where.push("t.anima_artist = 1");
      }
      const orderBy = this.orderByClause(category, animaOnly, format);
      params.push(limit);
      const rows = this.db
        .prepare(
          `SELECT ${this.selectCols}
           FROM tags_fts
           JOIN tags t ON t.id = tags_fts.rowid
           WHERE ${where.join(" AND ")}
           ORDER BY ${orderBy}
           LIMIT ?`,
        )
        .all(...params) as RawTagRow[];
      return rows.map((r) => rowToEntry(r));
    } catch {
      return [];
    }
  }
}

export function isLowCoverage(tag: TagEntry, format: TagFormat): boolean {
  if (tag.category === "artist" && format === "anima") {
    return !tag.animaArtist;
  }
  return tag.postCount < 50;
}
