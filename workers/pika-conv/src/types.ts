import type { JsonValue } from "@earendil-works/chord/json";
import type { Api, ModelCost, ModelInputModality } from "@earendil-works/pi-ai";

export const CLOUD_CONV_PROTO_VERSION = "1";
export const WORKER_VERSION = "0.4.1";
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
export const MAX_OUTBOX_RECOMPUTE_BYTES = 4 * MiB;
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

export interface Env {
	CONVERSATION_DO: DurableObjectNamespace;
	PIKA_EDGE: Fetcher;
	PIKA_BASE_PATH?: string;
	PIKA_CONV_MAX_DB_BYTES?: string;
	PIKA_CLOUD_CONV_SECRET?: string;
	PIKA_CLOUD_CONV_SECRET_NEXT?: string;
	PIKA_CLOUD_CONV_SEND_KEY?: string;
	PIKA_CONV_VERSION?: string;
}

export type CloudDataAccessMode = "unrestricted" | "private_memory" | "external_tools";
export type CloudStatus = "idle" | "running" | "queued" | "paused" | "interrupted" | "error";
export type CloudArchiveState = "ok" | "pending" | "paused" | "desynced";
export type CloudThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type CloudServiceTier = "standard" | "fast" | "flex";

export interface CloudConversationTools {
	memory: boolean;
	web: boolean;
	mcp: boolean;
	browser: boolean;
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
	lifecycleState: "initializing" | "active" | "sealed" | "deleting";
	initNonce: string;
	configRevision: number;
	archiveEpoch: number;
	sessionId: string;
	dataAccessMode: CloudDataAccessMode;
	name?: string | null;
	nameSource?: "auto" | "owner";
	provider?: string | null;
	model?: string | null;
	thinking?: CloudThinkingLevel | null;
	serviceTier?: CloudServiceTier | null;
	language?: string | null;
	tools?: Partial<CloudConversationTools>;
	modelMeta?: CloudModelDescriptor | null;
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

export interface CommandBody {
	type: "abort" | "compact" | "continue";
	customInstructions?: string;
	instructions?: string;
}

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

export interface PikaAdmissionState {
	[key: string]: JsonValue;
	sealed: boolean;
	entries: AdmissionEntry[];
	pausedTaskId: number | null;
	userAbortedTaskId: number | null;
	userTakeoverEpoch: number;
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
