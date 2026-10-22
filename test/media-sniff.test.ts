import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";

import {
  describeContent,
  extensionForMime,
  extensionHint,
  mimeFromExtensionHint,
  requireMediaHead,
  resolveMediaType,
  sniffImageMime,
  sniffMedia,
} from "../src/media/sniff.js";

const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(12)]);
const riff = (form: string) => Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from(form), Buffer.alloc(8)]);

test("sniffMedia identifies images, video and audio by magic number", async () => {
  const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#f00" } }).jpeg().toBuffer();
  const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: "#0f08" } }).png().toBuffer();
  const webp = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#00f" } }).webp().toBuffer();
  const gif = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#ff0" } }).gif().toBuffer();
  const bmp = Buffer.concat([Buffer.from("BM"), Buffer.from([70, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0]), Buffer.alloc(56)]);
  const cases: Array<[Buffer, string, string]> = [
    [jpeg, "image/jpeg", "image"],
    [png, "image/png", "image"],
    [webp, "image/webp", "image"],
    [gif, "image/gif", "image"],
    [bmp, "image/bmp", "image"],
    [Buffer.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]), "image/tiff", "image"],
    [ftyp("avif"), "image/avif", "image"],
    [ftyp("heic"), "image/heic", "image"],
    [ftyp("isom"), "video/mp4", "video"],
    [ftyp("qt  "), "video/quicktime", "video"],
    [ftyp("M4A "), "audio/mp4", "audio"],
    [Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("....webm")]), "video/webm", "video"],
    [riff("AVI "), "video/x-msvideo", "video"],
    [riff("WAVE"), "audio/wav", "audio"],
    [Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00", "latin1"), "audio/mpeg", "audio"],
    [Buffer.from([0xff, 0xfb, 0x90, 0x44]), "audio/mpeg", "audio"],
    [Buffer.from([0xff, 0xf1, 0x50, 0x80]), "audio/aac", "audio"],
    [Buffer.from("OggS\x00\x02" + "\x00".repeat(22) + "OpusHead", "latin1"), "audio/ogg", "audio"],
    [Buffer.from("fLaC\x00\x00\x00\x22", "latin1"), "audio/flac", "audio"],
    [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), "image/svg+xml", "image"],
    [Buffer.from('﻿<?xml version="1.0"?>\n<!-- x -->\n<svg width="1"/>'), "image/svg+xml", "image"],
  ];
  for (const [buf, mimeType, kind] of cases) {
    assert.deepEqual(sniffMedia(buf), { mimeType, kind }, mimeType);
  }
});

test("sniffMedia rejects non-media content, including HTML pages with inline <svg>", () => {
  for (const body of [
    "<!DOCTYPE html><html><head><title>x</title></head><body><svg></svg></body></html>",
    '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><svg/></body></html>',
    '{"posts": []}',
    "%PDF-1.7\n",
    "hello world",
    "",
  ]) {
    assert.equal(sniffMedia(Buffer.from(body)), null, body);
  }
  assert.equal(sniffImageMime(ftyp("isom")), null, "video is not an image");
});

test("extensionHint ignores query strings and X-style size suffixes; format= is a fallback", () => {
  assert.equal(extensionHint("https://cdn.example/media/abc?format=jpg&name=orig"), "jpg");
  assert.equal(extensionHint("https://cdn.example/media/abc.png:large"), "png");
  assert.equal(extensionHint("photo.jpg:orig"), "jpg");
  assert.equal(extensionHint("https://cdn.example/a/b.webp?x=1#frag"), "webp");
  assert.equal(extensionHint("https://cdn.example/media/abc"), undefined);
  assert.equal(mimeFromExtensionHint("https://cdn.example/a.mov"), "video/quicktime");
  assert.equal(extensionForMime("image/jpeg; charset=binary"), ".jpg");
});

test("resolveMediaType: bytes beat Content-Type, which beats the extension hint", async () => {
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#fff" } }).png().toBuffer();
  assert.equal(resolveMediaType(png, "text/html", "x.mp4")?.mimeType, "image/png");
  assert.equal(resolveMediaType(Buffer.from("??"), "image/heif")?.mimeType, "image/heif");
  const opaque = Buffer.from([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa]); // ASF header
  assert.equal(resolveMediaType(opaque, "application/octet-stream", "a.wma")?.mimeType, "audio/x-ms-wma");
  assert.equal(resolveMediaType(Buffer.from("plain words"), "application/octet-stream", "a.jpg"), null, "text is never media by name");
  assert.equal(resolveMediaType(Buffer.from("<html>"), "text/html", "a.jpg"), null, "a declared non-media type is not overridden by the name");
});

test("requireMediaHead throws an actionable NotMediaError describing what came back", () => {
  const inspect = requireMediaHead(["image"], "The URL");
  assert.throws(
    () => inspect(Buffer.from("<!DOCTYPE html><html>"), "text/html; charset=utf-8"),
    /The URL returned an HTML page \(text\/html\), not an image/,
  );
  assert.throws(() => inspect(ftyp("isom"), "video/mp4"), /returned video \(video\/mp4\), not an image/);
  assert.doesNotThrow(() => inspect(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "application/octet-stream"));
  assert.doesNotThrow(() => requireMediaHead(["image", "video"])(ftyp("isom"), undefined));
  assert.match(describeContent(Buffer.from("%PDF-1.4"), "application/pdf"), /a PDF document/);
});
