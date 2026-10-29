import { readFile } from "node:fs/promises";
import sharp from "sharp";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import type { ChannelClient, ProviderTerminology } from "../types.js";
import type { ImageProcessingOptions } from "../media/index.js";
import { RASTER_MAX_INPUT_PIXELS } from "../media/index.js";
import type { AvatarService } from "../avatars/service.js";
import type { CurrentAvatar } from "../avatars/store.js";
import { agentDateStamp } from "../time/index.js";
import { MATRIX_TERMINOLOGY } from "./terminology.js";
import { conditionImageForModel } from "./image-input.js";

/** Default longest side of `member_info`'s avatar image block. */
export const MEMBER_INFO_AVATAR_PX = 256;

/**
 * The avatar part of `member_info` (ARCHITECTURE.md §10 "Chat tools"): the cached
 * caption of the member's current avatar and, for image-capable reply models, a
 * small image block of it. Absent = the plain pre-cache output.
 */
export interface MemberInfoAvatarOptions {
  /** Session provider id (the cache's `provider`). */
  provider: string;
  service: AvatarService;
  /** Live re-resolution floor (`[avatars].recheck_interval_ms`). */
  recheckIntervalMs: number;
  /** Whether the reply model accepts images. */
  modelHasVision: boolean;
  /** `[avatars].member_info_image` (default true). */
  attachImage: boolean;
  /** `[avatars].member_info_image_px` (default 256). */
  imagePx?: number;
  /** The session's per-request image limit (smallest `max_images`), read at call time. */
  resolveMaxImages?: () => number | undefined;
  /** Per-image base64 byte budget (`image_input_bytes`). */
  maxImageBytes: number;
  inferenceImageOptions: ImageProcessingOptions;
  now?: () => number;
}

export interface MemberInfoToolContext {
  channelClient: ChannelClient;
  terminology?: ProviderTerminology;
  avatar?: MemberInfoAvatarOptions;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The `Avatar:` text line for a cached current avatar. */
export function avatarCaptionLine(current: CurrentAvatar | undefined, failure?: string): string {
  if (!current) return failure ? `Avatar: unknown (could not check it: ${failure})` : "Avatar: unknown";
  const { row, image } = current;
  if (row.avatar_key === null) return "Avatar: none";
  if (image?.caption_status === "complete" && image.caption) {
    return `Avatar: ${image.caption.replace(/\s+/g, " ").trim()} (since ${agentDateStamp(row.changed_at)})`;
  }
  if (!row.content_hash) {
    const reason = failure ?? row.last_error;
    return reason ? `Avatar: set, could not fetch it (${reason})` : "Avatar: set, caption pending";
  }
  if (image?.caption_status === "failed") return "Avatar: set, no caption (captioning failed)";
  return "Avatar: set, caption pending";
}

/** Downscale an avatar to `px` on its longest side, then condition it like read_image. */
async function avatarImageBlock(
  raw: Buffer,
  mimeType: string,
  px: number,
  maxImageBytes: number,
  options: ImageProcessingOptions,
): Promise<{ type: "image"; data: string; mimeType: string }> {
  let input = raw;
  let inputMime = mimeType;
  if (mimeType !== "image/svg+xml") {
    input = await sharp(raw, { limitInputPixels: RASTER_MAX_INPUT_PIXELS })
      .resize(px, px, { fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
    inputMime = "image/png";
  }
  const conditioned = await conditionImageForModel(input, inputMime, maxImageBytes, options, "avatar");
  return { type: "image", data: conditioned.data.toString("base64"), mimeType: conditioned.mimeType };
}

export function createMemberInfoTool(context: MemberInfoToolContext): AgentTool {
  const t = context.terminology ?? MATRIX_TERMINOLOGY;
  const avatarOpts = context.avatar && context.channelClient.resolveAvatar ? context.avatar : undefined;
  return {
    name: "member_info",
    label: "Member info",
    description: avatarOpts
      ? `Get information about a ${t.channelNoun} member including their display name, membership state, and their current avatar (caption + image).`
      : `Get information about a ${t.channelNoun} member including their display name, avatar, and membership state.`,
    parameters: Type.Object({
      user_id: Type.String({ description: `${t.userIdFmt}.` }),
      ...(avatarOpts
        ? {
            avatar: Type.Optional(
              Type.Boolean({ description: "Include their current avatar (caption + image). Default true; false for id/name-only lookups." }),
            ),
          }
        : {}),
    }),
    execute: async (_toolCallId, params) => {
      const args = params as { user_id: string; avatar?: boolean };

      if (!args.user_id?.trim()) {
        return {
          content: [{ type: "text", text: "error: user_id is required." }],
          details: null,
        };
      }

      try {
        const userId = args.user_id.trim();
        const info = await context.channelClient.memberInfo(userId);
        if (!info) {
          return {
            content: [{ type: "text", text: `member "${args.user_id}" not found.` }],
            details: null,
          };
        }

        const lines: string[] = [];
        const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
        lines.push(`User: ${info.userId}`);
        if (info.displayName) lines.push(`Display name: ${info.displayName}`);

        const withAvatar = avatarOpts !== undefined && args.avatar !== false;
        if (withAvatar) {
          lines.push(...(await avatarSection(avatarOpts, context.channelClient, info.userId, info.avatarUrl, images)));
        } else if (info.avatarUrl) {
          // Pointer to the avatar tool (ARCHITECTURE.md §10 "Avatar tool"): the raw
          // reference is not fetchable by any other tool.
          const pointer = context.channelClient.resolveAvatar ? " (avatar tool: view, save or describe it)" : "";
          lines.push(`Avatar: ${info.avatarUrl}${pointer}`);
        }
        if (info.membership) lines.push(`Membership: ${info.membership}`);
        if (info.isSelf) lines.push(`(this is you)`);
        if (info.isDirect) lines.push(`DM ${t.channelNoun}: yes`);

        return {
          content: [{ type: "text", text: lines.join("\n") }, ...images],
          details: info,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `error: member info failed: ${message}` }],
          details: null,
        };
      }
    },
  };
}

/**
 * The avatar lines (and at most one image block) of one member. Resolves live
 * first when the cached row is missing or older than the recheck floor (the
 * tracker's code path: it also fills the cache and queues a caption). Any
 * failure degrades to text; this never throws.
 */
async function avatarSection(
  opts: MemberInfoAvatarOptions,
  client: ChannelClient,
  userId: string,
  avatarUrl: string | undefined,
  images: Array<{ type: "image"; data: string; mimeType: string }>,
): Promise<string[]> {
  const lines: string[] = [];
  const store = opts.service.store;
  const scope = client.avatarScope;
  const now = (opts.now ?? Date.now)();
  let failure: string | undefined;
  let current: CurrentAvatar | undefined;
  try {
    current = store.current(opts.provider, userId, scope);
    if (!current || now - current.row.checked_at >= opts.recheckIntervalMs) {
      const result = await opts.service.refresh(opts.provider, client, userId);
      if (result.status === "error") failure = result.error;
      current = store.current(opts.provider, userId, scope);
    }
  } catch (error) {
    failure = errorMessage(error);
  }
  lines.push(avatarCaptionLine(current, failure));
  if (avatarUrl) lines.push(`Avatar URL: ${avatarUrl} (avatar tool: view, save or describe it)`);

  const image = current?.image;
  const maxImages = opts.resolveMaxImages?.();
  if (
    image &&
    current?.row.avatar_key !== null &&
    opts.attachImage &&
    opts.modelHasVision &&
    (maxImages === undefined || maxImages >= 1)
  ) {
    try {
      const raw = await readFile(store.pathOf(image));
      images.push(
        await avatarImageBlock(
          raw,
          image.mime_type ?? "image/png",
          opts.imagePx ?? MEMBER_INFO_AVATAR_PX,
          opts.maxImageBytes,
          opts.inferenceImageOptions,
        ),
      );
      lines.push("(avatar image attached)");
    } catch (error) {
      lines.push(`(avatar image not attached: ${errorMessage(error)})`);
    }
  }
  return lines;
}
