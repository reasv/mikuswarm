import { inflateRawSync } from "node:zlib";

/** Maximum decompressed single image entry size we will extract (64 MiB). */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

export interface ZipExtractedImage {
  filename: string;
  buffer: Buffer;
}

/**
 * Pure-Node minimal ZIP extractor for image APIs that return single/multi-file
 * ZIP archives (e.g. NovelAI `/ai/generate-image`). Supports Stored (0) and
 * Deflate (8) compression methods, prefers Central Directory entries (handles
 * streaming ZIPs with data descriptors where local header sizes are 0), and
 * falls back to scanning Local File Headers when no EOCD record is found.
 */
export function extractFirstImageFromZip(
  zipBuffer: Buffer,
  maxBytes: number = MAX_ENTRY_BYTES,
): ZipExtractedImage {
  if (zipBuffer.byteLength < 22) {
    throw new Error("ZIP payload too small to be a valid archive");
  }

  const entries = parseCentralDirectory(zipBuffer) ?? parseLocalHeaders(zipBuffer);
  if (entries.length === 0) {
    throw new Error("ZIP archive contained no files");
  }

  // Prefer an entry with an image extension; otherwise take the first non-empty entry.
  const chosen =
    entries.find((e) => IMAGE_EXT_RE.test(e.name) && e.compressedSize >= 0) ??
    entries.find((e) => !e.name.endsWith("/"));
  if (!chosen) {
    throw new Error("ZIP archive contained no image entries");
  }

  if (chosen.uncompressedSize > maxBytes) {
    throw new Error(
      `ZIP entry "${chosen.name}" exceeds safety limit (${chosen.uncompressedSize} > ${maxBytes} bytes)`,
    );
  }
  if (chosen.method === 0 && chosen.compressedSize > maxBytes) {
    throw new Error(
      `ZIP stored entry "${chosen.name}" exceeds safety limit (${chosen.compressedSize} > ${maxBytes} bytes)`,
    );
  }

  const dataOffset = resolveLocalDataOffset(zipBuffer, chosen.localHeaderOffset);
  const compressedEnd = dataOffset + chosen.compressedSize;
  if (compressedEnd > zipBuffer.byteLength) {
    throw new Error(`ZIP entry "${chosen.name}" is truncated`);
  }
  const compressedSlice = zipBuffer.subarray(dataOffset, compressedEnd);

  let out: Buffer;
  if (chosen.method === 0) {
    out = Buffer.from(compressedSlice);
  } else if (chosen.method === 8) {
    out = inflateRawSync(compressedSlice, { maxOutputLength: maxBytes });
  } else {
    throw new Error(`Unsupported ZIP compression method ${chosen.method} for "${chosen.name}"`);
  }

  if (out.byteLength === 0) {
    throw new Error(`ZIP entry "${chosen.name}" extracted to 0 bytes`);
  }
  if (out.byteLength > maxBytes) {
    throw new Error(`ZIP entry "${chosen.name}" decompressed size exceeds safety limit (${out.byteLength} > ${maxBytes} bytes)`);
  }
  return { filename: chosen.name, buffer: out };
}

interface ZipEntryMeta {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findEocd(buf: Buffer): number {
  const minOffset = Math.max(0, buf.byteLength - 22 - 65535);
  for (let i = buf.byteLength - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.byteLength) {
        return i;
      }
    }
  }
  return -1;
}

function parseCentralDirectory(buf: Buffer): ZipEntryMeta[] | null {
  const eocdOffset = findEocd(buf);
  if (eocdOffset < 0) return null;

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.byteLength) return null;

  const entries: ZipEntryMeta[] = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < entryCount && pos + 46 <= cdEnd; i++) {
    if (buf.readUInt32LE(pos) !== CENTRAL_DIR_HEADER_SIG) break;
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    if (nameStart + nameLen > buf.byteLength) break;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
    pos = nameStart + nameLen + extraLen + commentLen;
  }
  return entries.length > 0 ? entries : null;
}

function parseLocalHeaders(buf: Buffer): ZipEntryMeta[] {
  const entries: ZipEntryMeta[] = [];
  let pos = 0;
  while (pos + 30 <= buf.byteLength && buf.readUInt32LE(pos) === LOCAL_FILE_HEADER_SIG) {
    const flags = buf.readUInt16LE(pos + 6);
    const method = buf.readUInt16LE(pos + 8);
    const compressedSize = buf.readUInt32LE(pos + 18);
    const uncompressedSize = buf.readUInt32LE(pos + 22);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    if ((flags & 0x08) !== 0 && compressedSize === 0) break; // data descriptor without CD
    const nameStart = pos + 30;
    if (nameStart + nameLen > buf.byteLength) break;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: pos,
    });
    pos = nameStart + nameLen + extraLen + compressedSize;
  }
  return entries;
}

function resolveLocalDataOffset(buf: Buffer, localHeaderOffset: number): number {
  if (localHeaderOffset + 30 > buf.byteLength) {
    throw new Error("ZIP local file header offset out of bounds");
  }
  if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
    throw new Error("ZIP local file header signature mismatch");
  }
  const nameLen = buf.readUInt16LE(localHeaderOffset + 26);
  const extraLen = buf.readUInt16LE(localHeaderOffset + 28);
  return localHeaderOffset + 30 + nameLen + extraLen;
}
