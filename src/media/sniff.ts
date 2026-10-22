/**
 * Content-based media type detection (magic numbers).
 *
 * Whether something is an image/video/audio file, and which one, is decided from
 * its BYTES, then from a server-declared Content-Type, and only as a last resort
 * from a path or URL extension. Extensions are unreliable for remote media: CDN
 * URLs routinely carry no extension (`/media/<id>?format=jpg&name=orig`), a
 * size suffix after it (`<id>.jpg:orig`), or one that lies about the content.
 *
 * Every helper here is pure and synchronous except {@link sniffFile}, which reads
 * only the first {@link MEDIA_SNIFF_BYTES} bytes of a file.
 */
import { open } from "node:fs/promises";

export type MediaKind = "image" | "video" | "audio";

export interface SniffedMedia {
  /** Canonical MIME type of the detected format, e.g. `image/jpeg`. */
  mimeType: string;
  kind: MediaKind;
}

/**
 * Bytes of a body/file that {@link sniffMedia} needs to see. Binary formats are
 * identified in the first 12–64 bytes; the larger window lets an SVG with an
 * XML prolog, DOCTYPE and comments still be recognized.
 */
export const MEDIA_SNIFF_BYTES = 4096;

function ascii(buf: Buffer, start: number, end: number): string {
  return buf.subarray(start, Math.min(end, buf.length)).toString("latin1");
}

/** ISO-BMFF (`ftyp` box) brand → format. */
function sniffIsoBmff(buf: Buffer): SniffedMedia | null {
  if (buf.length < 12 || ascii(buf, 4, 8) !== "ftyp") return null;
  const brand = ascii(buf, 8, 12);
  if (brand === "avif" || brand === "avis") return { mimeType: "image/avif", kind: "image" };
  if (["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"].includes(brand)) {
    return { mimeType: "image/heic", kind: "image" };
  }
  if (brand === "M4A " || brand === "M4B " || brand === "M4P ") return { mimeType: "audio/mp4", kind: "audio" };
  if (brand === "qt  ") return { mimeType: "video/quicktime", kind: "video" };
  return { mimeType: "video/mp4", kind: "video" };
}

/**
 * Recognize an SVG document. Tolerates a UTF-8 BOM, leading whitespace, an XML
 * prolog, a DOCTYPE and comments before the root element; an HTML page that
 * merely contains an inline `<svg>` is NOT an SVG (its root is `<html>`).
 */
function sniffSvg(buf: Buffer): boolean {
  let i = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) i = 3;
  while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i++;
  if (i >= buf.length || buf[i] !== 0x3c /* '<' */) return false;
  const head = ascii(buf, i, i + MEDIA_SNIFF_BYTES).toLowerCase();
  if (head.startsWith("<svg")) return true;
  if (!head.startsWith("<?xml") && !head.startsWith("<!doctype svg") && !head.startsWith("<!--")) return false;
  const svgAt = head.indexOf("<svg");
  if (svgAt < 0) return false;
  const htmlAt = head.indexOf("<html");
  return htmlAt < 0 || htmlAt > svgAt;
}

/**
 * Identify an image/video/audio format from the leading bytes of a file or
 * response body. Returns `null` when the bytes are not a recognized media
 * format (HTML, JSON, text, PDF, archives, truncated input, …).
 */
export function sniffMedia(buf: Buffer): SniffedMedia | null {
  if (buf.length < 2) return null;
  // --- images ---
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: "image/jpeg", kind: "image" };
  }
  if (buf.length >= 8 && buf[0] === 0x89 && ascii(buf, 1, 4) === "PNG" && buf[4] === 0x0d && buf[5] === 0x0a) {
    return { mimeType: "image/png", kind: "image" };
  }
  if (buf.length >= 6 && ascii(buf, 0, 4) === "GIF8" && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) {
    return { mimeType: "image/gif", kind: "image" };
  }
  if (buf.length >= 12 && ascii(buf, 0, 4) === "RIFF") {
    const form = ascii(buf, 8, 12);
    if (form === "WEBP") return { mimeType: "image/webp", kind: "image" };
    if (form === "AVI ") return { mimeType: "video/x-msvideo", kind: "video" };
    if (form === "WAVE") return { mimeType: "audio/wav", kind: "audio" };
    return null;
  }
  if (buf.length >= 14 && buf[0] === 0x42 && buf[1] === 0x4d && buf.readUInt32LE(2) >= 14 && buf.readUInt16LE(6) === 0) {
    return { mimeType: "image/bmp", kind: "image" };
  }
  if (buf.length >= 4 && ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))) {
    return { mimeType: "image/tiff", kind: "image" };
  }
  const iso = sniffIsoBmff(buf);
  if (iso) return iso;
  // --- video ---
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const head = ascii(buf, 0, 64);
    return { mimeType: head.includes("webm") ? "video/webm" : "video/x-matroska", kind: "video" };
  }
  // --- audio ---
  if (buf.length >= 4 && ascii(buf, 0, 4) === "OggS") {
    const head = ascii(buf, 0, 128);
    if (head.includes("theora")) return { mimeType: "video/ogg", kind: "video" };
    return { mimeType: "audio/ogg", kind: "audio" };
  }
  if (buf.length >= 4 && ascii(buf, 0, 4) === "fLaC") return { mimeType: "audio/flac", kind: "audio" };
  if (buf.length >= 3 && ascii(buf, 0, 3) === "ID3") return { mimeType: "audio/mpeg", kind: "audio" };
  if (buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return { mimeType: "audio/aac", kind: "audio" }; // ADTS
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0) {
    return { mimeType: "audio/mpeg", kind: "audio" }; // MPEG audio frame sync (layer bits non-zero)
  }
  // --- text-based image ---
  if (sniffSvg(buf)) return { mimeType: "image/svg+xml", kind: "image" };
  return null;
}

/** {@link sniffMedia} narrowed to images; the MIME type, or `null`. */
export function sniffImageMime(buf: Buffer): string | null {
  const sniffed = sniffMedia(buf);
  return sniffed?.kind === "image" ? sniffed.mimeType : null;
}

/** Read the first {@link MEDIA_SNIFF_BYTES} bytes of a file and sniff them. */
export async function readFileHead(filePath: string, bytes = MEDIA_SNIFF_BYTES): Promise<Buffer> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Sniff a file on disk; `null` when unreadable or not a recognized media format. */
export async function sniffFile(filePath: string): Promise<SniffedMedia | null> {
  try {
    return sniffMedia(await readFileHead(filePath));
  } catch {
    return null;
  }
}

/** The bare, lowercased MIME type of a Content-Type header value (`undefined` when absent/empty). */
export function bareMime(contentType: string | null | undefined): string | undefined {
  const mime = contentType?.split(";")[0]?.trim().toLowerCase();
  return mime ? mime : undefined;
}

/** Media kind declared by a MIME type / Content-Type header, or `null`. */
export function mediaKindFromMime(contentType: string | null | undefined): MediaKind | null {
  const mime = bareMime(contentType);
  if (!mime) return null;
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return null;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg", png: "image/png", apng: "image/png",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml",
  avif: "image/avif", heic: "image/heic", heif: "image/heic", tif: "image/tiff", tiff: "image/tiff",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mkv: "video/x-matroska", avi: "video/x-msvideo",
  mp3: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/opus", wav: "audio/wav",
  flac: "audio/flac", aac: "audio/aac", m4a: "audio/mp4", wma: "audio/x-ms-wma",
};

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
  "image/bmp": ".bmp", "image/svg+xml": ".svg", "image/avif": ".avif", "image/heic": ".heic",
  "image/tiff": ".tiff",
  "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
  "video/x-matroska": ".mkv", "video/x-msvideo": ".avi", "video/ogg": ".ogv",
  "audio/mpeg": ".mp3", "audio/ogg": ".ogg", "audio/opus": ".opus", "audio/wav": ".wav",
  "audio/flac": ".flac", "audio/aac": ".aac", "audio/mp4": ".m4a",
};

/**
 * The extension (lowercase, no dot) of a workspace path or URL, for use as a
 * LAST-RESORT type hint only. Query string and fragment are ignored, and so is
 * an X/Twitter-style size suffix (`photo.jpg:orig`, `photo.png:large`). For a
 * URL with no path extension, a `format=` query parameter (`?format=jpg`) is
 * used, which is how several image CDNs spell the type.
 */
export function extensionHint(pathOrUrl: string): string | undefined {
  let pathname = pathOrUrl;
  let format: string | null = null;
  if (/^https?:\/\//i.test(pathOrUrl)) {
    try {
      const url = new URL(pathOrUrl);
      pathname = url.pathname;
      format = url.searchParams.get("format");
    } catch {
      pathname = pathOrUrl.split(/[?#]/)[0];
    }
  }
  const base = pathname.split("/").pop() ?? "";
  const match = /\.([a-z0-9]{2,5})(?::[a-z0-9_]+)?$/i.exec(base);
  if (match) return match[1].toLowerCase();
  if (format && /^[a-z0-9]{2,5}$/i.test(format)) return format.toLowerCase();
  return undefined;
}

/** MIME type suggested by a path/URL extension ({@link extensionHint}); a hint, never proof. */
export function mimeFromExtensionHint(pathOrUrl: string): string | undefined {
  const ext = extensionHint(pathOrUrl);
  return ext ? MIME_BY_EXTENSION[ext] : undefined;
}

/** Canonical file extension (with dot) for a media MIME type, or `undefined`. */
export function extensionForMime(contentType: string | null | undefined): string | undefined {
  const mime = bareMime(contentType);
  return mime ? EXTENSION_BY_MIME[mime] : undefined;
}

/**
 * Resolve the media type of content whose leading bytes are `head`: the bytes
 * win, then a media Content-Type, then (only when `hintSource` is given) the
 * extension hint. `null` = not media by any signal.
 */
export function resolveMediaType(
  head: Buffer,
  contentType?: string | null,
  hintSource?: string,
): SniffedMedia | null {
  const sniffed = sniffMedia(head);
  if (sniffed) return sniffed;
  const declared = bareMime(contentType);
  const declaredKind = mediaKindFromMime(declared);
  if (declared && declaredKind) return { mimeType: declared, kind: declaredKind };
  // The extension is consulted only for an opaque binary body the sniffer does
  // not know (say, WMA served as octet-stream), never to promote text, markup,
  // JSON or a PDF to "media" because of its name.
  if (
    hintSource &&
    (!declared || declared === "application/octet-stream" || declared === "binary/octet-stream") &&
    looksLikeOpaqueBinary(head)
  ) {
    const hinted = mimeFromExtensionHint(hintSource);
    const hintedKind = mediaKindFromMime(hinted);
    if (hinted && hintedKind) return { mimeType: hinted, kind: hintedKind };
  }
  return null;
}

/** True when the sample is (nearly) all printable text: UTF-8/ASCII with tabs and newlines. */
function isMostlyText(head: Buffer): boolean {
  const sample = head.subarray(0, 512);
  if (sample.length === 0) return false;
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) control++;
  }
  return control / sample.length < 0.02;
}

/** Non-empty, not text, not a PDF: the only content an extension hint may vouch for. */
function looksLikeOpaqueBinary(head: Buffer): boolean {
  return head.length > 0 && !isMostlyText(head) && ascii(head, 0, 5) !== "%PDF-";
}

/**
 * A short human description of non-media content, for actionable errors
 * ("…returned an HTML page (text/html), not an image").
 */
export function describeContent(head: Buffer, contentType?: string | null): string {
  const declared = bareMime(contentType);
  const text = ascii(head, 0, 512).replace(/^﻿/, "").trimStart().toLowerCase();
  let what: string;
  if (text.startsWith("<!doctype html") || text.startsWith("<html") || (declared?.includes("html") ?? false)) {
    what = "an HTML page";
  } else if (ascii(head, 0, 5) === "%PDF-") {
    what = "a PDF document";
  } else if (text.startsWith("{") || text.startsWith("[") || (declared?.includes("json") ?? false)) {
    what = "JSON data";
  } else if (text.startsWith("<")) {
    what = "an XML/markup document";
  } else if (head.length === 0) {
    what = "an empty body";
  } else if (declared?.startsWith("text/") || isMostlyText(head)) {
    what = "text";
  } else {
    what = "an unrecognized file format";
  }
  return declared ? `${what} (${declared})` : what;
}

/** Thrown when content expected to be media turns out not to be. */
export class NotMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotMediaError";
  }
}

/**
 * Build a {@link FetchClient} head inspector (`FetchOptions.inspectHead`) that
 * aborts a download as soon as its leading bytes show it is not one of `kinds`,
 * so a web page behind a "media" URL costs one small read, not a full download.
 * Content whose bytes are unrecognized but whose Content-Type declares an
 * accepted kind is let through (formats the sniffer does not know), and so is a
 * generic `application/octet-stream` body whose `hintSource` (the URL) carries a
 * media extension.
 */
export function requireMediaHead(
  kinds: readonly MediaKind[],
  label = "URL",
  hintSource?: string,
): (head: Buffer, contentType: string | undefined) => void {
  return (head, contentType) => {
    const resolved = resolveMediaType(head, contentType, hintSource);
    if (resolved && kinds.includes(resolved.kind)) return;
    const wanted = kinds.length === 1 ? `${kinds[0] === "video" ? "a" : "an"} ${kinds[0]}` : `media (${kinds.join("/")})`;
    const got = resolved ? `${resolved.kind} (${resolved.mimeType})` : describeContent(head, contentType);
    throw new NotMediaError(`${label} returned ${got}, not ${wanted}`);
  };
}
