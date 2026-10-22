/**
 * send_message types outbound media by content, not by its name, and gives a
 * media file a filename extension that matches its bytes (clients decide inline
 * rendering by the filename).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";

import { resolveMedia } from "../src/tools/send-message.js";

test("resolveMedia types workspace files by their bytes and fixes the display filename", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "miku-send-media-"));
  try {
    const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#0a0" } }).jpeg().toBuffer();
    await writeFile(path.join(workspace, "photo.jpg:orig"), jpeg);
    await writeFile(path.join(workspace, "AbCd123"), jpeg);
    await writeFile(path.join(workspace, "wrong.png"), jpeg);
    await writeFile(path.join(workspace, "right.jpg"), jpeg);
    await writeFile(path.join(workspace, "notes.txt"), "hello");

    const cases: Array<[string, string, string, string]> = [
      ["photo.jpg:orig", "photo.jpg", "image/jpeg", "image"],
      ["AbCd123", "AbCd123.jpg", "image/jpeg", "image"],
      ["wrong.png", "wrong.jpg", "image/jpeg", "image"],
      ["right.jpg", "right.jpg", "image/jpeg", "image"],
      ["notes.txt", "notes.txt", "text/plain", "file"],
    ];
    for (const [ref, filename, mimeType, mediaType] of cases) {
      const { attachment } = await resolveMedia(ref, { workspaceRoot: workspace });
      assert.equal(attachment.filename, filename, ref);
      assert.equal(attachment.mimeType, mimeType, ref);
      assert.equal(attachment.mediaType, mediaType, ref);
      assert.equal(attachment.localPath, path.join(workspace, ref), `${ref}: the file itself is not renamed`);
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
