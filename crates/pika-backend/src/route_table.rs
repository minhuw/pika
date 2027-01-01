//! Canonical `matchit 0.7` route table and Stage 1 / Stage 3 structural & query rules shared
//! across Native (`crates/pika-server`), `PikaDO`, and Cloudflare `EdgeWorker` (`RFC-009` §6.2).

use std::sync::OnceLock;

use pika_core::read_pin::ReadScope;

use crate::api_error::ApiError;
use crate::auth::{WorkerConfig, check_json_content_type};
use crate::cloud_auth::validate_conversation_id;
use crate::handlers::{HttpResponse, pct_decode};
use crate::query::{
    QueryParams, parse_agent_memory_search_limit, parse_agent_memory_view,
    parse_arena_matches_query, parse_attention_list_query, parse_bot_runs_limit,
    parse_cloud_conversations_list_query,
    parse_cloud_delete_query, parse_cloud_events_query, parse_cloud_internal_conv_id_query,
    parse_cloud_internal_memory_query, parse_cloud_messages_query, parse_entries_query,
    parse_extension_usage_days, parse_herder_detail_query, parse_herder_list_query,
    parse_raw_omit_memory, parse_relay_events_limit, parse_relay_room_detail_query,
    parse_relay_rooms_include_archived, parse_search_query, parse_session_list_query,
    parse_statistics_query, parse_telemetry_days, parse_turns_query_params, parse_updates_since,
    parse_usage_query,
};
use crate::routing::normalize_path;

/// Maximum body bytes allowed on empty-body/`{}` POST action routes (`seal`, `archive-repair`).
pub const MAX_EMPTY_ACTION_BODY_BYTES: usize = 64;

/// Validates an empty-body (`0 B`) or empty-JSON-object (`{}` with `application/json`) request body
/// bounded to `<= 64 B` (`RFC-010` §4.2.5 / §4.4.2).
pub fn parse_empty_or_empty_json_object_body(
    body: &[u8],
    content_type: Option<&str>,
) -> Result<(), ApiError> {
    if body.len() > MAX_EMPTY_ACTION_BODY_BYTES {
        return Err(ApiError::payload_too_large().with_message(format!(
            "request body exceeds {MAX_EMPTY_ACTION_BODY_BYTES} bytes"
        )));
    }
    if body.is_empty() {
        if let Some(ct) = content_type {
            let trimmed = ct.trim();
            if !trimmed.is_empty() {
                check_json_content_type(Some(trimmed)).map_err(ApiError::from)?;
            }
        }
        return Ok(());
    }
    check_json_content_type(content_type).map_err(ApiError::from)?;
    let parsed: serde_json::Value = serde_json::from_slice(body)
        .map_err(|_| ApiError::bad_request("request body must be empty or {}"))?;
    match parsed {
        serde_json::Value::Object(map) if map.is_empty() => Ok(()),
        _ => Err(ApiError::bad_request("request body must be empty or {}")),
    }
}

/// Every recognized HTTP / WebSocket route in Pika.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RouteId {
    // Internal & health
    InternalTailIngest,
    InternalCloudConvConfig,
    InternalCloudConvMeta,
    InternalCloudConvIngestStageLine,
    InternalCloudConvIngestBatch,
    InternalCloudConvMemory,
    Health,

    // Namespace 1: /api/node/*
    NodeWs,
    NodeJoin,
    NodeIngestStageLine,
    NodeIngestBatch,
    NodeSyncProviders,
    NodeSyncProvidersAck,
    NodeSyncBots,
    NodeSyncBotDeliveryAck,
    NodeSyncBotMemory,
    NodeSyncBotRuns,
    NodeSyncBotRun,
    NodeSyncBotNeeds,
    NodeSyncBotNeed,
    NodeRelaySessions,
    NodeRelayRooms,
    NodeRelayRoom,
    AgentSessions,
    AgentSession,
    AgentSessionEntries,
    AgentSessionTree,
    AgentSessionTurns,
    AgentSessionTrace,
    AgentFacets,
    AgentTree,
    AgentStatistics,
    AgentUsage,
    AgentSearch,
    AgentHerderRuns,
    AgentHerderRun,
    AgentMemory,
    AgentMemoryRooms,
    AgentMemorySearch,
    AgentMemoryNotes,
    AgentMemoryNoteForget,
    AgentMemoryUsed,
    AgentMemoryDreamLease,
    AgentMemoryDreamRenew,
    AgentMemoryDreamCommit,
    AgentMemoryDreamRelease,
    AgentDocuments,
    AgentDocument,

    // Namespace 2: /api/public/*
    PublicWebhook,
    PublicStatistics,
    PublicUsage,
    PublicVisitorView,
    PublicSessions,
    PublicSession,
    PublicSessionTree,
    PublicSessionEntries,
    PublicSessionEntryRaw,
    PublicSessionEntryImage,
    PublicSessionUpdates,
    PublicSessionTurns,
    PublicSessionTrace,
    PublicSessionExport,
    PublicFacets,
    PublicTree,
    PublicSearch,

    // Namespace 3: /auth/*
    AuthClientAuthorize,
    AuthClientsToken,

    // Namespace 4: /api/v1/*
    OwnerNodeBrowserWs,
    OwnerMe,
    OwnerLogin,
    OwnerLogout,
    OwnerModelCatalog,
    OwnerAuthSessions,
    OwnerAuthSessionsRevokeAll,
    OwnerAuthSession,
    OwnerAuthClients,
    OwnerAuthClientsSelf,
    OwnerAuthClient,
    OwnerTelemetry,
    OwnerAgentReads,
    OwnerRtcIceServers,
    OwnerNodes,
    OwnerNodesJoinTickets,
    OwnerNode,
    OwnerNodeCloudControl,
    OwnerNodeAgentAssign,
    OwnerNodeAgentTakeOver,
    OwnerSessions,
    OwnerSession,
    OwnerSessionDeletion,
    OwnerSessionTree,
    OwnerSessionEntries,
    OwnerSessionEntryRaw,
    OwnerSessionEntryImage,
    OwnerSessionUpdates,
    OwnerSessionTurns,
    OwnerSessionTrace,
    OwnerSessionExport,
    OwnerFacets,
    OwnerTree,
    OwnerStatistics,
    OwnerUsage,
    OwnerSearch,
    OwnerArenaMatches,
    OwnerHerderRuns,
    OwnerHerderRun,
    OwnerExtensionUsage,
    OwnerVisitorOrigins,
    OwnerSettingsMagpie,
    OwnerSettingsProviders,
    OwnerSettingsCloudProviders,
    OwnerSettingsCloudMcp,
    OwnerSettingsPublishing,
    OwnerCloudModels,
    OwnerCloudQuota,
    OwnerCloudConversations,
    OwnerCloudConversation,
    OwnerCloudConversationSeal,
    OwnerCloudConversationExport,
    OwnerCloudConversationArchiveRepair,
    OwnerCloudConversationMessages,
    OwnerCloudConversationCommands,
    OwnerCloudConversationEvents,
    OwnerDocuments,
    OwnerDocumentsTrash,
    OwnerDocumentsGraph,
    OwnerDocumentsFolders,
    OwnerDocumentsFolderRename,
    OwnerDocumentsResolve,
    OwnerDocument,
    OwnerDocumentLinks,
    OwnerDocumentFolder,
    OwnerDocumentLive,
    OwnerDocumentRestore,
    OwnerDocumentPurge,
    OwnerDocumentCsvPreview,
    OwnerProjects,
    OwnerProjectsDeletion,
    OwnerProjectsAdoptCandidates,
    OwnerProjectsAdoptLocal,
    OwnerProject,
    OwnerProjectRepos,
    OwnerProjectRepo,
    OwnerMemory,
    OwnerMemoryNotes,
    OwnerMemoryNote,
    OwnerMemoryNoteRevisions,
    OwnerMemoryBatches,
    OwnerMemoryBatchRevert,
    OwnerBots,
    OwnerBot,
    OwnerBotStop,
    OwnerBotPause,
    OwnerBotResume,
    OwnerBotPauseStatus,
    OwnerBotProjects,
    OwnerBotProject,
    OwnerBotMove,
    OwnerBotMemoryUndo,
    OwnerBotAutomations,
    OwnerBotAutomation,
    OwnerBotWebhooks,
    OwnerBotWebhook,
    OwnerBotWebhookRotate,
    OwnerBotWebhookDeliveries,
    OwnerBotRuns,
    OwnerBotNeeds,
    OwnerBotNeedResolve,
    OwnerBotItems,
    OwnerBotItem,
    OwnerAttention,
    OwnerAttentionItem,
    OwnerAttentionResolve,
    OwnerAttentionAck,
    OwnerRelaySessions,
    OwnerRelayRemembered,
    OwnerRelayEvents,
    OwnerRelayMessages,
    OwnerRelayRooms,
    OwnerRelayRoom,
    OwnerRelayRoomMembers,
    OwnerRelayRoomBoards,
    OwnerRelayBoard,
    OwnerWorkspaces,
    OwnerWorkspace,
    OwnerWorkspaceAssignAgent,
    OwnerAgents,
    OwnerDeckProjectKeys,
    OwnerDeckProjects,
    OwnerDeckProject,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MatchedRoute {
    pub id: RouteId,
    /// Raw (un-percent-decoded) captured path parameters in matchit insertion order.
    pub params: Vec<(String, String)>,
}

impl MatchedRoute {
    pub fn param_raw(&self, name: &str) -> Option<&str> {
        self.params
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    pub fn param_decoded(&self, name: &str) -> String {
        self.param_raw(name).map(pct_decode).unwrap_or_default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteMatch {
    Matched(MatchedRoute),
    NotFound,
    UiFallback,
}

/// Every pattern of the canonical route table, for the router and the tests that walk all routes.
pub fn route_entries() -> &'static [(&'static str, RouteId)] {
    &[
        // Internal & health
        ("/__internal/tail-ingest", RouteId::InternalTailIngest),
        (
            "/__internal/cloud-conv/config",
            RouteId::InternalCloudConvConfig,
        ),
        (
            "/__internal/cloud-conv/meta/:id",
            RouteId::InternalCloudConvMeta,
        ),
        (
            "/__internal/cloud-conv/ingest/stage-line",
            RouteId::InternalCloudConvIngestStageLine,
        ),
        (
            "/__internal/cloud-conv/ingest/batch",
            RouteId::InternalCloudConvIngestBatch,
        ),
        (
            "/__internal/cloud-conv/memory",
            RouteId::InternalCloudConvMemory,
        ),
        ("/api/health", RouteId::Health),
        // Namespace 1: /api/node/*
        ("/api/node/ws", RouteId::NodeWs),
        ("/api/node/join", RouteId::NodeJoin),
        ("/api/node/ingest/stage-line", RouteId::NodeIngestStageLine),
        ("/api/node/ingest/batch", RouteId::NodeIngestBatch),
        ("/api/node/sync/providers", RouteId::NodeSyncProviders),
        ("/api/node/sync/providers/ack", RouteId::NodeSyncProvidersAck),
        ("/api/node/sync/bots", RouteId::NodeSyncBots),
        (
            "/api/node/sync/bots/deliveries/:deliveryId/ack",
            RouteId::NodeSyncBotDeliveryAck,
        ),
        (
            "/api/node/sync/bots/:botId/memory",
            RouteId::NodeSyncBotMemory,
        ),
        ("/api/node/sync/bots/:botId/runs", RouteId::NodeSyncBotRuns),
        (
            "/api/node/sync/bots/:botId/runs/:runId",
            RouteId::NodeSyncBotRun,
        ),
        (
            "/api/node/sync/bots/:botId/needs",
            RouteId::NodeSyncBotNeeds,
        ),
        (
            "/api/node/sync/bots/:botId/needs/:needId",
            RouteId::NodeSyncBotNeed,
        ),
        ("/api/node/relay/sessions", RouteId::NodeRelaySessions),
        ("/api/node/relay/rooms", RouteId::NodeRelayRooms),
        ("/api/node/relay/rooms/:name", RouteId::NodeRelayRoom),
        ("/api/node/agent/sessions", RouteId::AgentSessions),
        ("/api/node/agent/sessions/:sid", RouteId::AgentSession),
        (
            "/api/node/agent/sessions/:sid/entries",
            RouteId::AgentSessionEntries,
        ),
        (
            "/api/node/agent/sessions/:sid/tree",
            RouteId::AgentSessionTree,
        ),
        (
            "/api/node/agent/sessions/:sid/turns",
            RouteId::AgentSessionTurns,
        ),
        (
            "/api/node/agent/sessions/:sid/trace",
            RouteId::AgentSessionTrace,
        ),
        ("/api/node/agent/facets", RouteId::AgentFacets),
        ("/api/node/agent/tree", RouteId::AgentTree),
        ("/api/node/agent/statistics", RouteId::AgentStatistics),
        ("/api/node/agent/usage", RouteId::AgentUsage),
        ("/api/node/agent/search", RouteId::AgentSearch),
        ("/api/node/agent/herder/runs", RouteId::AgentHerderRuns),
        ("/api/node/agent/herder/runs/:runId", RouteId::AgentHerderRun),
        ("/api/node/agent/memory", RouteId::AgentMemory),
        ("/api/node/agent/memory/rooms", RouteId::AgentMemoryRooms),
        ("/api/node/agent/memory/search", RouteId::AgentMemorySearch),
        ("/api/node/agent/memory/notes", RouteId::AgentMemoryNotes),
        (
            "/api/node/agent/memory/notes/:noteId/forget",
            RouteId::AgentMemoryNoteForget,
        ),
        ("/api/node/agent/memory/used", RouteId::AgentMemoryUsed),
        (
            "/api/node/agent/memory/dream/lease",
            RouteId::AgentMemoryDreamLease,
        ),
        (
            "/api/node/agent/memory/dream/:leaseId/renew",
            RouteId::AgentMemoryDreamRenew,
        ),
        (
            "/api/node/agent/memory/dream/:leaseId/commit",
            RouteId::AgentMemoryDreamCommit,
        ),
        (
            "/api/node/agent/memory/dream/:leaseId/release",
            RouteId::AgentMemoryDreamRelease,
        ),
        // Namespace 2: /api/public/*
        ("/api/public/webhooks/:hookId", RouteId::PublicWebhook),
        ("/api/public/statistics", RouteId::PublicStatistics),
        ("/api/public/usage", RouteId::PublicUsage),
        ("/api/public/visitor-view", RouteId::PublicVisitorView),
        ("/api/public/sessions", RouteId::PublicSessions),
        ("/api/public/sessions/:sid", RouteId::PublicSession),
        ("/api/public/sessions/:sid/tree", RouteId::PublicSessionTree),
        (
            "/api/public/sessions/:sid/entries",
            RouteId::PublicSessionEntries,
        ),
        (
            "/api/public/sessions/:sid/entries/:seq/raw",
            RouteId::PublicSessionEntryRaw,
        ),
        (
            "/api/public/sessions/:sid/entries/:seq/image/:idx",
            RouteId::PublicSessionEntryImage,
        ),
        (
            "/api/public/sessions/:sid/updates",
            RouteId::PublicSessionUpdates,
        ),
        (
            "/api/public/sessions/:sid/turns",
            RouteId::PublicSessionTurns,
        ),
        (
            "/api/public/sessions/:sid/trace",
            RouteId::PublicSessionTrace,
        ),
        (
            "/api/public/sessions/:sid/export",
            RouteId::PublicSessionExport,
        ),
        ("/api/public/facets", RouteId::PublicFacets),
        ("/api/public/tree", RouteId::PublicTree),
        ("/api/public/search", RouteId::PublicSearch),
        // Namespace 3: /auth/*
        ("/auth/client/authorize", RouteId::AuthClientAuthorize),
        ("/auth/clients/token", RouteId::AuthClientsToken),
        // Namespace 4: /api/v1/*
        ("/api/v1/node/connect", RouteId::OwnerNodeBrowserWs),
        ("/api/v1/me", RouteId::OwnerMe),
        ("/api/v1/login", RouteId::OwnerLogin),
        ("/api/v1/logout", RouteId::OwnerLogout),
        ("/api/v1/model-catalog", RouteId::OwnerModelCatalog),
        ("/api/v1/auth/sessions", RouteId::OwnerAuthSessions),
        (
            "/api/v1/auth/sessions/revoke-all",
            RouteId::OwnerAuthSessionsRevokeAll,
        ),
        ("/api/v1/auth/sessions/:sid", RouteId::OwnerAuthSession),
        ("/api/v1/auth/clients", RouteId::OwnerAuthClients),
        ("/api/v1/auth/clients/self", RouteId::OwnerAuthClientsSelf),
        ("/api/v1/auth/clients/:id", RouteId::OwnerAuthClient),
        ("/api/v1/telemetry", RouteId::OwnerTelemetry),
        ("/api/v1/agent-reads", RouteId::OwnerAgentReads),
        ("/api/v1/rtc/ice-servers", RouteId::OwnerRtcIceServers),
        ("/api/v1/nodes", RouteId::OwnerNodes),
        ("/api/v1/nodes/join-tickets", RouteId::OwnerNodesJoinTickets),
        ("/api/v1/nodes/:id", RouteId::OwnerNode),
        (
            "/api/v1/nodes/:id/cloud-control",
            RouteId::OwnerNodeCloudControl,
        ),
        (
            "/api/v1/nodes/:id/agents/:agentId/assign",
            RouteId::OwnerNodeAgentAssign,
        ),
        (
            "/api/v1/nodes/:id/agents/:agentId/take-over",
            RouteId::OwnerNodeAgentTakeOver,
        ),
        ("/api/v1/sessions", RouteId::OwnerSessions),
        ("/api/v1/sessions/:sid", RouteId::OwnerSession),
        (
            "/api/v1/sessions/:sid/deletion",
            RouteId::OwnerSessionDeletion,
        ),
        ("/api/v1/sessions/:sid/tree", RouteId::OwnerSessionTree),
        (
            "/api/v1/sessions/:sid/entries",
            RouteId::OwnerSessionEntries,
        ),
        (
            "/api/v1/sessions/:sid/entries/:seq/raw",
            RouteId::OwnerSessionEntryRaw,
        ),
        (
            "/api/v1/sessions/:sid/entries/:seq/image/:idx",
            RouteId::OwnerSessionEntryImage,
        ),
        (
            "/api/v1/sessions/:sid/updates",
            RouteId::OwnerSessionUpdates,
        ),
        ("/api/v1/sessions/:sid/turns", RouteId::OwnerSessionTurns),
        ("/api/v1/sessions/:sid/trace", RouteId::OwnerSessionTrace),
        ("/api/v1/sessions/:sid/export", RouteId::OwnerSessionExport),
        ("/api/v1/facets", RouteId::OwnerFacets),
        ("/api/v1/tree", RouteId::OwnerTree),
        ("/api/v1/statistics", RouteId::OwnerStatistics),
        ("/api/v1/usage", RouteId::OwnerUsage),
        ("/api/v1/search", RouteId::OwnerSearch),
        ("/api/v1/arena/matches", RouteId::OwnerArenaMatches),
        ("/api/v1/herder/runs", RouteId::OwnerHerderRuns),
        ("/api/v1/herder/runs/:runId", RouteId::OwnerHerderRun),
        ("/api/v1/extension-usage", RouteId::OwnerExtensionUsage),
        ("/api/v1/visitor-origins", RouteId::OwnerVisitorOrigins),
        ("/api/v1/settings/magpie", RouteId::OwnerSettingsMagpie),
        ("/api/v1/settings/providers", RouteId::OwnerSettingsProviders),
        (
            "/api/v1/settings/cloud-providers",
            RouteId::OwnerSettingsCloudProviders,
        ),
        ("/api/v1/settings/cloud-mcp", RouteId::OwnerSettingsCloudMcp),
        (
            "/api/v1/settings/publishing",
            RouteId::OwnerSettingsPublishing,
        ),
        ("/api/v1/cloud/models", RouteId::OwnerCloudModels),
        ("/api/v1/cloud/quota", RouteId::OwnerCloudQuota),
        (
            "/api/v1/cloud/conversations",
            RouteId::OwnerCloudConversations,
        ),
        (
            "/api/v1/cloud/conversations/:id",
            RouteId::OwnerCloudConversation,
        ),
        (
            "/api/v1/cloud/conversations/:id/seal",
            RouteId::OwnerCloudConversationSeal,
        ),
        (
            "/api/v1/cloud/conversations/:id/export",
            RouteId::OwnerCloudConversationExport,
        ),
        (
            "/api/v1/cloud/conversations/:id/archive-repair",
            RouteId::OwnerCloudConversationArchiveRepair,
        ),
        (
            "/api/v1/cloud/conversations/:id/messages",
            RouteId::OwnerCloudConversationMessages,
        ),
        (
            "/api/v1/cloud/conversations/:id/commands",
            RouteId::OwnerCloudConversationCommands,
        ),
        (
            "/api/v1/cloud/conversations/:id/events",
            RouteId::OwnerCloudConversationEvents,
        ),
        ("/api/v1/projects", RouteId::OwnerProjects),
        ("/api/v1/projects/deletion", RouteId::OwnerProjectsDeletion),
        (
            "/api/v1/projects/adopt-candidates",
            RouteId::OwnerProjectsAdoptCandidates,
        ),
        (
            "/api/v1/projects/adopt-local",
            RouteId::OwnerProjectsAdoptLocal,
        ),
        ("/api/v1/projects/:id", RouteId::OwnerProject),
        ("/api/v1/projects/:id/repos", RouteId::OwnerProjectRepos),
        (
            "/api/v1/projects/:id/repos/*repoKey",
            RouteId::OwnerProjectRepo,
        ),
        ("/api/v1/memory", RouteId::OwnerMemory),
        ("/api/v1/memory/notes", RouteId::OwnerMemoryNotes),
        ("/api/v1/memory/notes/:id", RouteId::OwnerMemoryNote),
        (
            "/api/v1/memory/notes/:id/revisions",
            RouteId::OwnerMemoryNoteRevisions,
        ),
        ("/api/v1/memory/batches", RouteId::OwnerMemoryBatches),
        (
            "/api/v1/memory/batches/:id/revert",
            RouteId::OwnerMemoryBatchRevert,
        ),
        ("/api/v1/bots", RouteId::OwnerBots),
        ("/api/v1/bots/:id", RouteId::OwnerBot),
        ("/api/v1/bots/:id/stop", RouteId::OwnerBotStop),
        ("/api/v1/bots/:id/pause", RouteId::OwnerBotPause),
        ("/api/v1/bots/:id/resume", RouteId::OwnerBotResume),
        (
            "/api/v1/bots/:id/pause-status",
            RouteId::OwnerBotPauseStatus,
        ),
        ("/api/v1/bots/:id/projects", RouteId::OwnerBotProjects),
        (
            "/api/v1/bots/:id/projects/:projectId",
            RouteId::OwnerBotProject,
        ),
        ("/api/v1/bots/:id/move", RouteId::OwnerBotMove),
        ("/api/v1/bots/:id/memory/undo", RouteId::OwnerBotMemoryUndo),
        ("/api/v1/bots/:id/automations", RouteId::OwnerBotAutomations),
        (
            "/api/v1/bots/:id/automations/:autoId",
            RouteId::OwnerBotAutomation,
        ),
        ("/api/v1/bots/:id/webhooks", RouteId::OwnerBotWebhooks),
        ("/api/v1/bots/:id/webhooks/:hookId", RouteId::OwnerBotWebhook),
        (
            "/api/v1/bots/:id/webhooks/:hookId/rotate",
            RouteId::OwnerBotWebhookRotate,
        ),
        (
            "/api/v1/bots/:id/webhooks/:hookId/deliveries",
            RouteId::OwnerBotWebhookDeliveries,
        ),
        ("/api/v1/bots/:id/runs", RouteId::OwnerBotRuns),
        ("/api/v1/bots/:id/needs", RouteId::OwnerBotNeeds),
        (
            "/api/v1/bots/:id/needs/:needId/resolve",
            RouteId::OwnerBotNeedResolve,
        ),
        ("/api/v1/bots/:id/items", RouteId::OwnerBotItems),
        ("/api/v1/bots/:id/items/:no", RouteId::OwnerBotItem),
        ("/api/v1/attention", RouteId::OwnerAttention),
        ("/api/v1/attention/ack", RouteId::OwnerAttentionAck),
        ("/api/v1/attention/:id", RouteId::OwnerAttentionItem),
        (
            "/api/v1/attention/:id/resolve",
            RouteId::OwnerAttentionResolve,
        ),
        ("/api/v1/relay/sessions", RouteId::OwnerRelaySessions),
        ("/api/v1/relay/remembered", RouteId::OwnerRelayRemembered),
        ("/api/v1/relay/events", RouteId::OwnerRelayEvents),
        ("/api/v1/relay/messages", RouteId::OwnerRelayMessages),
        ("/api/v1/relay/rooms", RouteId::OwnerRelayRooms),
        ("/api/v1/relay/rooms/:name", RouteId::OwnerRelayRoom),
        (
            "/api/v1/relay/rooms/:name/members",
            RouteId::OwnerRelayRoomMembers,
        ),
        (
            "/api/v1/relay/rooms/:name/boards",
            RouteId::OwnerRelayRoomBoards,
        ),
        ("/api/v1/relay/boards/:sid", RouteId::OwnerRelayBoard),
        ("/api/v1/workspaces", RouteId::OwnerWorkspaces),
        ("/api/v1/workspaces/:id", RouteId::OwnerWorkspace),
        (
            "/api/v1/workspaces/agents/:nodeId/:agentId",
            RouteId::OwnerWorkspaceAssignAgent,
        ),
        ("/api/v1/agents", RouteId::OwnerAgents),
        ("/api/v1/documents", RouteId::OwnerDocuments),
        ("/api/v1/documents/trash", RouteId::OwnerDocumentsTrash),
        ("/api/v1/documents/graph", RouteId::OwnerDocumentsGraph),
        ("/api/v1/documents/folders", RouteId::OwnerDocumentsFolders),
        (
            "/api/v1/documents/folders/rename",
            RouteId::OwnerDocumentsFolderRename,
        ),
        ("/api/v1/documents/resolve", RouteId::OwnerDocumentsResolve),
        ("/api/v1/documents/:id", RouteId::OwnerDocument),
        ("/api/v1/documents/:id/links", RouteId::OwnerDocumentLinks),
        ("/api/v1/documents/:id/folder", RouteId::OwnerDocumentFolder),
        ("/api/v1/documents/:id/live", RouteId::OwnerDocumentLive),
        ("/api/v1/documents/:id/restore", RouteId::OwnerDocumentRestore),
        ("/api/v1/documents/:id/purge", RouteId::OwnerDocumentPurge),
        ("/api/v1/documents/:id/commands", RouteId::OwnerDocument),
        ("/api/v1/documents/:id/export", RouteId::OwnerDocument),
        ("/api/v1/documents/:id/versions", RouteId::OwnerDocument),
        (
            "/api/v1/documents/:id/versions/:version/state",
            RouteId::OwnerDocument,
        ),
        ("/api/v1/documents/:id/assets/:asset", RouteId::OwnerDocument),
        ("/api/v1/documents/:id/csv/preview", RouteId::OwnerDocumentCsvPreview),
        ("/api/v1/documents/:id/csv/export", RouteId::OwnerDocument),
        ("/api/v1/documents/:id/csv/imports/:import", RouteId::OwnerDocument),
        ("/api/v1/documents/:id/csv/imports/:import/commit", RouteId::OwnerDocument),
        ("/api/v1/documents/:id/csv/imports/:import/chunks/:index", RouteId::OwnerDocument),
        ("/api/node/agent/documents", RouteId::AgentDocuments),
        (
            "/api/node/agent/documents/:id/:action",
            RouteId::AgentDocument,
        ),
        (
            "/api/v1/workspace/project-keys",
            RouteId::OwnerDeckProjectKeys,
        ),
        ("/api/v1/workspace/projects", RouteId::OwnerDeckProjects),
        ("/api/v1/workspace/projects/*key", RouteId::OwnerDeckProject),
    ]
}

fn build_router() -> matchit::Router<RouteId> {
    let mut r = matchit::Router::new();
    for (pattern, id) in route_entries() {
        r.insert(*pattern, *id)
            .unwrap_or_else(|e| panic!("failed to insert route {pattern:?}: {e}"));
    }
    r
}

fn router() -> &'static matchit::Router<RouteId> {
    static ROUTER: OnceLock<matchit::Router<RouteId>> = OnceLock::new();
    ROUTER.get_or_init(build_router)
}

fn has_reserved_namespace(path_norm: &str) -> bool {
    for prefix in ["/api", "/auth", "/__internal"] {
        if path_norm == prefix
            || path_norm
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/'))
        {
            return true;
        }
    }
    false
}

/// Stage-1 structural route match (normalizes trailing slash, rejects empty `:param` segments on `//`).
pub fn match_route(rel_path: &str) -> RouteMatch {
    let path_norm = normalize_path(rel_path);
    if let Ok(m) = router().at(path_norm) {
        let id = *m.value;
        let mut params = Vec::new();
        for (k, v) in m.params.iter() {
            // `matchit 0.7` binds `""` for `:param` on `//` (e.g. `/api/v1/sessions//entries`).
            // Reject empty non-catchall `:param` segments and empty catchall `*key` with `404`.
            if v.is_empty() {
                return RouteMatch::NotFound;
            }
            params.push((k.to_owned(), v.to_owned()));
        }
        return RouteMatch::Matched(MatchedRoute { id, params });
    }
    if has_reserved_namespace(path_norm) {
        RouteMatch::NotFound
    } else {
        RouteMatch::UiFallback
    }
}

impl RouteId {
    pub const fn allow_header(self) -> &'static str {
        match self {
            Self::InternalTailIngest
            | Self::InternalCloudConvMeta
            | Self::InternalCloudConvIngestBatch
            | Self::NodeJoin
            | Self::NodeIngestBatch
            | Self::NodeSyncProvidersAck
            | Self::NodeSyncBotDeliveryAck
            | Self::NodeSyncBotMemory
            | Self::NodeSyncBotRuns
            | Self::NodeSyncBotNeeds
            | Self::AgentMemoryNotes
            | Self::AgentMemoryNoteForget
            | Self::AgentMemoryUsed
            | Self::AgentMemoryDreamLease
            | Self::AgentMemoryDreamRenew
            | Self::AgentMemoryDreamCommit
            | Self::AgentMemoryDreamRelease
            | Self::PublicWebhook
            | Self::PublicVisitorView
            | Self::AuthClientsToken
            | Self::OwnerLogin
            | Self::OwnerLogout
            | Self::OwnerAuthSessionsRevokeAll
            | Self::OwnerAgentReads
            | Self::OwnerRtcIceServers
            | Self::OwnerNodesJoinTickets
            | Self::OwnerNodeAgentAssign
            | Self::OwnerNodeAgentTakeOver
            | Self::OwnerProjectsAdoptLocal
            | Self::OwnerMemoryBatchRevert
            | Self::OwnerBotStop
            | Self::OwnerBotPause
            | Self::OwnerBotResume
            | Self::OwnerBotMove
            | Self::OwnerBotMemoryUndo
            | Self::OwnerBotWebhookRotate
            | Self::OwnerBotNeedResolve
            | Self::OwnerAttentionResolve
            | Self::OwnerAttentionAck
            | Self::OwnerRelayMessages
            | Self::OwnerDeckProjectKeys
            | Self::OwnerCloudConversationSeal
            | Self::OwnerCloudConversationArchiveRepair
            | Self::OwnerCloudConversationCommands => "POST",

            Self::NodeIngestStageLine
            | Self::InternalCloudConvIngestStageLine
            | Self::OwnerWorkspaceAssignAgent => "PUT",

            Self::NodeSyncBotRun | Self::NodeSyncBotNeed => "PATCH",

            Self::OwnerAuthSession
            | Self::OwnerAuthClientsSelf
            | Self::OwnerAuthClient
            | Self::OwnerProjectRepo
            | Self::OwnerBotProject
            | Self::OwnerMemoryNote => "DELETE",

            Self::Health
            | Self::InternalCloudConvConfig
            | Self::NodeWs
            | Self::NodeSyncProviders
            | Self::NodeSyncBots
            | Self::NodeRelaySessions
            | Self::NodeRelayRoom
            | Self::AgentSessions
            | Self::AgentSession
            | Self::AgentSessionEntries
            | Self::AgentSessionTree
            | Self::AgentSessionTurns
            | Self::AgentSessionTrace
            | Self::AgentFacets
            | Self::AgentTree
            | Self::AgentStatistics
            | Self::AgentUsage
            | Self::AgentSearch
            | Self::AgentHerderRuns
            | Self::AgentHerderRun
            | Self::AgentMemory
            | Self::AgentMemoryRooms
            | Self::AgentMemorySearch
            | Self::PublicSessions
            | Self::PublicSession
            | Self::PublicSessionTree
            | Self::PublicSessionEntries
            | Self::PublicSessionEntryRaw
            | Self::PublicSessionEntryImage
            | Self::PublicSessionUpdates
            | Self::PublicSessionTurns
            | Self::PublicSessionTrace
            | Self::PublicSessionExport
            | Self::PublicFacets
            | Self::PublicTree
            | Self::PublicSearch
            | Self::OwnerNodeBrowserWs
            | Self::OwnerMe
            | Self::OwnerAuthSessions
            | Self::OwnerTelemetry
            | Self::OwnerSessions
            | Self::OwnerSessionDeletion
            | Self::OwnerSessionTree
            | Self::OwnerSessionEntries
            | Self::OwnerSessionEntryRaw
            | Self::OwnerSessionEntryImage
            | Self::OwnerSessionUpdates
            | Self::OwnerSessionTurns
            | Self::OwnerSessionTrace
            | Self::OwnerSessionExport
            | Self::OwnerFacets
            | Self::OwnerTree
            | Self::OwnerStatistics
            | Self::OwnerUsage
            | Self::OwnerSearch
            | Self::OwnerArenaMatches
            | Self::OwnerHerderRuns
            | Self::OwnerHerderRun
            | Self::OwnerExtensionUsage
            | Self::OwnerVisitorOrigins
            | Self::OwnerProjectsDeletion
            | Self::OwnerProjectsAdoptCandidates
            | Self::OwnerMemory
            | Self::OwnerMemoryNoteRevisions
            | Self::OwnerMemoryBatches
            | Self::OwnerBotPauseStatus
            | Self::OwnerBotWebhookDeliveries
            | Self::OwnerBotRuns
            | Self::OwnerBotNeeds
            | Self::OwnerAttention
            | Self::OwnerAttentionItem
            | Self::OwnerRelaySessions
            | Self::OwnerRelayRemembered
            | Self::OwnerRelayEvents
            | Self::OwnerRelayRoomBoards
            | Self::OwnerRelayBoard
            | Self::OwnerAgents
            | Self::OwnerNodeCloudControl
            | Self::OwnerCloudConversationExport
            | Self::OwnerCloudConversationEvents => "GET",

            Self::OwnerModelCatalog | Self::OwnerCloudModels | Self::OwnerCloudQuota => "GET, HEAD",
            Self::OwnerCloudConversations | Self::OwnerCloudConversationMessages => {
                "GET, HEAD, POST"
            }
            Self::PublicStatistics | Self::PublicUsage => "GET, OPTIONS",
            Self::AuthClientAuthorize
            | Self::InternalCloudConvMemory
            | Self::OwnerAuthClients
            | Self::OwnerNodes
            | Self::OwnerMemoryNotes
            | Self::OwnerBots
            | Self::OwnerBotItems
            | Self::OwnerBotAutomations
            | Self::OwnerBotWebhooks
            | Self::OwnerRelayRooms
            | Self::NodeRelayRooms
            | Self::OwnerRelayRoomMembers
            | Self::OwnerWorkspaces
            | Self::OwnerDocuments
            | Self::AgentDocuments
            | Self::OwnerDeckProjects => "GET, POST",
            Self::AgentDocument => "GET, POST",
            Self::OwnerDocumentsTrash
            | Self::OwnerDocumentsGraph
            | Self::OwnerDocumentsFolders
            | Self::OwnerDocumentsResolve
            | Self::OwnerDocumentLinks
            | Self::OwnerDocumentLive => "GET",
            Self::OwnerDocumentFolder => "PATCH",
            Self::OwnerDocumentsFolderRename
            | Self::OwnerDocumentRestore
            | Self::OwnerDocumentPurge
            | Self::OwnerDocumentCsvPreview => "POST",
            Self::OwnerDocument => "GET, POST, PUT, PATCH, DELETE",
            Self::OwnerSettingsPublishing => "GET, PATCH",
            Self::OwnerRelayRoom => "GET, DELETE",
            Self::OwnerNode
            | Self::OwnerBotAutomation
            | Self::OwnerBotWebhook
            | Self::OwnerWorkspace
            | Self::OwnerDeckProject => "PATCH, DELETE",
            Self::OwnerSession | Self::OwnerBot | Self::OwnerBotItem | Self::OwnerProject => {
                "GET, PATCH, DELETE"
            }
            Self::OwnerProjects | Self::OwnerProjectRepos | Self::OwnerBotProjects => {
                "GET, POST, DELETE"
            }
            Self::OwnerCloudConversation => "GET, HEAD, PATCH, DELETE",
            Self::OwnerSettingsMagpie
            | Self::OwnerSettingsProviders
            | Self::OwnerSettingsCloudProviders
            | Self::OwnerSettingsCloudMcp => "GET, PUT, DELETE",
        }
    }

    pub fn allows_method(self, method: &str) -> bool {
        self.allow_header()
            .split(',')
            .any(|m| m.trim() == method)
    }

    pub const fn is_strict_query_route(self) -> bool {
        !matches!(
            self,
            Self::AuthClientAuthorize | Self::AuthClientsToken | Self::InternalTailIngest | Self::Health
        )
    }

    pub const fn is_cloud_owner_route(self) -> bool {
        matches!(
            self,
            Self::OwnerSettingsCloudProviders
                | Self::OwnerSettingsCloudMcp
                | Self::OwnerCloudModels
                | Self::OwnerCloudQuota
                | Self::OwnerCloudConversations
                | Self::OwnerCloudConversation
                | Self::OwnerCloudConversationSeal
                | Self::OwnerCloudConversationExport
                | Self::OwnerCloudConversationArchiveRepair
                | Self::OwnerCloudConversationMessages
                | Self::OwnerCloudConversationCommands
                | Self::OwnerCloudConversationEvents
        )
    }

    /// Requests after which a browser session or an owner token no longer counts.
    pub fn revokes_owner_credentials(self, method: &str) -> bool {
        matches!(
            (self, method),
            (Self::OwnerLogout | Self::OwnerAuthSessionsRevokeAll, "POST")
                | (
                    Self::OwnerAuthSession | Self::OwnerAuthClient | Self::OwnerAuthClientsSelf,
                    "DELETE"
                )
        )
    }

    /// Routes served by `workers/pika-docs` through the Cloudflare edge.
    pub const fn is_document_route(self) -> bool {
        matches!(
            self,
            Self::OwnerDocuments
                | Self::OwnerDocumentsTrash
                | Self::OwnerDocumentsGraph
                | Self::OwnerDocumentsFolders
                | Self::OwnerDocumentsFolderRename
                | Self::OwnerDocumentsResolve
                | Self::OwnerDocumentLinks
                | Self::OwnerDocumentFolder
                | Self::OwnerDocument
                | Self::OwnerDocumentLive
                | Self::OwnerDocumentRestore
                | Self::OwnerDocumentPurge
                | Self::OwnerDocumentCsvPreview
                | Self::AgentDocuments
                | Self::AgentDocument
        )
    }

    pub const fn is_cloud_internal_route(self) -> bool {
        matches!(
            self,
            Self::InternalCloudConvConfig
                | Self::InternalCloudConvMeta
                | Self::InternalCloudConvIngestStageLine
                | Self::InternalCloudConvIngestBatch
                | Self::InternalCloudConvMemory
        )
    }

    /// Exhaustive classification of `/api/v1/*` routes (`RFC-010` §4.1.2: compile-time exhaustive match).
    pub const fn is_api_v1(self) -> bool {
        match self {
            Self::OwnerNodeBrowserWs
            | Self::OwnerMe
            | Self::OwnerLogin
            | Self::OwnerLogout
            | Self::OwnerModelCatalog
            | Self::OwnerAuthSessions
            | Self::OwnerAuthSessionsRevokeAll
            | Self::OwnerAuthSession
            | Self::OwnerAuthClients
            | Self::OwnerAuthClientsSelf
            | Self::OwnerAuthClient
            | Self::OwnerTelemetry
            | Self::OwnerAgentReads
            | Self::OwnerRtcIceServers
            | Self::OwnerNodes
            | Self::OwnerNodesJoinTickets
            | Self::OwnerNode
            | Self::OwnerNodeCloudControl
            | Self::OwnerNodeAgentAssign
            | Self::OwnerNodeAgentTakeOver
            | Self::OwnerSessions
            | Self::OwnerSession
            | Self::OwnerSessionDeletion
            | Self::OwnerSessionTree
            | Self::OwnerSessionEntries
            | Self::OwnerSessionEntryRaw
            | Self::OwnerSessionEntryImage
            | Self::OwnerSessionUpdates
            | Self::OwnerSessionTurns
            | Self::OwnerSessionTrace
            | Self::OwnerSessionExport
            | Self::OwnerFacets
            | Self::OwnerTree
            | Self::OwnerStatistics
            | Self::OwnerUsage
            | Self::OwnerSearch
            | Self::OwnerArenaMatches
            | Self::OwnerHerderRuns
            | Self::OwnerHerderRun
            | Self::OwnerExtensionUsage
            | Self::OwnerVisitorOrigins
            | Self::OwnerSettingsMagpie
            | Self::OwnerSettingsProviders
            | Self::OwnerSettingsCloudProviders
            | Self::OwnerSettingsCloudMcp
            | Self::OwnerSettingsPublishing
            | Self::OwnerCloudModels
            | Self::OwnerCloudQuota
            | Self::OwnerCloudConversations
            | Self::OwnerCloudConversation
            | Self::OwnerCloudConversationSeal
            | Self::OwnerCloudConversationExport
            | Self::OwnerCloudConversationArchiveRepair
            | Self::OwnerCloudConversationMessages
            | Self::OwnerCloudConversationCommands
            | Self::OwnerCloudConversationEvents
            | Self::OwnerDocuments
            | Self::OwnerDocumentsTrash
            | Self::OwnerDocumentsGraph
            | Self::OwnerDocumentsFolders
            | Self::OwnerDocumentsFolderRename
            | Self::OwnerDocumentsResolve
            | Self::OwnerDocumentLinks
            | Self::OwnerDocumentFolder
            | Self::OwnerDocument
            | Self::OwnerDocumentLive
            | Self::OwnerDocumentRestore
            | Self::OwnerDocumentPurge
            | Self::OwnerDocumentCsvPreview
            | Self::OwnerProjects
            | Self::OwnerProjectsDeletion
            | Self::OwnerProjectsAdoptCandidates
            | Self::OwnerProjectsAdoptLocal
            | Self::OwnerProject
            | Self::OwnerProjectRepos
            | Self::OwnerProjectRepo
            | Self::OwnerMemory
            | Self::OwnerMemoryNotes
            | Self::OwnerMemoryNote
            | Self::OwnerMemoryNoteRevisions
            | Self::OwnerMemoryBatches
            | Self::OwnerMemoryBatchRevert
            | Self::OwnerBots
            | Self::OwnerBot
            | Self::OwnerBotStop
            | Self::OwnerBotPause
            | Self::OwnerBotResume
            | Self::OwnerBotPauseStatus
            | Self::OwnerBotProjects
            | Self::OwnerBotProject
            | Self::OwnerBotMove
            | Self::OwnerBotMemoryUndo
            | Self::OwnerBotAutomations
            | Self::OwnerBotAutomation
            | Self::OwnerBotWebhooks
            | Self::OwnerBotWebhook
            | Self::OwnerBotWebhookRotate
            | Self::OwnerBotWebhookDeliveries
            | Self::OwnerBotRuns
            | Self::OwnerBotNeeds
            | Self::OwnerBotNeedResolve
            | Self::OwnerBotItems
            | Self::OwnerBotItem
            | Self::OwnerAttention
            | Self::OwnerAttentionItem
            | Self::OwnerAttentionResolve
            | Self::OwnerAttentionAck
            | Self::OwnerRelaySessions
            | Self::OwnerRelayRemembered
            | Self::OwnerRelayEvents
            | Self::OwnerRelayMessages
            | Self::OwnerRelayRooms
            | Self::OwnerRelayRoom
            | Self::OwnerRelayRoomMembers
            | Self::OwnerRelayRoomBoards
            | Self::OwnerRelayBoard
            | Self::OwnerWorkspaces
            | Self::OwnerWorkspace
            | Self::OwnerWorkspaceAssignAgent
            | Self::OwnerAgents
            | Self::OwnerDeckProjectKeys
            | Self::OwnerDeckProjects
            | Self::OwnerDeckProject => true,

            Self::InternalTailIngest
            | Self::InternalCloudConvConfig
            | Self::InternalCloudConvMeta
            | Self::InternalCloudConvIngestStageLine
            | Self::InternalCloudConvIngestBatch
            | Self::InternalCloudConvMemory
            | Self::Health
            | Self::NodeWs
            | Self::NodeJoin
            | Self::NodeIngestStageLine
            | Self::NodeIngestBatch
            | Self::NodeSyncProviders
            | Self::NodeSyncProvidersAck
            | Self::NodeSyncBots
            | Self::NodeSyncBotDeliveryAck
            | Self::NodeSyncBotMemory
            | Self::NodeSyncBotRuns
            | Self::NodeSyncBotRun
            | Self::NodeSyncBotNeeds
            | Self::NodeSyncBotNeed
            | Self::NodeRelaySessions
            | Self::NodeRelayRooms
            | Self::NodeRelayRoom
            | Self::AgentSessions
            | Self::AgentSession
            | Self::AgentSessionEntries
            | Self::AgentSessionTree
            | Self::AgentSessionTurns
            | Self::AgentSessionTrace
            | Self::AgentFacets
            | Self::AgentTree
            | Self::AgentStatistics
            | Self::AgentUsage
            | Self::AgentSearch
            | Self::AgentHerderRuns
            | Self::AgentHerderRun
            | Self::AgentMemory
            | Self::AgentMemoryRooms
            | Self::AgentMemorySearch
            | Self::AgentMemoryNotes
            | Self::AgentMemoryNoteForget
            | Self::AgentMemoryUsed
            | Self::AgentMemoryDreamLease
            | Self::AgentMemoryDreamRenew
            | Self::AgentMemoryDreamCommit
            | Self::AgentMemoryDreamRelease
            | Self::AgentDocuments
            | Self::AgentDocument
            | Self::PublicWebhook
            | Self::PublicStatistics
            | Self::PublicUsage
            | Self::PublicVisitorView
            | Self::PublicSessions
            | Self::PublicSession
            | Self::PublicSessionTree
            | Self::PublicSessionEntries
            | Self::PublicSessionEntryRaw
            | Self::PublicSessionEntryImage
            | Self::PublicSessionUpdates
            | Self::PublicSessionTurns
            | Self::PublicSessionTrace
            | Self::PublicSessionExport
            | Self::PublicFacets
            | Self::PublicTree
            | Self::PublicSearch
            | Self::AuthClientAuthorize
            | Self::AuthClientsToken => false,
        }
    }

    pub const fn is_ws_route(self) -> bool {
        matches!(self, Self::NodeWs | Self::OwnerNodeBrowserWs)
    }

    /// Exhaustive `Cache-Control: no-store` error-header classification (`RFC-010` §4.1.2).
    pub const fn is_no_store_error(self) -> bool {
        match self {
            Self::InternalTailIngest
            | Self::InternalCloudConvConfig
            | Self::InternalCloudConvMeta
            | Self::InternalCloudConvIngestStageLine
            | Self::InternalCloudConvIngestBatch
            | Self::InternalCloudConvMemory
            | Self::NodeSyncProviders
            | Self::NodeSyncProvidersAck
            | Self::NodeSyncBots
            | Self::NodeSyncBotDeliveryAck
            | Self::NodeSyncBotMemory
            | Self::NodeSyncBotRuns
            | Self::NodeSyncBotRun
            | Self::NodeSyncBotNeeds
            | Self::NodeSyncBotNeed
            | Self::NodeRelaySessions
            | Self::NodeRelayRooms
            | Self::NodeRelayRoom
            | Self::AgentSessions
            | Self::AgentSession
            | Self::AgentSessionEntries
            | Self::AgentSessionTree
            | Self::AgentSessionTurns
            | Self::AgentSessionTrace
            | Self::AgentFacets
            | Self::AgentTree
            | Self::AgentStatistics
            | Self::AgentUsage
            | Self::AgentSearch
            | Self::AgentHerderRuns
            | Self::AgentHerderRun
            | Self::AgentMemory
            | Self::AgentMemoryRooms
            | Self::AgentMemorySearch
            | Self::AgentMemoryNotes
            | Self::AgentMemoryNoteForget
            | Self::AgentMemoryUsed
            | Self::AgentMemoryDreamLease
            | Self::AgentMemoryDreamRenew
            | Self::AgentMemoryDreamCommit
            | Self::AgentMemoryDreamRelease
            | Self::PublicWebhook
            | Self::PublicStatistics
            | Self::PublicUsage
            | Self::PublicVisitorView
            | Self::PublicSessions
            | Self::PublicSession
            | Self::PublicSessionTree
            | Self::PublicSessionEntries
            | Self::PublicSessionEntryRaw
            | Self::PublicSessionEntryImage
            | Self::PublicSessionUpdates
            | Self::PublicSessionTurns
            | Self::PublicSessionTrace
            | Self::PublicSessionExport
            | Self::PublicFacets
            | Self::PublicTree
            | Self::PublicSearch
            | Self::AuthClientAuthorize
            | Self::AuthClientsToken
            | Self::OwnerSettingsProviders
            | Self::OwnerSettingsCloudProviders
            | Self::OwnerSettingsCloudMcp
            | Self::OwnerCloudModels
            | Self::OwnerCloudQuota
            | Self::OwnerCloudConversations
            | Self::OwnerCloudConversation
            | Self::OwnerCloudConversationSeal
            | Self::OwnerCloudConversationExport
            | Self::OwnerCloudConversationArchiveRepair
            | Self::OwnerCloudConversationMessages
            | Self::OwnerCloudConversationCommands
            | Self::OwnerCloudConversationEvents
            | Self::OwnerDocuments
            | Self::OwnerDocumentsTrash
            | Self::OwnerDocumentsGraph
            | Self::OwnerDocumentsFolders
            | Self::OwnerDocumentsFolderRename
            | Self::OwnerDocumentsResolve
            | Self::OwnerDocumentLinks
            | Self::OwnerDocumentFolder
            | Self::OwnerDocument
            | Self::OwnerDocumentLive
            | Self::OwnerDocumentRestore
            | Self::OwnerDocumentPurge
            | Self::OwnerDocumentCsvPreview
            | Self::AgentDocuments
            | Self::AgentDocument
            | Self::OwnerBots
            | Self::OwnerBot
            | Self::OwnerBotStop
            | Self::OwnerBotPause
            | Self::OwnerBotResume
            | Self::OwnerBotPauseStatus
            | Self::OwnerBotProjects
            | Self::OwnerBotProject
            | Self::OwnerBotMove
            | Self::OwnerBotMemoryUndo
            | Self::OwnerBotAutomations
            | Self::OwnerBotAutomation
            | Self::OwnerBotWebhooks
            | Self::OwnerBotWebhook
            | Self::OwnerBotWebhookRotate
            | Self::OwnerBotWebhookDeliveries
            | Self::OwnerBotRuns
            | Self::OwnerBotNeeds
            | Self::OwnerBotNeedResolve
            | Self::OwnerBotItems
            | Self::OwnerBotItem
            | Self::OwnerAttention
            | Self::OwnerAttentionItem
            | Self::OwnerAttentionResolve
            | Self::OwnerAttentionAck
            | Self::OwnerAgentReads
            | Self::OwnerArenaMatches
            | Self::OwnerNodeCloudControl
            | Self::OwnerNodeAgentAssign
            | Self::OwnerNodeAgentTakeOver => true,

            Self::Health
            | Self::NodeWs
            | Self::NodeJoin
            | Self::NodeIngestStageLine
            | Self::NodeIngestBatch
            | Self::OwnerNodeBrowserWs
            | Self::OwnerMe
            | Self::OwnerLogin
            | Self::OwnerLogout
            | Self::OwnerModelCatalog
            | Self::OwnerAuthSessions
            | Self::OwnerAuthSessionsRevokeAll
            | Self::OwnerAuthSession
            | Self::OwnerAuthClients
            | Self::OwnerAuthClientsSelf
            | Self::OwnerAuthClient
            | Self::OwnerTelemetry
            | Self::OwnerRtcIceServers
            | Self::OwnerNodes
            | Self::OwnerNodesJoinTickets
            | Self::OwnerNode
            | Self::OwnerSessions
            | Self::OwnerSession
            | Self::OwnerSessionDeletion
            | Self::OwnerSessionTree
            | Self::OwnerSessionEntries
            | Self::OwnerSessionEntryRaw
            | Self::OwnerSessionEntryImage
            | Self::OwnerSessionUpdates
            | Self::OwnerSessionTurns
            | Self::OwnerSessionTrace
            | Self::OwnerSessionExport
            | Self::OwnerFacets
            | Self::OwnerTree
            | Self::OwnerStatistics
            | Self::OwnerUsage
            | Self::OwnerSearch
            | Self::OwnerHerderRuns
            | Self::OwnerHerderRun
            | Self::OwnerExtensionUsage
            | Self::OwnerVisitorOrigins
            | Self::OwnerSettingsMagpie
            | Self::OwnerSettingsPublishing
            | Self::OwnerProjects
            | Self::OwnerProjectsDeletion
            | Self::OwnerProjectsAdoptCandidates
            | Self::OwnerProjectsAdoptLocal
            | Self::OwnerProject
            | Self::OwnerProjectRepos
            | Self::OwnerProjectRepo
            | Self::OwnerMemory
            | Self::OwnerMemoryNotes
            | Self::OwnerMemoryNote
            | Self::OwnerMemoryNoteRevisions
            | Self::OwnerMemoryBatches
            | Self::OwnerMemoryBatchRevert
            | Self::OwnerRelaySessions
            | Self::OwnerRelayRemembered
            | Self::OwnerRelayEvents
            | Self::OwnerRelayMessages
            | Self::OwnerRelayRooms
            | Self::OwnerRelayRoom
            | Self::OwnerRelayRoomMembers
            | Self::OwnerRelayRoomBoards
            | Self::OwnerRelayBoard
            | Self::OwnerWorkspaces
            | Self::OwnerWorkspace
            | Self::OwnerWorkspaceAssignAgent
            | Self::OwnerAgents
            | Self::OwnerDeckProjectKeys
            | Self::OwnerDeckProjects
            | Self::OwnerDeckProject => false,
        }
    }

    pub const fn bulk_read_scope(self) -> Option<ReadScope> {
        match self {
            Self::OwnerSearch
            | Self::OwnerSessionExport
            | Self::OwnerSessionEntries
            | Self::OwnerSessionEntryRaw
            | Self::OwnerSessionEntryImage
            | Self::OwnerSessionUpdates
            | Self::OwnerSessionTurns
            | Self::OwnerSessionTrace
            | Self::OwnerHerderRun => Some(ReadScope::Owner),

            Self::PublicSearch
            | Self::PublicSessionExport
            | Self::PublicSessionEntries
            | Self::PublicSessionEntryRaw
            | Self::PublicSessionEntryImage
            | Self::PublicSessionUpdates
            | Self::PublicSessionTurns
            | Self::PublicSessionTrace => Some(ReadScope::Public),

            Self::AgentSearch
            | Self::AgentSessionEntries
            | Self::AgentSessionTurns
            | Self::AgentSessionTrace
            | Self::AgentHerderRun => Some(ReadScope::Agent),

            _ => None,
        }
    }

    pub const fn is_nodes_gated(self) -> bool {
        matches!(
            self,
            Self::NodeJoin
                | Self::NodeSyncProviders
                | Self::NodeSyncProvidersAck
                | Self::NodeSyncBots
                | Self::NodeSyncBotDeliveryAck
                | Self::NodeSyncBotMemory
                | Self::NodeSyncBotRuns
                | Self::NodeSyncBotRun
                | Self::NodeSyncBotNeeds
                | Self::NodeSyncBotNeed
                | Self::OwnerNodes
                | Self::OwnerNodesJoinTickets
                | Self::OwnerNode
                | Self::OwnerNodeCloudControl
                | Self::OwnerNodeAgentAssign
                | Self::OwnerNodeAgentTakeOver
                | Self::OwnerDeckProjectKeys
                | Self::OwnerDeckProjects
                | Self::OwnerDeckProject
        )
    }

    pub const fn is_relay_gated(self) -> bool {
        matches!(
            self,
            Self::OwnerRelaySessions
                | Self::OwnerRelayRemembered
                | Self::OwnerRelayEvents
                | Self::OwnerRelayMessages
                | Self::OwnerRelayRooms
                | Self::OwnerRelayRoom
                | Self::OwnerRelayRoomMembers
                | Self::OwnerRelayRoomBoards
                | Self::OwnerRelayBoard
                | Self::NodeRelaySessions
                | Self::NodeRelayRooms
                | Self::NodeRelayRoom
        )
    }

    /// Runs Stage 3 validation (`405 Allow` -> header-only `415` -> numeric path params -> strict
    /// raw query-string validation) identically on Native, `PikaDO`, and `EdgeWorker` (`RFC-009` §6.2 #4).
    pub fn validate_stage3(
        self,
        method: &str,
        matched: &MatchedRoute,
        raw_query: &str,
        content_type: Option<&str>,
        worker_cfg: &WorkerConfig,
    ) -> Result<QueryParams, Box<HttpResponse>> {
        let wrap = |mut resp: HttpResponse| -> Box<HttpResponse> {
            if self.is_no_store_error() {
                resp = resp.with_no_store();
            }
            Box::new(resp)
        };

        // 3a. Method check -> 405 Method Not Allowed + RFC 9110 Allow header (before 415 & 413!)
        if !self.allows_method(method) {
            return Err(wrap(
                ApiError::method_not_allowed(self.allow_header()).into_http_response(),
            ));
        }

        // 3b. Route-level exception: `POST /api/public/visitor-view` short-circuits 204 when
        // `!visitor_analytics_enabled` BEFORE `415` and BEFORE body `413` (`RFC-009` §6.2 #4).
        if self == Self::PublicVisitorView {
            let qp = QueryParams::parse_strict(raw_query)
                .map_err(|e| wrap(e.into_http_response()))?;
            if !worker_cfg.visitor_analytics_enabled {
                return Err(Box::new(HttpResponse::empty(204).with_no_store()));
            }
            if let Some(ct) = content_type
                && !ct.to_ascii_lowercase().starts_with("application/json")
            {
                return Err(wrap(ApiError::unsupported_media_type().into_http_response()));
            }
            return Ok(qp);
        }

        // 3c. Strictly header-only `Content-Type` validation (`415 unsupported_media_type`)
        // strictly AFTER `405 Allow` (`RFC-009` §6.2 #4, `RFC-010` §4.2.5 / §4.4.2):
        // - Empty-body/`{}` Cloud action routes (`seal`, `archive-repair`) allow omitted
        //   `Content-Type` for empty bodies OR `application/json` (body validated `<= 64 B` by
        //   `parse_empty_or_empty_json_object_body`), rejecting any other non-empty `Content-Type`
        //   with `415`.
        // - Unconditional `application/json` on other `POST`/`PATCH` `/api/v1/*` (incl.
        //   `POST /api/v1/login`) and `POST /auth/clients/token`.
        // - On `POST /auth/client/authorize`: accept `application/json`,
        //   `application/x-www-form-urlencoded`, OR missing `Content-Type` ONLY when `!raw_query.is_empty()`.
        if matches!(
            self,
            Self::OwnerCloudConversationSeal
                | Self::OwnerCloudConversationArchiveRepair
                | Self::OwnerBotStop
                | Self::OwnerBotPause
                | Self::OwnerBotResume
                | Self::OwnerDocumentRestore
                | Self::OwnerDocumentPurge
        ) && method == "POST"
        {
            if let Some(ct) = content_type {
                let trimmed = ct.trim();
                if !trimmed.is_empty() {
                    check_json_content_type(Some(trimmed))
                        .map_err(|e| wrap(ApiError::from(e).into_http_response()))?;
                }
            }
        } else if self == Self::OwnerDocumentCsvPreview {
            // The start of a file. As with JSON, a page of another site cannot send this type without a CORS preflight.
            let media_type = content_type.and_then(|ct| ct.split(';').next()).unwrap_or("").trim();
            if !media_type.eq_ignore_ascii_case("text/csv") {
                return Err(wrap(ApiError::unsupported_media_type().into_http_response()));
            }
        } else if (self.is_api_v1() && matches!(method, "POST" | "PATCH"))
            || (matches!(
                self,
                Self::OwnerSettingsProviders
                    | Self::OwnerSettingsCloudProviders
                    | Self::OwnerSettingsCloudMcp
            ) && method == "PUT")
            || (self == Self::AuthClientsToken && method == "POST")
        {
            check_json_content_type(content_type)
                .map_err(|e| wrap(ApiError::from(e).into_http_response()))?;
        } else if self == Self::AuthClientAuthorize && method == "POST" {
            let ct = content_type
                .unwrap_or("")
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let ok_ct = ct == "application/json"
                || ct == "application/x-www-form-urlencoded"
                || (ct.is_empty() && !raw_query.is_empty());
            if !ok_ct {
                return Err(wrap(ApiError::unsupported_media_type().into_http_response()));
            }
        }

        // 3d. Path param validation (BEFORE session/resource lookup!).
        match self {
            Self::OwnerSessionEntryRaw | Self::PublicSessionEntryRaw => {
                let raw_seq = matched.param_raw("seq").unwrap_or("");
                if raw_seq.parse::<i64>().is_err() {
                    return Err(wrap(
                        ApiError::bad_request("invalid entry seq").into_http_response(),
                    ));
                }
            }
            Self::OwnerSessionEntryImage | Self::PublicSessionEntryImage => {
                let raw_seq = matched.param_raw("seq").unwrap_or("");
                let raw_idx = matched.param_raw("idx").unwrap_or("");
                if raw_seq.parse::<i64>().is_err() || raw_idx.parse::<usize>().is_err() {
                    return Err(wrap(
                        ApiError::bad_request("invalid entry seq or image index")
                            .into_http_response(),
                    ));
                }
            }
            Self::OwnerCloudConversation
            | Self::OwnerCloudConversationSeal
            | Self::OwnerCloudConversationExport
            | Self::OwnerCloudConversationArchiveRepair
            | Self::OwnerCloudConversationMessages
            | Self::OwnerCloudConversationCommands
            | Self::OwnerCloudConversationEvents
            | Self::InternalCloudConvMeta => {
                let raw_id = matched.param_raw("id").unwrap_or("");
                if !validate_conversation_id(raw_id) {
                    return Err(wrap(
                        ApiError::new(400, "invalid_conversation_id").into_http_response(),
                    ));
                }
            }
            _ => {}
        }

        // 3e. Strict raw-query-string parsing & route-specific query validation
        // (exempting `/auth/*` PKCE/HTML forms, `/__internal/tail-ingest`, `/api/health`).
        if !self.is_strict_query_route() {
            return Ok(QueryParams::default());
        }
        let qp = QueryParams::parse_strict(raw_query)
            .map_err(|e| wrap(e.into_http_response()))?;

        // Validate route-specific query parameters in Stage 3 (before body 413 and before 404 lookup).
        let q_res: Result<(), ApiError> = match (self, method) {
            (Self::OwnerTelemetry, "GET") => parse_telemetry_days(&qp).map(|_| ()),
            (Self::OwnerExtensionUsage, "GET") => parse_extension_usage_days(&qp).map(|_| ()),
            (Self::OwnerStatistics | Self::PublicStatistics | Self::AgentStatistics, "GET") => {
                parse_statistics_query(&qp).map(|_| ())
            }
            (Self::OwnerUsage | Self::PublicUsage | Self::AgentUsage, "GET") => {
                parse_usage_query(&qp).map(|_| ())
            }
            (Self::OwnerSessions | Self::PublicSessions | Self::AgentSessions, "GET") => {
                parse_session_list_query(&qp).map(|_| ())
            }
            (
                Self::OwnerSessionEntries | Self::PublicSessionEntries | Self::AgentSessionEntries,
                "GET",
            ) => parse_entries_query(&qp, self != Self::OwnerSessionEntries).map(|_| ()),
            (Self::OwnerSessionEntryRaw | Self::PublicSessionEntryRaw, "GET") => {
                parse_raw_omit_memory(&qp, self != Self::OwnerSessionEntryRaw).map(|_| ())
            }
            (Self::OwnerSessionUpdates | Self::PublicSessionUpdates, "GET") => {
                parse_updates_since(&qp).map(|_| ())
            }
            (
                Self::OwnerSessionTurns | Self::PublicSessionTurns | Self::AgentSessionTurns,
                "GET",
            ) => parse_turns_query_params(&qp).map(|_| ()),
            (Self::OwnerSearch, "GET") => parse_search_query(&qp, ReadScope::Owner).map(|_| ()),
            (Self::PublicSearch, "GET") => parse_search_query(&qp, ReadScope::Public).map(|_| ()),
            (Self::AgentSearch, "GET") => parse_search_query(&qp, ReadScope::Agent).map(|_| ()),
            (Self::OwnerArenaMatches, "GET") => parse_arena_matches_query(&qp).map(|_| ()),
            (Self::OwnerHerderRuns | Self::AgentHerderRuns, "GET") => {
                parse_herder_list_query(&qp).map(|_| ())
            }
            (Self::OwnerHerderRun | Self::AgentHerderRun, "GET") => {
                parse_herder_detail_query(&qp).map(|_| ())
            }
            (Self::AgentMemory, "GET") => parse_agent_memory_view(&qp).map(|_| ()),
            (Self::AgentMemorySearch, "GET") => parse_agent_memory_search_limit(&qp).map(|_| ()),
            (Self::OwnerBotRuns, "GET") => parse_bot_runs_limit(&qp).map(|_| ()),
            (Self::OwnerAttention, "GET") => parse_attention_list_query(&qp).map(|_| ()),
            (Self::OwnerRelayRooms, "GET") => parse_relay_rooms_include_archived(&qp).map(|_| ()),
            (Self::OwnerRelayRoom, "GET") => parse_relay_room_detail_query(&qp).map(|_| ()),
            (Self::NodeRelayRoom, "GET") => parse_relay_room_detail_query(&qp).map(|_| ()),
            (Self::OwnerRelayEvents, "GET") => parse_relay_events_limit(&qp).map(|_| ()),
            (Self::OwnerCloudConversations, "GET" | "HEAD") => {
                parse_cloud_conversations_list_query(&qp).map(|_| ())
            }
            (Self::OwnerCloudConversation, "DELETE") => parse_cloud_delete_query(&qp).map(|_| ()),
            (Self::OwnerCloudConversationMessages, "GET" | "HEAD") => {
                parse_cloud_messages_query(&qp).map(|_| ())
            }
            (Self::OwnerCloudConversationEvents, "GET") => {
                parse_cloud_events_query(&qp).map(|_| ())
            }
            (Self::InternalCloudConvConfig, "GET") => {
                parse_cloud_internal_conv_id_query(&qp).map(|_| ())
            }
            (Self::InternalCloudConvMemory, "GET") => {
                parse_cloud_internal_memory_query(&qp).map(|_| ())
            }
            _ => Ok(()),
        };
        q_res.map_err(|e| wrap(e.into_http_response()))?;

        Ok(qp)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_table_builds_and_rejects_empty_params_and_wrong_segment_counts() {
        assert!(matches!(
            match_route("/api/public/webhooks/hook-1"),
            RouteMatch::Matched(m) if m.id == RouteId::PublicWebhook && m.param_raw("hookId") == Some("hook-1")
        ));
        assert_eq!(match_route("/api/public/webhooks/a/b"), RouteMatch::NotFound);
        assert_eq!(match_route("/api/public/webhooks//"), RouteMatch::NotFound);

        // Multi-segment catchall *key
        assert!(matches!(
            match_route("/api/v1/workspace/projects/repo:https://github.com/org/repo"),
            RouteMatch::Matched(m)
                if m.id == RouteId::OwnerDeckProject
                    && m.param_raw("key") == Some("repo:https://github.com/org/repo")
        ));

        // Wrong segment count on workspaces/agents
        assert_eq!(
            match_route("/api/v1/workspaces/agents/onlyone"),
            RouteMatch::NotFound
        );
        assert!(matches!(
            match_route("/api/v1/workspaces/agents/n1/a1"),
            RouteMatch::Matched(m) if m.id == RouteId::OwnerWorkspaceAssignAgent
                && m.param_raw("nodeId") == Some("n1")
                && m.param_raw("agentId") == Some("a1")
        ));

        // Empty non-catchall `:param` segments on `//` MUST return NotFound
        for bad in [
            "/api/v1/sessions//entries",
            "/api/v1/bots//runs",
            "/api/v1/relay/rooms//members",
            "/api/v1/sessions//turns",
            "/api/v1/nodes//extra",
        ] {
            assert_eq!(match_route(bad), RouteMatch::NotFound, "expected 404 for {bad}");
        }

        // Unmatched /auth/* and /__internal/* MUST return NotFound (NOT UiFallback)
        assert_eq!(match_route("/auth/unknown"), RouteMatch::NotFound);
        assert_eq!(match_route("/__internal/unknown"), RouteMatch::NotFound);
        assert_eq!(match_route("/api/unknown"), RouteMatch::NotFound);

        // Documents are owner and agent routes only, and are never public.
        for (path, id) in [
            ("/api/v1/documents", RouteId::OwnerDocuments),
            ("/api/v1/documents/trash", RouteId::OwnerDocumentsTrash),
            ("/api/v1/documents/graph", RouteId::OwnerDocumentsGraph),
            ("/api/v1/documents/folders", RouteId::OwnerDocumentsFolders),
            ("/api/v1/documents/folders/rename", RouteId::OwnerDocumentsFolderRename),
            ("/api/v1/documents/resolve", RouteId::OwnerDocumentsResolve),
            ("/api/v1/documents/doc_1", RouteId::OwnerDocument),
            ("/api/v1/documents/doc_1/links", RouteId::OwnerDocumentLinks),
            ("/api/v1/documents/doc_1/folder", RouteId::OwnerDocumentFolder),
            ("/api/v1/documents/doc_1/live", RouteId::OwnerDocumentLive),
            ("/api/v1/documents/doc_1/restore", RouteId::OwnerDocumentRestore),
            ("/api/v1/documents/doc_1/purge", RouteId::OwnerDocumentPurge),
            ("/api/v1/documents/doc_1/assets/copy", RouteId::OwnerDocument),
            ("/api/v1/documents/doc_1/versions/v/state", RouteId::OwnerDocument),
            ("/api/v1/documents/doc_1/csv/preview", RouteId::OwnerDocumentCsvPreview),
            ("/api/v1/documents/doc_1/csv/export", RouteId::OwnerDocument),
            ("/api/v1/documents/doc_1/csv/imports/imp_1", RouteId::OwnerDocument),
            ("/api/v1/documents/doc_1/csv/imports/imp_1/commit", RouteId::OwnerDocument),
            ("/api/v1/documents/doc_1/csv/imports/imp_1/chunks/63", RouteId::OwnerDocument),
            ("/api/node/agent/documents/doc_1/edit", RouteId::AgentDocument),
            ("/api/node/agent/documents/doc_1/links", RouteId::AgentDocument),
        ] {
            assert!(matches!(match_route(path), RouteMatch::Matched(m) if m.id == id && id.is_document_route()), "{path}");
        }
        for path in [
            "/api/public/documents",
            "/api/public/documents/doc_1",
            "/api/v1/documents/doc_1/unknown",
            "/api/node/documents",
            "/api/v1/documents/doc_1/csv",
            "/api/v1/documents/doc_1/csv/imports/imp_1/chunks",
            // An agent has no files of its own here.
            "/api/node/agent/documents/doc_1/csv/export",
            "/api/node/agent/documents/doc_1/csv/imports/imp_1/commit",
            // Agents and public callers cannot access Document Trash routes at the edge router.
            "/api/public/documents/trash",
            "/api/public/documents/doc_1/restore",
            "/api/public/documents/doc_1/purge",
            "/api/node/agent/documents/trash",
            // Nor the graph and the folders, which are about the whole library.
            "/api/public/documents/graph",
            "/api/public/documents/doc_1/links",
            "/api/node/agent/documents/graph",
            "/api/node/agent/documents/folders",
            "/api/node/agent/documents/resolve",
        ] {
            assert_eq!(match_route(path), RouteMatch::NotFound, "{path}");
        }

        // Document Trash action routes (`restore` / `purge`) allow empty-body POST or JSON, and reject non-POST / bogus Content-Type.
        for path in ["/api/v1/documents/doc_1/restore", "/api/v1/documents/doc_1/purge"] {
            let RouteMatch::Matched(m) = match_route(path) else { panic!("{path}") };
            assert_eq!(m.id.allow_header(), "POST", "{path}");
            assert!(m.id.validate_stage3("POST", &m, "", None, &WorkerConfig::default()).is_ok(), "{path} empty body");
            assert!(m.id.validate_stage3("POST", &m, "", Some("application/json"), &WorkerConfig::default()).is_ok(), "{path} json");
            assert_eq!(
                m.id.validate_stage3("POST", &m, "", Some("text/plain"), &WorkerConfig::default()).map(|_| ()).map_err(|r| r.status),
                Err(415),
                "{path} text/plain"
            );
            assert_eq!(
                m.id.validate_stage3("GET", &m, "", None, &WorkerConfig::default()).map(|_| ()).map_err(|r| r.status),
                Err(405),
                "{path} GET"
            );
        }
        {
            let RouteMatch::Matched(m) = match_route("/api/v1/documents/trash") else { panic!("trash") };
            assert_eq!(m.id.allow_header(), "GET");
            assert!(m.id.validate_stage3("GET", &m, "limit=20&query=plan", None, &WorkerConfig::default()).is_ok());
            assert_eq!(
                m.id.validate_stage3("DELETE", &m, "", None, &WorkerConfig::default()).map(|_| ()).map_err(|r| r.status),
                Err(405)
            );
        }
        for (method, path, query, content_type) in [
            ("GET", "/api/v1/documents/graph", "", None),
            ("GET", "/api/v1/documents/folders", "", None),
            ("POST", "/api/v1/documents/folders/rename", "", Some("application/json")),
            ("GET", "/api/v1/documents/resolve", "title=Old%20plan", None),
            ("GET", "/api/v1/documents/doc_1/links", "depth=2", None),
            ("PATCH", "/api/v1/documents/doc_1/folder", "", Some("application/json")),
            ("GET", "/api/v1/documents", "limit=5&folder=", None),
        ] {
            let RouteMatch::Matched(m) = match_route(path) else { panic!("{path}") };
            let status = |method: &str, content_type| {
                m.id.validate_stage3(method, &m, query, content_type, &WorkerConfig::default()).map(|_| ()).map_err(|r| r.status)
            };
            assert!(m.id.is_api_v1(), "{path}");
            assert_eq!(status(method, content_type), Ok(()), "{path}");
            assert_eq!(status("DELETE", None), Err(405), "{path}");
            if method != "GET" {
                assert_eq!(status(method, Some("text/plain")), Err(415), "{path}");
            }
        }
        {
            let RouteMatch::Matched(m) = match_route("/api/v1/documents") else { panic!("documents") };
            assert!(m.id.validate_stage3("GET", &m, "trashed=1&limit=20", None, &WorkerConfig::default()).is_ok());
            let RouteMatch::Matched(m) = match_route("/api/v1/documents/doc_1") else { panic!("doc") };
            assert!(m.id.validate_stage3("DELETE", &m, "permanent=1", None, &WorkerConfig::default()).is_ok());
        }

        // Only the preview takes a file by POST, and nothing but a file.
        let csv = |path: &str, content_type: Option<&str>| {
            let RouteMatch::Matched(m) = match_route(path) else { panic!("{path}") };
            m.id.validate_stage3("POST", &m, "", content_type, &WorkerConfig::default()).map(|_| ()).map_err(|resp| resp.status)
        };
        let preview = "/api/v1/documents/doc_1/csv/preview";
        assert_eq!(csv(preview, Some("text/csv")), Ok(()));
        assert_eq!(csv(preview, Some("Text/CSV; charset=utf-8")), Ok(()));
        for refused in [None, Some("text/plain"), Some("application/x-www-form-urlencoded"), Some("application/json"), Some("text/csvx")] {
            assert_eq!(csv(preview, refused), Err(415), "{refused:?}");
        }
        assert_eq!(csv("/api/v1/documents/doc_1/csv/export", Some("text/csv")), Err(415));
        assert_eq!(csv("/api/v1/documents/doc_1/csv/export", Some("application/json")), Ok(()));

        // An agent reads a picture with GET and does everything else with POST.
        assert_eq!(RouteId::AgentDocument.allow_header(), "GET, POST");
        assert!(matches!(
            match_route("/api/node/agent/documents/doc_1/picture"),
            RouteMatch::Matched(m) if m.id == RouteId::AgentDocument && m.id.allows_method("GET")
        ));

        // Each of these ends live documents too.
        for (method, path, ends) in [
            ("POST", "/api/v1/logout", true),
            ("POST", "/api/v1/auth/sessions/revoke-all", true),
            ("DELETE", "/api/v1/auth/sessions/s1", true),
            ("DELETE", "/api/v1/auth/clients/self", true),
            ("DELETE", "/api/v1/auth/clients/c1", true),
            ("GET", "/api/v1/auth/clients", false),
            ("POST", "/api/v1/auth/clients", false),
            ("POST", "/api/v1/login", false),
        ] {
            let RouteMatch::Matched(m) = match_route(path) else { panic!("{path}") };
            assert_eq!(m.id.revokes_owner_credentials(method), ends, "{method} {path}");
        }

        // RFC-015 Phase 3 owner collaboration routes & read-only cloud-control status
        assert!(matches!(
            match_route("/api/v1/nodes/n1/cloud-control"),
            RouteMatch::Matched(m)
                if m.id == RouteId::OwnerNodeCloudControl
                    && m.param_raw("id") == Some("n1")
                    && m.id.allow_header() == "GET"
                    && !m.id.allows_method("PUT")
        ));
        assert!(matches!(
            match_route("/api/v1/nodes/n1/agents/a1/assign"),
            RouteMatch::Matched(m)
                if m.id == RouteId::OwnerNodeAgentAssign
                    && m.param_raw("id") == Some("n1")
                    && m.param_raw("agentId") == Some("a1")
                    && m.id.allow_header() == "POST"
        ));
        assert!(matches!(
            match_route("/api/v1/nodes/n1/agents/a1/take-over"),
            RouteMatch::Matched(m)
                if m.id == RouteId::OwnerNodeAgentTakeOver
                    && m.param_raw("id") == Some("n1")
                    && m.param_raw("agentId") == Some("a1")
                    && m.id.allow_header() == "POST"
        ));
        assert_eq!(match_route("/api/v1/nodes//cloud-control"), RouteMatch::NotFound);
        assert_eq!(match_route("/api/v1/nodes/n1/agents//assign"), RouteMatch::NotFound);

        // RFC-016 §6.1 unified providers settings & node snapshot sync routes
        assert!(matches!(
            match_route("/api/v1/settings/providers"),
            RouteMatch::Matched(m)
                if m.id == RouteId::OwnerSettingsProviders
                    && m.id.allow_header() == "GET, PUT, DELETE"
                    && !m.id.is_cloud_owner_route()
                    && m.id.is_no_store_error()
        ));
        assert!(matches!(
            match_route("/api/node/sync/providers"),
            RouteMatch::Matched(m)
                if m.id == RouteId::NodeSyncProviders
                    && m.id.allow_header() == "GET"
                    && m.id.is_nodes_gated()
                    && m.id.is_no_store_error()
        ));
        assert!(matches!(
            match_route("/api/node/sync/providers/ack"),
            RouteMatch::Matched(m)
                if m.id == RouteId::NodeSyncProvidersAck
                    && m.id.allow_header() == "POST"
                    && m.id.is_nodes_gated()
                    && m.id.is_no_store_error()
        ));
        // Retired legacy routes MUST return 404 NotFound
        assert_eq!(match_route("/api/v1/settings/magpie-cloud"), RouteMatch::NotFound);
        assert_eq!(match_route("/api/node/sync/magpie"), RouteMatch::NotFound);
        assert_eq!(match_route("/api/node/sync/magpie/ack"), RouteMatch::NotFound);

        // SPA paths fall back to UI
        assert_eq!(match_route("/"), RouteMatch::UiFallback);
        assert_eq!(match_route("/settings/nodes"), RouteMatch::UiFallback);
        assert_eq!(match_route("/assets/app.js"), RouteMatch::UiFallback);
    }
}
