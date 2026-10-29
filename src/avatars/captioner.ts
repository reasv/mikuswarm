/**
 * Avatar captions (ARCHITECTURE.md §7a "Avatar captions"): one plain caption per
 * unique avatar image, stored on its `avatar_images` row and reused everywhere.
 * Exactly one image per request, with the dedicated avatar prompt and length
 * limit, on the global (baseline) image caption client — avatar captions are
 * shared across agents, so no agent owns them.
 *
 * Two entry points share one request path:
 *   - the caption worker pool (`processClaimed`): rows it claimed from the
 *     `pending` queue; usage goes to the ledger with no session;
 *   - the `avatar` tool (`describe`): a cache hit returns the stored caption; a
 *     miss captions now (ledger row attributed to the calling session) and
 *     stores the result so it is never redone.
 */
import type { InferenceClient } from "../captioning/inference-client.js";
import type { RawTokenUsage } from "../agent/usage.js";
import type { JobSoftRefusalRedo } from "../refusals/jobs.js";
import { isRefusalExhausted, markRefusalExhausted } from "../refusals/fetch.js";
import type { Logger } from "../observability/index.js";
import type { AvatarImageRow, AvatarStore } from "./store.js";

export const DEFAULT_AVATAR_CAPTION_PROMPT =
  "Describe this profile picture in one or two sentences: what it shows, art style, notable details. No preamble.";
export const DEFAULT_AVATAR_CAPTION_MAX_CHARS = 300;
/** How long `describe` waits on a row the pool is captioning before captioning it itself. */
export const AVATAR_DESCRIBE_WAIT_MS = 30_000;

export interface AvatarCaptionResult {
  caption: string;
  model: string;
  logicalModelId: string;
  provider: string | null;
  usage: RawTokenUsage | null;
  cost: number | null;
}

/** Bills one caption request (also a refused/discarded one). */
export type AvatarCaptionRecorder = (result: AvatarCaptionResult, image: AvatarImageRow) => void;

export interface AvatarCaptionerOptions {
  store: AvatarStore;
  /** The global image caption client. Absent = no image caption model: avatars are never captioned. */
  client?: InferenceClient;
  /** `[captioning.avatar].prompt`. */
  prompt: string;
  /** `[captioning.avatar].max_chars`. */
  maxChars: number;
  /** `[captioning].max_retries`: total attempts before a row fails terminally. */
  maxRetries: number;
  /** Pool ledger sink: one `caption` usage row per request, no session. */
  recordUsage?: AvatarCaptionRecorder;
  /** Soft refusals of captions (site `caption`, spec REFUSAL-HANDLING §5.2.3). */
  softRefusal?: () => JobSoftRefusalRedo | undefined;
  /** Observe-only output checks on each stored caption. */
  onCaptioned?: (result: AvatarCaptionResult) => void;
  logger?: Logger;
  /** Test seams. */
  waitMs?: number;
  pollMs?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AvatarCaptioner {
  constructor(private readonly options: AvatarCaptionerOptions) {}

  get available(): boolean {
    return this.options.client !== undefined;
  }

  get store(): AvatarStore {
    return this.options.store;
  }

  /** One caption request for one image. */
  private request(image: AvatarImageRow, model?: string): Promise<AvatarCaptionResult> {
    const client = this.options.client;
    if (!client) throw new Error("no image caption model is configured");
    return client.caption({
      filePath: this.options.store.pathOf(image),
      mimeType: image.mime_type ?? "image/png",
      filename: image.local_path,
      prompt: this.options.prompt,
      maxChars: this.options.maxChars,
      context: "pipeline",
      ref: `avatar:${image.content_hash}`,
      timelineKey: null,
      ...(model ? { model } : {}),
    });
  }

  /**
   * Caption a row already claimed (`processing`) and store the result. Judged
   * first when a soft refusal rule could act; a judged refusal re-captions on the
   * rule's model (the discarded caption still billed); every entry spent throws a
   * refusal-exhausted error. Throws on failure without touching the row's status.
   */
  async captionClaimed(image: AvatarImageRow, record = this.options.recordUsage): Promise<string> {
    let result = await this.request(image);
    const redo = this.options.softRefusal?.();
    if (redo) {
      for (;;) {
        const decision = await redo.artifact({
          site: "caption",
          kind: "caption",
          text: result.caption,
          timelineKey: null,
          servedModel: result.logicalModelId,
          wireModel: result.model,
        });
        if (decision.action === "accept") break;
        record?.(result, image);
        if (decision.action === "exhausted") {
          throw markRefusalExhausted(
            new Error(`caption refused: every entry of refusal rule "${decision.rule}" refused (${decision.checkCode})`),
          );
        }
        result = await this.request(image, decision.pin.model);
      }
    }
    const caption = result.caption.trim();
    await this.options.store.setCaptionResult(image.content_hash, caption, result.model, result.usage, result.cost);
    record?.(result, image);
    if (!redo) {
      try {
        this.options.onCaptioned?.(result);
      } catch {
        /* observe-only */
      }
    }
    return caption;
  }

  /** After a failed attempt: terminal at `max_retries` (or a spent refusal rule), else back to `pending`. */
  private async settleFailure(image: AvatarImageRow, error: unknown): Promise<void> {
    const terminal = image.caption_attempts >= this.options.maxRetries || isRefusalExhausted(error);
    await this.options.store.setCaptionStatus(image.content_hash, terminal ? "failed" : "pending", errorMessage(error));
  }

  /** Pool path: caption one claimed row; failures settle the row's status and are rethrown. */
  async processClaimed(image: AvatarImageRow): Promise<void> {
    try {
      await this.captionClaimed(image);
    } catch (error) {
      await this.settleFailure(image, error).catch(() => {});
      throw error;
    }
  }

  /**
   * Tool path (`avatar` describe without a prompt): the stored caption when
   * complete; a row the pool is processing is waited on (up to 30 s), else
   * captioned now with `record` billing the request, and stored.
   */
  async describe(contentHash: string, record?: AvatarCaptionRecorder): Promise<{ caption: string; cached: boolean }> {
    const store = this.options.store;
    const waitMs = this.options.waitMs ?? AVATAR_DESCRIBE_WAIT_MS;
    const pollMs = this.options.pollMs ?? 500;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const image = store.getImage(contentHash);
      if (!image) throw new Error("the avatar image is not in the cache");
      if (image.caption_status === "complete" && image.caption !== null) return { caption: image.caption, cached: true };
      if (!this.available) throw new Error("no image caption model is configured, so describe is unavailable (use view or save)");
      if (image.caption_status === "processing" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        continue;
      }
      const claimed = await store.claimOne(contentHash, image.caption_status === "processing");
      if (!claimed) continue; // lost a race: re-read
      try {
        return { caption: await this.captionClaimed(claimed, record), cached: false };
      } catch (error) {
        await this.settleFailure(claimed, error).catch(() => {});
        throw error;
      }
    }
  }
}
