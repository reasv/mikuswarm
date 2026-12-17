use std::{
    collections::VecDeque,
    str::FromStr,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::Engine as _;

use chrono::Utc;
use matrix_sdk::{
    config::RequestConfig,
    deserialized_responses::SyncOrStrippedState,
    encryption::{BackupDownloadStrategy, EncryptionSettings},
    room::{edit::EditedContent, IncludeRelations, MessagesOptions, ParentSpace, RelationsOptions},
    ruma::{
        api::client::typing::create_typing_event::v3::{
            Request as CreateTypingRequest, Typing as MatrixTypingState,
        },
        api::Direction,
        events::room::message::{
            OriginalSyncRoomMessageEvent, RoomMessageEventContent,
            RoomMessageEventContentWithoutRelation,
        },
        events::room::pinned_events::RoomPinnedEventsEventContent,
        events::{
            relation::RelationType, AnySyncMessageLikeEvent, AnySyncTimelineEvent, Mentions,
            TimelineEventType,
        },
        serde::Raw,
        EventId, OwnedEventId, OwnedRoomId, OwnedRoomOrAliasId, OwnedUserId, RoomAliasId, RoomId,
        RoomOrAliasId, UInt, UserId,
    },
    Client, Error as MatrixSdkError, HttpError, RefreshTokenError, Room, RoomDisplayName,
    RoomMemberships, RoomState, SessionTokens,
};
use serde_json::{json, Value};
use tokio::{runtime::Runtime, sync::watch, task::JoinHandle};

use crate::{
    api::{
        MatrixAuthConfig, MatrixChannelInfo, MatrixClientConfig,
        MatrixCreatePollRequest, MatrixCreatePollResult,
        MatrixCustomEmojiUsageRequest, MatrixDeleteMessageRequest, MatrixDeleteMessageResult,
        MatrixDiagnostics, MatrixDownloadMediaResult,
        MatrixEditMessageRequest, MatrixEditMessageResult, MatrixJoinResult,
        MatrixKeyBackupState, MatrixListEmojiRequest,
        MatrixListPinsRequest, MatrixListReactionsRequest, MatrixMemberInfo,
        MatrixMessageSummary, MatrixRoomMember,
        MatrixNativeEvent, MatrixPinMessageRequest, MatrixPinsResult,
        MatrixPollVoteRequest, MatrixPollVoteResult,
        MatrixReactRequest, MatrixReactResult, MatrixReactionSummary,
        MatrixReadMessagesRequest, MatrixReadMessagesResult,
        MatrixResolveTargetResult, MatrixSendRequest, MatrixSendResult,
        MatrixSetProfileRequest, MatrixSetProfileResult,
        MatrixSyncState, MatrixUploadMediaRequest, MatrixUploadMediaResult,
        MatrixUserAvatarRequest, MatrixUserAvatarResult, MatrixUserAvatarStatus,
        MatrixVerificationState, NativeLifecycleStage, StoredSession,
    },
    auth::session,
    crypto, emoji, events, media, mentions, reactions, state, sync, MatrixError, MatrixResult,
};

struct SharedState {
    diagnostics: Mutex<MatrixDiagnostics>,
    events: Mutex<VecDeque<MatrixNativeEvent>>,
}

impl SharedState {
    fn new() -> Self {
        Self {
            diagnostics: Mutex::new(MatrixDiagnostics {
                account_id: String::new(),
                user_id: String::new(),
                device_id: String::new(),
                verification_state: MatrixVerificationState::Disabled,
                key_backup_state: MatrixKeyBackupState::Disabled,
                sync_state: MatrixSyncState::Stopped,
                last_successful_sync_at: None,
                last_successful_decryption_at: None,
                started_at: None,
            }),
            events: Mutex::new(VecDeque::new()),
        }
    }

    fn reset(&self) {
        *self
            .diagnostics
            .lock()
            .expect("matrix diagnostics mutex poisoned") = MatrixDiagnostics {
            account_id: String::new(),
            user_id: String::new(),
            device_id: String::new(),
            verification_state: MatrixVerificationState::Disabled,
            key_backup_state: MatrixKeyBackupState::Disabled,
            sync_state: MatrixSyncState::Stopped,
            last_successful_sync_at: None,
            last_successful_decryption_at: None,
            started_at: None,
        };
        self.events
            .lock()
            .expect("matrix event queue mutex poisoned")
            .clear();
    }

    fn diagnostics(&self) -> MatrixDiagnostics {
        self.diagnostics
            .lock()
            .expect("matrix diagnostics mutex poisoned")
            .clone()
    }

    fn set_diagnostics(&self, diagnostics: MatrixDiagnostics) {
        *self
            .diagnostics
            .lock()
            .expect("matrix diagnostics mutex poisoned") = diagnostics;
    }

    fn update_diagnostics(&self, update: impl FnOnce(&mut MatrixDiagnostics)) {
        let mut diagnostics = self
            .diagnostics
            .lock()
            .expect("matrix diagnostics mutex poisoned");
        update(&mut diagnostics);
    }

    fn poll_events(&self) -> Vec<MatrixNativeEvent> {
        self.events
            .lock()
            .expect("matrix event queue mutex poisoned")
            .drain(..)
            .collect()
    }

    fn push_lifecycle(&self, stage: NativeLifecycleStage, detail: impl Into<String>) {
        self.events
            .lock()
            .expect("matrix event queue mutex poisoned")
            .push_back(MatrixNativeEvent::Lifecycle {
                stage,
                detail: detail.into(),
                at: Utc::now(),
            });
    }

    fn push_inbound(&self, event: crate::api::MatrixInboundEvent) {
        self.events
            .lock()
            .expect("matrix event queue mutex poisoned")
            .push_back(MatrixNativeEvent::Inbound { event });
    }

    fn push_reaction(&self, event: crate::api::MatrixReactionStreamEvent) {
        self.events
            .lock()
            .expect("matrix event queue mutex poisoned")
            .push_back(MatrixNativeEvent::Reaction { event });
    }

    fn set_sync_state(&self, state: MatrixSyncState) {
        let mut diagnostics = self
            .diagnostics
            .lock()
            .expect("matrix diagnostics mutex poisoned");
        if diagnostics.sync_state == state {
            return;
        }
        diagnostics.sync_state = state;
        drop(diagnostics);

        self.events
            .lock()
            .expect("matrix event queue mutex poisoned")
            .push_back(MatrixNativeEvent::SyncState {
                state,
                at: Utc::now(),
            });
    }
}

pub struct MatrixCoreService {
    runtime: Runtime,
    shared: Arc<SharedState>,
    client_slot: Arc<Mutex<Option<Client>>>,
    running: bool,
    config: Option<MatrixClientConfig>,
    stop_tx: Option<watch::Sender<bool>>,
    sync_task: Option<JoinHandle<()>>,
}

impl MatrixCoreService {
    pub fn new() -> Self {
        Self {
            runtime: Runtime::new().expect("tokio runtime"),
            shared: Arc::new(SharedState::new()),
            client_slot: Arc::new(Mutex::new(None)),
            running: false,
            config: None,
            stop_tx: None,
            sync_task: None,
        }
    }

    pub fn start(&mut self, config: MatrixClientConfig) -> MatrixResult<MatrixDiagnostics> {
        if self.running {
            self.stop();
        }

        state::ensure_layout(&config.state_layout)?;
        self.shared.reset();
        self.shared.push_lifecycle(
            NativeLifecycleStage::LoadSession,
            "loading persisted session",
        );
        let existing_session = session::load_session(&config)?;

        self.shared.push_lifecycle(
            NativeLifecycleStage::InitStores,
            "initializing matrix-sdk sqlite state and crypto stores",
        );

        let mut client = self.runtime.block_on(build_client(&config))?;
        install_session_callbacks(&client, &config)?;
        let mut active_session = match self.runtime.block_on(restore_or_login(
            &client,
            &config,
            existing_session.as_ref(),
            &self.shared,
        )) {
            Ok(active_session) => active_session,
            Err(err) => {
                self.release_client(client);
                return Err(err);
            }
        };

        self.shared.push_lifecycle(
            NativeLifecycleStage::PersistSession,
            format!(
                "persisted matrix session at {}",
                config.state_layout.session_file
            ),
        );
        self.shared.push_lifecycle(
            NativeLifecycleStage::InitCrypto,
            "persistent crypto identity loaded from sqlite store",
        );

        let recovery_detail = self.runtime.block_on(async {
            crypto::restore_recovery(&client, config.recovery_key.as_deref()).await
        });
        self.shared
            .push_lifecycle(NativeLifecycleStage::RestoreRecovery, recovery_detail);

        let backup_detail = self
            .runtime
            .block_on(async { crypto::ensure_backup(&client).await });
        self.shared
            .push_lifecycle(NativeLifecycleStage::EnableBackup, backup_detail);

        let started_at = Utc::now();
        let initial_diagnostics = MatrixDiagnostics {
            account_id: config.account_id.clone(),
            user_id: active_session.user_id.clone(),
            device_id: active_session.device_id.clone(),
            verification_state: MatrixVerificationState::Pending,
            key_backup_state: MatrixKeyBackupState::Pending,
            sync_state: MatrixSyncState::Stopped,
            last_successful_sync_at: None,
            last_successful_decryption_at: None,
            started_at: Some(started_at),
        };
        self.shared.set_diagnostics(initial_diagnostics);
        self.shared.set_sync_state(MatrixSyncState::Starting);
        self.shared.push_lifecycle(
            NativeLifecycleStage::StartSync,
            "starting initial sync before exposing ready state",
        );

        let initial_sync_token = match self.runtime.block_on(initial_sync(
            &client,
            &config,
            &active_session,
            &self.shared,
        )) {
            Ok(initial_sync_token) => initial_sync_token,
            Err(err) if is_authentication_failure(&err) => {
                match self.runtime.block_on(recover_startup_client(
                    &config,
                    &self.shared,
                    client.clone(),
                    &active_session,
                )) {
                    Ok((replacement_client, replacement_session, replacement_sync_token)) => {
                        self.release_client(client);
                        client = replacement_client;
                        active_session = replacement_session;
                        replacement_sync_token
                    }
                    Err(recovery_err) => {
                        self.release_client(client);
                        return Err(recovery_err);
                    }
                }
            }
            Err(err) => {
                self.release_client(client);
                return Err(err);
            }
        };

        register_inbound_handler(&client, self.shared.clone(), config.clone());
        *self
            .client_slot
            .lock()
            .expect("matrix client slot mutex poisoned") = Some(client.clone());

        let (stop_tx, stop_rx) = watch::channel(false);
        let sync_task = self.runtime.spawn(run_sync_loop(
            client.clone(),
            config.clone(),
            active_session.clone(),
            self.shared.clone(),
            self.client_slot.clone(),
            stop_rx,
            initial_sync_token,
        ));

        self.running = true;
        self.config = Some(config);
        self.stop_tx = Some(stop_tx);
        self.sync_task = Some(sync_task);
        Ok(self.shared.diagnostics())
    }

    pub fn stop(&mut self) {
        if let Some(stop_tx) = self.stop_tx.take() {
            let _ = stop_tx.send(true);
        }

        if let Some(task) = self.sync_task.take() {
            let _ = self.runtime.block_on(task);
        }
        if let Some(client) = self
            .client_slot
            .lock()
            .expect("matrix client slot mutex poisoned")
            .take()
        {
            self.release_client(client);
        }

        self.running = false;
        self.shared.set_sync_state(MatrixSyncState::Stopped);
    }

    pub fn diagnostics(&self) -> MatrixDiagnostics {
        self.shared.diagnostics()
    }

    pub fn poll_events(&mut self) -> Vec<MatrixNativeEvent> {
        self.shared.poll_events()
    }


    pub fn record_custom_emoji_usage(
        &self,
        request: MatrixCustomEmojiUsageRequest,
    ) -> MatrixResult<()> {
        let config = self
            .config
            .as_ref()
            .ok_or_else(|| MatrixError::State("client config is unavailable".to_string()))?;
        emoji::record_usage(config, &request)
    }

    pub fn list_known_shortcodes(
        &self,
        request: MatrixListEmojiRequest,
    ) -> MatrixResult<Vec<String>> {
        let config = self
            .config
            .as_ref()
            .ok_or_else(|| MatrixError::State("client config is unavailable".to_string()))?;
        emoji::list_shortcodes(config, &request)
    }

    fn release_client(&self, client: Client) {
        self.runtime.block_on(async move {
            drop(client);
        });
    }

    pub(crate) fn is_running(&self) -> bool {
        self.running
    }

    pub(crate) fn client(&self) -> MatrixResult<Client> {
        self.client_slot
            .lock()
            .expect("matrix client slot mutex poisoned")
            .as_ref()
            .cloned()
            .ok_or_else(|| MatrixError::State("client is not initialized".to_string()))
    }

    pub(crate) fn link_preview_context(
        &self,
    ) -> MatrixResult<(String, String)> {
        if !self.running {
            return Err(MatrixError::State("client is not running".to_string()));
        }
        let homeserver = self
            .config
            .as_ref()
            .ok_or_else(|| MatrixError::State("client config is unavailable".to_string()))?
            .homeserver
            .clone();
        let access_token = self
            .client()?
            .session_tokens()
            .map(|tokens| tokens.access_token)
            .ok_or_else(|| MatrixError::State("matrix session is unavailable".to_string()))?;
        Ok((homeserver, access_token))
    }

    pub(crate) fn config_clone(&self) -> MatrixResult<MatrixClientConfig> {
        self.config
            .clone()
            .ok_or_else(|| MatrixError::State("client config is unavailable".to_string()))
    }

    pub(crate) fn record_outbound(
        &self,
        room_id: &str,
        message_id: &str,
        thread_id: Option<&str>,
        reply_to_id: Option<&str>,
    ) {
        let now = Utc::now();
        self.shared.update_diagnostics(|diagnostics| {
            diagnostics.last_successful_sync_at = Some(now);
        });
        self.shared
            .events
            .lock()
            .expect("matrix event queue mutex poisoned")
            .push_back(MatrixNativeEvent::Outbound {
                room_id: room_id.to_string(),
                message_id: message_id.to_string(),
                thread_id: thread_id.map(str::to_string),
                reply_to_id: reply_to_id.map(str::to_string),
                at: now,
            });
    }
}

fn register_inbound_handler(client: &Client, shared: Arc<SharedState>, config: MatrixClientConfig) {
    let message_config = config.clone();
    let message_shared = shared.clone();
    let utd_shared = shared.clone();
    client.add_event_handler(move |event: OriginalSyncRoomMessageEvent, room: Room| {
        let shared = message_shared.clone();
        let config = message_config.clone();
        async move {
            if let Some(inbound) = events::normalize_inbound_event(&room, &event).await {
                let emoji = inbound
                    .formatted_body
                    .as_deref()
                    .map(emoji::extract_usage_from_formatted_html)
                    .unwrap_or_default();
                if !emoji.is_empty() {
                    let _ = emoji::record_usage(
                        &config,
                        &crate::api::MatrixCustomEmojiUsageRequest {
                            emoji,
                            room_id: Some(inbound.room_id.clone()),
                            observed_at_ms: Some(inbound.timestamp.timestamp_millis()),
                        },
                    );
                }
                let now = Utc::now();
                shared.update_diagnostics(|diagnostics| {
                    diagnostics.last_successful_decryption_at = Some(now);
                });
                shared.push_inbound(inbound);
            }
        }
    });

    client.add_event_handler(move |raw: Raw<AnySyncTimelineEvent>, room: Room| {
        let shared = utd_shared.clone();
        async move {
            let Ok(value) = raw.deserialize_as_unchecked::<Value>() else {
                return;
            };
            // The SDK re-injects events it decrypted under their decrypted type
            // (e.g. `m.room.message`), so an event still typed `m.room.encrypted`
            // here is one we could NOT decrypt — a live UTD. Surface it as a
            // placeholder like a human client would, but do NOT bump
            // `last_successful_decryption_at` (no decryption happened).
            //
            // SDK-VERSION-TIED INVARIANT (matrix-sdk 0.16.0): this is only sound
            // because the base client decrypts-and-replaces encrypted events
            // inside `base_client().receive_sync_response()` — sync-time, BEFORE
            // any event handler dispatch. A successfully decrypted event therefore
            // reaches this raw handler already typed as its plaintext type
            // (e.g. `m.room.message`), and ONLY genuine UTDs remain typed
            // `m.room.encrypted`. If a future SDK moved decryption to after handler
            // dispatch (or made it lazy/on-demand), decryptable events would arrive
            // here still typed `m.room.encrypted` and we'd emit false placeholders.
            // Re-verify this assumption against the vendored SDK on every bump.
            if value.get("type").and_then(Value::as_str) == Some("m.room.encrypted") {
                if let Some(inbound) = events::normalize_utd_inbound_event(&room, &value).await {
                    shared.push_inbound(inbound);
                }
            }
        }
    });

    let reaction_config = config.clone();
    let reaction_shared = shared.clone();
    client.add_event_handler(move |raw: Raw<AnySyncTimelineEvent>, room: Room| {
        let config = reaction_config.clone();
        let shared = reaction_shared.clone();
        async move {
            let Ok(value) = raw.deserialize_as_unchecked::<Value>() else {
                return;
            };
            match value.get("type").and_then(Value::as_str) {
                Some("m.reaction") => {
                    handle_reaction_add(&config, &shared, &room, &value).await;
                }
                Some("m.room.redaction") => {
                    handle_reaction_redaction(&shared, &room, &value);
                }
                _ => {}
            }
        }
    });
}

/// Surface an inbound `m.reaction` onto the passive-display stream *and* feed the
/// custom-emoji catalog. The catalog write stays custom-only (mxc keys), but the
/// stream carries every reaction kind (unicode/custom/text) so the agent can
/// perceive all reactions, not just custom ones — matching what a human sees
/// glancing at the icons under a message.
async fn handle_reaction_add(
    config: &MatrixClientConfig,
    shared: &SharedState,
    room: &Room,
    value: &Value,
) {
    // A reaction that already arrives redacted is a no-op for display.
    if value
        .get("unsigned")
        .and_then(|unsigned| unsigned.get("redacted_because"))
        .is_some()
    {
        return;
    }
    let Some(decoded) = decode_reaction_event(value) else {
        return;
    };

    // Keep custom-emoji discovery working: record catalog usage for custom keys
    // (custom-only, gated on a shortcode) — independent of whether the reaction
    // is surfaceable, matching the prior handler's behavior exactly.
    if decoded.key.starts_with("mxc://") {
        if let Some(shortcode) = decoded.shortcode.clone() {
            let _ = emoji::record_usage(
                config,
                &crate::api::MatrixCustomEmojiUsageRequest {
                    emoji: vec![crate::api::MatrixCustomEmojiRef {
                        shortcode,
                        mxc_url: decoded.key.clone(),
                    }],
                    room_id: Some(room.room_id().to_string()),
                    observed_at_ms: Some(decoded.timestamp_ms),
                },
            );
        }
    }

    let Some(target_event_id) = value
        .get("content")
        .and_then(|content| content.get("m.relates_to"))
        .and_then(|relates_to| relates_to.get("event_id"))
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return;
    };

    // Resolve kind/display/shortcode/normalized for the *inbound* direction:
    // custom reactions arrive as a raw mxc key plus a `:shortcode:` in metadata,
    // which the outbound resolver alone cannot reverse (see
    // resolve_inbound_reaction_key_info).
    let now_ms = Utc::now().timestamp_millis();
    let Ok(info) = reactions::resolve_inbound_reaction_key_info(
        config,
        &decoded.key,
        decoded.shortcode.as_deref(),
        Some(room.room_id().as_str()),
        now_ms,
    ) else {
        // Unresolvable key (e.g. empty) — nothing meaningful to store/render.
        return;
    };

    let sender_display = match UserId::parse(decoded.sender_id.as_str()) {
        Ok(user_id) => room
            .get_member_no_sync(&user_id)
            .await
            .ok()
            .flatten()
            .map(|member| member.name().to_string()),
        Err(_) => None,
    };

    shared.push_reaction(crate::api::MatrixReactionStreamEvent {
        action: crate::api::MatrixReactionStreamAction::Add,
        reaction_event_id: decoded.event_id.clone(),
        room_id: room.room_id().to_string(),
        target_event_id: Some(target_event_id),
        sender_id: decoded.sender_id.clone(),
        sender_display,
        reacted_at_ms: decoded.timestamp_ms,
        kind: Some(info.kind),
        display: Some(info.display.clone()),
        shortcode: info.shortcode.clone(),
        normalized_key: Some(info.normalized.clone()),
    });
}

/// Forward an `m.room.redaction` to the reaction store as a removal signal.
///
/// We cannot tell here (without an extra event lookup) whether the redacted
/// event was a reaction or an ordinary message, so every redaction is forwarded;
/// the TS store tombstones by `reaction_event_id` and silently no-ops when the
/// id is not a known reaction. This is stateless and self-correcting across
/// restarts — a reaction persisted in a previous session is still tombstoned
/// correctly — which an in-memory "surfaced ids" set could not guarantee.
/// A redaction that targets an ordinary message (not a reaction) tombstones 0
/// reaction rows and is otherwise dropped here; message deletion handling, if
/// any, is out of scope for this handler.
fn handle_reaction_redaction(shared: &SharedState, room: &Room, value: &Value) {
    // The redacted event id is top-level `redacts` (pre room v11) or
    // `content.redacts` (room v11+, MSC2174).
    let Some(redacts) = value
        .get("redacts")
        .and_then(Value::as_str)
        .or_else(|| {
            value
                .get("content")
                .and_then(|content| content.get("redacts"))
                .and_then(Value::as_str)
        })
        .map(str::to_string)
    else {
        return;
    };
    let sender_id = value
        .get("sender")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_default();
    let reacted_at_ms = value
        .get("origin_server_ts")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    shared.push_reaction(crate::api::MatrixReactionStreamEvent {
        action: crate::api::MatrixReactionStreamAction::Remove,
        reaction_event_id: redacts,
        room_id: room.room_id().to_string(),
        target_event_id: None,
        sender_id,
        sender_display: None,
        reacted_at_ms,
        kind: None,
        display: None,
        shortcode: None,
        normalized_key: None,
    });
}

fn normalize_target(raw: &str) -> MatrixResult<String> {
    let mut value = raw.trim().to_string();
    if value.is_empty() {
        return Err(MatrixError::State("matrix target is required".to_string()));
    }

    loop {
        let lowered = value.to_ascii_lowercase();
        let stripped = if lowered.starts_with("matrix:") {
            Some(value["matrix:".len()..].trim().to_string())
        } else if lowered.starts_with("room:") {
            Some(value["room:".len()..].trim().to_string())
        } else if lowered.starts_with("channel:") {
            Some(value["channel:".len()..].trim().to_string())
        } else {
            None
        };

        match stripped {
            Some(next) if !next.is_empty() => value = next,
            Some(_) => return Err(MatrixError::State("matrix target is required".to_string())),
            None => break,
        }
    }

    let lowered = value.to_ascii_lowercase();
    if lowered.starts_with("user:") {
        let user = value["user:".len()..].trim();
        if user.is_empty() {
            return Err(MatrixError::State(
                "matrix user target is required".to_string(),
            ));
        }
        return Ok(if user.starts_with('@') {
            user.to_string()
        } else {
            format!("@{user}")
        });
    }

    Ok(value)
}

pub(crate) async fn resolve_target_internal(
    client: &Client,
    target: &str,
    create_dm: bool,
) -> MatrixResult<MatrixResolveTargetResult> {
    let normalized = normalize_target(target)?;

    if normalized.starts_with('@') {
        let user_id: OwnedUserId = UserId::parse(normalized.as_str())?.to_owned();
        let room = if let Some(room) = client.get_dm_room(&user_id) {
            room
        } else if create_dm {
            client.create_dm(&user_id).await?
        } else {
            return Err(MatrixError::State(format!(
                "no direct room found for {user_id}"
            )));
        };

        return Ok(MatrixResolveTargetResult {
            input: target.to_string(),
            resolved_room_id: room.room_id().to_string(),
            canonical_target: user_id.to_string(),
            is_direct: true,
            room_alias: room.canonical_alias().map(|value| value.to_string()),
        });
    }

    if normalized.starts_with('#') {
        let alias = RoomAliasId::parse(normalized.as_str())?.to_owned();
        let response = client.resolve_room_alias(&alias).await?;
        let room = client.get_room(&response.room_id);
        let is_direct = match room.as_ref() {
            Some(room) => room.is_direct().await.unwrap_or(false),
            None => false,
        };
        let room_alias = room
            .as_ref()
            .and_then(|value| value.canonical_alias().map(|alias| alias.to_string()))
            .or_else(|| Some(alias.to_string()));
        return Ok(MatrixResolveTargetResult {
            input: target.to_string(),
            resolved_room_id: response.room_id.to_string(),
            canonical_target: alias.to_string(),
            is_direct,
            room_alias,
        });
    }

    let room_id: OwnedRoomId = RoomId::parse(normalized.as_str())?.to_owned();
    let room = client.get_room(&room_id);
    let is_direct = match room.as_ref() {
        Some(room) => room.is_direct().await.unwrap_or(false),
        None => false,
    };
    Ok(MatrixResolveTargetResult {
        input: target.to_string(),
        resolved_room_id: room_id.to_string(),
        canonical_target: room_id.to_string(),
        is_direct,
        room_alias: room
            .as_ref()
            .and_then(|value| value.canonical_alias().map(|alias| alias.to_string())),
    })
}

async fn resolve_room_for_send(
    client: &Client,
    target: &str,
) -> MatrixResult<(Room, MatrixResolveTargetResult)> {
    let resolved = resolve_target_internal(client, target, true).await?;
    let room_id: OwnedRoomId = RoomId::parse(resolved.resolved_room_id.as_str())?.to_owned();

    if let Some(room) = client.get_room(&room_id) {
        if room.state() == RoomState::Joined {
            return Ok((room, resolved));
        }
    }

    let normalized = normalize_target(target)?;
    if normalized.starts_with('@') {
        let room = client.get_room(&room_id).ok_or_else(|| {
            MatrixError::State(format!("room {room_id} is not known to the client"))
        })?;
        return Ok((room, resolved));
    }

    let room_or_alias: OwnedRoomOrAliasId = RoomOrAliasId::parse(normalized.as_str())?.to_owned();
    let room = client.join_room_by_id_or_alias(&room_or_alias, &[]).await?;
    Ok((room, resolved))
}

async fn build_message_content(
    config: &MatrixClientConfig,
    room: &Room,
    text: String,
    html: Option<String>,
    reply_to_id: Option<&str>,
    thread_id: Option<&str>,
) -> MatrixResult<RoomMessageEventContent> {
    // Render pills + m.mentions from `text`. When the caller supplied its own HTML we
    // keep that formatted body verbatim, but still derive m.mentions from the plain
    // text so the referenced users are notified (see `mentions::detect_user_ids`).
    let own_user_id = room.own_user_id();
    let (formatted, mentioned) = match html {
        Some(value) => (Some(value), mentions::detect_user_ids(&text, Some(own_user_id))),
        None => {
            let rendered = mentions::render_message_html(
                config,
                &text,
                Some(room.room_id().as_str()),
                Some(own_user_id),
                Utc::now().timestamp_millis(),
            )?;
            (rendered.formatted, rendered.user_ids)
        }
    };
    let mentions = (!mentioned.is_empty()).then(|| Mentions::with_user_ids(mentioned));

    let reply = media::build_reply(reply_to_id, thread_id)?;
    if let Some(reply) = reply {
        let mut base = match formatted {
            Some(formatted) => RoomMessageEventContentWithoutRelation::text_html(text, formatted),
            None => RoomMessageEventContentWithoutRelation::text_plain(text),
        };
        if let Some(mentions) = mentions {
            base = base.add_mentions(mentions);
        }
        // `make_reply_event` merges (adds the replied-to sender) rather than
        // overwriting, so the pills' m.mentions above survive.
        return room
            .make_reply_event(base, reply)
            .await
            .map_err(|err| MatrixError::State(format!("failed to build reply metadata: {err}")));
    }
    let mut content = match formatted {
        Some(formatted) => RoomMessageEventContent::text_html(text, formatted),
        None => RoomMessageEventContent::text_plain(text),
    };
    if let Some(mentions) = mentions {
        content = content.add_mentions(mentions);
    }
    Ok(content)
}

fn build_message_edit_content(
    config: &MatrixClientConfig,
    room: &Room,
    text: &str,
) -> MatrixResult<RoomMessageEventContentWithoutRelation> {
    let own_user_id = room.own_user_id();
    let rendered = mentions::render_message_html(
        config,
        text,
        Some(room.room_id().as_str()),
        Some(own_user_id),
        Utc::now().timestamp_millis(),
    )?;
    let mut content = match rendered.formatted {
        Some(formatted) => RoomMessageEventContentWithoutRelation::text_html(text, formatted),
        None => RoomMessageEventContentWithoutRelation::text_plain(text),
    };
    if !rendered.user_ids.is_empty() {
        content = content.add_mentions(Mentions::with_user_ids(rendered.user_ids));
    }
    Ok(content)
}

pub(crate) async fn join_room_internal(client: &Client, target: &str) -> MatrixResult<MatrixJoinResult> {
    let normalized = normalize_target(target)?;
    if normalized.starts_with('@') {
        let resolved = resolve_target_internal(client, target, true).await?;
        return Ok(MatrixJoinResult {
            room_id: resolved.resolved_room_id,
            joined: true,
        });
    }

    let room_or_alias: OwnedRoomOrAliasId = RoomOrAliasId::parse(normalized.as_str())?.to_owned();
    let room_id_before = if normalized.starts_with('!') {
        Some(RoomId::parse(normalized.as_str())?.to_owned())
    } else {
        None
    };
    if let Some(room_id) = room_id_before.as_ref() {
        if let Some(room) = client.get_room(room_id) {
            if room.state() == RoomState::Joined {
                return Ok(MatrixJoinResult {
                    room_id: room.room_id().to_string(),
                    joined: true,
                });
            }
        }
    }

    let room = client.join_room_by_id_or_alias(&room_or_alias, &[]).await?;
    Ok(MatrixJoinResult {
        room_id: room.room_id().to_string(),
        joined: room.state() == RoomState::Joined,
    })
}

pub(crate) async fn read_messages_internal(
    client: &Client,
    request: &MatrixReadMessagesRequest,
) -> MatrixResult<MatrixReadMessagesResult> {
    let resolved_room_id = resolve_target_internal(client, &request.room_id, false)
        .await?
        .resolved_room_id;
    let room_id: OwnedRoomId = RoomId::parse(resolved_room_id.as_str())?.to_owned();
    let room = client
        .get_room(&room_id)
        .ok_or_else(|| MatrixError::State(format!("room {room_id} is not known to the client")))?;
    let token = request
        .after
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| {
            request
                .before
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        });
    let mut options = if request
        .after
        .as_deref()
        .map(str::trim)
        .is_some_and(|value| !value.is_empty())
    {
        MessagesOptions::forward()
    } else {
        MessagesOptions::backward()
    };
    if let Some(token) = token.as_deref() {
        options = options.from(token);
    }
    if let Some(limit) = request.limit {
        let clamped = limit.clamp(1, 1000) as u64;
        options.limit = UInt::try_from(clamped)
            .map_err(|_| MatrixError::State(format!("invalid message limit: {clamped}")))?;
    }
    let response = room.messages(options).await?;
    let messages = response
        .chunk
        .iter()
        .filter_map(events::summarize_timeline_event)
        .collect();

    Ok(MatrixReadMessagesResult {
        messages,
        next_batch: response.end,
        prev_batch: Some(response.start),
    })
}

pub(crate) async fn edit_message_internal(
    client: &Client,
    config: &MatrixClientConfig,
    request: &MatrixEditMessageRequest,
) -> MatrixResult<MatrixEditMessageResult> {
    let trimmed = request.text.trim();
    if trimmed.is_empty() {
        return Err(MatrixError::State(
            "matrix edit requires content".to_string(),
        ));
    }
    let (room, resolved_target) = resolve_room_for_send(client, &request.room_id).await?;
    let message_id = EventId::parse(request.message_id.trim())?.to_owned();
    let content = room
        .make_edit_event(
            &message_id,
            EditedContent::RoomMessage(build_message_edit_content(config, &room, trimmed)?),
        )
        .await
        .map_err(|err| MatrixError::State(format!("failed to build matrix edit event: {err}")))?;
    let response = room.send(content).await?;

    Ok(MatrixEditMessageResult {
        room_id: resolved_target.resolved_room_id,
        message_id: message_id.to_string(),
        event_id: response.event_id.to_string(),
    })
}

pub(crate) async fn delete_message_internal(
    client: &Client,
    request: &MatrixDeleteMessageRequest,
) -> MatrixResult<MatrixDeleteMessageResult> {
    let (room, resolved_target) = resolve_room_for_send(client, &request.room_id).await?;
    let message_id = EventId::parse(request.message_id.trim())?.to_owned();
    let response = room
        .redact(&message_id, request.reason.as_deref(), None)
        .await?;

    Ok(MatrixDeleteMessageResult {
        room_id: resolved_target.resolved_room_id,
        message_id: message_id.to_string(),
        event_id: response.event_id.to_string(),
    })
}

async fn read_pinned_events(room: &Room) -> MatrixResult<Vec<OwnedEventId>> {
    let Some(raw) = room
        .get_state_event_static::<RoomPinnedEventsEventContent>()
        .await?
    else {
        return Ok(Vec::new());
    };
    let event = raw
        .deserialize()
        .map_err(|err| MatrixError::State(format!("failed to decode pinned events: {err}")))?;
    Ok(match event {
        SyncOrStrippedState::Sync(ev) => ev
            .as_original()
            .map(|value| value.content.pinned.clone())
            .unwrap_or_default(),
        SyncOrStrippedState::Stripped(ev) => ev.content.pinned.unwrap_or_default(),
    })
}

async fn summarize_pinned_events(
    room: &Room,
    pinned: &[OwnedEventId],
) -> Vec<crate::api::MatrixMessageSummary> {
    let mut output = Vec::new();
    for event_id in pinned {
        let Ok(event) = room.load_or_fetch_event(event_id, None).await else {
            continue;
        };
        if let Some(summary) = events::summarize_timeline_event(&event) {
            output.push(summary);
        }
    }
    output
}

async fn update_pins_internal(
    client: &Client,
    request: &MatrixPinMessageRequest,
    update: impl FnOnce(Vec<OwnedEventId>, OwnedEventId) -> Vec<OwnedEventId>,
) -> MatrixResult<MatrixPinsResult> {
    let (room, resolved_target) = resolve_room_for_send(client, &request.room_id).await?;
    let message_id = EventId::parse(request.message_id.trim())?.to_owned();
    let next = update(read_pinned_events(&room).await?, message_id);
    room.send_state_event(RoomPinnedEventsEventContent::new(next.clone()))
        .await?;
    let events = summarize_pinned_events(&room, &next).await;

    Ok(MatrixPinsResult {
        room_id: resolved_target.resolved_room_id,
        pinned: next.into_iter().map(|value| value.to_string()).collect(),
        events,
    })
}

pub(crate) async fn pin_message_internal(
    client: &Client,
    request: &MatrixPinMessageRequest,
) -> MatrixResult<MatrixPinsResult> {
    update_pins_internal(client, request, |current, message_id| {
        if current.iter().any(|value| value == &message_id) {
            current
        } else {
            let mut next = current;
            next.push(message_id);
            next
        }
    })
    .await
}

pub(crate) async fn unpin_message_internal(
    client: &Client,
    request: &MatrixPinMessageRequest,
) -> MatrixResult<MatrixPinsResult> {
    update_pins_internal(client, request, |current, message_id| {
        current
            .into_iter()
            .filter(|value| value != &message_id)
            .collect()
    })
    .await
}

pub(crate) async fn list_pins_internal(
    client: &Client,
    request: &MatrixListPinsRequest,
) -> MatrixResult<MatrixPinsResult> {
    let resolved_room_id = resolve_target_internal(client, &request.room_id, false)
        .await?
        .resolved_room_id;
    let room_id: OwnedRoomId = RoomId::parse(resolved_room_id.as_str())?.to_owned();
    let room = client
        .get_room(&room_id)
        .ok_or_else(|| MatrixError::State(format!("room {room_id} is not known to the client")))?;
    let pinned = read_pinned_events(&room).await?;
    let events = summarize_pinned_events(&room, &pinned).await;

    Ok(MatrixPinsResult {
        room_id: resolved_room_id,
        pinned: pinned.into_iter().map(|value| value.to_string()).collect(),
        events,
    })
}

pub(crate) async fn member_info_internal(
    client: &Client,
    room_id: &str,
    user_id: &str,
) -> MatrixResult<MatrixMemberInfo> {
    let room_id: OwnedRoomId = RoomId::parse(room_id.trim())?.to_owned();
    let user_id: OwnedUserId = UserId::parse(user_id.trim())?.to_owned();
    let room = client
        .get_room(&room_id)
        .ok_or_else(|| MatrixError::State(format!("room {room_id} is not known to the client")))?;
    let member = room.get_member(&user_id).await?;
    let self_user_id = client
        .user_id()
        .ok_or_else(|| MatrixError::State("matrix session is unavailable".to_string()))?;

    Ok(MatrixMemberInfo {
        room_id: room.room_id().to_string(),
        user_id: user_id.to_string(),
        display_name: member.as_ref().map(|value| value.name().to_string()),
        avatar_url: member
            .as_ref()
            .and_then(|value| value.avatar_url().map(|avatar| avatar.to_string())),
        membership: member
            .as_ref()
            .map(|value| format!("{:?}", value.membership()).to_lowercase()),
        is_self: user_id == self_user_id,
        is_direct: room.is_direct().await.unwrap_or(false),
    })
}

/// Resolve (and optionally download) a user's avatar for the `userAvatar` NAPI
/// method (ARCHITECTURE.md §10 "Avatar tool"). Order: the user's member avatar in
/// `room_id` when the room is known and the member event carries one (`room`), else
/// the global profile avatar (`profile`). A 404 from the profile endpoint is "no such
/// user"; a profile without `avatar_url` is "no avatar".
pub(crate) async fn user_avatar_internal(
    client: &Client,
    request: &MatrixUserAvatarRequest,
) -> MatrixResult<MatrixUserAvatarResult> {
    let user_id: OwnedUserId = UserId::parse(request.user_id.trim())?.to_owned();
    let mut display_name: Option<String> = None;
    let mut resolved: Option<(matrix_sdk::ruma::OwnedMxcUri, &'static str)> = None;

    let room = request
        .room_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|value| RoomId::parse(value).ok())
        .and_then(|room_id| client.get_room(&room_id));
    if let Some(room) = room {
        if let Ok(Some(member)) = room.get_member(&user_id).await {
            display_name = member.display_name().map(ToOwned::to_owned);
            if let Some(avatar) = member.avatar_url() {
                resolved = Some((avatar.to_owned(), "room"));
            }
        }
    }

    if resolved.is_none() {
        match client.account().fetch_user_profile_of(&user_id).await {
            Ok(profile) => {
                if display_name.is_none() {
                    display_name = profile
                        .get("displayname")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                }
                let avatar = profile
                    .get("avatar_url")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(matrix_sdk::ruma::OwnedMxcUri::from);
                match avatar {
                    Some(mxc) if mxc.is_valid() => resolved = Some((mxc, "profile")),
                    _ => {
                        return Ok(MatrixUserAvatarResult {
                            status: MatrixUserAvatarStatus::None,
                            source: None,
                            mxc_uri: None,
                            display_name,
                            content_type: None,
                            size_bytes: None,
                            format: None,
                        })
                    }
                }
            }
            Err(err) => {
                let not_found = err
                    .as_client_api_error()
                    .map(|api| api.status_code.as_u16() == 404)
                    .unwrap_or(false);
                if not_found {
                    return Ok(MatrixUserAvatarResult {
                        status: MatrixUserAvatarStatus::NotFound,
                        source: None,
                        mxc_uri: None,
                        display_name,
                        content_type: None,
                        size_bytes: None,
                        format: None,
                    });
                }
                return Err(err.into());
            }
        }
    }

    let Some((mxc, source)) = resolved else {
        unreachable!("avatar resolution returns early when unresolved")
    };
    let mut result = MatrixUserAvatarResult {
        status: MatrixUserAvatarStatus::Ok,
        source: Some(source.to_string()),
        mxc_uri: Some(mxc.to_string()),
        display_name,
        content_type: None,
        size_bytes: None,
        format: None,
    };
    if let Some(output_path) = request
        .output_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let (size_bytes, format) =
            media::download_avatar(client, &mxc, output_path, request.size_limit).await?;
        result.size_bytes = Some(size_bytes);
        result.format = Some(format.to_string());
    }
    Ok(result)
}

/// The currently-JOINED members of a room (ARCHITECTURE.md §9e, `user_activity`
/// `include_silent`). `room.members(JOIN)` returns the cached joined-member list,
/// fetching it from the server first if the room is lazy-loading/encrypted and the
/// members have not been synced yet — so a "who is lurking here" query works even for
/// rooms whose membership was never eagerly loaded. Display name is the member's
/// resolved name when set, else None (the caller falls back to the user id).
pub(crate) async fn room_members_internal(
    client: &Client,
    room_id: &str,
) -> MatrixResult<Vec<MatrixRoomMember>> {
    let room_id: OwnedRoomId = RoomId::parse(room_id.trim())?.to_owned();
    let room = client
        .get_room(&room_id)
        .ok_or_else(|| MatrixError::State(format!("room {room_id} is not known to the client")))?;
    let members = room.members(RoomMemberships::JOIN).await?;
    Ok(members
        .into_iter()
        .map(|member| MatrixRoomMember {
            user_id: member.user_id().to_string(),
            display_name: member.display_name().map(|name| name.to_string()),
            membership: format!("{:?}", member.membership()).to_lowercase(),
        })
        .collect())
}

pub(crate) async fn channel_info_internal(client: &Client, room_id: &str) -> MatrixResult<MatrixChannelInfo> {
    let room_id: OwnedRoomId = RoomId::parse(room_id.trim())?.to_owned();
    let room = client
        .get_room(&room_id)
        .ok_or_else(|| MatrixError::State(format!("room {room_id} is not known to the client")))?;

    // Resolve all legitimate parent spaces once (best-first): the diary `<ROOM>`
    // label uses the best parent's name; per-user limits SPACE matching (§11) uses
    // every parent id, with the first as the canonical `{space_id}` / ledger value.
    let parents = resolve_parent_spaces(&room).await;
    Ok(MatrixChannelInfo {
        room_id: room.room_id().to_string(),
        display_name: room.display_name().await.ok().and_then(display_name_or_none),
        canonical_alias: room.canonical_alias().map(|value| value.to_string()),
        alt_aliases: room
            .alt_aliases()
            .into_iter()
            .map(|value| value.to_string())
            .collect(),
        joined: room.state() == RoomState::Joined,
        is_direct: room.is_direct().await.unwrap_or(false),
        member_count: Some(room.clone_info().active_members_count() as u64),
        parent_space_name: resolve_best_parent_space_name(&parents).await,
        parent_space_ids: parents.iter().map(|(_, id, _)| id.to_string()).collect(),
    })
}

/// Collect ALL spec-legitimate parent spaces of `room`, best-first — for the diary
/// header's `<ROOM>` label (the best parent's name, ARCHITECTURE.md §9c) AND per-user
/// limits SPACE matching (all parent ids, spec PER-USER-LIMITS §11).
///
/// Iterates `Room::parent_spaces()`, keeping ONLY spec-legitimate parents
/// (`ParentSpace::Reciprocal` and `::WithPowerlevel`) and dropping
/// `::Illegitimate` / `::Unverifiable` (unconfirmed / unauthenticated claims).
/// Matrix permits multiple parents; the order is deterministic — `Reciprocal`
/// before `WithPowerlevel`, tie-broken by lowest room id — so the first entry is the
/// canonical parent. Any error in resolution degrades to an empty list rather than
/// failing the call. The `rank` (0 = Reciprocal, 1 = WithPowerlevel) is retained for
/// the sort key.
async fn resolve_parent_spaces(room: &Room) -> Vec<(u8, OwnedRoomId, Room)> {
    use futures_util::StreamExt;

    let stream = match room.parent_spaces().await {
        Ok(stream) => stream,
        Err(_) => return Vec::new(),
    };
    futures_util::pin_mut!(stream);

    let mut parents: Vec<(u8, OwnedRoomId, Room)> = Vec::new();
    while let Some(item) = stream.next().await {
        let (rank, parent_room) = match item {
            Ok(ParentSpace::Reciprocal(parent)) => (0u8, parent),
            Ok(ParentSpace::WithPowerlevel(parent)) => (1u8, parent),
            // Drop unconfirmed / unauthenticated parent claims, and skip errors.
            Ok(ParentSpace::Illegitimate(_)) | Ok(ParentSpace::Unverifiable(_)) | Err(_) => continue,
        };
        let parent_id = parent_room.room_id().to_owned();
        parents.push((rank, parent_id, parent_room));
    }
    // Best-first: Reciprocal before WithPowerlevel, tie-break by lowest room id.
    parents.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    parents
}

/// The best (first) parent space's display name, else its canonical alias, for the
/// diary header's `<ROOM>` suffix. `None` when there is no legitimate, name-resolvable
/// parent. Takes the pre-resolved, best-first list from {@link resolve_parent_spaces}.
async fn resolve_best_parent_space_name(parents: &[(u8, OwnedRoomId, Room)]) -> Option<String> {
    let parent_room = &parents.first()?.2;
    if let Ok(name) = parent_room.display_name().await {
        if let Some(name) = display_name_or_none(name) {
            return Some(name);
        }
    }
    parent_room.canonical_alias().map(|alias| alias.to_string())
}

/// Convert a resolved [`RoomDisplayName`] into an owned name, dropping the
/// placeholder variants that matrix-sdk synthesizes for a room/space with no
/// name, no canonical alias, and no resolvable heroes. `Empty` renders as the
/// literal `"Empty Room"` and `EmptyWas` as `"Empty Room (was …)"` — neither is a
/// real name, so we treat both as "no name" and return `None`, letting callers
/// fall through to a canonical alias / room id instead of surfacing the
/// placeholder. Matching on the variant (not the rendered string) keeps this
/// robust against localization / wording changes.
fn display_name_or_none(name: RoomDisplayName) -> Option<String> {
    match name {
        RoomDisplayName::Empty | RoomDisplayName::EmptyWas(_) => None,
        other => Some(other.to_string()),
    }
}

pub(crate) async fn send_message_internal(
    client: &Client,
    config: &MatrixClientConfig,
    request: &MatrixSendRequest,
) -> MatrixResult<MatrixSendResult> {
    let (room, resolved_target) = resolve_room_for_send(client, &request.room_id).await?;
    let content = build_message_content(
        config,
        &room,
        request.text.clone(),
        request.html.clone(),
        request.reply_to_id.as_deref(),
        request.thread_id.as_deref(),
    )
    .await?;
    let response = room.send(content).await?;
    Ok(MatrixSendResult {
        room_id: resolved_target.resolved_room_id,
        message_id: response.event_id.to_string(),
        thread_id: request.thread_id.clone(),
    })
}

pub(crate) async fn upload_media_internal(
    client: &Client,
    request: &MatrixUploadMediaRequest,
) -> MatrixResult<MatrixUploadMediaResult> {
    let (room, resolved_target) = resolve_room_for_send(client, &request.room_id).await?;
    let message_id = media::upload_media(&room, request).await?;
    Ok(MatrixUploadMediaResult {
        room_id: resolved_target.resolved_room_id,
        message_id,
        filename: request.filename.clone(),
        content_type: request.content_type.clone(),
    })
}

const DEFAULT_TYPING_TIMEOUT_MS: u64 = 30_000;
const MIN_TYPING_TIMEOUT_MS: u64 = 4_000;
const MAX_TYPING_TIMEOUT_MS: u64 = 120_000;

pub(crate) async fn set_typing_internal(
    client: &Client,
    room_id: &str,
    typing: bool,
    timeout_ms: Option<u64>,
) -> MatrixResult<()> {
    // Fast-path already-joined `!roomId` targets without hitting account data
    // (`is_direct`) on every typing call; fall back to `resolve_room_for_send`
    // for aliases, user targets, or rooms not yet in cache.
    let room = if let Ok(parsed) = RoomId::parse(room_id.trim()) {
        match client.get_room(&parsed) {
            Some(room) if room.state() == RoomState::Joined => room,
            _ => resolve_room_for_send(client, room_id).await?.0,
        }
    } else {
        resolve_room_for_send(client, room_id).await?.0
    };

    // Send the Client-Server typing request directly rather than calling
    // `room.typing_notice()`, which hardcodes a 4s server-side timeout and a
    // 3s client-side resend gate — leaving a <1s refresh window that races
    // with WAN latency, interval drift, and homeserver sweep timers.
    let state = if typing {
        let ms = timeout_ms
            .unwrap_or(DEFAULT_TYPING_TIMEOUT_MS)
            .clamp(MIN_TYPING_TIMEOUT_MS, MAX_TYPING_TIMEOUT_MS);
        MatrixTypingState::Yes(Duration::from_millis(ms))
    } else {
        MatrixTypingState::No
    };

    let request = CreateTypingRequest::new(
        room.own_user_id().to_owned(),
        room.room_id().to_owned(),
        state,
    );
    client.send(request).await?;
    Ok(())
}

/// Download every backed-up megolm session for a single room from the
/// server-side key backup and import it into the crypto store. Scoped per-room
/// (the `get_backup_keys_for_room` endpoint), so it stays bounded for large
/// accounts — unlike `BackupDownloadStrategy::OneShot`'s unpaginated all-rooms
/// download, which "doesn't work for any sizeable account". Used to hydrate a
/// room's history keys before a deep backfetch descent so the descent can
/// decrypt inline instead of halting at a UTD wall. Requires the backup
/// decryption key to be loaded (done by `restore_recovery` at startup); a no-op
/// when no backup or decryption key is available.
pub(crate) async fn download_room_keys_for_room_internal(
    client: &Client,
    room_id: &str,
) -> MatrixResult<()> {
    let room_id: OwnedRoomId = RoomId::parse(room_id)?.to_owned();
    client
        .encryption()
        .backups()
        .download_room_keys_for_room(&room_id)
        .await
        .map_err(|err| MatrixError::State(err.to_string()))?;
    Ok(())
}

pub(crate) async fn message_summary_internal(
    client: &Client,
    room_id: &str,
    event_id: &str,
) -> MatrixResult<Option<MatrixMessageSummary>> {
    let resolved_room_id = resolve_target_internal(client, room_id, false)
        .await?
        .resolved_room_id;
    let room_id: OwnedRoomId = RoomId::parse(resolved_room_id.as_str())?.to_owned();
    let room = client
        .get_room(&room_id)
        .ok_or_else(|| MatrixError::State(format!("room {room_id} is not known to the client")))?;
    let event_id = EventId::parse(event_id.trim())?.to_owned();
    let event = room.load_or_fetch_event(&event_id, None).await?;
    let mut summary = events::summarize_timeline_event(&event);
    if let Some(summary) = summary.as_mut() {
        if let Ok(user_id) = UserId::parse(summary.sender.as_str()) {
            summary.sender_name = room
                .get_member_no_sync(&user_id)
                .await
                .ok()
                .flatten()
                .map(|member| member.name().to_string());
        }
    }
    Ok(summary)
}

pub(crate) async fn download_media_internal(
    client: &Client,
    room_id: &str,
    event_id: &str,
    output_path: &str,
    size_limit: Option<u64>,
) -> MatrixResult<MatrixDownloadMediaResult> {
    let room_id: OwnedRoomId = RoomId::parse(room_id.trim())?.to_owned();
    let event_id = matrix_sdk::ruma::EventId::parse(event_id.trim())?;
    let room = client
        .get_room(&room_id)
        .ok_or_else(|| MatrixError::State(format!("room {room_id} is not known to the client")))?;
    media::download_media(client, &room, &event_id, output_path, size_limit).await
}

#[derive(Debug)]
struct MatrixReactionEvent {
    event_id: String,
    sender_id: String,
    key: String,
    shortcode: Option<String>,
    timestamp_ms: i64,
}

pub(crate) async fn react_message_internal(
    client: &Client,
    config: &MatrixClientConfig,
    request: &MatrixReactRequest,
    sender_id: &str,
) -> MatrixResult<MatrixReactResult> {
    let (room, resolved_target) = resolve_room_for_send(client, &request.room_id).await?;
    let message_id = EventId::parse(request.message_id.trim())?.to_owned();
    let reaction = reactions::resolve_reaction_key_info(
        config,
        &request.key,
        Some(resolved_target.resolved_room_id.as_str()),
        Utc::now().timestamp_millis(),
    )?;

    if request.remove.unwrap_or(false) {
        let events = fetch_reaction_events(&room, &message_id, 200).await?;
        let mut removed = 0u64;
        for event in events.into_iter().filter(|event| {
            event.sender_id == sender_id && reaction_key_matches(&event.key, &reaction)
        }) {
            room.redact(&EventId::parse(event.event_id.as_str())?, None, None)
                .await?;
            removed += 1;
        }
        return Ok(MatrixReactResult {
            removed,
            reaction: Some(reaction),
        });
    }

    let shortcode = reactions::serialize_shortcode_metadata(reaction.shortcode.as_deref());
    let mut relates_to = json!({
        "rel_type": RelationType::Annotation,
        "event_id": message_id,
        "key": reaction.raw.clone(),
    });
    if let Some(shortcode) = shortcode.as_ref() {
        relates_to["shortcode"] = Value::String(shortcode.clone());
        relates_to["com.beeper.reaction.shortcode"] = Value::String(shortcode.clone());
        relates_to["org.matrix.msc4027.shortcode"] = Value::String(shortcode.clone());
    }

    let mut content = json!({
        "m.relates_to": relates_to,
    });
    if let Some(shortcode) = shortcode.as_ref() {
        content["shortcode"] = Value::String(shortcode.clone());
        content["com.beeper.reaction.shortcode"] = Value::String(shortcode.clone());
        content["org.matrix.msc4027.shortcode"] = Value::String(shortcode.clone());
    }

    let _ = room.send_raw("m.reaction", content).await?;
    if reaction.kind == crate::api::MatrixReactionKeyKind::Custom {
        if let Some(shortcode) = reaction.shortcode.as_ref() {
            emoji::record_usage(
                config,
                &crate::api::MatrixCustomEmojiUsageRequest {
                    emoji: vec![crate::api::MatrixCustomEmojiRef {
                        shortcode: shortcode.clone(),
                        mxc_url: reaction.normalized.clone(),
                    }],
                    room_id: Some(resolved_target.resolved_room_id),
                    observed_at_ms: Some(Utc::now().timestamp_millis()),
                },
            )?;
        }
    }

    Ok(MatrixReactResult {
        removed: 0,
        reaction: Some(reaction),
    })
}

pub(crate) async fn list_reactions_internal(
    client: &Client,
    config: &MatrixClientConfig,
    request: &MatrixListReactionsRequest,
) -> MatrixResult<Vec<MatrixReactionSummary>> {
    let room_id = resolve_target_internal(client, &request.room_id, false)
        .await?
        .resolved_room_id;
    let room_id_owned: OwnedRoomId = RoomId::parse(room_id.as_str())?.to_owned();
    let room = client.get_room(&room_id_owned).ok_or_else(|| {
        MatrixError::State(format!("room {room_id_owned} is not known to the client"))
    })?;
    let message_id = EventId::parse(request.message_id.trim())?.to_owned();
    let events = fetch_reaction_events(&room, &message_id, request.limit.unwrap_or(100)).await?;
    let mut summaries = std::collections::BTreeMap::<String, MatrixReactionSummary>::new();

    for event in events {
        let info = reactions::resolve_reaction_key_info(
            config,
            &event.key,
            Some(room_id.as_str()),
            Utc::now().timestamp_millis(),
        )?;
        let reaction_shortcode = event.shortcode.clone().or_else(|| info.shortcode.clone());
        if info.kind == crate::api::MatrixReactionKeyKind::Custom {
            if let Some(shortcode) = reaction_shortcode.as_ref() {
                emoji::record_usage(
                    config,
                    &crate::api::MatrixCustomEmojiUsageRequest {
                        emoji: vec![crate::api::MatrixCustomEmojiRef {
                            shortcode: shortcode.clone(),
                            mxc_url: info.normalized.clone(),
                        }],
                        room_id: Some(room_id.clone()),
                        observed_at_ms: Some(event.timestamp_ms),
                    },
                )?;
            }
        }
        let summary = summaries
            .entry(info.normalized.clone())
            .or_insert(MatrixReactionSummary {
                key: info.raw.clone(),
                normalized_key: info.normalized.clone(),
                display: reaction_shortcode
                    .clone()
                    .unwrap_or_else(|| info.display.clone()),
                kind: info.kind,
                shortcode: reaction_shortcode.clone(),
                count: 0,
                users: Vec::new(),
                raw_keys: Vec::new(),
            });
        summary.count += 1;
        if summary.shortcode.is_none() && reaction_shortcode.is_some() {
            summary.shortcode = reaction_shortcode.clone();
            summary.display = reaction_shortcode
                .clone()
                .unwrap_or_else(|| info.display.clone());
        }
        if !summary.users.iter().any(|user| user == &event.sender_id) {
            summary.users.push(event.sender_id.clone());
        }
        if !summary.raw_keys.iter().any(|key| key == &event.key) {
            summary.raw_keys.push(event.key.clone());
        }
    }

    let mut output = summaries.into_values().collect::<Vec<_>>();
    output.sort_by(|left, right| {
        right
            .count
            .cmp(&left.count)
            .then_with(|| left.display.cmp(&right.display))
    });
    if let Some(limit) = request.limit {
        output.truncate(limit);
    }
    Ok(output)
}

async fn fetch_reaction_events(
    room: &Room,
    message_id: &EventId,
    limit: usize,
) -> MatrixResult<Vec<MatrixReactionEvent>> {
    let options = RelationsOptions {
        dir: Direction::Backward,
        limit: Some((limit.min(1000) as u32).into()),
        include_relations: IncludeRelations::RelationsOfTypeAndEventType(
            RelationType::Annotation,
            TimelineEventType::Reaction,
        ),
        recurse: false,
        from: None,
    };
    let relations = room.relations(message_id.to_owned(), options).await?;
    let mut output = Vec::new();

    for timeline_event in relations.chunk {
        let raw = timeline_event.into_raw();
        let event: AnySyncTimelineEvent = raw.deserialize().map_err(|err| {
            MatrixError::State(format!("failed to deserialize reaction event: {err}"))
        })?;
        let AnySyncTimelineEvent::MessageLike(message_like) = event else {
            continue;
        };
        let AnySyncMessageLikeEvent::Reaction(_) = message_like else {
            continue;
        };
        let value: Value = raw.deserialize_as_unchecked().map_err(|err| {
            MatrixError::State(format!("failed to decode reaction payload: {err}"))
        })?;
        let Some(event) = decode_reaction_event(&value) else {
            continue;
        };
        output.push(event);
    }

    Ok(output)
}

fn decode_reaction_event(value: &Value) -> Option<MatrixReactionEvent> {
    let content = value.get("content")?;
    let key = content
        .get("m.relates_to")
        .and_then(|value| value.get("key"))
        .and_then(Value::as_str)
        .map(str::to_string)?;
    let sender_id = value
        .get("sender")
        .and_then(Value::as_str)
        .map(str::to_string)?;
    let event_id = value
        .get("event_id")
        .and_then(Value::as_str)
        .map(str::to_string)?;
    Some(MatrixReactionEvent {
        event_id,
        sender_id,
        key,
        shortcode: reactions::read_reaction_shortcode(content),
        timestamp_ms: value
            .get("origin_server_ts")
            .and_then(Value::as_i64)
            .unwrap_or_default(),
    })
}

fn reaction_key_matches(key: &str, info: &crate::api::MatrixReactionInfo) -> bool {
    key == info.raw || key == info.normalized || info.shortcode.as_deref() == Some(key)
}

async fn build_client(config: &MatrixClientConfig) -> MatrixResult<Client> {
    let encryption_settings = EncryptionSettings {
        auto_enable_cross_signing: false,
        // Keep the server-side key backup enabled and maintained: every room key
        // this device receives is uploaded to the backup so a future/other device
        // can recover it. (Upload already happens once `recover()` enables the
        // backup; this makes it robust even when no backup yet exists.)
        auto_enable_backups: true,
        // Heal undecryptable events by fetching the missing megolm session from the
        // server-side key backup on each decryption failure — paginated, one session
        // per UTD, retried on every failure (including stored UTD rows re-attempted
        // by the re-decryption sweeper). This is the matrix-sdk default and what the
        // prior harness used to decrypt full room history.
        //
        // Do NOT use `BackupDownloadStrategy::OneShot`: it calls `download_all_room_keys`
        // exactly once — at the single startup that first transitions the backup to
        // enabled — in one unpaginated request that, per matrix-sdk's own source note,
        // "doesn't work for any sizeable account". That failure is swallowed by a
        // `warn!` and never retried (every later startup short-circuits on the
        // already-enabled backup), and OneShot does not install the per-UTD fallback
        // handler — so all pre-device history stays permanently undecryptable.
        backup_download_strategy: BackupDownloadStrategy::AfterDecryptionFailure,
    };

    Ok(Client::builder()
        .homeserver_url(&config.homeserver)
        .sqlite_store(&config.state_layout.sdk_store_dir, None)
        .handle_refresh_tokens()
        .with_encryption_settings(encryption_settings)
        .request_config(RequestConfig::short_retry())
        .build()
        .await?)
}

fn install_session_callbacks(client: &Client, config: &MatrixClientConfig) -> MatrixResult<()> {
    let save_config = config.clone();
    let reload_config = config.clone();
    client.set_session_callbacks(
        Box::new(move |_client| {
            let Some(stored) =
                session::load_session(&reload_config).map_err(session_callback_error)?
            else {
                return Err(session_callback_error(MatrixError::State(
                    "persisted matrix session is unavailable".to_string(),
                )));
            };
            Ok(SessionTokens {
                access_token: stored.access_token,
                refresh_token: stored.refresh_token,
            })
        }),
        Box::new(move |client| {
            let previous =
                state::read_json::<StoredSession>(&save_config.state_layout.session_file)
                    .map_err(session_callback_error)?;
            session::persist_client_session(&save_config, &client, previous.as_ref(), None)
                .map(|_| ())
                .map_err(session_callback_error)
        }),
    )?;
    Ok(())
}

fn session_callback_error(err: impl std::fmt::Display) -> Box<dyn std::error::Error + Send + Sync> {
    Box::new(std::io::Error::other(err.to_string()))
}

async fn restore_or_login(
    client: &Client,
    config: &MatrixClientConfig,
    existing_session: Option<&StoredSession>,
    shared: &Arc<SharedState>,
) -> MatrixResult<StoredSession> {
    if let Some(stored) = existing_session {
        if matches!(config.auth, MatrixAuthConfig::Password { .. })
            && stored.refresh_token.is_some()
        {
            shared.push_lifecycle(
                NativeLifecycleStage::RestoreOrLogin,
                format!(
                    "migrating persisted session for {} away from refresh tokens",
                    stored.user_id
                ),
            );
            let password = match &config.auth {
                MatrixAuthConfig::Password { password } => password,
                MatrixAuthConfig::AccessToken { .. } => unreachable!(),
            };
            return login_with_password(client, config, Some(stored), password, shared).await;
        }

        match session::restore_session(client, stored).await {
            Ok(()) => {
                shared.push_lifecycle(
                    NativeLifecycleStage::RestoreOrLogin,
                    format!("restored persisted session for {}", stored.user_id),
                );
                return session::persist_client_session(
                    config,
                    client,
                    Some(stored),
                    stored.sync_token.clone(),
                );
            }
            Err(err) => {
                shared.push_lifecycle(
                    NativeLifecycleStage::RestoreOrLogin,
                    format!(
                        "persisted session restore failed, falling back to password login: {err}"
                    ),
                );
            }
        }
    }

    let password = match &config.auth {
        MatrixAuthConfig::Password { password } => password,
        MatrixAuthConfig::AccessToken { .. } => return Err(MatrixError::State(
            "fresh startup requires password auth; access-token-only bootstrap is not supported"
                .to_string(),
        )),
    };

    login_with_password(client, config, existing_session, password, shared).await
}

async fn login_with_password(
    client: &Client,
    config: &MatrixClientConfig,
    existing_session: Option<&StoredSession>,
    password: &str,
    shared: &Arc<SharedState>,
) -> MatrixResult<StoredSession> {
    let mut login = client
        .matrix_auth()
        .login_username(&config.user_id, password);
    if let Some(existing_session) = existing_session {
        login = login.device_id(&existing_session.device_id);
    }
    if let Some(device_name) = config.device_name.as_deref() {
        login = login.initial_device_display_name(device_name);
    }

    login.send().await?;
    shared.push_lifecycle(
        NativeLifecycleStage::RestoreOrLogin,
        format!("logged in and activated device for {}", config.user_id),
    );
    session::persist_client_session(config, client, existing_session, None)
}

async fn initial_sync(
    client: &Client,
    config: &MatrixClientConfig,
    stored_session: &StoredSession,
    shared: &Arc<SharedState>,
) -> MatrixResult<String> {
    let response = client
        .sync_once(sync::build_settings(
            stored_session.sync_token.clone(),
            config.initial_sync_limit,
            Duration::from_secs(1),
        ))
        .await?;
    let stored_session = session::persist_client_session(
        config,
        client,
        Some(stored_session),
        Some(response.next_batch.clone()),
    )?;
    auto_join_invited_rooms(client, shared).await;
    refresh_diagnostics(shared, client, config, &stored_session).await;
    shared.set_sync_state(MatrixSyncState::Ready);
    Ok(response.next_batch)
}

async fn auto_join_invited_rooms(client: &Client, shared: &Arc<SharedState>) {
    for room in client.invited_rooms() {
        let room_id = room.room_id().to_string();
        match room.join().await {
            Ok(()) => shared.push_lifecycle(
                NativeLifecycleStage::StartSync,
                format!("auto-joined invited room {room_id}"),
            ),
            Err(err) => shared.push_lifecycle(
                NativeLifecycleStage::StartSync,
                format!("failed to auto-join invited room {room_id}: {err}"),
            ),
        }
    }
}

async fn refresh_diagnostics(
    shared: &Arc<SharedState>,
    client: &Client,
    config: &MatrixClientConfig,
    stored_session: &StoredSession,
) {
    let (verification_state, key_backup_state) =
        crypto::diagnostics(client, config.encryption_enabled).await;
    let now = Utc::now();

    shared.update_diagnostics(|diagnostics| {
        diagnostics.account_id = config.account_id.clone();
        diagnostics.user_id = stored_session.user_id.clone();
        diagnostics.device_id = stored_session.device_id.clone();
        diagnostics.verification_state = verification_state;
        diagnostics.key_backup_state = key_backup_state;
        diagnostics.last_successful_sync_at = Some(now);
        if diagnostics.started_at.is_none() {
            diagnostics.started_at = Some(now);
        }
    });
}

async fn run_sync_loop(
    mut client: Client,
    config: MatrixClientConfig,
    mut stored_session: StoredSession,
    shared: Arc<SharedState>,
    client_slot: Arc<Mutex<Option<Client>>>,
    mut stop_rx: watch::Receiver<bool>,
    initial_sync_token: String,
) {
    let mut sync_token = Some(initial_sync_token);

    loop {
        let settings = sync::build_settings(
            sync_token.clone(),
            config.initial_sync_limit,
            Duration::from_secs(30),
        );
        let sync_result = tokio::select! {
            _ = wait_for_stop(&mut stop_rx) => break,
            result = client.sync_once(settings) => result,
        };

        match sync_result {
            Ok(response) => {
                sync_token = Some(response.next_batch.clone());
                if let Ok(updated_session) = session::persist_client_session(
                    &config,
                    &client,
                    Some(&stored_session),
                    sync_token.clone(),
                ) {
                    stored_session = updated_session;
                }
                auto_join_invited_rooms(&client, &shared).await;
                refresh_diagnostics(&shared, &client, &config, &stored_session).await;
                shared.set_sync_state(MatrixSyncState::Ready);
            }
            Err(err) => {
                shared.push_lifecycle(
                    NativeLifecycleStage::StartSync,
                    format!("sync iteration failed: {err}"),
                );
                shared.set_sync_state(MatrixSyncState::Error);

                if is_authentication_expired(&err) {
                    match recover_sync_client(
                        &config,
                        &shared,
                        &client_slot,
                        &client,
                        &stored_session,
                    )
                    .await
                    {
                        Ok((replacement_client, replacement_session, replacement_sync_token)) => {
                            client = replacement_client;
                            stored_session = replacement_session;
                            sync_token = Some(replacement_sync_token);
                            continue;
                        }
                        Err(recovery_err) => {
                            shared.push_lifecycle(
                                NativeLifecycleStage::RestoreOrLogin,
                                format!("session recovery failed: {recovery_err}"),
                            );
                        }
                    }
                }

                tokio::select! {
                    _ = wait_for_stop(&mut stop_rx) => break,
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                }
            }
        }
    }
}

fn is_authentication_expired(err: &MatrixSdkError) -> bool {
    match err {
        MatrixSdkError::Http(http_err) => is_authentication_http_error(http_err.as_ref()),
        _ => false,
    }
}

fn is_authentication_failure(err: &MatrixError) -> bool {
    match err {
        MatrixError::MatrixSdk(inner) => is_authentication_expired(inner),
        MatrixError::Http(inner) => is_authentication_http_error(inner),
        _ => false,
    }
}

fn is_authentication_http_error(err: &HttpError) -> bool {
    matches!(
        err.client_api_error_kind(),
        Some(matrix_sdk::ruma::api::client::error::ErrorKind::UnknownToken { .. })
    ) || matches!(
        err,
        HttpError::RefreshToken(RefreshTokenError::RefreshTokenRequired)
            | HttpError::RefreshToken(RefreshTokenError::MatrixAuth(_))
    )
}

async fn recover_sync_client(
    config: &MatrixClientConfig,
    shared: &Arc<SharedState>,
    client_slot: &Arc<Mutex<Option<Client>>>,
    current_client: &Client,
    stored_session: &StoredSession,
) -> MatrixResult<(Client, StoredSession, String)> {
    shared.set_sync_state(MatrixSyncState::Starting);
    let (replacement_client, replacement_session) =
        reauthenticate_client(config, shared, Some(current_client.clone()), stored_session).await?;
    let replacement_sync_token =
        initial_sync(&replacement_client, config, &replacement_session, shared).await?;
    register_inbound_handler(&replacement_client, shared.clone(), config.clone());

    let old_client = {
        let mut slot = client_slot
            .lock()
            .expect("matrix client slot mutex poisoned");
        slot.replace(replacement_client.clone())
    };
    if let Some(old_client) = old_client {
        drop(old_client);
    } else {
        drop(current_client.clone());
    }

    Ok((
        replacement_client,
        replacement_session,
        replacement_sync_token,
    ))
}

async fn recover_startup_client(
    config: &MatrixClientConfig,
    shared: &Arc<SharedState>,
    current_client: Client,
    stored_session: &StoredSession,
) -> MatrixResult<(Client, StoredSession, String)> {
    let (replacement_client, replacement_session) =
        reauthenticate_client(config, shared, Some(current_client), stored_session).await?;
    let replacement_sync_token =
        initial_sync(&replacement_client, config, &replacement_session, shared).await?;

    Ok((
        replacement_client,
        replacement_session,
        replacement_sync_token,
    ))
}

async fn reauthenticate_client(
    config: &MatrixClientConfig,
    shared: &Arc<SharedState>,
    current_client: Option<Client>,
    stored_session: &StoredSession,
) -> MatrixResult<(Client, StoredSession)> {
    let password = match &config.auth {
        MatrixAuthConfig::Password { password } => password.as_str(),
        MatrixAuthConfig::AccessToken { .. } => {
            return Err(MatrixError::State(
                "matrix session expired and no password auth is configured for recovery"
                    .to_string(),
            ))
        }
    };

    shared.push_lifecycle(
        NativeLifecycleStage::RestoreOrLogin,
        format!(
            "session expired for {}; re-authenticating with device {}",
            stored_session.user_id, stored_session.device_id
        ),
    );

    drop(current_client);

    let replacement_client = build_client(config).await?;
    install_session_callbacks(&replacement_client, config)?;
    let replacement_session = login_with_password(
        &replacement_client,
        config,
        Some(stored_session),
        password,
        shared,
    )
    .await?;
    shared.push_lifecycle(
        NativeLifecycleStage::PersistSession,
        format!(
            "persisted matrix session at {}",
            config.state_layout.session_file
        ),
    );
    Ok((replacement_client, replacement_session))
}

pub(crate) async fn set_profile_internal(
    client: &Client,
    request: &MatrixSetProfileRequest,
) -> MatrixResult<MatrixSetProfileResult> {
    let account = client.account();
    let mut result_name: Option<String> = None;
    let mut result_avatar: Option<String> = None;

    if let Some(name) = &request.display_name {
        let name = name.trim();
        if name.is_empty() {
            account.set_display_name(None).await?;
        } else {
            account.set_display_name(Some(name)).await?;
            result_name = Some(name.to_string());
        }
    }

    if let Some(data_b64) = &request.avatar_data_base64 {
        let data = base64::engine::general_purpose::STANDARD
            .decode(data_b64.trim())
            .map_err(|err| MatrixError::State(format!("invalid base64 avatar data: {err}")))?;
        let content_type_str = request
            .avatar_content_type
            .as_deref()
            .unwrap_or("image/png");
        let content_type = mime::Mime::from_str(content_type_str).map_err(|err| {
            MatrixError::State(format!("invalid avatar content type {content_type_str}: {err}"))
        })?;
        let response = client.media().upload(&content_type, data, None).await?;
        account
            .set_avatar_url(Some(&response.content_uri))
            .await?;
        result_avatar = Some(response.content_uri.to_string());
    } else if let Some(mxc_url) = &request.avatar_url {
        let uri = matrix_sdk::ruma::OwnedMxcUri::from(mxc_url.as_str());
        account.set_avatar_url(Some(&uri)).await?;
        result_avatar = Some(mxc_url.clone());
    }

    Ok(MatrixSetProfileResult {
        display_name: result_name,
        avatar_url: result_avatar,
    })
}

pub(crate) async fn create_poll_internal(
    client: &Client,
    request: &MatrixCreatePollRequest,
) -> MatrixResult<MatrixCreatePollResult> {
    let (room, resolved_target) = resolve_room_for_send(client, &request.room_id).await?;
    let max_selections = request.max_selections.unwrap_or(1);

    let answers: Vec<Value> = request
        .answers
        .iter()
        .map(|a| json!({ "id": a.id, "m.text": a.text }))
        .collect();

    let fallback_lines: Vec<String> = request
        .answers
        .iter()
        .enumerate()
        .map(|(i, a)| format!("{}. {}", i + 1, a.text))
        .collect();
    let fallback = format!("{}\n{}", request.question, fallback_lines.join("\n"));

    let mut content = json!({
        "m.poll.start": {
            "question": { "m.text": request.question },
            "kind": "m.poll.disclosed",
            "max_selections": max_selections,
            "answers": answers,
        },
        "org.matrix.msc3381.v2.poll.start": {
            "question": { "m.text": request.question },
            "kind": "org.matrix.msc3381.v2.poll.disclosed",
            "max_selections": max_selections,
            "answers": answers,
        },
        "m.text": fallback,
        "org.matrix.msc1767.text": fallback,
    });

    if let Some(relates_to) = media::build_relates_to(request.reply_to_id.as_deref(), request.thread_id.as_deref())? {
        content["m.relates_to"] = relates_to;
    }

    let response = room.send_raw("m.poll.start", content).await?;
    Ok(MatrixCreatePollResult {
        room_id: resolved_target.resolved_room_id,
        event_id: response.event_id.to_string(),
    })
}

pub(crate) async fn poll_vote_internal(
    client: &Client,
    request: &MatrixPollVoteRequest,
) -> MatrixResult<MatrixPollVoteResult> {
    let (room, resolved_target) = resolve_room_for_send(client, &request.room_id).await?;

    let content = json!({
        "m.poll.response": { "answers": request.answer_ids },
        "org.matrix.msc3381.poll.response": { "answers": request.answer_ids },
        "m.relates_to": {
            "rel_type": "m.reference",
            "event_id": request.poll_event_id,
        },
    });

    let response = room.send_raw("m.poll.response", content).await?;
    Ok(MatrixPollVoteResult {
        room_id: resolved_target.resolved_room_id,
        event_id: response.event_id.to_string(),
    })
}

async fn wait_for_stop(stop_rx: &mut watch::Receiver<bool>) {
    if *stop_rx.borrow() {
        return;
    }

    while stop_rx.changed().await.is_ok() {
        if *stop_rx.borrow() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, path::PathBuf, time::Duration};

    use serde_json::json;
    use tokio::runtime::Runtime;
    use uuid::Uuid;
    use wiremock::{
        matchers::{body_partial_json, header, method, path, query_param},
        Mock, MockServer, ResponseTemplate,
    };

    use crate::{
        api::{
            MatrixAuthConfig, MatrixClientConfig, MatrixStateLayout, MatrixSyncState, StoredSession,
        },
        client::MatrixCoreService,
    };

    use super::decode_reaction_event;

    fn unique_root() -> PathBuf {
        std::env::temp_dir().join(format!("openclaw-matrix-rust-{}", Uuid::new_v4()))
    }

    fn sample_config(root: &PathBuf, homeserver: &str) -> MatrixClientConfig {
        MatrixClientConfig {
            account_id: "default".to_string(),
            homeserver: homeserver.to_string(),
            user_id: "@bot:example.org".to_string(),
            auth: MatrixAuthConfig::Password {
                password: "secret".to_string(),
            },
            recovery_key: None,
            device_name: Some("OpenClaw Matrix Rust".to_string()),
            initial_sync_limit: 50,
            encryption_enabled: true,
            default_thread_replies: "inbound".to_string(),
            reply_to_mode: "off".to_string(),
            state_layout: MatrixStateLayout {
                root_dir: root.display().to_string(),
                session_file: root.join("session.json").display().to_string(),
                sdk_store_dir: root.join("sdk-store").display().to_string(),
                crypto_store_dir: root.join("crypto-store").display().to_string(),
                media_cache_dir: root.join("media-cache").display().to_string(),
                emoji_catalog_file: root.join("emoji.json").display().to_string(),
                reactions_file: root.join("reactions.json").display().to_string(),
                logs_dir: root.join("logs").display().to_string(),
            },
            room_overrides: Default::default(),
        }
    }

    async fn mount_login(server: &MockServer) {
        mount_login_response(server, "token-1", "refresh-1", 300000, 1).await;
    }

    async fn mount_login_response(
        server: &MockServer,
        access_token: &str,
        refresh_token: &str,
        expires_in_ms: u64,
        priority: u8,
    ) {
        mount_versions(server).await;

        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/login"))
            .and(header("content-type", "application/json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "user_id": "@bot:example.org",
                "device_id": "OCLAWDEVICE",
                "access_token": access_token,
                "refresh_token": refresh_token,
                "expires_in_ms": expires_in_ms
            })))
            .with_priority(priority)
            .up_to_n_times(1)
            .mount(server)
            .await;

        Mock::given(method("POST"))
            .and(path("/_matrix/client/r0/login"))
            .and(header("content-type", "application/json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "user_id": "@bot:example.org",
                "device_id": "OCLAWDEVICE",
                "access_token": access_token,
                "refresh_token": refresh_token,
                "expires_in_ms": expires_in_ms
            })))
            .with_priority(priority)
            .up_to_n_times(1)
            .mount(server)
            .await;
    }

    async fn mount_refresh_response(
        server: &MockServer,
        refresh_token: &str,
        access_token: &str,
        next_refresh_token: &str,
        expires_in_ms: u64,
        priority: u8,
    ) {
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/refresh"))
            .and(body_partial_json(serde_json::json!({
                "refresh_token": refresh_token
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": access_token,
                "refresh_token": next_refresh_token,
                "expires_in_ms": expires_in_ms
            })))
            .with_priority(priority)
            .up_to_n_times(1)
            .mount(server)
            .await;
    }

    async fn mount_versions(server: &MockServer) {
        Mock::given(method("GET"))
            .and(path("/_matrix/client/versions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "versions": ["r0.6.1", "v1.11"]
            })))
            .mount(server)
            .await;
    }

    async fn mount_sync(server: &MockServer, since: Option<&str>, next_batch: &str) {
        mount_sync_for_token(server, "token-1", since, next_batch).await;
    }

    async fn mount_sync_for_token(
        server: &MockServer,
        access_token: &str,
        since: Option<&str>,
        next_batch: &str,
    ) {
        let mock = Mock::given(method("GET"))
            .and(path("/_matrix/client/v3/sync"))
            .and(header("authorization", format!("Bearer {access_token}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "next_batch": next_batch,
                "rooms": {},
                "presence": {},
                "account_data": {},
                "to_device": {},
                "device_lists": {},
                "device_one_time_keys_count": {}
            })))
            .up_to_n_times(1);

        let _ = since;
        mock.mount(server).await;

        Mock::given(method("GET"))
            .and(path("/_matrix/client/r0/sync"))
            .and(header("authorization", format!("Bearer {access_token}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "next_batch": next_batch,
                "rooms": {},
                "presence": {},
                "account_data": {},
                "to_device": {},
                "device_lists": {},
                "device_one_time_keys_count": {}
            })))
            .up_to_n_times(1)
            .mount(server)
            .await;
    }

    #[test]
    fn decodes_reaction_shortcode_metadata_from_content() {
        let event = decode_reaction_event(&json!({
            "event_id": "$reaction",
            "sender": "@user:example.org",
            "origin_server_ts": 1234,
            "content": {
                "m.relates_to": {
                    "rel_type": "m.annotation",
                    "event_id": "$message",
                    "key": "mxc://example.org/blobwave",
                    "org.matrix.msc4027.shortcode": "blobwave"
                },
                "shortcode": "blobwave"
            }
        }))
        .unwrap();

        assert_eq!(event.key, "mxc://example.org/blobwave");
        assert_eq!(event.shortcode.as_deref(), Some(":blobwave:"));
        assert_eq!(event.timestamp_ms, 1234);
    }

    #[test]
    fn reuses_device_across_restart() {
        let root = unique_root();
        let runtime = Runtime::new().unwrap();
        let server = runtime.block_on(MockServer::start());
        runtime.block_on(mount_login(&server));
        runtime.block_on(mount_sync(&server, None, "next-1"));

        let config = sample_config(&root, &server.uri());
        let mut first = MatrixCoreService::new();
        let first_diagnostics = first.start(config.clone()).unwrap();
        first.stop();

        runtime.block_on(mount_login_response(
            &server,
            "token-2",
            "refresh-2",
            300000,
            2,
        ));
        runtime.block_on(mount_sync_for_token(
            &server,
            "token-2",
            Some("next-1"),
            "next-2",
        ));

        let mut second = MatrixCoreService::new();
        let second_diagnostics = second.start(config).unwrap();
        second.stop();

        assert_eq!(first_diagnostics.device_id, second_diagnostics.device_id);

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn relogs_after_refresh_token_rejection() {
        let root = unique_root();
        let runtime = Runtime::new().unwrap();
        let server = runtime.block_on(MockServer::start());
        runtime.block_on(mount_login_response(
            &server,
            "token-1",
            "refresh-1",
            300000,
            1,
        ));
        runtime.block_on(mount_login_response(
            &server,
            "token-2",
            "refresh-2",
            300000,
            2,
        ));
        runtime.block_on(mount_sync_for_token(&server, "token-1", None, "next-1"));
        runtime.block_on(mount_sync_for_token(
            &server,
            "token-2",
            Some("next-1"),
            "next-2",
        ));
        runtime.block_on(async {
            Mock::given(method("GET"))
                .and(path("/_matrix/client/v3/sync"))
                .and(header("authorization", "Bearer token-2"))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "next_batch": "steady",
                    "rooms": {},
                    "presence": {},
                    "account_data": {},
                    "to_device": {},
                    "device_lists": {},
                    "device_one_time_keys_count": {}
                })))
                .with_priority(10)
                .mount(&server)
                .await;
        });
        runtime.block_on(async {
            Mock::given(method("GET"))
                .and(path("/_matrix/client/v3/sync"))
                .and(header("authorization", "Bearer token-1"))
                .and(query_param("since", "next-1"))
                .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({
                    "errcode": "M_UNKNOWN_TOKEN",
                    "error": "Expired access token",
                    "soft_logout": false
                })))
                .with_priority(1)
                .up_to_n_times(1)
                .mount(&server)
                .await;

            Mock::given(method("POST"))
                .and(path("/_matrix/client/v3/refresh"))
                .and(body_partial_json(serde_json::json!({
                    "refresh_token": "refresh-1"
                })))
                .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({
                    "errcode": "M_UNKNOWN_TOKEN",
                    "error": "Invalid refresh token",
                    "soft_logout": false
                })))
                .up_to_n_times(1)
                .mount(&server)
                .await;
        });

        let config = sample_config(&root, &server.uri());
        let mut service = MatrixCoreService::new();
        let started = service.start(config).unwrap();
        assert_eq!(started.sync_state, MatrixSyncState::Ready);

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let (diagnostics, stored) = loop {
            let diagnostics = service.diagnostics();
            let stored = fs::read_to_string(root.join("session.json"))
                .ok()
                .and_then(|value| serde_json::from_str::<StoredSession>(&value).ok());

            if diagnostics.sync_state == MatrixSyncState::Ready
                && stored
                    .as_ref()
                    .is_some_and(|session| session.access_token == "token-2")
            {
                break (diagnostics, stored.unwrap());
            }

            if std::time::Instant::now() >= deadline {
                service.stop();
                panic!(
                    "matrix client did not recover session in time; diagnostics={diagnostics:?} stored={stored:?}"
                );
            }

            std::thread::sleep(Duration::from_millis(100));
        };
        service.stop();

        assert_eq!(diagnostics.device_id, "OCLAWDEVICE");
        assert_eq!(diagnostics.sync_state, MatrixSyncState::Ready);
        assert_eq!(stored.access_token, "token-2");
        assert_eq!(stored.refresh_token.as_deref(), Some("refresh-2"));
        assert_ne!(stored.sync_token.as_deref(), Some("next-1"));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recovers_expired_session_during_startup_initial_sync() {
        let root = unique_root();
        let runtime = Runtime::new().unwrap();
        let server = runtime.block_on(MockServer::start());
        runtime.block_on(mount_login_response(
            &server,
            "token-1",
            "refresh-1",
            300000,
            1,
        ));
        runtime.block_on(mount_sync_for_token(&server, "token-1", None, "next-1"));

        let config = sample_config(&root, &server.uri());
        let mut first = MatrixCoreService::new();
        let first_diagnostics = first.start(config.clone()).unwrap();
        first.stop();

        assert_eq!(first_diagnostics.sync_state, MatrixSyncState::Ready);

        runtime.block_on(mount_login_response(
            &server,
            "token-2",
            "refresh-2",
            300000,
            2,
        ));
        runtime.block_on(async {
            Mock::given(method("GET"))
                .and(path("/_matrix/client/v3/sync"))
                .and(header("authorization", "Bearer token-2"))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "next_batch": "startup-steady",
                    "rooms": {},
                    "presence": {},
                    "account_data": {},
                    "to_device": {},
                    "device_lists": {},
                    "device_one_time_keys_count": {}
                })))
                .with_priority(10)
                .mount(&server)
                .await;

            Mock::given(method("GET"))
                .and(path("/_matrix/client/v3/sync"))
                .and(header("authorization", "Bearer token-1"))
                .and(query_param("since", "next-1"))
                .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({
                    "errcode": "M_UNKNOWN_TOKEN",
                    "error": "Expired access token",
                    "soft_logout": false
                })))
                .with_priority(1)
                .up_to_n_times(1)
                .mount(&server)
                .await;

            Mock::given(method("POST"))
                .and(path("/_matrix/client/v3/refresh"))
                .and(body_partial_json(serde_json::json!({
                    "refresh_token": "refresh-1"
                })))
                .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({
                    "errcode": "M_UNKNOWN_TOKEN",
                    "error": "Invalid refresh token",
                    "soft_logout": false
                })))
                .up_to_n_times(1)
                .mount(&server)
                .await;
        });

        let mut recovered = MatrixCoreService::new();
        let diagnostics = recovered.start(config).unwrap();
        recovered.stop();

        let stored = fs::read_to_string(root.join("session.json")).unwrap();
        let stored: StoredSession = serde_json::from_str(&stored).unwrap();

        assert_eq!(diagnostics.sync_state, MatrixSyncState::Ready);
        assert_eq!(diagnostics.device_id, "OCLAWDEVICE");
        assert_eq!(stored.access_token, "token-2");
        assert_eq!(stored.refresh_token.as_deref(), Some("refresh-2"));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refreshes_session_automatically_during_sync() {
        let root = unique_root();
        let runtime = Runtime::new().unwrap();
        let server = runtime.block_on(MockServer::start());
        runtime.block_on(mount_login_response(
            &server,
            "token-1",
            "refresh-1",
            300000,
            1,
        ));
        runtime.block_on(mount_sync_for_token(&server, "token-1", None, "next-1"));
        runtime.block_on(async {
            Mock::given(method("GET"))
                .and(path("/_matrix/client/v3/sync"))
                .and(header("authorization", "Bearer token-1"))
                .and(query_param("since", "next-1"))
                .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({
                    "errcode": "M_UNKNOWN_TOKEN",
                    "error": "Expired access token",
                    "soft_logout": false
                })))
                .with_priority(1)
                .up_to_n_times(1)
                .mount(&server)
                .await;
        });
        runtime.block_on(mount_refresh_response(
            &server,
            "refresh-1",
            "token-2",
            "refresh-2",
            300000,
            1,
        ));
        runtime.block_on(mount_sync_for_token(
            &server,
            "token-2",
            Some("next-1"),
            "next-2",
        ));
        runtime.block_on(async {
            Mock::given(method("GET"))
                .and(path("/_matrix/client/v3/sync"))
                .and(header("authorization", "Bearer token-2"))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "next_batch": "steady",
                    "rooms": {},
                    "presence": {},
                    "account_data": {},
                    "to_device": {},
                    "device_lists": {},
                    "device_one_time_keys_count": {}
                })))
                .with_priority(10)
                .mount(&server)
                .await;

            Mock::given(method("POST"))
                .and(path("/_matrix/client/v3/login"))
                .respond_with(ResponseTemplate::new(500))
                .mount(&server)
                .await;
        });

        let config = sample_config(&root, &server.uri());
        let mut service = MatrixCoreService::new();
        let started = service.start(config).unwrap();
        assert_eq!(started.sync_state, MatrixSyncState::Ready);

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let stored = loop {
            let stored = fs::read_to_string(root.join("session.json"))
                .ok()
                .and_then(|value| serde_json::from_str::<StoredSession>(&value).ok());

            if stored
                .as_ref()
                .is_some_and(|session| session.access_token == "token-2")
            {
                break stored.unwrap();
            }

            if std::time::Instant::now() >= deadline {
                service.stop();
                panic!("matrix client did not refresh proactively in time; stored={stored:?}");
            }

            std::thread::sleep(Duration::from_millis(100));
        };
        service.stop();

        assert_eq!(stored.refresh_token.as_deref(), Some("refresh-2"));

        fs::remove_dir_all(root).unwrap();
    }
}
