---
name: image-novelai
description: Generate high-quality anime illustrations and multi-character scenes with NovelAI Diffusion via `image_novelai` (highest 1-shot anime consistency; subject to per-user quota). Use when asked to draw or generate anime art and the user has NovelAI quota available.
tools:
  - image_novelai
requires_any_tools:
  - image_novelai
---

# Anime Image Generation (`image_novelai`)

**Purpose:** Generate anime illustrations with NovelAI Diffusion (V4.5/V5). Supports Danbooru-style tags, natural language, emphasis weighting, dedicated multi-character conditioning (`characters`), negative prompts (`negative_prompt`), seed control, and img2img.

## Quick Reference

Single character / scene:

```json
{
  "prompt": "1girl, solo, silver hair, blue eyes, cozy library at dusk, warm lamplight, sitting by a rain-streaked window, reading a book, detailed background, masterpiece, best quality",
  "negative_prompt": "blurry, extra fingers, text, watermark",
  "aspect_ratio": "portrait"
}
```

Multi-character scene (use `characters` to prevent hair/outfit bleeding!):

```json
{
  "prompt": "2girls, rooftop at sunset, golden hour, orange sky, wind blowing hair, masterpiece, best quality",
  "characters": [
    {
      "prompt": "1girl, short black hair, red scarf, leaning on railing, smiling, looking at other girl",
      "x": 0.3,
      "y": 0.55
    },
    {
      "prompt": "1girl, long blonde hair, twin tails, holding a canned coffee, laughing",
      "x": 0.7,
      "y": 0.55
    }
  ],
  "aspect_ratio": "landscape"
}
```

## Prompt Craft (NovelAI-Specific)

- **Tag + prose hybrid:** Start with subject count & core tags (`1girl, solo`, character/series, pose, expression, outfit, setting, lighting), optionally followed by concise natural-language phrasing for specific interactions.
- **Emphasis syntax:** Use `{{stronger}}` (curly braces) to emphasize and `[[weaker]]` (square brackets) to de-emphasize — **do not** use `(tag:1.3)` SDXL weighting syntax here.
- **Multi-character scenes:** Put the shared scene, count (`2girls`, `1girl, 1boy`), lighting, and camera in `prompt`, and put each character's appearance/action in `characters[]` with optional `x`/`y` coordinates (`0.0`–`1.0`). This dramatically reduces color/trait bleeding.
- **Negative prompt (`negative_prompt`):** Appends to the base undesired-content defaults automatically (pass `replace_negative: true` only if you want full manual control). Keep additions targeted to what you actually want to suppress.
- **Aspect ratios:** `"portrait"` (`832x1216`, default), `"landscape"` (`1216x832`), `"square"` (`1024x1024`), `"3:4"`, `"4:3"`, `"9:16"`, `"16:9"`.
- **Variations:** Reuse the returned `seed` when iterating on the same composition.

## Quotas & Delivery

- Check the **image tool quotas** line returned when this skill was loaded. If the user has `0` remaining NovelAI quota (or NovelAI is unavailable for their tier), load an available local/alternative anime skill instead and re-prompt using **that** model's conventions.
- **Delivery is two-step:** call `send_message` with `media: "<returned path>"` once you've verified the inline preview.
