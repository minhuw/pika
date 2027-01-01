import { type AgentRunState, type AgentThinkingLevel, normalizeAgentLanguage, type ServiceTier } from "@pika/protocol";
import { normalizeMagpieQuotaReport } from "../nodes/client/magpie-quota";
import type { MagpieQuotaReport } from "../nodes/contract";
import type { HarnessModelOption, HarnessModelProvider } from "../nodes/workspace/modelPreferences";
import { ApiError, apiErrorCode, type PikaApi } from "./api";
import { CLOUD_NODE_ID } from "./devices";
import { StreamingSha256, sha256BytesHex, sha256TextHex } from "./sha256";

export { CLOUD_NODE_ID };

// ---------------------------------------------------------------------------------------------------------------
// Domain types & enum parity (RFC-010 §4.1.1, §4.1.4, §4.3, §4.4)

export type CloudLifecycleState = "initializing" | "active" | "sealed" | "released" | "deleting";
export type CloudOwnerKind = "human" | "bot_persistent" | "bot_automated";
export type CloudTrustClass = "owner_trusted" | "untrusted_external";
export type CloudRepairState = "none" | "pending";
export type CloudDataAccessMode = "unrestricted" | "private_memory" | "external_tools";
export type CloudConversationStatus = "idle" | "running" | "queued" | "paused" | "interrupted" | "error";
export type CloudArchiveState = "ok" | "pending" | "paused" | "desynced";

export interface CloudConversationTools {
	memory: boolean;
	web: boolean;
	mcp: boolean;
	browser?: boolean;
}

export const DEFAULT_CLOUD_TOOLS: Readonly<CloudConversationTools> = {
	memory: true,
	web: false,
	mcp: false,
	browser: false,
};

/** pi-durable `UsageDoc` shape: cumulative per-model (and per-tool) buckets. */
export interface CloudUsageCost {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	total?: number;
}

export interface CloudUsageBucket {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	reasoning?: number;
	cacheWrite1h?: number;
	imageOutput?: number;
	cost?: CloudUsageCost;
}

export interface CloudConversationUsage {
	models?: Record<string, CloudUsageBucket>;
	tools?: Record<string, CloudUsageBucket>;
}

export interface CloudConversationSummary {
	id: string;
	lifecycleState: CloudLifecycleState;
	configRevision?: number;
	archiveEpoch?: number;
	repairState?: CloudRepairState;
	sealedEntryId?: number | null;
	sealedEntryCount?: number | null;
	sealedInboxCount?: number | null;
	sealedSha256?: string | null;
	sealPending?: boolean;
	dataAccessMode: CloudDataAccessMode;
	name?: string | null;
	nameSource?: "auto" | "owner";
	provider?: string | null;
	model?: string | null;
	thinking?: AgentThinkingLevel | null;
	serviceTier?: ServiceTier | null;
	language?: string | null;
	tools: CloudConversationTools;
	sessionId: string;
	pinned: boolean;
	archived: boolean;
	status: CloudConversationStatus;
	lastError?: string | null;
	archiveState: CloudArchiveState;
	createdAt: number;
	updatedAt: number;
	lastTurnAt?: number | null;
	projectId?: string | null;
	ownerKind?: CloudOwnerKind;
	botId?: string | null;
	trustClass?: CloudTrustClass;
	logicalKey?: string | null;
}

/** What a conversation stores and where the server stops taking messages. Older servers do not say. */
export interface CloudStorageCapacity {
	storageBytes?: number;
	storageLimitBytes?: number;
}

export interface CloudConversationDetail extends CloudConversationSummary, CloudStorageCapacity {
	usage?: CloudConversationUsage;
	contextUsage?: {
		tokens: number;
		contextWindow: number;
		percent: number;
	};
	pendingInboxCount?: number;
}

export interface CloudConversationsPage {
	items: CloudConversationSummary[];
	nextCursor?: string | null;
}

export interface CreateCloudConversationRequest {
	name?: string;
	provider?: string;
	model?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
	language?: string;
	tools?: Partial<CloudConversationTools>;
	contextWindow?: number;
	maxTokens?: number;
	api?: string;
	projectId?: string | null;
	ownerKind?: CloudOwnerKind;
	botId?: string;
	logicalKey?: string;
	continueFrom?: string;
}

export interface PatchCloudConversationRequest {
	name?: string | null;
	provider?: string;
	model?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
	language?: string | null;
	tools?: Partial<CloudConversationTools>;
	/** Only from `unrestricted` to a lock: the server never takes one back. */
	dataAccessMode?: CloudDataAccessMode;
	pinned?: boolean;
	archived?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	api?: string;
	projectId?: string | null;
	ownerKind?: CloudOwnerKind;
	botId?: string;
	logicalKey?: string;
}

export interface CloudImageAttachment {
	type: "image";
	data: string;
	mimeType: "image/png" | "image/jpeg" | "image/webp";
}

export interface CloudMessageEntry {
	id: number;
	entryId?: string;
	type: string;
	timestamp?: string | number;
	role?: "user" | "assistant" | "toolResult" | "system" | "custom" | (string & {});
	message?: Record<string, unknown>;
	summary?: string;
	customType?: string;
	content?: unknown;
	kind?: string;
	model?: unknown[];
	data?: Record<string, unknown>;
	raw?: Record<string, unknown>;
}

export interface CloudMessagesPage extends CloudStorageCapacity {
	items: CloudMessageEntry[];
	nextBeforeEntry?: number | null;
	nextAfterEntry?: number | null;
	hasMoreBefore?: boolean;
	hasMoreAfter?: boolean;
}

export type CloudDeliveryMode = "prompt" | "steer" | "follow_up";

export interface SendCloudMessageRequest {
	requestId: string;
	message: string;
	delivery?: CloudDeliveryMode;
	images?: CloudImageAttachment[];
}

export interface SendCloudMessageResult {
	accepted: boolean;
	ok?: boolean;
	submissionId?: string;
	requestId: string;
	status?: CloudConversationStatus;
	deduplicated?: boolean;
	queued?: boolean;
}

export type CloudCommandRequest = { type: "abort" } | { type: "compact"; customInstructions?: string } | { type: "continue" };

export interface CloudCommandResult {
	ok: boolean;
	status?: CloudConversationStatus;
}

export interface CloudSealResult {
	id: string;
	lifecycleState: "sealed";
	sealedEntryId: number;
	sealedEntryCount: number;
	sealedInboxCount: number;
	sealedSha256: string;
	archiveIncomplete?: boolean;
}

export interface CloudExportResult {
	/** Streamed NDJSON payload as a Blob built from `Uint8Array[]` chunks (never materialized as one V8 string). */
	blob?: Blob;
	/** Incrementally computed lowercase hex SHA-256 over streamed export bytes. */
	computedSha256?: string;
	/** Total byte length of the streamed NDJSON export. */
	byteLength?: number;
	/** Optional legacy UTF-8 string form for small in-memory test fixtures; omitted on streamed HTTP exports. */
	ndjson?: string;
	sealedEntryId: number | null;
	count: number | null;
	sha256: string | null;
	incomplete: boolean;
}

export interface CloudExportExpectedManifest {
	sealedEntryId?: number | null;
	sealedSha256?: string | null;
	sealedEntryCount?: number | null;
	sealedInboxCount?: number | null;
}

export interface CloudVerifiedExportReceipt {
	verified: true;
	sealedEntryId: number;
	sealedSha256: string;
	count: number | null;
}

export type CloudExportVerificationResult = CloudVerifiedExportReceipt | { verified: false; reason: string; computedSha256?: string };

export interface CloudArchiveRepairResult {
	id: string;
	sessionId: string;
	archiveEpoch: number;
	repairState: CloudRepairState;
	archiveState?: CloudArchiveState;
}

// Settings DTOs (RFC-010 §4.1.4, §4.4.2)

export interface CloudMagpieSettingsResponse {
	vaultConfigured: boolean;
	configured: boolean;
	revision: number;
	baseUrl: string | null;
	hasApiKey: boolean;
	keyHint: string | null;
	updatedAt: number | null;
}

export interface PutCloudMagpieSettingsRequest {
	baseUrl: string;
	apiKey?: string;
}

export const CLOUD_PROVIDER_API_PROTOCOLS = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
] as const;

export const CLOUD_MODEL_HINT_APIS: ReadonlySet<string> = new Set([
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
]);

export const CLOUD_MIN_CONTEXT_WINDOW = 4_096;
export const CLOUD_MAX_CONTEXT_WINDOW = 10_000_000;
export const CLOUD_MIN_MAX_TOKENS = 256;
export const CLOUD_MAX_MAX_TOKENS = 1_000_000;

export type CloudProviderApiProtocol = (typeof CLOUD_PROVIDER_API_PROTOCOLS)[number];

export interface CloudProviderConfigView {
	id: string;
	name?: string;
	api?: string;
	baseUrl: string;
	hasApiKey: boolean;
	keyHint: string | null;
	enabled: boolean;
	headers?: Record<string, string>;
	contextWindow?: number | null;
	maxTokens?: number | null;
	updatedAt?: number | null;
}

export interface CloudProviderConfigInput {
	id: string;
	name?: string;
	api?: string;
	baseUrl: string;
	apiKey?: string;
	enabled?: boolean;
	headers?: Record<string, string>;
	contextWindow?: number;
	maxTokens?: number;
}

export interface CloudProvidersSettingsResponse {
	vaultConfigured: boolean;
	revision: number;
	updatedAt: number | null;
	providers: CloudProviderConfigView[];
}

export interface PutCloudProvidersSettingsRequest {
	providers: CloudProviderConfigInput[];
}

export interface CloudMcpServerView {
	id: string;
	name: string;
	url: string;
	hasAuthToken: boolean;
	tokenHint: string | null;
	enabled: boolean;
	headers?: Record<string, string>;
	allowedTools?: string[] | null;
	updatedAt?: number | null;
}

export interface CloudMcpServerInput {
	id: string;
	name: string;
	url: string;
	authToken?: string;
	clearAuthToken?: boolean;
	enabled?: boolean;
	headers?: Record<string, string>;
	allowedTools?: string[];
}

export interface CloudMcpSettingsResponse {
	vaultConfigured: boolean;
	revision: number;
	updatedAt: number | null;
	servers: CloudMcpServerView[];
}

export interface PutCloudMcpSettingsRequest {
	servers: CloudMcpServerInput[];
}

export interface CloudModelInfo extends HarnessModelOption {
	provider: string;
	api?: string;
	maxTokens?: number;
}

export interface CloudModelsResponse {
	providers: HarnessModelProvider[];
	models: CloudModelInfo[];
	providerApis?: Record<string, string>;
	updatedAt?: number | null;
}

const CLOUD_SERVICE_TIER_APIS = new Set<string>([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
]);

/**
 * Whether a Cloud model API protocol supports OpenAI-style `service_tier` (`RFC-010` P2-01).
 * Returns true when `api` is omitted (default Magpie / N-1 server) or an OpenAI-family API;
 * returns false for non-OpenAI direct providers (`anthropic-messages`, `google-generative-ai`).
 */
export function cloudApiSupportsServiceTier(api: string | undefined | null): boolean {
	const normalized = api?.trim().toLowerCase();
	if (!normalized) return true;
	return CLOUD_SERVICE_TIER_APIS.has(normalized);
}

// ---------------------------------------------------------------------------------------------------------------
// Validation, encoding, & status helpers

const REQUEST_ID_RE = /^[\x21-\x7E]{1,128}$/;
const RESERVED_REQUEST_ID_PREFIXES = ["resume:", "compaction:"] as const;
const MAX_CLOUD_MCP_SERVERS = 16;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const CLOUD_MCP_MAX_SERVERS = MAX_CLOUD_MCP_SERVERS;

/**
 * True when a server response indicates the Cloud conversation has been permanently deleted/purged
 * (`HTTP 410` or `error === "conversation_deleted"`).
 */
export function isCloudConversationDeletedError(cause: unknown): boolean {
	if (!(cause instanceof ApiError)) return false;
	return cause.status === 410 || apiErrorCode(cause) === "conversation_deleted";
}

/** True when Cloud Conversations returns `409 idempotency_key_conflict`, meaning the server already has this `requestId`. */
export function isCloudIdempotencyConflict(cause: unknown): boolean {
	return cause instanceof ApiError && cause.status === 409 && apiErrorCode(cause) === "idempotency_key_conflict";
}

export const CLOUD_STORAGE_FULL_MESSAGE = "This conversation reached its storage limit. Start a new conversation to continue.";
/** From this share of its storage on, a conversation shows the storage notice. */
export const CLOUD_STORAGE_WARNING_RATIO = 0.8;

const CLOUD_STORAGE_FULL_CODES: ReadonlySet<string> = new Set(["storage_quota_exceeded", "storage_full"]);

export function isCloudStorageFullCode(code: string | undefined): boolean {
	return code !== undefined && CLOUD_STORAGE_FULL_CODES.has(code);
}

/** The conversation's own database is full (HTTP `507`). */
export function isCloudStorageFullError(cause: unknown): cause is ApiError {
	return cause instanceof ApiError && (cause.status === 507 || isCloudStorageFullCode(apiErrorCode(cause)));
}

/** The owner's own conversation: a bot's has a policy, a budget, and a trust that one of the owner would not have. */
export function isOwnersCloudConversation(conv: Pick<CloudConversationSummary, "ownerKind" | "botId" | "trustClass">): boolean {
	return (conv.ownerKind ?? "human") === "human" && !conv.botId && conv.trustClass !== "untrusted_external";
}

/** The capacity in a server answer, or nothing when it is absent or makes no sense. */
export function cloudStorageCapacityOf(raw: unknown): CloudStorageCapacity {
	const { storageBytes, storageLimitBytes } = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	if (typeof storageBytes !== "number" || typeof storageLimitBytes !== "number") return {};
	if (!(storageBytes >= 0) || !(storageLimitBytes > 0)) return {};
	return { storageBytes, storageLimitBytes };
}

/**
 * Classifies whether a Cloud request failure is outcome-uncertain (network drop, abort/timeout,
 * HTTP 408, or 5xx where the server may have committed before the response arrived) vs a
 * definitive 4xx rejection (`400`, `401`, `403`, `404`, `409`, `410`, `413`, `415`, `422`, `429`).
 */
export function isUncertainCloudError(cause: unknown): boolean {
	if (!(cause instanceof ApiError)) return true;
	// Refused before anything was stored.
	if (apiErrorCode(cause) === "storage_quota_exceeded") return false;
	return cause.status === 0 || cause.status === 408 || cause.status >= 500;
}

const STREAM_BLOB_FALLBACK_CHUNK_BYTES = 1024 * 1024;

/** Computes lowercase hex SHA-256 of raw bytes incrementally without duplicating buffers. */
export async function computeCloudExportBytesSha256(data: ArrayBuffer | Uint8Array): Promise<string> {
	return sha256BytesHex(data);
}

/** Computes lowercase hex SHA-256 of UTF-8 text incrementally. */
export async function computeCloudExportSha256(ndjson: string): Promise<string> {
	return sha256TextHex(ndjson);
}

async function readBlobSliceBytes(slice: Blob): Promise<Uint8Array> {
	if (typeof slice.arrayBuffer === "function") {
		return new Uint8Array(await slice.arrayBuffer());
	}
	const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			if (reader.result instanceof ArrayBuffer) resolve(reader.result);
			else reject(new Error("Could not read local backup file."));
		};
		reader.onerror = () => reject(reader.error ?? new Error("Could not read local backup file."));
		reader.readAsArrayBuffer(slice);
	});
	return new Uint8Array(buffer);
}

/**
 * Streams a `ReadableStream<Uint8Array>` chunk-by-chunk, computing incremental SHA-256 in O(1) hasher
 * state and optionally collecting owned `Uint8Array<ArrayBuffer>[]` chunks for `new Blob(chunks)`.
 */
async function hashReadableStream(
	stream: ReadableStream<Uint8Array>,
	collectChunks: boolean,
): Promise<{ sha256: string; byteLength: number; chunks: Uint8Array<ArrayBuffer>[] }> {
	const hasher = new StreamingSha256();
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let byteLength = 0;
	const reader = stream.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			hasher.update(value);
			byteLength += value.byteLength;
			if (collectChunks) {
				const copy = new Uint8Array(new ArrayBuffer(value.byteLength));
				copy.set(value);
				chunks.push(copy);
			}
		}
	} finally {
		reader.releaseLock();
	}
	return { sha256: hasher.digestHex(), byteLength, chunks };
}

/** Computes lowercase hex SHA-256 of a `Blob` / `File` chunk-by-chunk via `blob.stream()` (or bounded 1 MiB slices). */
export async function computeCloudBlobSha256(file: Blob): Promise<{ sha256: string; byteLength: number }> {
	if (typeof file.stream === "function") {
		const { sha256, byteLength } = await hashReadableStream(file.stream(), false);
		return { sha256, byteLength };
	}
	const hasher = new StreamingSha256();
	let offset = 0;
	while (offset < file.size) {
		const slice = file.slice(offset, Math.min(file.size, offset + STREAM_BLOB_FALLBACK_CHUNK_BYTES));
		const chunk = await readBlobSliceBytes(slice);
		hasher.update(chunk);
		offset += chunk.byteLength;
		if (chunk.byteLength === 0) break;
	}
	return { sha256: hasher.digestHex(), byteLength: offset };
}

/**
 * Verifies a downloaded Cloud NDJSON export client-side before allowing conditional sealed deletion (RFC-010 P0-01):
 * - Rejects `incomplete === true` (`X-Pika-Export-Incomplete`)
 * - Requires a valid non-negative integer `sealedEntryId` and 64-hex `X-Pika-Export-Sha256`
 * - Uses incrementally computed SHA-256 over the streamed bytes (or hashes `blob` / `ndjson` incrementally)
 *   and compares against `X-Pika-Export-Sha256`
 * - When `expected` is provided, requires exact match against the conversation's sealed manifest.
 */
export async function verifyCloudExportResult(
	result: CloudExportResult,
	expected?: CloudExportExpectedManifest,
): Promise<CloudExportVerificationResult> {
	if (result.incomplete) {
		return {
			verified: false,
			reason:
				"Server flagged this export as incomplete (X-Pika-Export-Incomplete). Sealed deletion remains blocked until a complete export succeeds.",
		};
	}
	if (result.sealedEntryId === null || !Number.isSafeInteger(result.sealedEntryId) || result.sealedEntryId < 0) {
		return {
			verified: false,
			reason: "Export response is missing a valid X-Pika-Export-Sealed-Entry-Id header.",
		};
	}
	const headerSha = result.sha256?.trim().toLowerCase() ?? "";
	if (!SHA256_HEX_RE.test(headerSha)) {
		return {
			verified: false,
			reason: "Export response is missing a valid 64-character SHA-256 checksum header (X-Pika-Export-Sha256).",
		};
	}

	let computedSha256: string;
	try {
		const precomputed = result.computedSha256?.trim().toLowerCase();
		if (precomputed && SHA256_HEX_RE.test(precomputed)) {
			computedSha256 = precomputed;
		} else if (result.blob) {
			computedSha256 = (await computeCloudBlobSha256(result.blob)).sha256;
		} else if (typeof result.ndjson === "string") {
			computedSha256 = await computeCloudExportSha256(result.ndjson);
		} else {
			return {
				verified: false,
				reason: "Export payload is missing bytes for client-side SHA-256 verification.",
			};
		}
	} catch (cause) {
		return {
			verified: false,
			reason: cause instanceof Error ? cause.message : "Unable to compute client-side SHA-256 digest.",
		};
	}

	if (computedSha256 !== headerSha) {
		return {
			verified: false,
			reason: `Export SHA-256 mismatch: header reported ${headerSha.slice(0, 12)}…, downloaded NDJSON hashed to ${computedSha256.slice(0, 12)}….`,
			computedSha256,
		};
	}

	if (expected) {
		if (expected.sealedEntryId !== undefined) {
			if (expected.sealedEntryId === null || result.sealedEntryId !== expected.sealedEntryId) {
				return {
					verified: false,
					reason: `Export sealed entry ID (${result.sealedEntryId}) does not match conversation manifest (${expected.sealedEntryId ?? "missing"}).`,
					computedSha256,
				};
			}
		}
		if (expected.sealedSha256 !== undefined) {
			const expectedSha = expected.sealedSha256?.trim().toLowerCase() ?? "";
			if (!SHA256_HEX_RE.test(expectedSha) || computedSha256 !== expectedSha) {
				return {
					verified: false,
					reason: `Export SHA-256 (${computedSha256.slice(0, 12)}…) does not match conversation sealed manifest (${expectedSha ? `${expectedSha.slice(0, 12)}…` : "missing"}).`,
					computedSha256,
				};
			}
		}
		if (typeof expected.sealedEntryCount === "number" && typeof expected.sealedInboxCount === "number") {
			const expectedTotal = expected.sealedEntryCount + expected.sealedInboxCount;
			if (result.count === null || result.count !== expectedTotal) {
				return {
					verified: false,
					reason: `Export record count (${result.count ?? "missing"}) does not match conversation sealed manifest (${expectedTotal}).`,
					computedSha256,
				};
			}
		}
	}

	return {
		verified: true,
		sealedEntryId: result.sealedEntryId,
		sealedSha256: computedSha256,
		count: result.count,
	};
}

/** Returns true iff `receipt` is verified and matches the conversation's exact `(sealedEntryId, sealedSha256)`. */
export function matchesVerifiedCloudExport(
	receipt: CloudVerifiedExportReceipt | undefined,
	conv: Pick<CloudConversationSummary, "lifecycleState" | "sealedEntryId" | "sealedSha256"> | undefined,
): receipt is CloudVerifiedExportReceipt {
	if (!receipt?.verified || !conv) return false;
	if (conv.sealedEntryId == null || !conv.sealedSha256) return false;
	const expectedSha = conv.sealedSha256.trim().toLowerCase();
	return (
		SHA256_HEX_RE.test(expectedSha) && receipt.sealedEntryId === conv.sealedEntryId && receipt.sealedSha256.toLowerCase() === expectedSha
	);
}

/** Maps Cloud conversation status to existing Workbench `AgentRunState` (`error` and `paused` -> `interrupted` per RFC-010 §4.1.1). */
export function mapCloudStatusToAgentRunState(status: CloudConversationStatus): AgentRunState {
	switch (status) {
		case "running":
			return "running";
		case "queued":
			return "queued";
		case "paused":
		case "interrupted":
		case "error":
			return "interrupted";
		default:
			return "idle";
	}
}

/** Ensures strings contain no lone UTF-16 surrogates prior to JSON serialization or hashing (RFC-010 §4.2.2). */
export function toWellFormedString(value: string): string {
	const candidate = value as string & { toWellFormed?: () => string };
	if (typeof candidate.toWellFormed === "function") return candidate.toWellFormed();
	return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/**
 * Validates optional `contextWindow`, `maxTokens`, and `api` model metadata hints against
 * Rust `split_rpc/cloud.rs` bounds (`[4_096, 10_000_000]`, `[256, 1_000_000]`, `maxTokens < contextWindow`),
 * returning only valid fields safe to send on create/PATCH.
 */
export function sanitizeCloudModelMetaHints(hints: {
	contextWindow?: number | undefined;
	maxTokens?: number | undefined;
	api?: string | undefined;
}): { contextWindow?: number; maxTokens?: number; api?: string } {
	const cw =
		typeof hints.contextWindow === "number" &&
		Number.isFinite(hints.contextWindow) &&
		Math.trunc(hints.contextWindow) >= CLOUD_MIN_CONTEXT_WINDOW &&
		Math.trunc(hints.contextWindow) <= CLOUD_MAX_CONTEXT_WINDOW
			? Math.trunc(hints.contextWindow)
			: undefined;
	const rawMt =
		typeof hints.maxTokens === "number" &&
		Number.isFinite(hints.maxTokens) &&
		Math.trunc(hints.maxTokens) >= CLOUD_MIN_MAX_TOKENS &&
		Math.trunc(hints.maxTokens) <= CLOUD_MAX_MAX_TOKENS
			? Math.trunc(hints.maxTokens)
			: undefined;
	const mt = rawMt !== undefined && (cw === undefined || rawMt < cw) ? rawMt : undefined;
	const trimmedApi = hints.api?.trim();
	const api = trimmedApi && CLOUD_MODEL_HINT_APIS.has(trimmedApi) ? trimmedApi : undefined;
	return {
		...(cw !== undefined ? { contextWindow: cw } : {}),
		...(mt !== undefined ? { maxTokens: mt } : {}),
		...(api ? { api } : {}),
	};
}

/** Validates user-entered optional direct-provider `contextWindow` / `maxTokens` caps, returning an error message if invalid. */
export function validateCloudProviderModelLimits(contextWindow: number | undefined, maxTokens: number | undefined): string | null {
	if (
		contextWindow !== undefined &&
		(!Number.isSafeInteger(contextWindow) || contextWindow < CLOUD_MIN_CONTEXT_WINDOW || contextWindow > CLOUD_MAX_CONTEXT_WINDOW)
	) {
		return `Context window must be an integer between ${CLOUD_MIN_CONTEXT_WINDOW.toLocaleString("en")} and ${CLOUD_MAX_CONTEXT_WINDOW.toLocaleString("en")}.`;
	}
	if (
		maxTokens !== undefined &&
		(!Number.isSafeInteger(maxTokens) || maxTokens < CLOUD_MIN_MAX_TOKENS || maxTokens > CLOUD_MAX_MAX_TOKENS)
	) {
		return `Max output tokens must be an integer between ${CLOUD_MIN_MAX_TOKENS.toLocaleString("en")} and ${CLOUD_MAX_MAX_TOKENS.toLocaleString("en")}.`;
	}
	if (contextWindow !== undefined && maxTokens !== undefined && maxTokens >= contextWindow) {
		return "Max output tokens must be smaller than context window.";
	}
	return null;
}

export function isValidCloudRequestId(value: string): boolean {
	if (!REQUEST_ID_RE.test(value)) return false;
	return !RESERVED_REQUEST_ID_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function randomBase64UrlToken(byteCount = 16): string {
	const bytes = new Uint8Array(byteCount);
	if (typeof globalThis.crypto?.getRandomValues === "function") {
		globalThis.crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
	}
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function generateCloudRequestId(): string {
	return `req_${randomBase64UrlToken(16)}`;
}

export function generateIdempotencyKey(): string {
	return `idem_${randomBase64UrlToken(16)}`;
}

function isIpv4OrNumericHost(host: string): boolean {
	if (/^\d+(?:\.\d+){0,3}$/.test(host)) return true;
	if (/^0x[0-9a-f]+$/i.test(host)) return true;
	const parts = host.split(".");
	if (parts.length === 4 && parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]*|\d+)$/i.test(p))) return true;
	return false;
}

const FORBIDDEN_CLOUD_HOST_SUFFIXES = [
	".localhost",
	".local",
	".internal",
	".localdomain",
	".arpa",
	".lan",
	".intranet",
	".corp",
	".home",
] as const;

/**
 * Strict RFC-010 HTTPS public origin validator for `vault:magpie_cloud`, `vault:cloud_providers`, and `vault:cloud_mcp`.
 * Mirrors Rust `cloud_auth.rs` & Conv `origin.ts`: rejects `http://`, non-443 ports, embedded credentials, fragments,
 * query params unless `allowQuery` is set, IP literals, loopback, private/internal suffixes, and single-label hosts.
 */
export function validateCloudHttpsOrigin(
	raw: string,
	options?: { allowPath?: boolean; allowQuery?: boolean },
): { ok: true; normalized: string; origin: string } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, error: "URL is required." };
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, error: "Enter a valid https:// URL." };
	}
	if (parsed.protocol !== "https:") {
		return { ok: false, error: "Cloud URLs must use https://." };
	}
	if (parsed.port && parsed.port !== "443") {
		return { ok: false, error: "Cloud URLs must use the standard HTTPS port (443)." };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, error: "Cloud URLs must not embed credentials." };
	}
	if (parsed.hash) {
		return { ok: false, error: "Cloud URLs must not contain fragments." };
	}
	if (parsed.search && !options?.allowQuery) {
		return { ok: false, error: "Cloud URLs must not contain query parameters." };
	}
	const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
	if (!host) return { ok: false, error: "Cloud URL must include a hostname." };
	if (host.startsWith("[") || host.includes(":")) {
		return { ok: false, error: "IP literal hosts are not allowed for Cloud URLs." };
	}
	if (isIpv4OrNumericHost(host)) {
		return { ok: false, error: "IP address literals are not allowed for Cloud URLs." };
	}
	if (host === "localhost" || FORBIDDEN_CLOUD_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix)) || !host.includes(".")) {
		return {
			ok: false,
			error: "Cloud URL must use a public HTTPS domain (no localhost, private/local suffixes, or single-label hosts).",
		};
	}
	const cleanPath = parsed.pathname.replace(/\/+$/, "");
	if (!options?.allowPath) {
		if (cleanPath && cleanPath !== "/v1") {
			return { ok: false, error: "Gateway URL must be an origin (optionally ending in /v1)." };
		}
		return { ok: true, normalized: parsed.origin, origin: parsed.origin };
	}
	const querySuffix = options?.allowQuery ? parsed.search : "";
	const normalized = `${parsed.origin}${cleanPath || ""}${querySuffix}`;
	return { ok: true, normalized, origin: parsed.origin };
}

/** Extracts RFC-010 `409 cloud_session_active` conflict details from an Archive session or project deletion error. */
export function extractCloudSessionActiveError(
	cause: unknown,
	fallbackConversationId?: string,
): { conversationId?: string; message: string } | null {
	if (!(cause instanceof ApiError) || cause.status !== 409) return null;
	const body = cause.body && typeof cause.body === "object" ? (cause.body as Record<string, unknown>) : undefined;
	const code = apiErrorCode(cause) ?? (typeof body?.code === "string" ? body.code : undefined);
	if (code !== "cloud_session_active") return null;
	const details = body?.details && typeof body.details === "object" ? (body.details as Record<string, unknown>) : undefined;
	const fromDetails =
		typeof details?.conversationId === "string" && details.conversationId.trim() ? details.conversationId.trim() : undefined;
	const fromTop = typeof body?.conversationId === "string" && body.conversationId.trim() ? body.conversationId.trim() : undefined;
	const conversationId = fromDetails ?? fromTop ?? fallbackConversationId;
	return {
		...(conversationId ? { conversationId } : {}),
		message: "This session belongs to an active Cloud Conversation. Delete or seal the Cloud Conversation from Workspace instead.",
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Response normalizers (tolerant reader across Stage 2 / 3 / 4 & additive fields)

function normalizeTools(raw: unknown): CloudConversationTools {
	const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	return {
		memory: typeof rec.memory === "boolean" ? rec.memory : true,
		web: typeof rec.web === "boolean" ? rec.web : false,
		mcp: typeof rec.mcp === "boolean" ? rec.mcp : false,
		browser: false,
	};
}

function normalizeConversationSummary(raw: unknown): CloudConversationSummary {
	const rec = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const toolsRaw = rec.tools ?? (typeof rec.toolsJson === "string" ? safeJsonParse(rec.toolsJson) : undefined);
	return {
		id: String(rec.id ?? ""),
		lifecycleState: (typeof rec.lifecycleState === "string" ? rec.lifecycleState : "active") as CloudLifecycleState,
		...(typeof rec.configRevision === "number" ? { configRevision: rec.configRevision } : {}),
		...(typeof rec.archiveEpoch === "number" ? { archiveEpoch: rec.archiveEpoch } : {}),
		...(typeof rec.repairState === "string" ? { repairState: rec.repairState as CloudRepairState } : {}),
		...(rec.sealedEntryId !== undefined ? { sealedEntryId: rec.sealedEntryId as number | null } : {}),
		...(rec.sealedEntryCount !== undefined ? { sealedEntryCount: rec.sealedEntryCount as number | null } : {}),
		...(rec.sealedInboxCount !== undefined ? { sealedInboxCount: rec.sealedInboxCount as number | null } : {}),
		...(rec.sealedSha256 !== undefined ? { sealedSha256: rec.sealedSha256 as string | null } : {}),
		...(typeof rec.sealPending === "boolean" ? { sealPending: rec.sealPending } : {}),
		dataAccessMode: (typeof rec.dataAccessMode === "string" ? rec.dataAccessMode : "unrestricted") as CloudDataAccessMode,
		name: typeof rec.name === "string" ? rec.name : null,
		...(rec.nameSource === "auto" || rec.nameSource === "owner" ? { nameSource: rec.nameSource } : {}),
		provider: typeof rec.provider === "string" ? rec.provider : null,
		model: typeof rec.model === "string" ? rec.model : null,
		thinking: (typeof rec.thinking === "string" ? rec.thinking : null) as AgentThinkingLevel | null,
		serviceTier: (typeof rec.serviceTier === "string" ? rec.serviceTier : null) as ServiceTier | null,
		language: typeof rec.language === "string" ? rec.language : null,
		tools: normalizeTools(toolsRaw),
		sessionId: String(rec.sessionId ?? ""),
		pinned: Boolean(rec.pinned),
		archived: Boolean(rec.archived),
		status: (typeof rec.status === "string" ? rec.status : "idle") as CloudConversationStatus,
		lastError: typeof rec.lastError === "string" ? rec.lastError : null,
		archiveState: (typeof rec.archiveState === "string" ? rec.archiveState : "ok") as CloudArchiveState,
		createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
		updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
		lastTurnAt: typeof rec.lastTurnAt === "number" ? rec.lastTurnAt : null,
		...(rec.projectId !== undefined ? { projectId: typeof rec.projectId === "string" ? rec.projectId : null } : {}),
		...(typeof rec.ownerKind === "string" ? { ownerKind: rec.ownerKind as CloudOwnerKind } : {}),
		...(rec.botId !== undefined ? { botId: typeof rec.botId === "string" ? rec.botId : null } : {}),
		...(typeof rec.trustClass === "string" ? { trustClass: rec.trustClass as CloudTrustClass } : {}),
		...(rec.logicalKey !== undefined ? { logicalKey: typeof rec.logicalKey === "string" ? rec.logicalKey : null } : {}),
	};
}

function normalizeConversationDetail(raw: unknown): CloudConversationDetail {
	const wrapped =
		raw && typeof raw === "object" && "conversation" in (raw as Record<string, unknown>)
			? ((raw as Record<string, unknown>).conversation as Record<string, unknown>)
			: (raw as Record<string, unknown>);
	const top = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const base = normalizeConversationSummary(wrapped);
	const usage = (wrapped?.usage ?? top.usage) as CloudConversationUsage | undefined;
	const contextUsage = (wrapped?.contextUsage ?? top.contextUsage) as CloudConversationDetail["contextUsage"];
	const pendingInboxCount =
		typeof wrapped?.pendingInboxCount === "number"
			? wrapped.pendingInboxCount
			: typeof top.pendingInboxCount === "number"
				? top.pendingInboxCount
				: undefined;
	return {
		...base,
		...(usage ? { usage } : {}),
		...(contextUsage ? { contextUsage } : {}),
		...(pendingInboxCount !== undefined ? { pendingInboxCount } : {}),
		...cloudStorageCapacityOf(wrapped),
	};
}

function normalizeModelsResponse(raw: unknown): CloudModelsResponse {
	const rec = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	if (Array.isArray(rec.providers)) {
		const providers: HarnessModelProvider[] = [];
		const models: CloudModelInfo[] = [];
		const providerApis: Record<string, string> = {};
		for (const item of rec.providers) {
			if (!item || typeof item !== "object") continue;
			const p = item as Record<string, unknown>;
			const providerId = String(p.providerId ?? p.id ?? "magpie");
			const name = String(p.name ?? providerId);
			const providerApi = typeof p.api === "string" && p.api.trim() ? p.api.trim() : undefined;
			if (providerApi) providerApis[providerId] = providerApi;
			const providerCw =
				typeof p.contextWindow === "number" && Number.isFinite(p.contextWindow) && p.contextWindow > 0
					? Math.trunc(p.contextWindow)
					: undefined;
			const providerMt =
				typeof p.maxTokens === "number" && Number.isFinite(p.maxTokens) && p.maxTokens > 0 ? Math.trunc(p.maxTokens) : undefined;
			const rawModels = Array.isArray(p.models) ? p.models : [];
			const mapped: HarnessModelOption[] = [];
			for (const m of rawModels) {
				if (!m || typeof m !== "object") continue;
				const mr = m as Record<string, unknown>;
				const id = String(mr.id ?? "");
				if (!id) continue;
				const modelCw =
					typeof mr.contextWindow === "number" && Number.isFinite(mr.contextWindow) && mr.contextWindow > 0
						? Math.trunc(mr.contextWindow)
						: undefined;
				const contextWindow = modelCw !== undefined && providerCw !== undefined ? Math.min(modelCw, providerCw) : (modelCw ?? providerCw);
				const rawMaxTokens = mr.maxTokens ?? mr.max_tokens ?? mr.outputTokenLimit;
				const modelMt =
					typeof rawMaxTokens === "number" && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0 ? Math.trunc(rawMaxTokens) : undefined;
				const maxTokens = modelMt !== undefined && providerMt !== undefined ? Math.min(modelMt, providerMt) : (modelMt ?? providerMt);
				const opt: HarnessModelOption = {
					id,
					...(typeof mr.name === "string" ? { name: mr.name } : {}),
					...(typeof mr.reasoning === "boolean" ? { reasoning: mr.reasoning } : {}),
					...(contextWindow !== undefined ? { contextWindow } : {}),
					...(maxTokens !== undefined ? { maxTokens } : {}),
					...(mr.cost && typeof mr.cost === "object" ? { cost: mr.cost as HarnessModelOption["cost"] } : {}),
				};
				const modelApi = typeof mr.api === "string" && mr.api.trim() ? mr.api.trim() : providerApi;
				mapped.push(opt);
				models.push({ ...opt, provider: providerId, ...(modelApi ? { api: modelApi } : {}) });
			}
			providers.push({
				providerId,
				name,
				configured: typeof p.configured === "boolean" ? p.configured : mapped.length > 0,
				models: mapped,
			});
		}
		return {
			providers,
			models,
			...(Object.keys(providerApis).length > 0 ? { providerApis } : {}),
			...(typeof rec.updatedAt === "number" ? { updatedAt: rec.updatedAt } : {}),
		};
	}

	const rawList = Array.isArray(rec.models) ? rec.models : Array.isArray(rec.data) ? rec.data : [];
	const byProvider = new Map<string, HarnessModelOption[]>();
	const models: CloudModelInfo[] = [];
	for (const m of rawList) {
		if (!m || typeof m !== "object") continue;
		const mr = m as Record<string, unknown>;
		const id = String(mr.id ?? "");
		if (!id) continue;
		const provider = typeof mr.provider === "string" && mr.provider.trim() ? mr.provider.trim() : "magpie";
		const rawMaxTokens = mr.maxTokens ?? mr.max_tokens ?? mr.outputTokenLimit;
		const maxTokens =
			typeof rawMaxTokens === "number" && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0 ? Math.trunc(rawMaxTokens) : undefined;
		const opt: HarnessModelOption = {
			id,
			...(typeof mr.name === "string" ? { name: mr.name } : {}),
			...(typeof mr.reasoning === "boolean" ? { reasoning: mr.reasoning } : {}),
			...(typeof mr.contextWindow === "number" ? { contextWindow: mr.contextWindow } : {}),
			...(maxTokens !== undefined ? { maxTokens } : {}),
			...(mr.cost && typeof mr.cost === "object" ? { cost: mr.cost as HarnessModelOption["cost"] } : {}),
		};
		const list = byProvider.get(provider) ?? [];
		list.push(opt);
		byProvider.set(provider, list);
		models.push({ ...opt, provider, ...(typeof mr.api === "string" ? { api: mr.api } : {}) });
	}
	const providers: HarnessModelProvider[] = [...byProvider.entries()].map(([providerId, list]) => ({
		providerId,
		name: providerId === "magpie" ? "Cloud Magpie" : providerId,
		configured: true,
		models: list,
	}));
	return { providers, models, ...(typeof rec.updatedAt === "number" ? { updatedAt: rec.updatedAt } : {}) };
}

function mapPiDurableKindToRole(kind: string): CloudMessageEntry["role"] | undefined {
	switch (kind) {
		case "pi.user":
			return "user";
		case "pi.assistant":
			return "assistant";
		case "pi.tool-result":
			return "toolResult";
		case "pi.system":
			return "system";
		case "pi.custom":
			return "custom";
		default:
			return undefined;
	}
}

/**
 * Normalizes both canonical Web message entries (`{ type: "message", message: { role, content } }`)
 * and raw `pi-durable` `EntryRecord` shapes (`{ id, kind: "pi.user"|"pi.assistant"|"pi.tool-result"|"pi.compaction", model, data }`).
 */
export function normalizeCloudMessageEntry(raw: unknown): CloudMessageEntry | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const id = typeof rec.id === "number" ? rec.id : typeof rec.entryNum === "number" ? rec.entryNum : NaN;
	if (!Number.isSafeInteger(id)) return null;

	const kind = typeof rec.kind === "string" ? rec.kind : undefined;
	const data = rec.data && typeof rec.data === "object" && !Array.isArray(rec.data) ? (rec.data as Record<string, unknown>) : undefined;
	const modelArr = Array.isArray(rec.model) ? rec.model : undefined;
	const firstModel =
		modelArr && modelArr[0] && typeof modelArr[0] === "object" && !Array.isArray(modelArr[0])
			? (modelArr[0] as Record<string, unknown>)
			: undefined;

	const type =
		typeof rec.type === "string"
			? rec.type
			: kind === "pi.compaction"
				? "compaction"
				: kind === "pi.system"
					? "system"
					: kind === "pi.custom"
						? "custom"
						: "message";

	const kindRole = kind ? mapPiDurableKindToRole(kind) : undefined;
	const existingMessage =
		rec.message && typeof rec.message === "object" && !Array.isArray(rec.message) ? (rec.message as Record<string, unknown>) : undefined;

	let message: Record<string, unknown> | undefined = existingMessage;
	if (!message && firstModel) {
		message = {
			...firstModel,
			...(typeof firstModel.role === "string" ? {} : kindRole ? { role: kindRole } : {}),
		};
	} else if (!message && data && type === "message") {
		const content = data.content ?? data.text ?? data.message;
		if (content !== undefined) {
			message = {
				...(kindRole ? { role: kindRole } : typeof data.role === "string" ? { role: data.role } : {}),
				content,
				...(typeof data.toolName === "string" ? { toolName: data.toolName } : {}),
				...(typeof data.isError === "boolean" ? { isError: data.isError } : {}),
			};
		}
	}

	const role =
		(typeof rec.role === "string" ? rec.role : undefined) ?? (typeof message?.role === "string" ? message.role : undefined) ?? kindRole;

	const summary = typeof rec.summary === "string" ? rec.summary : typeof data?.summary === "string" ? data.summary : undefined;
	const customType =
		typeof rec.customType === "string" ? rec.customType : typeof data?.customType === "string" ? data.customType : undefined;
	const timestamp =
		rec.timestamp !== undefined ? (rec.timestamp as string | number) : typeof rec.createdAt === "number" ? rec.createdAt : undefined;
	const content = rec.content !== undefined ? rec.content : (message?.content ?? data?.content ?? data?.text);

	return {
		id,
		entryId: typeof rec.entryId === "string" ? rec.entryId : `e_${id}`,
		type,
		...(timestamp !== undefined ? { timestamp } : {}),
		...(role ? { role } : {}),
		...(message ? { message } : {}),
		...(summary !== undefined ? { summary } : {}),
		...(customType !== undefined ? { customType } : {}),
		...(content !== undefined ? { content } : {}),
		...(kind ? { kind } : {}),
		...(modelArr ? { model: modelArr } : {}),
		...(data ? { data } : {}),
	};
}

/** Extracts in-flight streaming text & thinking from an SSE `snapshot` payload (canonical or raw `live.generation.message.content`). */
export function extractLiveStreamFromSnapshot(payload: Record<string, unknown>): { text: string; thinking: string } {
	let text = typeof payload.streamingText === "string" ? payload.streamingText : "";
	let thinking = typeof payload.streamingThinking === "string" ? payload.streamingThinking : "";
	if (text || thinking) return { text, thinking };

	const live = payload.live && typeof payload.live === "object" ? (payload.live as Record<string, unknown>) : undefined;
	const generation = live?.generation && typeof live.generation === "object" ? (live.generation as Record<string, unknown>) : undefined;
	const message =
		generation?.message && typeof generation.message === "object" ? (generation.message as Record<string, unknown>) : undefined;
	const content = message?.content;
	if (typeof content === "string") {
		return { text: content, thinking: "" };
	}
	if (Array.isArray(content)) {
		const textParts: string[] = [];
		const thinkingParts: string[] = [];
		for (const block of content) {
			if (typeof block === "string") {
				textParts.push(block);
				continue;
			}
			if (!block || typeof block !== "object") continue;
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string") textParts.push(b.text);
			else if (b.type === "thinking") {
				if (typeof b.thinking === "string") thinkingParts.push(b.thinking);
				else if (typeof b.text === "string") thinkingParts.push(b.text);
			}
		}
		text = textParts.join("");
		thinking = thinkingParts.join("");
	}
	return { text, thinking };
}

/** Extracts active tool slot states from an SSE `snapshot` payload (`live.tools`), preserving `isError`. */
export function extractLiveToolsFromSnapshot(
	payload: Record<string, unknown>,
): Array<{ id: string; name: string; status: "running" | "done" | "error" }> | undefined {
	const live = payload.live && typeof payload.live === "object" ? (payload.live as Record<string, unknown>) : undefined;
	if (!Array.isArray(live?.tools)) return undefined;
	const out: Array<{ id: string; name: string; status: "running" | "done" | "error" }> = [];
	for (const item of live.tools) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const id = typeof rec.callId === "string" ? rec.callId : typeof rec.id === "string" ? rec.id : "";
		if (!id) continue;
		const name = typeof rec.name === "string" ? rec.name : typeof rec.toolName === "string" ? rec.toolName : "tool";
		const status: "running" | "done" | "error" =
			rec.status === "running" ? "running" : rec.isError === true || rec.status === "error" ? "error" : "done";
		out.push({ id, name, status });
	}
	return out;
}

function safeJsonParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function parseOptionalHeaderInt(header: string | null): number | null {
	if (header === null || header.trim() === "") return null;
	const n = Number(header.trim());
	return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// ---------------------------------------------------------------------------------------------------------------
// SSE + Bounded Polling Subscription (RFC-010 §4.3.1–4.3.2)

export interface CloudSseEvent {
	event: string;
	id?: string;
	data: unknown;
	rawData: string;
}

export type CloudTransportMode = "sse" | "polling" | "dormant" | "closed";

export interface SubscribeCloudEventsOptions {
	/** Whether `/api/health` advertises `"sse"`. When false, uses bounded polling fallback. */
	sseSupported: boolean;
	/** Initial last-known entry ID so `/events?afterEntry=<n>` or polling only fetches newer entries. */
	getAfterEntry: () => number | undefined;
	/** Whether the conversation is currently active/running (determines polling cadence). */
	isActiveRun: () => boolean;
	/** Called for every parsed SSE event (`snapshot`, `message_update`, `turn_end`, etc.). */
	onEvent: (event: CloudSseEvent) => void;
	/** Called when `event: resync_required`, `snapshotTruncated: true`, `gapFromEntry`, polling tick, or focus/reconnect catch-up needs HTTP rehydration. */
	onResync: (
		reason: "resync_required" | "snapshot_truncated" | "poll" | "wake",
		context?: { gapFromEntry?: number },
	) => Promise<void> | void;
	/** Called when the transport mode changes (`sse`, `polling`, `dormant`, `closed`). */
	onModeChange?: (mode: CloudTransportMode) => void;
	/** Called when the conversation is terminally purged/deleted (`event: purged` or HTTP `410 conversation_deleted`). */
	onDeleted?: (reason: "purged" | "http_410", error?: unknown) => void;
	/** Called on non-fatal stream errors (e.g. `404`/`503` degraded status). */
	onError?: (error: unknown) => void;
	/** Active polling interval when `"sse"` is absent (ms, default 2000). */
	activePollMs?: number;
	/** Idle polling interval when `"sse"` is absent (ms, default 10000). */
	idlePollMs?: number;
}

export interface CloudEventSubscription {
	/** Wakes a dormant `idle_close` SSE stream or triggers an immediate poll tick (e.g. on `cloud_conv_status` WS event or local submit). */
	wake: (reason?: string) => void;
	/** Stops SSE / polling and releases all timers & listeners. */
	close: () => void;
}

/** Parses incremental SSE frames (`event:`, `data:`, `id:`) out of UTF-8 text chunks. */
export function createSseParser(onFrame: (frame: CloudSseEvent) => void): { push: (chunk: string) => void; flush: () => void } {
	let buffer = "";
	let eventName = "message";
	let eventId: string | undefined;
	let dataLines: string[] = [];

	const dispatch = () => {
		if (dataLines.length === 0 && eventName === "message" && eventId === undefined) return;
		const rawData = dataLines.join("\n");
		const parsed = rawData ? safeJsonParse(rawData) : undefined;
		onFrame({
			event: eventName || "message",
			...(eventId !== undefined ? { id: eventId } : {}),
			data: parsed !== undefined ? parsed : rawData,
			rawData,
		});
		eventName = "message";
		eventId = undefined;
		dataLines = [];
	};

	const processLine = (line: string) => {
		if (line === "") {
			dispatch();
			return;
		}
		if (line.startsWith(":")) return;
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		const rawVal = colon < 0 ? "" : line.slice(colon + 1);
		const value = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal;
		if (field === "event") eventName = value;
		else if (field === "data") dataLines.push(value);
		else if (field === "id" && !value.includes("\0")) eventId = value;
	};

	return {
		push(chunk: string) {
			buffer += chunk;
			let start = 0;
			for (let i = 0; i < buffer.length; i++) {
				const ch = buffer.charCodeAt(i);
				if (ch === 10 || ch === 13) {
					processLine(buffer.slice(start, i));
					if (ch === 13 && i + 1 < buffer.length && buffer.charCodeAt(i + 1) === 10) i++;
					start = i + 1;
				}
			}
			buffer = buffer.slice(start);
		},
		flush() {
			if (buffer.length > 0) {
				processLine(buffer);
				buffer = "";
			}
			dispatch();
		},
	};
}

// ---------------------------------------------------------------------------------------------------------------
// CloudApiClient

export interface CloudApiClientOptions {
	onDegradedStatus?: (error: ApiError) => void;
}

export class CloudApiClient {
	constructor(
		private readonly api: PikaApi,
		private readonly options: CloudApiClientOptions = {},
	) {}

	private handleError(error: unknown): never {
		if (error instanceof ApiError && (error.status === 404 || error.status === 503)) {
			this.options.onDegradedStatus?.(error);
		}
		if (isCloudStorageFullError(error)) {
			const body = error.body && typeof error.body === "object" ? error.body : {};
			throw new ApiError(
				error.status,
				CLOUD_STORAGE_FULL_MESSAGE,
				{ ...body, message: CLOUD_STORAGE_FULL_MESSAGE },
				error.retryAfter,
				error.reqId,
				error.code ?? "storage_quota_exceeded",
			);
		}
		throw error;
	}

	private async requestJson<T>(
		path: string,
		params: Record<string, string | number | boolean | null | undefined> = {},
		init?: RequestInit,
	): Promise<T> {
		try {
			const response = await this.api.fetchRaw(path, params, init, "application/json");
			const text = await response.text();
			return (text ? JSON.parse(text) : undefined) as T;
		} catch (error) {
			this.handleError(error);
		}
	}

	private sendJson<T>(
		path: string,
		method: "POST" | "PUT" | "PATCH" | "DELETE",
		body?: unknown,
		params: Record<string, string | number | boolean | null | undefined> = {},
		extraHeaders?: Record<string, string>,
	): Promise<T> {
		if (method === "DELETE") {
			return this.requestJson<T>(path, params, { method, ...(extraHeaders ? { headers: extraHeaders } : {}) });
		}
		return this.requestJson<T>(path, params, {
			method,
			headers: { "Content-Type": "application/json", ...extraHeaders },
			body: JSON.stringify(body ?? {}),
		});
	}

	// --- Settings: Origin-bound Cloud Magpie (`vault:magpie_cloud`) -----------------------------------------

	getMagpieCloudSettings(): Promise<CloudMagpieSettingsResponse> {
		return this.requestJson("settings/magpie-cloud");
	}

	saveMagpieCloudSettings(
		body: PutCloudMagpieSettingsRequest,
		context?: { currentBaseUrl?: string | null; hasExistingKey?: boolean },
	): Promise<CloudMagpieSettingsResponse> {
		const validated = validateCloudHttpsOrigin(body.baseUrl);
		if (!validated.ok) return Promise.reject(new Error(validated.error));
		const currentNorm = context?.currentBaseUrl ? validateCloudHttpsOrigin(context.currentBaseUrl) : null;
		const originChanged = !currentNorm || !currentNorm.ok || currentNorm.origin !== validated.origin;
		const trimmedKey = body.apiKey?.trim() ?? "";
		if ((originChanged || !context?.hasExistingKey) && !trimmedKey) {
			return Promise.reject(new Error("API key is required when configuring Cloud Magpie or changing its Base URL."));
		}
		const payload: PutCloudMagpieSettingsRequest = {
			baseUrl: validated.normalized,
			...(trimmedKey ? { apiKey: trimmedKey } : {}),
		};
		return this.sendJson("settings/magpie-cloud", "PUT", payload);
	}

	deleteMagpieCloudSettings(): Promise<CloudMagpieSettingsResponse> {
		return this.sendJson("settings/magpie-cloud", "DELETE");
	}

	// --- Settings: Stage 4 Direct Cloud Providers (`vault:cloud_providers`) ----------------------------------

	getCloudProvidersSettings(): Promise<CloudProvidersSettingsResponse> {
		return this.requestJson("settings/cloud-providers");
	}

	saveCloudProvidersSettings(body: PutCloudProvidersSettingsRequest): Promise<CloudProvidersSettingsResponse> {
		const normalizedProviders: CloudProviderConfigInput[] = [];
		for (const p of body.providers) {
			const validated = validateCloudHttpsOrigin(p.baseUrl, { allowPath: true });
			if (!validated.ok) return Promise.reject(new Error(`${p.name || p.id}: ${validated.error}`));
			const limitErr = validateCloudProviderModelLimits(p.contextWindow, p.maxTokens);
			if (limitErr) return Promise.reject(new Error(`${p.name || p.id}: ${limitErr}`));
			normalizedProviders.push({
				...p,
				baseUrl: validated.normalized,
				...(p.contextWindow !== undefined ? { contextWindow: p.contextWindow } : {}),
				...(p.maxTokens !== undefined ? { maxTokens: p.maxTokens } : {}),
			});
		}
		return this.sendJson("settings/cloud-providers", "PUT", { providers: normalizedProviders });
	}

	deleteCloudProvidersSettings(): Promise<CloudProvidersSettingsResponse> {
		return this.sendJson("settings/cloud-providers", "DELETE");
	}

	// --- Settings: Stage 4 Remote Cloud MCP Servers (`vault:cloud_mcp`) --------------------------------------

	getCloudMcpSettings(): Promise<CloudMcpSettingsResponse> {
		return this.requestJson("settings/cloud-mcp");
	}

	saveCloudMcpSettings(body: PutCloudMcpSettingsRequest): Promise<CloudMcpSettingsResponse> {
		if (body.servers.length > MAX_CLOUD_MCP_SERVERS) {
			return Promise.reject(new Error(`At most ${MAX_CLOUD_MCP_SERVERS} remote Cloud MCP servers are allowed.`));
		}
		const normalizedServers: CloudMcpServerInput[] = [];
		for (const server of body.servers) {
			const validated = validateCloudHttpsOrigin(server.url, { allowPath: true, allowQuery: true });
			if (!validated.ok) return Promise.reject(new Error(`${server.name || server.id}: ${validated.error}`));
			normalizedServers.push({ ...server, url: validated.normalized });
		}
		return this.sendJson("settings/cloud-mcp", "PUT", { servers: normalizedServers });
	}

	deleteCloudMcpSettings(): Promise<CloudMcpSettingsResponse> {
		return this.sendJson("settings/cloud-mcp", "DELETE");
	}

	// --- Models (`GET /api/v1/cloud/models`) -----------------------------------------------------------------

	async listModels(): Promise<CloudModelsResponse> {
		const raw = await this.requestJson<unknown>("cloud/models");
		return normalizeModelsResponse(raw);
	}

	/**
	 * Queries Cloud Magpie subscription quota directly from the server (`GET /api/v1/cloud/quota`).
	 * Degrades silently to `undefined` on N-1 servers (404), unconfigured Cloud Magpie (400), or
	 * transient upstream errors without triggering `/api/health` degradation checks (`COMPATIBILITY.md` §1.2).
	 */
	async getMagpieQuota(signal?: AbortSignal): Promise<MagpieQuotaReport | undefined> {
		try {
			const response = await this.api.fetchRaw("cloud/quota", {}, signal ? { signal } : undefined, "application/json");
			const text = await response.text();
			if (!text) return undefined;
			return normalizeMagpieQuotaReport(JSON.parse(text));
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError") throw error;
			return undefined;
		}
	}

	// --- Conversations CRUD & Lifecycle ----------------------------------------------------------------------

	async listConversations(params?: {
		order?: "updated" | "id";
		cursor?: string;
		limit?: number;
		archived?: boolean;
		includeArchived?: boolean;
		includeSealed?: boolean;
		/** Whose conversations; an older server ignores it and sends all. */
		owner?: "human" | "bot";
	}): Promise<CloudConversationsPage> {
		if (params?.archived !== undefined && params?.includeArchived !== undefined) {
			throw new Error("archived and includeArchived cannot be used together.");
		}
		const raw = await this.requestJson<{ items?: unknown[]; nextCursor?: string | null }>("cloud/conversations", {
			order: params?.order,
			cursor: params?.cursor,
			limit: params?.limit,
			...(params?.archived !== undefined ? { archived: params.archived } : {}),
			...(params?.includeArchived !== undefined ? { includeArchived: params.includeArchived } : {}),
			...(params?.includeSealed !== undefined ? { includeSealed: params.includeSealed } : {}),
			...(params?.owner !== undefined ? { owner: params.owner } : {}),
		});
		return {
			items: Array.isArray(raw?.items) ? raw.items.map(normalizeConversationSummary) : [],
			nextCursor: raw?.nextCursor ?? null,
		};
	}

	async createConversation(body: CreateCloudConversationRequest, options?: { idempotencyKey?: string }): Promise<CloudConversationDetail> {
		const key = options?.idempotencyKey?.trim() || generateIdempotencyKey();
		const sanitizedLanguage = body.language !== undefined ? normalizeAgentLanguage(body.language) : undefined;
		const hints = sanitizeCloudModelMetaHints({
			contextWindow: body.contextWindow,
			maxTokens: body.maxTokens,
			api: body.api,
		});
		const payload: CreateCloudConversationRequest = {
			...(body.name !== undefined ? { name: toWellFormedString(body.name) } : {}),
			...(body.provider ? { provider: body.provider } : {}),
			...(body.model ? { model: body.model } : {}),
			...(body.thinking ? { thinking: body.thinking } : {}),
			...(body.serviceTier ? { serviceTier: body.serviceTier } : {}),
			...(sanitizedLanguage ? { language: sanitizedLanguage } : {}),
			...(body.tools ? { tools: { memory: body.tools.memory ?? true, web: body.tools.web ?? false, mcp: body.tools.mcp ?? false } } : {}),
			...(body.projectId ? { projectId: body.projectId } : {}),
			...(body.ownerKind ? { ownerKind: body.ownerKind } : {}),
			...(body.botId ? { botId: body.botId } : {}),
			...(body.logicalKey ? { logicalKey: body.logicalKey } : {}),
			...(body.continueFrom ? { continueFrom: body.continueFrom } : {}),
			...hints,
		};
		const raw = await this.sendJson<unknown>("cloud/conversations", "POST", payload, {}, { "Idempotency-Key": key });
		return normalizeConversationDetail(raw);
	}

	async getConversation(id: string): Promise<CloudConversationDetail> {
		const raw = await this.requestJson<unknown>(`cloud/conversations/${encodeURIComponent(id)}`);
		return normalizeConversationDetail(raw);
	}

	async patchConversation(id: string, body: PatchCloudConversationRequest): Promise<CloudConversationDetail> {
		const { contextWindow, maxTokens, api, ...rest } = body;
		const hints = sanitizeCloudModelMetaHints({ contextWindow, maxTokens, api });
		const payload: PatchCloudConversationRequest = { ...rest, ...hints };
		if (typeof payload.name === "string") payload.name = toWellFormedString(payload.name);
		if (typeof payload.language === "string") {
			const norm = normalizeAgentLanguage(payload.language);
			if (!norm) return Promise.reject(new Error("Invalid response language."));
			payload.language = norm;
		}
		if (payload.tools) {
			payload.tools = {
				...(payload.tools.memory !== undefined ? { memory: payload.tools.memory } : {}),
				...(payload.tools.web !== undefined ? { web: payload.tools.web } : {}),
				...(payload.tools.mcp !== undefined ? { mcp: payload.tools.mcp } : {}),
			};
		}
		const raw = await this.sendJson<unknown>(`cloud/conversations/${encodeURIComponent(id)}`, "PATCH", payload);
		return normalizeConversationDetail(raw);
	}

	async deleteConversation(id: string, options?: { expectedSealedEntryId?: number; expectedSealedSha256?: string }): Promise<void> {
		await this.sendJson<void>(`cloud/conversations/${encodeURIComponent(id)}`, "DELETE", undefined, {
			...(options?.expectedSealedEntryId !== undefined ? { expectedSealedEntryId: options.expectedSealedEntryId } : {}),
			...(options?.expectedSealedSha256 ? { expectedSealedSha256: options.expectedSealedSha256 } : {}),
		});
	}

	sealConversation(id: string): Promise<CloudSealResult> {
		return this.sendJson(`cloud/conversations/${encodeURIComponent(id)}/seal`, "POST", {});
	}

	async exportConversation(id: string): Promise<CloudExportResult> {
		try {
			const response = await this.api.fetchRaw(
				`cloud/conversations/${encodeURIComponent(id)}/export`,
				{},
				{ method: "GET" },
				"application/x-ndjson, application/json",
			);
			const sealedEntryId = parseOptionalHeaderInt(response.headers.get("X-Pika-Export-Sealed-Entry-Id"));
			const count = parseOptionalHeaderInt(response.headers.get("X-Pika-Export-Count"));
			const sha256 = response.headers.get("X-Pika-Export-Sha256")?.trim() || null;
			const incompleteHeader = response.headers.get("X-Pika-Export-Incomplete")?.trim();
			const incomplete = incompleteHeader === "1" || incompleteHeader === "true";

			let blob: Blob;
			let computedSha256: string;
			let byteLength: number;
			if (response.body && typeof response.body.getReader === "function") {
				const streamed = await hashReadableStream(response.body, true);
				blob = new Blob(streamed.chunks, { type: "application/x-ndjson;charset=utf-8" });
				computedSha256 = streamed.sha256;
				byteLength = streamed.byteLength;
			} else {
				const rawBlob = await response.blob();
				blob = new Blob([rawBlob], { type: "application/x-ndjson;charset=utf-8" });
				const hashed = await computeCloudBlobSha256(blob);
				computedSha256 = hashed.sha256;
				byteLength = hashed.byteLength;
			}
			return { blob, computedSha256, byteLength, sealedEntryId, count, sha256, incomplete };
		} catch (error) {
			this.handleError(error);
		}
	}

	repairArchive(id: string): Promise<CloudArchiveRepairResult> {
		return this.sendJson(`cloud/conversations/${encodeURIComponent(id)}/archive-repair`, "POST", {});
	}

	// --- Messages & Commands ---------------------------------------------------------------------------------

	async listMessages(id: string, params?: { beforeEntry?: number; afterEntry?: number; limit?: number }): Promise<CloudMessagesPage> {
		if (params?.beforeEntry !== undefined && params?.afterEntry !== undefined) {
			throw new Error("beforeEntry and afterEntry are mutually exclusive.");
		}
		const raw = await this.requestJson<Record<string, unknown>>(`cloud/conversations/${encodeURIComponent(id)}/messages`, {
			...(params?.beforeEntry !== undefined ? { beforeEntry: params.beforeEntry } : {}),
			...(params?.afterEntry !== undefined ? { afterEntry: params.afterEntry } : {}),
			...(params?.limit !== undefined ? { limit: params.limit } : {}),
		});
		const rawList = Array.isArray(raw?.items) ? raw.items : Array.isArray(raw?.entries) ? raw.entries : [];
		const items = rawList.map(normalizeCloudMessageEntry).filter((entry): entry is CloudMessageEntry => entry !== null);

		const hasCanonicalBefore = raw?.hasMoreBefore !== undefined || raw?.nextBeforeEntry !== undefined;
		const hasCanonicalAfter = raw?.hasMoreAfter !== undefined || raw?.nextAfterEntry !== undefined;
		const fallbackCursor = typeof raw?.nextCursor === "number" ? raw.nextCursor : null;
		const fallbackHasMore = Boolean(raw?.hasMore ?? fallbackCursor != null);
		const lastItemId = items.length > 0 ? items[items.length - 1]!.id : null;
		const isForwardPage =
			params?.afterEntry !== undefined ||
			(params?.beforeEntry === undefined &&
				raw?.order === "ascending" &&
				fallbackCursor != null &&
				lastItemId != null &&
				fallbackCursor >= lastItemId);

		const nextBeforeEntry = hasCanonicalBefore
			? typeof raw?.nextBeforeEntry === "number"
				? raw.nextBeforeEntry
				: null
			: !isForwardPage
				? fallbackCursor
				: null;
		const nextAfterEntry = hasCanonicalAfter
			? typeof raw?.nextAfterEntry === "number"
				? raw.nextAfterEntry
				: null
			: isForwardPage
				? fallbackCursor
				: null;
		const hasMoreBefore = hasCanonicalBefore ? Boolean(raw?.hasMoreBefore ?? nextBeforeEntry != null) : !isForwardPage && fallbackHasMore;
		const hasMoreAfter = hasCanonicalAfter ? Boolean(raw?.hasMoreAfter ?? nextAfterEntry != null) : isForwardPage && fallbackHasMore;

		return {
			items,
			nextBeforeEntry,
			nextAfterEntry,
			hasMoreBefore,
			hasMoreAfter,
			...cloudStorageCapacityOf(raw),
		};
	}

	async sendMessage(id: string, body: SendCloudMessageRequest): Promise<SendCloudMessageResult> {
		if (!isValidCloudRequestId(body.requestId)) {
			throw new Error("Invalid requestId: must be 1–128 printable ASCII chars without reserved prefixes.");
		}
		const payload: SendCloudMessageRequest = {
			requestId: body.requestId,
			message: toWellFormedString(body.message),
			...(body.delivery ? { delivery: body.delivery } : {}),
			...(body.images && body.images.length > 0 ? { images: body.images } : {}),
		};
		const raw = await this.sendJson<Record<string, unknown>>(`cloud/conversations/${encodeURIComponent(id)}/messages`, "POST", payload);
		const accepted = Boolean(raw?.accepted ?? raw?.ok ?? true);
		const submissionId =
			typeof raw?.submissionId === "string"
				? raw.submissionId
				: typeof raw?.submissionId === "number"
					? String(raw.submissionId)
					: undefined;
		const queued = typeof raw?.queued === "boolean" ? raw.queued : undefined;
		const status =
			typeof raw?.status === "string"
				? (raw.status as CloudConversationStatus)
				: queued !== undefined
					? queued
						? "queued"
						: "running"
					: undefined;
		return {
			accepted,
			...(typeof raw?.ok === "boolean" ? { ok: raw.ok } : {}),
			...(submissionId !== undefined ? { submissionId } : {}),
			requestId: typeof raw?.requestId === "string" ? raw.requestId : body.requestId,
			...(status ? { status } : {}),
			...(typeof raw?.deduplicated === "boolean" ? { deduplicated: raw.deduplicated } : {}),
			...(queued !== undefined ? { queued } : {}),
		};
	}

	sendCommand(id: string, command: CloudCommandRequest): Promise<CloudCommandResult> {
		return this.sendJson(`cloud/conversations/${encodeURIComponent(id)}/commands`, "POST", command);
	}

	// --- SSE Event Stream + Bounded Polling Fallback ---------------------------------------------------------

	subscribeEvents(id: string, options: SubscribeCloudEventsOptions): CloudEventSubscription {
		const activePollMs = options.activePollMs ?? 2_000;
		const idlePollMs = options.idlePollMs ?? 10_000;
		const sseBackoffMs = [1_000, 2_000, 5_000, 10_000, 30_000];

		let closed = false;
		let useSse = options.sseSupported;
		let dormant = false;
		let attempt = 0;
		let abortCtrl: AbortController | null = null;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const setMode = (mode: CloudTransportMode) => {
			options.onModeChange?.(mode);
		};

		const clearTimer = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		};

		const schedulePoll = (immediate = false) => {
			if (closed) return;
			clearTimer();
			setMode("polling");
			const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
			const delay = immediate ? 0 : hidden ? idlePollMs * 2 : options.isActiveRun() ? activePollMs : idlePollMs;
			timer = setTimeout(() => {
				timer = undefined;
				if (closed) return;
				void Promise.resolve(options.onResync("poll"))
					.catch((err) => {
						if (isCloudConversationDeletedError(err)) {
							closed = true;
							clearTimer();
							setMode("closed");
							options.onDeleted?.("http_410", err);
							return;
						}
						options.onError?.(err);
					})
					.finally(() => {
						if (!closed && !useSse) schedulePoll(false);
					});
			}, delay);
		};

		const connectSse = async () => {
			if (closed || !useSse || dormant) return;
			clearTimer();
			abortCtrl?.abort();
			const ctrl = new AbortController();
			abortCtrl = ctrl;
			setMode("sse");

			let receivedIdleClose = false;
			let receivedResyncRequired = false;
			let receivedPurged = false;

			try {
				const afterEntry = options.getAfterEntry();
				const response = await this.api.fetchRaw(
					`cloud/conversations/${encodeURIComponent(id)}/events`,
					afterEntry !== undefined ? { afterEntry } : {},
					{ method: "GET", signal: ctrl.signal },
					"text/event-stream",
				);
				if (closed || ctrl.signal.aborted) return;
				attempt = 0;

				const parser = createSseParser((frame) => {
					if (closed) return;
					if (frame.event === "purged") {
						receivedPurged = true;
						closed = true;
						clearTimer();
						setMode("closed");
						options.onEvent(frame);
						options.onDeleted?.("purged");
						ctrl.abort();
						return;
					}
					if (frame.event === "idle_close") {
						receivedIdleClose = true;
						dormant = true;
						setMode("dormant");
						options.onEvent(frame);
						ctrl.abort();
						return;
					}
					if (frame.event === "resync_required") {
						receivedResyncRequired = true;
						options.onEvent(frame);
						ctrl.abort();
						return;
					}
					options.onEvent(frame);
					if (frame.event === "snapshot" && frame.data && typeof frame.data === "object") {
						const snap = frame.data as { snapshotTruncated?: unknown; gapFromEntry?: unknown };
						const gapFromEntry =
							typeof snap.gapFromEntry === "number" && Number.isSafeInteger(snap.gapFromEntry) && snap.gapFromEntry >= 0
								? snap.gapFromEntry
								: undefined;
						if (snap.snapshotTruncated === true || gapFromEntry !== undefined) {
							void Promise.resolve(options.onResync("snapshot_truncated", gapFromEntry !== undefined ? { gapFromEntry } : undefined)).catch(
								(err) => options.onError?.(err),
							);
						}
					}
				});

				if (response.body && typeof response.body.getReader === "function") {
					const reader = response.body.getReader();
					const decoder = new TextDecoder();
					try {
						while (!closed && !ctrl.signal.aborted) {
							const { done, value } = await reader.read();
							if (done) break;
							if (value) parser.push(decoder.decode(value, { stream: true }));
						}
						parser.push(decoder.decode());
						parser.flush();
					} finally {
						reader.releaseLock();
					}
				} else {
					const fullText = await response.text();
					parser.push(fullText);
					parser.flush();
				}
			} catch (error) {
				if (closed || receivedPurged) return;
				if ((error as { name?: string })?.name === "AbortError" && (receivedIdleClose || receivedResyncRequired)) {
					// Expected graceful abort after idle_close or resync_required.
				} else if (isCloudConversationDeletedError(error)) {
					closed = true;
					clearTimer();
					setMode("closed");
					options.onDeleted?.("http_410", error);
					return;
				} else if (error instanceof ApiError && (error.status === 404 || error.status === 503)) {
					this.options.onDegradedStatus?.(error);
					options.onError?.(error);
					// Degrade gracefully to bounded polling if SSE endpoint is unavailable (e.g. Stage 2 server).
					if (error.status === 404) {
						useSse = false;
						schedulePoll(false);
						return;
					}
				} else if ((error as { name?: string })?.name !== "AbortError") {
					options.onError?.(error);
				}
			}

			if (closed || receivedPurged) return;

			if (receivedIdleClose) {
				// Stay dormant until woken by WS `cloud_conv_status`, window focus/reconnect, or local submit.
				return;
			}

			if (receivedResyncRequired) {
				try {
					await options.onResync("resync_required");
				} catch (err) {
					options.onError?.(err);
				}
				if (!closed && useSse && !dormant) {
					timer = setTimeout(() => void connectSse(), 150);
				}
				return;
			}

			// Unexpected EOF / network error: reconnect with bounded backoff.
			if (useSse && !dormant) {
				const delay = sseBackoffMs[Math.min(attempt++, sseBackoffMs.length - 1)]!;
				timer = setTimeout(() => void connectSse(), delay);
			}
		};

		if (useSse) void connectSse();
		else schedulePoll(true);

		return {
			wake() {
				if (closed) return;
				if (!useSse) {
					schedulePoll(true);
					return;
				}
				if (dormant) {
					dormant = false;
					attempt = 0;
					void Promise.resolve(options.onResync("wake"))
						.catch((err) => options.onError?.(err))
						.finally(() => {
							if (!closed && useSse && !dormant) void connectSse();
						});
				}
			},
			close() {
				closed = true;
				clearTimer();
				abortCtrl?.abort();
				abortCtrl = null;
				setMode("closed");
			},
		};
	}
}

/** Triggers a browser file download of a Cloud Conversation NDJSON export. */
export function triggerCloudExportDownload(conversationId: string, exportResult: CloudExportResult): void {
	if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
	const blob = exportResult.blob ?? new Blob([exportResult.ndjson ?? ""], { type: "application/x-ndjson;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = `${conversationId}.ndjson`;
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
