//! Cloud-hosted durable conversation catalog (`RFC-010` §4.1.1, §4.1.3, §4.2.5, §4.3.3).
//!
//! Strictly additive over `settings.schema_version = 1`, `wasm32`-clean, and respecting
//! `MAX_BIND_PARAMS = 90` via [`super::chunk_params`].

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::gc::withdraw_cloud_archive_stream_tx;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlVal, assert_bind_limit};
use crate::util::cut_bytes;
use crate::{CoreResult, EngineConfig, sql_params};

use super::{
    AttentionItemRow, BoundedSweepResult, chunk_params, dedup_strs, delete_setting,
    get_blob_setting, placeholders, set_blob_setting,
};

/// Reserved `node_id` for Cloud-hosted durable conversations (`RFC-010` §4.1.2).
/// Never inserted into `nodes` or `node_agents`.
pub const CLOUD_NODE_ID: &str = "__cloud__";

/// Maximum non-deleted human cloud conversations per tenant (`<= DO_MAX_SQL_LIMIT`).
pub const MAX_CLOUD_CONVERSATIONS: usize = 500;

/// Maximum active (`initializing | active`) persistent Bot conversations per tenant (`RFC-016` §4.2).
pub const MAX_BOT_PERSISTENT_CONVERSATIONS: usize = 250;

/// Maximum active (`initializing | active`) isolated/automated Bot conversations per tenant
/// (`RFC-016` §4.2; `'released'` rows are excluded from active quota).
pub const MAX_BOT_AUTOMATED_CONVERSATIONS: usize = 128;

/// Default retention TTL for `'released'` isolated Bot conversation R2 archives (`30 days`).
pub const DEFAULT_RELEASED_ARCHIVE_RETENTION_MS: i64 = 30 * 86_400 * 1000;

/// Default bounded sweep limit for expired `'released'` conversation archives.
pub const CLOUD_RELEASED_EXPIRE_SWEEP_LIMIT: usize = 64;

/// Maximum live archival memory notes originating from cloud conversations (tracked via
/// `cloud_memory_saves.note_id`, immune to owner edits overwriting `provenance`/`node_id`).
pub const MAX_CLOUD_ARCHIVAL_NOTES: usize = 100;

/// Maximum page size for `GET /api/v1/cloud/conversations`.
pub const MAX_CLOUD_LIST_LIMIT: usize = 100;

/// `settings` key prefix for optional per-conversation validated model metadata hints
/// (`cloud:model_meta:<convId>`, zero schema change / zero `ALTER TABLE`; `Astra P1-10`).
pub const CLOUD_MODEL_META_SETTING_PREFIX: &str = "cloud:model_meta:";

/// `settings` key prefix for the atomic `PikaBeginSeal` / `PikaBeginRelease` barrier
/// (`cloud:sealing:<convId>`, zero schema change; `WaitLifecycle.tla` `~convSealed`).
pub const CLOUD_SEALING_BARRIER_PREFIX: &str = "cloud:sealing:";
/// Tentative release barrier self-healing deadline (`begin_release` arms `repair_deadline_ms`).
pub const CLOUD_RELEASE_BARRIER_REPAIR_MS: i64 = 30_000;

pub fn cloud_sealing_barrier_setting_key(conv_id: &str) -> String {
    format!("{CLOUD_SEALING_BARRIER_PREFIX}{conv_id}")
}

/// Owning attempt data persisted in `cloud_release_barriers` (`mode` seal|release, unique
/// `release_token`, and release self-healing `deadline_ms` exclusively on this table).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvSealingBarrier {
    pub token: String,
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
}

pub fn get_cloud_conv_sealing_barrier(
    r: &dyn MetaRead,
    conv_id: &str,
) -> Result<Option<CloudConvSealingBarrier>> {
    r.query_opt_map(
        "SELECT release_token, mode, deadline_ms, expires_at_ms FROM cloud_release_barriers \
         WHERE conversation_id = ?1",
        sql_params!(conv_id),
        |row| {
            Ok(CloudConvSealingBarrier {
                token: row.get_str(0)?.to_owned(),
                mode: row.get_str(1)?.to_owned(),
                deadline_ms: row.get_opt_i64(2)?,
                expires_at_ms: row.get_opt_i64(3)?,
            })
        },
    )
}

/// Returns `true` iff the atomic `PikaBeginSeal` / `PikaBeginRelease` barrier is set for
/// `conv_id`.
pub fn is_cloud_conv_sealing_or_releasing(r: &dyn MetaRead, conv_id: &str) -> Result<bool> {
    r.exists(
        "SELECT 1 FROM cloud_release_barriers WHERE conversation_id = ?1 LIMIT 1",
        sql_params!(conv_id),
    )
}

/// Result of attempting to abort a barrier with an owning attempt token.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClearSealBarrierOutcome {
    Cleared,
    NotSet,
    TokenMismatch,
}

/// Token-fenced abort/release rollback: deletes the barrier row ONLY when `token` matches the
/// persisted owning attempt. Never touches `cloud_conversations.repair_state`/`repair_deadline_ms`.
pub fn clear_cloud_conv_sealing_barrier_with_token_tx(
    tx: &mut dyn MetaTx,
    conv_id: &str,
    token: &str,
) -> Result<ClearSealBarrierOutcome> {
    let Some(barrier) = get_cloud_conv_sealing_barrier(tx, conv_id)? else {
        return Ok(ClearSealBarrierOutcome::NotSet);
    };
    let token = token.trim();
    if token.is_empty() || barrier.token.is_empty() || barrier.token != token {
        return Ok(ClearSealBarrierOutcome::TokenMismatch);
    }
    clear_cloud_conv_sealing_barrier_tx(tx, conv_id)?;
    Ok(ClearSealBarrierOutcome::Cleared)
}

/// 2PC disposition for the tentative `cloud:sealing:<id>` barrier when `ConversationDO`
/// `/__internal/release` returns/fails. Only an explicit pre-commit 4xx rejection aborts the
/// barrier; a 5xx/transport/timeout error is ambiguous (the DO may already have committed
/// `released`) and MUST keep the barrier for idempotent `finish_release` retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReleaseBarrierDisposition {
    Abort,
    KeepForRetry,
}

pub const fn release_barrier_disposition_after_conv_error(
    status: Option<u16>,
) -> ReleaseBarrierDisposition {
    match status {
        Some(400..=499) => ReleaseBarrierDisposition::Abort,
        _ => ReleaseBarrierDisposition::KeepForRetry,
    }
}

/// A failure from `PikaDO /__internal/cloud-conv-release` (`finish_release`) happens only after
/// `ConversationDO` committed `released` (200); never abort the barrier—PikaDO retries
/// `finish_release` idempotently with the barrier intact.
pub const fn release_barrier_disposition_after_finish_error(
    _status: Option<u16>,
) -> ReleaseBarrierDisposition {
    ReleaseBarrierDisposition::KeepForRetry
}

/// Clears the atomic `PikaBeginSeal` / `PikaBeginRelease` barrier row for `conv_id`.
/// Archive `cloud_conversations.repair_state`/`repair_deadline_ms` are NEVER touched here.
pub fn clear_cloud_conv_sealing_barrier_tx(tx: &mut dyn MetaTx, conv_id: &str) -> Result<()> {
    tx.execute(
        "DELETE FROM cloud_release_barriers WHERE conversation_id = ?1",
        sql_params!(conv_id),
    )?;
    Ok(())
}

/// Persisted optional per-conversation model metadata hints stored in `settings` under
/// `cloud:model_meta:<convId>` so subsequent `GET /__internal/cloud-conv/config` convergences and
/// non-model PATCHes preserve discovered model limits (e.g. `32K` windows) instead of regressing
/// to `200K`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCloudModelMetaHints {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
}

impl StoredCloudModelMetaHints {
    pub fn is_empty(&self) -> bool {
        self.context_window.is_none() && self.max_tokens.is_none() && self.api.is_none()
    }
}

pub fn cloud_model_meta_setting_key(conv_id: &str) -> String {
    format!("{CLOUD_MODEL_META_SETTING_PREFIX}{conv_id}")
}

pub fn get_cloud_model_meta_hints(
    r: &dyn MetaRead,
    conv_id: &str,
) -> Result<Option<StoredCloudModelMetaHints>> {
    let key = cloud_model_meta_setting_key(conv_id);
    let Some(bytes) = get_blob_setting(r, &key)? else {
        return Ok(None);
    };
    Ok(serde_json::from_slice::<StoredCloudModelMetaHints>(&bytes)
        .ok()
        .filter(|h| !h.is_empty()))
}

pub fn set_cloud_model_meta_hints(
    tx: &mut dyn MetaTx,
    conv_id: &str,
    hints: Option<&StoredCloudModelMetaHints>,
) -> Result<()> {
    match hints.filter(|h| !h.is_empty()) {
        Some(h) => {
            let key = cloud_model_meta_setting_key(conv_id);
            let bytes = serde_json::to_vec(h)?;
            set_blob_setting(tx, &key, &bytes)
        }
        None => delete_cloud_model_meta_hints(tx, conv_id),
    }
}

pub fn delete_cloud_model_meta_hints(tx: &mut dyn MetaTx, conv_id: &str) -> Result<()> {
    let key = cloud_model_meta_setting_key(conv_id);
    delete_setting(tx, &key)
}

/// Default `initializing` reservation timeout (`30 s`).
pub const CLOUD_INIT_DEADLINE_MS: i64 = 30_000;

/// Lease duration when claiming a pending archive repair (`60 s`).
pub const CLOUD_REPAIR_LEASE_MS: i64 = 60_000;

/// Lease duration when claiming a pending DO purge (`120 s`).
pub const CLOUD_PURGE_LEASE_MS: i64 = 120_000;

/// Deferral window when `PIKA_CLOUD_JOBS` is absent or cloud purge is disabled (`300 s`).
pub const CLOUD_DISABLED_DEFER_MS: i64 = 300_000;

/// Maximum exponential backoff cap for failing DO purges (`1 h`; purges are never quarantined).
pub const CLOUD_PURGE_MAX_BACKOFF_MS: i64 = 3_600_000;

/// Attempt threshold at which failing DO purges emit a telemetry anomaly alert.
pub const CLOUD_PURGE_ALERT_ATTEMPTS: i64 = 12;

/// Follow-up alarm delay when due cloud maintenance work remains after a commit (`5 s`).
pub const CLOUD_MAINT_FOLLOWUP_DUE_MS: i64 = 5_000;

/// Create idempotency key TTL (`24 h`).
pub const CLOUD_IDEMPOTENCY_TTL_MS: i64 = 86_400_000;

/// Scope string for conversation creation idempotency keys.
pub const CLOUD_IDEMPOTENCY_SCOPE_CREATE: &str = "conv_create";

/// Default `tools_json` value matching DDL column default.
pub const CLOUD_DEFAULT_TOOLS_JSON: &str =
    r#"{"memory":true,"web":false,"mcp":false,"browser":false}"#;

/// Maximum expired `initializing` rows folded per `CloudMaintenance` begin transaction.
pub const CLOUD_MAINT_MAX_EXPIRED_INIT: usize = 32;

/// Maximum pending archive repairs claimed per `CloudMaintenance` begin transaction.
pub const CLOUD_MAINT_MAX_REPAIRS: usize = 4;

/// Maximum pending DO purges claimed per `CloudMaintenance` begin transaction.
pub const CLOUD_MAINT_MAX_PURGES: usize = 8;

/// Retry delay while an archive repair is still catching up to its frozen target (`5 s`).
pub const CLOUD_REPAIR_PENDING_RETRY_MS: i64 = 5_000;
/// Maximum transient repair failures (including HTTP/transport errors) before a repair ends visibly.
pub const CLOUD_REPAIR_MAX_FAILURES: usize = 8;

/// Expiry carried by a seal attempt and enforced by an upgraded `ConversationDO`.
pub const CLOUD_SEAL_ATTEMPT_TTL_MS: i64 = 160_000;
/// Retry interval while a seal barrier stays unclear/in progress.
pub const CLOUD_SEAL_RECONCILE_RETRY_MS: i64 = 60_000;
/// Older `pika-conv` ignores the expiry; clear an idle old-conv barrier only after this bound.
pub const CLOUD_OLD_CONV_SEAL_BOUND_MS: i64 = 300_000;

/// Default bounded sweep limit for expired `cloud_idempotency_keys` (`SweepGc`).
pub const CLOUD_IDEMPOTENCY_SWEEP_LIMIT: usize = 128;

/// Per-conversation sliding-window rate cap for cloud `memory_save` (`10 / hour`).
pub const CLOUD_MEMORY_MAX_SAVES_PER_HOUR: i64 = 10;

/// Sliding window for cloud `memory_save` rate limiting (`1 hour`).
pub const CLOUD_MEMORY_RATE_WINDOW_MS: i64 = 3_600_000;

const MAX_CLOUD_ERROR_BYTES: usize = 256;

// ============================================================================
// Lifecycle, Repair, Data-Access, & Status Enums
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudLifecycleState {
    Initializing,
    Active,
    Sealed,
    Released,
    Deleting,
}

impl CloudLifecycleState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Initializing => "initializing",
            Self::Active => "active",
            Self::Sealed => "sealed",
            Self::Released => "released",
            Self::Deleting => "deleting",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "initializing" => Ok(Self::Initializing),
            "active" => Ok(Self::Active),
            "sealed" => Ok(Self::Sealed),
            "released" => Ok(Self::Released),
            "deleting" => Ok(Self::Deleting),
            other => bail!("invalid cloud lifecycle_state {other:?}"),
        }
    }

    /// Returns `true` for lifecycle states protected against regular session/project deletes
    /// and orphan GC (`initializing`, `active`, `sealed`, `released`).
    pub const fn is_protected(self) -> bool {
        matches!(
            self,
            Self::Initializing | Self::Active | Self::Sealed | Self::Released
        )
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudOwnerKind {
    #[default]
    Human,
    BotPersistent,
    BotAutomated,
}

impl CloudOwnerKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Human => "human",
            Self::BotPersistent => "bot_persistent",
            Self::BotAutomated => "bot_automated",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "human" => Ok(Self::Human),
            "bot_persistent" => Ok(Self::BotPersistent),
            "bot_automated" => Ok(Self::BotAutomated),
            other => bail!("invalid cloud owner_kind {other:?}"),
        }
    }

    pub const fn quota_limit(self) -> usize {
        match self {
            Self::Human => MAX_CLOUD_CONVERSATIONS,
            Self::BotPersistent => MAX_BOT_PERSISTENT_CONVERSATIONS,
            Self::BotAutomated => MAX_BOT_AUTOMATED_CONVERSATIONS,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudTrustClass {
    #[default]
    OwnerTrusted,
    UntrustedExternal,
}

impl CloudTrustClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OwnerTrusted => "owner_trusted",
            Self::UntrustedExternal => "untrusted_external",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "owner_trusted" => Ok(Self::OwnerTrusted),
            "untrusted_external" => Ok(Self::UntrustedExternal),
            other => bail!("invalid cloud trust_class {other:?}"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudRepairState {
    #[default]
    None,
    Pending,
}

impl CloudRepairState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Pending => "pending",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "none" => Ok(Self::None),
            "pending" => Ok(Self::Pending),
            other => bail!("invalid cloud repair_state {other:?}"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudDataAccessMode {
    #[default]
    Unrestricted,
    PrivateMemory,
    ExternalTools,
}

impl CloudDataAccessMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unrestricted => "unrestricted",
            Self::PrivateMemory => "private_memory",
            Self::ExternalTools => "external_tools",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "unrestricted" => Ok(Self::Unrestricted),
            "private_memory" => Ok(Self::PrivateMemory),
            "external_tools" => Ok(Self::ExternalTools),
            other => bail!("invalid cloud data_access_mode {other:?}"),
        }
    }

    /// Strict monotonic transition rule (`RFC-010` §4.1.1):
    /// `unrestricted -> private_memory` OR `unrestricted -> external_tools`; idempotent self-loop allowed.
    pub const fn can_transition_to(self, target: Self) -> bool {
        matches!(
            (self, target),
            (Self::Unrestricted, _)
                | (Self::PrivateMemory, Self::PrivateMemory)
                | (Self::ExternalTools, Self::ExternalTools)
        )
    }
}

fn default_true() -> bool {
    true
}

/// Canonical per-conversation Cloud tool enablement flags (`RFC-010` §4.3.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudToolsConfig {
    #[serde(default = "default_true")]
    pub memory: bool,
    #[serde(default)]
    pub web: bool,
    #[serde(default)]
    pub mcp: bool,
    #[serde(default)]
    pub browser: bool,
}

impl Default for CloudToolsConfig {
    fn default() -> Self {
        Self {
            memory: true,
            web: false,
            mcp: false,
            browser: false,
        }
    }
}

impl CloudToolsConfig {
    pub fn parse_json(raw: &str) -> Self {
        serde_json::from_str::<Self>(raw).unwrap_or_default()
    }

    pub fn to_json_string(self) -> String {
        serde_json::to_string(&self).unwrap_or_else(|_| CLOUD_DEFAULT_TOOLS_JSON.to_owned())
    }
}

/// Rejection reasons from authoritative tool + `data_access_mode` normalization (`RFC-010` §4.3.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NormalizeToolsModeError {
    UnsupportedBrowserTool,
    MemoryAlreadyExposed,
    MemoryTainted,
    InvalidDataAccessModeTransition {
        from: CloudDataAccessMode,
        to: CloudDataAccessMode,
    },
}

/// Authoritative tool & `data_access_mode` normalization shared by BOTH
/// [`create_cloud_conversation`] and [`patch_cloud_conversation`] inside the `PikaDO` transaction
/// (`RFC-010` §4.3.3):
/// - Rejects `browser: true` (`UnsupportedBrowserTool`).
/// - When `current_mode == ExternalTools`, rejects enabling `memory` (`MemoryTainted`) and any
///   transition away from `ExternalTools`.
/// - When `current_mode == PrivateMemory`, rejects enabling `web || mcp` or transitioning to
///   `ExternalTools` (`MemoryAlreadyExposed`) and any transition away from `PrivateMemory`.
/// - When `current_mode == Unrestricted`, enabling `web || mcp` (or requesting `ExternalTools`)
///   atomically forces `tools.memory = false` and latches `data_access_mode = ExternalTools`.
pub fn normalize_cloud_tools_and_mode(
    current_mode: CloudDataAccessMode,
    requested_mode: Option<CloudDataAccessMode>,
    mut tools: CloudToolsConfig,
) -> std::result::Result<(CloudToolsConfig, CloudDataAccessMode), NormalizeToolsModeError> {
    if tools.browser {
        return Err(NormalizeToolsModeError::UnsupportedBrowserTool);
    }
    tools.browser = false;

    match current_mode {
        CloudDataAccessMode::ExternalTools => {
            if let Some(target) = requested_mode {
                match target {
                    CloudDataAccessMode::ExternalTools => {}
                    CloudDataAccessMode::PrivateMemory => {
                        return Err(NormalizeToolsModeError::MemoryTainted);
                    }
                    CloudDataAccessMode::Unrestricted => {
                        return Err(NormalizeToolsModeError::InvalidDataAccessModeTransition {
                            from: current_mode,
                            to: target,
                        });
                    }
                }
            }
            if tools.memory {
                return Err(NormalizeToolsModeError::MemoryTainted);
            }
            tools.memory = false;
            Ok((tools, CloudDataAccessMode::ExternalTools))
        }
        CloudDataAccessMode::PrivateMemory => {
            if let Some(target) = requested_mode {
                match target {
                    CloudDataAccessMode::PrivateMemory => {}
                    CloudDataAccessMode::ExternalTools => {
                        return Err(NormalizeToolsModeError::MemoryAlreadyExposed);
                    }
                    CloudDataAccessMode::Unrestricted => {
                        return Err(NormalizeToolsModeError::InvalidDataAccessModeTransition {
                            from: current_mode,
                            to: target,
                        });
                    }
                }
            }
            if tools.web || tools.mcp {
                return Err(NormalizeToolsModeError::MemoryAlreadyExposed);
            }
            Ok((tools, CloudDataAccessMode::PrivateMemory))
        }
        CloudDataAccessMode::Unrestricted => match requested_mode {
            Some(CloudDataAccessMode::PrivateMemory) => {
                if tools.web || tools.mcp {
                    return Err(NormalizeToolsModeError::MemoryAlreadyExposed);
                }
                Ok((tools, CloudDataAccessMode::PrivateMemory))
            }
            Some(CloudDataAccessMode::ExternalTools) => {
                tools.memory = false;
                Ok((tools, CloudDataAccessMode::ExternalTools))
            }
            None | Some(CloudDataAccessMode::Unrestricted) => {
                if tools.web || tools.mcp {
                    tools.memory = false;
                    Ok((tools, CloudDataAccessMode::ExternalTools))
                } else {
                    Ok((tools, CloudDataAccessMode::Unrestricted))
                }
            }
        },
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudNameSource {
    #[default]
    Auto,
    Owner,
}

impl CloudNameSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Owner => "owner",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "auto" => Ok(Self::Auto),
            "owner" => Ok(Self::Owner),
            other => bail!("invalid cloud name_source {other:?}"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudConversationStatus {
    #[default]
    Idle,
    Running,
    Queued,
    Paused,
    Interrupted,
    Error,
}

impl CloudConversationStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
            Self::Queued => "queued",
            Self::Paused => "paused",
            Self::Interrupted => "interrupted",
            Self::Error => "error",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "idle" => Ok(Self::Idle),
            "running" => Ok(Self::Running),
            "queued" => Ok(Self::Queued),
            "paused" => Ok(Self::Paused),
            "interrupted" => Ok(Self::Interrupted),
            "error" => Ok(Self::Error),
            other => bail!("invalid cloud status {other:?}"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudArchiveState {
    #[default]
    Ok,
    Pending,
    Paused,
    Desynced,
}

impl CloudArchiveState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Pending => "pending",
            Self::Paused => "paused",
            Self::Desynced => "desynced",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "ok" => Ok(Self::Ok),
            "pending" => Ok(Self::Pending),
            "paused" => Ok(Self::Paused),
            "desynced" => Ok(Self::Desynced),
            other => bail!("invalid cloud archive_state {other:?}"),
        }
    }
}

// ============================================================================
// Table Row Structs
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CloudConversationRow => "cloud_conversations" (insert) {
        pub id: String,
        pub lifecycle_state: CloudLifecycleState {
            decode = |c| CloudLifecycleState::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub init_deadline_ms: Option<i64>,
        pub init_nonce: String,
        pub config_revision: i64,
        pub meta_seq: i64,
        pub archive_epoch: i64,
        pub repair_state: CloudRepairState {
            decode = |c| CloudRepairState::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub repair_deadline_ms: Option<i64>,
        pub repair_failures: i64,
        pub sealed_entry_id: Option<i64>,
        pub sealed_entry_count: Option<i64>,
        pub sealed_inbox_count: Option<i64>,
        pub sealed_sha256: Option<String>,
        pub data_access_mode: CloudDataAccessMode {
            decode = |c| CloudDataAccessMode::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub name: Option<String>,
        pub name_source: CloudNameSource {
            decode = |c| CloudNameSource::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub provider: Option<String>,
        pub model: Option<String>,
        pub thinking: Option<String>,
        pub service_tier: Option<String>,
        pub language: Option<String>,
        pub tools_json: String,
        pub session_id: String,
        pub pinned: bool,
        pub archived: bool,
        pub status: CloudConversationStatus {
            decode = |c| CloudConversationStatus::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub last_error: Option<String>,
        pub archive_state: CloudArchiveState {
            decode = |c| CloudArchiveState::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub created_at: i64,
        pub updated_at: i64,
        pub last_turn_at: Option<i64>,
        pub project_id: Option<String>,
        pub owner_kind: CloudOwnerKind {
            decode = |c| CloudOwnerKind::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub bot_id: Option<String>,
        pub trust_class: CloudTrustClass {
            decode = |c| CloudTrustClass::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub logical_key: Option<String>,
        pub release_after_ms: Option<i64>,
        pub release_next_attempt_at: Option<i64>,
        pub archive_expires_at_ms: Option<i64>,
        pub storage_bytes: i64,
        pub storage_limit_bytes: i64,
        pub continued_from: Option<String>,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct DeletedCloudConversationRow => "deleted_cloud_conversations" {
        pub conversation_id: String,
        pub init_nonce: String,
        pub deleted_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct WithdrawnCloudSessionRow => "withdrawn_cloud_sessions" {
        pub session_id: String,
        pub withdrawn_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct PendingCloudPurgeRow => "pending_cloud_purges" {
        pub conversation_id: String,
        pub init_nonce: String,
        pub created_at: i64,
        pub next_retry_at: i64,
        pub claim_token: Option<String>,
        pub attempts: i64,
        pub last_error: Option<String>,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CloudIdempotencyKeyRow => "cloud_idempotency_keys" {
        pub scope: String,
        pub key: String,
        pub req_hash: String,
        pub resource_id: String,
        pub created_at: i64,
        pub expires_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CloudMemorySaveRow => "cloud_memory_saves" (insert) {
        pub conversation_id: String,
        pub task_id: String,
        pub note_id: String,
        pub created_at: i64,
    }
}

// ============================================================================
// Direct Lookups & Chunked Batch Queries
// ============================================================================

pub fn get_cloud_conversation(r: &dyn MetaRead, id: &str) -> Result<Option<CloudConversationRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(id),
        CloudConversationRow::from_row,
    )
}

pub fn get_cloud_conversation_by_session_id(
    r: &dyn MetaRead,
    session_id: &str,
) -> Result<Option<CloudConversationRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE session_id = ?1",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(session_id),
        CloudConversationRow::from_row,
    )
}

pub fn get_deleted_cloud_conversation(
    r: &dyn MetaRead,
    conversation_id: &str,
) -> Result<Option<DeletedCloudConversationRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE conversation_id = ?1",
            DeletedCloudConversationRow::COLS,
            DeletedCloudConversationRow::TABLE,
        ),
        sql_params!(conversation_id),
        DeletedCloudConversationRow::from_row,
    )
}

pub fn get_pending_cloud_purge(
    r: &dyn MetaRead,
    conversation_id: &str,
) -> Result<Option<PendingCloudPurgeRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE conversation_id = ?1",
            PendingCloudPurgeRow::COLS,
            PendingCloudPurgeRow::TABLE,
        ),
        sql_params!(conversation_id),
        PendingCloudPurgeRow::from_row,
    )
}

pub fn insert_withdrawn_cloud_session(
    tx: &mut dyn MetaTx,
    session_id: &str,
    withdrawn_at: i64,
) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO withdrawn_cloud_sessions (session_id, withdrawn_at) VALUES (?1, ?2)",
        sql_params!(session_id, withdrawn_at),
    )?;
    Ok(())
}

pub fn is_cloud_session_withdrawn(r: &dyn MetaRead, session_id: &str) -> Result<bool> {
    r.exists(
        "SELECT 1 FROM withdrawn_cloud_sessions WHERE session_id = ?1 LIMIT 1",
        sql_params!(session_id),
    )
}

pub fn get_withdrawn_cloud_session(
    r: &dyn MetaRead,
    session_id: &str,
) -> Result<Option<WithdrawnCloudSessionRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE session_id = ?1",
            WithdrawnCloudSessionRow::COLS,
            WithdrawnCloudSessionRow::TABLE,
        ),
        sql_params!(session_id),
        WithdrawnCloudSessionRow::from_row,
    )
}

/// Counts non-deleted, non-released rows (`initializing`, `active`, `sealed`).
pub fn count_cloud_conversations(r: &dyn MetaRead) -> Result<usize> {
    let n = r.query_count(
        "SELECT COUNT(*) FROM cloud_conversations \
         WHERE lifecycle_state NOT IN ('deleting', 'released')",
        &[],
    )?;
    Ok(usize::try_from(n).unwrap_or(0))
}

/// Counts active quota rows (`initializing | active`, excluding `released`, `sealed`, `deleting`)
/// strictly for `owner_kind` (`RFC-016` §4.2: human=500, bot_persistent=250, bot_automated=128).
pub fn count_active_cloud_conversations_by_owner(
    r: &dyn MetaRead,
    owner_kind: CloudOwnerKind,
) -> Result<usize> {
    let n = r.query_count(
        "SELECT COUNT(*) FROM cloud_conversations \
         WHERE owner_kind = ?1 AND lifecycle_state IN ('initializing', 'active')",
        sql_params!(owner_kind.as_str()),
    )?;
    Ok(usize::try_from(n).unwrap_or(0))
}

/// Authoritative list of EVERY Bot Conversation with `lifecycle_state = 'active'` (including
/// idle ones) for `S1` Pause cutoff (`BotPauseFence.tla`, `RFC-016` §2.2).
pub fn list_active_bot_conversation_ids(r: &dyn MetaRead, bot_id: &str) -> Result<Vec<String>> {
    r.query_col(
        "SELECT id FROM cloud_conversations \
         WHERE bot_id = ?1 AND lifecycle_state = 'active' \
         ORDER BY id ASC",
        sql_params!(bot_id),
    )
}

/// Looks up an active or initializing Bot Conversation by `(bot_id, logical_key)`. An archived one
/// has given up its key, as in [`create_cloud_conversation`]. The index is not unique, so rows that
/// share a key resolve in a fixed order: active, then oldest.
pub fn get_active_bot_conversation_by_logical_key(
    r: &dyn MetaRead,
    bot_id: &str,
    logical_key: &str,
) -> Result<Option<CloudConversationRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE bot_id = ?1 AND logical_key = ?2 \
               AND lifecycle_state IN ('initializing', 'active') AND archived = 0 \
             ORDER BY (lifecycle_state = 'active') DESC, created_at ASC, id ASC \
             LIMIT 1",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(bot_id, logical_key),
        CloudConversationRow::from_row,
    )
}

/// Active owner-trusted persistent Bot Conversations matching `(bot_id, logical_key)` that existed
/// no later than `before_ms`, archived included, for recovering a pre-recipient document delivery.
/// Returns at most two rows so callers can tell "exactly one" from "several".
pub fn find_doc_batch_legacy_conversations(
    r: &dyn MetaRead,
    bot_id: &str,
    logical_key: &str,
    before_ms: i64,
) -> Result<Vec<CloudConversationRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE bot_id = ?1 AND logical_key = ?2 \
               AND lifecycle_state = 'active' \
               AND owner_kind = 'bot_persistent' AND trust_class = 'owner_trusted' \
               AND created_at <= ?3 \
             ORDER BY created_at ASC, id ASC LIMIT 2",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(bot_id, logical_key, before_ms),
        CloudConversationRow::from_row,
    )
}

/// The conversation that a create with this `(bot_id, logical_key)` must return instead of a second
/// one: persistent, unarchived, and `active` or still within its init deadline.
fn find_reusable_bot_conversation(
    r: &dyn MetaRead,
    bot_id: &str,
    logical_key: &str,
    now_ms: i64,
) -> Result<Option<CloudConversationRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE bot_id = ?1 AND logical_key = ?2 \
               AND lifecycle_state IN ('initializing', 'active') \
               AND owner_kind = 'bot_persistent' AND archived = 0 \
               AND (lifecycle_state = 'active' OR init_deadline_ms > ?3) \
             ORDER BY (lifecycle_state = 'active') DESC, created_at ASC, id ASC \
             LIMIT 1",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(bot_id, logical_key, now_ms),
        CloudConversationRow::from_row,
    )
}

/// The unarchived successor of `old_id` that a `continueFrom` create must return instead of a
/// second one: `active` first, then oldest.
fn find_unarchived_successor_by_continued_from(
    r: &dyn MetaRead,
    old_id: &str,
    now_ms: i64,
) -> Result<Option<CloudConversationRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE continued_from = ?1 AND archived = 0 \
               AND lifecycle_state IN ('initializing', 'active') \
               AND (lifecycle_state = 'active' OR init_deadline_ms > ?2) \
             ORDER BY (lifecycle_state = 'active') DESC, created_at ASC, id ASC \
             LIMIT 1",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(old_id, now_ms),
        CloudConversationRow::from_row,
    )
}

/// Lists conversations belonging to `bot_id` (optionally including `'released'` rows).
pub fn list_bot_conversations(
    r: &dyn MetaRead,
    bot_id: &str,
    include_released: bool,
    limit: usize,
) -> Result<Vec<CloudConversationRow>> {
    let state_filter = if include_released {
        "lifecycle_state IN ('initializing', 'active', 'sealed', 'released')"
    } else {
        "lifecycle_state IN ('initializing', 'active', 'sealed')"
    };
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE bot_id = ?1 AND {state_filter} \
             ORDER BY updated_at DESC, id DESC LIMIT ?2",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(bot_id, limit.clamp(1, MAX_CLOUD_LIST_LIMIT) as i64),
        CloudConversationRow::from_row,
    )
}

/// Counts ALL rows in `cloud_conversations` (including `'deleting'`).
pub fn count_all_cloud_conversations(r: &dyn MetaRead) -> Result<usize> {
    let n = r.query_count("SELECT COUNT(*) FROM cloud_conversations", &[])?;
    Ok(usize::try_from(n).unwrap_or(0))
}

/// Counts rows in `pending_cloud_purges`.
pub fn count_pending_cloud_purges(r: &dyn MetaRead) -> Result<usize> {
    let n = r.query_count("SELECT COUNT(*) FROM pending_cloud_purges", &[])?;
    Ok(usize::try_from(n).unwrap_or(0))
}

/// Returns `true` iff the tenant has NO cloud conversations, NO pending purges, AND NO remaining
/// cloud-related GC work (`cloud_idempotency_keys`, `retired_objects`, `object_intents`).
pub fn is_tenant_cloud_empty(r: &dyn MetaRead) -> Result<bool> {
    Ok(count_all_cloud_conversations(r)? == 0
        && count_pending_cloud_purges(r)? == 0
        && !r.exists("SELECT 1 FROM cloud_idempotency_keys LIMIT 1", &[])?
        && !r.exists("SELECT 1 FROM retired_objects LIMIT 1", &[])?
        && !r.exists("SELECT 1 FROM object_intents LIMIT 1", &[])?)
}

/// Batch lookup mapping `session_id -> cloud_conversation_id` for non-deleting cloud conversations
/// (including `'released'` rows whose R2 archives remain readable until TTL), strictly chunked
/// within `MAX_BIND_PARAMS = 90` via [`super::chunk_params`].
pub fn lookup_cloud_conversation_ids_by_sessions(
    r: &dyn MetaRead,
    session_ids: &[String],
) -> Result<BTreeMap<String, String>> {
    let mut out = BTreeMap::new();
    if session_ids.is_empty() {
        return Ok(out);
    }
    let unique = dedup_strs(session_ids);
    for chunk in chunk_params(&unique, 0, 1) {
        let sql = format!(
            "SELECT session_id, id FROM cloud_conversations \
             WHERE lifecycle_state IN ('initializing', 'active', 'sealed', 'released') \
               AND session_id IN ({})",
            placeholders(1, chunk.len())
        );
        let params: Vec<SqlVal> = chunk.iter().map(|&s| SqlVal::from(s)).collect();
        assert_bind_limit(&params)?;
        for row in r.query(&sql, &params)? {
            out.insert(row.get_str(0)?.to_owned(), row.get_str(1)?.to_owned());
        }
    }
    Ok(out)
}

/// Returns `Some((session_id, conversation_id))` if ANY `session_id` in `session_ids` belongs to
/// a protected (`initializing`, `active`, `sealed`, `released`) cloud conversation, chunked via
/// `chunk_params`.
pub fn find_protected_cloud_session(
    r: &dyn MetaRead,
    session_ids: &[String],
) -> Result<Option<(String, String)>> {
    if session_ids.is_empty() {
        return Ok(None);
    }
    let unique = dedup_strs(session_ids);
    let mut best: Option<(String, String)> = None;
    for chunk in chunk_params(&unique, 0, 1) {
        let sql = format!(
            "SELECT session_id, id FROM cloud_conversations \
             WHERE lifecycle_state IN ('initializing', 'active', 'sealed', 'released') \
               AND session_id IN ({}) \
             ORDER BY id ASC LIMIT 1",
            placeholders(1, chunk.len())
        );
        let params: Vec<SqlVal> = chunk.iter().map(|&s| SqlVal::from(s)).collect();
        assert_bind_limit(&params)?;
        if let Some(row) = r.query_opt(&sql, &params)? {
            let pair = (row.get_str(0)?.to_owned(), row.get_str(1)?.to_owned());
            let take = match &best {
                None => true,
                Some((_, best_id)) => pair.1 < *best_id,
            };
            if take {
                best = Some(pair);
            }
        }
    }
    Ok(best)
}

/// Returns the subset of `session_ids` currently referenced by any `cloud_conversations` row,
/// chunked via `chunk_params`. Used by `plan_ingest_queries` to mark `IngestStreamPlan.cloud_owned`.
pub fn filter_cloud_owned_sessions(
    r: &dyn MetaRead,
    session_ids: &[String],
) -> Result<BTreeSet<String>> {
    let mut out = BTreeSet::new();
    if session_ids.is_empty() {
        return Ok(out);
    }
    let unique = dedup_strs(session_ids);
    for chunk in chunk_params(&unique, 0, 1) {
        let sql = format!(
            "SELECT session_id FROM cloud_conversations WHERE session_id IN ({})",
            placeholders(1, chunk.len())
        );
        let params: Vec<SqlVal> = chunk.iter().map(|&s| SqlVal::from(s)).collect();
        assert_bind_limit(&params)?;
        out.extend(r.query_col::<String>(&sql, &params)?);
    }
    Ok(out)
}

/// Returns `true` if `session_id` is owned by any `cloud_conversations` row.
pub fn is_cloud_owned_session(r: &dyn MetaRead, session_id: &str) -> Result<bool> {
    r.exists(
        "SELECT 1 FROM cloud_conversations WHERE session_id = ?1 LIMIT 1",
        sql_params!(session_id),
    )
}

// ============================================================================
// Create (`initializing`) + Idempotency + Quota + Freeze Gate
// ============================================================================

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CreateCloudConversationParams {
    pub id: String,
    pub init_nonce: String,
    pub session_id: String,
    pub init_deadline_ms: i64,
    pub data_access_mode: CloudDataAccessMode,
    pub name: Option<String>,
    pub name_source: CloudNameSource,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub thinking: Option<String>,
    pub service_tier: Option<String>,
    pub language: Option<String>,
    pub tools_json: String,
    pub idempotency_key: Option<String>,
    pub req_hash: Option<String>,
    pub project_id: Option<String>,
    pub owner_kind: CloudOwnerKind,
    pub bot_id: Option<String>,
    pub trust_class: CloudTrustClass,
    pub logical_key: Option<String>,
    pub release_after_ms: Option<i64>,
    pub continue_from: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CreateCloudConversationOutcome {
    /// Newly inserted row in `lifecycle_state = 'initializing'`.
    Created(Box<CloudConversationRow>),
    /// Live idempotency key matched an already-`active` conversation.
    IdempotentActive(Box<CloudConversationRow>),
    /// Live idempotency key matched an unexpired `initializing` conversation (`init_deadline_ms > now_ms`).
    IdempotentInitializing(Box<CloudConversationRow>),
    /// Live idempotency key matched an already-`sealed` conversation.
    IdempotentSealed(Box<CloudConversationRow>),
    /// Live idempotency key matched an already-`released` conversation.
    IdempotentReleased(Box<CloudConversationRow>),
    /// Live idempotency key matched an expired `initializing` or `deleting` conversation.
    IdempotentExpired {
        conversation_id: String,
        init_nonce: String,
    },
    /// Live idempotency key matched a permanently deleted conversation (`410`).
    IdempotentDeleted {
        conversation_id: String,
        init_nonce: String,
    },
    /// Live idempotency key exists with a differing canonical `req_hash` (`409`).
    IdempotencyConflict,
    /// The live conversation of this `(bot_id, logical_key)` has another immutable `trust_class`, or
    /// another `project_id` than the one the request names (`409`).
    LogicalKeyConflict { conversation_id: String },
    /// Tenant reached the per-`owner_kind` active quota (`500` human / `250` bot_persistent /
    /// `128` bot_automated, counting `'initializing' | 'active'` and excluding `'released'`).
    QuotaExceeded,
}

/// Evaluates `cloud_idempotency_keys` (before the 500 quota, replacing expired keys cleanly),
/// returns the live conversation of a persistent Bot's `(bot_id, logical_key)` when there is one,
/// checks `MAX_CLOUD_CONVERSATIONS`, and inserts an `'initializing'` row in `cloud_conversations`.
pub fn create_cloud_conversation(
    tx: &mut dyn MetaTx,
    params: &CreateCloudConversationParams,
    now_ms: i64,
) -> Result<CreateCloudConversationOutcome> {
    if let Some(idem_key) = params.idempotency_key.as_deref() {
        let Some(req_hash) = params.req_hash.as_deref() else {
            bail!("req_hash is required when idempotency_key is provided");
        };
        let existing = tx.query_opt_map(
            &format!(
                "SELECT {} FROM {} WHERE scope = ?1 AND key = ?2",
                CloudIdempotencyKeyRow::COLS,
                CloudIdempotencyKeyRow::TABLE,
            ),
            sql_params!(CLOUD_IDEMPOTENCY_SCOPE_CREATE, idem_key),
            CloudIdempotencyKeyRow::from_row,
        )?;
        if let Some(row) = existing
            && row.expires_at > now_ms
        {
            if row.req_hash != req_hash {
                return Ok(CreateCloudConversationOutcome::IdempotencyConflict);
            }
            if let Some(del) = get_deleted_cloud_conversation(tx, &row.resource_id)? {
                return Ok(CreateCloudConversationOutcome::IdempotentDeleted {
                    conversation_id: del.conversation_id,
                    init_nonce: del.init_nonce,
                });
            }
            if let Some(conv) = get_cloud_conversation(tx, &row.resource_id)? {
                return Ok(match conv.lifecycle_state {
                    CloudLifecycleState::Active => {
                        CreateCloudConversationOutcome::IdempotentActive(Box::new(conv))
                    }
                    CloudLifecycleState::Initializing
                        if conv.init_deadline_ms.is_some_and(|d| d > now_ms) =>
                    {
                        CreateCloudConversationOutcome::IdempotentInitializing(Box::new(conv))
                    }
                    CloudLifecycleState::Sealed => {
                        CreateCloudConversationOutcome::IdempotentSealed(Box::new(conv))
                    }
                    CloudLifecycleState::Released => {
                        CreateCloudConversationOutcome::IdempotentReleased(Box::new(conv))
                    }
                    CloudLifecycleState::Initializing | CloudLifecycleState::Deleting => {
                        CreateCloudConversationOutcome::IdempotentExpired {
                            conversation_id: conv.id,
                            init_nonce: conv.init_nonce,
                        }
                    }
                });
            }
            return Ok(CreateCloudConversationOutcome::IdempotentExpired {
                conversation_id: row.resource_id,
                init_nonce: String::new(),
            });
        }
        // Expired key (`expires_at <= now_ms`) falls through and is replaced cleanly below.
    }

    if let Some(old_id) = params.continue_from.as_deref()
        && let Some(existing) = find_unarchived_successor_by_continued_from(tx, old_id, now_ms)?
    {
        record_create_idempotency_key(tx, params, &existing.id, now_ms)?;
        return Ok(match existing.lifecycle_state {
            CloudLifecycleState::Initializing => {
                CreateCloudConversationOutcome::IdempotentInitializing(Box::new(existing))
            }
            _ => CreateCloudConversationOutcome::IdempotentActive(Box::new(existing)),
        });
    }

    if params.continue_from.is_none()
        && params.owner_kind == CloudOwnerKind::BotPersistent
        && let (Some(bot_id), Some(logical_key)) =
            (params.bot_id.as_deref(), params.logical_key.as_deref())
        && let Some(existing) = find_reusable_bot_conversation(tx, bot_id, logical_key, now_ms)?
    {
        let other_project = params.project_id.is_some() && params.project_id != existing.project_id;
        if existing.trust_class != params.trust_class || other_project {
            return Ok(CreateCloudConversationOutcome::LogicalKeyConflict {
                conversation_id: existing.id,
            });
        }
        // A retry with the same Idempotency-Key must find this conversation too.
        record_create_idempotency_key(tx, params, &existing.id, now_ms)?;
        return Ok(match existing.lifecycle_state {
            CloudLifecycleState::Initializing => {
                CreateCloudConversationOutcome::IdempotentInitializing(Box::new(existing))
            }
            _ => CreateCloudConversationOutcome::IdempotentActive(Box::new(existing)),
        });
    }

    if count_active_cloud_conversations_by_owner(tx, params.owner_kind)?
        >= params.owner_kind.quota_limit()
    {
        return Ok(CreateCloudConversationOutcome::QuotaExceeded);
    }

    let parsed_tools = CloudToolsConfig::parse_json(&params.tools_json);
    let (norm_tools, norm_mode) = normalize_cloud_tools_and_mode(
        CloudDataAccessMode::Unrestricted,
        Some(params.data_access_mode),
        parsed_tools,
    )
    .map_err(|err| anyhow::anyhow!("invalid cloud tools/data_access_mode on create: {err:?}"))?;

    let row = CloudConversationRow {
        id: params.id.clone(),
        lifecycle_state: CloudLifecycleState::Initializing,
        init_deadline_ms: Some(params.init_deadline_ms),
        init_nonce: params.init_nonce.clone(),
        config_revision: 1,
        meta_seq: 0,
        archive_epoch: 1,
        repair_state: CloudRepairState::None,
        repair_deadline_ms: None,
        repair_failures: 0,
        sealed_entry_id: None,
        sealed_entry_count: None,
        sealed_inbox_count: None,
        sealed_sha256: None,
        data_access_mode: norm_mode,
        name: params.name.clone(),
        name_source: params.name_source,
        provider: params.provider.clone(),
        model: params.model.clone(),
        thinking: params.thinking.clone(),
        service_tier: params.service_tier.clone(),
        language: params.language.clone(),
        tools_json: norm_tools.to_json_string(),
        session_id: params.session_id.clone(),
        pinned: false,
        archived: false,
        status: CloudConversationStatus::Idle,
        last_error: None,
        archive_state: CloudArchiveState::Ok,
        created_at: now_ms,
        updated_at: now_ms,
        last_turn_at: None,
        project_id: params.project_id.clone(),
        owner_kind: params.owner_kind,
        bot_id: params.bot_id.clone(),
        trust_class: params.trust_class,
        logical_key: if params.continue_from.is_some() {
            None
        } else {
            params.logical_key.clone()
        },
        release_after_ms: params.release_after_ms,
        release_next_attempt_at: None,
        archive_expires_at_ms: None,
        storage_bytes: 0,
        storage_limit_bytes: 0,
        continued_from: params.continue_from.clone(),
    };
    row.insert(tx)?;
    record_create_idempotency_key(tx, params, &row.id, now_ms)?;

    Ok(CreateCloudConversationOutcome::Created(Box::new(row)))
}

fn record_create_idempotency_key(
    tx: &mut dyn MetaTx,
    params: &CreateCloudConversationParams,
    conversation_id: &str,
    now_ms: i64,
) -> Result<()> {
    let (Some(idem_key), Some(req_hash)) =
        (params.idempotency_key.as_deref(), params.req_hash.as_deref())
    else {
        return Ok(());
    };
    tx.execute(
        "INSERT OR REPLACE INTO cloud_idempotency_keys \
            (scope, key, req_hash, resource_id, created_at, expires_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        sql_params!(
            CLOUD_IDEMPOTENCY_SCOPE_CREATE,
            idem_key,
            req_hash,
            conversation_id,
            now_ms,
            now_ms.saturating_add(CLOUD_IDEMPOTENCY_TTL_MS),
        ),
    )?;
    Ok(())
}

// ============================================================================
// Atomic Purge UPSERT & Activation Deadline CAS
// ============================================================================

/// Atomic UPSERT into `pending_cloud_purges` that clears `claim_token = NULL`, invalidating any
/// in-flight lease when a late `/__internal/init` or retry re-queues a purge (`RFC-010` §4.2.5).
pub fn upsert_pending_cloud_purge(
    tx: &mut dyn MetaTx,
    conversation_id: &str,
    init_nonce: &str,
    now_ms: i64,
) -> Result<()> {
    tx.execute(
        "INSERT INTO pending_cloud_purges \
            (conversation_id, init_nonce, created_at, next_retry_at, claim_token, attempts) \
         VALUES (?1, ?2, ?3, ?3, NULL, 0) \
         ON CONFLICT(conversation_id) DO UPDATE SET \
            init_nonce = excluded.init_nonce, \
            next_retry_at = excluded.next_retry_at, \
            claim_token = NULL",
        sql_params!(conversation_id, init_nonce, now_ms),
    )?;
    Ok(())
}

fn transition_row_to_deleting_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    row: &CloudConversationRow,
    now_ms: i64,
) -> CoreResult<Vec<AttentionItemRow>> {
    tx.execute(
        "UPDATE cloud_conversations \
         SET lifecycle_state = 'deleting', \
             init_deadline_ms = NULL, \
             repair_state = 'none', \
             repair_deadline_ms = NULL, \
             sealed_entry_id = NULL, \
             sealed_entry_count = NULL, \
             sealed_inbox_count = NULL, \
             sealed_sha256 = NULL, \
             archive_expires_at_ms = NULL, \
             updated_at = ?2 \
         WHERE id = ?1",
        sql_params!(&row.id, now_ms),
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO deleted_cloud_conversations (conversation_id, init_nonce, deleted_at) \
         VALUES (?1, ?2, ?3)",
        sql_params!(&row.id, &row.init_nonce, now_ms),
    )?;
    withdraw_cloud_archive_stream_tx(tx, cfg, uid, &row.session_id, now_ms)?;
    upsert_pending_cloud_purge(tx, &row.id, &row.init_nonce, now_ms)?;
    delete_cloud_model_meta_hints(tx, &row.id)?;
    clear_cloud_conv_sealing_barrier_tx(tx, &row.id)?;
    let closed_attention = super::bots::close_attention_items_for_conv_tx(
        tx,
        &row.id,
        "cancelled",
        Some("conversation_deleted"),
        now_ms,
    )?;
    Ok(closed_attention)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ActivateCloudConversationOutcome {
    /// CAS succeeded (`initializing -> active`, `init_deadline_ms = NULL`).
    Activated(Box<CloudConversationRow>),
    /// Row was already `active` with matching `init_nonce` (idempotent `200`).
    AlreadyActive(Box<CloudConversationRow>),
    /// Expired (`init_deadline_ms <= now_ms`), frozen (`bots.paused == 1` or Bot missing), or
    /// already deleting/deleted: folded into `deleting` (if still `initializing`) and queued for
    /// purge via atomic UPSERT (`claim_token = NULL`).
    RejectedAndPurgeQueued {
        conversation_id: String,
        init_nonce: String,
        frozen: bool,
    },
    /// Conversation does not exist or `init_nonce` does not match an active/sealed conversation.
    NotFoundOrNonceMismatch,
}

/// Activation CAS enforcing `init_deadline_ms > now_ms` (`RFC-010` §4.1.1 & §4.2.5) AND Bot Pause
/// serialization (`BotPauseFence.tla`, `RFC-016` §2.2).
///
/// For Bot conversations (`row.bot_id.is_some()`), checks `bots` in the SAME SQLite TX BEFORE
/// promoting `initializing -> active`: if the Bot does not exist or `paused == 1`, atomically folds
/// the row into `'deleting'` and returns `RejectedAndPurgeQueued { frozen: true }`.
/// On expiry or prior deletion with matching `init_nonce`, atomically folds an expired
/// `initializing` row into `deleting` and executes the late-init atomic purge UPSERT
/// (`claim_token = NULL`).
pub fn activate_cloud_conversation_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    id: &str,
    init_nonce: &str,
    now_ms: i64,
) -> CoreResult<ActivateCloudConversationOutcome> {
    if let Some(row) = get_cloud_conversation(tx, id)? {
        if row.init_nonce != init_nonce {
            return Ok(ActivateCloudConversationOutcome::NotFoundOrNonceMismatch);
        }
        match row.lifecycle_state {
            CloudLifecycleState::Active => {
                return Ok(ActivateCloudConversationOutcome::AlreadyActive(Box::new(row)));
            }
            CloudLifecycleState::Initializing => {
                if let Some(ref bot_id) = row.bot_id {
                    let bot_blocked = match super::bots::get_bot_by_id(tx, bot_id)? {
                        None => true,
                        Some(bot) => bot.paused,
                    };
                    if bot_blocked {
                        let _ = transition_row_to_deleting_tx(tx, cfg, uid, &row, now_ms)?;
                        return Ok(ActivateCloudConversationOutcome::RejectedAndPurgeQueued {
                            conversation_id: row.id,
                            init_nonce: row.init_nonce,
                            frozen: true,
                        });
                    }
                }
                let updated = tx.execute(
                    "UPDATE cloud_conversations \
                     SET lifecycle_state = 'active', \
                         init_deadline_ms = NULL, \
                         updated_at = ?4 \
                     WHERE id = ?1 \
                       AND init_nonce = ?2 \
                       AND lifecycle_state = 'initializing' \
                       AND init_deadline_ms > ?3",
                    sql_params!(id, init_nonce, now_ms, now_ms),
                )?;
                if updated == 1 {
                    let mut activated = get_cloud_conversation(tx, id)?.ok_or_else(|| {
                        anyhow::anyhow!("activated cloud conversation {id} vanished")
                    })?;
                    if move_continued_home_key_tx(tx, &activated, now_ms)? {
                        activated = get_cloud_conversation(tx, id)?.ok_or_else(|| {
                            anyhow::anyhow!("activated cloud conversation {id} vanished")
                        })?;
                    }
                    return Ok(ActivateCloudConversationOutcome::Activated(Box::new(
                        activated,
                    )));
                }
                let _ = transition_row_to_deleting_tx(tx, cfg, uid, &row, now_ms)?;
                return Ok(ActivateCloudConversationOutcome::RejectedAndPurgeQueued {
                    conversation_id: row.id,
                    init_nonce: row.init_nonce,
                    frozen: false,
                });
            }
            CloudLifecycleState::Deleting => {
                upsert_pending_cloud_purge(tx, &row.id, &row.init_nonce, now_ms)?;
                return Ok(ActivateCloudConversationOutcome::RejectedAndPurgeQueued {
                    conversation_id: row.id,
                    init_nonce: row.init_nonce,
                    frozen: false,
                });
            }
            CloudLifecycleState::Sealed | CloudLifecycleState::Released => {
                return Ok(ActivateCloudConversationOutcome::NotFoundOrNonceMismatch);
            }
        }
    }

    if let Some(del) = get_deleted_cloud_conversation(tx, id)?
        && del.init_nonce == init_nonce
    {
        upsert_pending_cloud_purge(tx, &del.conversation_id, &del.init_nonce, now_ms)?;
        return Ok(ActivateCloudConversationOutcome::RejectedAndPurgeQueued {
            conversation_id: del.conversation_id,
            init_nonce: del.init_nonce,
            frozen: false,
        });
    }

    Ok(ActivateCloudConversationOutcome::NotFoundOrNonceMismatch)
}

/// Moves whatever key the old conversation still holds to its freshly activated `continueFrom`
/// successor, clearing it from the old row in the same transaction. An archived old row keeps its
/// key. For `auto:<automationId>` keys the automation's `last_conv_id` moves too.
fn move_continued_home_key_tx(
    tx: &mut dyn MetaTx,
    successor: &CloudConversationRow,
    now_ms: i64,
) -> Result<bool> {
    let Some(old_id) = successor.continued_from.as_deref() else {
        return Ok(false);
    };
    if successor.logical_key.is_some() {
        return Ok(false);
    }
    let Some(old) = get_cloud_conversation(tx, old_id)? else {
        return Ok(false);
    };
    if old.archived {
        return Ok(false);
    }
    let Some(bot_id) = old.bot_id.as_deref() else {
        return Ok(false);
    };
    if old.project_id != successor.project_id || successor.bot_id.as_deref() != Some(bot_id) {
        return Ok(false);
    }
    let Some(key) = old.logical_key.as_deref().filter(|k| !k.is_empty()) else {
        return Ok(false);
    };
    tx.execute(
        "UPDATE cloud_conversations SET logical_key = NULL, updated_at = ?3 \
         WHERE id = ?1 AND logical_key = ?2",
        sql_params!(old_id, key, now_ms),
    )?;
    let moved = tx.execute(
        "UPDATE cloud_conversations SET logical_key = ?2, updated_at = ?3 \
         WHERE id = ?1 AND logical_key IS NULL",
        sql_params!(&successor.id, key, now_ms),
    )?;
    if moved == 1
        && let Some(automation_id) = key.strip_prefix("auto:")
    {
        tx.execute(
            "UPDATE bot_automations SET last_conv_id = ?3, updated_at = ?4 \
             WHERE id = ?1 AND bot_id = ?2",
            sql_params!(automation_id, bot_id, &successor.id, now_ms),
        )?;
    }
    Ok(moved == 1)
}

// ============================================================================
// Listing (`order=updated|id`, `limit <= 100`, cursor keyset)
// ============================================================================

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudListOrder {
    #[default]
    Updated,
    Id,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "order", rename_all = "snake_case")]
pub enum CloudListCursor {
    Updated {
        pinned: bool,
        updated_at: i64,
        id: String,
    },
    Id {
        id: String,
    },
}

/// Whose conversations a listing returns. The default never shows a Bot's chats among the owner's own.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudListOwner {
    #[default]
    Human,
    Bot,
    All,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CloudListOptions {
    pub order: CloudListOrder,
    pub owner: CloudListOwner,
    /// Only the conversations of this Bot.
    pub bot_id: Option<String>,
    pub archived: Option<bool>,
    pub include_sealed: bool,
    pub limit: usize,
    pub cursor: Option<CloudListCursor>,
}

impl Default for CloudListOptions {
    fn default() -> Self {
        Self {
            order: CloudListOrder::Updated,
            owner: CloudListOwner::Human,
            bot_id: None,
            archived: None,
            include_sealed: true,
            limit: 50,
            cursor: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CloudListPage {
    pub items: Vec<CloudConversationRow>,
    pub has_more: bool,
    pub next_cursor: Option<CloudListCursor>,
}

/// Keyset-paginated listing of `cloud_conversations` supporting `order=updated` (UI default) and
/// `order=id` (stable primary-key order for decommissioning enumeration), clamping `limit <= 100`.
pub fn list_cloud_conversations(
    r: &dyn MetaRead,
    opts: &CloudListOptions,
) -> Result<CloudListPage> {
    let limit = opts.limit.clamp(1, MAX_CLOUD_LIST_LIMIT);
    let fetch_limit = i64::try_from(limit + 1).unwrap_or(101);

    let mut where_parts: Vec<String> = Vec::new();
    let mut params: Vec<SqlVal> = Vec::new();

    if opts.include_sealed {
        where_parts.push("lifecycle_state IN ('active', 'sealed')".to_owned());
    } else {
        where_parts.push("lifecycle_state = 'active'".to_owned());
    }

    match opts.owner {
        CloudListOwner::Human => where_parts.push("owner_kind = 'human'".to_owned()),
        CloudListOwner::Bot => where_parts.push("owner_kind != 'human'".to_owned()),
        CloudListOwner::All => {}
    }

    if let Some(bot_id) = &opts.bot_id {
        params.push(bot_id.clone().into());
        where_parts.push(format!("bot_id = ?{}", params.len()));
    }

    if let Some(archived) = opts.archived {
        params.push(archived.into());
        where_parts.push(format!("archived = ?{}", params.len()));
    }

    let order_clause = match opts.order {
        CloudListOrder::Updated => {
            if let Some(cursor) = &opts.cursor {
                match cursor {
                    CloudListCursor::Updated {
                        pinned,
                        updated_at,
                        id,
                    } => {
                        params.push((*pinned).into());
                        let p_idx = params.len();
                        params.push((*updated_at).into());
                        let u_idx = params.len();
                        params.push(id.clone().into());
                        let i_idx = params.len();
                        where_parts.push(format!(
                            "(pinned < ?{p_idx} \
                             OR (pinned = ?{p_idx} AND updated_at < ?{u_idx}) \
                             OR (pinned = ?{p_idx} AND updated_at = ?{u_idx} AND id < ?{i_idx}))"
                        ));
                    }
                    CloudListCursor::Id { .. } => {
                        bail!("cursor order mismatch: expected updated cursor");
                    }
                }
            }
            "ORDER BY pinned DESC, updated_at DESC, id DESC"
        }
        CloudListOrder::Id => {
            if let Some(cursor) = &opts.cursor {
                match cursor {
                    CloudListCursor::Id { id } => {
                        params.push(id.clone().into());
                        where_parts.push(format!("id > ?{}", params.len()));
                    }
                    CloudListCursor::Updated { .. } => {
                        bail!("cursor order mismatch: expected id cursor");
                    }
                }
            }
            "ORDER BY id ASC"
        }
    };

    params.push(fetch_limit.into());
    let lim_idx = params.len();
    assert_bind_limit(&params)?;

    let sql = format!(
        "SELECT {} FROM {} WHERE {} {} LIMIT ?{}",
        CloudConversationRow::COLS,
        CloudConversationRow::TABLE,
        where_parts.join(" AND "),
        order_clause,
        lim_idx,
    );
    let mut rows = r.query_map(&sql, &params, CloudConversationRow::from_row)?;
    let has_more = rows.len() > limit;
    if has_more {
        rows.truncate(limit);
    }
    let next_cursor = if has_more {
        rows.last().map(|last| match opts.order {
            CloudListOrder::Updated => CloudListCursor::Updated {
                pinned: last.pinned,
                updated_at: last.updated_at,
                id: last.id.clone(),
            },
            CloudListOrder::Id => CloudListCursor::Id {
                id: last.id.clone(),
            },
        })
    } else {
        None
    };

    Ok(CloudListPage {
        items: rows,
        has_more,
        next_cursor,
    })
}

// ============================================================================
// PATCH (`active` only), Meta Update Callback, & Data-Access Latch
// ============================================================================

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PatchCloudConversation {
    pub name: Option<Option<String>>,
    pub name_source: Option<CloudNameSource>,
    pub provider: Option<Option<String>>,
    pub model: Option<Option<String>>,
    pub thinking: Option<Option<String>>,
    pub service_tier: Option<Option<String>>,
    pub language: Option<Option<String>>,
    pub tools_json: Option<String>,
    pub data_access_mode: Option<CloudDataAccessMode>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    /// Forces `config_revision += 1` when an out-of-row runtime config property changes (e.g.
    /// per-conversation `cloud:model_meta:<convId>` hints).
    pub bump_config_revision: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PatchCloudConversationOutcome {
    Updated(Box<CloudConversationRow>),
    NotFound,
    Deleted {
        conversation_id: String,
        init_nonce: String,
    },
    Sealed,
    NotActive(CloudLifecycleState),
    /// Attempted to enable external tools after `private_memory` was already latched (`409`).
    MemoryAlreadyExposed,
    /// Attempted to enable private memory after `external_tools` was already latched (`403`).
    MemoryTainted,
    /// Attempted to enable the unsupported `browser` tool (`400`).
    UnsupportedBrowserTool,
    /// Attempted a non-monotonic `data_access_mode` transition.
    InvalidDataAccessModeTransition {
        from: CloudDataAccessMode,
        to: CloudDataAccessMode,
    },
}

/// Applies a config PATCH strictly to an `'active'` conversation, enforcing authoritative tool &
/// monotonic `data_access_mode` normalization via [`normalize_cloud_tools_and_mode`] and
/// incrementing `config_revision`.
pub fn patch_cloud_conversation(
    tx: &mut dyn MetaTx,
    id: &str,
    patch: &PatchCloudConversation,
    now_ms: i64,
) -> Result<PatchCloudConversationOutcome> {
    let Some(mut row) = get_cloud_conversation(tx, id)? else {
        if let Some(del) = get_deleted_cloud_conversation(tx, id)? {
            return Ok(PatchCloudConversationOutcome::Deleted {
                conversation_id: del.conversation_id,
                init_nonce: del.init_nonce,
            });
        }
        return Ok(PatchCloudConversationOutcome::NotFound);
    };

    match row.lifecycle_state {
        CloudLifecycleState::Sealed => return Ok(PatchCloudConversationOutcome::Sealed),
        CloudLifecycleState::Deleting => {
            return Ok(PatchCloudConversationOutcome::Deleted {
                conversation_id: row.id,
                init_nonce: row.init_nonce,
            });
        }
        CloudLifecycleState::Initializing | CloudLifecycleState::Released => {
            return Ok(PatchCloudConversationOutcome::NotActive(row.lifecycle_state));
        }
        CloudLifecycleState::Active => {}
    }

    let candidate_tools = match &patch.tools_json {
        Some(raw) => CloudToolsConfig::parse_json(raw),
        None => {
            let mut cur_tools = CloudToolsConfig::parse_json(&row.tools_json);
            if row.data_access_mode == CloudDataAccessMode::ExternalTools {
                cur_tools.memory = false;
            }
            cur_tools
        }
    };
    let (norm_tools, norm_mode) = match normalize_cloud_tools_and_mode(
        row.data_access_mode,
        patch.data_access_mode,
        candidate_tools,
    ) {
        Ok(res) => res,
        Err(NormalizeToolsModeError::UnsupportedBrowserTool) => {
            return Ok(PatchCloudConversationOutcome::UnsupportedBrowserTool);
        }
        Err(NormalizeToolsModeError::MemoryAlreadyExposed) => {
            return Ok(PatchCloudConversationOutcome::MemoryAlreadyExposed);
        }
        Err(NormalizeToolsModeError::MemoryTainted) => {
            return Ok(PatchCloudConversationOutcome::MemoryTainted);
        }
        Err(NormalizeToolsModeError::InvalidDataAccessModeTransition { from, to }) => {
            return Ok(
                PatchCloudConversationOutcome::InvalidDataAccessModeTransition { from, to },
            );
        }
    };
    row.data_access_mode = norm_mode;
    row.tools_json = norm_tools.to_json_string();

    if let Some(name) = &patch.name {
        row.name = name.clone();
    }
    if let Some(name_source) = patch.name_source {
        row.name_source = name_source;
    }
    if let Some(provider) = &patch.provider {
        row.provider = provider.clone();
    }
    if let Some(model) = &patch.model {
        row.model = model.clone();
    }
    if let Some(thinking) = &patch.thinking {
        row.thinking = thinking.clone();
    }
    if let Some(service_tier) = &patch.service_tier {
        row.service_tier = service_tier.clone();
    }
    if let Some(language) = &patch.language {
        row.language = language.clone();
    }
    if let Some(pinned) = patch.pinned {
        row.pinned = pinned;
    }
    if let Some(archived) = patch.archived {
        row.archived = archived;
    }
    let runtime_config_changed = patch.provider.is_some()
        || patch.model.is_some()
        || patch.thinking.is_some()
        || patch.service_tier.is_some()
        || patch.language.is_some()
        || patch.tools_json.is_some()
        || patch.data_access_mode.is_some()
        || patch.bump_config_revision;
    if runtime_config_changed {
        row.config_revision = row.config_revision.saturating_add(1);
    }
    row.updated_at = now_ms;

    let changed = tx.execute(
        "UPDATE cloud_conversations \
         SET config_revision = ?2, \
             data_access_mode = ?3, \
             name = ?4, \
             name_source = ?5, \
             provider = ?6, \
             model = ?7, \
             thinking = ?8, \
             service_tier = ?9, \
             language = ?10, \
             tools_json = ?11, \
             pinned = ?12, \
             archived = ?13, \
             updated_at = ?14 \
         WHERE id = ?1 AND lifecycle_state = 'active'",
        sql_params!(
            &row.id,
            row.config_revision,
            row.data_access_mode.as_str(),
            row.name.as_deref(),
            row.name_source.as_str(),
            row.provider.as_deref(),
            row.model.as_deref(),
            row.thinking.as_deref(),
            row.service_tier.as_deref(),
            row.language.as_deref(),
            &row.tools_json,
            row.pinned,
            row.archived,
            row.updated_at,
        ),
    )?;
    if changed != 1 {
        bail!("PATCH cloud_conversations failed to update active row {}", row.id);
    }

    Ok(PatchCloudConversationOutcome::Updated(Box::new(row)))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CloudMetaCallback {
    pub archive_epoch: i64,
    pub meta_seq: i64,
    pub status: Option<CloudConversationStatus>,
    pub last_error: Option<Option<String>>,
    pub archive_state: Option<CloudArchiveState>,
    pub auto_name: Option<String>,
    pub last_turn_at: Option<i64>,
    pub storage_bytes: Option<i64>,
    pub storage_limit_bytes: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CloudMetaUpdateOutcome {
    Updated(Box<CloudConversationRow>),
    StaleArchiveEpoch {
        expected_epoch: i64,
    },
    StaleMetaSeq {
        current_meta_seq: i64,
    },
    Deleted {
        conversation_id: String,
        init_nonce: String,
    },
    Released,
    NotFound,
}

/// Applies `/__internal/cloud-conv/meta/:id` callback (`RFC-010` §4.1.4):
/// rejects deleted/deleting rows (`410`), rejects released rows, rejects stale
/// `(archive_epoch, meta_seq)`, and preserves owner-chosen titles (`name_source = 'owner'`).
pub fn update_cloud_conversation_meta(
    tx: &mut dyn MetaTx,
    id: &str,
    cb: &CloudMetaCallback,
    now_ms: i64,
) -> Result<CloudMetaUpdateOutcome> {
    if let Some(del) = get_deleted_cloud_conversation(tx, id)? {
        return Ok(CloudMetaUpdateOutcome::Deleted {
            conversation_id: del.conversation_id,
            init_nonce: del.init_nonce,
        });
    }
    let Some(mut row) = get_cloud_conversation(tx, id)? else {
        return Ok(CloudMetaUpdateOutcome::NotFound);
    };
    if row.lifecycle_state == CloudLifecycleState::Deleting {
        return Ok(CloudMetaUpdateOutcome::Deleted {
            conversation_id: row.id,
            init_nonce: row.init_nonce,
        });
    }
    if row.lifecycle_state == CloudLifecycleState::Released {
        return Ok(CloudMetaUpdateOutcome::Released);
    }
    if cb.archive_epoch != row.archive_epoch {
        return Ok(CloudMetaUpdateOutcome::StaleArchiveEpoch {
            expected_epoch: row.archive_epoch,
        });
    }
    if cb.meta_seq <= row.meta_seq {
        return Ok(CloudMetaUpdateOutcome::StaleMetaSeq {
            current_meta_seq: row.meta_seq,
        });
    }

    row.meta_seq = cb.meta_seq;
    if let Some(status) = cb.status {
        row.status = status;
    }
    if let Some(last_error) = &cb.last_error {
        row.last_error = last_error
            .as_deref()
            .map(|e| cut_bytes(e, MAX_CLOUD_ERROR_BYTES).to_owned());
    }
    if let Some(archive_state) = cb.archive_state
        && !(row.lifecycle_state == CloudLifecycleState::Sealed
            && archive_state == CloudArchiveState::Ok)
    {
        row.archive_state = archive_state;
    }
    if row.name_source == CloudNameSource::Auto
        && let Some(auto_name) = &cb.auto_name
    {
        row.name = Some(auto_name.clone());
    }
    if let Some(last_turn_at) = cb.last_turn_at {
        row.last_turn_at = Some(row.last_turn_at.map_or(last_turn_at, |cur| cur.max(last_turn_at)));
    }
    if let Some(storage_bytes) = cb.storage_bytes {
        row.storage_bytes = storage_bytes.max(0);
    }
    if let Some(storage_limit_bytes) = cb.storage_limit_bytes {
        row.storage_limit_bytes = storage_limit_bytes.max(0);
    }
    row.updated_at = row.updated_at.max(now_ms);

    tx.execute(
        "UPDATE cloud_conversations \
         SET meta_seq = ?2, \
             status = ?3, \
             last_error = ?4, \
             archive_state = ?5, \
             name = ?6, \
             last_turn_at = ?7, \
             updated_at = ?8, \
             storage_bytes = ?10, \
             storage_limit_bytes = ?11 \
         WHERE id = ?1 AND archive_epoch = ?9 AND meta_seq < ?2 AND lifecycle_state != 'deleting'",
        sql_params!(
            &row.id,
            row.meta_seq,
            row.status.as_str(),
            row.last_error.as_deref(),
            row.archive_state.as_str(),
            row.name.as_deref(),
            row.last_turn_at,
            row.updated_at,
            row.archive_epoch,
            row.storage_bytes,
            row.storage_limit_bytes,
        ),
    )?;

    Ok(CloudMetaUpdateOutcome::Updated(Box::new(row)))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LatchDataAccessOutcome {
    Latched(Box<CloudConversationRow>),
    Tainted {
        current: CloudDataAccessMode,
    },
    Deleted {
        conversation_id: String,
        init_nonce: String,
    },
    Sealed,
    NotActive(CloudLifecycleState),
    NotFound,
}

/// Atomically verifies `data_access_mode` compatibility and latches `target` (`private_memory` or
/// `external_tools`) on an `'active'` conversation before returning or writing (`RFC-010` §4.3.3).
pub fn latch_cloud_data_access_mode(
    tx: &mut dyn MetaTx,
    id: &str,
    target: CloudDataAccessMode,
    now_ms: i64,
) -> Result<LatchDataAccessOutcome> {
    if let Some(del) = get_deleted_cloud_conversation(tx, id)? {
        return Ok(LatchDataAccessOutcome::Deleted {
            conversation_id: del.conversation_id,
            init_nonce: del.init_nonce,
        });
    }
    let Some(mut row) = get_cloud_conversation(tx, id)? else {
        return Ok(LatchDataAccessOutcome::NotFound);
    };
    match row.lifecycle_state {
        CloudLifecycleState::Sealed => return Ok(LatchDataAccessOutcome::Sealed),
        CloudLifecycleState::Deleting => {
            return Ok(LatchDataAccessOutcome::Deleted {
                conversation_id: row.id,
                init_nonce: row.init_nonce,
            });
        }
        CloudLifecycleState::Initializing | CloudLifecycleState::Released => {
            return Ok(LatchDataAccessOutcome::NotActive(row.lifecycle_state));
        }
        CloudLifecycleState::Active => {}
    }
    if !row.data_access_mode.can_transition_to(target) {
        return Ok(LatchDataAccessOutcome::Tainted {
            current: row.data_access_mode,
        });
    }
    if row.data_access_mode != target {
        row.data_access_mode = target;
        row.updated_at = now_ms;
        tx.execute(
            "UPDATE cloud_conversations \
             SET data_access_mode = ?2, updated_at = ?3 \
             WHERE id = ?1 AND lifecycle_state = 'active'",
            sql_params!(&row.id, target.as_str(), now_ms),
        )?;
    }
    Ok(LatchDataAccessOutcome::Latched(Box::new(row)))
}

// ============================================================================
// Atomic `PikaBeginSeal` / `PikaBeginRelease` Barrier (`WaitLifecycle.tla`)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BeginSealOrReleaseOutcome {
    /// Atomic barrier `cloud:sealing:<conv_id>` acquired on an `'active'` conversation with zero
    /// active/waking `waits`, carrying the unique owning-attempt `release_token`.
    Acquired {
        row: Box<CloudConversationRow>,
        release_token: String,
        barrier_deadline_ms: Option<i64>,
        barrier_expires_at_ms: Option<i64>,
    },
    /// Refused when a live tentative barrier is already held for this conversation (single-owner
    /// exclusivity: never overwrite an existing barrier token).
    BarrierInProgress { mode: String },
    /// Refused for release while an archive repair is pending (retryable once repair completes).
    ArchiveRepairPending,
    /// Conversation is already `'sealed'` (when `mode == "seal"`).
    AlreadySealed(Box<CloudConversationRow>),
    /// Conversation is already `'released'` (when `mode == "release"`).
    AlreadyReleased(Box<CloudConversationRow>),
    /// Refused when `mode == "release"` on a non-`bot_automated` conversation (`Human` or
    /// `BotPersistent`), BEFORE acquiring the barrier or touching `ConversationDO`.
    NotIsolatedBotAutomated(CloudOwnerKind),
    /// Refused per `WaitLifecycle.tla` `PikaBeginSeal`: active or waking `waits` exist.
    ActiveWaitsBlocking,
    /// Refused (release only): pending Cloud Agent wakes exist (`Astra P1-7` — never release an
    /// isolated run while PikaDO still owns local wakeup work).
    PendingWakesOrOpsBlocking,
    /// Conversation is in an incompatible lifecycle state.
    InvalidLifecycle(CloudLifecycleState),
    /// Conversation is `'deleting'` or permanently deleted.
    Deleted {
        conversation_id: String,
        init_nonce: String,
    },
    NotFound,
}

/// Acquires the atomic `PikaBeginSeal` / `PikaBeginRelease` barrier (`cloud:sealing:<conv_id> = 1`)
/// BEFORE `Edge` calls `ConversationDO /__internal/seal` or `/__internal/release`, guaranteeing
/// `ConversationDO` is never sealed/released while active/waking `waits` exist and blocking any
/// concurrent `register_wait_tx` (`WaitLifecycle.tla` `~convSealed`).
pub fn begin_cloud_conv_seal_or_release_tx(
    tx: &mut dyn MetaTx,
    conv_id: &str,
    mode: &str,
    now_ms: i64,
) -> Result<BeginSealOrReleaseOutcome> {
    if !matches!(mode, "seal" | "release") {
        bail!("invalid seal/release barrier mode {mode:?} (expected \"seal\" or \"release\")");
    }
    let Some(row) = get_cloud_conversation(tx, conv_id)? else {
        if let Some(del) = get_deleted_cloud_conversation(tx, conv_id)? {
            return Ok(BeginSealOrReleaseOutcome::Deleted {
                conversation_id: del.conversation_id,
                init_nonce: del.init_nonce,
            });
        }
        return Ok(BeginSealOrReleaseOutcome::NotFound);
    };
    match row.lifecycle_state {
        CloudLifecycleState::Deleting => {
            return Ok(BeginSealOrReleaseOutcome::Deleted {
                conversation_id: row.id,
                init_nonce: row.init_nonce,
            });
        }
        CloudLifecycleState::Sealed => {
            if mode == "seal" {
                return Ok(BeginSealOrReleaseOutcome::AlreadySealed(Box::new(row)));
            }
            return Ok(BeginSealOrReleaseOutcome::InvalidLifecycle(
                row.lifecycle_state,
            ));
        }
        CloudLifecycleState::Released => {
            if mode == "release" {
                return Ok(BeginSealOrReleaseOutcome::AlreadyReleased(Box::new(row)));
            }
            return Ok(BeginSealOrReleaseOutcome::InvalidLifecycle(
                row.lifecycle_state,
            ));
        }
        CloudLifecycleState::Initializing => {
            return Ok(BeginSealOrReleaseOutcome::InvalidLifecycle(
                row.lifecycle_state,
            ));
        }
        CloudLifecycleState::Active => {}
    }

    if let Some(existing) = get_cloud_conv_sealing_barrier(tx, conv_id)? {
        return Ok(BeginSealOrReleaseOutcome::BarrierInProgress {
            mode: existing.mode,
        });
    }

    if mode == "release" && row.owner_kind != CloudOwnerKind::BotAutomated {
        return Ok(BeginSealOrReleaseOutcome::NotIsolatedBotAutomated(
            row.owner_kind,
        ));
    }
    if mode == "release" && row.repair_state != CloudRepairState::None {
        return Ok(BeginSealOrReleaseOutcome::ArchiveRepairPending);
    }

    if super::bots::has_active_or_waking_waits_for_conv(tx, conv_id)? {
        return Ok(BeginSealOrReleaseOutcome::ActiveWaitsBlocking);
    }
    if mode == "release" && has_pending_wakes_or_active_ops_for_conv(tx, conv_id)? {
        return Ok(BeginSealOrReleaseOutcome::PendingWakesOrOpsBlocking);
    }

    let token: String = tx
        .query_scalar("SELECT lower(hex(randomblob(16)))", &[])?
        .unwrap_or_default();
    if token.is_empty() {
        bail!("failed to mint release barrier token for {conv_id}");
    }
    let deadline_ms = (mode == "release")
        .then(|| now_ms.saturating_add(CLOUD_RELEASE_BARRIER_REPAIR_MS));
    let expires_at_ms = (mode == "seal")
        .then(|| now_ms.saturating_add(CLOUD_SEAL_ATTEMPT_TTL_MS));
    tx.execute(
        "INSERT INTO cloud_release_barriers \
            (conversation_id, release_token, mode, deadline_ms, expires_at_ms, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        sql_params!(conv_id, &token, mode, deadline_ms, expires_at_ms, now_ms, now_ms),
    )?;
    Ok(BeginSealOrReleaseOutcome::Acquired {
        row: Box::new(row),
        release_token: token,
        barrier_deadline_ms: deadline_ms,
        barrier_expires_at_ms: expires_at_ms,
    })
}

// ============================================================================
// Irreversible Seal (`active -> sealed`)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSealManifest {
    /// Last committed `pi_entries.id` (`0` for empty conversations!).
    pub sealed_entry_id: i64,
    pub sealed_entry_count: i64,
    pub sealed_inbox_count: i64,
    pub sealed_sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SealCloudConversationOutcome {
    Sealed(Box<CloudConversationRow>),
    AlreadySealed(Box<CloudConversationRow>),
    ManifestConflict(Box<CloudConversationRow>),
    /// Refused per `WaitLifecycle.tla` `PikaBeginSeal`: active or waking `waits` exist for this
    /// conversation and must settle or be cancelled before sealing.
    ActiveWaitsBlockingSeal,
    InvalidLifecycle(CloudLifecycleState),
    Deleted {
        conversation_id: String,
        init_nonce: String,
    },
    NotFound,
}

/// Irreversibly seals an `'active'` conversation with its complete manifest (`RFC-010` §4.1.1,
/// §4.2.5), enforcing the `WaitLifecycle.tla` `PikaBeginSeal` guard (refusing seal if ANY
/// active/waking row exists in `waits` for `id`) and clearing `repair_state = 'none'` and
/// `repair_deadline_ms = NULL` simultaneously.
pub fn seal_cloud_conversation(
    tx: &mut dyn MetaTx,
    id: &str,
    manifest: &CloudSealManifest,
    now_ms: i64,
) -> Result<SealCloudConversationOutcome> {
    if manifest.sealed_entry_id < 0
        || manifest.sealed_entry_count < 0
        || manifest.sealed_inbox_count < 0
        || manifest.sealed_sha256.is_empty()
    {
        bail!("invalid cloud seal manifest");
    }

    let Some(row) = get_cloud_conversation(tx, id)? else {
        if let Some(del) = get_deleted_cloud_conversation(tx, id)? {
            return Ok(SealCloudConversationOutcome::Deleted {
                conversation_id: del.conversation_id,
                init_nonce: del.init_nonce,
            });
        }
        return Ok(SealCloudConversationOutcome::NotFound);
    };

    match row.lifecycle_state {
        CloudLifecycleState::Sealed => {
            if row.sealed_entry_id == Some(manifest.sealed_entry_id)
                && row.sealed_entry_count == Some(manifest.sealed_entry_count)
                && row.sealed_inbox_count == Some(manifest.sealed_inbox_count)
                && row.sealed_sha256.as_deref() == Some(manifest.sealed_sha256.as_str())
            {
                return Ok(SealCloudConversationOutcome::AlreadySealed(Box::new(row)));
            }
            return Ok(SealCloudConversationOutcome::ManifestConflict(Box::new(row)));
        }
        CloudLifecycleState::Deleting => {
            return Ok(SealCloudConversationOutcome::Deleted {
                conversation_id: row.id,
                init_nonce: row.init_nonce,
            });
        }
        CloudLifecycleState::Initializing | CloudLifecycleState::Released => {
            return Ok(SealCloudConversationOutcome::InvalidLifecycle(row.lifecycle_state));
        }
        CloudLifecycleState::Active => {}
    }

    if super::bots::has_active_or_waking_waits_for_conv(tx, id)? {
        return Ok(SealCloudConversationOutcome::ActiveWaitsBlockingSeal);
    }

    let changed = tx.execute(
        "UPDATE cloud_conversations \
         SET lifecycle_state = 'sealed', \
             repair_state = 'none', \
             repair_deadline_ms = NULL, \
             archive_state = CASE \
                 WHEN archive_state = 'ok' AND repair_state = 'pending' THEN 'pending' \
                 ELSE archive_state \
             END, \
             sealed_entry_id = ?2, \
             sealed_entry_count = ?3, \
             sealed_inbox_count = ?4, \
             sealed_sha256 = ?5, \
             updated_at = ?6 \
         WHERE id = ?1 AND lifecycle_state = 'active'",
        sql_params!(
            id,
            manifest.sealed_entry_id,
            manifest.sealed_entry_count,
            manifest.sealed_inbox_count,
            &manifest.sealed_sha256,
            now_ms,
        ),
    )?;
    if changed != 1 {
        bail!("seal_cloud_conversation failed to transition active row {id}");
    }
    clear_cloud_conv_sealing_barrier_tx(tx, id)?;
    let updated = get_cloud_conversation(tx, id)?
        .ok_or_else(|| anyhow::anyhow!("sealed cloud conversation {id} vanished"))?;
    Ok(SealCloudConversationOutcome::Sealed(Box::new(updated)))
}

// ============================================================================
// Isolated-Run Release (`active -> released`) & Released Archive TTL Expiry
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReleaseCloudConversationOutcome {
    Released(Box<CloudConversationRow>),
    AlreadyReleased(Box<CloudConversationRow>),
    /// Refused when `row.owner_kind != CloudOwnerKind::BotAutomated`.
    NotIsolatedBotAutomated(CloudOwnerKind),
    ActiveWaitsBlockingRelease,
    /// Refused while pending Cloud Agent wakes exist (`Astra P1-7`).
    PendingWakesOrOpsBlockingRelease,
    /// `release_token` does not match the owning attempt persisted on the release barrier.
    ReleaseBarrierTokenMismatch,
    InvalidLifecycle(CloudLifecycleState),
    Deleted {
        conversation_id: String,
        init_nonce: String,
    },
    NotFound,
}

/// Transitions `'active' -> 'released'` (`RFC-016` §4.2):
/// - Refuses if active/waking `waits` exist for `id`.
/// - Sets `archive_expires_at_ms = now_ms + retention_ms` (default 30 days).
/// - Queues runtime-only `ConversationDO` storage purge via [`upsert_pending_cloud_purge`]
///   **WITHOUT calling [`withdraw_cloud_archive_stream_tx`]** so the R2 transcript archive remains
///   readable until `archive_expires_at_ms`!
pub fn release_cloud_conversation_tx(
    tx: &mut dyn MetaTx,
    id: &str,
    retention_ms: Option<i64>,
    now_ms: i64,
) -> Result<ReleaseCloudConversationOutcome> {
    release_cloud_conversation_impl(tx, id, retention_ms, now_ms, None, false)
}

/// Token-fenced finish-release used by `PikaDO /__internal/cloud-conv-release`: when a release
/// barrier is set, `release_token` MUST equal the persisted owning attempt token. A delayed
/// finish from attempt A can never release/commit attempt B's barrier.
pub fn release_cloud_conversation_with_token_tx(
    tx: &mut dyn MetaTx,
    id: &str,
    retention_ms: Option<i64>,
    now_ms: i64,
    release_token: Option<&str>,
) -> Result<ReleaseCloudConversationOutcome> {
    release_cloud_conversation_impl(tx, id, retention_ms, now_ms, release_token, true)
}

fn release_cloud_conversation_impl(
    tx: &mut dyn MetaTx,
    id: &str,
    retention_ms: Option<i64>,
    now_ms: i64,
    release_token: Option<&str>,
    enforce_barrier_token: bool,
) -> Result<ReleaseCloudConversationOutcome> {
    let Some(row) = get_cloud_conversation(tx, id)? else {
        if let Some(del) = get_deleted_cloud_conversation(tx, id)? {
            return Ok(ReleaseCloudConversationOutcome::Deleted {
                conversation_id: del.conversation_id,
                init_nonce: del.init_nonce,
            });
        }
        return Ok(ReleaseCloudConversationOutcome::NotFound);
    };

    match row.lifecycle_state {
        CloudLifecycleState::Released => {
            return Ok(ReleaseCloudConversationOutcome::AlreadyReleased(Box::new(row)));
        }
        CloudLifecycleState::Deleting => {
            return Ok(ReleaseCloudConversationOutcome::Deleted {
                conversation_id: row.id,
                init_nonce: row.init_nonce,
            });
        }
        CloudLifecycleState::Initializing | CloudLifecycleState::Sealed => {
            return Ok(ReleaseCloudConversationOutcome::InvalidLifecycle(row.lifecycle_state));
        }
        CloudLifecycleState::Active => {}
    }

    if row.owner_kind != CloudOwnerKind::BotAutomated {
        return Ok(ReleaseCloudConversationOutcome::NotIsolatedBotAutomated(
            row.owner_kind,
        ));
    }

    if enforce_barrier_token {
        let barrier = get_cloud_conv_sealing_barrier(tx, id)?;
        let token = release_token.map(str::trim).filter(|s| !s.is_empty());
        match (barrier, token) {
            (Some(barrier), Some(token))
                if barrier.mode == "release" && !barrier.token.is_empty() && barrier.token == token =>
            {}
            (None, None) => {}
            _ => return Ok(ReleaseCloudConversationOutcome::ReleaseBarrierTokenMismatch),
        }
    }

    if super::bots::has_active_or_waking_waits_for_conv(tx, id)? {
        return Ok(ReleaseCloudConversationOutcome::ActiveWaitsBlockingRelease);
    }
    // Once the tentative release barrier is set, `begin_release` already verified there were no
    // pending wakes and any late callback is transient-retried (never queued/ACKed), so the
    // commit-phase `finish_release` retry is idempotent even if called again after a transient
    // PikaDO failure.
    if !is_cloud_conv_sealing_or_releasing(tx, id)?
        && has_pending_wakes_or_active_ops_for_conv(tx, id)?
    {
        return Ok(ReleaseCloudConversationOutcome::PendingWakesOrOpsBlockingRelease);
    }

    let ttl = retention_ms
        .unwrap_or(DEFAULT_RELEASED_ARCHIVE_RETENTION_MS)
        .max(1);
    let archive_expires_at_ms = now_ms.saturating_add(ttl);

    let changed = tx.execute(
        "UPDATE cloud_conversations \
         SET lifecycle_state = 'released', \
             init_deadline_ms = NULL, \
             repair_state = 'none', \
             repair_deadline_ms = NULL, \
             sealed_entry_id = NULL, \
             sealed_entry_count = NULL, \
             sealed_inbox_count = NULL, \
             sealed_sha256 = NULL, \
             release_next_attempt_at = NULL, \
             archive_expires_at_ms = ?2, \
             updated_at = ?3 \
         WHERE id = ?1 AND lifecycle_state = 'active' AND owner_kind = 'bot_automated'",
        sql_params!(id, archive_expires_at_ms, now_ms),
    )?;
    if changed != 1 {
        bail!("release_cloud_conversation_tx failed to transition active bot_automated row {id}");
    }
    clear_cloud_conv_sealing_barrier_tx(tx, id)?;
    upsert_pending_cloud_purge(tx, &row.id, &row.init_nonce, now_ms)?;
    let updated = get_cloud_conversation(tx, id)?
        .ok_or_else(|| anyhow::anyhow!("released cloud conversation {id} vanished"))?;
    Ok(ReleaseCloudConversationOutcome::Released(Box::new(updated)))
}

/// Expires `'released'` conversations whose `archive_expires_at_ms <= now_ms` (`RFC-016` §4.2):
/// withdraws each R2 archive stream via [`withdraw_cloud_archive_stream_tx`], records a permanent
/// tombstone in `deleted_cloud_conversations`, and either removes the expired row (if its DO purge
/// already finished) or folds it into `'deleting'` so any remaining DO purge completes cleanly.
pub fn expire_released_cloud_archives_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    now_ms: i64,
    limit: usize,
) -> CoreResult<BoundedSweepResult> {
    let lim = limit.max(1);
    let fetch_lim = i64::try_from(lim.saturating_add(1)).unwrap_or(i64::MAX);
    let rows = tx.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE lifecycle_state = 'released' AND archive_expires_at_ms <= ?1 \
             ORDER BY archive_expires_at_ms ASC, id ASC LIMIT ?2",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(now_ms, fetch_lim),
        CloudConversationRow::from_row,
    )?;
    let has_more = rows.len() > lim;
    let mut expired = 0usize;
    for row in rows.into_iter().take(lim) {
        withdraw_cloud_archive_stream_tx(tx, cfg, uid, &row.session_id, now_ms)?;
        tx.execute(
            "INSERT OR IGNORE INTO deleted_cloud_conversations \
                (conversation_id, init_nonce, deleted_at) \
             VALUES (?1, ?2, ?3)",
            sql_params!(&row.id, &row.init_nonce, now_ms),
        )?;
        delete_cloud_model_meta_hints(tx, &row.id)?;
        clear_cloud_conv_sealing_barrier_tx(tx, &row.id)?;
        let _ = super::bots::close_attention_items_for_conv_tx(
            tx,
            &row.id,
            "cancelled",
            Some("conversation_deleted"),
            now_ms,
        )?;
        let purge_still_pending = tx.exists(
            "SELECT 1 FROM pending_cloud_purges WHERE conversation_id = ?1 LIMIT 1",
            sql_params!(&row.id),
        )?;
        if purge_still_pending {
            tx.execute(
                "UPDATE cloud_conversations \
                 SET lifecycle_state = 'deleting', \
                     archive_expires_at_ms = NULL, \
                     updated_at = ?2 \
                 WHERE id = ?1 AND lifecycle_state = 'released'",
                sql_params!(&row.id, now_ms),
            )?;
        } else {
            tx.execute(
                "DELETE FROM cloud_conversations WHERE id = ?1 AND lifecycle_state = 'released'",
                sql_params!(&row.id),
            )?;
        }
        expired += 1;
    }
    Ok(BoundedSweepResult {
        count: expired,
        has_more,
    })
}

// ============================================================================
// Archive-Repair Begin & Completion CAS
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BeginArchiveRepairOutcome {
    Started {
        row: Box<CloudConversationRow>,
        withdrawn_session_id: String,
    },
    /// A repair is already pending for this conversation; return it without restarting
    /// (no new epoch, no archive withdrawal).
    InProgress {
        row: Box<CloudConversationRow>,
    },
    Sealed,
    InvalidLifecycle(CloudLifecycleState),
    Deleted {
        conversation_id: String,
        init_nonce: String,
    },
    ReleaseInProgress,
    NotFound,
}

/// Begins an epoch-fenced archive repair on an `'active'` conversation (`RFC-010` §4.2.5):
/// withdraws strictly the old archive stream (`withdraw_cloud_archive_stream_tx`, zero cascade),
/// assigns `new_session_id`, bumps `archive_epoch += 1`, resets `meta_seq = 0`, and sets
/// `repair_state = 'pending'` with `repair_deadline_ms = now_ms + CLOUD_REPAIR_LEASE_MS`.
pub fn begin_cloud_archive_repair_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    id: &str,
    new_session_id: &str,
    now_ms: i64,
) -> CoreResult<BeginArchiveRepairOutcome> {
    let Some(row) = get_cloud_conversation(tx, id)? else {
        if let Some(del) = get_deleted_cloud_conversation(tx, id)? {
            return Ok(BeginArchiveRepairOutcome::Deleted {
                conversation_id: del.conversation_id,
                init_nonce: del.init_nonce,
            });
        }
        return Ok(BeginArchiveRepairOutcome::NotFound);
    };

    match row.lifecycle_state {
        CloudLifecycleState::Sealed => return Ok(BeginArchiveRepairOutcome::Sealed),
        CloudLifecycleState::Deleting => {
            return Ok(BeginArchiveRepairOutcome::Deleted {
                conversation_id: row.id,
                init_nonce: row.init_nonce,
            });
        }
        CloudLifecycleState::Initializing | CloudLifecycleState::Released => {
            return Ok(BeginArchiveRepairOutcome::InvalidLifecycle(row.lifecycle_state));
        }
        CloudLifecycleState::Active => {}
    }

    if row.repair_state == CloudRepairState::Pending {
        return Ok(BeginArchiveRepairOutcome::InProgress {
            row: Box::new(row),
        });
    }

    if is_cloud_conv_sealing_or_releasing(tx, id)? {
        return Ok(BeginArchiveRepairOutcome::ReleaseInProgress);
    }

    let old_session_id = row.session_id.clone();
    withdraw_cloud_archive_stream_tx(tx, cfg, uid, &old_session_id, now_ms)?;

    let repair_deadline_ms = now_ms.saturating_add(CLOUD_REPAIR_LEASE_MS);
    let changed = tx.execute(
        "UPDATE cloud_conversations \
         SET session_id = ?2, \
             archive_epoch = archive_epoch + 1, \
             meta_seq = 0, \
             repair_state = 'pending', \
             repair_deadline_ms = ?3, \
             repair_failures = 0, \
             archive_state = 'pending', \
             last_error = NULL, \
             updated_at = ?4 \
         WHERE id = ?1 AND lifecycle_state = 'active' \
           AND NOT EXISTS (SELECT 1 FROM cloud_release_barriers WHERE conversation_id = ?1)",
        sql_params!(id, new_session_id, repair_deadline_ms, now_ms),
    )?;
    if changed != 1 {
        return Err(anyhow::anyhow!("archive-repair failed to update active row {id}").into());
    }
    let updated = get_cloud_conversation(tx, id)?
        .ok_or_else(|| anyhow::anyhow!("cloud conversation {id} vanished during archive-repair"))?;
    Ok(BeginArchiveRepairOutcome::Started {
        row: Box::new(updated),
        withdrawn_session_id: old_session_id,
    })
}

/// Completion CAS for an archive repair (`RFC-010` §4.2.5):
/// `WHERE id = ?1 AND lifecycle_state = 'active' AND archive_epoch = ?2 AND repair_state = 'pending'`.
pub fn complete_cloud_archive_repair(
    tx: &mut dyn MetaTx,
    id: &str,
    archive_epoch: i64,
    now_ms: i64,
) -> Result<bool> {
    let changed = tx.execute(
        "UPDATE cloud_conversations \
         SET repair_state = 'none', \
             repair_deadline_ms = NULL, \
             repair_failures = 0, \
             updated_at = ?3 \
         WHERE id = ?1 \
           AND lifecycle_state = 'active' \
           AND archive_epoch = ?2 \
           AND repair_state = 'pending'",
        sql_params!(id, archive_epoch, now_ms),
    )?;
    Ok(changed == 1)
}

/// Terminal failure for an archive repair (`RFC-010` §4.2.5): ends `repair_state = 'pending'`
/// without adding a new `repair_state` value (the table CHECK allows only `none | pending`) by
/// returning to `'none'` and leaving the conversation visibly `archive_state = 'desynced'` with
/// `last_error` set, so the owner can retry with a fresh epoch.
pub fn fail_cloud_archive_repair(
    tx: &mut dyn MetaTx,
    id: &str,
    archive_epoch: i64,
    error: &str,
    now_ms: i64,
) -> Result<bool> {
    let err_cut = cut_bytes(error, MAX_CLOUD_ERROR_BYTES);
    let changed = tx.execute(
        "UPDATE cloud_conversations \
         SET repair_state = 'none', \
             repair_deadline_ms = NULL, \
             repair_failures = 0, \
             archive_state = 'desynced', \
             last_error = ?3, \
             updated_at = ?4 \
         WHERE id = ?1 \
           AND lifecycle_state = 'active' \
           AND archive_epoch = ?2 \
           AND repair_state = 'pending'",
        sql_params!(id, archive_epoch, err_cut, now_ms),
    )?;
    Ok(changed == 1)
}

// ============================================================================
// DELETE (`{initializing, active, sealed} -> deleting`)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExpectedSealedCondition<'a> {
    pub entry_id: i64,
    pub sha256: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeleteCloudConversationOutcome {
    Deleting {
        conversation_id: String,
        init_nonce: String,
        session_id: String,
        closed_attention_items: Vec<AttentionItemRow>,
    },
    AlreadyDeleting {
        conversation_id: String,
        init_nonce: String,
        closed_attention_items: Vec<AttentionItemRow>,
    },
    AlreadyDeleted(DeletedCloudConversationRow),
    SealedConditionMismatch,
    NotFound,
}

/// Transitions `{initializing, active, sealed} -> deleting`, clearing ALL `init_deadline_ms`,
/// `repair_*`, and `sealed_*` columns simultaneously, inserting `deleted_cloud_conversations`,
/// calling [`withdraw_cloud_archive_stream_tx`], cancelling any non-terminal `attention_items`
/// belonging to the conversation, and atomically UPSERTing `pending_cloud_purges`
/// (`claim_token = NULL`).
///
/// When `require_sealed_match` is `true` (drain mode or sealed row conditional decommissioning),
/// deletion requires `expected_sealed` to match `(sealed_entry_id, sealed_sha256)` on a `'sealed'`
/// row, returning [`DeleteCloudConversationOutcome::SealedConditionMismatch`] otherwise.
pub fn delete_cloud_conversation_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    id: &str,
    expected_sealed: Option<ExpectedSealedCondition<'_>>,
    require_sealed_match: bool,
    now_ms: i64,
) -> CoreResult<DeleteCloudConversationOutcome> {
    let Some(row) = get_cloud_conversation(tx, id)? else {
        if let Some(del) = get_deleted_cloud_conversation(tx, id)? {
            let _ = super::bots::close_attention_items_for_conv_tx(
                tx,
                &del.conversation_id,
                "cancelled",
                Some("conversation_deleted"),
                now_ms,
            )?;
            return Ok(DeleteCloudConversationOutcome::AlreadyDeleted(del));
        }
        return Ok(DeleteCloudConversationOutcome::NotFound);
    };

    if row.lifecycle_state == CloudLifecycleState::Deleting {
        tx.execute(
            "INSERT OR IGNORE INTO deleted_cloud_conversations (conversation_id, init_nonce, deleted_at) \
             VALUES (?1, ?2, ?3)",
            sql_params!(&row.id, &row.init_nonce, now_ms),
        )?;
        upsert_pending_cloud_purge(tx, &row.id, &row.init_nonce, now_ms)?;
        let closed_attention_items = super::bots::close_attention_items_for_conv_tx(
            tx,
            &row.id,
            "cancelled",
            Some("conversation_deleted"),
            now_ms,
        )?;
        return Ok(DeleteCloudConversationOutcome::AlreadyDeleting {
            conversation_id: row.id,
            init_nonce: row.init_nonce,
            closed_attention_items,
        });
    }

    let must_check_seal = require_sealed_match || expected_sealed.is_some();
    if must_check_seal {
        let matched = match expected_sealed {
            Some(cond) => {
                row.lifecycle_state == CloudLifecycleState::Sealed
                    && row.sealed_entry_id == Some(cond.entry_id)
                    && row.sealed_sha256.as_deref() == Some(cond.sha256)
            }
            None => false,
        };
        if !matched {
            return Ok(DeleteCloudConversationOutcome::SealedConditionMismatch);
        }
    }

    let closed_attention_items = transition_row_to_deleting_tx(tx, cfg, uid, &row, now_ms)?;

    Ok(DeleteCloudConversationOutcome::Deleting {
        conversation_id: row.id,
        init_nonce: row.init_nonce,
        session_id: row.session_id,
        closed_attention_items,
    })
}

// ============================================================================
// CloudMaintenance Begin / Commit / SkippedDisabled & Alarm Deadlines
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedCloudRepair {
    pub conversation_id: String,
    pub init_nonce: String,
    pub session_id: String,
    pub archive_epoch: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedCloudPurge {
    pub conversation_id: String,
    pub init_nonce: String,
    pub claim_token: String,
    pub attempts: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedReleaseBarrier {
    pub conversation_id: String,
    pub release_token: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedSealBarrier {
    pub conversation_id: String,
    pub release_token: String,
    #[serde(default)]
    pub created_at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMaintenanceBegin {
    pub expired_init_folded: usize,
    pub repairs: Vec<ClaimedCloudRepair>,
    pub purges: Vec<ClaimedCloudPurge>,
    /// Expired tentative release barriers to reconcile against `ConversationDO` ground truth.
    #[serde(default)]
    pub release_barriers: Vec<ClaimedReleaseBarrier>,
    /// Seal barriers whose attempt may have timed out or lost its answer; reconcile read-only
    /// against `ConversationDO /status` (never re-send the seal).
    #[serde(default)]
    pub seal_barriers: Vec<ClaimedSealBarrier>,
    pub lease_alarm_ms: Option<i64>,
}

/// Atomic `PikaDO` begin transaction for `CloudMaintenance` (`RFC-010` §4.1.3 item 5):
/// 1. Folds up to `32` expired `initializing` rows (`init_deadline_ms <= now_ms`) into `deleting`
///    + `deleted_cloud_conversations` + `withdraw_cloud_archive_stream_tx` + `pending_cloud_purges`.
/// 2. Claims up to `4` due repairs (`lifecycle_state = 'active' AND repair_state = 'pending'
///    AND repair_deadline_ms <= now_ms`), advancing `repair_deadline_ms = now_ms + 60_000`.
/// 3. Claims up to `8` due `pending_cloud_purges` (`next_retry_at <= now_ms`), advancing
///    `next_retry_at = now_ms + 120_000` with fresh per-purge `claim_token`.
pub fn cloud_maintenance_begin_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    now_ms: i64,
    mut next_claim_token: impl FnMut() -> String,
) -> CoreResult<CloudMaintenanceBegin> {
    // 1. Fold up to 32 expired initializing rows.
    let expired_init = tx.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE lifecycle_state = 'initializing' AND init_deadline_ms <= ?1 \
             ORDER BY init_deadline_ms ASC, id ASC LIMIT ?2",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(now_ms, CLOUD_MAINT_MAX_EXPIRED_INIT as i64),
        CloudConversationRow::from_row,
    )?;
    let expired_init_folded = expired_init.len();
    for row in &expired_init {
        let _ = transition_row_to_deleting_tx(tx, cfg, uid, row, now_ms)?;
    }

    // 2. Claim up to 4 due repairs.
    let repair_lease = now_ms.saturating_add(CLOUD_REPAIR_LEASE_MS);
    let due_repairs = tx.query(
        "SELECT id, init_nonce, session_id, archive_epoch \
         FROM cloud_conversations \
         WHERE lifecycle_state = 'active' \
           AND repair_state = 'pending' \
           AND repair_deadline_ms <= ?1 \
         ORDER BY repair_deadline_ms ASC, id ASC LIMIT ?2",
        sql_params!(now_ms, CLOUD_MAINT_MAX_REPAIRS as i64),
    )?;
    let mut repairs = Vec::with_capacity(due_repairs.len());
    for row in due_repairs {
        let conversation_id = row.get_str(0)?.to_owned();
        let init_nonce = row.get_str(1)?.to_owned();
        let session_id = row.get_str(2)?.to_owned();
        let archive_epoch = row.get_i64(3)?;
        tx.execute(
            "UPDATE cloud_conversations \
             SET repair_deadline_ms = ?2 \
             WHERE id = ?1 AND lifecycle_state = 'active' AND repair_state = 'pending'",
            sql_params!(&conversation_id, repair_lease),
        )?;
        repairs.push(ClaimedCloudRepair {
            conversation_id,
            init_nonce,
            session_id,
            archive_epoch,
        });
    }

    // 2b. Claim up to 4 due tentative release barriers (armed by `begin_release`).
    let due_barriers = tx.query(
        "SELECT b.conversation_id, b.release_token \
         FROM cloud_release_barriers b \
         JOIN cloud_conversations c ON c.id = b.conversation_id \
         WHERE b.mode = 'release' AND b.deadline_ms IS NOT NULL AND b.deadline_ms <= ?1 \
           AND c.lifecycle_state = 'active' \
         ORDER BY b.deadline_ms ASC, b.conversation_id ASC LIMIT ?2",
        sql_params!(now_ms, CLOUD_MAINT_MAX_REPAIRS as i64),
    )?;
    let mut release_barriers = Vec::with_capacity(due_barriers.len());
    for row in due_barriers {
        let conversation_id = row.get_str(0)?.to_owned();
        let release_token = row.get_str(1)?.to_owned();
        tx.execute(
            "UPDATE cloud_release_barriers SET deadline_ms = ?2, updated_at = ?3 \
             WHERE conversation_id = ?1 AND release_token = ?4",
            sql_params!(&conversation_id, repair_lease, now_ms, &release_token),
        )?;
        release_barriers.push(ClaimedReleaseBarrier {
            conversation_id,
            release_token,
        });
    }

    // 2c. Claim up to 4 due seal barriers, only once their attempt expiry has passed.
    let due_seal_at = |created_at: i64, expires_at_ms: Option<i64>| {
        expires_at_ms.unwrap_or_else(|| created_at.saturating_add(CLOUD_OLD_CONV_SEAL_BOUND_MS))
    };
    let seal_candidates = tx.query(
        "SELECT b.conversation_id, b.release_token, b.created_at, b.expires_at_ms \
         FROM cloud_release_barriers b \
         JOIN cloud_conversations c ON c.id = b.conversation_id \
         WHERE b.mode = 'seal' AND c.lifecycle_state = 'active' \
         ORDER BY COALESCE(b.expires_at_ms, b.created_at) ASC, b.conversation_id ASC",
        &[],
    )?;
    let mut seal_barriers = Vec::new();
    for row in seal_candidates {
        if seal_barriers.len() >= CLOUD_MAINT_MAX_REPAIRS {
            break;
        }
        let conversation_id = row.get_str(0)?.to_owned();
        let release_token = row.get_str(1)?.to_owned();
        let created_at = row.get_i64(2)?;
        let expires_at_ms = row.get_opt_i64(3)?;
        if due_seal_at(created_at, expires_at_ms) > now_ms {
            continue;
        }
        let next_expiry = now_ms.saturating_add(CLOUD_SEAL_RECONCILE_RETRY_MS);
        let changed = tx.execute(
            "UPDATE cloud_release_barriers SET updated_at = ?2, expires_at_ms = ?3 \
             WHERE conversation_id = ?1 AND release_token = ?4 AND mode = 'seal'",
            sql_params!(&conversation_id, now_ms, next_expiry, &release_token),
        )?;
        if changed == 1 {
            seal_barriers.push(ClaimedSealBarrier {
                conversation_id,
                release_token,
                created_at,
            });
        }
    }

    // 3. Claim up to 8 due purges.
    let purge_lease = now_ms.saturating_add(CLOUD_PURGE_LEASE_MS);
    let due_purges = tx.query(
        "SELECT conversation_id, init_nonce, attempts \
         FROM pending_cloud_purges \
         WHERE next_retry_at <= ?1 \
         ORDER BY next_retry_at ASC, conversation_id ASC LIMIT ?2",
        sql_params!(now_ms, CLOUD_MAINT_MAX_PURGES as i64),
    )?;
    let mut purges = Vec::with_capacity(due_purges.len());
    for row in due_purges {
        let conversation_id = row.get_str(0)?.to_owned();
        let init_nonce = row.get_str(1)?.to_owned();
        let attempts = row.get_i64(2)?;
        let claim_token = next_claim_token();
        tx.execute(
            "UPDATE pending_cloud_purges \
             SET next_retry_at = ?2, claim_token = ?3 \
             WHERE conversation_id = ?1",
            sql_params!(&conversation_id, purge_lease, &claim_token),
        )?;
        purges.push(ClaimedCloudPurge {
            conversation_id,
            init_nonce,
            claim_token,
            attempts,
        });
    }

    let next_seal_ms = inspect_cloud_seal_barrier_deadlines(tx, now_ms)?.next_future_ms;
    let lease_candidates = [
        (!repairs.is_empty() || !release_barriers.is_empty() || !seal_barriers.is_empty())
            .then_some(repair_lease),
        (!purges.is_empty()).then_some(purge_lease),
        next_seal_ms,
    ];
    let lease_alarm_ms = match lease_candidates.into_iter().flatten().min() {
        Some(ts) => Some(ts),
        None => compute_cloud_followup_alarm_ms(tx, now_ms)?,
    };

    Ok(CloudMaintenanceBegin {
        expired_init_folded,
        repairs,
        purges,
        release_barriers,
        seal_barriers,
        lease_alarm_ms,
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum CloudRepairResult {
    Completed {
        conversation_id: String,
        archive_epoch: i64,
    },
    /// Still catching up to its frozen repair target; keep `repair_state = 'pending'` and check
    /// again soon without recording an error.
    Pending {
        conversation_id: String,
        archive_epoch: i64,
    },
    /// Transient failure: keep pending and retry after the repair lease.
    Failed {
        conversation_id: String,
        archive_epoch: i64,
        error: String,
    },
    /// Terminal failure: end the repair visibly as `archive_state = 'desynced'` + `last_error`.
    FailedTerminal {
        conversation_id: String,
        archive_epoch: i64,
        error: String,
    },
    SkippedDisabled {
        conversation_id: String,
        archive_epoch: i64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum CloudPurgeResult {
    Completed {
        conversation_id: String,
        claim_token: String,
    },
    Failed {
        conversation_id: String,
        claim_token: String,
        error: String,
    },
    SkippedDisabled {
        conversation_id: String,
        claim_token: String,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMaintenanceCommitOutcome {
    pub repairs_completed: usize,
    pub purges_completed: usize,
    pub purges_failed: usize,
    /// Conversation IDs whose purge `attempts >= CLOUD_PURGE_ALERT_ATTEMPTS` (`12`).
    pub alert_purge_conversation_ids: Vec<String>,
    pub followup_alarm_ms: Option<i64>,
    /// `true` iff the tenant has no cloud conversations, pending purges,
    /// or remaining GC rows (`cloud_idempotency_keys`, `retired_objects`, `object_intents`).
    pub tenant_cloud_empty: bool,
}

/// Computes capped exponential purge retry backoff (`5 s * 2^(attempts-1)`, capped at `1 h`).
pub fn cloud_purge_backoff_ms(attempts: i64) -> i64 {
    let exp = u32::try_from(attempts.saturating_sub(1).clamp(0, 12)).unwrap_or(12);
    5_000i64
        .saturating_mul(1i64 << exp)
        .min(CLOUD_PURGE_MAX_BACKOFF_MS)
}

/// Atomic `PikaDO` commit transaction for `CloudMaintenance` (`RFC-010` §4.1.3 item 5).
pub fn cloud_maintenance_commit_tx(
    tx: &mut dyn MetaTx,
    repair_results: &[CloudRepairResult],
    purge_results: &[CloudPurgeResult],
    now_ms: i64,
) -> Result<CloudMaintenanceCommitOutcome> {
    let mut repairs_completed = 0usize;
    let mut purges_completed = 0usize;
    let mut purges_failed = 0usize;
    let mut alert_purge_conversation_ids = Vec::new();

    for res in repair_results {
        match res {
            CloudRepairResult::Completed {
                conversation_id,
                archive_epoch,
            } => {
                if complete_cloud_archive_repair(tx, conversation_id, *archive_epoch, now_ms)? {
                    repairs_completed += 1;
                }
            }
            CloudRepairResult::Pending {
                conversation_id,
                archive_epoch,
            } => {
                tx.execute(
                    "UPDATE cloud_conversations \
                     SET repair_deadline_ms = ?3, repair_failures = 0 \
                     WHERE id = ?1 AND lifecycle_state = 'active' \
                       AND archive_epoch = ?2 AND repair_state = 'pending'",
                    sql_params!(
                        conversation_id,
                        *archive_epoch,
                        now_ms.saturating_add(CLOUD_REPAIR_PENDING_RETRY_MS),
                    ),
                )?;
            }
            CloudRepairResult::Failed {
                conversation_id,
                archive_epoch,
                error,
            } => {
                let failures = get_cloud_conversation(tx, conversation_id)?
                    .map_or(1, |row| row.repair_failures.saturating_add(1));
                if failures as usize >= CLOUD_REPAIR_MAX_FAILURES {
                    let _ = fail_cloud_archive_repair(
                        tx,
                        conversation_id,
                        *archive_epoch,
                        error,
                        now_ms,
                    )?;
                } else {
                    let err_cut = cut_bytes(error, MAX_CLOUD_ERROR_BYTES);
                    tx.execute(
                        "UPDATE cloud_conversations \
                         SET repair_deadline_ms = ?3, repair_failures = ?6, \
                             last_error = ?4, updated_at = ?5 \
                         WHERE id = ?1 AND lifecycle_state = 'active' \
                           AND archive_epoch = ?2 AND repair_state = 'pending'",
                        sql_params!(
                            conversation_id,
                            *archive_epoch,
                            now_ms.saturating_add(CLOUD_REPAIR_PENDING_RETRY_MS),
                            err_cut,
                            now_ms,
                            failures,
                        ),
                    )?;
                }
            }
            CloudRepairResult::FailedTerminal {
                conversation_id,
                archive_epoch,
                error,
            } => {
                let _ = fail_cloud_archive_repair(
                    tx,
                    conversation_id,
                    *archive_epoch,
                    error,
                    now_ms,
                )?;
            }
            CloudRepairResult::SkippedDisabled {
                conversation_id,
                archive_epoch,
            } => {
                tx.execute(
                    "UPDATE cloud_conversations \
                     SET repair_deadline_ms = ?3 \
                     WHERE id = ?1 AND lifecycle_state = 'active' \
                       AND archive_epoch = ?2 AND repair_state = 'pending'",
                    sql_params!(
                        conversation_id,
                        *archive_epoch,
                        now_ms.saturating_add(CLOUD_DISABLED_DEFER_MS),
                    ),
                )?;
            }
        }
    }

    for res in purge_results {
        match res {
            CloudPurgeResult::Completed {
                conversation_id,
                claim_token,
            } => {
                let removed = tx.execute(
                    "DELETE FROM pending_cloud_purges \
                     WHERE conversation_id = ?1 AND claim_token = ?2",
                    sql_params!(conversation_id, claim_token),
                )?;
                if removed == 1 {
                    let deleted_conv = tx.execute(
                        "DELETE FROM cloud_conversations \
                         WHERE id = ?1 AND lifecycle_state = 'deleting'",
                        sql_params!(conversation_id),
                    )?;
                    delete_cloud_model_meta_hints(tx, conversation_id)?;
                    clear_cloud_conv_sealing_barrier_tx(tx, conversation_id)?;
                    if deleted_conv > 0 {
                        let _ = super::bots::close_attention_items_for_conv_tx(
                            tx,
                            conversation_id,
                            "cancelled",
                            Some("conversation_deleted"),
                            now_ms,
                        )?;
                    }
                    purges_completed += 1;
                }
            }
            CloudPurgeResult::Failed {
                conversation_id,
                claim_token,
                error,
            } => {
                let err_cut = cut_bytes(error, MAX_CLOUD_ERROR_BYTES);
                if let Some(row) = get_pending_cloud_purge(tx, conversation_id)? {
                    let next_attempts = row.attempts.saturating_add(1);
                    if next_attempts >= CLOUD_PURGE_ALERT_ATTEMPTS {
                        alert_purge_conversation_ids.push(conversation_id.clone());
                    }
                    if row.claim_token.as_deref() == Some(claim_token.as_str()) {
                        let next_retry_at =
                            now_ms.saturating_add(cloud_purge_backoff_ms(next_attempts));
                        tx.execute(
                            "UPDATE pending_cloud_purges \
                             SET attempts = ?2, next_retry_at = ?3, claim_token = NULL, last_error = ?4 \
                             WHERE conversation_id = ?1 AND claim_token = ?5",
                            sql_params!(
                                conversation_id,
                                next_attempts,
                                next_retry_at,
                                err_cut,
                                claim_token,
                            ),
                        )?;
                    } else {
                        // Stale claim_token mismatch: still record attempt & error without
                        // overwriting a newer lease or late-init UPSERT (`RFC-010` §4.1.3).
                        tx.execute(
                            "UPDATE pending_cloud_purges \
                             SET attempts = ?2, last_error = ?3 \
                             WHERE conversation_id = ?1",
                            sql_params!(conversation_id, next_attempts, err_cut),
                        )?;
                    }
                    purges_failed += 1;
                }
            }
            CloudPurgeResult::SkippedDisabled {
                conversation_id,
                claim_token,
            } => {
                tx.execute(
                    "UPDATE pending_cloud_purges \
                     SET next_retry_at = ?2, claim_token = NULL \
                     WHERE conversation_id = ?1 AND claim_token = ?3",
                    sql_params!(
                        conversation_id,
                        now_ms.saturating_add(CLOUD_DISABLED_DEFER_MS),
                        claim_token,
                    ),
                )?;
            }
        }
    }

    let followup_alarm_ms = compute_cloud_followup_alarm_ms(tx, now_ms)?;
    let tenant_cloud_empty = is_tenant_cloud_empty(tx)?;

    Ok(CloudMaintenanceCommitOutcome {
        repairs_completed,
        purges_completed,
        purges_failed,
        alert_purge_conversation_ids,
        followup_alarm_ms,
        tenant_cloud_empty,
    })
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudDisabledDeferOutcome {
    pub folded_initializing: usize,
    pub deferred_repairs: usize,
    pub deferred_purges: usize,
    pub next_alarm_ms: i64,
}

/// Direct `SkippedDisabled` deferral committed in `PikaDO::alarm()` whenever `PIKA_CLOUD_JOBS` is
/// absent or Cloud purge is disabled (`RFC-010` §4.1.3 item 2, P1-08):
///
/// NEVER extends `init_deadline_ms` on `cloud_conversations` (which would re-open an expired
/// activation window!). Instead:
/// 1. FIRST folds all expired `initializing` rows (`init_deadline_ms <= now_ms`) into `deleting`
///    + `deleted_cloud_conversations` + `withdraw_cloud_archive_stream_tx` + `pending_cloud_purges`.
/// 2. THEN pushes all due `repair_deadline_ms` and `pending_cloud_purges.next_retry_at` forward by
///    `+300_000 ms` with `claim_token = NULL`, leaving `attempts` unchanged.
pub fn defer_due_cloud_maintenance_disabled_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    now_ms: i64,
) -> CoreResult<CloudDisabledDeferOutcome> {
    let next_alarm_ms = now_ms.saturating_add(CLOUD_DISABLED_DEFER_MS);
    let expired_init = tx.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE lifecycle_state = 'initializing' AND init_deadline_ms <= ?1 \
             ORDER BY init_deadline_ms ASC, id ASC LIMIT ?2",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(now_ms, MAX_CLOUD_CONVERSATIONS as i64),
        CloudConversationRow::from_row,
    )?;
    let folded_initializing = expired_init.len();
    for row in &expired_init {
        let _ = transition_row_to_deleting_tx(tx, cfg, uid, row, now_ms)?;
    }
    let deferred_repairs = tx.execute(
        "UPDATE cloud_conversations \
         SET repair_deadline_ms = ?2 \
         WHERE lifecycle_state = 'active' AND repair_state = 'pending' AND repair_deadline_ms <= ?1",
        sql_params!(now_ms, next_alarm_ms),
    )?;
    let _ = tx.execute(
        "UPDATE cloud_release_barriers SET deadline_ms = ?2, updated_at = ?1 \
         WHERE mode = 'release' AND deadline_ms IS NOT NULL AND deadline_ms <= ?1",
        sql_params!(now_ms, next_alarm_ms),
    )?;
    let _ = tx.execute(
        "UPDATE cloud_release_barriers SET expires_at_ms = ?2, updated_at = ?1 \
         WHERE mode = 'seal' AND COALESCE(expires_at_ms, created_at + ?3) <= ?1",
        sql_params!(now_ms, next_alarm_ms, CLOUD_OLD_CONV_SEAL_BOUND_MS),
    )?;
    let deferred_purges = tx.execute(
        "UPDATE pending_cloud_purges \
         SET next_retry_at = ?2, claim_token = NULL \
         WHERE next_retry_at <= ?1",
        sql_params!(now_ms, next_alarm_ms),
    )?;
    Ok(CloudDisabledDeferOutcome {
        folded_initializing,
        deferred_repairs,
        deferred_purges,
        next_alarm_ms,
    })
}

/// Split due/future alarm deadline summary (`RFC-010` §4.1.3 item 2: never clamps due timestamps
/// to `now_ms + 1_000`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CloudAlarmDeadlines {
    pub has_due: bool,
    pub next_future_ms: Option<i64>,
}

fn min_future_i64(r: &dyn MetaRead, sql: &str, now_ms: i64) -> Result<Option<i64>> {
    r.query_opt(sql, sql_params!(now_ms))?
        .map(|row| row.get_opt_i64(0))
        .transpose()
        .map(Option::flatten)
}

/// Queries due/future reconciliation times for `mode = 'seal'` barriers, aged from
/// `created_at`/`updated_at` (no `deadline_ms` is written for a seal).
pub fn inspect_cloud_seal_barrier_deadlines(
    r: &dyn MetaRead,
    now_ms: i64,
) -> Result<CloudAlarmDeadlines> {
    let rows = r.query(
        "SELECT b.created_at, b.expires_at_ms FROM cloud_release_barriers b \
         JOIN cloud_conversations c ON c.id = b.conversation_id \
         WHERE b.mode = 'seal' AND c.lifecycle_state = 'active'",
        &[],
    )?;
    let mut has_due = false;
    let mut next_future_ms: Option<i64> = None;
    for row in rows {
        let created_at = row.get_i64(0)?;
        let expires_at_ms = row.get_opt_i64(1)?;
        let due_at = expires_at_ms
            .unwrap_or_else(|| created_at.saturating_add(CLOUD_OLD_CONV_SEAL_BOUND_MS));
        if due_at <= now_ms {
            has_due = true;
        } else {
            next_future_ms = Some(next_future_ms.map_or(due_at, |cur| cur.min(due_at)));
        }
    }
    Ok(CloudAlarmDeadlines {
        has_due,
        next_future_ms,
    })
}

/// Queries split due (`<= now_ms`) and future (`> now_ms`) deadlines across `CloudMaintenance`
/// tables (`cloud_conversations.init_deadline_ms`, `cloud_conversations.repair_deadline_ms`,
/// `cloud_release_barriers.deadline_ms` for release, and `pending_cloud_purges.next_retry_at`).
pub fn inspect_cloud_maintenance_deadlines(
    r: &dyn MetaRead,
    now_ms: i64,
) -> Result<CloudAlarmDeadlines> {
    let has_due = r.exists(
        "SELECT 1 FROM cloud_conversations \
         WHERE lifecycle_state = 'initializing' AND init_deadline_ms <= ?1 LIMIT 1",
        sql_params!(now_ms),
    )? || r.exists(
        "SELECT 1 FROM cloud_conversations \
         WHERE lifecycle_state = 'active' AND repair_state = 'pending' \
           AND repair_deadline_ms <= ?1 \
         LIMIT 1",
        sql_params!(now_ms),
    )? || r.exists(
        "SELECT 1 FROM cloud_release_barriers \
         WHERE mode = 'release' AND deadline_ms IS NOT NULL AND deadline_ms <= ?1 LIMIT 1",
        sql_params!(now_ms),
    )? || r.exists(
        "SELECT 1 FROM pending_cloud_purges WHERE next_retry_at <= ?1 LIMIT 1",
        sql_params!(now_ms),
    )?;

    let f_init = min_future_i64(
        r,
        "SELECT MIN(init_deadline_ms) FROM cloud_conversations \
         WHERE lifecycle_state = 'initializing' AND init_deadline_ms > ?1",
        now_ms,
    )?;
    let f_repair = min_future_i64(
        r,
        "SELECT MIN(repair_deadline_ms) FROM cloud_conversations \
         WHERE lifecycle_state = 'active' AND repair_state = 'pending' \
           AND repair_deadline_ms > ?1",
        now_ms,
    )?;
    let f_barrier = min_future_i64(
        r,
        "SELECT MIN(deadline_ms) FROM cloud_release_barriers \
         WHERE mode = 'release' AND deadline_ms IS NOT NULL AND deadline_ms > ?1",
        now_ms,
    )?;
    let f_purge = min_future_i64(
        r,
        "SELECT MIN(next_retry_at) FROM pending_cloud_purges WHERE next_retry_at > ?1",
        now_ms,
    )?;

    let seal = inspect_cloud_seal_barrier_deadlines(r, now_ms)?;
    let next_future_ms = [f_init, f_repair, f_barrier, f_purge, seal.next_future_ms]
        .into_iter()
        .flatten()
        .min();
    Ok(CloudAlarmDeadlines {
        has_due: has_due || seal.has_due,
        next_future_ms,
    })
}

/// Queries split due (`<= now_ms`) and future (`> now_ms`) deadlines for `cloud_idempotency_keys`
/// (scheduled on `SweepGc`).
pub fn inspect_cloud_idempotency_deadlines(
    r: &dyn MetaRead,
    now_ms: i64,
) -> Result<CloudAlarmDeadlines> {
    let has_due = r.exists(
        "SELECT 1 FROM cloud_idempotency_keys WHERE expires_at <= ?1 LIMIT 1",
        sql_params!(now_ms),
    )?;
    let next_future_ms = min_future_i64(
        r,
        "SELECT MIN(expires_at) FROM cloud_idempotency_keys WHERE expires_at > ?1",
        now_ms,
    )?;
    Ok(CloudAlarmDeadlines {
        has_due,
        next_future_ms,
    })
}

/// Queries split due (`<= now_ms`) and future (`> now_ms`) deadlines across ALL `SweepGc` tables
/// touched by Cloud conversations & archive withdrawals (`cloud_idempotency_keys`,
/// `retired_objects`, `object_intents`) so Cron `/__internal/reconcile-alarm` and post-delete
/// followup alarms keep re-arming until all retired objects and idempotency keys are swept
/// (`Astra P2-04`).
pub fn inspect_cloud_gc_deadlines(r: &dyn MetaRead, now_ms: i64) -> Result<CloudAlarmDeadlines> {
    let idemp = inspect_cloud_idempotency_deadlines(r, now_ms)?;
    let has_due = idemp.has_due
        || r.exists(
            "SELECT 1 FROM retired_objects WHERE delete_after <= ?1 LIMIT 1",
            sql_params!(now_ms),
        )?
        || r.exists(
            "SELECT 1 FROM object_intents WHERE expires_at <= ?1 LIMIT 1",
            sql_params!(now_ms),
        )?
        || r.exists(
            "SELECT 1 FROM cloud_conversations \
             WHERE lifecycle_state = 'released' AND archive_expires_at_ms <= ?1 LIMIT 1",
            sql_params!(now_ms),
        )?;
    let f_retired = min_future_i64(
        r,
        "SELECT MIN(delete_after) FROM retired_objects WHERE delete_after > ?1",
        now_ms,
    )?;
    let f_intent = min_future_i64(
        r,
        "SELECT MIN(expires_at) FROM object_intents WHERE expires_at > ?1",
        now_ms,
    )?;
    let f_released = min_future_i64(
        r,
        "SELECT MIN(archive_expires_at_ms) FROM cloud_conversations \
         WHERE lifecycle_state = 'released' AND archive_expires_at_ms > ?1",
        now_ms,
    )?;
    let next_future_ms = [idemp.next_future_ms, f_retired, f_intent, f_released]
        .into_iter()
        .flatten()
        .min();
    Ok(CloudAlarmDeadlines {
        has_due,
        next_future_ms,
    })
}

/// Per-row retry backoff for a scheduled `release_after_ms` auto-release attempt that found the
/// isolated run busy (`NotIdle` / active waits / pending wakes / ConversationDO busy) (`Astra P1-6`).
pub const CLOUD_SCHEDULED_RELEASE_BUSY_BACKOFF_MS: i64 = 60_000;
/// Short per-row retry backoff after a transient HTTP/transport failure while releasing.
pub const CLOUD_SCHEDULED_RELEASE_TRANSIENT_BACKOFF_MS: i64 = 5_000;

/// PikaDO-side blocker that makes a scheduled auto-release unsafe or futile (`Astra P1-7`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScheduledReleaseBlocker {
    ActiveWaits,
    PendingWakes,
}

impl ScheduledReleaseBlocker {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ActiveWaits => "active_waits",
            Self::PendingWakes => "pending_wakes",
        }
    }
}

/// SQL predicate true iff no PikaDO-side active wait or pending Cloud Agent wake references
/// this `cloud_conversations` row (active turns/tools are owned by `ConversationDO`).
const SCHEDULED_RELEASE_UNBLOCKED_SQL: &str =
    "NOT EXISTS (SELECT 1 FROM waits w \
        WHERE w.conversation_id = cloud_conversations.id \
          AND w.state IN ('active', 'waking_event', 'waking_deadline')) \
     AND NOT EXISTS (SELECT 1 FROM cloud_agent_inbox i \
        WHERE i.conversation_id = cloud_conversations.id \
          AND i.wake_status IN ('pending', 'wake_in_flight'))";

/// True when `conv_id` has a pending/wake-in-flight `cloud_agent_inbox` wake (`Astra P1-7`).
pub fn has_pending_wakes_or_active_ops_for_conv(r: &dyn MetaRead, conv_id: &str) -> Result<bool> {
    r.exists(
        "SELECT 1 FROM cloud_agent_inbox \
         WHERE conversation_id = ?1 AND wake_status IN ('pending', 'wake_in_flight') LIMIT 1",
        sql_params!(conv_id),
    )
}

/// Returns the first PikaDO-side blocker for a scheduled auto-release of `conv_id`, if any.
pub fn scheduled_release_blocker(
    r: &dyn MetaRead,
    conv_id: &str,
) -> Result<Option<ScheduledReleaseBlocker>> {
    if super::bots::has_active_or_waking_waits_for_conv(r, conv_id)? {
        return Ok(Some(ScheduledReleaseBlocker::ActiveWaits));
    }
    if r.exists(
        "SELECT 1 FROM cloud_agent_inbox \
         WHERE conversation_id = ?1 AND wake_status IN ('pending', 'wake_in_flight') LIMIT 1",
        sql_params!(conv_id),
    )? {
        return Ok(Some(ScheduledReleaseBlocker::PendingWakes));
    }
    Ok(None)
}

/// Records the per-row backoff timestamp after a scheduled auto-release attempt that did not
/// release (`NotIdle` / `Blocked` / `Transient`) (`Astra P1-6`). The due query skips the row until
/// `release_next_attempt_at <= now_ms`, so a busy run never hot-loops the alarm every tick.
pub fn record_scheduled_release_attempt_tx(
    tx: &mut dyn MetaTx,
    conv_id: &str,
    next_attempt_at: i64,
    now_ms: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE cloud_conversations \
         SET release_next_attempt_at = ?2, updated_at = ?3 \
         WHERE id = ?1 AND lifecycle_state = 'active' AND owner_kind = 'bot_automated'",
        sql_params!(conv_id, next_attempt_at, now_ms),
    )? > 0)
}

/// Lists due scheduled-release candidates (`RFC-016` §4.2): `'active'` isolated
/// `bot_automated` conversations whose `release_after_ms <= now_ms` and whose per-row backoff
/// (`release_next_attempt_at`) has elapsed, oldest first. Rows currently guarded by an active or
/// waking wait or a pending Cloud Agent wake are excluded (`Astra P1-7`); active turn/tool state
/// is enforced authoritatively inside `ConversationDO` on the scheduled freeze call.
pub fn list_due_scheduled_release_conversations(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<CloudConversationRow>> {
    let fetch_lim = i64::try_from(limit.max(1)).unwrap_or(i64::MAX);
    r.query_map(
        &format!(
            "SELECT {} FROM {} INDEXED BY idx_cloud_conversations_release_after \
             WHERE lifecycle_state = 'active' AND owner_kind = 'bot_automated' \
               AND release_after_ms IS NOT NULL AND release_after_ms <= ?1 \
               AND (release_next_attempt_at IS NULL OR release_next_attempt_at <= ?1) \
               AND {} \
             ORDER BY release_after_ms ASC, id ASC LIMIT ?2",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
            SCHEDULED_RELEASE_UNBLOCKED_SQL,
        ),
        sql_params!(now_ms, fetch_lim),
        CloudConversationRow::from_row,
    )
}

/// Earliest future time an `'active'` `bot_automated` conversation needs scheduled-release
/// attention, for alarm arming: the next future `release_after_ms`, a due row's future
/// `release_next_attempt_at` backoff, or a bounded retry when a due row is currently guarded by
/// active waits/pending wakes (`Astra P1-6` / `P1-7`). `None` when nothing is pending.
pub fn earliest_pending_release_after_ms(r: &dyn MetaRead, now_ms: i64) -> Result<Option<i64>> {
    let future_release = min_future_i64(
        r,
        "SELECT MIN(release_after_ms) FROM cloud_conversations \
         WHERE lifecycle_state = 'active' AND owner_kind = 'bot_automated' \
           AND release_after_ms IS NOT NULL AND release_after_ms > ?1",
        now_ms,
    )?;
    let retry_backoff = r
        .query_opt(
            "SELECT MIN(release_next_attempt_at) FROM cloud_conversations \
             WHERE lifecycle_state = 'active' AND owner_kind = 'bot_automated' \
               AND release_after_ms IS NOT NULL AND release_after_ms <= ?1 \
               AND release_next_attempt_at IS NOT NULL AND release_next_attempt_at > ?1",
            sql_params!(now_ms),
        )?
        .map(|row| row.get_opt_i64(0))
        .transpose()?
        .flatten();
    let blocked_due = r.exists(
        &format!(
            "SELECT 1 FROM cloud_conversations INDEXED BY idx_cloud_conversations_release_after \
             WHERE lifecycle_state = 'active' AND owner_kind = 'bot_automated' \
               AND release_after_ms IS NOT NULL AND release_after_ms <= ?1 \
               AND (release_next_attempt_at IS NULL OR release_next_attempt_at <= ?1) \
               AND NOT ({SCHEDULED_RELEASE_UNBLOCKED_SQL}) \
             LIMIT 1"
        ),
        sql_params!(now_ms),
    )?;
    let blocked_retry = blocked_due.then_some(now_ms.saturating_add(CLOUD_SCHEDULED_RELEASE_BUSY_BACKOFF_MS));
    Ok([future_release, retry_backoff, blocked_retry]
        .into_iter()
        .flatten()
        .min())
}

/// Computes `followup_alarm_ms` after a `CloudMaintenance` / delete / activation transaction
/// (`RFC-010` §4.1.3, `Astra P2-04`): covers remaining due work (`now_ms + 5_000`) and
/// `MIN(future deadlines)` across BOTH `CloudMaintenance` and `SweepGc` cloud GC tables
/// and the earliest pending scheduled `release_after_ms` (`RFC-016` §4.2).
pub fn compute_cloud_followup_alarm_ms(r: &dyn MetaRead, now_ms: i64) -> Result<Option<i64>> {
    let maint = inspect_cloud_maintenance_deadlines(r, now_ms)?;
    let gc = inspect_cloud_gc_deadlines(r, now_ms)?;
    let release_next = earliest_pending_release_after_ms(r, now_ms)?;
    let has_due_release = !list_due_scheduled_release_conversations(r, now_ms, 1)?.is_empty();
    let mut next = [maint.next_future_ms, gc.next_future_ms, release_next]
        .into_iter()
        .flatten()
        .min();
    if maint.has_due || gc.has_due || has_due_release {
        let due_retry = now_ms.saturating_add(CLOUD_MAINT_FOLLOWUP_DUE_MS);
        next = Some(next.map_or(due_retry, |f| f.min(due_retry)));
    }
    Ok(next)
}

// ============================================================================
// Permanent `cloud_memory_saves` Dedup, Hourly Rate, & Archival Cap
// ============================================================================

pub fn get_cloud_memory_save(
    r: &dyn MetaRead,
    conversation_id: &str,
    task_id: &str,
) -> Result<Option<CloudMemorySaveRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE conversation_id = ?1 AND task_id = ?2",
            CloudMemorySaveRow::COLS,
            CloudMemorySaveRow::TABLE,
        ),
        sql_params!(conversation_id, task_id),
        CloudMemorySaveRow::from_row,
    )
}

pub fn insert_cloud_memory_save(tx: &mut dyn MetaTx, row: &CloudMemorySaveRow) -> Result<()> {
    row.insert(tx)
}

/// Counts cloud memory saves created by `conversation_id` at `created_at >= since_ms`
/// (e.g., `since_ms = now_ms - CLOUD_MEMORY_RATE_WINDOW_MS` for the `<= 10/hr` rate cap).
pub fn count_cloud_memory_saves_since(
    r: &dyn MetaRead,
    conversation_id: &str,
    since_ms: i64,
) -> Result<i64> {
    r.query_count(
        "SELECT COUNT(*) FROM cloud_memory_saves \
         WHERE conversation_id = ?1 AND created_at >= ?2",
        sql_params!(conversation_id, since_ms),
    )
}

/// Counts live cloud-origin archival memory notes by joining `cloud_memory_saves.note_id` against
/// `memory_notes` (`deleted_at IS NULL AND tier = 'archival'`), remaining immune to owner edits
/// overwriting `memory_notes.provenance` or `memory_notes.node_id` (`RFC-010` §4.3.3).
pub fn count_live_cloud_archival_notes(r: &dyn MetaRead) -> Result<usize> {
    let n = r.query_count(
        "SELECT COUNT(*) \
         FROM cloud_memory_saves cms \
         JOIN memory_notes mn ON mn.id = cms.note_id \
         WHERE mn.deleted_at IS NULL AND mn.tier = 'archival'",
        &[],
    )?;
    Ok(usize::try_from(n).unwrap_or(0))
}

// ============================================================================
// Bounded Sweep of Expired `cloud_idempotency_keys`
// ============================================================================

/// Deletes up to `limit` expired `cloud_idempotency_keys` (`expires_at <= now_ms`) and reports
/// `has_more` (`RFC-010` §4.1.3 item 4, default `CLOUD_IDEMPOTENCY_SWEEP_LIMIT = 128`).
pub fn sweep_expired_cloud_idempotency_keys(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    limit: usize,
) -> Result<BoundedSweepResult> {
    let lim = limit.max(1);
    let fetch_lim = i64::try_from(lim.saturating_add(1)).unwrap_or(i64::MAX);
    let rows = tx.query(
        "SELECT scope, key FROM cloud_idempotency_keys \
         WHERE expires_at <= ?1 \
         ORDER BY expires_at ASC, scope ASC, key ASC \
         LIMIT ?2",
        sql_params!(now_ms, fetch_lim),
    )?;
    let has_more = rows.len() > lim;
    let take_n = rows.len().min(lim);
    let mut pairs: Vec<(String, String)> = Vec::with_capacity(take_n);
    for row in rows.into_iter().take(take_n) {
        pairs.push((row.get_str(0)?.to_owned(), row.get_str(1)?.to_owned()));
    }

    let mut deleted = 0usize;
    for chunk in chunk_params(&pairs, 0, 2) {
        let mut conds = Vec::with_capacity(chunk.len());
        let mut params = Vec::with_capacity(chunk.len() * 2);
        for (i, (scope, key)) in chunk.iter().enumerate() {
            let p1 = i * 2 + 1;
            let p2 = p1 + 1;
            conds.push(format!("(scope = ?{p1} AND key = ?{p2})"));
            params.push(SqlVal::Text(scope.clone()));
            params.push(SqlVal::Text(key.clone()));
        }
        assert_bind_limit(&params)?;
        let sql = format!(
            "DELETE FROM cloud_idempotency_keys WHERE {}",
            conds.join(" OR ")
        );
        deleted += tx.execute(&sql, &params)?;
    }

    Ok(BoundedSweepResult {
        count: deleted,
        has_more,
    })
}
