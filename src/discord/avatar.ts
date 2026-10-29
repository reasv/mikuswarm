/**
 * Discord avatar URL derivation (ARCHITECTURE.md §10 "Avatar tool", §6b "Avatar
 * tracking"). One function, shared by `DiscordChannelClient.resolveAvatar` and
 * the inbound normalizer's `SenderInfo.avatarKey`, so the key the ingest tracker
 * compares is exactly the key a live resolution returns.
 */
import type { AvatarRef } from "../types.js";

export interface RawUser {
  id: string;
  username: string;
  global_name?: string | null;
  discriminator?: string;
  avatar?: string | null;
}

export interface RawGuildMember {
  user?: RawUser;
  nick?: string | null;
  avatar?: string | null;
}

// ── Avatar URL derivation (ARCHITECTURE.md §10 "Avatar tool") ─────────────────

const DISCORD_CDN = "https://cdn.discordapp.com";
const DISCORD_AVATAR_SIZE = 512;

/**
 * Derive a Discord avatar ref from a user (and optional guild member) payload.
 * Order: per-guild member avatar (`server`) → user avatar (`global`) → the default
 * embed avatar (`default`). `.png` is requested even for animated (`a_…`) hashes —
 * the CDN serves the first frame, which is what an image model can use anyway.
 * Default index: `(id >> 22) % 6` for migrated usernames (discriminator `"0"` or
 * absent), else `discriminator % 5`.
 */
export function discordAvatarRef(
  user: RawUser,
  opts: { guildId?: string; member?: RawGuildMember } = {},
): AvatarRef {
  const displayName = opts.member?.nick ?? user.global_name ?? user.username;
  const base = { userId: user.id, displayName: displayName ?? undefined };
  if (opts.guildId && opts.member?.avatar) {
    const url = `${DISCORD_CDN}/guilds/${opts.guildId}/users/${user.id}/avatars/${opts.member.avatar}.png?size=${DISCORD_AVATAR_SIZE}`;
    return { ...base, source: "server", key: url, url };
  }
  if (user.avatar) {
    const url = `${DISCORD_CDN}/avatars/${user.id}/${user.avatar}.png?size=${DISCORD_AVATAR_SIZE}`;
    return { ...base, source: "global", key: url, url };
  }
  const url = `${DISCORD_CDN}/embed/avatars/${discordDefaultAvatarIndex(user.id, user.discriminator)}.png`;
  return { ...base, source: "default", key: url, url };
}

/** Index of a user's default embed avatar (see {@link discordAvatarRef}). */
export function discordDefaultAvatarIndex(userId: string, discriminator?: string): number {
  if (discriminator && discriminator !== "0" && /^\d+$/.test(discriminator)) {
    return Number(discriminator) % 5;
  }
  try {
    return Number((BigInt(userId) >> 22n) % 6n);
  } catch {
    return 0;
  }
}
