import path from "node:path";
import type { MediaAssetRow, Storage } from "../storage/index.js";
import type { InferenceClient } from "./inference-client.js";
import type { MediaModality } from "./describe.js";
import { isAnimatedImage, convertAnimatedToVideo, extractFirstFrame } from "./animated.js";
import type { RawTokenUsage } from "../agent/usage.js";
import type { JobSoftRefusalRedo } from "../refusals/jobs.js";
import { isRefusalExhausted, markRefusalExhausted } from "../refusals/fetch.js";

export interface CaptionWorkerOptions {
  storage: Storage;
  clients: Map<MediaModality, InferenceClient>;
  workspaceRoot: string;
  /**
   * Unified-ledger sink (spec USAGE-COST-LIMITS §3.1): emits one class='caption'
   * `usage_events` row per completed caption, alongside the atomic
   * `media_assets.caption_*` write. Detached enrichment — no session attribution.
   * Optional so tests construct a bare worker.
   */
  recordUsage?: (
    result: { model: string; logicalModelId: string; provider: string | null; usage: RawTokenUsage | null; cost: number | null },
    asset: MediaAssetRow,
  ) => void;
  /**
   * Output checks (spec REFUSAL-HANDLING §5.2.3): told of every persisted
   * caption so the caption text is judged off the pipeline's path.
   */
  onCaptioned?: (asset: MediaAssetRow, result: { caption: string; model: string; logicalModelId: string }) => void;
  /**
   * Soft refusals (spec REFUSAL-HANDLING §5.2.3): the asset's refusal walk when a
   * soft rule could act on its caption. The caption is then judged before it is
   * persisted; a judged refusal discards it and re-captions on the rule's
   * model; every entry spent = no caption (the asset fails, never re-run).
   */
  softRefusal?: (asset: MediaAssetRow) => JobSoftRefusalRedo | undefined;
}

type CaptionResult = Awaited<ReturnType<InferenceClient["caption"]>>;

function mimeTypeDefault(modality: MediaModality): string {
  switch (modality) {
    case "image": return "image/jpeg";
    case "video": return "video/mp4";
    case "audio": return "audio/mpeg";
  }
}

export class CaptionWorker {
  constructor(private readonly options: CaptionWorkerOptions) {}

  /**
   * Persist the caption result atomically to `media_assets.caption_*` and emit
   * the unified-ledger row (spec USAGE-COST-LIMITS §3.1). Single funnel for all
   * three caption paths so the ledger write can never be forgotten on one.
   */
  private async persist(
    asset: MediaAssetRow,
    result: { caption: string; model: string; logicalModelId: string; provider: string | null; usage: RawTokenUsage | null; cost: number | null },
    opts: { judged?: boolean } = {},
  ): Promise<void> {
    await this.options.storage.updateCaptionResult(asset.id, result.caption, result.model, result.usage, result.cost);
    this.options.recordUsage?.(result, asset);
    if (opts.judged) return;
    try {
      this.options.onCaptioned?.(asset, result);
    } catch {
      /* observe-only: a check can never fail a caption */
    }
  }

  /**
   * Persist a caption, judging it first when a soft refusal rule could act
   * (spec REFUSAL-HANDLING §5.2.3): a judged refusal re-captions on the rule's
   * entry (`recaption`), the discarded caption still billed; exhausted → the
   * asset fails terminally with no caption.
   */
  private async finish(
    asset: MediaAssetRow,
    first: CaptionResult,
    recaption: (model: string) => Promise<CaptionResult>,
  ): Promise<void> {
    const redo = this.options.softRefusal?.(asset);
    if (!redo) return this.persist(asset, first);
    let result = first;
    for (;;) {
      const decision = await redo.artifact({
        site: "caption",
        kind: "caption",
        text: result.caption,
        timelineKey: asset.timeline_key ?? null,
        servedModel: result.logicalModelId,
        wireModel: result.model,
      });
      if (decision.action === "accept") return this.persist(asset, result, { judged: true });
      // The refused caption was billed: its ledger row stays.
      this.options.recordUsage?.(result, asset);
      if (decision.action === "exhausted") {
        throw markRefusalExhausted(
          new Error(`caption refused: every entry of refusal rule "${decision.rule}" refused (${decision.checkCode})`),
        );
      }
      result = await recaption(decision.pin.model);
    }
  }

  /**
   * Caption one media asset.
   *
   * @param asset - The asset to caption.
   * @param workspaceRootOverride - Per-asset workspace root (spec
   *   MULTI-AGENT-SUPPORT §7.4). When provided, used instead of the
   *   constructor-level `workspaceRoot` — agents mode supplies the owning
   *   agent's resolved root here so `local_path` resolves to the correct file.
   *   Absent = legacy mode (uses `this.options.workspaceRoot`).
   * @param clientsOverride - Per-asset client map (spec PER-AGENT-MODEL-OVERRIDES
   *   Phase 2). When provided, used instead of the constructor-level `clients` —
   *   agents mode supplies the owning agent's resolved clients here. Absent =
   *   all assets share the constructor-level map (legacy / no-override behavior).
   */
  async process(asset: MediaAssetRow, workspaceRootOverride?: string, clientsOverride?: Map<MediaModality, InferenceClient>): Promise<string> {
    const root = workspaceRootOverride ?? this.options.workspaceRoot;
    const absolutePath = path.join(root, asset.local_path!);
    const modality = asset.media_type as MediaModality;
    const effectiveClients = clientsOverride ?? this.options.clients;

    if (modality === "image" && await isAnimatedImage(absolutePath)) {
      return this.processAnimatedImage(asset, absolutePath, effectiveClients);
    }

    const client = effectiveClients.get(modality);
    if (!client) {
      throw new Error(`No inference client configured for modality: ${modality}`);
    }

    const request = {
      filePath: absolutePath,
      mimeType: asset.mime_type ?? mimeTypeDefault(modality),
      filename: asset.original_filename ?? path.basename(asset.local_path!),
      context: "pipeline" as const,
      ref: asset.id,
      timelineKey: asset.timeline_key ?? null,
    };
    const result = await client.caption(request);

    await this.finish(asset, result, (model) => client.caption({ ...request, model }));
    return asset.event_id;
  }

  private async processAnimatedImage(asset: MediaAssetRow, absolutePath: string, clients: Map<MediaModality, InferenceClient>): Promise<string> {
    const videoClient = clients.get("video");
    if (videoClient) {
      const converted = await convertAnimatedToVideo(absolutePath);
      if (converted) {
        try {
          const request = {
            filePath: converted.path,
            mimeType: converted.mimeType,
            filename: asset.original_filename ?? path.basename(asset.local_path!),
            context: "pipeline" as const,
            ref: asset.id,
            timelineKey: asset.timeline_key ?? null,
          };
          const result = await videoClient.caption(request);
          await this.finish(asset, result, (model) => videoClient.caption({ ...request, model }));
          return asset.event_id;
        } catch (error) {
          if (isRefusalExhausted(error)) throw error;
          const msg = error instanceof Error ? error.message : String(error);
          console.warn(`[captioning] Video captioning failed for animated image ${asset.id}, falling back to first-frame: ${msg}`);
        } finally {
          await converted.cleanup();
        }
      }
    }

    const imageClient = clients.get("image");
    if (!imageClient) {
      throw new Error("No inference client configured for image fallback");
    }

    const firstFrame = await extractFirstFrame(absolutePath);
    const { writeFile, unlink } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { randomBytes } = await import("node:crypto");
    const tmpPath = path.join(tmpdir(), `miku-frame-${randomBytes(8).toString("hex")}.jpg`);
    await writeFile(tmpPath, firstFrame);

    try {
      const request = {
        filePath: tmpPath,
        mimeType: "image/jpeg",
        filename: asset.original_filename ?? path.basename(asset.local_path!),
        context: "pipeline" as const,
        ref: asset.id,
        timelineKey: asset.timeline_key ?? null,
      };
      const result = await imageClient.caption(request);
      await this.finish(asset, result, (model) => imageClient.caption({ ...request, model }));
      return asset.event_id;
    } finally {
      await unlink(tmpPath).catch(() => {});
    }
  }
}
