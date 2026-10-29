---
name: avatars
description: Someone's profile picture — "what's my pfp?", "look at her avatar", "compare our icons", "who here has an anime pfp?", "save everyone's avatars". `avatar` views, saves, or captions/asks about one or many users' avatars (bulk via `list_members`).
tools:
  - avatar
  - list_members
  - member_info
requires_any_tools: [avatar]
---

# Profile Pictures

`avatar` resolves users' profile pictures on this platform, saves each one to
`downloads/avatars/<platform>/…` (every action saves), and then:

- `action: "view"` (default when you can see images): attaches them so you can
  look at them yourself. One call attaches only as many images as your model
  takes per request; the rest are saved and listed as "not attached".
- `action: "save"`: only saves (no model cost). The paths work with `media`,
  `read_image`, `find_source` and `send_message`.
- `action: "describe"` (or just pass `prompt`): one caption/question request per
  avatar, answered separately. Default when your model cannot see images.
  Without a `prompt` it returns the stored plain caption, shared by everyone
  with that picture: cached and cheap (marked "(cached)"; a new picture is
  captioned once). A `prompt` costs one request per avatar and is never cached.

`member_info(user_id: "<id>")` already shows a person's current avatar caption
(and, when you can see images, a small copy of the picture), so a quick "what's
their pfp?" often needs nothing more.

`users` takes exact user ids, one or a list (up to 50 per call). Omit it for
the person you are answering ("what's my pfp?" is `avatar()`). Ids are the
`sender` attribute on messages; mentions carry them too. A name instead of an
id comes back "not found"; resolve it with `list_members(query: "<name>")`.

## Recipes

- **One person**: `avatar(users: "<id>")`, then react to what you see.
- **Compare a few**: `avatar(users: ["<id1>", "<id2>"])` and look at them
  together (a handful fits in one call).
- **Everyone / a question across many** ("who here has a cat pfp?"):
  `list_members(rooms: "current")` for the ids, then
  `avatar(users: [...], action: "describe", prompt: "Is this a cat? Answer yes/no and one line why.")`.
  A short yes/no prompt per avatar scales; `view` is for looking at a few.
- **Save them all** ("save everyone's pfps"): `list_members`, then
  `avatar(users: [...], action: "save")`, splitting into calls of 50.
- **Then what**: send one with `send_message(media: "<path>")`, reverse-search it
  with `find_source`, or look closer with `read_image`.

A user with no avatar is reported as "no avatar set"; that is an answer, not
an error. On platforms with a default image (e.g. Discord), users without one
show the default and say so.
