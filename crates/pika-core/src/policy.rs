//! RFC-014 Lightweight Cloud Policy Engine (`0.11.0` Lightweight IAM v1).
//!
//! Single-evaluation, `wasm32`-clean, zero-DSL Rust permission engine evaluated once in Cloud
//! `PikaDO`. Replaces custom JSON policy DSLs, wildcard/regex/glob matchers, and duplicate
//! TypeScript/Node evaluators with:
//!
//! 1. Two constant Rust tables (`PRESET_TABLE` for 3 Bot presets × `TRIGGER_TABLE` for 7 trigger
//!    kinds) combined via the lattice meet (`Deny < Ask < Allow`).
//! 2. Explicit Rust code scope checks (`this doc`, `this room`, `own conversation`, `this project`,
//!    no Bot DMs, and Agent controller/trust/project ownership).
//! 3. Strict `NodeDomain`-only enforcement of `$PIKA_NODE_HOME/config.json` `cloudControl.mode`
//!    (`off | propose-only | full`) that never leaks onto `CloudDomain` capabilities.
//! 4. Complete runtime tool-to-capability mapping (`RFC-014` §7), conversation-level tool effect
//!    resolution for `ConversationDO`, and 4 concrete node bounds for `pika-node`.
//! 5. Multi-project Bot memory visibility (`bot_projects ∩ projectId? ∩ trustClass`), save-time
//!    `SOUL.md` `8 KiB` cap, and fixed `4,096`-token prompt budget accounting (`RFC-014` §4.1).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::CoreError;

/// Canonical principal URN for the root human owner (`DOMAIN.md` §1).
pub const HUMAN_OWNER_URN: &str = "actor:human:owner";

/// Canonical principal URN prefix for delegated Cloud Bots (`DOMAIN.md` §1).
pub const BOT_URN_PREFIX: &str = "actor:bot:";

/// Canonical memory scope key for private owner memory (`DOMAIN.md` §4.3).
pub const USER_MEMORY_SCOPE: &str = "user";

/// Save-time UTF-8 byte ceiling for `SOUL.md` (`RFC-014` §4.1, `400 soul_too_large`).
pub const SOUL_MD_MAX_BYTES: usize = 8_192;

/// Fixed conservative persona & memory system-prompt token budget reserve (`RFC-014` §4.1,
/// `RFC-010` P1-02).
pub const PROMPT_BUDGET_RESERVE_TOKENS: usize = 4_096;

/// Separate estimated-token ceiling for selected Bot first-turn tool schemas
/// (`workers/pika-conv/src/types.ts` `BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS`).
pub const BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS: usize = 12_288;

/// Conservative bytes-per-token divisor (`ceil(utf8_bytes / 3)`), matching
/// `workers/pika-conv/src/admission.ts`.
pub const CONSERVATIVE_BYTES_PER_TOKEN: usize = 3;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// Structured error returned by the RFC-014 policy engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum PolicyError {
    SoulTooLarge {
        actual_bytes: usize,
        max_bytes: usize,
    },
    PromptBudgetExceeded {
        mandatory_tokens: usize,
        budget_tokens: usize,
        mandatory_bytes: usize,
    },
    UndeclaredToolPermission {
        tool_name: String,
    },
    NodeCloudControlOff,
    NodeExecutionDenied {
        reason: String,
    },
    InvalidPrincipalUrn {
        urn: String,
    },
    InvalidActor {
        message: String,
    },
    InvalidAdmissionTrigger {
        message: String,
    },
    TrustClassMismatch {
        conversation: TrustClass,
        admission: TrustClass,
    },
    ProjectMismatch {
        conversation: Option<String>,
        admission: Option<String>,
    },
    TriggerTrustMismatch {
        trigger_kind: TriggerKind,
        trust_class: TrustClass,
    },
    UnsupportedWaitKind {
        kind: String,
    },
    BotDmRefused,
    Denied {
        reason: String,
    },
}

impl PolicyError {
    /// Stable machine-readable error code matching RFC-014 / RFC-015 / RFC-016 wire errors.
    pub const fn code(&self) -> &'static str {
        match self {
            Self::SoulTooLarge { .. } => "soul_too_large",
            Self::PromptBudgetExceeded { .. } => "prompt_budget_exceeded",
            Self::UndeclaredToolPermission { .. } => "undeclared_tool_permission",
            Self::NodeCloudControlOff => "node_cloud_control_off",
            Self::NodeExecutionDenied { .. } => "node_execution_denied",
            Self::InvalidPrincipalUrn { .. } => "invalid_principal_urn",
            Self::InvalidActor { .. } => "invalid_actor",
            Self::InvalidAdmissionTrigger { .. } => "invalid_admission_trigger",
            Self::TrustClassMismatch { .. } => "trust_class_mismatch",
            Self::ProjectMismatch { .. } => "project_mismatch",
            Self::TriggerTrustMismatch { .. } => "trigger_trust_mismatch",
            Self::UnsupportedWaitKind { .. } => "unsupported_wait_kind",
            Self::BotDmRefused => "bot_dm_refused_use_room",
            Self::Denied { .. } => "policy_denied",
        }
    }
}

impl fmt::Display for PolicyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SoulTooLarge {
                actual_bytes,
                max_bytes,
            } => write!(
                f,
                "soul_too_large: SOUL.md is {actual_bytes} UTF-8 bytes (max {max_bytes})"
            ),
            Self::PromptBudgetExceeded {
                mandatory_tokens,
                budget_tokens,
                mandatory_bytes,
            } => write!(
                f,
                "prompt_budget_exceeded: mandatory prompt is {mandatory_tokens} estimated tokens ({mandatory_bytes} bytes), exceeding {budget_tokens}-token reserve"
            ),
            Self::UndeclaredToolPermission { tool_name } => {
                write!(f, "undeclared_tool_permission: {tool_name}")
            }
            Self::NodeCloudControlOff => {
                write!(f, "node_cloud_control_off: cloud control is disabled on target node")
            }
            Self::NodeExecutionDenied { reason } => {
                write!(f, "node_execution_denied: {reason}")
            }
            Self::InvalidPrincipalUrn { urn } => {
                write!(f, "invalid_principal_urn: {urn:?}")
            }
            Self::InvalidActor { message } => write!(f, "invalid_actor: {message}"),
            Self::InvalidAdmissionTrigger { message } => {
                write!(f, "invalid_admission_trigger: {message}")
            }
            Self::TrustClassMismatch {
                conversation,
                admission,
            } => write!(
                f,
                "trust_class_mismatch: conversation is {}, admission is {}",
                conversation.as_str(),
                admission.as_str()
            ),
            Self::ProjectMismatch {
                conversation,
                admission,
            } => write!(
                f,
                "project_mismatch: conversation is {conversation:?}, admission is {admission:?}"
            ),
            Self::TriggerTrustMismatch {
                trigger_kind,
                trust_class,
            } => write!(
                f,
                "trigger_trust_mismatch: trigger {} requires {}, got {}",
                trigger_kind.as_str(),
                trigger_kind.expected_trust_class().as_str(),
                trust_class.as_str()
            ),
            Self::UnsupportedWaitKind { kind } => {
                write!(f, "unsupported_wait_kind: {kind:?} (only timer | node_online permitted)")
            }
            Self::BotDmRefused => {
                write!(f, "bot_dm_refused_use_room: direct messages to Bots are refused in 0.11.0; coordinate via #room")
            }
            Self::Denied { reason } => write!(f, "policy_denied: {reason}"),
        }
    }
}

impl std::error::Error for PolicyError {}

impl From<PolicyError> for CoreError {
    fn from(err: PolicyError) -> Self {
        match err {
            PolicyError::SoulTooLarge { .. }
            | PolicyError::PromptBudgetExceeded { .. }
            | PolicyError::InvalidPrincipalUrn { .. }
            | PolicyError::InvalidActor { .. }
            | PolicyError::InvalidAdmissionTrigger { .. }
            | PolicyError::UnsupportedWaitKind { .. } => Self::BadRequest(err.to_string()),
            PolicyError::UndeclaredToolPermission { .. }
            | PolicyError::NodeCloudControlOff
            | PolicyError::NodeExecutionDenied { .. }
            | PolicyError::TrustClassMismatch { .. }
            | PolicyError::ProjectMismatch { .. }
            | PolicyError::TriggerTrustMismatch { .. }
            | PolicyError::BotDmRefused
            | PolicyError::Denied { .. } => Self::Forbidden(err.to_string()),
        }
    }
}

// ---------------------------------------------------------------------------
// Core Types (RFC-014 §§2–3)
// ---------------------------------------------------------------------------

/// Core domain Actor (`DOMAIN.md` §1, `RFC-014` §2.1).
///
/// Serializes on the wire as:
/// - `{"kind":"human","id":"owner"}`
/// - `{"kind":"bot","id":"<botId>"}`
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Actor {
    Human,
    Bot { id: String },
}

#[derive(Serialize, Deserialize)]
struct WireActor<'a> {
    kind: &'a str,
    id: &'a str,
}

#[derive(Deserialize)]
struct WireActorOwned {
    kind: String,
    #[serde(default)]
    id: Option<String>,
}

impl Serialize for Actor {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let wire = match self {
            Self::Human => WireActor {
                kind: "human",
                id: "owner",
            },
            Self::Bot { id } => WireActor { kind: "bot", id },
        };
        wire.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Actor {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = WireActorOwned::deserialize(deserializer)?;
        match wire.kind.as_str() {
            "human" => match wire.id.as_deref() {
                None | Some("owner") => Ok(Self::Human),
                Some(other) => Err(serde::de::Error::custom(format!(
                    "human actor id must be \"owner\", got {other:?}"
                ))),
            },
            "bot" => {
                let id = wire.id.unwrap_or_default();
                if !is_valid_bot_id(&id) {
                    return Err(serde::de::Error::custom(format!("invalid bot id: {id:?}")));
                }
                Ok(Self::Bot { id })
            }
            other => Err(serde::de::Error::custom(format!(
                "unknown actor kind: {other:?}"
            ))),
        }
    }
}

fn is_valid_bot_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\' | ':'))
}

impl Actor {
    pub const fn human() -> Self {
        Self::Human
    }

    pub fn bot(id: impl Into<String>) -> Self {
        Self::Bot { id: id.into() }
    }

    pub const fn is_human(&self) -> bool {
        matches!(self, Self::Human)
    }

    pub const fn is_bot(&self) -> bool {
        matches!(self, Self::Bot { .. })
    }

    pub fn bot_id(&self) -> Option<&str> {
        match self {
            Self::Human => None,
            Self::Bot { id } => Some(id.as_str()),
        }
    }

    /// Formats this Actor into its canonical `PrincipalUrn`.
    pub fn urn(&self) -> PrincipalUrn {
        PrincipalUrn::from_actor(self)
    }

    /// Parses an `Actor` from a canonical `PrincipalUrn` string (`"actor:human:owner"` or
    /// `"actor:bot:<id>"`).
    pub fn from_urn(urn: &str) -> Result<Self, PolicyError> {
        PrincipalUrn::parse(urn)?.to_actor()
    }
}

impl fmt::Display for Actor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Human => f.write_str(HUMAN_OWNER_URN),
            Self::Bot { id } => write!(f, "{BOT_URN_PREFIX}{id}"),
        }
    }
}

/// Canonical principal URN (`"actor:human:owner"` | `"actor:bot:<id>"`, `RFC-014` §2.1).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(transparent)]
pub struct PrincipalUrn(String);

impl<'de> Deserialize<'de> for PrincipalUrn {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).map_err(serde::de::Error::custom)
    }
}

impl PrincipalUrn {
    pub fn human_owner() -> Self {
        Self(HUMAN_OWNER_URN.to_owned())
    }

    pub fn bot(id: &str) -> Result<Self, PolicyError> {
        if !is_valid_bot_id(id) {
            return Err(PolicyError::InvalidActor {
                message: format!("invalid bot id: {id:?}"),
            });
        }
        Ok(Self(format!("{BOT_URN_PREFIX}{id}")))
    }

    pub fn from_actor(actor: &Actor) -> Self {
        match actor {
            Actor::Human => Self::human_owner(),
            Actor::Bot { id } => Self(format!("{BOT_URN_PREFIX}{id}")),
        }
    }

    pub fn parse(urn: &str) -> Result<Self, PolicyError> {
        if urn == HUMAN_OWNER_URN {
            return Ok(Self::human_owner());
        }
        if let Some(bot_id) = urn.strip_prefix(BOT_URN_PREFIX)
            && is_valid_bot_id(bot_id)
        {
            return Ok(Self(urn.to_owned()));
        }
        Err(PolicyError::InvalidPrincipalUrn {
            urn: urn.to_owned(),
        })
    }

    pub fn to_actor(&self) -> Result<Actor, PolicyError> {
        if self.0 == HUMAN_OWNER_URN {
            return Ok(Actor::Human);
        }
        if let Some(bot_id) = self.0.strip_prefix(BOT_URN_PREFIX)
            && is_valid_bot_id(bot_id)
        {
            return Ok(Actor::Bot {
                id: bot_id.to_owned(),
            });
        }
        Err(PolicyError::InvalidPrincipalUrn {
            urn: self.0.clone(),
        })
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl From<&Actor> for PrincipalUrn {
    fn from(actor: &Actor) -> Self {
        Self::from_actor(actor)
    }
}

impl fmt::Display for PrincipalUrn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Originating execution channel (`RFC-014` §2.1).
///
/// Only `ExecutionOrigin::E2eClient` holds direct interactive E2E node authority; attribution to
/// `Actor::Human` on any other origin remains bounded by Cloud policy and `Node Local Ceiling`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionOrigin {
    E2eClient,
    CloudOwnerHttp,
    CloudConvDo,
    CloudBot,
    RelayRoom,
    DocBatch,
    Webhook,
    Schedule,
}

impl ExecutionOrigin {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::E2eClient => "e2e_client",
            Self::CloudOwnerHttp => "cloud_owner_http",
            Self::CloudConvDo => "cloud_conv_do",
            Self::CloudBot => "cloud_bot",
            Self::RelayRoom => "relay_room",
            Self::DocBatch => "doc_batch",
            Self::Webhook => "webhook",
            Self::Schedule => "schedule",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "e2e_client" => Some(Self::E2eClient),
            "cloud_owner_http" => Some(Self::CloudOwnerHttp),
            "cloud_conv_do" => Some(Self::CloudConvDo),
            "cloud_bot" => Some(Self::CloudBot),
            "relay_room" => Some(Self::RelayRoom),
            "doc_batch" => Some(Self::DocBatch),
            "webhook" => Some(Self::Webhook),
            "schedule" => Some(Self::Schedule),
            _ => None,
        }
    }

    pub const fn is_direct_e2e(self) -> bool {
        matches!(self, Self::E2eClient)
    }

    pub const fn is_cloud_origin(self) -> bool {
        !self.is_direct_e2e()
    }
}

/// Immutable Conversation trust classification (`RFC-014` §2.1–§2.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrustClass {
    OwnerTrusted,
    UntrustedExternal,
}

impl TrustClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OwnerTrusted => "owner_trusted",
            Self::UntrustedExternal => "untrusted_external",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "owner_trusted" => Some(Self::OwnerTrusted),
            "untrusted_external" => Some(Self::UntrustedExternal),
            _ => None,
        }
    }

    pub const fn is_trusted(self) -> bool {
        matches!(self, Self::OwnerTrusted)
    }

    pub const fn is_untrusted(self) -> bool {
        matches!(self, Self::UntrustedExternal)
    }

    /// Lattice meet on trust classes: `UntrustedExternal` dominates `OwnerTrusted`.
    pub const fn stricter(self, other: Self) -> Self {
        match (self, other) {
            (Self::UntrustedExternal, _) | (_, Self::UntrustedExternal) => Self::UntrustedExternal,
            (Self::OwnerTrusted, Self::OwnerTrusted) => Self::OwnerTrusted,
        }
    }
}

/// Typed admission kind entering `ConversationDO` (`RFC-014` §2.1–§2.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdmissionKind {
    UserChat,
    AgentEvent,
    RoomMention,
    DocBatch,
    Webhook,
    Schedule,
    ApprovalResult,
    WaitFired,
}

impl AdmissionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UserChat => "user_chat",
            Self::AgentEvent => "agent_event",
            Self::RoomMention => "room_mention",
            Self::DocBatch => "doc_batch",
            Self::Webhook => "webhook",
            Self::Schedule => "schedule",
            Self::ApprovalResult => "approval_result",
            Self::WaitFired => "wait_fired",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "user_chat" => Some(Self::UserChat),
            "agent_event" => Some(Self::AgentEvent),
            "room_mention" => Some(Self::RoomMention),
            "doc_batch" => Some(Self::DocBatch),
            "webhook" => Some(Self::Webhook),
            "schedule" => Some(Self::Schedule),
            "approval_result" => Some(Self::ApprovalResult),
            "wait_fired" => Some(Self::WaitFired),
            _ => None,
        }
    }

    /// Continuation admissions inherit the exact frozen `(TriggerKind, TrustClass)` of the
    /// originating `Conversation` without escalating (`RFC-014` §2.1).
    pub const fn is_continuation(self) -> bool {
        matches!(
            self,
            Self::AgentEvent | Self::ApprovalResult | Self::WaitFired
        )
    }

    /// Only `user_chat` bumps `userTakeoverEpoch` (`RFC-014` §2.2).
    pub const fn bumps_user_takeover_epoch(self) -> bool {
        matches!(self, Self::UserChat)
    }
}

/// Sender classification for `#room` mentions under single-owner Bot-to-Bot trust inheritance
/// (`DOMAIN.md` §1, `RFC-014` §2.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RoomMentionSender {
    /// Tenant root human owner (`actor:human:owner`).
    HumanOwner,
    /// One of the tenant's own Bots or Agents, inheriting its authoritative `trust_class`.
    OwnBotOrAgent { trust_class: TrustClass },
    /// Untrusted or external peer.
    ExternalPeer,
}

/// Closed 7-variant trigger ceiling enum (`RFC-014` §2.1, §3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[repr(usize)]
pub enum TriggerKind {
    OwnerChat = 0,
    OwnerDocBatch = 1,
    OwnerSchedule = 2,
    LookAround = 3,
    RoomMentionOwner = 4,
    RoomMentionNonOwner = 5,
    ExternalWebhook = 6,
}

/// All 7 `TriggerKind` variants in canonical table-row order.
pub const ALL_TRIGGER_KINDS: [TriggerKind; TriggerKind::COUNT] = [
    TriggerKind::OwnerChat,
    TriggerKind::OwnerDocBatch,
    TriggerKind::OwnerSchedule,
    TriggerKind::LookAround,
    TriggerKind::RoomMentionOwner,
    TriggerKind::RoomMentionNonOwner,
    TriggerKind::ExternalWebhook,
];

impl TriggerKind {
    pub const COUNT: usize = 7;

    pub const fn index(self) -> usize {
        self as usize
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OwnerChat => "owner_chat",
            Self::OwnerDocBatch => "owner_doc_batch",
            Self::OwnerSchedule => "owner_schedule",
            Self::LookAround => "look_around",
            Self::RoomMentionOwner => "room_mention_owner",
            Self::RoomMentionNonOwner => "room_mention_non_owner",
            Self::ExternalWebhook => "external_webhook",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "owner_chat" => Some(Self::OwnerChat),
            "owner_doc_batch" => Some(Self::OwnerDocBatch),
            "owner_schedule" => Some(Self::OwnerSchedule),
            "look_around" => Some(Self::LookAround),
            "room_mention_owner" => Some(Self::RoomMentionOwner),
            "room_mention_non_owner" => Some(Self::RoomMentionNonOwner),
            "external_webhook" => Some(Self::ExternalWebhook),
            _ => None,
        }
    }

    /// Authoritative `TrustClass` bound to this `TriggerKind`.
    pub const fn expected_trust_class(self) -> TrustClass {
        match self {
            Self::OwnerChat
            | Self::OwnerDocBatch
            | Self::OwnerSchedule
            | Self::LookAround
            | Self::RoomMentionOwner => TrustClass::OwnerTrusted,
            Self::RoomMentionNonOwner | Self::ExternalWebhook => TrustClass::UntrustedExternal,
        }
    }

    /// Closed mapping for `#room` mentions with single-owner Bot-to-Bot trust inheritance:
    /// - `HumanOwner` or own `owner_trusted` Bot/Agent -> `(RoomMentionOwner, OwnerTrusted)`
    /// - `untrusted_external` Bot/Agent or external peer -> `(RoomMentionNonOwner, UntrustedExternal)`
    pub const fn from_room_mention(sender: &RoomMentionSender) -> (Self, TrustClass) {
        match sender {
            RoomMentionSender::HumanOwner
            | RoomMentionSender::OwnBotOrAgent {
                trust_class: TrustClass::OwnerTrusted,
            } => (Self::RoomMentionOwner, TrustClass::OwnerTrusted),
            RoomMentionSender::OwnBotOrAgent {
                trust_class: TrustClass::UntrustedExternal,
            }
            | RoomMentionSender::ExternalPeer => {
                (Self::RoomMentionNonOwner, TrustClass::UntrustedExternal)
            }
        }
    }

    /// Closed mapping for scheduled automations (`owner_schedule` vs `look_around`).
    pub const fn from_schedule(is_look_around: bool) -> (Self, TrustClass) {
        if is_look_around {
            (Self::LookAround, TrustClass::OwnerTrusted)
        } else {
            (Self::OwnerSchedule, TrustClass::OwnerTrusted)
        }
    }

    /// Closed mapping for continuation admissions (`agent_event`, `approval_result`, `wait_fired`).
    /// Strictly inherits the originating `(TriggerKind, TrustClass)` without escalating.
    pub fn from_continuation(
        admission_kind: AdmissionKind,
        originating_trigger: Self,
        originating_trust: TrustClass,
    ) -> Result<(Self, TrustClass), PolicyError> {
        if !admission_kind.is_continuation() {
            return Err(PolicyError::InvalidAdmissionTrigger {
                message: format!(
                    "admission kind {} is not a continuation admission",
                    admission_kind.as_str()
                ),
            });
        }
        if originating_trigger.expected_trust_class() != originating_trust {
            return Err(PolicyError::TriggerTrustMismatch {
                trigger_kind: originating_trigger,
                trust_class: originating_trust,
            });
        }
        Ok((originating_trigger, originating_trust))
    }
}

/// Closed `AdmissionKind` -> `(TriggerKind, TrustClass)` mapping helper (`RFC-014` §2.1).
pub fn resolve_admission_trigger(
    kind: AdmissionKind,
    room_sender: Option<&RoomMentionSender>,
    is_look_around: bool,
    originating: Option<(TriggerKind, TrustClass)>,
) -> Result<(TriggerKind, TrustClass), PolicyError> {
    match kind {
        AdmissionKind::UserChat => Ok((TriggerKind::OwnerChat, TrustClass::OwnerTrusted)),
        AdmissionKind::DocBatch => Ok((TriggerKind::OwnerDocBatch, TrustClass::OwnerTrusted)),
        AdmissionKind::Schedule => Ok(TriggerKind::from_schedule(is_look_around)),
        AdmissionKind::Webhook => Ok((TriggerKind::ExternalWebhook, TrustClass::UntrustedExternal)),
        AdmissionKind::RoomMention => {
            let sender = room_sender.ok_or_else(|| PolicyError::InvalidAdmissionTrigger {
                message: "room_mention admission requires room_sender".to_owned(),
            })?;
            Ok(TriggerKind::from_room_mention(sender))
        }
        AdmissionKind::AgentEvent | AdmissionKind::ApprovalResult | AdmissionKind::WaitFired => {
            let (orig_trigger, orig_trust) =
                originating.ok_or_else(|| PolicyError::InvalidAdmissionTrigger {
                    message: format!(
                        "continuation admission {} requires originating (TriggerKind, TrustClass)",
                        kind.as_str()
                    ),
                })?;
            TriggerKind::from_continuation(kind, orig_trigger, orig_trust)
        }
    }
}

/// Validates immutable `Conversation` invariants before admitting an event (`RFC-014` §2.2).
pub fn validate_conversation_admission(
    conv_trust: TrustClass,
    conv_project_id: Option<&str>,
    admit_trust: TrustClass,
    admit_project_id: Option<&str>,
    admit_trigger: TriggerKind,
) -> Result<(), PolicyError> {
    if admit_trust != conv_trust {
        return Err(PolicyError::TrustClassMismatch {
            conversation: conv_trust,
            admission: admit_trust,
        });
    }
    if admit_project_id != conv_project_id {
        return Err(PolicyError::ProjectMismatch {
            conversation: conv_project_id.map(str::to_owned),
            admission: admit_project_id.map(str::to_owned),
        });
    }
    if admit_trigger.expected_trust_class() != admit_trust {
        return Err(PolicyError::TriggerTrustMismatch {
            trigger_kind: admit_trigger,
            trust_class: admit_trust,
        });
    }
    Ok(())
}

/// Same-trust admissions with different `TriggerKind` ceilings NEVER coalesce into one model turn
/// (`RFC-014` §2.1).
pub const fn can_coalesce_admissions(
    a_trust: TrustClass,
    a_trigger: TriggerKind,
    b_trust: TrustClass,
    b_trigger: TriggerKind,
) -> bool {
    (a_trust as u8) == (b_trust as u8) && (a_trigger as usize) == (b_trigger as usize)
}

/// Bot capability preset (`RFC-014` §3.2). Default is `BotPreset::Proposer`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[repr(usize)]
pub enum BotPreset {
    Reader = 0,
    #[default]
    Proposer = 1,
    Operator = 2,
}

/// All 3 `BotPreset` variants in monotone order (`Reader <= Proposer <= Operator`).
pub const ALL_BOT_PRESETS: [BotPreset; BotPreset::COUNT] = [
    BotPreset::Reader,
    BotPreset::Proposer,
    BotPreset::Operator,
];

impl BotPreset {
    pub const COUNT: usize = 3;

    pub const fn index(self) -> usize {
        self as usize
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Reader => "reader",
            Self::Proposer => "proposer",
            Self::Operator => "operator",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "reader" => Some(Self::Reader),
            "proposer" => Some(Self::Proposer),
            "operator" => Some(Self::Operator),
            _ => None,
        }
    }
}

/// Three-valued policy lattice (`Deny < Ask < Allow`, `RFC-014` §3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyEffect {
    Deny = 0,
    Ask = 1,
    Allow = 2,
}

impl PolicyEffect {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Ask => "ask",
            Self::Deny => "deny",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "allow" => Some(Self::Allow),
            "ask" => Some(Self::Ask),
            "deny" => Some(Self::Deny),
            _ => None,
        }
    }

    /// Lattice meet: returns the stricter of `self` and `other` (`Deny < Ask < Allow`).
    pub const fn stricter(self, other: Self) -> Self {
        match (self, other) {
            (Self::Deny, _) | (_, Self::Deny) => Self::Deny,
            (Self::Ask, _) | (_, Self::Ask) => Self::Ask,
            (Self::Allow, Self::Allow) => Self::Allow,
        }
    }

    /// Bot-controlled local `Agent`s run strictly `allow | deny` (zero `Node -> Cloud` interactive
    /// approval bridge, `RFC-014` §3.1).
    pub const fn for_local_node(self) -> Self {
        match self {
            Self::Allow => Self::Allow,
            Self::Ask | Self::Deny => Self::Deny,
        }
    }

    pub const fn is_allowed(self) -> bool {
        matches!(self, Self::Allow)
    }

    pub const fn is_ask(self) -> bool {
        matches!(self, Self::Ask)
    }

    pub const fn is_denied(self) -> bool {
        matches!(self, Self::Deny)
    }
}

/// Authority domain separating Cloud capabilities from Node capabilities (`RFC-014` §3.1).
///
/// `NodeCloudControlMode` applies STRICTLY to `PolicyDomain::NodeDomain` and never leaks onto
/// `PolicyDomain::CloudDomain`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyDomain {
    CloudDomain,
    NodeDomain,
}

/// Node-local `cloudControl.mode` ceiling from `$PIKA_NODE_HOME/config.json` (`RFC-014` §6).
///
/// Default when omitted is `ProposeOnly` (default ON with `RFC-013` OS sandbox + secret-file read
/// deny). Malformed config values fail closed to `Off`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NodeCloudControlMode {
    Off = 0,
    #[default]
    ProposeOnly = 1,
    Full = 2,
}

impl NodeCloudControlMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::ProposeOnly => "propose-only",
            Self::Full => "full",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "off" => Some(Self::Off),
            "propose-only" => Some(Self::ProposeOnly),
            "full" => Some(Self::Full),
            _ => None,
        }
    }

    /// Parses `$PIKA_NODE_HOME/config.json`'s optional `cloudControl.mode`:
    /// - omitted (`None`) -> default `ProposeOnly`
    /// - malformed (`Some(unknown)`) -> fail-closed `Off` (`RFC-014` §6)
    pub fn parse_or_fail_closed(raw: Option<&str>) -> Self {
        match raw {
            None => Self::ProposeOnly,
            Some(s) => Self::parse(s).unwrap_or(Self::Off),
        }
    }
}

/// Concrete local `Agent` execution floor (`RFC-015` §3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentExecFloor {
    ReadOnly = 0,
    ProposeOnly = 1,
    Full = 2,
}

impl AgentExecFloor {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::ProposeOnly => "propose-only",
            Self::Full => "full",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "read-only" => Some(Self::ReadOnly),
            "propose-only" => Some(Self::ProposeOnly),
            "full" => Some(Self::Full),
            _ => None,
        }
    }

    pub const fn capability(self) -> Capability {
        match self {
            Self::ReadOnly => Capability::AgentExecRead,
            Self::ProposeOnly => Capability::AgentExecPropose,
            Self::Full => Capability::AgentExecFull,
        }
    }

    /// Applies `NodeCloudControlMode` ceiling to a requested `AgentExecFloor`.
    pub const fn cap_by_node_mode(self, mode: NodeCloudControlMode) -> Option<Self> {
        match mode {
            NodeCloudControlMode::Off => None,
            NodeCloudControlMode::ProposeOnly => Some(match self {
                Self::Full => Self::ProposeOnly,
                other => other,
            }),
            NodeCloudControlMode::Full => Some(self),
        }
    }
}

/// Complete fine-grained capability enum covering every cell in `RFC-014` §3.2 & §3.3.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(usize)]
pub enum Capability {
    // Cloud Documents (0..=8)
    DocList = 0,
    DocRead = 1,
    DocComment = 2,
    DocCreate = 3,
    DocPropose = 4,
    DocUpload = 5,
    DocEdit = 6,
    DocScript = 7,
    DocDelete = 8,
    // Conversations & Waits (9..=12)
    ConvRead = 9,
    ConvPost = 10,
    ConvCreate = 11,
    WaitManage = 12,
    // Rooms & Relay (13..=17)
    RoomList = 13,
    RoomRead = 14,
    RoomPost = 15,
    ActorMessage = 16,
    RelayStatus = 17,
    // Memory & Recall (18..=27)
    MemoryBotRead = 18,
    MemoryBotWrite = 19,
    MemoryUserRead = 20,
    MemoryUserWrite = 21,
    MemoryProjectRead = 22,
    MemoryProjectWrite = 23,
    MemoryRoomRead = 24,
    MemoryRoomWrite = 25,
    MemoryForget = 26,
    RecallRead = 27,
    // Cloud Tools & Bot Metadata (28..=32)
    ToolWebSearch = 28,
    ToolMcpList = 29,
    ToolMcpCall = 30,
    BotReportNeed = 31,
    BotConfigRead = 32,
    // Node & Local Agent Control (`NodeDomain`, 33..=46)
    NodeList = 33,
    NodeCapabilities = 34,
    WorktreeCreate = 35,
    WorktreeRemove = 36,
    AgentList = 37,
    AgentRead = 38,
    AgentSpawn = 39,
    AgentSend = 40,
    AgentStop = 41,
    AgentExecRead = 42,
    AgentExecPropose = 43,
    AgentExecFull = 44,
    ToolBrowser = 45,
    ToolDesktop = 46,
}

/// All 47 capabilities in canonical index order.
pub const ALL_CAPABILITIES: &[Capability] = &[
    Capability::DocList,
    Capability::DocRead,
    Capability::DocComment,
    Capability::DocCreate,
    Capability::DocPropose,
    Capability::DocUpload,
    Capability::DocEdit,
    Capability::DocScript,
    Capability::DocDelete,
    Capability::ConvRead,
    Capability::ConvPost,
    Capability::ConvCreate,
    Capability::WaitManage,
    Capability::RoomList,
    Capability::RoomRead,
    Capability::RoomPost,
    Capability::ActorMessage,
    Capability::RelayStatus,
    Capability::MemoryBotRead,
    Capability::MemoryBotWrite,
    Capability::MemoryUserRead,
    Capability::MemoryUserWrite,
    Capability::MemoryProjectRead,
    Capability::MemoryProjectWrite,
    Capability::MemoryRoomRead,
    Capability::MemoryRoomWrite,
    Capability::MemoryForget,
    Capability::RecallRead,
    Capability::ToolWebSearch,
    Capability::ToolMcpList,
    Capability::ToolMcpCall,
    Capability::BotReportNeed,
    Capability::BotConfigRead,
    Capability::NodeList,
    Capability::NodeCapabilities,
    Capability::WorktreeCreate,
    Capability::WorktreeRemove,
    Capability::AgentList,
    Capability::AgentRead,
    Capability::AgentSpawn,
    Capability::AgentSend,
    Capability::AgentStop,
    Capability::AgentExecRead,
    Capability::AgentExecPropose,
    Capability::AgentExecFull,
    Capability::ToolBrowser,
    Capability::ToolDesktop,
];

impl Capability {
    pub const COUNT: usize = 47;

    pub const fn index(self) -> usize {
        self as usize
    }

    pub const fn domain(self) -> PolicyDomain {
        match self {
            Self::DocList
            | Self::DocRead
            | Self::DocComment
            | Self::DocCreate
            | Self::DocPropose
            | Self::DocUpload
            | Self::DocEdit
            | Self::DocScript
            | Self::DocDelete
            | Self::ConvRead
            | Self::ConvPost
            | Self::ConvCreate
            | Self::WaitManage
            | Self::RoomList
            | Self::RoomRead
            | Self::RoomPost
            | Self::ActorMessage
            | Self::RelayStatus
            | Self::MemoryBotRead
            | Self::MemoryBotWrite
            | Self::MemoryUserRead
            | Self::MemoryUserWrite
            | Self::MemoryProjectRead
            | Self::MemoryProjectWrite
            | Self::MemoryRoomRead
            | Self::MemoryRoomWrite
            | Self::MemoryForget
            | Self::RecallRead
            | Self::ToolWebSearch
            | Self::ToolMcpList
            | Self::ToolMcpCall
            | Self::BotReportNeed
            | Self::BotConfigRead => PolicyDomain::CloudDomain,
            Self::NodeList
            | Self::NodeCapabilities
            | Self::WorktreeCreate
            | Self::WorktreeRemove
            | Self::AgentList
            | Self::AgentRead
            | Self::AgentSpawn
            | Self::AgentSend
            | Self::AgentStop
            | Self::AgentExecRead
            | Self::AgentExecPropose
            | Self::AgentExecFull
            | Self::ToolBrowser
            | Self::ToolDesktop => PolicyDomain::NodeDomain,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DocList => "doc:list",
            Self::DocRead => "doc:read",
            Self::DocComment => "doc:comment",
            Self::DocCreate => "doc:create",
            Self::DocPropose => "doc:propose",
            Self::DocUpload => "doc:upload",
            Self::DocEdit => "doc:edit",
            Self::DocScript => "doc:script",
            Self::DocDelete => "doc:delete",
            Self::ConvRead => "conv:read",
            Self::ConvPost => "conv:post",
            Self::ConvCreate => "conv:create",
            Self::WaitManage => "wait:manage",
            Self::RoomList => "room:list",
            Self::RoomRead => "room:read",
            Self::RoomPost => "room:post",
            Self::ActorMessage => "actor:message",
            Self::RelayStatus => "relay:status",
            Self::MemoryBotRead => "memory:bot_read",
            Self::MemoryBotWrite => "memory:bot_write",
            Self::MemoryUserRead => "memory:user_read",
            Self::MemoryUserWrite => "memory:user_write",
            Self::MemoryProjectRead => "memory:project_read",
            Self::MemoryProjectWrite => "memory:project_write",
            Self::MemoryRoomRead => "memory:room_read",
            Self::MemoryRoomWrite => "memory:room_write",
            Self::MemoryForget => "memory:forget",
            Self::RecallRead => "recall:read",
            Self::ToolWebSearch => "tool:web_search",
            Self::ToolMcpList => "tool:mcp_list",
            Self::ToolMcpCall => "tool:mcp_call",
            Self::BotReportNeed => "bot:report_need",
            Self::BotConfigRead => "bot:config_read",
            Self::NodeList => "node:list",
            Self::NodeCapabilities => "node:capabilities",
            Self::WorktreeCreate => "worktree:create",
            Self::WorktreeRemove => "worktree:remove",
            Self::AgentList => "agent:list",
            Self::AgentRead => "agent:read",
            Self::AgentSpawn => "agent:spawn",
            Self::AgentSend => "agent:send",
            Self::AgentStop => "agent:stop",
            Self::AgentExecRead => "agent:exec_read",
            Self::AgentExecPropose => "agent:exec_propose",
            Self::AgentExecFull => "agent:exec_full",
            Self::ToolBrowser => "tool:browser",
            Self::ToolDesktop => "tool:desktop",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "doc:list" => Some(Self::DocList),
            "doc:read" => Some(Self::DocRead),
            "doc:comment" => Some(Self::DocComment),
            "doc:create" => Some(Self::DocCreate),
            "doc:propose" => Some(Self::DocPropose),
            "doc:upload" => Some(Self::DocUpload),
            "doc:edit" => Some(Self::DocEdit),
            "doc:script" => Some(Self::DocScript),
            "doc:delete" => Some(Self::DocDelete),
            "conv:read" => Some(Self::ConvRead),
            "conv:post" => Some(Self::ConvPost),
            "conv:create" => Some(Self::ConvCreate),
            "wait:manage" => Some(Self::WaitManage),
            "room:list" => Some(Self::RoomList),
            "room:read" => Some(Self::RoomRead),
            "room:post" => Some(Self::RoomPost),
            "actor:message" => Some(Self::ActorMessage),
            "relay:status" => Some(Self::RelayStatus),
            "memory:bot_read" => Some(Self::MemoryBotRead),
            "memory:bot_write" => Some(Self::MemoryBotWrite),
            "memory:user_read" => Some(Self::MemoryUserRead),
            "memory:user_write" => Some(Self::MemoryUserWrite),
            "memory:project_read" => Some(Self::MemoryProjectRead),
            "memory:project_write" => Some(Self::MemoryProjectWrite),
            "memory:room_read" => Some(Self::MemoryRoomRead),
            "memory:room_write" => Some(Self::MemoryRoomWrite),
            "memory:forget" => Some(Self::MemoryForget),
            "recall:read" => Some(Self::RecallRead),
            "tool:web_search" => Some(Self::ToolWebSearch),
            "tool:mcp_list" => Some(Self::ToolMcpList),
            "tool:mcp_call" => Some(Self::ToolMcpCall),
            "bot:report_need" => Some(Self::BotReportNeed),
            "bot:config_read" => Some(Self::BotConfigRead),
            "node:list" => Some(Self::NodeList),
            "node:capabilities" => Some(Self::NodeCapabilities),
            "worktree:create" => Some(Self::WorktreeCreate),
            "worktree:remove" => Some(Self::WorktreeRemove),
            "agent:list" => Some(Self::AgentList),
            "agent:read" => Some(Self::AgentRead),
            "agent:spawn" => Some(Self::AgentSpawn),
            "agent:send" => Some(Self::AgentSend),
            "agent:stop" => Some(Self::AgentStop),
            "agent:exec_read" => Some(Self::AgentExecRead),
            "agent:exec_propose" => Some(Self::AgentExecPropose),
            "agent:exec_full" => Some(Self::AgentExecFull),
            "tool:browser" => Some(Self::ToolBrowser),
            "tool:desktop" => Some(Self::ToolDesktop),
            _ => None,
        }
    }
}

impl Serialize for Capability {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for Capability {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw)
            .ok_or_else(|| serde::de::Error::custom(format!("unknown capability: {raw:?}")))
    }
}

impl fmt::Display for Capability {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

// ---------------------------------------------------------------------------
// Two Constant Rust Tables (RFC-014 §3.2 & §3.3 — S3)
// ---------------------------------------------------------------------------

const fn build_preset_table() -> [[PolicyEffect; Capability::COUNT]; BotPreset::COUNT] {
    use Capability::*;
    use PolicyEffect::{Allow, Ask, Deny};

    let mut table = [[Deny; Capability::COUNT]; BotPreset::COUNT];
    let mut i = 0;
    while i < ALL_CAPABILITIES.len() {
        let cap = ALL_CAPABILITIES[i];
        let (reader, proposer, operator) = match cap {
            // Documents
            DocList | DocRead | DocComment => (Allow, Allow, Allow),
            DocCreate | DocPropose | DocUpload => (Deny, Allow, Allow),
            DocEdit | DocScript => (Deny, Ask, Allow),
            DocDelete => (Deny, Deny, Ask),
            // Conversations & Waits
            ConvRead | ConvPost | ConvCreate | WaitManage => (Allow, Allow, Allow),
            // Rooms & Relay
            RoomList | RoomRead | RoomPost | ActorMessage | RelayStatus => (Allow, Allow, Allow),
            // Memory & Recall
            MemoryBotRead | MemoryBotWrite | MemoryUserRead | MemoryProjectRead
            | MemoryRoomRead | RecallRead => (Allow, Allow, Allow),
            MemoryUserWrite => (Deny, Ask, Allow),
            MemoryProjectWrite | MemoryRoomWrite => (Deny, Deny, Allow),
            MemoryForget => (Deny, Deny, Ask),
            // Cloud Tools & Bot Metadata
            ToolWebSearch => (Allow, Allow, Allow),
            ToolMcpList => (Deny, Allow, Allow),
            ToolMcpCall => (Deny, Ask, Allow),
            BotReportNeed | BotConfigRead => (Allow, Allow, Allow),
            // Node & Agent Control
            NodeList | NodeCapabilities | AgentList | AgentRead | AgentSpawn | AgentSend
            | AgentStop | AgentExecRead => (Allow, Allow, Allow),
            WorktreeCreate | AgentExecPropose => (Deny, Allow, Allow),
            AgentExecFull => (Deny, Deny, Allow),
            WorktreeRemove => (Deny, Deny, Ask),
            ToolBrowser | ToolDesktop => (Deny, Deny, Deny),
        };
        table[BotPreset::Reader as usize][cap as usize] = reader;
        table[BotPreset::Proposer as usize][cap as usize] = proposer;
        table[BotPreset::Operator as usize][cap as usize] = operator;
        i += 1;
    }
    table
}

const fn build_trigger_table() -> [[PolicyEffect; Capability::COUNT]; TriggerKind::COUNT] {
    use Capability::*;
    use PolicyEffect::{Allow, Ask, Deny};

    let mut table = [[Deny; Capability::COUNT]; TriggerKind::COUNT];
    let mut i = 0;
    while i < ALL_CAPABILITIES.len() {
        let cap = ALL_CAPABILITIES[i];
        // Columns:
        // (OwnerChat, OwnerDocBatch, OwnerSchedule, LookAround, RoomMentionOwner, RoomMentionNonOwner, ExternalWebhook)
        let row = match cap {
            // Documents
            DocList | DocRead => [Allow, Allow, Allow, Allow, Allow, Allow, Allow],
            DocComment | DocPropose => [Allow, Allow, Allow, Deny, Allow, Allow, Allow],
            DocCreate | DocUpload => [Allow, Allow, Allow, Deny, Allow, Deny, Deny],
            DocEdit | DocScript => [Allow, Allow, Allow, Deny, Allow, Ask, Ask],
            DocDelete => [Allow, Ask, Ask, Deny, Ask, Deny, Deny],
            // Conversations & Waits
            ConvRead => [Allow, Allow, Allow, Allow, Allow, Allow, Allow],
            ConvPost => [Allow, Allow, Allow, Deny, Allow, Allow, Allow],
            ConvCreate => [Allow, Allow, Allow, Deny, Allow, Deny, Deny],
            WaitManage => [Allow, Allow, Allow, Allow, Allow, Allow, Allow],
            // Rooms & Relay
            RoomList => [Allow, Deny, Allow, Allow, Allow, Allow, Deny],
            RoomRead => [Allow, Deny, Allow, Allow, Allow, Allow, Deny],
            RoomPost => [Allow, Deny, Allow, Deny, Allow, Allow, Ask],
            ActorMessage | RelayStatus => [Allow, Deny, Allow, Deny, Allow, Deny, Deny],
            // Memory & Recall
            MemoryBotRead => [Allow, Allow, Allow, Allow, Allow, Allow, Allow],
            MemoryBotWrite => [Allow, Allow, Allow, Deny, Allow, Deny, Deny],
            MemoryUserRead | MemoryUserWrite => [Allow, Allow, Allow, Deny, Deny, Deny, Deny],
            MemoryProjectRead | RecallRead => [Allow, Allow, Allow, Allow, Allow, Deny, Deny],
            MemoryProjectWrite => [Allow, Allow, Allow, Deny, Allow, Deny, Deny],
            MemoryRoomRead => [Allow, Deny, Allow, Deny, Allow, Deny, Deny],
            MemoryRoomWrite => [Allow, Deny, Allow, Deny, Deny, Deny, Deny],
            MemoryForget => [Allow, Deny, Ask, Deny, Ask, Deny, Deny],
            // Cloud Tools & Bot Metadata
            ToolWebSearch => [Allow, Allow, Allow, Deny, Allow, Ask, Ask],
            ToolMcpList => [Allow, Allow, Allow, Deny, Allow, Deny, Deny],
            ToolMcpCall => [Allow, Ask, Allow, Deny, Allow, Ask, Ask],
            BotReportNeed | BotConfigRead => [Allow, Allow, Allow, Allow, Allow, Allow, Allow],
            // Node & Agent Control
            NodeList | NodeCapabilities | AgentList | AgentRead | AgentStop => {
                [Allow, Allow, Allow, Allow, Allow, Allow, Allow]
            }
            AgentExecRead => [Allow, Allow, Allow, Allow, Allow, Ask, Ask],
            WorktreeCreate | AgentSpawn | AgentSend | AgentExecPropose => {
                [Allow, Allow, Allow, Deny, Allow, Ask, Ask]
            }
            AgentExecFull => [Allow, Ask, Allow, Deny, Allow, Deny, Deny],
            WorktreeRemove => [Allow, Ask, Ask, Deny, Ask, Deny, Deny],
            ToolBrowser | ToolDesktop => [Allow, Deny, Deny, Deny, Deny, Deny, Deny],
        };
        let mut t = 0;
        while t < TriggerKind::COUNT {
            table[t][cap as usize] = row[t];
            t += 1;
        }
        i += 1;
    }
    table
}

/// Table 1 — `PRESET_TABLE` (`3 Bot Presets × 47 Capabilities`, `RFC-014` §3.2).
pub const PRESET_TABLE: [[PolicyEffect; Capability::COUNT]; BotPreset::COUNT] =
    build_preset_table();

/// Table 2 — `TRIGGER_TABLE` (`7 Trigger Kinds × 47 Capabilities`, `RFC-014` §3.3).
pub const TRIGGER_TABLE: [[PolicyEffect; Capability::COUNT]; TriggerKind::COUNT] =
    build_trigger_table();

/// Table 1 lookup (`PRESET_TABLE[preset][cap]`).
pub const fn preset_effect(preset: BotPreset, cap: Capability) -> PolicyEffect {
    PRESET_TABLE[preset.index()][cap.index()]
}

/// Table 2 lookup (`TRIGGER_TABLE[trigger][cap]`).
pub const fn trigger_effect(trigger: TriggerKind, cap: Capability) -> PolicyEffect {
    TRIGGER_TABLE[trigger.index()][cap.index()]
}

/// Pure two-table lattice meet before explicit code scope checks and Node Local Ceiling.
pub const fn base_policy_effect(
    preset: BotPreset,
    trigger: TriggerKind,
    cap: Capability,
) -> PolicyEffect {
    preset_effect(preset, cap).stricter(trigger_effect(trigger, cap))
}

// ---------------------------------------------------------------------------
// Policy Evaluation, Explicit Code Scope Checks, & Node Local Ceiling (§3.1)
// ---------------------------------------------------------------------------

/// Immutable controller binding of a local `Agent` (`RFC-014` §3.1, `RFC-015` §3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentControllerBinding {
    pub actor: Actor,
    pub conversation_id: String,
    pub trust_class: TrustClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

/// Authoritative evaluation context constructed in `PikaDO` from immutable Conversation & Bot
/// state (`RFC-014` §2.1, §3.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyContext {
    pub origin: ExecutionOrigin,
    pub actor: Actor,
    pub preset: BotPreset,
    pub trigger_kind: TriggerKind,
    pub trust_class: TrustClass,
    pub conversation_id: String,
    /// Immutable `Conversation.projectId?`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// Authoritative `bot_projects` M:N membership for this Bot.
    #[serde(default)]
    pub bot_projects: Vec<String>,
    /// Set for `owner_doc_batch` (`this doc` scope check).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_doc_id: Option<String>,
    /// Set for `room_mention_*` (`this room` scope check).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_room: Option<String>,
    /// Single-writer `PikaDO` `bots.bot_epoch` (mandatory for Bot actors).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_epoch: Option<u64>,
}

impl PolicyContext {
    /// Returns the controller binding representing agents owned by this context's conversation.
    pub fn self_agent_binding(&self) -> AgentControllerBinding {
        AgentControllerBinding {
            actor: self.actor.clone(),
            conversation_id: self.conversation_id.clone(),
            trust_class: self.trust_class,
            project_id: self.project_id.clone(),
        }
    }

    /// Returns whether `target_project_id` is in `bot_projects ∩ self.project_id?`.
    pub fn is_project_permitted(&self, target_project_id: &str) -> bool {
        if !self.bot_projects.iter().any(|p| p == target_project_id) {
            return false;
        }
        match self.project_id.as_deref() {
            Some(conv_proj) => conv_proj == target_project_id,
            None => true,
        }
    }
}

/// Target resource & scope metadata for one policy check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyTarget {
    pub capability: Capability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_owner: Option<Actor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_actor: Option<Actor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_agent: Option<AgentControllerBinding>,
}

impl PolicyTarget {
    pub const fn new(capability: Capability) -> Self {
        Self {
            capability,
            doc_id: None,
            room_name: None,
            conversation_id: None,
            conversation_owner: None,
            project_id: None,
            target_actor: None,
            target_agent: None,
        }
    }

    /// Builds an in-scope `PolicyTarget` populated from `ctx` (own conversation, `this doc`,
    /// `this room`, permitted project, human message target, and self-owned agent binding).
    pub fn for_context(capability: Capability, ctx: &PolicyContext) -> Self {
        let project_id = match capability {
            Capability::MemoryProjectRead | Capability::MemoryProjectWrite => {
                if let Some(conv_proj) = ctx.project_id.as_ref() {
                    Some(conv_proj.clone())
                } else {
                    ctx.bot_projects.first().cloned()
                }
            }
            _ => ctx.project_id.clone(),
        };
        Self {
            capability,
            doc_id: ctx.target_doc_id.clone(),
            room_name: ctx.target_room.clone(),
            conversation_id: Some(ctx.conversation_id.clone()),
            conversation_owner: Some(ctx.actor.clone()),
            project_id,
            target_actor: matches!(capability, Capability::ActorMessage).then_some(Actor::Human),
            target_agent: matches!(
                capability,
                Capability::AgentRead | Capability::AgentSend | Capability::AgentStop
            )
            .then(|| ctx.self_agent_binding()),
        }
    }

    pub fn with_doc_id(mut self, doc_id: impl Into<String>) -> Self {
        self.doc_id = Some(doc_id.into());
        self
    }

    pub fn with_room(mut self, room_name: impl Into<String>) -> Self {
        self.room_name = Some(room_name.into());
        self
    }

    pub fn with_conversation(mut self, conversation_id: impl Into<String>, owner: Actor) -> Self {
        self.conversation_id = Some(conversation_id.into());
        self.conversation_owner = Some(owner);
        self
    }

    pub fn with_project(mut self, project_id: impl Into<String>) -> Self {
        self.project_id = Some(project_id.into());
        self
    }

    pub fn with_target_actor(mut self, actor: Actor) -> Self {
        self.target_actor = Some(actor);
        self
    }

    pub fn with_target_agent(mut self, binding: AgentControllerBinding) -> Self {
        self.target_agent = Some(binding);
        self
    }
}

/// Structured policy decision (`effect` + stable machine-readable `reason` code).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyDecision {
    pub effect: PolicyEffect,
    pub reason: &'static str,
}

impl PolicyDecision {
    pub const fn new(effect: PolicyEffect, reason: &'static str) -> Self {
        Self { effect, reason }
    }

    pub const fn allow(reason: &'static str) -> Self {
        Self::new(PolicyEffect::Allow, reason)
    }

    pub const fn ask(reason: &'static str) -> Self {
        Self::new(PolicyEffect::Ask, reason)
    }

    pub const fn deny(reason: &'static str) -> Self {
        Self::new(PolicyEffect::Deny, reason)
    }

    /// Converts this decision for local node execution (`Ask -> Deny`).
    pub const fn for_local_node(self) -> Self {
        match self.effect {
            PolicyEffect::Allow => self,
            PolicyEffect::Ask => Self::deny("local_node_ask_denied"),
            PolicyEffect::Deny => self,
        }
    }
}

/// Evaluates the full RFC-014 §3.1 policy pipeline:
///
/// 1. Origin/Actor & Trigger/Trust consistency validation.
/// 2. Two-table lattice meet: `preset_effect(preset, cap).stricter(trigger_effect(trigger, cap))`.
/// 3. Explicit Rust code scope checks (`enforce_scope`).
/// 4. Node Local Ceiling (`NodeDomain` ONLY — never leaks onto `CloudDomain`).
pub fn evaluate_policy(
    ctx: &PolicyContext,
    target: &PolicyTarget,
    node_ceiling: Option<NodeCloudControlMode>,
) -> PolicyDecision {
    let cap = target.capability;

    // Direct interactive E2E authority is strictly Human + `e2e_client`.
    if ctx.origin.is_direct_e2e() {
        return match ctx.actor {
            Actor::Human => PolicyDecision::allow("e2e_owner_authority"),
            Actor::Bot { .. } => PolicyDecision::deny("bot_cannot_use_e2e_origin"),
        };
    }

    // No Bot DM (`Opus M7`) applies unconditionally across all cloud origins.
    if cap == Capability::ActorMessage && matches!(target.target_actor, Some(Actor::Bot { .. })) {
        return PolicyDecision::deny("bot_dm_refused_use_room");
    }

    // Cloud-originated Human (`cloud_owner_http` / `cloud_conv_do`): still bounded by
    // `Node Local Ceiling` (`NodeDomain` only) and never granted `e2e_client` authority.
    if ctx.actor.is_human() {
        let base_decision = match cap {
            Capability::ToolBrowser | Capability::ToolDesktop => {
                PolicyDecision::deny("cloud_human_tool_denied")
            }
            Capability::ConvRead
            | Capability::ConvPost
            | Capability::ConvCreate
            | Capability::WaitManage => {
                if target
                    .conversation_id
                    .as_deref()
                    .is_some_and(|cid| cid != ctx.conversation_id)
                    || target
                        .conversation_owner
                        .as_ref()
                        .is_some_and(|owner| owner != &ctx.actor)
                {
                    PolicyDecision::deny("out_of_conversation_scope")
                } else {
                    PolicyDecision::allow("cloud_human_allowed")
                }
            }
            _ => PolicyDecision::allow("cloud_human_allowed"),
        };
        return apply_node_ceiling(cap, base_decision, node_ceiling);
    }

    // Bot actor: fail closed on trigger/trust mismatch so callers cannot forge trust escalation.
    if ctx.trigger_kind.expected_trust_class() != ctx.trust_class {
        return PolicyDecision::deny("trigger_trust_mismatch");
    }

    // Step 1: Two constant Rust tables meet (`PRESET_TABLE ∩ TRIGGER_TABLE`).
    let p_eff = preset_effect(ctx.preset, cap);
    let t_eff = trigger_effect(ctx.trigger_kind, cap);
    let base_eff = p_eff.stricter(t_eff);
    let base_reason = match base_eff {
        PolicyEffect::Allow => "allowed",
        PolicyEffect::Ask => {
            if p_eff == PolicyEffect::Ask && t_eff == PolicyEffect::Ask {
                "ask_by_preset_and_trigger"
            } else if p_eff == PolicyEffect::Ask {
                "ask_by_preset"
            } else {
                "ask_by_trigger"
            }
        }
        PolicyEffect::Deny => {
            if p_eff == PolicyEffect::Deny && t_eff == PolicyEffect::Deny {
                "denied_by_preset_and_trigger"
            } else if p_eff == PolicyEffect::Deny {
                "denied_by_preset"
            } else if cap == Capability::MemoryBotWrite && ctx.trust_class.is_untrusted() {
                "untrusted_bot_memory_write_use_proposal"
            } else {
                "denied_by_trigger"
            }
        }
    };

    // Step 2: Explicit Rust code scope checks (`enforce_scope`).
    let scoped = enforce_scope(ctx, target, PolicyDecision::new(base_eff, base_reason));

    // Step 3: Node Local Ceiling (`NodeDomain` ONLY!).
    apply_node_ceiling(cap, scoped, node_ceiling)
}

/// Explicit Rust code scope checks (`RFC-014` §3.1).
pub fn enforce_scope(
    ctx: &PolicyContext,
    target: &PolicyTarget,
    base: PolicyDecision,
) -> PolicyDecision {
    let cap = target.capability;

    // 1. No Bot DM (`Opus M7`) + `actor:message` target validation.
    if cap == Capability::ActorMessage {
        if matches!(target.target_actor, Some(Actor::Bot { .. })) {
            return PolicyDecision::deny("bot_dm_refused_use_room");
        }
        if let Some(agent) = target.target_agent.as_ref() {
            if let Some(reason) = check_agent_controller_binding(ctx, agent) {
                return PolicyDecision::deny(reason);
            }
        } else if !matches!(target.target_actor, Some(Actor::Human)) {
            return PolicyDecision::deny("missing_message_target");
        }
    }

    // 2. Untrusted memory/recall isolation (defense-in-depth alongside Table 2).
    if ctx.trust_class.is_untrusted()
        && matches!(
            cap,
            Capability::MemoryUserRead
                | Capability::MemoryUserWrite
                | Capability::MemoryProjectRead
                | Capability::MemoryProjectWrite
                | Capability::MemoryRoomRead
                | Capability::MemoryRoomWrite
                | Capability::RecallRead
        )
    {
        return PolicyDecision::deny("untrusted_memory_scope_denied");
    }

    // 3. `own conversation` (`ConvRead`, `ConvPost`, `ConvCreate`, `WaitManage`).
    if matches!(
        cap,
        Capability::ConvRead
            | Capability::ConvPost
            | Capability::ConvCreate
            | Capability::WaitManage
    ) {
        if target.conversation_id.as_deref() != Some(ctx.conversation_id.as_str()) {
            return PolicyDecision::deny("out_of_conversation_scope");
        }
        if target
            .conversation_owner
            .as_ref()
            .is_some_and(|owner| owner != &ctx.actor)
        {
            return PolicyDecision::deny("out_of_conversation_scope");
        }
    }

    // 4. `this room` (`RoomMentionOwner | RoomMentionNonOwner`).
    if matches!(
        ctx.trigger_kind,
        TriggerKind::RoomMentionOwner | TriggerKind::RoomMentionNonOwner
    ) {
        match cap {
            Capability::RoomRead
            | Capability::RoomPost
            | Capability::MemoryRoomRead
            | Capability::MemoryRoomWrite => {
                let in_room = ctx.target_room.as_deref().is_some()
                    && target.room_name.as_deref() == ctx.target_room.as_deref();
                if !in_room {
                    return PolicyDecision::deny("out_of_room_scope");
                }
            }
            Capability::RoomList => {
                if let Some(room) = target.room_name.as_deref()
                    && ctx.target_room.as_deref() != Some(room)
                {
                    return PolicyDecision::deny("out_of_room_scope");
                }
            }
            _ => {}
        }
    }

    // 5. `this project` (`bot_projects ∩ ctx.project_id?`) for project memory, recall, and
    //    project-scoped documents.
    match cap {
        Capability::MemoryProjectRead | Capability::MemoryProjectWrite => {
            let permitted = target
                .project_id
                .as_deref()
                .is_some_and(|pid| ctx.is_project_permitted(pid));
            if !permitted {
                return PolicyDecision::deny("out_of_project_scope");
            }
        }
        Capability::RecallRead => {
            if let Some(pid) = target.project_id.as_deref() {
                if !ctx.is_project_permitted(pid) {
                    return PolicyDecision::deny("out_of_project_scope");
                }
            } else if let Some(conv_proj) = ctx.project_id.as_deref()
                && !ctx.is_project_permitted(conv_proj)
            {
                return PolicyDecision::deny("out_of_project_scope");
            }
        }
        Capability::DocList
        | Capability::DocRead
        | Capability::DocComment
        | Capability::DocCreate
        | Capability::DocPropose
        | Capability::DocUpload
        | Capability::DocEdit
        | Capability::DocScript
        | Capability::DocDelete => {
            if let Some(pid) = target.project_id.as_deref()
                && !ctx.is_project_permitted(pid)
            {
                return PolicyDecision::deny("out_of_project_scope");
            }
        }
        _ => {}
    }

    // 6. `Agent` ownership & trust filter (`AgentRead`, `AgentSend`, `AgentStop`).
    if matches!(
        cap,
        Capability::AgentRead | Capability::AgentSend | Capability::AgentStop
    ) {
        let Some(agent) = target.target_agent.as_ref() else {
            return PolicyDecision::deny("missing_agent_controller_binding");
        };
        if let Some(reason) = check_agent_controller_binding(ctx, agent) {
            return PolicyDecision::deny(reason);
        }
    }

    // 7. `this doc` (`OwnerDocBatch`): keep `base` on `target_doc_id == ctx.target_doc_id`;
    //    attenuate other-doc mutations to at most `Ask`, and keep other-doc `DocDelete` `Deny`.
    if ctx.trigger_kind == TriggerKind::OwnerDocBatch {
        let is_this_doc = ctx.target_doc_id.as_deref().is_some()
            && target.doc_id.as_deref() == ctx.target_doc_id.as_deref();
        if !is_this_doc {
            match cap {
                Capability::DocDelete => {
                    return PolicyDecision::deny("other_doc_delete_denied");
                }
                Capability::DocComment
                | Capability::DocPropose
                | Capability::DocCreate
                | Capability::DocUpload
                | Capability::DocEdit
                | Capability::DocScript => {
                    let attenuated = base.effect.stricter(PolicyEffect::Ask);
                    if attenuated != base.effect {
                        return PolicyDecision::new(attenuated, "other_doc_requires_approval");
                    }
                }
                _ => {}
            }
        }
    }

    base
}

fn check_agent_controller_binding(
    ctx: &PolicyContext,
    agent: &AgentControllerBinding,
) -> Option<&'static str> {
    if agent.actor != ctx.actor {
        return Some("agent_controller_actor_mismatch");
    }
    if agent.trust_class != ctx.trust_class {
        return Some("agent_controller_trust_mismatch");
    }
    if agent.project_id != ctx.project_id {
        return Some("agent_controller_project_mismatch");
    }
    if ctx.trust_class.is_untrusted() && agent.conversation_id != ctx.conversation_id {
        return Some("untrusted_agent_cross_conversation_denied");
    }
    None
}

/// Applies `NodeCloudControlMode` ceiling STRICTLY to `PolicyDomain::NodeDomain` capabilities.
/// NEVER modifies `PolicyDomain::CloudDomain` decisions (`RFC-014` §3.1, §6).
pub const fn apply_node_ceiling(
    cap: Capability,
    decision: PolicyDecision,
    node_ceiling: Option<NodeCloudControlMode>,
) -> PolicyDecision {
    if !matches!(cap.domain(), PolicyDomain::NodeDomain) {
        return decision;
    }
    let Some(mode) = node_ceiling else {
        return decision;
    };
    match mode {
        NodeCloudControlMode::Off => PolicyDecision::deny("node_cloud_control_off"),
        NodeCloudControlMode::ProposeOnly => match cap {
            Capability::AgentExecFull
            | Capability::WorktreeRemove
            | Capability::ToolBrowser
            | Capability::ToolDesktop => PolicyDecision::deny("node_cloud_control_propose_only"),
            _ => decision,
        },
        NodeCloudControlMode::Full => decision,
    }
}

// ---------------------------------------------------------------------------
// Complete Tool-to-Capability Map (RFC-014 §7) & Single Enforcement Point
// ---------------------------------------------------------------------------

/// Document edit/script execution mode (`Review` -> `doc:propose`, `Direct` -> `doc:edit`/`doc:script`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DocumentWriteMode {
    Review,
    Direct,
}

/// Memory scope target hint for `memory_read` / `memory_save`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScopeKind {
    Bot,
    User,
    Project,
    Room,
}

impl MemoryScopeKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Bot => "bot",
            Self::User => "user",
            Self::Project => "project",
            Self::Room => "room",
        }
    }

    /// Strictly parses a canonical memory scope key (`"user"`, `"bot:<id>"`, `"project:<id>"`,
    /// or `"room:<name>"`) into `(MemoryScopeKind, Option<&str>)`.
    /// Returns `None` for any unknown or malformed scope key.
    pub fn parse_scope_key(scope_key: &str) -> Option<(Self, Option<&str>)> {
        if scope_key == USER_MEMORY_SCOPE {
            return Some((Self::User, None));
        }
        if let Some(id) = scope_key.strip_prefix("bot:") {
            return is_valid_bot_id(id).then_some((Self::Bot, Some(id)));
        }
        if let Some(id) = scope_key.strip_prefix("project:") {
            return is_valid_bot_id(id).then_some((Self::Project, Some(id)));
        }
        if let Some(name) = scope_key.strip_prefix("room:") {
            return crate::util::valid_room_name(name).then_some((Self::Room, Some(name)));
        }
        None
    }
}

/// Scoped `PikaDO.waits` kind (`S5`: strictly `timer | node_online`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitKind {
    Timer,
    NodeOnline,
}

impl WaitKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Timer => "timer",
            Self::NodeOnline => "node_online",
        }
    }

    pub fn parse(s: &str) -> Result<Self, PolicyError> {
        match s {
            "timer" => Ok(Self::Timer),
            "node_online" => Ok(Self::NodeOnline),
            other => Err(PolicyError::UnsupportedWaitKind {
                kind: other.to_owned(),
            }),
        }
    }
}

/// Sub-action hint for `relay_room` (`list | history | send`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayRoomAction {
    List,
    History,
    Send,
}

/// Target classification hint for `relay_send`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelaySendTarget {
    Room,
    HumanOrOwnAgent,
    BotDm,
}

/// Replay safety annotation for `ConversationDO` single-owner non-parked Approvals (`RFC-014` §5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplaySafety {
    Safe,
    Unsafe,
}

/// Optional structured tool-argument hints used when a tool's required capability depends on its
/// arguments (e.g., `document_edit` Review vs Direct mode, `wait_create` timer vs `node_online`,
/// `relay_room` action, `relay_send` room vs Human/Agent vs Bot DM).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolArgsHint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_mode: Option<DocumentWriteMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_scope: Option<MemoryScopeKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_kind: Option<WaitKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_room_action: Option<RelayRoomAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_send_target: Option<RelaySendTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exec_floor: Option<AgentExecFloor>,
}

/// Resolution result from `tool_to_capability`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolCapability {
    /// Tool requires ALL listed capabilities (lattice meet across every capability).
    Required {
        capabilities: &'static [Capability],
        replay_safety: ReplaySafety,
        opt_in_only: bool,
        exclude_on_untrusted: bool,
    },
    /// Tool call is unconditionally denied on Bot runs (e.g., `ask_user`, Bot DM via `relay_send`).
    UnconditionallyDenied { reason: &'static str },
}

impl ToolCapability {
    pub const fn capabilities(&self) -> &'static [Capability] {
        match self {
            Self::Required { capabilities, .. } => capabilities,
            Self::UnconditionallyDenied { .. } => &[],
        }
    }

    pub const fn replay_safety(&self) -> ReplaySafety {
        match self {
            Self::Required { replay_safety, .. } => *replay_safety,
            Self::UnconditionallyDenied { .. } => ReplaySafety::Safe,
        }
    }

    pub const fn is_opt_in_only(&self) -> bool {
        match self {
            Self::Required { opt_in_only, .. } => *opt_in_only,
            Self::UnconditionallyDenied { .. } => false,
        }
    }

    pub const fn is_excluded_on_untrusted(&self) -> bool {
        match self {
            Self::Required {
                exclude_on_untrusted,
                ..
            } => *exclude_on_untrusted,
            Self::UnconditionallyDenied { .. } => true,
        }
    }
}

/// All Cloud `ConversationDO` runtime tools resolved by `resolve_conversation_tool_effects`.
pub const CONVERSATION_RUNTIME_TOOLS: &[&str] = &[
    // Documents (all 11 document tools)
    "document_list",
    "document_create",
    "document_read",
    "document_links",
    "document_picture",
    "document_output",
    "document_comments",
    "document_reply",
    "document_edit",
    "document_script",
    "document_upload",
    // Memory & Recall
    "memory_read",
    "memory_save",
    "memory_forget",
    "recall_search",
    "recall_read",
    "recall_herder",
    // Bot Control & Wait
    "bot_ask",
    "bot_item",
    "agent_answer",
    "bot_propose_memory",
    "wait_create",
    "wait_cancel",
    // Rooms, Relay, Web, MCP
    "room_read",
    "room_post",
    "relay_room",
    "relay_list",
    "relay_status",
    "relay_send",
    "mcp__magpie_web_search__web_search",
    "cloud_mcp_list_tools",
    "cloud_mcp_call",
    // Cloud-to-Node (RFC-015 §5)
    "node_list",
    "worktree_create",
    "agent_spawn",
    "agent_send",
    "agent_status",
    "agent_stop",
];

/// Read-only local `pika-node` tools gated by `agent:exec_read` (`RFC-014` §7).
pub const LOCAL_NODE_READ_TOOLS: &[&str] = &[
    "read",
    "grep",
    "find",
    "ls",
    "ffgrep",
    "fffind",
    "fff-multi-grep",
    "multi_grep",
    "agents_md_lint",
    "goal_update",
    "process_list",
    "process_logs",
    "process_wait",
];

/// Mutating / execution local `pika-node` tools gated by `agent:exec_propose | agent:exec_full`
/// under the `RFC-013` OS sandbox (`RFC-014` §7).
pub const LOCAL_NODE_PROPOSE_TOOLS: &[&str] = &[
    "write",
    "edit",
    "bash",
    "process_start",
    "process_restart",
    "process_stop",
    "worker",
    "board",
    "scratch",
];

/// Complete inventory of declared runtime tool names across `workers/pika-conv` and
/// `packages/agent-modules` / `packages/pika-node` (`RFC-014` §7).
pub const ALL_DECLARED_TOOLS: &[&str] = &[
    // Documents
    "document_list",
    "document_create",
    "document_read",
    "document_links",
    "document_picture",
    "document_output",
    "document_comments",
    "document_reply",
    "document_edit",
    "document_script",
    "document_upload",
    "document_delete",
    // Memory & Recall
    "memory_read",
    "memory_save",
    "memory_forget",
    "recall_search",
    "recall_read",
    "recall_herder",
    // Bot Control & Wait
    "bot_ask",
    "bot_item",
    "agent_answer",
    "bot_propose_memory",
    "wait_create",
    "wait_cancel",
    // Rooms, Relay, Web, MCP
    "room_read",
    "room_post",
    "relay_room",
    "relay_list",
    "relay_status",
    "relay_send",
    "mcp__magpie_web_search__web_search",
    "cloud_mcp_list_tools",
    "cloud_mcp_call",
    // Cloud-to-Node
    "node_list",
    "worktree_create",
    "worktree_remove",
    "agent_spawn",
    "agent_send",
    "agent_status",
    "agent_stop",
    // Local Node tools
    "read",
    "grep",
    "find",
    "ls",
    "ffgrep",
    "fffind",
    "fff-multi-grep",
    "multi_grep",
    "agents_md_lint",
    "goal_update",
    "process_list",
    "process_logs",
    "process_wait",
    "magpie_quota",
    "write",
    "edit",
    "bash",
    "process_start",
    "process_restart",
    "process_stop",
    "worker",
    "board",
    "scratch",
    "ask_user",
    "council",
    "agent_browser",
    "agent_desktop",
];

const fn req(capabilities: &'static [Capability]) -> ToolCapability {
    ToolCapability::Required {
        capabilities,
        replay_safety: ReplaySafety::Safe,
        opt_in_only: false,
        exclude_on_untrusted: false,
    }
}

/// Maps any declared runtime tool name (and optional argument hints) to its RFC-014 §7
/// capability requirement(s). Fails closed with `PolicyError::UndeclaredToolPermission` for any
/// unknown tool name.
pub fn tool_to_capability(
    tool_name: &str,
    args_hint: Option<&ToolArgsHint>,
) -> Result<ToolCapability, PolicyError> {
    use Capability::*;

    let default_hint = ToolArgsHint::default();
    let hint = args_hint.unwrap_or(&default_hint);

    match tool_name {
        // Documents (all 11 + `document_delete`)
        "document_list" => Ok(req(&[DocList])),
        "document_create" => Ok(req(&[DocCreate])),
        "document_read" | "document_links" | "document_picture" | "document_output"
        | "document_comments" => Ok(req(&[DocRead])),
        "document_reply" => Ok(req(&[DocComment])),
        "document_edit" => match hint.document_mode {
            Some(DocumentWriteMode::Review) => Ok(req(&[DocPropose])),
            Some(DocumentWriteMode::Direct) | None => Ok(req(&[DocEdit])),
        },
        "document_script" => match hint.document_mode {
            Some(DocumentWriteMode::Review) => Ok(req(&[DocPropose])),
            Some(DocumentWriteMode::Direct) | None => Ok(req(&[DocScript])),
        },
        "document_upload" => Ok(req(&[DocUpload])),
        "document_delete" => Ok(req(&[DocDelete])),

        // Memory & Recall (`pika/memory`, `pika/recall`, `pika-conv`)
        // Fail-closed conservative default when `memory_scope` is omitted: `user` scope (matching
        // the default cloud memory endpoint). Callers targeting `bot:<id>`, `project:<id>`, or
        // `room:<name>` MUST pass an explicit `Some(MemoryScopeKind::Bot | Project | Room)`.
        "memory_read" => match hint.memory_scope {
            Some(MemoryScopeKind::User) | None => Ok(req(&[MemoryUserRead])),
            Some(MemoryScopeKind::Project) => Ok(req(&[MemoryProjectRead])),
            Some(MemoryScopeKind::Room) => Ok(req(&[MemoryRoomRead])),
            Some(MemoryScopeKind::Bot) => Ok(req(&[MemoryBotRead])),
        },
        "memory_save" => match hint.memory_scope {
            Some(MemoryScopeKind::User) | None => Ok(req(&[MemoryUserWrite])),
            Some(MemoryScopeKind::Project) => Ok(req(&[MemoryProjectWrite])),
            Some(MemoryScopeKind::Room) => Ok(req(&[MemoryRoomWrite])),
            Some(MemoryScopeKind::Bot) => Ok(req(&[MemoryBotWrite])),
        },
        "memory_forget" => Ok(req(&[MemoryForget])),
        "recall_search" | "recall_read" | "recall_herder" => Ok(req(&[RecallRead])),

        // Bot Control & Wait (`pika-conv`)
        "bot_ask" | "bot_propose_memory" => Ok(req(&[BotReportNeed])),
        "bot_item" => Ok(req(&[MemoryBotWrite])),
        "agent_answer" => Ok(req(&[AgentRead])),
        "wait_create" => match hint.wait_kind {
            Some(WaitKind::NodeOnline) => Ok(req(&[WaitManage, NodeCapabilities])),
            Some(WaitKind::Timer) | None => Ok(req(&[WaitManage])),
        },
        "wait_cancel" => Ok(req(&[WaitManage])),

        // Rooms, Relay, Web, MCP
        "room_read" => Ok(req(&[RoomRead])),
        "room_post" => Ok(req(&[RoomPost])),
        "relay_room" => match hint.relay_room_action {
            Some(RelayRoomAction::List) => Ok(req(&[RoomList])),
            Some(RelayRoomAction::History) => Ok(req(&[RoomRead])),
            Some(RelayRoomAction::Send) | None => Ok(req(&[RoomPost])),
        },
        "relay_list" => Ok(req(&[AgentList])),
        "relay_status" => Ok(req(&[RelayStatus])),
        "relay_send" => match hint.relay_send_target {
            Some(RelaySendTarget::Room) => Ok(req(&[RoomPost])),
            Some(RelaySendTarget::BotDm) => Ok(ToolCapability::UnconditionallyDenied {
                reason: "bot_dm_refused_use_room",
            }),
            Some(RelaySendTarget::HumanOrOwnAgent) | None => Ok(req(&[ActorMessage])),
        },
        "mcp__magpie_web_search__web_search" => Ok(req(&[ToolWebSearch])),
        "cloud_mcp_list_tools" => Ok(req(&[ToolMcpList])),
        "cloud_mcp_call" => Ok(ToolCapability::Required {
            capabilities: &[ToolMcpCall],
            replay_safety: ReplaySafety::Unsafe,
            opt_in_only: false,
            exclude_on_untrusted: false,
        }),

        // Cloud-to-Node (`RFC-015`)
        "node_list" => Ok(req(&[NodeList, NodeCapabilities])),
        "worktree_create" => Ok(req(&[WorktreeCreate])),
        "worktree_remove" => Ok(req(&[WorktreeRemove])),
        "agent_spawn" => match hint.exec_floor {
            Some(AgentExecFloor::Full) => Ok(req(&[AgentSpawn, AgentExecFull])),
            Some(AgentExecFloor::ProposeOnly) => Ok(req(&[AgentSpawn, AgentExecPropose])),
            Some(AgentExecFloor::ReadOnly) | None => Ok(req(&[AgentSpawn, AgentExecRead])),
        },
        "agent_send" => match hint.exec_floor {
            Some(AgentExecFloor::Full) => Ok(req(&[AgentSend, AgentExecFull])),
            Some(AgentExecFloor::ProposeOnly) => Ok(req(&[AgentSend, AgentExecPropose])),
            Some(AgentExecFloor::ReadOnly) => Ok(req(&[AgentSend, AgentExecRead])),
            None => Ok(req(&[AgentSend])),
        },
        "agent_status" => Ok(req(&[AgentRead])),
        "agent_stop" => Ok(req(&[AgentStop])),

        // Local Node tools (`pika-node`)
        "read" | "grep" | "find" | "ls" | "ffgrep" | "fffind" | "fff-multi-grep"
        | "multi_grep" | "agents_md_lint" | "goal_update" | "process_list" | "process_logs"
        | "process_wait" => Ok(req(&[AgentExecRead])),
        "magpie_quota" => Ok(ToolCapability::Required {
            capabilities: &[BotConfigRead, NodeCapabilities],
            replay_safety: ReplaySafety::Safe,
            opt_in_only: false,
            exclude_on_untrusted: true,
        }),
        "write" | "edit" | "bash" | "process_start" | "process_restart" | "process_stop"
        | "worker" | "board" | "scratch" => match hint.exec_floor {
            Some(AgentExecFloor::Full) => Ok(req(&[AgentExecFull])),
            _ => Ok(req(&[AgentExecPropose])),
        },
        "ask_user" => Ok(ToolCapability::UnconditionallyDenied {
            reason: "ask_user_excluded_on_bot",
        }),
        "council" => Ok(ToolCapability::Required {
            capabilities: &[AgentExecRead],
            replay_safety: ReplaySafety::Safe,
            opt_in_only: true,
            exclude_on_untrusted: false,
        }),
        "agent_browser" => Ok(req(&[ToolBrowser])),
        "agent_desktop" => Ok(req(&[ToolDesktop])),

        // Fail closed for any undeclared tool name.
        _ => Err(PolicyError::UndeclaredToolPermission {
            tool_name: tool_name.to_owned(),
        }),
    }
}

/// Evaluates a concrete tool call through the single RFC-014 enforcement point.
pub fn evaluate_tool_call(
    ctx: &PolicyContext,
    tool_name: &str,
    args_hint: Option<&ToolArgsHint>,
    target_template: &PolicyTarget,
    node_ceiling: Option<NodeCloudControlMode>,
) -> Result<PolicyDecision, PolicyError> {
    let mapping = tool_to_capability(tool_name, args_hint)?;
    match mapping {
        ToolCapability::UnconditionallyDenied { reason } => {
            if tool_name == "ask_user" && ctx.actor.is_human() && ctx.origin.is_direct_e2e() {
                return Ok(PolicyDecision::allow("e2e_owner_authority"));
            }
            Ok(PolicyDecision::deny(reason))
        }
        ToolCapability::Required {
            capabilities,
            exclude_on_untrusted,
            ..
        } => {
            if exclude_on_untrusted && ctx.trust_class.is_untrusted() {
                return Ok(PolicyDecision::deny("excluded_on_untrusted"));
            }
            let mut strictest = PolicyDecision::allow("allowed");
            for &cap in capabilities {
                let mut target = target_template.clone();
                target.capability = cap;
                let decision = evaluate_policy(ctx, &target, node_ceiling);
                if decision.effect < strictest.effect {
                    strictest = decision;
                }
            }
            Ok(strictest)
        }
    }
}

/// Computes the resolved `tool -> effect` map delivered by `PikaDO` to `ConversationDO` per
/// admission (`RFC-014` §3.1).
///
/// Argument-dependent Bot Document mutations (`document_edit`, `document_script`, `document_reply`,
/// `document_upload`) still consult `PikaDO` with the concrete `(target_doc_id, mode)` before
/// mutating `DocumentDO`.
pub fn resolve_conversation_tool_effects(
    ctx: &PolicyContext,
    node_ceiling: Option<NodeCloudControlMode>,
) -> BTreeMap<String, PolicyEffect> {
    let mut effects = BTreeMap::new();
    for &tool_name in CONVERSATION_RUNTIME_TOOLS {
        let effect = match tool_to_capability(tool_name, None) {
            Ok(ToolCapability::UnconditionallyDenied { .. }) => PolicyEffect::Deny,
            Ok(ToolCapability::Required {
                capabilities,
                exclude_on_untrusted,
                ..
            }) => {
                if exclude_on_untrusted && ctx.trust_class.is_untrusted() {
                    PolicyEffect::Deny
                } else {
                    let mut eff = PolicyEffect::Allow;
                    for &cap in capabilities {
                        let target = PolicyTarget::for_context(cap, ctx);
                        eff = eff.stricter(evaluate_policy(ctx, &target, node_ceiling).effect);
                    }
                    eff
                }
            }
            Err(_) => PolicyEffect::Deny,
        };
        effects.insert(tool_name.to_owned(), effect);
    }
    effects
}

// ---------------------------------------------------------------------------
// 4 Concrete Node Bounds (RFC-014 §3.1, §7 & RFC-015 §3)
// ---------------------------------------------------------------------------

/// The 4 expanded concrete bounds delivered once by `PikaDO` onto `node.sqlite` `agent_controllers`
/// (`exec_floor`, `worktree_path`/`allocation_id`, `allowed_tools`, `allowed_memory_scopes`, plus
/// optional `max_turns`). Zero duplicate IAM evaluation runs on `pika-node`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConcreteNodeBounds {
    pub exec_floor: AgentExecFloor,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allocation_id: Option<String>,
    pub allowed_tools: Vec<String>,
    pub allowed_memory_scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<u32>,
}

/// Computes `ConcreteNodeBounds` strictly under `allow | deny` (`Ask -> Deny` via
/// `PolicyEffect::for_local_node()`), inserting `ask_user` for Bot-controlled Agents and excluding
/// `council` unless explicitly requested in `opt_in_tools`.
pub fn resolve_concrete_node_bounds(
    ctx: &PolicyContext,
    node_ceiling: NodeCloudControlMode,
    worktree_path: Option<String>,
    allocation_id: Option<String>,
    max_turns: Option<u32>,
    opt_in_tools: &[&str],
) -> Result<ConcreteNodeBounds, PolicyError> {
    resolve_concrete_node_bounds_inner(
        ctx,
        node_ceiling,
        None,
        worktree_path,
        allocation_id,
        max_turns,
        opt_in_tools,
    )
}

/// Variant of `resolve_concrete_node_bounds` used after an explicit owner single-shot approval in
/// `ConversationDO` (`approved_floor` promotes `Ask` — NEVER `Deny` — up to the approved floor,
/// still strictly bounded by `node_ceiling`, `Deny` cells, untrusted memory isolation, and
/// `ask_user` only for Bot-controlled Agents).
pub fn resolve_concrete_node_bounds_after_approval(
    ctx: &PolicyContext,
    node_ceiling: NodeCloudControlMode,
    approved_floor: AgentExecFloor,
    worktree_path: Option<String>,
    allocation_id: Option<String>,
    max_turns: Option<u32>,
    opt_in_tools: &[&str],
) -> Result<ConcreteNodeBounds, PolicyError> {
    resolve_concrete_node_bounds_inner(
        ctx,
        node_ceiling,
        Some(approved_floor),
        worktree_path,
        allocation_id,
        max_turns,
        opt_in_tools,
    )
}

fn resolve_concrete_node_bounds_inner(
    ctx: &PolicyContext,
    node_ceiling: NodeCloudControlMode,
    owner_approved_floor: Option<AgentExecFloor>,
    worktree_path: Option<String>,
    allocation_id: Option<String>,
    max_turns: Option<u32>,
    opt_in_tools: &[&str],
) -> Result<ConcreteNodeBounds, PolicyError> {
    if ctx.actor.is_bot() && ctx.origin.is_direct_e2e() {
        return Err(PolicyError::Denied {
            reason: "bot_cannot_use_e2e_origin".to_owned(),
        });
    }
    if ctx.actor.is_bot() && ctx.trigger_kind.expected_trust_class() != ctx.trust_class {
        return Err(PolicyError::TriggerTrustMismatch {
            trigger_kind: ctx.trigger_kind,
            trust_class: ctx.trust_class,
        });
    }
    if node_ceiling == NodeCloudControlMode::Off {
        return Err(PolicyError::NodeCloudControlOff);
    }

    // Fail closed if any unknown tool is requested via `opt_in_tools`.
    for &tool in opt_in_tools {
        let _ = tool_to_capability(tool, None)?;
    }

    let floor_allowed = |floor: AgentExecFloor| -> bool {
        let cap = floor.capability();
        let target = PolicyTarget::for_context(cap, ctx);
        let decision = evaluate_policy(ctx, &target, Some(node_ceiling));
        match decision.effect {
            PolicyEffect::Allow => true,
            PolicyEffect::Ask => owner_approved_floor.is_some_and(|approved| floor <= approved),
            PolicyEffect::Deny => false,
        }
    };

    let exec_floor = if floor_allowed(AgentExecFloor::Full) {
        AgentExecFloor::Full
    } else if floor_allowed(AgentExecFloor::ProposeOnly) {
        AgentExecFloor::ProposeOnly
    } else if floor_allowed(AgentExecFloor::ReadOnly) {
        AgentExecFloor::ReadOnly
    } else {
        let read_decision = evaluate_policy(
            ctx,
            &PolicyTarget::for_context(Capability::AgentExecRead, ctx),
            Some(node_ceiling),
        );
        return Err(PolicyError::NodeExecutionDenied {
            reason: read_decision.reason.to_owned(),
        });
    };

    let mut allowed = BTreeSet::<String>::new();

    // Local read-only tools (`agent:exec_read`).
    for &tool in LOCAL_NODE_READ_TOOLS {
        allowed.insert(tool.to_owned());
    }

    // `magpie_quota`: requires trusted context + `bot:config_read` + `node:capabilities`.
    if ctx.trust_class.is_trusted()
        && evaluate_policy(
            ctx,
            &PolicyTarget::for_context(Capability::BotConfigRead, ctx),
            Some(node_ceiling),
        )
        .effect
        .for_local_node()
        .is_allowed()
        && evaluate_policy(
            ctx,
            &PolicyTarget::for_context(Capability::NodeCapabilities, ctx),
            Some(node_ceiling),
        )
        .effect
        .for_local_node()
        .is_allowed()
    {
        allowed.insert("magpie_quota".to_owned());
    }

    // Local mutating/execution tools (`agent:exec_propose | agent:exec_full`).
    if exec_floor >= AgentExecFloor::ProposeOnly {
        for &tool in LOCAL_NODE_PROPOSE_TOOLS {
            allowed.insert(tool.to_owned());
        }
    }

    let local_allow = |cap: Capability| -> bool {
        evaluate_policy(ctx, &PolicyTarget::for_context(cap, ctx), Some(node_ceiling))
            .effect
            .for_local_node()
            .is_allowed()
    };

    // Opt-in tools (`council` only when opted in; `ask_user` is inserted for Bot-controlled Agents
    // below; `agent_browser`/`agent_desktop` still strictly bounded by policy + node ceiling).
    for &opt in opt_in_tools {
        match opt {
            "ask_user" => {
                // Availability is decided below (`ask_user` for Bot-controlled Agents only).
            }
            "council" => {
                allowed.insert("council".to_owned());
            }
            "agent_browser" if local_allow(Capability::ToolBrowser) => {
                allowed.insert("agent_browser".to_owned());
            }
            "agent_desktop" if local_allow(Capability::ToolDesktop) => {
                allowed.insert("agent_desktop".to_owned());
            }
            _ => {}
        }
    }

    // Local-agent Cloud tools provided by `packages/agent-modules/pika/*` (`document_*`,
    // `memory_*`, `recall_*`, `relay_*`), strictly filtered by `.for_local_node() == Allow`.

    if local_allow(Capability::DocList) {
        allowed.insert("document_list".to_owned());
    }
    if local_allow(Capability::DocCreate) {
        allowed.insert("document_create".to_owned());
    }
    if local_allow(Capability::DocRead) {
        for tool in [
            "document_read",
            "document_links",
            "document_picture",
            "document_output",
            "document_comments",
        ] {
            allowed.insert(tool.to_owned());
        }
    }
    if local_allow(Capability::DocComment) {
        allowed.insert("document_reply".to_owned());
    }
    // `document_edit` / `document_script` are available locally whenever Review mode (`doc:propose`)
    // OR Direct mode (`doc:edit`/`doc:script`) is locally allowed (`PikaDO` enforces the exact mode
    // per turn via turn-specific attribution, `Astra F3`).
    if local_allow(Capability::DocPropose) || local_allow(Capability::DocEdit) {
        allowed.insert("document_edit".to_owned());
    }
    if local_allow(Capability::DocPropose) || local_allow(Capability::DocScript) {
        allowed.insert("document_script".to_owned());
    }
    if local_allow(Capability::DocUpload) {
        allowed.insert("document_upload".to_owned());
    }
    if local_allow(Capability::MemoryBotRead) {
        allowed.insert("memory_read".to_owned());
    }
    if local_allow(Capability::MemoryBotWrite) {
        allowed.insert("memory_save".to_owned());
    }
    if local_allow(Capability::MemoryForget) {
        allowed.insert("memory_forget".to_owned());
    }
    if local_allow(Capability::RecallRead) {
        for tool in ["recall_search", "recall_read", "recall_herder"] {
            allowed.insert(tool.to_owned());
        }
    }
    if local_allow(Capability::AgentList) {
        allowed.insert("relay_list".to_owned());
    }
    if local_allow(Capability::RelayStatus) {
        allowed.insert("relay_status".to_owned());
    }
    if local_allow(Capability::ActorMessage) || local_allow(Capability::RoomPost) {
        allowed.insert("relay_send".to_owned());
    }
    if local_allow(Capability::RoomList)
        || local_allow(Capability::RoomRead)
        || local_allow(Capability::RoomPost)
    {
        allowed.insert("relay_room".to_owned());
    }

    // `ask_user` is available to a Bot-controlled Agent (the daemon routes the question to the Bot
    // first); `tool_to_capability` still denies it to the Bot itself.
    if ctx.actor.is_bot() {
        allowed.insert("ask_user".to_owned());
    }

    let allowed_memory_scopes = match &ctx.actor {
        Actor::Bot { .. } => resolve_bot_memory_visibility_for_context(ctx).allowed_read_scopes,
        Actor::Human => {
            let mut scopes = vec![USER_MEMORY_SCOPE.to_owned()];
            if let Some(proj) = ctx.project_id.as_deref() {
                scopes.push(project_memory_scope(proj));
            }
            scopes
        }
    };

    Ok(ConcreteNodeBounds {
        exec_floor,
        worktree_path,
        allocation_id,
        allowed_tools: allowed.into_iter().collect(),
        allowed_memory_scopes,
        max_turns,
    })
}

// ---------------------------------------------------------------------------
// Multi-Project Bot Memory Visibility & Prompt Budget (RFC-014 §4.1)
// ---------------------------------------------------------------------------

pub fn bot_memory_scope(bot_id: &str) -> String {
    format!("bot:{bot_id}")
}

pub fn project_memory_scope(project_id: &str) -> String {
    format!("project:{project_id}")
}

pub fn room_memory_scope(room_name: &str) -> String {
    format!("room:{room_name}")
}

/// Validates the hard save-time `<= 8,192` UTF-8 byte cap on `SOUL.md` (`RFC-014` §4.1).
pub fn validate_soul_md(soul_md: &str) -> Result<(), PolicyError> {
    let actual_bytes = soul_md.len();
    if actual_bytes > SOUL_MD_MAX_BYTES {
        return Err(PolicyError::SoulTooLarge {
            actual_bytes,
            max_bytes: SOUL_MD_MAX_BYTES,
        });
    }
    Ok(())
}

/// Resolved Bot memory visibility snapshot (`bot_projects ∩ Conversation.projectId? ∩ trustClass`,
/// `RFC-014` §4.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotMemoryVisibility {
    pub auto_inject_scopes: Vec<String>,
    pub allowed_read_scopes: Vec<String>,
    pub allowed_write_scopes: Vec<String>,
    pub require_proposal_for_bot_write: bool,
}

/// Resolves Bot memory visibility according to `RFC-014` §4.1 & `DOMAIN.md` §4.3:
///
/// - **`UntrustedExternal` (strict precedence over `conv_project_id`):**
///   auto-injects `bot:<id>` ONLY; allowed read `bot:<id>` ONLY; direct `bot_write` denied
///   (`require_proposal_for_bot_write = true`, must use `bot_propose_memory`).
/// - **`OwnerTrusted` + `Some(proj)`:**
///   auto-injects `bot:<id>` + `project:<proj>` (iff `proj` is in `bot_projects`);
///   `memory:project_*` & `recall:read` restricted strictly to `proj`.
/// - **`OwnerTrusted` + `None` (unscoped):**
///   auto-injects `bot:<id>` ONLY; on-demand `memory_read` / `recall` allowed across all
///   `bot_projects`.
pub fn resolve_bot_memory_visibility(
    bot_id: &str,
    bot_projects: &[String],
    conv_project_id: Option<&str>,
    trust_class: TrustClass,
    trigger_kind: TriggerKind,
) -> BotMemoryVisibility {
    let bot_scope = bot_memory_scope(bot_id);

    // Untrusted takes strict precedence over `conv_project_id` (and over mismatched args).
    if trust_class.is_untrusted() || trigger_kind.expected_trust_class().is_untrusted() {
        return BotMemoryVisibility {
            auto_inject_scopes: vec![bot_scope.clone()],
            allowed_read_scopes: vec![bot_scope],
            allowed_write_scopes: Vec::new(),
            require_proposal_for_bot_write: true,
        };
    }

    let effective_projects: Vec<String> = match conv_project_id {
        Some(proj) => {
            if bot_projects.iter().any(|p| p == proj) {
                vec![proj.to_owned()]
            } else {
                Vec::new()
            }
        }
        None => {
            let dedup: BTreeSet<&str> = bot_projects.iter().map(String::as_str).collect();
            dedup.into_iter().map(str::to_owned).collect()
        }
    };

    let mut auto_inject_scopes = vec![bot_scope.clone()];
    if let Some(proj) = conv_project_id
        && effective_projects.iter().any(|p| p == proj)
        && trigger_effect(trigger_kind, Capability::MemoryProjectRead).is_allowed()
    {
        auto_inject_scopes.push(project_memory_scope(proj));
    }

    let mut allowed_read_scopes = vec![bot_scope.clone()];
    if trigger_effect(trigger_kind, Capability::MemoryUserRead).is_allowed() {
        allowed_read_scopes.push(USER_MEMORY_SCOPE.to_owned());
    }
    if trigger_effect(trigger_kind, Capability::MemoryProjectRead).is_allowed() {
        for proj in &effective_projects {
            allowed_read_scopes.push(project_memory_scope(proj));
        }
    }

    let mut allowed_write_scopes = Vec::new();
    let bot_write_allowed = trigger_effect(trigger_kind, Capability::MemoryBotWrite).is_allowed();
    if bot_write_allowed {
        allowed_write_scopes.push(bot_scope);
    }
    if trigger_effect(trigger_kind, Capability::MemoryUserWrite).is_allowed() {
        allowed_write_scopes.push(USER_MEMORY_SCOPE.to_owned());
    }
    if trigger_effect(trigger_kind, Capability::MemoryProjectWrite).is_allowed() {
        for proj in &effective_projects {
            allowed_write_scopes.push(project_memory_scope(proj));
        }
    }

    BotMemoryVisibility {
        auto_inject_scopes,
        allowed_read_scopes,
        allowed_write_scopes,
        require_proposal_for_bot_write: !bot_write_allowed,
    }
}

/// Context-aware memory visibility helper that additionally applies `BotPreset` write restrictions
/// and includes `room:<target_room>` when `memory:room_read` / `memory:room_write` is allowed.
pub fn resolve_bot_memory_visibility_for_context(ctx: &PolicyContext) -> BotMemoryVisibility {
    let Some(bot_id) = ctx.actor.bot_id() else {
        let mut scopes = vec![USER_MEMORY_SCOPE.to_owned()];
        if let Some(proj) = ctx.project_id.as_deref() {
            scopes.push(project_memory_scope(proj));
        }
        return BotMemoryVisibility {
            auto_inject_scopes: scopes.clone(),
            allowed_read_scopes: scopes.clone(),
            allowed_write_scopes: scopes,
            require_proposal_for_bot_write: false,
        };
    };

    let mut vis = resolve_bot_memory_visibility(
        bot_id,
        &ctx.bot_projects,
        ctx.project_id.as_deref(),
        ctx.trust_class,
        ctx.trigger_kind,
    );

    if ctx.trust_class.is_untrusted() || ctx.trigger_kind.expected_trust_class().is_untrusted() {
        return vis;
    }

    // Apply preset restrictions to write scopes.
    let user_write_ok =
        base_policy_effect(ctx.preset, ctx.trigger_kind, Capability::MemoryUserWrite).is_allowed();
    let project_write_ok =
        base_policy_effect(ctx.preset, ctx.trigger_kind, Capability::MemoryProjectWrite)
            .is_allowed();
    vis.allowed_write_scopes.retain(|scope| {
        if scope == USER_MEMORY_SCOPE {
            user_write_ok
        } else if scope.starts_with("project:") {
            project_write_ok
        } else {
            true
        }
    });

    // Include `room:<target_room>` when scoped room memory read/write is permitted.
    if let Some(room) = ctx.target_room.as_deref() {
        let room_scope = room_memory_scope(room);
        let read_target = PolicyTarget::for_context(Capability::MemoryRoomRead, ctx).with_room(room);
        if evaluate_policy(ctx, &read_target, None).effect.is_allowed()
            && !vis.allowed_read_scopes.contains(&room_scope)
        {
            vis.allowed_read_scopes.push(room_scope.clone());
        }
        let write_target =
            PolicyTarget::for_context(Capability::MemoryRoomWrite, ctx).with_room(room);
        if evaluate_policy(ctx, &write_target, None).effect.is_allowed()
            && !vis.allowed_write_scopes.contains(&room_scope)
        {
            vis.allowed_write_scopes.push(room_scope);
        }
    }

    vis
}

/// Conservative UTF-8 byte -> token estimator (`ceil(bytes / 3)`).
pub const fn estimate_tokens_conservative(utf8_bytes: usize) -> usize {
    utf8_bytes.div_ceil(CONSERVATIVE_BYTES_PER_TOKEN)
}

/// Outcome of the first-turn `4,096`-token system prompt budget check (`RFC-014` §4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PromptBudgetOutcome {
    WithinBudget {
        mandatory_tokens: usize,
        pinned_tokens: usize,
        total_tokens: usize,
        remaining_pinned_tokens: usize,
        max_pinned_memory_bytes: usize,
        allowed_pinned_memory_bytes: usize,
        pinned_memory_truncated: bool,
    },
    PromptBudgetExceeded {
        mandatory_tokens: usize,
        budget_tokens: usize,
        mandatory_bytes: usize,
    },
}

impl PromptBudgetOutcome {
    pub const fn is_within_budget(self) -> bool {
        matches!(self, Self::WithinBudget { .. })
    }

    pub const fn is_exceeded(self) -> bool {
        matches!(self, Self::PromptBudgetExceeded { .. })
    }

    pub fn into_result(self) -> Result<Self, PolicyError> {
        match self {
            Self::WithinBudget { .. } => Ok(self),
            Self::PromptBudgetExceeded {
                mandatory_tokens,
                budget_tokens,
                mandatory_bytes,
            } => Err(PolicyError::PromptBudgetExceeded {
                mandatory_tokens,
                budget_tokens,
                mandatory_bytes,
            }),
        }
    }
}

/// Checks the separated Bot first-turn prompt budgets using conservative `ceil(bytes / 3)`
/// estimation (`RFC-014` §4.1, mirroring `workers/pika-conv/src/admission.ts`):
///
/// - Persona & memory allowance (`4,096` tokens): `baseSystemPrompt + pinned language + SOUL.md +
///   pinned memory_notes`. Pinned memory truncates first; if `base + soul > 4,096` estimated
///   tokens, fails fast with `PromptBudgetOutcome::PromptBudgetExceeded`.
/// - Tool schema ceiling (`12,288` tokens): selected tool schema bytes must fit on their own,
///   failing fast with `PromptBudgetOutcome::PromptBudgetExceeded` when exceeded.
pub const fn check_prompt_budget(
    base_system_bytes: usize,
    tool_schemas_bytes: usize,
    soul_md_bytes: usize,
    pinned_memory_bytes: usize,
) -> PromptBudgetOutcome {
    let mandatory_bytes = base_system_bytes.saturating_add(soul_md_bytes);
    let mandatory_tokens = estimate_tokens_conservative(mandatory_bytes);

    if mandatory_tokens > PROMPT_BUDGET_RESERVE_TOKENS {
        return PromptBudgetOutcome::PromptBudgetExceeded {
            mandatory_tokens,
            budget_tokens: PROMPT_BUDGET_RESERVE_TOKENS,
            mandatory_bytes,
        };
    }

    let schema_tokens = estimate_tokens_conservative(tool_schemas_bytes);
    if schema_tokens > BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS {
        return PromptBudgetOutcome::PromptBudgetExceeded {
            mandatory_tokens: schema_tokens,
            budget_tokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
            mandatory_bytes: tool_schemas_bytes,
        };
    }

    let remaining_pinned_tokens = PROMPT_BUDGET_RESERVE_TOKENS - mandatory_tokens;
    let max_pinned_memory_bytes =
        remaining_pinned_tokens.saturating_mul(CONSERVATIVE_BYTES_PER_TOKEN);
    let allowed_pinned_memory_bytes = if pinned_memory_bytes <= max_pinned_memory_bytes {
        pinned_memory_bytes
    } else {
        max_pinned_memory_bytes
    };
    let pinned_memory_truncated = pinned_memory_bytes > max_pinned_memory_bytes;
    let pinned_tokens = estimate_tokens_conservative(allowed_pinned_memory_bytes);
    let total_tokens = mandatory_tokens + pinned_tokens;

    PromptBudgetOutcome::WithinBudget {
        mandatory_tokens,
        pinned_tokens,
        total_tokens,
        remaining_pinned_tokens,
        max_pinned_memory_bytes,
        allowed_pinned_memory_bytes,
        pinned_memory_truncated,
    }
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capability_indices_and_roundtrips_are_contiguous() {
        assert_eq!(ALL_CAPABILITIES.len(), Capability::COUNT);
        for (idx, &cap) in ALL_CAPABILITIES.iter().enumerate() {
            assert_eq!(cap.index(), idx, "index mismatch for {cap:?}");
            assert_eq!(Capability::parse(cap.as_str()), Some(cap));
            let json = serde_json::to_string(&cap).unwrap();
            let decoded: Capability = serde_json::from_str(&json).unwrap();
            assert_eq!(decoded, cap);
        }
    }

    #[test]
    fn preset_and_trigger_indices_and_serde_roundtrip() {
        for (idx, &preset) in ALL_BOT_PRESETS.iter().enumerate() {
            assert_eq!(preset.index(), idx);
            assert_eq!(BotPreset::parse(preset.as_str()), Some(preset));
        }
        assert_eq!(BotPreset::default(), BotPreset::Proposer);

        for (idx, &trigger) in ALL_TRIGGER_KINDS.iter().enumerate() {
            assert_eq!(trigger.index(), idx);
            assert_eq!(TriggerKind::parse(trigger.as_str()), Some(trigger));
        }

        assert_eq!(
            serde_json::to_string(&Actor::Human).unwrap(),
            r#"{"kind":"human","id":"owner"}"#
        );
        assert_eq!(
            serde_json::from_str::<Actor>(r#"{"kind":"human","id":"owner"}"#).unwrap(),
            Actor::Human
        );
        assert_eq!(
            serde_json::to_string(&Actor::bot("bot_01J")).unwrap(),
            r#"{"kind":"bot","id":"bot_01J"}"#
        );
        assert_eq!(Actor::Human.urn().as_str(), "actor:human:owner");
        assert_eq!(Actor::bot("bot_01J").urn().as_str(), "actor:bot:bot_01J");
        assert_eq!(
            Actor::from_urn("actor:bot:bot_01J").unwrap(),
            Actor::bot("bot_01J")
        );
        assert!(PrincipalUrn::parse("actor:bot:").is_err());
        assert!(PrincipalUrn::parse("actor:human:other").is_err());
    }

    #[test]
    fn node_cloud_control_mode_defaults_and_fail_closed() {
        assert_eq!(
            NodeCloudControlMode::default(),
            NodeCloudControlMode::ProposeOnly
        );
        assert_eq!(
            serde_json::to_string(&NodeCloudControlMode::ProposeOnly).unwrap(),
            r#""propose-only""#
        );
        assert_eq!(
            NodeCloudControlMode::parse_or_fail_closed(None),
            NodeCloudControlMode::ProposeOnly
        );
        assert_eq!(
            NodeCloudControlMode::parse_or_fail_closed(Some("full")),
            NodeCloudControlMode::Full
        );
        assert_eq!(
            NodeCloudControlMode::parse_or_fail_closed(Some("invalid-garbage")),
            NodeCloudControlMode::Off
        );
    }

    #[test]
    fn policy_effect_lattice_laws() {
        use PolicyEffect::{Allow, Ask, Deny};
        let all = [Deny, Ask, Allow];
        assert!(Deny < Ask && Ask < Allow);
        for &a in &all {
            assert_eq!(a.stricter(a), a);
            for &b in &all {
                assert_eq!(a.stricter(b), b.stricter(a));
                assert_eq!(a.stricter(b), a.min(b));
                for &c in &all {
                    assert_eq!(a.stricter(b).stricter(c), a.stricter(b.stricter(c)));
                }
            }
        }
        assert_eq!(Allow.for_local_node(), Allow);
        assert_eq!(Ask.for_local_node(), Deny);
        assert_eq!(Deny.for_local_node(), Deny);
    }

    #[test]
    fn all_declared_tools_resolve_cleanly() {
        for &tool in ALL_DECLARED_TOOLS {
            assert!(
                tool_to_capability(tool, None).is_ok(),
                "declared tool {tool} failed to resolve"
            );
        }
    }

    #[test]
    fn memory_scope_kind_parse_scope_key_and_default_user_mapping() {
        assert_eq!(
            MemoryScopeKind::parse_scope_key("user"),
            Some((MemoryScopeKind::User, None))
        );
        assert_eq!(
            MemoryScopeKind::parse_scope_key("bot:bot_01J"),
            Some((MemoryScopeKind::Bot, Some("bot_01J")))
        );
        assert_eq!(
            MemoryScopeKind::parse_scope_key("project:proj_1"),
            Some((MemoryScopeKind::Project, Some("proj_1")))
        );
        assert_eq!(
            MemoryScopeKind::parse_scope_key("room:ops-1"),
            Some((MemoryScopeKind::Room, Some("ops-1")))
        );
        for bad in [
            "",
            " user",
            "bot:",
            "bot:bad/id",
            "project:",
            "project:a:b",
            "room:",
            "room:bad room",
            "repo:https://github.com/org/repo",
            "other:foo",
        ] {
            assert_eq!(MemoryScopeKind::parse_scope_key(bad), None, "{bad:?}");
        }

        // Omitted memory_scope defaults fail-closed to User scope.
        assert_eq!(
            tool_to_capability("memory_read", None).unwrap().capabilities(),
            &[Capability::MemoryUserRead]
        );
        assert_eq!(
            tool_to_capability("memory_save", None).unwrap().capabilities(),
            &[Capability::MemoryUserWrite]
        );
    }
}
