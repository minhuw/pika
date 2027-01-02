import type { JsonValue } from "@earendil-works/chord/json";
import type { Api, ModelCost, ModelInputModality } from "@earendil-works/pi-ai";

export const CLOUD_CONV_PROTO_VERSION = "1";
export const PIKA_CONTROL_PLANE_UNAVAILABLE = "PIKA_CONTROL_PLANE_UNAVAILABLE";
export const SB_BUDGET_EXHAUSTED = "SB_BUDGET_EXHAUSTED";
export const CONFIG_CACHE_TTL_MS = 10_000;

// Size, count, and timing bounds from RFC-010 §3 & §4.2–4.4
export const KiB = 1024;
export const MiB = 1024 * 1024;

export const MAX_REQUEST_BODY_BYTES = 3 * MiB;
export const MAX_COMMAND_BODY_BYTES = 64 * KiB;
export const MAX_USER_WIRE_BYTES = 1_572_864; // 1.5 MiB
export const USER_ENVELOPE_HEADROOM_BYTES = 512;
export const MAX_ACTIVE_CONTEXT_BYTES = 4 * MiB;
export const PROACTIVE_COMPACT_BYTES = 256 * KiB;
export const MAX_QUEUED_ITEM_BYTES = 512 * KiB;
export const MAX_USER_INBOX_BYTES = 896 * KiB;
export const MAX_TOTAL_INBOX_BYTES = 1 * MiB;
export const MAX_INBOX_ITEMS = 8;
export const MAX_COMPACTION_SUMMARY_BYTES = 64 * KiB;
export const DEFAULT_COMPACTION_KEEP_RECENT_TOKENS = 20_000;
export const BYTE_COMPACTION_TRIGGER_BYTES = 2 * MiB;
export const PROACTIVE_COMPACT_KEEP_RECENT_BYTES = 1 * MiB;
export const MANUAL_COMPACT_HIGH_WATER_BYTES = 3 * MiB;
export const MANUAL_COMPACT_HIGH_KEEP_BYTES = 512 * KiB;
export const IMAGE_TOKEN_COST_ESTIMATE = 1_600;
export const RESCUE_INBOX_DELTA_PAGE_ROWS = 64;
export const RESCUE_INBOX_DELTA_PAGE_MAX_BYTES = 512 * KiB;
export const MAX_OUTBOX_BYTES = 64 * MiB;
export const MAX_INLINE_BATCH_WIRE_BYTES = 1 * MiB;
export const MAX_INLINE_BATCH_JSON_BYTES = 2 * MiB;
export const MAX_STUB_BYTES = 256 * KiB;
export const MAX_TOOL_OUTPUT_BYTES = 256 * KiB;
export const MAX_MESSAGES_PAGE_BYTES = 2 * MiB;
export const MAX_PROJECTOR_SLICE_BYTES = 2 * MiB;
export const EXPORT_PAGE_MAX_BYTES = 512 * KiB;
export const MAX_SQLITE_BIND_PARAMS = 90;
export const MAX_IMAGE_BASE64_BYTES = 512 * KiB;
export const MAX_IMAGE_RAW_BYTES = 393_216;
export const MAX_IMAGES_PER_MESSAGE = 2;
export const MAX_ADMISSION_FIFO = 64;
export const MAX_SB_CALLS_CHAIN = 24;
export const MAX_SB_CALLS_FLUSH = 8;
export const DEFAULT_MAX_DB_BYTES = 768 * MiB;
export const DEFAULT_MAX_TURNS = 24;
export const DEFAULT_MAX_BATCH_LINES = 64;
export const PURGE_WAIT_BUDGET_MS = 3_000;
export const SSE_MAX_SUBSCRIBERS = 8;
export const SSE_MAX_SNAPSHOT_BYTES = 192 * KiB;
export const SSE_MAX_SUBSCRIBER_QUEUE_BYTES = 256 * KiB;
export const SSE_MAX_DO_BUFFER_BYTES = 2 * MiB;
export const SSE_IDLE_CLOSE_MS = 15_000;
export const MCP_MAX_PAGES = 8;
export const MCP_MAX_CUMULATIVE_BYTES = 512 * KiB;
export const MCP_MAX_SSE_EVENTS = 256;
export const MCP_WALL_TIMEOUT_MS = 30_000;
export const MAX_REMOTE_MCP_SERVERS = 16;

// RFC-014 / RFC-015 / RFC-016 Phase A constants
export const APPROVAL_DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;
export const WAIT_DEFAULT_TTL_MS = 60 * 60 * 1_000;
export const WAIT_MAX_TTL_MS = 24 * 60 * 60 * 1_000;
export const BOT_PROMPT_BUDGET_TOKENS = 4_096;
export const BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS = 12_288;
export const SOUL_MD_MAX_BYTES = 8_192;
export const NODE_LIST_MAX_OUTPUT_BYTES = MAX_TOOL_OUTPUT_BYTES;
export const NODE_LIST_RPC_TIMEOUT_MS = 10_000;
export const AGENT_STATUS_RPC_TIMEOUT_MS = 5_000;
export const AGENT_CONTROL_RPC_TIMEOUT_MS = 10_000;
export const WORKTREE_CREATE_RPC_TIMEOUT_MS = 30_000;
export const WAIT_RPC_TIMEOUT_MS = 10_000;
export const CLOUD_AGENT_MUTATING_OP_EXPIRES_MS = 60_000;
export const CLOUD_AGENT_READ_OP_EXPIRES_MS = 15_000;
export const MAX_ADMISSION_HOPS = 64;

export type AgentExecFloor = "read-only" | "propose-only" | "full";
export type CloudOwnerKind = "human" | "bot_persistent" | "bot_automated";
export type TrustClass = "owner_trusted" | "untrusted_external";
export type AdmissionKind =
	| "user_chat"
	| "agent_event"
	| "room_mention"
	| "doc_batch"
	| "webhook"
	| "schedule"
	| "approval_result"
	| "wait_fired";
export type TriggerKind =
	| "owner_chat"
	| "owner_doc_batch"
	| "owner_schedule"
	| "look_around"
	| "room_mention_owner"
	| "room_mention_non_owner"
	| "external_webhook";
export type PolicyEffect = "allow" | "ask" | "deny";
export type ApprovalReplaySafety = "safe" | "unsafe";
export type ApprovalState =
	| "open"
	| "executing"
	| "completed"
	| "denied"
	| "expired"
	| "cancelled"
	| "unknown";
export type ApprovalTerminalState = "completed" | "denied" | "expired" | "cancelled" | "unknown";
export type InternalReceiptOutcome = "admitted" | "discarded_stale_epoch";

export interface Env {
	CONVERSATION_DO: DurableObjectNamespace;
	PIKA_EDGE: Fetcher;
	/** Private chat history segments, in the same R2 bucket as PIKA_OBJECTS. */
	PIKA_HISTORY?: R2Bucket;
	PIKA_BASE_PATH?: string;
	PIKA_CONV_MAX_DB_BYTES?: string;
	PIKA_CLOUD_CONV_SECRET?: string;
	/** Documents (workers/pika-docs). Both are set or the conversation has no document tools. */
	PIKA_DOCS?: Fetcher;
	PIKA_DOCS_SECRET?: string;
}

export type CloudDataAccessMode = "unrestricted" | "private_memory" | "external_tools";
export type CloudStatus = "idle" | "running" | "queued" | "paused" | "interrupted" | "error";
export type CloudArchiveState = "ok" | "pending" | "paused" | "desynced";

/** On `/status`, `GET /messages`, and the `507 storage_quota_exceeded` body. */
export interface CloudStorageCapacity {
	storageBytes: number;
	storageLimitBytes: number;
}

export type CloudThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type CloudServiceTier = "standard" | "fast" | "flex";

export interface CloudConversationTools {
	memory: boolean;
	web: boolean;
	mcp: boolean;
	browser: boolean;
	nodes?: boolean;
	waits?: boolean;
}

export interface CloudModelDescriptor {
	id: string;
	name?: string;
	api: Api;
	provider: string;
	baseUrl?: string;
	reasoning?: boolean;
	input?: ModelInputModality[];
	cost?: ModelCost;
	contextWindow: number;
	maxTokens: number;
	headers?: Record<string, string>;
}

export interface CloudDirectProviderConfig {
	id: string;
	name?: string;
	api: Api;
	baseUrl: string;
	apiKey: string;
	headers?: Record<string, string>;
}

export interface CloudRemoteMcpConfig {
	id: string;
	name?: string;
	url: string;
	apiKey?: string;
	headers?: Record<string, string>;
	allowedTools?: string[];
}

export interface EdgeConfigResponse {
	conversationId: string;
	lifecycleState: "initializing" | "active" | "sealed" | "deleting" | "released";
	initNonce: string;
	configRevision: number;
	archiveEpoch: number;
	sessionId: string;
	dataAccessMode: CloudDataAccessMode;
	paused?: boolean;
	ownerKind?: CloudOwnerKind;
	botId?: string | null;
	botEpoch?: number;
	trustClass?: TrustClass;
	projectId?: string | null;
	soulMd?: string | null;
	toolEffects?: Record<string, PolicyEffect> | null;
	allowedMemoryScopes?: string[] | null;
	name?: string | null;
	nameSource?: "auto" | "owner";
	provider?: string | null;
	model?: string | null;
	thinking?: CloudThinkingLevel | null;
	serviceTier?: CloudServiceTier | null;
	language?: string | null;
	tools?: Partial<CloudConversationTools>;
	modelMeta?: CloudModelDescriptor | null;
	snapshotRev?: number;
	magpieCloud?: {
		baseUrl: string;
		apiKey: string;
	} | null;
	directProviders?: CloudDirectProviderConfig[];
	remoteMcpServers?: CloudRemoteMcpConfig[];
}

export interface InitRequestBody {
	uid: string;
	conversationId: string;
	initNonce: string;
	sessionId: string;
	archiveEpoch?: number;
	configRevision?: number;
	dataAccessMode?: CloudDataAccessMode;
	ownerKind?: CloudOwnerKind;
	botId?: string | null;
	trustClass?: TrustClass;
	projectId?: string | null;
	botEpoch?: number;
	soulMd?: string | null;
	toolEffects?: Record<string, PolicyEffect> | null;
	allowedMemoryScopes?: string[] | null;
	triggerKind?: TriggerKind | null;
	provider?: string | null;
	model?: string | null;
	thinking?: CloudThinkingLevel | null;
	serviceTier?: CloudServiceTier | null;
	language?: string | null;
	tools?: Partial<CloudConversationTools>;
	modelMeta?: CloudModelDescriptor | null;
	headerTimestamp?: string;
}

export interface ConfigSyncBody {
	configRevision: number;
	dataAccessMode?: CloudDataAccessMode;
	provider?: string | null;
	model?: string | null;
	thinking?: CloudThinkingLevel | null;
	serviceTier?: CloudServiceTier | null;
	language?: string | null;
	tools?: Partial<CloudConversationTools>;
	modelMeta?: CloudModelDescriptor | null;
	soulMd?: string | null;
	toolEffects?: Record<string, PolicyEffect> | null;
	allowedMemoryScopes?: string[] | null;
}

export interface InternalAdmitRequestBody {
	producer: string;
	occurrenceId: string;
	recipient?: string;
	contentDigest?: string;
	admissionId?: string;
	kind: AdmissionKind;
	triggerKind: TriggerKind;
	trustClass: TrustClass;
	projectId?: string | null;
	botEpoch?: number;
	message?: string | Array<{ type: "text"; text: string } | PostMessageImageInput>;
	text?: string;
	content?: string | Array<{ type: "text"; text: string } | PostMessageImageInput>;
	images?: PostMessageImageInput[];
	whenBusy?: "steer" | "followUp";
	pinnedMemory?: string;
	toolEffects?: Record<string, PolicyEffect> | null;
	allowedMemoryScopes?: string[] | null;
	targetDocId?: string;
	targetRoom?: string;
	hops?: number;
	humanHinted?: boolean;
}

export interface PauseCutoffRequestBody {
	botId: string;
	abortEpoch: number;
}

export interface ApprovalSnapshotPayload {
	approvalId: string;
	frozenPolicyTarget: unknown;
	snapPaused: boolean;
	snapEpoch: number;
	snapPolicyEffect: PolicyEffect;
}

export interface ArchiveRepairBody {
	sessionId: string;
	archiveEpoch: number;
}

export interface PostMessageImageInput {
	type: "image";
	mimeType: string;
	data: string;
}

export interface PostMessageBody {
	requestId: string;
	message?: string | Array<{ type: "text"; text: string } | PostMessageImageInput>;
	text?: string;
	content?: string | Array<{ type: "text"; text: string } | PostMessageImageInput>;
	images?: PostMessageImageInput[];
	delivery?: "prompt" | "steer" | "followUp" | "follow_up";
	mode?: "prompt" | "steer" | "followUp" | "follow_up";
}

export type CommandBody =
	| {
			type: "abort" | "compact" | "continue";
			customInstructions?: string;
			instructions?: string;
	  }
	| {
			type: "approval_approve";
			approvalId: string;
			snapshot: ApprovalSnapshotPayload;
	  }
	| {
			type: "approval_deny";
			approvalId: string;
			reason?: string;
	  };

export interface SealManifest {
	sealedEntryId: number;
	sealedEntryCount: number;
	sealedInboxCount: number;
	sealedSha256: string;
}

export interface AdmissionEntry {
	[key: string]: JsonValue;
	requestId: string;
	bodyHash: string;
	submissionId: number;
}

export interface SubmissionTurnContext {
	[key: string]: JsonValue;
	botEpoch: number | null;
	triggerKind: TriggerKind;
	targetDocId: string | null;
	targetRoom: string | null;
	hops: number | null;
	admissionId: string | null;
}

export interface PikaAdmissionState {
	[key: string]: JsonValue;
	sealed: boolean;
	entries: AdmissionEntry[];
	pausedTaskId: number | null;
	userAbortedTaskId: number | null;
	userTakeoverEpoch: number;
	/** Authoritative atomic Bot pause-cutoff epoch floor inside Pi's serialized SQLite transaction. */
	convMinEpoch: number;
	/** Maps internal submissionId string -> issuing botEpoch for BotPauseFence turn-level fencing. */
	submissionEpochs: Record<string, number>;
	/** Maps internal submissionId string -> issuing triggerKind / targetDocId / targetRoom / botEpoch. */
	submissionContexts: Record<string, SubmissionTurnContext>;
}

export interface FoldedSystemState {
	sections: Record<string, string>;
	tools: Record<string, unknown>;
}

export interface HostMetaRow {
	singleton: number;
	uid: string;
	conversation_id: string;
	init_nonce: string;
	state: "initializing" | "active";
	init_completed: number;
	init_check_at: number | null;
	sealed: number;
	sealed_entry_id: number | null;
	sealed_entry_count: number | null;
	sealed_inbox_count: number | null;
	sealed_sha256: string | null;
	session_id: string;
	archive_epoch: number;
	header_timestamp: string;
	projected_entry_id: number;
	last_projected_pika_id: string | null;
	last_snapshot_hash: string | null;
	folded_system_json: string | null;
	reset_system_after_compaction: number;
	model_meta_json: string | null;
	provider: string | null;
	model: string | null;
	thinking: string | null;
	service_tier: string | null;
	language: string | null;
	pinned_language: string | null;
	tools_json: string;
	config_revision: number;
	applied_config_revision: number;
	rejected_config_revision: number | null;
	config_sync_pending: number;
	last_compaction_attempted_head: number | null;
	meta_seq: number;
	meta_dirty: number;
	meta_dirty_gen: number;
	next_meta_retry_at: number | null;
	meta_retry_attempts: number;
	flush_gen: number;
	current_max_batch_lines: number;
	ok_batches_since_halve: number;
	zero_progress_count: number;
	reprepare_attempts: number;
	stage_retry_count: number;
	transport_400_count: number;
	same_500_count: number;
	last_500_offset: number | null;
	next_archive_retry_at: number | null;
	archive_retry_attempts: number;
	uncertain_ingest_offset: number | null;
	projection_blocked_until_ack: number;
	exec_paused: number;
	pause_epoch: number;
	paused_task_id: number | null;
	next_control_retry_at: number | null;
	control_retry_attempts: number;
	budget_yield_pending: number;
	budget_yield_until: number | null;
	open_retry_attempts: number;
	next_open_retry_at: number | null;
	pending_language_pending: number;
	pending_language: string | null;
	pending_language_revision: number | null;
	data_access_mode: CloudDataAccessMode;
	archive_state: CloudArchiveState;
	last_error: string | null;
	auto_name: string | null;
	last_turn_at: number | null;
	// RFC-014 / RFC-016 Phase A additive columns
	owner_kind: CloudOwnerKind;
	bot_id: string | null;
	trust_class: TrustClass;
	project_id: string | null;
	soul_md: string | null;
	conv_min_epoch: number;
	active_turn_bot_epoch: number | null;
	pending_cutoff_ack_epoch: number | null;
	released: number;
	tool_effects_json: string | null;
	allowed_memory_scopes_json: string | null;
	active_trigger_kind: TriggerKind | null;
	active_target_doc_id: string | null;
	active_target_room: string | null;
	active_turn_hops: number;
	active_admission_id: string | null;
	bot_budget_exceeded: number;
	bot_budget_reason: string | null;
	bot_budget_recorded_turn: number;
	bot_budget_recorded_usd_micros: number;
	bot_usage_reconcile_pending: number;
	repair_target_entry_id: number | null;
	repair_target_offset: number | null;
	repair_target_epoch: number | null;
	repair_target_flush_gen: number | null;
	repair_target_project_failures: number;
	// Old conversation history (0.13.0)
	history_evicted_to: number;
	history_evicting: number;
	history_put_at: number | null;
	history_failures: number;
}

export interface HostApprovalRow {
	approval_id: string;
	intent_key: string;
	tool_name: string;
	normalized_args_json: string;
	frozen_policy_target_json: string;
	target_summary: string;
	replay_safety: ApprovalReplaySafety;
	bot_epoch: number;
	state: ApprovalState;
	expires_at: number;
	external_receipt: number;
	exec_recovery: number;
	proj_rev: number;
	proj_dirty: number;
	result_delivery_pending: number;
	destination_json: string | null;
	last_result_json: string | null;
	created_at: number;
	updated_at: number;
}

export interface HostInternalReceiptRow {
	producer: string;
	occurrence_id: string;
	recipient: string;
	content_digest: string;
	submission_id: string | null;
	outcome: InternalReceiptOutcome;
	admitted_at: number;
}

export interface WatermarkRow {
	singleton: number;
	acked_offset: number;
	next_byte_offset: number;
	outbox_bytes: number;
}

export interface OutboxMetaRow {
	outbox_seq: number;
	byte_offset: number;
	wire_bytes: number;
}

export interface OutboxRow extends OutboxMetaRow {
	line_utf8: string;
}

export interface StagedRefRow {
	outbox_seq: number;
	sha256: string;
	staged_key: string;
	raw_bytes: number;
}
