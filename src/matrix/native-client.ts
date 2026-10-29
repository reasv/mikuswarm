import { NativeMatrixCoreClient } from "./native-binding.js";
import type {
  MatrixChannelInfo,
  MatrixChannelInfoRequest,
  MatrixCreatePollRequest,
  MatrixCreatePollResult,
  MatrixDeleteMessageRequest,
  MatrixDeleteMessageResult,
  MatrixDownloadMediaRequest,
  MatrixDownloadMediaResult,
  MatrixEditMessageRequest,
  MatrixEditMessageResult,
  MatrixEmojiUsageRequest,
  MatrixJoinRequest,
  MatrixJoinResult,
  MatrixLinkPreviewResult,
  MatrixListEmojiRequest,
  MatrixListPinsRequest,
  MatrixListReactionsRequest,
  MatrixMemberInfo,
  MatrixMemberInfoRequest,
  MatrixRoomMember,
  MatrixRoomMembersRequest,
  MatrixMessageSummary,
  MatrixMessageSummaryRequest,
  MatrixNativeConfig,
  MatrixNativeDiagnostics,
  MatrixNativeEvent,
  MatrixPinsResult,
  MatrixPinMessageRequest,
  MatrixPollVoteRequest,
  MatrixPollVoteResult,
  MatrixReactRequest,
  MatrixReactResult,
  MatrixReactionSummary,
  MatrixReadMessagesRequest,
  MatrixReadMessagesResult,
  MatrixResolveLinkPreviewsRequest,
  MatrixResolveTargetRequest,
  MatrixResolveTargetResult,
  MatrixSendRequest,
  MatrixSendResult,
  MatrixSetProfileRequest,
  MatrixSetProfileResult,
  MatrixTypingRequest,
  MatrixUploadMediaRequest,
  MatrixUploadMediaResult,
  MatrixUserAvatarRequest,
  MatrixUserAvatarResult,
} from "./native-types.js";
import { decodeNativeDiagnostics, decodeNativeEvents, decodeSendResult } from "./events.js";

type NativeBindingClient = {
  start(configJson: string): string;
  stop(): void;
  pollEvents(): string;
  diagnostics(): string;
  sendMessage(requestJson: string): Promise<string>;
  resolveTarget(requestJson: string): Promise<string>;
  joinRoom(requestJson: string): Promise<string>;
  readMessages(requestJson: string): Promise<string>;
  downloadRoomKeysForRoom(roomId: string): Promise<void>;
  messageSummary(requestJson: string): Promise<string>;
  editMessage(requestJson: string): Promise<string>;
  deleteMessage(requestJson: string): Promise<string>;
  pinMessage(requestJson: string): Promise<string>;
  unpinMessage(requestJson: string): Promise<string>;
  listPins(requestJson: string): Promise<string>;
  memberInfo(requestJson: string): Promise<string>;
  roomMembers(requestJson: string): Promise<string>;
  channelInfo(requestJson: string): Promise<string>;
  uploadMedia(requestJson: string): Promise<string>;
  downloadMedia(requestJson: string): Promise<string>;
  userAvatar(requestJson: string): Promise<string>;
  reactMessage(requestJson: string): Promise<string>;
  listReactions(requestJson: string): Promise<string>;
  recordCustomEmojiUsage(requestJson: string): void;
  listKnownShortcodes(requestJson: string): string;
  resolveLinkPreviews(requestJson: string): Promise<string>;
  setTyping(requestJson: string): Promise<void>;
  setProfile(requestJson: string): Promise<string>;
  createPoll(requestJson: string): Promise<string>;
  pollVote(requestJson: string): Promise<string>;
};

export class MatrixNativeClient {
  readonly #client: NativeBindingClient;

  constructor() {
    this.#client = new NativeMatrixCoreClient() as unknown as NativeBindingClient;
  }

  start(config: MatrixNativeConfig): MatrixNativeDiagnostics {
    return decodeNativeDiagnostics(this.#client.start(JSON.stringify(config)));
  }

  stop(): void {
    this.#client.stop();
  }

  diagnostics(): MatrixNativeDiagnostics {
    return decodeNativeDiagnostics(this.#client.diagnostics());
  }

  pollEvents(): MatrixNativeEvent[] {
    return decodeNativeEvents(this.#client.pollEvents());
  }

  async sendMessage(request: MatrixSendRequest): Promise<MatrixSendResult> {
    return decodeSendResult(await this.#client.sendMessage(JSON.stringify(request)));
  }

  async resolveTarget(request: MatrixResolveTargetRequest): Promise<MatrixResolveTargetResult> {
    return parseNativeJson(await this.#client.resolveTarget(JSON.stringify(request)), "resolveTarget");
  }

  async joinRoom(request: MatrixJoinRequest): Promise<MatrixJoinResult> {
    return parseNativeJson(await this.#client.joinRoom(JSON.stringify(request)), "joinRoom");
  }

  async readMessages(request: MatrixReadMessagesRequest): Promise<MatrixReadMessagesResult> {
    return parseNativeJson(await this.#client.readMessages(JSON.stringify(request)), "readMessages");
  }

  /**
   * Pull every backed-up megolm session for `roomId` from the server-side key
   * backup into the crypto store (per-room, bounded). No-op when no backup or
   * backup decryption key is available.
   */
  async downloadRoomKeysForRoom(roomId: string): Promise<void> {
    await this.#client.downloadRoomKeysForRoom(roomId);
  }

  async messageSummary(request: MatrixMessageSummaryRequest): Promise<MatrixMessageSummary | null> {
    return parseNativeJson(await this.#client.messageSummary(JSON.stringify(request)), "messageSummary");
  }

  async editMessage(request: MatrixEditMessageRequest): Promise<MatrixEditMessageResult> {
    return parseNativeJson(await this.#client.editMessage(JSON.stringify(request)), "editMessage");
  }

  async deleteMessage(request: MatrixDeleteMessageRequest): Promise<MatrixDeleteMessageResult> {
    return parseNativeJson(await this.#client.deleteMessage(JSON.stringify(request)), "deleteMessage");
  }

  async pinMessage(request: MatrixPinMessageRequest): Promise<MatrixPinsResult> {
    return parseNativeJson(await this.#client.pinMessage(JSON.stringify(request)), "pinMessage");
  }

  async unpinMessage(request: MatrixPinMessageRequest): Promise<MatrixPinsResult> {
    return parseNativeJson(await this.#client.unpinMessage(JSON.stringify(request)), "unpinMessage");
  }

  async listPins(request: MatrixListPinsRequest): Promise<MatrixPinsResult> {
    return parseNativeJson(await this.#client.listPins(JSON.stringify(request)), "listPins");
  }

  async memberInfo(request: MatrixMemberInfoRequest): Promise<MatrixMemberInfo> {
    return parseNativeJson(await this.#client.memberInfo(JSON.stringify(request)), "memberInfo");
  }

  /**
   * The currently-joined members of a room (§9e, `user_activity` `include_silent`).
   * The native layer fetches members from the server first if a lazy-loading/encrypted
   * room hasn't synced them yet, so this works even where membership was never eagerly
   * loaded.
   */
  async roomMembers(request: MatrixRoomMembersRequest): Promise<MatrixRoomMember[]> {
    return parseNativeJson(await this.#client.roomMembers(JSON.stringify(request)), "roomMembers");
  }

  async channelInfo(request: MatrixChannelInfoRequest): Promise<MatrixChannelInfo> {
    return parseNativeJson(await this.#client.channelInfo(JSON.stringify(request)), "channelInfo");
  }

  /**
   * Human channel descriptor for prompt surfaces: the same `Name (Space)` label
   * the diary header uses plus the room's DM flag, both derived from a single
   * `channelInfo` call. `label` is `displayName ?? canonicalAlias ?? roomId`,
   * suffixed ` (parentSpaceName)` when the room has a legitimate, name-resolvable
   * parent space; `isDirect` is the room's direct-message flag. A thin wrapper over
   * `channelInfo` — no new NAPI binding (both fields ride the existing payload).
   */
  async channelContext(request: MatrixChannelInfoRequest): Promise<{ label: string; isDirect: boolean }> {
    const info = await this.channelInfo(request);
    const base = info.displayName ?? info.canonicalAlias ?? info.roomId;
    const label = info.parentSpaceName ? `${base} (${info.parentSpaceName})` : base;
    return { label, isDirect: info.isDirect };
  }

  /**
   * Human channel label for the diary header's `<ROOM>` token (ARCHITECTURE.md §9c).
   * Delegates to {@link channelContext} and keeps only the label.
   */
  async channelLabel(request: MatrixChannelInfoRequest): Promise<string> {
    return (await this.channelContext(request)).label;
  }

  async uploadMedia(request: MatrixUploadMediaRequest): Promise<MatrixUploadMediaResult> {
    return parseNativeJson(await this.#client.uploadMedia(JSON.stringify(request)), "uploadMedia");
  }

  async downloadMedia(request: MatrixDownloadMediaRequest): Promise<MatrixDownloadMediaResult> {
    return parseNativeJson(await this.#client.downloadMedia(JSON.stringify(request)), "downloadMedia");
  }

  /** Resolve (and with `outputPath`, download) a user's avatar (§10 "Avatar tool"). */
  async userAvatar(request: MatrixUserAvatarRequest): Promise<MatrixUserAvatarResult> {
    return parseNativeJson(await this.#client.userAvatar(JSON.stringify(request)), "userAvatar");
  }

  async reactMessage(request: MatrixReactRequest): Promise<MatrixReactResult> {
    return parseNativeJson(await this.#client.reactMessage(JSON.stringify(request)), "reactMessage");
  }

  async listReactions(request: MatrixListReactionsRequest): Promise<MatrixReactionSummary[]> {
    return parseNativeJson(await this.#client.listReactions(JSON.stringify(request)), "listReactions");
  }

  recordCustomEmojiUsage(request: MatrixEmojiUsageRequest): void {
    this.#client.recordCustomEmojiUsage(JSON.stringify(request));
  }

  listKnownShortcodes(request: MatrixListEmojiRequest = {}): string[] {
    return parseNativeJson(this.#client.listKnownShortcodes(JSON.stringify(request)), "listKnownShortcodes");
  }

  async resolveLinkPreviews(request: MatrixResolveLinkPreviewsRequest): Promise<MatrixLinkPreviewResult> {
    return parseNativeJson(await this.#client.resolveLinkPreviews(JSON.stringify(request)), "resolveLinkPreviews");
  }

  async setTyping(request: MatrixTypingRequest): Promise<void> {
    await this.#client.setTyping(JSON.stringify(request));
  }

  async setProfile(request: MatrixSetProfileRequest): Promise<MatrixSetProfileResult> {
    return parseNativeJson(await this.#client.setProfile(JSON.stringify(request)), "setProfile");
  }

  async createPoll(request: MatrixCreatePollRequest): Promise<MatrixCreatePollResult> {
    return parseNativeJson(await this.#client.createPoll(JSON.stringify(request)), "createPoll");
  }

  async pollVote(request: MatrixPollVoteRequest): Promise<MatrixPollVoteResult> {
    return parseNativeJson(await this.#client.pollVote(JSON.stringify(request)), "pollVote");
  }
}

function parseNativeJson<T>(payload: string, operation: string): T {
  const parsed = JSON.parse(payload) as unknown;
  if (isRecord(parsed) && typeof parsed.error === "string") {
    throw new Error(`Matrix native ${operation} failed: ${parsed.error}`);
  }
  return parsed as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
