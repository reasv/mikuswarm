# Avatar captions: cached, automatic, shown in member_info

**Status**: IMPLEMENTED — superseded by ARCHITECTURE.md §6b "Avatar tracking"
(tables, resolution, ingest tracker), §7a "Avatar captions", §10 "Avatar tool" and
"Chat tools" (`member_info`), the §4 config shape (`[avatars]`, `[captioning.avatar]`)
and the v35→v36 entry of the migration list; retained for review. Builds on
spec/USER-AVATARS.md. Deviations from this text are recorded in the
"Implementation notes" section at the end.

## 1. Goals

1. A plain caption is generated **once per unique avatar image** (content hash)
   and reused by everyone and everything: two users with the same picture, a user
   seen in many rooms, the `avatar` tool and `member_info`.
2. When a user posts live in a tracked room and their current avatar has no
   up-to-date caption, a caption job is queued in the caption worker pool and the
   result is stored.
3. `member_info` reports the user's current avatar caption, and attaches the
   current avatar as a small image block for models that accept images.
4. `avatar(action: "describe")` with no `prompt` returns the cached caption when it
   is valid, and fills the cache on a miss. A `prompt` (VQA) still makes one request
   per avatar and is never cached.

Non-goals: injecting avatar captions into the per-turn satellite block or message
renders (too much always-on cost); avatar history beyond "current" plus
`changed_at`; console UI (pipeline counts may come later); `user_profile_*` tools
(unrelated and unused for this).

## 2. Configuration (`[avatars]`, all optional)

| Key | Default | Meaning |
|---|---|---|
| `auto_caption` | `false` | Master switch for the ingest-driven tracker (§4). Off ⇒ the cache is still filled and read by the tools; nothing happens on ingest. |
| `deny_rooms` | `[]` | Timeline keys or native room/channel ids the tracker skips. |
| `recheck_interval_ms` | `21600000` (6 h) | Per (user, scope) floor between live avatar re-resolutions when the inbound event does not carry an avatar reference (Matrix). Discord events carry it, so they are compared on every message at no cost. |
| `member_info_image` | `true` | `member_info` attaches the current avatar for image-capable reply models. |
| `member_info_image_px` | `256` | Longest side of that image block. |

Generic and default-off for the background part: a deployment that sets nothing
gets the cache only through tool use.

## 3. Storage (migration v35→v36, purely additive)

```sql
create table if not exists avatar_images (
  content_hash text primary key,          -- sha256 of the stored bytes
  local_path text not null,               -- under <data_dir>/avatars/<hash>.<ext>
  mime_type text, width integer, height integer, size_bytes integer,
  caption text, caption_model text,
  caption_status text not null default 'pending'
    check (caption_status in ('pending','processing','complete','failed')),
  caption_error text, caption_attempts integer not null default 0,
  caption_input_tokens integer, caption_output_tokens integer,
  caption_cache_read_tokens integer, caption_total_tokens integer, caption_cost real,
  created_at integer not null, updated_at integer not null
);
create index if not exists idx_avatar_images_pending
  on avatar_images(caption_status, created_at) where caption_status = 'pending';

create table if not exists user_avatars (
  provider text not null,
  user_id text not null,
  scope text not null,                    -- '' = global/profile; else guild id (Discord) / room id (Matrix)
  avatar_key text,                        -- mxc URI / CDN URL; null = user has no avatar
  source text,                            -- AvatarSource
  content_hash text references avatar_images(content_hash),
  checked_at integer not null,            -- last live resolution / comparison
  changed_at integer not null,            -- when avatar_key last changed
  last_error text,
  primary key (provider, user_id, scope)
) without rowid;
```

- Image files live in a shared, agent-independent directory `<data dir>/avatars/`
  (next to the media cache), named by content hash. Workspace copies written by the
  `avatar` tool are unchanged (§USER-AVATARS 4).
- "Current avatar of U as seen from channel C": the `user_avatars` row for C's scope
  (Discord guild id; Matrix room id) when present, else the `scope = ''` row. The
  provider's `AvatarRef.source` decides which scope a resolution is stored under
  (`room`/`server` → channel scope, `profile`/`global`/`default` → `''`).
- A caption is "valid" when the user's current row has a `content_hash` whose
  `avatar_images.caption_status = 'complete'`. When `avatar_key` changes, the row's
  `content_hash` is cleared until the new image is downloaded, so a stale caption is
  never reported as current.

## 4. Automatic tracking (`src/avatars/tracker.ts`)

### 4.1 Which messages

Called fire-and-forget from the shared ingest path in `app.ts` (`handleInbound`,
next to the identity upsert; never blocks routing, errors logged and swallowed)
when all hold:

- `[avatars].auto_caption = true`;
- the event is live (not backfetch, not a gap backfetch), `role = 'user'`, the
  sender is not the agent itself (`isSelf`), not a webhook;
- the timeline's resolved visibility mode is not `isolated`, and the room is not in
  `deny_rooms`;
- the session provider has `capabilities.avatars` and a `ChannelClient` with
  `resolveAvatar`.

### 4.2 Change detection

- **Discord**: the normalizer records `SenderInfo.avatarKey` (the CDN URL the
  channel client would resolve: member avatar → user avatar → default, the same
  derivation function, shared) from the gateway payload, so detection is a string
  compare with the stored row, no request.
- **Matrix** (and any provider without `avatarKey` on events): when the stored
  row's `checked_at` is older than `recheck_interval_ms`, call
  `channelClient.resolveAvatar` (local member state, cheap) and compare.
- A per-process in-flight set keyed `(provider, user, scope)` prevents duplicate
  work from a burst of messages.

### 4.3 On a change or a missing caption

1. Download via `AvatarRef.download` or the shared `FetchClient` (the same path and
   limits as the tool), sniff, hash. Reuse the existing `avatar_images` row when the
   hash is known (no new caption: dedup). Else write the file and insert a row with
   `caption_status = 'pending'`.
2. Upsert `user_avatars` (`avatar_key`, `source`, `content_hash`, `checked_at`,
   `changed_at` when the key differs).
3. Notify the caption pool.

No avatar (`null`) ⇒ row with `avatar_key = null`; unknown user ⇒ nothing stored.
A failed download records `last_error` and is retried on the next eligible message
after `recheck_interval_ms`.

## 5. Captioning (`src/captioning/` pool, new claim source)

- The pool gains a second claim source, `avatar_images` rows with
  `caption_status = 'pending'`, claimed by the same CAS pattern
  (`caption_attempts` incremented in the claim, `max_retries` honoured, stale
  `processing` reset on startup). **Priority**: trigger-group media first, then
  other message media, then avatars.
- Exactly one image per request; the configured image prompt is replaced by a
  dedicated avatar prompt (`[captioning.avatar].prompt`, default: "Describe this
  profile picture in one or two sentences: what it shows, art style, notable
  details. No preamble.") and `max_chars` (default 300). Same image caption chain
  (global baseline client; avatar captions are shared across agents, so there is
  no owning agent).
- Usage ledger: one `caption` row per request with consumer `avatar_caption`
  and no session. Refusals: the existing caption refusal routing (§8j) applies with
  site `caption`.

## 6. Tool changes

### 6.1 `avatar`

- Every resolution the tool performs updates `user_avatars` / `avatar_images`
  (the download already happens; hashing is free), regardless of
  `auto_caption`.
- `action: "describe"` **without** `prompt`: per distinct image, return the stored
  caption when complete (line marked `(cached)`); otherwise caption it now with the
  avatar prompt (one request, same client as the pool, ledger row attributed to the
  session), and store the result in `avatar_images` so it is never redone. A row the
  pool is currently processing is waited on for up to 30 s, else captioned directly.
- With `prompt`: unchanged (one request per avatar, not cached).

### 6.2 `member_info`

- New optional parameter `avatar: boolean` (default `true`). When true and the
  provider supports avatars:
  - Text: `Avatar: <caption> (since <changed_at date>)`, or
    `Avatar: set, caption pending`, or `Avatar: none`. The raw avatar URL line stays.
    When the cached row is missing or older than `recheck_interval_ms`, the tool
    resolves live first (same code path as the tracker, so it also fills the cache
    and queues a caption).
  - Image: when the reply model accepts images and `[avatars].member_info_image`,
    one image block of the current avatar, longest side
    `member_info_image_px`, conditioned like `read_image`. One image never exceeds a
    model's `max_images` (minimum 1).
  - An avatar fetch failure degrades to text with the reason; never fails the call.
- `avatar: false` skips both (for id/name-only lookups).

## 7. Activation

- `member_info` description gains "and their current avatar (caption + image)";
  the `avatars` and `channel-ops` skills say that `member_info` shows the cached
  caption and that `avatar(action:"describe")` without a prompt is cached and
  cheap, while a `prompt` costs one request per avatar. No new always-on surface
  beyond the `member_info` description words.

## 8. Tests

Migration idempotency; tracker gating (auto_caption off, backfetch, self, webhook,
isolated, deny_rooms); Discord avatarKey compare with no request; Matrix recheck
throttle; content-hash dedup (two users, one caption row); key change clears
`content_hash` until download; pool claim priority and one-image-per-request;
`avatar` describe cached vs miss (stores result) vs prompt (not cached);
`member_info` text variants, image attach gated on vision and config, `avatar:false`,
fetch failure degrades.

## Implementation notes (deviations)

- **Ledger "consumer"**: `usage_events` has no consumer column. A pool avatar caption
  is a `class = 'caption'` row with no session and no timeline whose `ref` is
  `avatar_caption:<content hash>`; the caption request's own `ref` (fallback logs) is
  `avatar:<hash>`. The tool's on-demand caption is billed like other tool captions
  (`recordToolUsage`, `toolName: "avatar"`).
- **`local_path`** is the file name relative to `<data_dir>/avatars/`
  (`<hash>.<ext>`), not a path carrying the data dir, so moving the data dir keeps the
  rows valid.
- **`ChannelClient.avatarScope`** (new, optional): the tracker and `member_info`
  must know the channel scope before resolving, to read the stored row. Discord: the
  guild id (undefined in DMs); Matrix: the room id.
- **Scope bookkeeping**: a resolution whose source is global (`profile`, `global`,
  `default`, or no avatar) also deletes the user's row for the channel scope it was
  resolved from, so a removed per-room / per-guild avatar stops being "current". A
  failed resolve (not a failed download) keeps the stored avatar and only stamps
  `checked_at` + `last_error`.
- **Tracker gates**: edits are skipped too. "Not backfetch" is enforced structurally
  (backfetched history is inserted by the backfetch coordinators and never reaches
  `handleInbound`) and explicitly by checking the stored row's
  `timeline_events.is_backfetch`. Because the hook sits next to the identity upsert,
  messages in inactive timelines (§7b activation gate) are not tracked, like the
  identity upsert.
- **Discord `avatarKey`** is derived only when the payload decides it: it needs the
  author's avatar hash and, in a guild, the member payload (`message.member`);
  webhooks and guild messages without a member payload carry none and fall back to
  the `recheck_interval_ms` path. `DiscordMessageData` gains `authorAvatar`,
  `authorDiscriminator`, `memberAvatar`; the derivation (`discordAvatarRef`) moved to
  `src/discord/avatar.ts` and is re-exported from the channel client. The key is
  stored in `event_json` with the rest of `SenderInfo`.
- **On a detected change** the tracker re-resolves through `resolveAvatar` (one REST
  call per actual change on Discord) instead of building a ref from the event's key,
  so the tracker, `member_info` and the tool share one resolution path.
- **`member_info` text**: when the avatar section is shown, the raw reference line is
  `Avatar URL: <ref> (avatar tool: view, save or describe it)` (the caption line owns
  `Avatar:`); `avatar: false` and providers without the cache keep the old single
  `Avatar: <ref> (avatar tool: …)` line. Extra variants: `Avatar: set, could not fetch
  it (<reason>)` (download/resolve failure), `Avatar: set, no caption (captioning
  failed)`, `Avatar: unknown` (the provider could not resolve the user). The date is
  the agent-timezone date (`agentDateStamp`). An attached image adds `(avatar image
  attached)`; a failed attach adds `(avatar image not attached: <reason>)`. The image is
  attached when the session's per-request image limit is unset or at least 1.
- **`avatar` describe without a prompt** looks up each distinct content hash once
  (two users or two keys with the same bytes share one request) and marks a caption
  `(cached)` whenever this call made no request for it (including one it waited on
  while the pool captioned it). A `failed` row is re-captioned on demand.
- **Refusals**: besides the client's hard-refusal routing (site `caption`), a soft
  `[[refusal_fallback]]` rule judges avatar captions before they are stored (agent
  null, timeline null), and the observe-only output checks see each stored caption,
  as for media captions.
- **Animated avatars** are captioned from their first frame (image processing), never
  converted to video: one image per request.
- **Pipeline monitor**: avatar rows publish no activity events and have no counts
  (console UI was a non-goal).
- **Config bounds**: `member_info_image_px` 16–2048, `recheck_interval_ms` ≥ 0,
  `[captioning.avatar].max_chars` ≥ 1.

