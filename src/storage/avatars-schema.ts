/**
 * Avatar caption cache DDL (ARCHITECTURE.md §6 "Avatar caption cache", §6b).
 *
 * - `avatar_images`: one row per unique avatar image, keyed by the sha256 of the
 *   stored bytes. The file lives in the shared `<data_dir>/avatars/` directory;
 *   `local_path` is its name relative to that directory (`<hash>.<ext>`). The
 *   caption columns mirror `media_assets.caption_*` (status machine, durable
 *   attempt counter, usage/cost written with the caption). One caption per image,
 *   reused by every user, room and tool that sees the same picture.
 * - `user_avatars`: a user's CURRENT avatar per (provider, user, scope). `scope`
 *   is `''` for the global/profile avatar, else the channel scope a per-channel
 *   avatar belongs to (Discord guild id, Matrix room id). `avatar_key` null = the
 *   user has no avatar. `content_hash` is null until the image behind the current
 *   key is downloaded, so a stale caption is never reported as current.
 *
 * Purely additive (v35→v36); fresh and migrated databases run the same DDL.
 */
export const AVATARS_SCHEMA = `
create table if not exists avatar_images (
  content_hash text primary key,
  local_path text not null,
  mime_type text,
  width integer,
  height integer,
  size_bytes integer,
  caption text,
  caption_model text,
  caption_status text not null default 'pending'
    check (caption_status in ('pending', 'processing', 'complete', 'failed')),
  caption_error text,
  caption_attempts integer not null default 0,
  caption_input_tokens integer,
  caption_output_tokens integer,
  caption_cache_read_tokens integer,
  caption_total_tokens integer,
  caption_cost real,
  created_at integer not null,
  updated_at integer not null
);
create index if not exists idx_avatar_images_pending
  on avatar_images(caption_status, created_at) where caption_status = 'pending';

create table if not exists user_avatars (
  provider text not null,
  user_id text not null,
  scope text not null,
  avatar_key text,
  source text,
  content_hash text references avatar_images(content_hash),
  checked_at integer not null,
  changed_at integer not null,
  last_error text,
  primary key (provider, user_id, scope)
) without rowid;
`;
