# User avatars: view, save, caption and ask about profile pictures

**Status**: IMPLEMENTED — superseded by ARCHITECTURE.md §10 "Avatar tool" (plus the
§6 `ChannelClient`/provider capability notes and the §9a `avatars` condition key);
retained for review. Deviations from this text are recorded in the "Implementation
notes" section at the end.

## 1. Problem

The agent cannot get at anyone's profile picture. `member_info` prints a raw avatar
reference on Matrix (an `mxc://` URI that no tool can fetch: media downloads are
keyed by event, and the content repository needs authenticated media) and nothing at
all on Discord (`memberInfo` never fills `avatarUrl`). So "what's my pfp?", "look at
her avatar", "who here has an anime avatar?" or "save everyone's pfps" all dead-end:
the agent cannot see the image, cannot save it to the workspace, and cannot hand it
to the captioning model.

## 2. Goals and non-goals

Goals:

- One tool, `avatar`, that resolves one **or many** users' avatars on the current
  platform and, per call, either attaches them as image blocks (`view`), saves them
  to the workspace (`save`), or runs one captioning/VQA request **per avatar**
  (`describe`).
- Every resolved avatar is saved to the workspace regardless of action, so the path
  can be reused with `media`, `read_image`, `send_message`, `find_source`, etc.
- Image blocks never exceed what the serving model chain accepts in one request
  (§5.2). This is a hard requirement.
- Generic across providers: a small optional `ChannelClient` capability. Matrix and
  Discord implement it; IRC does not (the protocol has no avatars).
- Discoverable: a new `avatars` skill, dual-homed in `media` and `channel-ops`, plus
  cheap always-on pointers (§7).

Non-goals:

- Changing other users' avatars, or the bot's own (`set_profile` already covers that).
- Avatar history / change tracking.
- Avatars from other platforms than the session's (a Discord session cannot fetch a
  Matrix user's avatar). Users are resolved through the session's own provider.
- Multi-image captioning requests. Caption/VQA models handle one image per request
  reliably; batching several images into one caption request is explicitly out.

## 3. Provider contract

New optional `ChannelClient` method and types in `src/types.ts`:

```ts
/** Where a resolved avatar comes from. */
export type AvatarSource =
  | "room"      // Matrix per-room member avatar (m.room.member avatar_url)
  | "profile"   // Matrix global profile avatar (user not in the room, or no per-room one)
  | "server"    // Discord per-guild member avatar
  | "global"    // Discord user avatar
  | "default";  // platform default image (Discord embed avatars): the user set none

export interface AvatarRef {
  userId: string;
  displayName?: string;
  source: AvatarSource;
  /** Stable identity of the image (mxc URI or CDN URL); equal refs are fetched once. */
  key: string;
  /** Public http(s) URL, when one exists (Discord CDN). Fetched via FetchClient. */
  url?: string;
  /**
   * Provider-side download for refs with no public URL (Matrix mxc). Writes the
   * image to `outputPath`; throws when the payload exceeds `maxBytes`.
   */
  download?(outputPath: string, maxBytes: number): Promise<{ contentType?: string; sizeBytes: number }>;
}

interface ChannelClient {
  // … existing members …
  /**
   * Resolve a user's avatar. `null` = the user exists but has no avatar (and the
   * platform has no default image); `undefined` = no such user. Absent on
   * platforms without avatars (IRC).
   */
  resolveAvatar?(userId: string): Promise<AvatarRef | null | undefined>;
}
```

`ProviderCapabilities` gains `avatars?: boolean` (Matrix, Discord: `true`; IRC:
absent). It gates tool registration (§5.6) and becomes the condition key `avatars`
in `PROMPT_CONDITION_KEYS` (§7).

### 3.1 Matrix

New native NAPI method `userAvatar(requestJson)` on `MatrixCoreClient`
(`native/crates/matrix-core`), request `{ roomId?, userId, outputPath?, sizeLimit? }`:

1. Resolve: if `roomId` is known and the user has a member event there, use the
   member's `avatar_url` (`source: "room"`); otherwise
   `client.account().fetch_user_profile_of(user_id)` → `avatar_url`
   (`source: "profile"`). A 404 / M_NOT_FOUND from the profile endpoint is "no such
   user"; a profile with no `avatar_url` is "no avatar".
2. Download (only when `outputPath` is set): `client.media().get_media_content` with
   `MediaSource::Plain(mxc)` and `MediaFormat::Thumbnail(scale 512×512)` (avatars are
   small in practice; the thumbnail bounds a hostile multi-MB "avatar"), falling back
   to `MediaFormat::File` when the server has no thumbnail. Authenticated media is
   used automatically by the SDK when the server supports it. Reject when the result
   exceeds `sizeLimit`. Write to `outputPath`.
3. Response `{ status: "ok" | "none" | "not_found", source?, mxcUri?, displayName?,
   contentType?, sizeBytes? }`.

`MatrixChannelClient.resolveAvatar` calls it once without `outputPath` to resolve
and returns a ref whose `download` calls it again with `outputPath` (the second call
re-resolves, which is cheap: member state is cached locally). `key` = the mxc URI.
`MatrixMemberInfo.avatarUrl` stays as is; `member_info` text appends a pointer (§7).

### 3.2 Discord

`DiscordChannelClient.resolveAvatar(userId)`:

- In a guild: `GET /guilds/{g}/members/{u}`. Member `avatar` hash set →
  `https://cdn.discordapp.com/guilds/{g}/users/{u}/avatars/{hash}.png?size=512`
  (`source: "server"`); else user `avatar` →
  `https://cdn.discordapp.com/avatars/{u}/{hash}.png?size=512` (`"global"`).
- Not a guild member (404) or in a DM: `GET /users/{u}` for the global avatar; 404
  there → `undefined` (no such user).
- No hash at all → the default embed avatar
  `https://cdn.discordapp.com/embed/avatars/{i}.png`, `i = (BigInt(id) >> 22n) % 6n`
  for migrated usernames (discriminator `"0"`), else `discriminator % 5`
  (`source: "default"`).
- `.png` is requested even for animated (`a_…`) hashes: the CDN serves the first
  frame, which is what the model can use anyway.
- `displayName`: nick → global_name → username.

The tool downloads Discord refs through the session `FetchClient` (egress guard,
proxy, limiter), exactly like `read_image` URLs.

`memberInfo` additionally fills `avatarUrl` with the resolved CDN URL (closes the
existing gap where `member_info` said nothing on Discord).

### 3.3 IRC

No `resolveAvatar`, no `avatars` capability. The tool is not registered for IRC
sessions; the skill and TOOLS.md lines are behind `<!-- if avatars -->`.

## 4. Storage layout

Every successfully fetched avatar is written to
`downloads/avatars/<provider>/<slug>.<ext>` in the session workspace:

- `<slug>` = the user id made filesystem-safe (`[^A-Za-z0-9._-]` → `_`, trimmed to
  100 chars) plus `--<8 hex of sha256(provider + userId)>` so two ids that sanitize
  alike never collide (same scheme as user profiles, §10 "User profile tools").
- `<ext>` from the sniffed bytes (`sniffImageMime`), never from the URL.
- Overwritten on each call (avatars change; the newest one is the truth). Written
  atomically (temp file + rename).
- A fetched body that is not an image (sniff fails) is deleted and reported per user.

## 5. The `avatar` tool (`src/tools/avatar.ts`)

### 5.1 Parameters

```ts
{
  users?: string | string[];   // exact user ids; default: the trigger sender
  action?: "view" | "save" | "describe";
  prompt?: string;             // describe only: question or caption instruction
}
```

- `users` accepts a single string or an array (tolerates the naive call), max 50
  after de-duplication. Omitted → the trigger message's sender ("what's my pfp?").
- `action` default: `view` when the reply model sees images, else `describe`.
- `prompt` without `action` implies `describe`. `prompt` with `view`/`save` is an
  error that names `action: "describe"`.

### 5.2 `view`: image blocks bounded by the model's limits

Per call, attach at most `viewLimit` image blocks:

```
viewLimit = min(AVATAR_VIEW_HARD_CAP (= 8),
                min over the session's reply chain members that accept images of
                  their `max_images`, when any member sets one)
```

- The chain is the session's resolved fallback chain (per-agent ladder), not just
  the head: a fallover to a member with a smaller cap must not silently drop the
  blocks this call attached. Text-only members are ignored (they never receive
  images). Computed once per session in `app.ts` via a new factory resolver
  `resolveSessionMaxImages(sessionType, timelineKey): number | undefined`.
- Each image is conditioned exactly like `read_image` (shared helper extracted from
  `src/tools/read-image.ts`: SVG rasterize / pixel budget / `image_input_bytes`
  base64 cap). Bytes are per image, so the per-image cap is unchanged.
- Users beyond `viewLimit` are still resolved and saved; their result lines say
  `saved, not attached (this model takes at most N images per request)` and the
  result footer names the follow-ups: call again with the remaining ids, or
  `action: "describe"`.
- Several users sharing one image (same `key`, e.g. Discord defaults) attach it once
  and list every user against it.
- When the reply model has no image input, `view` runs as `describe` and the result
  says so (no error, one call).

The per-request history cap (`max_images`, image-cap.ts) still applies on top: the
newest images win, so the blocks this call attaches are kept and older history
images are the ones replaced by placeholders. That is the intended trade-off.

### 5.3 `save`

Resolve + download + write only. Result: one line per user with path, source,
dimensions and MIME. No model or caption cost.

### 5.4 `describe`: one captioning request per avatar

- Uses the session's image caption client (the same per-agent
  `sessionCaptionClients.get("image")` `media` uses) with `prompt` (default: the
  configured image caption prompt).
- **One request per distinct image**, never a multi-image request. Concurrency 2
  (bounded so a 50-user call does not flood the caption provider); results are
  reported in input order.
- Each request writes the usage-ledger row through `recordToolUsage` exactly like
  `media` (feeds the per-session cost ceiling), `context: "tool"`.
- A per-avatar caption failure (refusal, provider error) is reported on that user's
  line; the rest continue.

### 5.5 Result shape

Text first, then image blocks in the same order as their `[image k]` tags:

```
avatar: 3 users, action=view (attached 2 of 2 found; limit 4 per request)
1. @alice:example.org (Alice) — room avatar, 512×512 png → downloads/avatars/matrix/… [image 1]
2. @bob:example.org (Bob) — profile avatar, 256×256 jpeg → downloads/avatars/matrix/… [image 2]
3. @carol:example.org — no avatar set
```

`details`: `{ action, viewLimit, results: [{ userId, status, source?, path?, mimeType?, width?, height?, attached?, caption?, error? }] }`.

### 5.6 Registration, classes and budgets

- Registered when the session has a `channelClient` whose provider has
  `capabilities.avatars` and the client implements `resolveAvatar`; deferred, declared
  by skills (§7).
- Effect class: read-only (`side-effects.ts`), like `read_image`/`media`; workspace
  writes under `downloads/` are not chat side effects (same as `youtube_fetch`
  downloads).
- `resumeWorkExempt: true` (regenerable by re-calling, like `media`).
- Download size limit: the session's `downloadSizeLimit`, and at most 10 MiB per
  avatar.

### 5.7 Errors (actionable)

- Unknown user (`undefined` from the provider) or a display name passed instead of an
  id: that user's line says `not found — pass the exact id (the sender attribute on
  their messages), or resolve the name with list_members(query: "<name>")`.
  Other users in the call still proceed.
- Over 50 users: error naming the count and the limit ("split into calls of 50").
- No avatar: `no avatar set` (not an error).

## 6. Bulk entry points

"Save everyone's pfps" / "who here has a cat avatar?": `list_members(rooms:
"current")` gives the ids, then `avatar(users: [...], action: "save" | "describe",
prompt: "Is this a cat? Answer yes/no and one line why.")`. For questions across many
users, `describe` with a yes/no-style prompt scales (one cheap caption per avatar);
`view` is for looking at a handful. The skill says this explicitly.

## 7. Activation and discovery

**Entry points walked:**

1. "what's my pfp?" / "what do you think of my avatar?" → the words pfp/avatar/
   profile picture/icon match the `avatars` skill description → `load_skill` →
   `avatar()` (no args: defaults to the sender, action `view`).
2. "look at @bob's avatar" → same skill; `sender` ids are in the rich context and
   mentions carry ids.
3. "save everyone's pfps" / "who has an anime pfp?" → skill → its bulk recipe:
   `list_members` then `avatar(users, action)`.
4. Agent calls `member_info` (channel-ops) and sees `Avatar: … (avatar tool: view,
   save or describe it)` → `avatar` is in channel-ops too, so it is already enabled.
5. Agent in the `media` skill wanting a profile image → `avatar` is declared there
   and the SKILL.md has one line on it.

**Skill layout:**

- New `templates/workspace/skills/avatars/SKILL.md`, whole body behind
  `<!-- if avatars -->` where text would be wrong elsewhere. Description,
  trigger-first: *"Someone's profile picture: 'what's my pfp?', 'look at her
  avatar', 'compare our icons', 'who here has an anime pfp?', 'save everyone's
  avatars'. `avatar` views, saves, or captions/asks about one or many users' avatars
  (bulk via `list_members`)."* Tools: `avatar`, `list_members`, `member_info`.
- `media` skill: declare `avatar`; one line: "Profile pictures: `avatar` (see the
  avatars skill)".
- `channel-ops` skill: declare `avatar`; fix the `member_info` line (it claims roles,
  join date, presence, which no provider returns) and add the avatar pointer.

**Always-on surface (counted):**

- `TOOLS.md` Media section: one sentence inside `<!-- if avatars -->`:
  "Profile pictures (pfp/avatar): load the avatars skill." (~12 tokens, platforms
  with avatars only).
- Skills index: one description line for `avatars` (~55 tokens).
- No immediate-core slot: every entry point is an explicit ask, so the skill
  description is the retrieval cue.

**Backstops:** "tool not found → load its skill" covers a half-remembered `avatar`
call; per-user errors in §5.7 cover wrong ids.

## 8. Tests

- Unit: arg normalization (string/array/default sender/dedupe/cap 50/prompt⇒describe),
  `viewLimit` computation (min over image-capable members, hard cap, no member cap),
  overflow lines, shared-key de-dup, non-vision `view`→`describe`, describe issues one
  caption call per distinct image with concurrency ≤ 2 and ledger rows, per-user
  error isolation, file layout + slug collision, non-image body rejected.
- Discord: avatar URL derivation (server / global / default old+new discriminator,
  animated hash → png) with a mocked REST.
- Matrix: `MatrixChannelClient.resolveAvatar` against a mocked native binding.
- Conditions: `avatars` key resolves true on Matrix/Discord, false on IRC.
- Native: build passes; the NAPI method is exercised through the mocked binding in
  unit tests (live homeserver behaviour is verified on deploy).

## Implementation notes (deviations)

- `resolveSessionMaxImages(sessionType, timelineKey, sessionId?)` takes the session id:
  `create()` records the cap over every model the session can reach (default chain,
  routed cascade, per-user preferences, refusal-rule entries, resumed pin), and the tool
  reads it at call time. Without a recorded session it falls back to the default chain
  as specified. Wider than §5.2's "the session's resolved fallback chain", so that a
  per-user preference or refusal switch can never exceed the limit either.
- The `avatars` skill uses `requires_any_tools: [avatar]` instead of wrapping its body
  in `<!-- if avatars -->`: the skill is then not listed at all where the tool is absent
  (IRC), so its description line costs nothing there. The `media` / `channel-ops` lines
  and the `TOOLS.md` sentence are behind `<!-- if avatars -->` as specified.
- `users` also tolerates a JSON-array string, a comma list and Discord `<@id>` mentions.
- The native response adds `format` (`thumbnail` | `file`). `contentType` is never set
  (the SDK's media API returns bytes only); the tool sniffs the bytes as specified.
- Matrix and Discord reject a value that is not an id of their form (`@local:server`,
  an all-digit snowflake) locally as "no such user", so a display name gets the §5.7
  "not found" line instead of a native/REST error.
