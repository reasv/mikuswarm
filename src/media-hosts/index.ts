/**
 * Media hosts (ARCHITECTURE.md §6d "Hosted attachments"): named places an
 * outbound attachment can be published to as a public URL, for chat platforms
 * with no native file upload. Configured under `[media_hosts.<name>]`; a provider
 * opts in by naming one (`[irc].media_host`). Default off: no block, no host.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { copyFile, chmod, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { MediaHostConfig } from "../config/schema.js";

export type MediaKind = "image" | "video" | "audio" | "file";

export interface MediaHostUpload {
  /** The resolved file to publish (send_message's resolveMedia output). */
  localPath: string;
  /** Name shown in errors; never part of the public URL. */
  filename?: string;
  mimeType: string;
  mediaType: MediaKind;
  sizeBytes?: number;
}

export interface HostedMedia {
  /** Public URL to put in the message. */
  url: string;
  /** Stored size in bytes. */
  bytes: number;
  mimeType: string;
}

export interface MediaHost {
  /** The `[media_hosts.<name>]` key. */
  readonly name: string;
  readonly maxBytes: number;
  /** Kinds this host stores. */
  readonly types: readonly MediaKind[];
  accepts(mimeType: string, mediaType: MediaKind): boolean;
  /** Publishes the file; throws an Error whose message says why it could not. */
  upload(file: MediaHostUpload): Promise<HostedMedia>;
}

export const DEFAULT_MEDIA_HOST_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MEDIA_HOST_TYPES: readonly MediaKind[] = ["image", "video", "audio"];

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Generated names: 22 base62 characters (~131 bits) plus `.<ext>`. */
export const GENERATED_NAME_RE = /^[0-9A-Za-z]{22}\.[a-z0-9]{1,8}$/;

/** 22 random base62 characters (rejection-sampled, so unbiased). */
export function randomBase62Name(length = 22): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      // 248 = 4 × 62: bytes at or above it would bias the low digits.
      if (byte < 248) out += BASE62[byte % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/pjpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/heic": "heic",
  "image/heif": "heif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/flac": "flac",
  "audio/webm": "weba",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "application/zip": "zip",
};

/**
 * Extension for a stored file: from the MIME type when known, else a short
 * alphanumeric extension of the original filename, else `bin`.
 */
export function extensionFor(mimeType: string, filename?: string): string {
  const fromMime = MIME_EXTENSIONS[mimeType.split(";")[0]!.trim().toLowerCase()];
  if (fromMime) return fromMime;
  const fromName = filename ? path.extname(filename).slice(1).toLowerCase() : "";
  if (/^[a-z0-9]{1,8}$/.test(fromName)) return fromName;
  return "bin";
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n % (1024 * 1024) === 0 ? 0 : 1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KiB`;
  return `${n} bytes`;
}

/**
 * `directory` backend: writes into a local directory that the operator serves
 * at `base_url` with any static web server.
 */
export class DirectoryMediaHost implements MediaHost {
  readonly maxBytes: number;
  readonly types: readonly MediaKind[];
  readonly dir: string;
  readonly baseUrl: string;

  constructor(
    readonly name: string,
    options: { path: string; baseUrl: string; maxBytes?: number; types?: readonly MediaKind[] },
  ) {
    this.dir = path.resolve(options.path);
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.maxBytes = options.maxBytes ?? DEFAULT_MEDIA_HOST_MAX_BYTES;
    this.types = options.types ?? DEFAULT_MEDIA_HOST_TYPES;
  }

  /**
   * Startup check: create the directory when missing and probe that it is
   * writable (write and delete a file). Throws an error naming the host.
   */
  probe(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o755 });
      const probePath = path.join(this.dir, `.probe-${randomBytes(6).toString("hex")}`);
      writeFileSync(probePath, "");
      unlinkSync(probePath);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`[media_hosts.${this.name}]: directory ${this.dir} is not writable: ${reason}`);
    }
  }

  accepts(mimeType: string, mediaType: MediaKind): boolean {
    // SVG can carry script; never publish it, whatever `types` says.
    if (/^image\/svg/i.test(mimeType)) return false;
    return this.types.includes(mediaType);
  }

  async upload(file: MediaHostUpload): Promise<HostedMedia> {
    if (!this.accepts(file.mimeType, file.mediaType)) {
      throw new Error(
        `${file.mimeType || file.mediaType} files are not accepted by this media host (it accepts: ${this.types.join(", ")}; never SVG)`,
      );
    }
    const size = (await stat(file.localPath)).size;
    if (size > this.maxBytes) {
      throw new Error(`file is ${formatBytes(size)}, over this media host's ${formatBytes(this.maxBytes)} limit`);
    }

    const name = `${randomBase62Name()}.${extensionFor(file.mimeType, file.filename)}`;
    const finalPath = path.join(this.dir, name);
    const tempPath = path.join(this.dir, `.tmp-${randomBytes(8).toString("hex")}`);
    try {
      await copyFile(file.localPath, tempPath);
      await chmod(tempPath, 0o644);
      const handle = await open(tempPath, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Same-directory rename: the web server never sees a partial file.
      await rename(tempPath, finalPath);
    } catch (err) {
      await unlink(tempPath).catch(() => {});
      throw err;
    }
    return { url: `${this.baseUrl}/${name}`, bytes: size, mimeType: file.mimeType };
  }
}

/**
 * Builds every `[media_hosts.*]` instance and probes it. Throws on the first
 * host whose directory cannot be written.
 */
export function createMediaHosts(config: Record<string, MediaHostConfig> | undefined): Map<string, MediaHost> {
  const hosts = new Map<string, MediaHost>();
  for (const [name, block] of Object.entries(config ?? {})) {
    const host = new DirectoryMediaHost(name, {
      path: block.path,
      baseUrl: block.base_url,
      maxBytes: block.max_bytes,
      types: block.types,
    });
    host.probe();
    hosts.set(name, host);
  }
  return hosts;
}
