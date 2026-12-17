---
name: image-edit
description: Edit, modify, or compose existing images, or generate non-anime, general-purpose, or text-heavy images via `image_edit`. Use when asked to edit a picture, combine reference images, render legible text/posters, or generate non-anime art (not for finding existing art — that's `danbooru`).
tools:
  - image_edit
requires_any_tools:
  - image_edit
---

# Image Editing & General Generation (`image_edit`)

**Purpose:** Edit or compose existing images, or generate general-purpose / photorealistic / text-heavy images using a multimodal natural-language image model. One call produces one image saved to the workspace; deliver it with `send_message`.

## Quick Reference

Reference-guided generation (prefer passing 1–3 reference images in `images[]` whenever targeting a specific character, outfit, or visual look — not only for in-place edits):

```json
{
  "prompt": "Use the character's face, hairstyle, and overall design from the first image, but draw them in a completely new pose and setting: sitting by a sunlit café window wearing a dark wool coat.",
  "images": ["refs/character.png"],
  "aspect_ratio": "2:3",
  "image_size": "2K"
}
```

Edit an image (pass `images` + clear natural-language edit instruction):

```json
{
  "prompt": "Change the sky to a starry night and add warm streetlights; keep the building, road, and people unchanged.",
  "images": ["generated-images/street.jpg"]
}
```

Compose from multiple references:

```json
{
  "prompt": "Place the character from the first image into the snowy café from the second image, matching the warm indoor lighting.",
  "images": ["refs/character.png", "refs/cafe.jpg"],
  "aspect_ratio": "3:2",
  "image_size": "2K"
}
```

Generate from text (non-anime / general / text rendering):

```json
{
  "prompt": "A vintage travel poster reading \"MOUNT FUJI\" in bold cream sans-serif across the top, crisp screenprint texture, muted indigo and coral palette",
  "aspect_ratio": "2:3",
  "image_size": "2K"
}
```

## Prompt Craft (Natural Language — NOT Booru Tags)

This backend expects **descriptive natural language**, not comma-separated booru tags:

- **Describe the scene naturally:** subject, action, setting, medium/style (photo, oil painting, vector graphic, 3D render), lighting, framing, and mood.
- **Editing — state BOTH what changes and what to preserve:** `"Recolor the jacket to dark green; keep her face, pose, lighting, and background identical."` Without a preservation clause the model may redraw too much.
- **Multi-reference edits:** refer to inputs explicitly by order (`"the character from the first image"`, `"the background from the second image"`).
- **Text rendering:** put exact words in double quotes and specify placement and style.
- **No negative prompt parameter:** phrase constraints positively or via preservation clauses.

## Quotas & Delivery

- Check the **image tool quotas** line returned when this skill was loaded. If the user is out of quota on `image_edit`, tell them when it resets or switch to an available alternative skill if appropriate.
- **Delivery is two-step:** `image_edit` saves the file and returns an inline preview, but does **not** post it. Call `send_message` with `media: "<returned path>"` once the result looks right.
