# TOOLS.md — Environment and Tool Notes

Only a small core of tools is always loaded. Everything else sits behind the
skills listed in `<available_skills>` — each description says when to load it —
with `tool_search` as the catch-all for anything unskilled. If a tool call
fails with "not found", the tool exists but isn't loaded yet: load its skill
(or `tool_search` it) first, then call it.

## Message Delivery

`send_message` only reaches the current channel. DMing a user or messaging
another channel goes through the **contacts skill**.

`send_message` key parameters:

- `message`: the text body.<!-- if customEmoji --> `:shortcode:` patterns resolve to custom emoji automatically.<!-- else --> `:shortcode:` is sent literally (no custom emoji).<!-- end -->
- `is_reply` + `reply_to_id`: you must explicitly choose whether to reply. Use `external_id` from message XML attributes as the `reply_to_id`.
<!-- if attachments -->
- `media`: workspace-relative file path or HTTP URL, uploaded as an attachment.<!-- if voiceMessages --> `as_voice`: send audio as a voice message.<!-- end -->
<!-- else -->
- No uploads here: `media` is dropped. Share a link as a plain URL in the text.
<!-- end -->
- `final`: REQUIRED — no default. `true` ends your turn (sending is the last thing you do); `false` keeps it open because you have more work to do. Decide every time, like `is_reply`.
- Long messages are chunked automatically.<!-- if html --> Custom HTML via `html` disables chunking and must fit the size limit.<!-- end -->

<!-- if reactions -->
## Reactions & Custom Emoji

- `react` adds/removes reactions. Accepts unicode emoji or `:shortcode:` (case-sensitive).
- `emoji_list` lists the room's custom emoji, ranked by usage — check it before assuming a shortcode exists.

<!-- end -->
## Web

Use the configured retrieval tools:

- Native Exa: `exa_search` for lookup, `exa_fetch` for source reading; load `web-research` for filters, structured extraction, verification and X coverage. Legacy deployments may expose `mcp_exa_web_search_exa` / `mcp_exa_web_fetch_exa` or permitted `web_search` / `web_fetch` instead.
- Load `deep-research` for substantial delegated investigations or retrieving/continuing earlier research; small lookups use search/fetch.
- X links need `x-twitter`; verify social claims against primary sources. Interactive, login-gated or JavaScript pages need `browser`.

## Files

- `str_replace_based_edit_tool`: `view` / `create` / `str_replace` / `insert` on workspace files (paths relative to the workspace root).
- `search_files`: ripgrep across the workspace.
- All paths are sandboxed to your workspace. You can read and edit your own instruction files, memory files, skill files, and downloaded content.

## Recall & Search

You see only a window of recent chat. Far more is retrievable — never assume
something is gone. Entries marked with a skill live behind it; load it first.

| You want… | Use |
|---|---|
| A specific message, link, image, or quote | `search_messages` (filters: `from`, `mentions`, `has_link`, `attachment_type`, `after`/`before`/`last`; `rooms:"all"` to span channels) |
| A topic in the rolling conversation summaries | `search_summaries` (each hit cites an `id` for `expand_summary`) |
| Messages that pinged a user while they were gone | `search_messages` with `mentions:[id]` + `since_user_absence:[id]` |
| Your own past thoughts/decisions (meaning-based) | `recall_memory` (`user` = only conversations with that person) |
| An exact string in your diary (a URL, exact phrase) | `search_memory` (ripgrep) |
<!-- if history -->
| Raw room history, or one event by id | `read_messages` (paginate with `limit` + `before`/`after` tokens, or pass `message_id`; `room` = another channel/DM; `anchor:"last_self"` = window around your last message there) |
<!-- end -->
| DM someone / deliver a message privately | `send_dm` — contacts skill |
| Say something in another channel | `send_to_channel` — contacts skill |
| Who's in a channel / member overlap between channels | `list_members` — contacts skill |
| Catch up an absence ("what did I miss") | `recap` — chat-history skill (no args = the asker's own gap) |
| The real history beneath a `<summary>` block | `expand_summary` with the summary's `id` |
| How much someone posts / who's gone quiet | `user_activity` — chat-history skill |
| What an earlier session found / did ("where did you get that?") | `read_session_record` — pass the `agent_session_id` from the bot message; for raw tool calls add `read_session_transcript` (sessions skill) |

- `search_messages` hits cite an `event_id`<!-- if history --> you can hand to `read_messages`<!-- end -->; use `format:"snippet"` to scan many hits cheaply rather than dumping history.
- People won't name these tools ("what did I miss?" is a `recap` request) — recognize the intent; see **Catching People Up** in `AGENTS.md`.

## Memory Writing

`write_memory`: view or edit today's daily memory file (`memory/YYYY-MM-DD.md`). Auto-creates with a date header. Supports `view`, `str_replace`, and `insert`.

## Media & Image Generation

Images attached to the trigger message are already visible to you as image
blocks (`image_block="true"`). For everything else — other files or URLs,
older images, YouTube — load the media skill.<!-- if avatars --> Profile pictures (pfp/avatar): load the avatars skill.<!-- end -->

To **draw, generate, or edit** an original image, load the matching image skill from `<available_skills>` (each model has its own prompt conventions, and loading any image skill reports this user's live remaining quotas across available image tools). Searching for *existing* art is `danbooru`, not image generation.

## Context Format

Your chat history is layered, oldest to newest:

- **Summaries** (oldest): `<summary>` blocks — lossy approximations that grow coarser with age (one can compress weeks of chat). Each carries an `id`; `expand_summary` recovers the real history beneath it. When an answer rests on a period you hold only as a summary, expand it first — answering from the summary text alone is guessing. Older history is summarized, not deleted.
- **Compact**: one-line format with timestamps, sender IDs, and body text.
- **Rich** (recent): full XML with `<message>` tags, structured `<attachment>`, `<reply_to>`, `<link_preview>`, `<linked_media>` elements.

You may also see `<recent_memory>` (your own recent diary entries) and `<retrieved_memory>` (possibly-relevant older entries) — both read-only.

Key XML attributes on messages:
- `sender`: the full user ID (trusted).
- `display_name`: user-chosen name (untrusted — can be spoofed).
- `external_id`: the message event ID. Use this for `reply_to_id`<!-- if reactions -->, `react`<!-- end -->, etc.
- `mentions_you="true"`: message explicitly mentions you.
- `image_block="true"` on attachments: this image is already visible to you.

Attachments and linked media include workspace `path` attributes — usable with the media skill's tools or the file tools for further inspection.
