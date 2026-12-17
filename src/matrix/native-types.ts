export type MatrixThreadRepliesMode = "off" | "inbound" | "always";
export type MatrixReplyToMode = "off" | "first" | "all";
export type MatrixSyncState = "stopped" | "starting" | "ready" | "error";
export type MatrixVerificationState = "disabled" | "pending" | "verified";
export type MatrixKeyBackupState = "disabled" | "pending" | "enabled";
export type MatrixChatType = "direct" | "channel" | "thread";
export type MatrixMediaKind = "image" | "video" | "audio" | "file";
// The Synapse /preview_url scraper is the only preview source the native layer
// resolves in production. (The Rust FxTwitter branch is unreachable dead code —
// X.com enrichment lives in the TS layer; its "fx_twitter" source_kind is an
// enrichment constant in src/fxtwitter/types.ts, not a Matrix-layer member.)
export type MatrixLinkPreviewSourceKind = "synapse";

export type MatrixNativeConfig = {
  accountId: string;
  homeserver: string;
  userId: string;
  auth:
    | { mode: "password"; password: string }
    | { mode: "accessToken"; accessToken: string };
  recoveryKey?: string;
  deviceName?: string;
  initialSyncLimit: number;
  encryptionEnabled: boolean;
  defaultThreadReplies: MatrixThreadRepliesMode;
  replyToMode: MatrixReplyToMode;
  stateLayout: {
    rootDir: string;
    sessionFile: string;
    sdkStoreDir: string;
    cryptoStoreDir: string;
    mediaCacheDir: string;
    emojiCatalogFile: string;
    reactionsFile: string;
    logsDir: string;
  };
  roomOverrides: Record<
    string,
    {
      threadReplies?: MatrixThreadRepliesMode;
      requireMention?: boolean;
    }
  >;
};

export type MatrixNativeLifecycleStage =
  | "load_session"
  | "init_stores"
  | "restore_or_login"
  | "persist_session"
  | "init_crypto"
  | "restore_recovery"
  | "enable_backup"
  | "start_sync";

export type MatrixNativeEvent =
  | {
      type: "lifecycle";
      stage: MatrixNativeLifecycleStage;
      detail: string;
      at: string;
    }
  | {
      type: "sync_state";
      state: MatrixSyncState;
      at: string;
    }
  | {
      type: "outbound";
      roomId: string;
      messageId: string;
      threadId?: string;
      replyToId?: string;
      at: string;
    }
  | {
      type: "inbound";
      event: MatrixInboundEvent;
    }
  | {
      type: "reaction";
      event: MatrixReactionStreamEvent;
    };

export type MatrixNativeDiagnostics = {
  accountId: string;
  userId: string;
  deviceId: string;
  verificationState: MatrixVerificationState;
  keyBackupState: MatrixKeyBackupState;
  syncState: MatrixSyncState;
  lastSuccessfulSyncAt: string | null;
  lastSuccessfulDecryptionAt: string | null;
  startedAt: string | null;
};

export type MatrixSendRequest = {
  roomId: string;
  text: string;
  html?: string;
  replyToId?: string;
  threadId?: string;
};

export type MatrixSendResult = {
  roomId: string;
  messageId: string;
  threadId?: string;
};

export type MatrixTypingRequest = {
  roomId: string;
  typing: boolean;
  timeoutMs?: number;
};

export type MatrixResolveTargetRequest = {
  target: string;
  createDm?: boolean;
};

export type MatrixResolveTargetResult = {
  input: string;
  resolvedRoomId: string;
  canonicalTarget: string;
  isDirect: boolean;
  roomAlias?: string;
};

export type MatrixJoinRequest = {
  target: string;
};

export type MatrixJoinResult = {
  roomId: string;
  joined: boolean;
};

export type MatrixInboundMedia = {
  index: number;
  kind: MatrixMediaKind;
  body?: string;
  filename?: string;
  contentType?: string;
  sizeBytes?: number;
};

export type MatrixInboundMentions = {
  userIds?: string[];
  room?: boolean;
};

export type MatrixInboundEvent = {
  roomId: string;
  eventId: string;
  senderId: string;
  senderName?: string;
  roomName?: string;
  roomAlias?: string;
  chatType: MatrixChatType;
  body: string;
  msgtype?: string;
  formattedBody?: string;
  mentions?: MatrixInboundMentions;
  replyToId?: string;
  threadRootId?: string;
  /**
   * Relation metadata for this event. For an `m.replace` edit this is
   * `{ relType: "m.replace", eventId: <target> }` — the id of the message this
   * event edits — and `body`/`media` already hold the replacement
   * (`m.new_content`), not the `*` fallback. Absent for non-relating messages;
   * reply/thread relations are surfaced via `replyToId`/`threadRootId` instead.
   */
  relatesTo?: MatrixMessageRelatesTo;
  timestamp: string;
  media: MatrixInboundMedia[];
  /**
   * `true` when this event could not be decrypted (UTD). `body`/`media` are
   * empty; the TS renderer shows a human-client-style placeholder. Never set for
   * a normal decrypted event.
   */
  undecryptable?: boolean;
  /** Megolm session id whose key is missing, when known. Diagnostic only. */
  sessionId?: string;
  /**
   * Stable lowercase code for *why* decryption failed, when known (mapped from
   * the SDK `UnableToDecryptReason`). Always absent on the live path. Diagnostic
   * only.
   */
  utdReason?: string;
};

export type MatrixMessageRelatesTo = {
  relType?: string;
  eventId?: string;
};

export type MatrixMessageSummary = {
  eventId: string;
  sender: string;
  senderName?: string;
  body: string;
  msgtype?: string;
  timestamp: string;
  relatesTo?: MatrixMessageRelatesTo;
  /**
   * Media descriptors carried by backfilled/summarized events, mirroring the
   * live {@link MatrixInboundEvent.media}. Optional for backward-compat with the
   * Rust `#[serde(default)]` (older payloads / other summary producers omit it).
   */
  media?: MatrixInboundMedia[];
  /**
   * `true` when the summarized event could not be decrypted (UTD). Re-fetching
   * the same event id once room keys arrive returns a non-UTD summary — the
   * signal the re-decryption sweeper uses to detect success.
   */
  undecryptable?: boolean;
  /** Megolm session id whose key is missing, when known. Diagnostic only. */
  sessionId?: string;
  /**
   * Stable lowercase code for *why* decryption failed, when known, mapped from
   * the SDK `UnableToDecryptReason` (e.g. `missing_megolm_session`,
   * `unknown_megolm_message_index`, `malformed_encrypted_event`). Diagnostic
   * only.
   */
  utdReason?: string;
};

export type MatrixMessageSummaryRequest = {
  roomId: string;
  eventId: string;
};

export type MatrixReadMessagesRequest = {
  roomId: string;
  limit?: number;
  before?: string;
  after?: string;
};

export type MatrixReadMessagesResult = {
  messages: MatrixMessageSummary[];
  nextBatch?: string | null;
  prevBatch?: string | null;
};

export type MatrixEditMessageRequest = {
  roomId: string;
  messageId: string;
  text: string;
};

export type MatrixEditMessageResult = {
  roomId: string;
  messageId: string;
  eventId: string;
};

export type MatrixDeleteMessageRequest = {
  roomId: string;
  messageId: string;
  reason?: string;
};

export type MatrixDeleteMessageResult = {
  roomId: string;
  messageId: string;
  eventId: string;
};

export type MatrixMemberInfoRequest = {
  roomId: string;
  userId: string;
};

export type MatrixMemberInfo = {
  roomId: string;
  userId: string;
  displayName?: string;
  avatarUrl?: string;
  membership?: string;
  isSelf: boolean;
  isDirect: boolean;
};

export type MatrixRoomMembersRequest = {
  roomId: string;
};

export type MatrixRoomMember = {
  userId: string;
  displayName?: string;
  membership: string;
};

export type MatrixChannelInfoRequest = {
  roomId: string;
};

export type MatrixChannelInfo = {
  roomId: string;
  displayName?: string;
  canonicalAlias?: string;
  altAliases: string[];
  joined: boolean;
  isDirect: boolean;
  memberCount?: number;
  // Display name (or canonical alias) of the room's single legitimate parent
  // space, when one exists (ARCHITECTURE.md §9c). Used to build the diary header's
  // `<ROOM>` label as `Room Name (Space Name)`. Absent when the room has no
  // spec-legitimate, name-resolvable parent space.
  parentSpaceName?: string;
  // Room ids of ALL spec-legitimate parent spaces, best-first (spec PER-USER-LIMITS
  // §11): a `space` predicate matches if ANY entry matches, and the first is the
  // canonical parent the `{space_id}` partition + `space_id` ledger column use.
  // Always present (possibly empty) from the current native module; optional for
  // forward-compatibility with an older `.node` that predates the field.
  parentSpaceIds?: string[];
};

export type MatrixUploadMediaThumbnail = {
  dataBase64: string;
  contentType: string;
  width: number;
  height: number;
  sizeBytes: number;
};

export type MatrixUploadMediaRequest = {
  roomId: string;
  filename: string;
  contentType: string;
  dataBase64: string;
  thumbnail?: MatrixUploadMediaThumbnail;
  caption?: string;
  replyToId?: string;
  threadId?: string;
  asVoice?: boolean;
  durationMs?: number;
};

export type MatrixUploadMediaResult = {
  roomId: string;
  messageId: string;
  filename: string;
  contentType: string;
};

export type MatrixDownloadMediaRequest = {
  roomId: string;
  eventId: string;
  outputPath: string;
  sizeLimit?: number;
};

export type MatrixDownloadMediaResult = {
  roomId: string;
  eventId: string;
  kind: MatrixMediaKind;
  body?: string;
  filename?: string;
  contentType?: string;
  sizeBytes: number;
};

/** `userAvatar` request (ARCHITECTURE.md §10 "Avatar tool"). Without `outputPath`
 *  the call only resolves; with it the avatar is also downloaded there. */
export type MatrixUserAvatarRequest = {
  roomId?: string;
  userId: string;
  outputPath?: string;
  sizeLimit?: number;
};

export type MatrixUserAvatarResult = {
  status: "ok" | "none" | "not_found";
  /** `room` (per-room member avatar) or `profile` (global profile avatar). */
  source?: "room" | "profile";
  mxcUri?: string;
  displayName?: string;
  contentType?: string;
  sizeBytes?: number;
  /** Which media format the download used. */
  format?: "thumbnail" | "file";
};

export type MatrixLinkPreviewSource = {
  url: string;
  sourceKind: MatrixLinkPreviewSourceKind;
  siteName?: string;
  title?: string;
  description?: string;
};

export type MatrixLinkPreviewMedia = {
  sourceUrl: string;
  filename?: string;
  contentType?: string;
  dataBase64: string;
};

export type MatrixResolveLinkPreviewsRequest = {
  bodyText: string;
  maxBytes?: number;
  includeImages?: boolean;
};

export type MatrixLinkPreviewResult = {
  textBlocks: string[];
  media: MatrixLinkPreviewMedia[];
  sources: MatrixLinkPreviewSource[];
};

export type MatrixReactionKind = "unicode" | "custom" | "text";

export type MatrixReactionInfo = {
  raw: string;
  normalized: string;
  display: string;
  kind: MatrixReactionKind;
  shortcode?: string;
};

export type MatrixReactionStreamAction = "add" | "remove";

/**
 * A reaction (or un-reaction) observed on the live sync stream and surfaced for
 * passive display. Emitted as the `reaction` variant of {@link MatrixNativeEvent}.
 *
 * For `action: "add"` the resolver-derived fields (`kind`/`display`/`shortcode`/
 * `normalizedKey`) and `targetEventId` are populated. For `action: "remove"`
 * only `reactionEventId` (the redacted reaction's own id) is meaningful — the
 * redaction event does not carry the original target, and the store tombstones
 * purely by `reactionEventId`.
 */
export type MatrixReactionStreamEvent = {
  action: MatrixReactionStreamAction;
  /** The `m.reaction` event's own id (`$...`); the store's primary key. */
  reactionEventId: string;
  roomId: string;
  /** The annotated message's id. Present for "add"; absent for "remove". */
  targetEventId?: string;
  /** Who reacted ("add") or who issued the redaction ("remove"). */
  senderId: string;
  senderDisplay?: string;
  /** `origin_server_ts` of the reaction ("add") or the redaction ("remove"). */
  reactedAtMs: number;
  kind?: MatrixReactionKind;
  display?: string;
  shortcode?: string;
  normalizedKey?: string;
};

export type MatrixReactionSummary = {
  key: string;
  normalizedKey: string;
  display: string;
  kind: MatrixReactionKind;
  shortcode?: string;
  count: number;
  users: string[];
  rawKeys: string[];
};

export type MatrixReactRequest = {
  roomId: string;
  messageId: string;
  key: string;
  remove?: boolean;
  senderId?: string;
};

export type MatrixReactResult = {
  removed: number;
  reaction?: MatrixReactionInfo | null;
};

export type MatrixEmojiUsageRef = {
  shortcode: string;
  mxcUrl: string;
};

export type MatrixEmojiUsageRequest = {
  emoji: MatrixEmojiUsageRef[];
  roomId?: string;
  observedAtMs?: number;
};

export type MatrixListReactionsRequest = {
  roomId: string;
  messageId: string;
  limit?: number;
};

export type MatrixPinMessageRequest = {
  roomId: string;
  messageId: string;
};

export type MatrixListPinsRequest = {
  roomId: string;
};

export type MatrixPinsResult = {
  roomId: string;
  pinned: string[];
  events: MatrixMessageSummary[];
};

export type MatrixListEmojiRequest = {
  roomId?: string;
  limit?: number;
  nowMs?: number;
};

export type MatrixSetProfileRequest = {
  displayName?: string;
  avatarUrl?: string;
  avatarDataBase64?: string;
  avatarContentType?: string;
};

export type MatrixSetProfileResult = {
  displayName?: string;
  avatarUrl?: string;
};

export type MatrixPollAnswer = {
  id: string;
  text: string;
};

export type MatrixCreatePollRequest = {
  roomId: string;
  question: string;
  answers: MatrixPollAnswer[];
  maxSelections?: number;
  replyToId?: string;
  threadId?: string;
};

export type MatrixCreatePollResult = {
  roomId: string;
  eventId: string;
};

export type MatrixPollVoteRequest = {
  roomId: string;
  pollEventId: string;
  answerIds: string[];
};

export type MatrixPollVoteResult = {
  roomId: string;
  eventId: string;
};
