# Media Hosting for Providers Without Native Upload

**Status**: PARTIALLY IMPLEMENTED. The built part is documented in
ARCHITECTURE.md §6d "Hosted attachments" (and the `send_message` schema notes);
this spec stays the design for the rest.

Built (minimal first version):

- §8.2 role fix: IRC self-echoes are `role: "assistant"` and merge into the
  send row through `ingestOwnEcho`.
- §8.2 migration (schema v35, `cleanupIrcSelfEchoDuplicates`): existing self
  "user" IRC twins deleted with their references moved to the send row, twinless
  ones converted to `role = 'assistant'` in place.
- §8.1: `media` is omitted from `send_message` when `maxAttachmentsPerMessage`
  is 0; IRC `send()` throws instead of dropping attachments.
- §3.1/§3.2 `MediaHost` interface and the `directory` backend (random names,
  atomic write, 0644, `max_bytes`, `types`, startup probe), without retention.
- §4 `[media_hosts.<name>]` and `[irc].media_host` config and validation.
- §4.3 capabilities and §5.2 hosted IRC send (upload all, then body plus URL
  lines; nothing sent on any failure).

Still open:

- §8.2 DM self-echo key built from the peer.
- §5.3 metadata stripping (`strip_metadata`).
- §3.2 retention (`retention_days`) and its sweep.
- §5.4 hosted attachments recorded on the send row, and the enrichment skip of
  the event's own hosted URLs.
- §5.2 receipt carrying the hosted attachment list.
- §3.3 other backends.

Original target ARCHITECTURE.md homes: §6d (IRC provider send path), a new
"Media hosts" subsection next to the `[media]` config reference, §10
(`send_message`), and the enrichment section that covers assistant echo
enrichment.

**Guiding constraint**: a generic, default-off upstream feature. A deployment
without a `[media_hosts]` block behaves exactly as today, except for the two
bug fixes in §8, which apply everywhere.

---

## 1. Problem

Some chat platforms have no way to upload a file. IRC is the current one: a
message is a line of text. Today the agent on such a platform still gets the
`send_message` `media` parameter (`maxAttachmentsPerMessage = 0` is ignored by
the schema builder), and the IRC provider's `send()` silently drops
`message.attachments`. A media-only send even returns a success receipt for a
message that never went out. The agent believes it posted an image and nobody
saw anything.

The native way to share a file on such platforms is a link to a copy hosted
somewhere. This spec adds that as a transparent attachment path: the provider
uploads each attachment to a configured **media host** and appends the
resulting URLs to the message.

## 2. Goals and non-goals

Goals:

- **Transparent.** The agent uses `send_message` `media` exactly as on Matrix
  and Discord. No new tool, no extra call, no platform-specific instructions.
  Hosting is an implementation detail of delivering an attachment.
- **Consistent with attachments.** Whatever `media` accepts today (a workspace
  path or an http(s) URL) is hosted the same way native providers upload it: a
  URL is downloaded and re-hosted, never passed through. An agent that only
  wants to share a link writes the URL in the message text, as it already can.
- **Pluggable backends.** A small `MediaHost` interface with named,
  configurable instances. v1 ships one backend (`directory`); others are
  additions, not redesigns.
- **Default off, never assumed.** Without a configured host the provider
  advertises no attachment capability, the `media` parameter is absent, and the
  workspace templates (`attachments` condition, see §6) say to share a URL.
- **Private by default.** Unguessable file names that leak nothing about the
  source file; image metadata stripped.

Non-goals (v1):

- Hosting as a fallback for native providers (e.g. a Discord file over the
  upload size limit). The interface allows it later; v1 wires only providers
  with no native upload.
- Third-party host backends (S3-compatible, multipart form upload services).
  Sketched in §3.3 so the interface is shaped for them; not built.
- Per-account hosts. `ProviderCapabilities` are static per provider instance
  (IRC spec D5), so the host is configured per provider block (§4.2).
- Re-encoding video or audio to strip metadata (§5.3).

## 3. The media host layer

### 3.1 Interface

`src/media-hosts/` (new):

```ts
interface MediaHostUpload {
  localPath: string;      // resolved file (resolveMedia output)
  mimeType: string;
  mediaType: "image" | "video" | "audio" | "file";
  sizeBytes: number;
}

interface HostedMedia {
  url: string;            // public URL to append to the message
  bytes: number;          // stored size (after metadata stripping)
  mimeType: string;       // stored type (stripping may change nothing; recorded anyway)
  expiresAt?: number;     // when the backend knows it (retention, third-party TTL)
}

interface MediaHost {
  readonly name: string;           // the [media_hosts.<name>] key
  readonly maxBytes: number;
  accepts(mimeType: string): boolean;
  upload(file: MediaHostUpload): Promise<HostedMedia>;
}
```

A registry built at startup from `[media_hosts.*]` maps names to instances.
Providers receive their resolved `MediaHost` (or none) at construction.

### 3.2 `directory` backend (v1)

Writes the file into a local directory that the operator serves with any
static web server, and returns `base_url + "/" + name`.

- **Name**: 22 characters of base62 from 16 random bytes, plus an extension
  derived from the stored MIME type (`.png`, `.jpg`, `.gif`, `.webp`, `.mp4`,
  `.webm`, `.mp3`, `.ogg`, …). The original filename and the source URL never
  appear in the public URL.
- **Write**: to a temp name in the same directory, `fsync`, then `rename` into
  place, so the web server never serves a partial file. Mode `0644`.
- **Retention** (optional `retention_days`): an hourly sweep deletes files in
  the directory older than the limit, by mtime. Only names matching the
  generated pattern are touched, so other files an operator keeps there are
  safe. Off by default (files are kept forever).
- **Startup check**: the directory must exist and be writable (probe write and
  delete), else a startup error naming the host. The backend never checks that
  `base_url` actually serves the directory; that is operator wiring, documented
  in §7.

### 3.3 Future backends (not built)

Sketches to keep the interface honest:

- `s3`: any S3-compatible store (AWS, R2, MinIO, B2); `bucket`, `prefix`,
  `endpoint`, `region`, credentials, `public_base_url`; retention via the
  bucket's lifecycle rules.
- `http_form`: a multipart POST to a third-party upload service, with
  configurable field name and response parsing (URL as plain body or a JSON
  path). Operators accept that service's retention and content rules.

## 4. Configuration

### 4.1 `[media_hosts.<name>]`

```toml
[media_hosts.main]
kind = "directory"
path = "./var/media-host"               # where files are written
base_url = "https://media.example.org"  # public URL prefix that serves `path`
max_bytes = 26214400                    # optional; default 25 MiB
types = ["image", "video", "audio"]     # optional; default all three ("file" opt-in)
strip_metadata = true                   # optional; default true (images, §5.3)
retention_days = 30                     # optional; default unset = keep forever
```

Schema: `MediaHostSchema` as a `StrictObject` with `kind` as a literal union
(`"directory"` in v1), following the `[retrieval.rerank.providers.*]`
registry convention. `base_url` must be an absolute `http(s)` URL without a
query or fragment; a trailing slash is normalised away.

### 4.2 Provider opt-in

```toml
[irc]
media_host = "main"
```

A provider-level key, because capabilities are provider-level (D5). Startup
validation: a `media_host` that names no `[media_hosts.*]` block is a fatal
error in the existing "names no [x.*] block; defined: …" form. In v1 only the
IRC provider reads the key; the schema adds it only to `IrcSchema`.

### 4.3 Capabilities

With a host configured, the IRC provider's static capabilities become:

| Field | No host (today) | With host |
|---|---|---|
| `maxAttachmentsPerMessage` | 0 | 4 |
| `mediaUpload` | false | true |
| `voiceMessages` | false | false |

`4` keeps one message from turning into a wall of link lines. `mediaUpload` is
currently read by nothing (and is inconsistent: Discord sets it false); this
spec gives it a meaning for hosted providers only and does not change Discord.

## 5. Send path

### 5.1 `send_message`

Two changes in `src/tools/send-message.ts`:

1. When `maxAttachmentsPerMessage` is `0`, the `media` parameter is **omitted
   from the schema** (bug fix, §8). With a host it is present with
   `maxItems = 4`, exactly as on Discord.
2. Nothing else. Resolution stays in the tool (`resolveMedia`: workspace path
   or guarded URL download into a temp file, size-capped by
   `[media].download_size_limit`), and the provider still receives
   `OutboundMessage.attachments` with `localPath` set. The temp files are
   unlinked by the tool after `send()` returns, so hosting must finish inside
   `send()`.

The cross-channel tools (`send_dm`, `send_to_channel`) build their schema from
the *origin* provider's capabilities, not the destination's. That is an
existing inaccuracy; this spec makes it visible but doesn't fix it. A
destination without upload capability rejects attachments with the §5.2 error.

### 5.2 IRC `send()`

1. **No attachments**: unchanged.
2. **Attachments and no host**: throw
   `IRC cannot upload files: resend without media, or put a link in the text`.
   No PRIVMSG is sent (bug fix, §8: today they are dropped silently).
3. **Attachments and a host**: upload every attachment **before** sending
   anything. For each: reject a type the host doesn't accept or a size over
   `max_bytes` (error names the file, the limit and the accepted types);
   strip metadata (§5.3); `host.upload()`. If any upload fails, already-written
   files are left for retention, nothing is sent, and `send()` throws
   `could not host <filename>: <reason>; resend without media or try again`.
   The agent sees this as a normal tool error.
4. **Compose**: the body, then each URL on its own line. On IRC each line is a
   separate PRIVMSG, so the links land as their own messages and never get
   split mid-URL by byte chunking. A media-only send is just the URL lines.
5. **Receipt**: unchanged (the first line's external id), plus the hosted
   attachment list for §5.4.

### 5.3 Metadata stripping

With `strip_metadata = true` (default), images go through sharp before
upload: `.rotate()` to bake in EXIF orientation, then re-encoded in their
original format (JPEG with mozjpeg at a high quality, PNG lossless, WebP and
GIF with `animated: true` so animations survive). sharp writes no metadata
unless asked, so GPS, camera and author fields are dropped. Decode guards are
the same as the inference pipeline's (`src/media/image.ts` pixel limits, SVG
refused). An image sharp can't decode is uploaded unchanged with a warning
(the alternative, refusing, would make a valid file unpostable). Video and
audio are uploaded byte-for-byte in v1 (stripping their metadata needs ffmpeg
and is a follow-up).

### 5.4 Timeline record and self-enrichment

Today the send-side assistant row carries no attachments, so a hosted image
would appear in history only as a bare URL. With hosting:

- The send-side row records the attachments as `AttachmentMeta` with
  `remoteUrl` = the hosted URL (no `localPath`; the temp file is gone). The
  agent's context then shows it posted an image, like on native providers.
- The enrichment worker skips any body URL that equals a `remoteUrl` of an
  attachment on the same event, in every URL-driven stage (link previews,
  linked media download, FxTwitter, YouTube, 4chan). Without this, the bot's
  own echo would re-download and re-preview its own image. Captioning of the
  bot's own media keeps following `caption_assistant_messages` / `caption_all`
  as today.

This depends on IRC echoes merging into the send row (§8.2).

## 6. Prompt guidance

The workspace templates already branch on the `attachments` condition
(`maxAttachmentsPerMessage > 0`, `src/workspace/conditions.ts`). With a host
configured, IRC sessions get the normal attachment guidance; without one, the
"share a link as a plain URL" alternative. No template change is needed. The
`voiceMessages` branch keeps `as_voice` hidden on IRC.

## 7. Operator wiring (documented, not code)

The `directory` backend only writes files. The operator serves `path` at
`base_url` with any static server. Recommended server settings, documented in
the config reference:

- Serve only files, with no directory listing.
- Serve only the media extensions the host can produce; everything else 404.
- `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: default-src 'none'; img-src 'self'; media-src 'self'`,
  so nothing served can run script even if a file is mislabelled.
- Long cache lifetimes are safe: names are content-independent and never reused.

## 8. Bug fixes that ship with this (apply without a host too)

### 8.1 Silent attachment drop

As in §5.1 and §5.2: `media` is absent from the schema when
`maxAttachmentsPerMessage = 0`, and a provider that can't upload throws
instead of reporting success for a message it never sent.

### 8.2 IRC self-echoes are stored twice (live defect)

`normalizeIrcMessage` hardcodes `role: "user"` for every event, including the
echo of the bot's own message (`sender.isSelf: true`). The echo therefore
misses the `ingestOwnEcho` merge branch (which requires
`role === "assistant" && sender.isSelf`) and is inserted as a second row with
the same external id. Every bot message on IRC exists twice: once as the
assistant send row, once as a self "user" row, which then renders in later
contexts as a separate message.

Fix: `role: "assistant"` when `isSelf`, matching the Matrix and Discord
normalizers, so echoes merge by `(provider, external_id)`. A multi-line send's
later lines carry their own external ids. They are stored as separate
assistant rows, which matches what the channel saw (separate messages). For
DMs, the self-echo's timeline key must be built from the **target** (the peer),
not the self sender id. Otherwise the bot's DM echoes land in a timeline keyed
by its own id.

Migration (data-only, idempotent): delete IRC rows that are self "user" rows
duplicating an assistant row with the same `(provider, external_id,
timeline_key)`, using the same reference remapping as the v1→v2
`cleanupAssistantEchoDuplicates` step (summary lineage, job bounds,
compaction cursors, enrichment artifacts, `chat_index` cascade). Self "user"
rows with no assistant twin are converted to `role = 'assistant'` in place.

## 9. Tests

- Media host registry: config validation (unknown kind, bad `base_url`, unknown
  `media_host` reference, unwritable path at startup).
- `directory` backend: name format and entropy, extension from MIME, atomic
  write, mode, retention sweep touches only generated names.
- Metadata stripping: EXIF GPS removed, orientation baked, animated GIF/WebP
  keep their frames, undecodable image passes through with a warning.
- `send_message` schema: `media` absent at 0 attachments, `maxItems` with a
  host.
- IRC send: no-host attachment → error and nothing sent; type and size
  rejection; one failed upload → nothing sent; URLs on their own lines; the
  media-only send; the receipt.
- Timeline: send row carries hosted attachments; enrichment skips the event's
  own hosted URLs in every URL stage.
- §8.2: self-echo merges into the send row (no duplicate); DM self-echo key is
  the peer's; the migration deletes twins, converts orphans, and is
  idempotent.
- Default-off invariant: a config without `[media_hosts]` produces the same
  tool schema and templates as before, apart from §8.1.

## 10. Implementation sequencing

1. §8.2 (self-echo role, DM key, migration). Independent, and it fixes a live
   defect, so it can ship first on its own.
2. §8.1 plus the `MediaHost` interface, registry, config and the `directory`
   backend.
3. IRC hosted send (§5.2, §5.3), capabilities (§4.3), timeline record and
   enrichment skip (§5.4).
4. ARCHITECTURE.md and CHANGELOG in the same commits as the code; this spec's
   status flips to IMPLEMENTED in the last one.
