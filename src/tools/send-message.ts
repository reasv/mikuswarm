import { stat, unlink, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import type { IChatProvider, CanonicalChatEvent, OutboundTarget, AttachmentMeta, SenderInfo, ProviderTerminology } from "../types.js";
import type { TimelineStore } from "../timeline/index.js";
import { resolveWorkspacePath } from "./workspace.js";
import { guardedFetch } from "./ssrf.js";
import { chunkMarkdownText } from "./chunk.js";
import { MATRIX_TERMINOLOGY } from "./terminology.js";
import { bareMime, extensionForMime, extensionHint, mimeFromExtensionHint, sniffFile } from "../media/sniff.js";

/** Safe content budget for body + formatted_body within Matrix's 65 536-byte event limit. */
const MATRIX_MAX_CONTENT_BYTES = 60_000;

export interface SendMessageToolContext {
  provider: IChatProvider;
  target: OutboundTarget;
  timeline: TimelineStore;
  agentSessionId: string;
  /**
   * The owning session's `resume_generation` at run start (spec
   * RESUMABLE-SESSIONS §6). Tagged onto every outbound event so a later reply to
   * this message can tell whether it targets the session's live generation
   * (continue) or a superseded one (fresh). 0 for a fresh session; the bumped
   * value for a resumed run. Absent in tests = untagged (read as generation 0).
   */
  agentSessionGeneration?: number;
  workspaceRoot?: string;
  mediaMaxBytes?: number;
  /**
   * Live reply guard (spec DUPLICATE-REPLY-MITIGATION §6). Given a `reply_to_id`
   * (`$…` event id), returns a marker for the *other* session currently handling
   * that message, or undefined. `sessionId` is set when the owning session is known,
   * or undefined for an un-attributed (queued / pre-launch) claim — still a "hands
   * off", just not yet nameable (review #4). Queried at SEND time (not build time),
   * so it catches the case the frozen `<handled_by_session>` marker structurally
   * cannot: a sibling that started after this session's context was built. When it
   * returns a marker, the tool refuses the reply with a non-terminating redirect
   * (another turn), not a wall. Self is already excluded by the closure. Absent = no
   * guard (tests).
   */
  isClaimedByOther?: (externalId: string) => { sessionId?: string } | undefined;
  /**
   * Provider-aware terminology bundle for tool description strings (spec
   * DISCORD-SUPPORT-DESIGN §7.1). Defaults to MATRIX_TERMINOLOGY so existing
   * Matrix callers — and tests — need not be updated.
   */
  terminology?: ProviderTerminology;
}

/**
 * Resolve the sender identity to stamp on assistant outbound events (§6.3).
 * Uses the provider's own self-identity when available; falls back to the
 * historic synthetic sentinel `{ id: "mikuswarm" }` when getSelf is unavailable
 * (provider not yet started, or accountId missing from the target).
 */
function resolveSelfSender(context: SendMessageToolContext): SenderInfo {
  const accountId = context.target.accountId;
  const self = accountId ? context.provider.getSelf(accountId) : undefined;
  if (self) {
    return { id: self.id, username: self.username, displayName: self.displayName, isSelf: true };
  }
  // Fallback: pre-Phase-3 sentinel; used when provider.start() hasn't set the
  // identity yet or accountId is absent (should be impossible in practice).
  return { id: "mikuswarm", displayName: "Miku", isSelf: true };
}

/**
 * The cheap refusals `send_message` makes before sending anything: a reply
 * without `reply_to_id`, a reply to a message another session is handling (the
 * live claim guard), an empty send. Also the tool's `gatePrecheck`, so the
 * output gate never holds or judges a call the tool would refuse anyway (spec
 * REFUSAL-HANDLING §6.2: claim guard → evaluation → send). Undefined = go on.
 */
export function sendMessagePrecheck(
  context: Pick<SendMessageToolContext, "isClaimedByOther">,
  args: { message: string; html?: string; is_reply: boolean; reply_to_id?: string; media?: string | string[] },
): { content: Array<{ type: "text"; text: string }>; details: null } | undefined {
  if (args.is_reply && !args.reply_to_id?.trim()) {
    return {
      content: [{ type: "text", text: "error: reply_to_id is required when is_reply is true. Provide the event ID of the message you want to reply to." }],
      details: null,
    };
  }

  // Live reply guard (spec DUPLICATE-REPLY-MITIGATION §6): refuse to REPLY to a
  // message another session is currently handling. Scoped to exactly this one
  // mechanical signal (`reply_to_id`) so false positives are near-zero — inline
  // addressing without a reply marker stays the marker/coordination line's job
  // (§4). The error is a redirect (names the alternatives), not a refusal, and
  // does NOT terminate — the agent gets another turn.
  if (args.is_reply && args.reply_to_id?.trim() && context.isClaimedByOther) {
    const claim = context.isClaimedByOther(args.reply_to_id.trim());
    if (claim) {
      // The owning session may not be attributed yet (a queued / just-accepted
      // claim — review #4); name it when known, else describe it generically.
      const who = claim.sessionId ? `another session (${claim.sessionId})` : "a session that's starting up";
      return {
        content: [{
          type: "text",
          text: `error: ${args.reply_to_id.trim()} is currently being handled by ${who}. Don't reply to it — that session has it. If you only meant to surface or quote it, send without is_reply. If it needs independent handling, that's already covered.`,
        }],
        details: null,
      };
    }
  }

  // A send with no text, no HTML, and no media has nothing to deliver — it would
  // produce an empty event (or, historically, silently send nothing). If you
  // have nothing to say, end the turn by calling no_reply instead.
  const hasMedia = Array.isArray(args.media)
    ? args.media.some((s) => s.trim())
    : (args.media?.trim() ?? "").length > 0;
  if (!args.message.trim() && !args.html?.trim() && !hasMedia) {
    return {
      content: [{ type: "text", text: "error: nothing to send — provide message text, html, or media. If you have nothing to say, call no_reply to end your turn silently." }],
      details: null,
    };
  }
  return undefined;
}

export function createSendMessageTool(context: SendMessageToolContext): AgentTool {
  const t = context.terminology ?? MATRIX_TERMINOLOGY;
  // Optional-chain safe: resume-exempt.ts constructs tools with a stub context at
  // module-load time to enumerate exempt tool names; `provider` is absent then.
  const caps = context.provider?.capabilities;
  // Byte budget for the combined body + formatted_body in the HTML send path.
  // Reads from ProviderCapabilities.maxContentBytes (NIT1); falls back to the
  // Matrix constant so the behaviour is byte-identical for callers that haven't
  // set the capability yet.
  const maxContentBytes = caps?.maxContentBytes ?? MATRIX_MAX_CONTENT_BYTES;
  // For providers that allow multiple attachments per message (e.g. Discord),
  // expose the array form. Single-attachment providers (e.g. Matrix) keep a plain
  // string — same schema shape as before, so the Matrix tool schema is unchanged.
  // A provider that can't send attachments (maxAttachmentsPerMessage = 0, e.g.
  // IRC without a media host) gets no `media` parameter at all.
  const maxAttachments = caps?.maxAttachmentsPerMessage ?? 1;
  const mediaParam =
    maxAttachments === 0
      ? undefined
      : maxAttachments > 1
      ? Type.Optional(
          Type.Union(
            [
              Type.String({ description: "Path to local file (relative to workspace) or URL to send as media attachment." }),
              Type.Array(Type.String(), {
                minItems: 1,
                maxItems: maxAttachments,
                description: `Array of paths/URLs to send as attachments (up to ${maxAttachments}).`,
              }),
            ],
            { description: "Media attachment(s): a single path/URL, or an array of paths/URLs." },
          ),
        )
      : Type.Optional(Type.String({ description: "Path to local file (relative to workspace) or URL to send as media attachment." }));
  const tool: AgentTool & { gatePrecheck?: (params: unknown) => ReturnType<typeof sendMessagePrecheck> } = {
    name: "send_message",
    label: "Send message",
    // Resume work gate (spec RESUMABLE-SESSIONS §7a): chat-surface — the effect IS
    // the chat message, so it leaves no rollout state worth continuing.
    resumeWorkExempt: true,
    description: `Send a message to the current ${t.providerName} ${t.channelNoun}. You must explicitly decide whether the message is a reply.`,
    parameters: Type.Object(
      {
        message: Type.String({ description: `Message text. Can be empty string if sending media only. ${t.mentionNote}` }),
        ...(caps?.formatting === "html"
          ? { html: Type.Optional(Type.String({ description: "Optional HTML body. If omitted, HTML is generated automatically when the message contains :shortcode: emoji or @user:server mentions." })) }
          : {}),
        is_reply: Type.Boolean({ description: "Whether this message is an explicit reply to another message. Set to false for standalone messages." }),
        reply_to_id: Type.Optional(Type.String({ description: `${t.messageIdFmt} to reply to. Required when is_reply is true.` })),
        ...(mediaParam ? { media: mediaParam } : {}),
        ...(caps?.voiceMessages
          ? { as_voice: Type.Optional(Type.Boolean({ description: "When true, sends the media attachment as a voice message (audio only). Requires media to be set to an audio file." })) }
          : {}),
        final: Type.Boolean({ description: "Whether this is the final message of your turn. Set true if you are done — sending the message ends your turn. Set false ONLY when you will keep working and send more this turn (e.g. a progress update before a multi-step tool sequence); your turn stays open. There is no default — you must decide every time, just like is_reply." }),
      },
      { additionalProperties: false },
    ),
    execute: async (_toolCallId, params) => {
      const args = params as {
        message: string;
        html?: string;
        is_reply: boolean;
        reply_to_id?: string;
        media?: string | string[];
        as_voice?: boolean;
        final: boolean;
      };
      const isFinal = args.final;

      const refused = sendMessagePrecheck(context, args);
      if (refused) return refused;

      const effectiveTarget: OutboundTarget = { ...context.target };
      if (args.is_reply) {
        effectiveTarget.replyToId = args.reply_to_id!.trim();
      } else {
        delete effectiveTarget.replyToId;
      }

      const body = args.message;
      const htmlBody = args.html;

      // Normalise media to a list of non-empty strings.
      const mediaRefs: string[] = args.media === undefined || args.media === null
        ? []
        : (Array.isArray(args.media) ? args.media : [args.media]).filter((s) => s.trim());

      let attachments: AttachmentMeta[] | undefined;
      const tempPaths: string[] = [];
      if (mediaRefs.length > 0) {
        try {
          const resolved = await Promise.all(mediaRefs.map((m) => resolveMedia(m.trim(), context)));
          attachments = resolved.map((r, i) => {
            if (i === 0 && args.as_voice) r.attachment.asVoice = true;
            return r.attachment;
          });
          for (const r of resolved) {
            if (r.tempPath) tempPaths.push(r.tempPath);
          }
        } catch (err) {
          return {
            content: [{ type: "text", text: `error: failed to resolve media "${Array.isArray(args.media) ? args.media.join(", ") : args.media}": ${err instanceof Error ? err.message : String(err)}` }],
            details: null,
          };
        }
      }

      try {
        // When custom HTML is provided, skip chunking — send as a single message.
        if (htmlBody) {
          const combinedBytes =
            Buffer.byteLength(body, "utf8") + Buffer.byteLength(htmlBody, "utf8");
          if (combinedBytes > maxContentBytes) {
            return {
              content: [{
                type: "text",
                text: `error: message with custom HTML is too large to send as a single event (${combinedBytes} bytes exceeds ${maxContentBytes}-byte limit). To fix this, shorten the message, remove the html parameter to allow automatic chunking, or split into multiple send_message calls manually.`,
              }],
              details: null,
            };
          }

          const receipt = await context.provider.send(effectiveTarget, {
            body,
            htmlBody,
            attachments,
            agentSessionId: context.agentSessionId,
          });

          const event: CanonicalChatEvent = {
            id: `assistant:${context.agentSessionId}:${receipt.externalId ?? Date.now()}:0`,
            externalId: receipt.externalId,
            timelineKey: context.target.timelineKey,
            provider: context.provider.id,
            agentSessionId: context.agentSessionId,
            agentSessionGeneration: context.agentSessionGeneration,
            role: "assistant",
            sender: resolveSelfSender(context),
            body,
            htmlBody,
            timestamp: receipt.deliveredAt,
            receivedAt: Date.now(),
          };
          // Merge-aware append: the sync echo can land its own row for this event
          // before this write (the echo race) — ingestAssistantSend folds the send
          // into that row instead of storing the message twice.
          await context.timeline.ingestAssistantSend(event);

          return {
            content: [{ type: "text", text: `sent: ${receipt.externalId ?? "local"}` }],
            details: { eventIds: receipt.externalId ? [receipt.externalId] : [] },
            terminate: isFinal,
          };
        }

        // No custom HTML — chunk the plaintext message.
        // Use the provider's character budget; fall back to 4000 for backward compat.
        const maxChars = caps?.maxMessageChars ?? 4000;
        const chunks = chunkMarkdownText(body, maxChars);
        // Media-only send: an empty body chunks to zero entries, so the send loop
        // below would never run and the attachment would be silently dropped.
        // Emit a single empty-body event to carry the attachment.
        if (chunks.length === 0 && attachments) {
          chunks.push("");
        }
        const eventIds: string[] = [];

        for (let i = 0; i < chunks.length; i++) {
          const chunkTarget: OutboundTarget = { ...effectiveTarget };
          if (i > 0) {
            delete chunkTarget.replyToId;
          }

          const receipt = await context.provider.send(chunkTarget, {
            body: chunks[i],
            attachments: i === 0 ? attachments : undefined,
            agentSessionId: context.agentSessionId,
          });

          const event: CanonicalChatEvent = {
            id: `assistant:${context.agentSessionId}:${receipt.externalId ?? Date.now()}:${i}`,
            externalId: receipt.externalId,
            timelineKey: context.target.timelineKey,
            provider: context.provider.id,
            agentSessionId: context.agentSessionId,
            agentSessionGeneration: context.agentSessionGeneration,
            role: "assistant",
            sender: resolveSelfSender(context),
            body: chunks[i],
            timestamp: receipt.deliveredAt,
            receivedAt: Date.now(),
          };
          // Merge-aware append — same echo-race handling as the html branch above.
          await context.timeline.ingestAssistantSend(event);
          eventIds.push(receipt.externalId ?? "local");
        }

        const summary = eventIds.length === 1
          ? `sent: ${eventIds[0]}`
          : `sent ${eventIds.length} chunks: ${eventIds.join(", ")}`;
        return {
          content: [{ type: "text", text: summary }],
          details: { eventIds },
          terminate: isFinal,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (args.is_reply && message.includes("not found")) {
          return {
            content: [{ type: "text", text: `error: reply_to_id "${args.reply_to_id}" not found in this room. Use a valid event ID from the conversation context, or set is_reply to false.` }],
            details: null,
          };
        }
        throw err;
      } finally {
        await Promise.all(tempPaths.map((p) => unlink(p).catch(() => {})));
      }
    },
  };
  // The output gate runs these first (spec REFUSAL-HANDLING §6.2).
  tool.gatePrecheck = (params) => sendMessagePrecheck(context, params as Parameters<typeof sendMessagePrecheck>[1]);
  return tool;
}

/**
 * Minimal context needed for media resolution — a subset of SendMessageToolContext.
 * Exported so cross-channel tools can resolve media without importing the full context type.
 */
export interface MediaResolveOpts {
  workspaceRoot?: string;
  mediaMaxBytes?: number;
}

export async function resolveMedia(
  mediaRef: string,
  context: MediaResolveOpts,
): Promise<{ attachment: AttachmentMeta; tempPath?: string }> {
  const maxBytes = context.mediaMaxBytes ?? 50 * 1024 * 1024;

  if (/^https?:\/\//i.test(mediaRef)) {
    return downloadMediaUrl(mediaRef, maxBytes);
  }

  const localPath = resolveWorkspacePath(context.workspaceRoot ?? ".", mediaRef);
  const stats = await stat(localPath);
  if (stats.size > maxBytes) {
    throw new Error(`file exceeds size limit (${stats.size} > ${maxBytes} bytes)`);
  }

  const typed = await typeOutboundFile(localPath, path.basename(localPath));

  return {
    attachment: {
      id: `outbound:${Date.now()}:${typed.filename}`,
      filename: typed.filename,
      mimeType: typed.mimeType,
      mediaType: classifyMediaType(typed.mimeType),
      sizeBytes: stats.size,
      localPath,
    },
  };
}

async function downloadMediaUrl(
  url: string,
  maxBytes: number,
): Promise<{ attachment: AttachmentMeta; tempPath: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    // guardedFetch blocks private/metadata hosts (incl. every redirect hop) when
    // the egress guard is enabled, and degrades to a plain follow-fetch when the
    // network firewall is the boundary instead.
    const response = await guardedFetch(url, { signal: controller.signal });
    if (!response.ok) {
      // Settle the unread body so the per-host limiter slot is freed promptly.
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`declared content-length ${declaredLength} exceeds size limit (${maxBytes} bytes)`);
    }

    const contentType = response.headers.get("content-type") ?? undefined;
    const urlPath = new URL(response.url).pathname;
    const filename = path.basename(urlPath) || "download";

    const tempPath = path.join(tmpdir(), `miku-media-${randomBytes(8).toString("hex")}-${filename}`);

    if (!response.body) {
      await writeFile(tempPath, Buffer.alloc(0));
      const mimeType = contentType?.split(";")[0]?.trim() ?? guessMimeType(filename);
      return {
        attachment: {
          id: `outbound:${Date.now()}:${filename}`,
          filename,
          mimeType,
          mediaType: classifyMediaType(mimeType),
          sizeBytes: 0,
          localPath: tempPath,
        },
        tempPath,
      };
    }

    const nodeStream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
    let totalBytes = 0;
    const sizeGuard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          controller.abort();
          callback(new Error(`download exceeds size limit (${maxBytes} bytes)`));
        } else {
          callback(null, chunk);
        }
      },
    });

    try {
      await pipeline(nodeStream, sizeGuard, createWriteStream(tempPath));
    } catch (err) {
      await unlink(tempPath).catch(() => {});
      throw err;
    }

    const typed = await typeOutboundFile(tempPath, filename, contentType);
    return {
      attachment: {
        id: `outbound:${Date.now()}:${typed.filename}`,
        filename: typed.filename,
        mimeType: typed.mimeType,
        mediaType: classifyMediaType(typed.mimeType),
        sizeBytes: totalBytes,
        localPath: tempPath,
      },
      tempPath,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Type an outbound file by its CONTENT: the magic number wins, then a URL's
 * Content-Type, then the name's extension (the only signal for non-media files
 * such as PDFs and text). A media file whose name has no extension, or one that
 * contradicts its bytes (`photo.jpg:orig`, a CDN id), gets the right extension
 * appended to its display filename, since clients decide inline rendering by
 * the filename. The file on disk is not renamed.
 */
async function typeOutboundFile(
  filePath: string,
  filename: string,
  contentType?: string,
): Promise<{ filename: string; mimeType: string }> {
  const sniffed = await sniffFile(filePath);
  const declared = bareMime(contentType);
  const mimeType = sniffed?.mimeType ?? (declared && declared !== "application/octet-stream" ? declared : guessMimeType(filename));
  const ext = extensionForMime(mimeType);
  const literalExt = /\.([a-z0-9]{2,5})$/i.exec(filename)?.[1];
  const literalMime = literalExt ? mimeFromExtensionHint(`file.${literalExt}`) : undefined;
  if (sniffed && ext && literalMime !== mimeType) {
    const hinted = extensionHint(filename);
    // Drop a stale media extension (and any `:orig`-style suffix) before appending.
    const stem = hinted && mimeFromExtensionHint(filename) ? filename.replace(/\.[a-z0-9]{2,5}(?::[a-z0-9_]+)?$/i, "") : filename;
    return { filename: `${stem || "media"}${ext}`, mimeType };
  }
  return { filename, mimeType };
}

function guessMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".mov": "video/quicktime",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
    ".wav": "audio/wav",
    ".opus": "audio/opus",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".json": "application/json",
  };
  return map[ext] ?? "application/octet-stream";
}

function classifyMediaType(mimeType: string): "image" | "video" | "audio" | "file" {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.startsWith("audio/")) return "audio";
  return "file";
}
