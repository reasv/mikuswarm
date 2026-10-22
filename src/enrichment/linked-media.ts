import { mediaKindFromMime, mimeFromExtensionHint } from "../media/sniff.js";

const URL_REGEX = /https?:\/\/[^\s<>"{}|\\^`\[\]]+/gi;

const IMAGE_HOST_PATTERNS = [
  /^i\.imgur\.com\//,
  /^pbs\.twimg\.com\//,
  /^cdn\.discordapp\.com\/attachments\//,
  /^media\.discordapp\.net\/attachments\//,
];

/**
 * URLs in a message body that are worth downloading as linked media: a media
 * extension in the path (tolerating `:orig`-style suffixes), a `format=` query
 * hint (`?format=jpg`), or a known image host. This only picks CANDIDATES — the
 * download itself decides by the response's bytes (`processLinkedMedia` aborts a
 * non-media body after its first few KB), so a wrong guess costs one small read.
 */
export function extractLinkedMediaUrls(bodyText: string, excludeUrls?: Set<string>): string[] {
  const matches = bodyText.match(URL_REGEX);
  if (!matches) return [];

  const seen = new Set<string>();
  const results: string[] = [];

  for (const rawUrl of matches) {
    if (seen.has(rawUrl)) continue;
    seen.add(rawUrl);
    if (excludeUrls?.has(rawUrl)) continue;

    try {
      const parsed = new URL(rawUrl);
      if (mediaKindFromMime(mimeFromExtensionHint(rawUrl))) {
        results.push(rawUrl);
        continue;
      }

      const hostPath = parsed.host + parsed.pathname;
      if (IMAGE_HOST_PATTERNS.some((pattern) => pattern.test(hostPath))) {
        results.push(rawUrl);
      }
    } catch {
      // invalid URL, skip
    }
  }

  return results;
}
