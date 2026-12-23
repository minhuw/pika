import { createHash } from "node:crypto";
import { calculateCost, type Message, type Model, type Usage } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	convertToLlm,
	type SessionContext,
	type SessionEntry,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { parseMagpieGatewayOrigin } from "../gateway-url.ts";
import { abortable, isRecord as isJsonObject, readBoundedBytes, streamBoundedResponse } from "../http-stream.ts";
import { markMagpieUsage } from "../pricing.ts";

// Keep the persisted discriminator so v2 sessions remain replayable.
export const NATIVE_COMPACTION_KIND = "cliproxyapi-openai-native-compaction";
export const NATIVE_COMPACTION_VERSION = 2;
export const MAX_RETRY_DELAY_MS = 30_000;
export const DEFAULT_REMOTE_COMPACTION_TIMEOUT_MS = 120_000;
export const MAX_ERROR_PREFIX_BYTES = 16 * 1024;
export const MAX_COMPACT_RESPONSE_BYTES = 32 * 1024 * 1024;

const OPAQUE_TYPES = new Set(["compaction", "compaction_summary"]);
const STREAM_ERROR_TYPES = new Set(["error", "response.failed", "response.incomplete", "response.error"]);
const RETAINED_TOKEN_BUDGET = 64_000;
const MAX_AGENT_MESSAGE_TOKENS = 10_000;
/** What Pi sends in place of an image while `images.blockImages` is on. */
const BLOCKED_IMAGE_TEXT = "Image reading is disabled.";
/** What Pi sends in place of an image to a model without image input, in a user message and in a tool result. */
const OMITTED_IMAGE_TEXT = "(image omitted: model does not support images)";
const OMITTED_TOOL_IMAGE_TEXT = "(tool image omitted: model does not support images)";
const MAX_REMOTE_RETRIES = 2;

type AgentMessage = SessionContext["messages"][number];
type JsonObject = Record<string, unknown>;
export type ResponseItem = JsonObject & { type?: string };
export type NativeCompactionDetails = {
	kind: typeof NATIVE_COMPACTION_KIND;
	version: typeof NATIVE_COMPACTION_VERSION;
	endpoint: "responses";
	modelKey: string;
	replacementHistory: ResponseItem[];
};
type NativeCheckpoint = { entryIndex: number; entryId: string; details: NativeCompactionDetails };
export type NativeCompactionDetailsReadOnly = {
	readonly kind: typeof NATIVE_COMPACTION_KIND;
	readonly version: typeof NATIVE_COMPACTION_VERSION;
	readonly endpoint: "responses";
	readonly modelKey: string;
	readonly replacementHistory: readonly ResponseItem[];
};
export type NativeCheckpointRef = { entryIndex: number; entryId: string; details: NativeCompactionDetailsReadOnly };
export type CheckpointLookup =
	| { status: "none" }
	| { status: "invalid"; entryIndex: number; entryId: string }
	| { status: "valid"; checkpoint: NativeCheckpoint };
export type CheckpointLookupReadOnly =
	| { status: "none" }
	| { status: "invalid"; entryIndex: number; entryId: string }
	| { status: "valid"; checkpoint: NativeCheckpointRef };
type CompactResponse = { output: ResponseItem[]; usage?: unknown };
type RemoteCompactionResult = { replacementHistory: ResponseItem[]; usage?: Usage };
type HeaderMap = Record<string, string | null | undefined>;
type RemoteCompactionOpts = { signal?: AbortSignal; fetchImpl?: typeof fetch; timeoutMs?: number };
type RemoteCompactionParams = { url: string; headers: Headers; body: JsonObject; model: Model<any> } & RemoteCompactionOpts;
type BranchInput = {
	branch: SessionEntry[];
	model: Model<any>;
	tools: ToolInfo[];
	excludeLastAssistantError?: boolean;
	checkpoint?: CheckpointLookupReadOnly;
	applyContext?: (messages: AgentMessage[], entries: SessionEntry[]) => AgentMessage[];
	blockImages?: boolean;
};

const HTTP_STATUS_CODES = {
	400: "bad_request",
	401: "unauthorized",
	403: "forbidden",
	404: "not_found",
	408: "request_timeout",
	409: "conflict",
	413: "payload_too_large",
	422: "unprocessable_entity",
	429: "rate_limited",
	500: "internal_server_error",
	502: "bad_gateway",
	503: "service_unavailable",
	504: "gateway_timeout",
} as const;
export type RemoteCompactionErrorCode =
	| (typeof HTTP_STATUS_CODES)[keyof typeof HTTP_STATUS_CODES]
	| "auth_unavailable"
	| "client_error"
	| "server_error"
	| "upstream_error"
	| "upstream_stream_error"
	| "response_too_large";

export class RemoteCompactionError extends Error {
	readonly code: RemoteCompactionErrorCode;
	readonly status?: number;
	readonly retryable: boolean;
	constructor(p: { code: RemoteCompactionErrorCode; message: string; status?: number; retryable: boolean }) {
		super(p.message);
		this.name = "RemoteCompactionError";
		this.code = p.code;
		this.status = p.status;
		this.retryable = p.retryable;
	}
}

const clone = <T>(v: T): T => structuredClone(v);
const shortHash = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 16);
const abortError = (s?: AbortSignal) => (s?.reason instanceof Error ? s.reason : new Error("Compaction aborted"));
const isAuthUnavailable = (v: string) => /auth_unavailable|no auth available/i.test(v);
const waitForAbort = <T>(p: Promise<T>, s?: AbortSignal, onLate?: (v: T) => void) =>
	!s || s.aborted ? p : abortable(p, s, abortError, onLate);
const truncateText = (text: string, maxTokens: number) => text.slice(0, Math.max(0, maxTokens) * 4);
const toInputImage = (p: JsonObject): unknown[] =>
	typeof p.data === "string" && typeof p.mimeType === "string"
		? [{ type: "input_image", detail: "auto", image_url: `data:${p.mimeType};base64,${p.data}` }]
		: [];
const parseJson = (raw: string, errorMessage?: string): unknown => {
	try {
		return JSON.parse(raw);
	} catch {
		if (errorMessage) throw new Error(errorMessage);
		return undefined;
	}
};
const normalizeItem = (item: ResponseItem): ResponseItem => {
	const out = clone(item);
	if (out.type === "message" || out.type === "reasoning") delete out.status;
	return out;
};
export const modelKey = (m: Pick<Model<any>, "provider" | "api" | "id">): string => `${m.provider}:${m.api}:${m.id}`;

const isResponseItem = (v: unknown): v is ResponseItem =>
	isJsonObject(v) &&
	(typeof v.type === "string" || (typeof v.role === "string" && (typeof v.content === "string" || Array.isArray(v.content))));
const isOpaqueCompactionItem = (v: unknown): v is ResponseItem =>
	isJsonObject(v) && OPAQUE_TYPES.has(v.type as string) && typeof v.encrypted_content === "string" && v.encrypted_content.length > 0;

function assertValidReplacementHistory(value: unknown): readonly ResponseItem[] {
	if (!Array.isArray(value) || !value.length || !value.every(isResponseItem))
		throw new Error("Native Responses returned an invalid or empty compacted output window.");
	let opaqueCount = 0;
	for (const item of value) {
		if (isOpaqueCompactionItem(item)) opaqueCount++;
	}
	if (opaqueCount !== 1) throw new Error(`Native Responses returned ${opaqueCount} opaque compaction items; expected exactly one.`);
	return value;
}
function validateReplacementHistory(value: unknown): ResponseItem[] {
	return assertValidReplacementHistory(value).map(clone);
}
export function parseCompactResponse(value: unknown): CompactResponse {
	if (!isJsonObject(value)) throw new Error("Native Responses returned a non-object compact response.");
	if (value.error || (value.status !== undefined && value.status !== "completed"))
		throw new Error("Native Responses returned an unsuccessful compact response.");
	return { output: validateReplacementHistory(value.output), usage: value.usage };
}
function approximateInputTokens(value: unknown): number {
	if (typeof value === "string") return value.startsWith("data:image/") ? 1024 : Math.ceil(value.length / 4);
	if (Array.isArray(value)) return value.reduce<number>((sum, e) => sum + approximateInputTokens(e), 0);
	return isJsonObject(value) ? Object.values(value).reduce<number>((sum, e) => sum + approximateInputTokens(e), 0) : 0;
}
function partTokens(part: unknown): number {
	if (!isJsonObject(part)) return 0;
	if (typeof part.text === "string") return Math.ceil(part.text.length / 4);
	return typeof part.image_url === "string" || typeof part.data === "string" ? 1024 : approximateInputTokens(part);
}
const itemTokens = (item: ResponseItem, isUser: boolean) => {
	const c = item.content;
	const userTok = typeof c === "string" ? Math.ceil(c.length / 4) : Array.isArray(c) ? c.reduce<number>((s, p) => s + partTokens(p), 0) : 0;
	return Math.max(1, isUser ? userTok : approximateInputTokens(item));
};
function truncateUserItem(item: ResponseItem, maxTokens: number): ResponseItem | undefined {
	const copy = clone(item);
	if (typeof copy.content === "string") return (copy.content = truncateText(copy.content, maxTokens)) ? copy : undefined;
	if (!Array.isArray(copy.content)) return undefined;
	let remaining = maxTokens;
	const content: unknown[] = [];
	for (const part of copy.content) {
		if (remaining <= 0) break;
		const tokens = partTokens(part);
		if (tokens <= remaining) {
			content.push(part);
			remaining -= tokens;
		} else if (isJsonObject(part) && typeof part.text === "string") {
			const text = truncateText(part.text, remaining);
			if (text) content.push({ ...part, text });
			remaining = 0;
		}
	}
	return content.length ? ((copy.content = content), copy) : undefined;
}
export function buildRemoteCompactionV2ReplacementHistory(input: ResponseItem[], output: ResponseItem[]): ResponseItem[] {
	const compactionItem = assertValidReplacementHistory(output).find(isOpaqueCompactionItem)!;
	const retained: ResponseItem[] = [];
	let remaining = RETAINED_TOKEN_BUDGET;
	for (let i = input.length - 1; i >= 0 && remaining > 0; i--) {
		const item = input[i];
		if (!item) continue;
		const isUser = item.role === "user";
		if (!isUser) {
			const first = Array.isArray(item.content) ? item.content[0] : undefined;
			if (item.type !== "agent_message" || approximateInputTokens(item) > MAX_AGENT_MESSAGE_TOKENS) continue;
			if (isJsonObject(first) && typeof first.text === "string" && first.text.startsWith("Message Type: FINAL_ANSWER\n")) continue;
		}
		const tokens = itemTokens(item, isUser);
		if (tokens <= remaining) {
			retained.push(clone(item));
			remaining -= tokens;
		} else if (isUser) {
			const trunc = truncateUserItem(item, remaining);
			if (trunc) retained.push(trunc);
			remaining = 0;
		}
	}
	return [...retained.reverse(), clone(compactionItem)];
}
function parseDetailsReadOnly(value: unknown): NativeCompactionDetailsReadOnly | undefined {
	if (
		!isJsonObject(value) ||
		value.kind !== NATIVE_COMPACTION_KIND ||
		value.version !== NATIVE_COMPACTION_VERSION ||
		value.endpoint !== "responses" ||
		typeof value.modelKey !== "string"
	) {
		return undefined;
	}
	try {
		return {
			kind: NATIVE_COMPACTION_KIND,
			version: NATIVE_COMPACTION_VERSION,
			endpoint: "responses",
			modelKey: value.modelKey,
			replacementHistory: assertValidReplacementHistory(value.replacementHistory),
		};
	} catch {
		return undefined;
	}
}
/** Read-only checkpoint lookup: validates structure without defensively cloning `replacementHistory`. */
export function inspectNativeCheckpoint(branch: SessionEntry[]): CheckpointLookupReadOnly {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (!e) continue;
		if (e.type === "compaction" && (!isJsonObject(e.details) || e.details.kind !== NATIVE_COMPACTION_KIND)) return { status: "none" };
		const raw = e.type === "compaction" ? e.details : e.type === "custom" && e.customType === NATIVE_COMPACTION_KIND ? e.data : undefined;
		if (raw === undefined) continue;
		const details = parseDetailsReadOnly(raw);
		return details
			? { status: "valid", checkpoint: { entryIndex: i, entryId: e.id, details } }
			: { status: "invalid", entryIndex: i, entryId: e.id };
	}
	return { status: "none" };
}
export function findNativeCheckpoint(branch: SessionEntry[]): CheckpointLookup {
	const found = inspectNativeCheckpoint(branch);
	if (found.status !== "valid") return found;
	return {
		status: "valid",
		checkpoint: {
			entryIndex: found.checkpoint.entryIndex,
			entryId: found.checkpoint.entryId,
			details: {
				...found.checkpoint.details,
				replacementHistory: found.checkpoint.details.replacementHistory.map(clone),
			},
		},
	};
}

function requireReplayable(
	lookup: Exclude<CheckpointLookup | CheckpointLookupReadOnly, { status: "none" }>,
	model: Model<any>,
): NativeCheckpointRef {
	if (lookup.status === "invalid") {
		throw new Error("The latest native Responses compaction checkpoint is malformed.");
	}
	if (lookup.checkpoint.details.modelKey !== modelKey(model)) {
		throw new Error("The latest native compaction checkpoint belongs to a different model.");
	}
	return lookup.checkpoint;
}

/**
 * Leave blocked images, and images for a model without image input, out of a message or Responses item as Pi does: one
 * text in place of adjacent images. Pi replaces blocked images before it looks at the model, so their text wins.
 */
function withoutImages<T extends object>(message: T, model: Model<any>, blockImages: boolean): T {
	if (!blockImages && model.input.includes("image")) return message;
	const { role, content } = message as { role?: unknown; content?: unknown };
	const isImage = (part: unknown) => isJsonObject(part) && (part.type === "image" || part.type === "input_image");
	if (!Array.isArray(content) || !content.some(isImage)) return message;
	const text = blockImages ? BLOCKED_IMAGE_TEXT : role === "toolResult" ? OMITTED_TOOL_IMAGE_TEXT : OMITTED_IMAGE_TEXT;
	const parts = content.map((part) => (isImage(part) ? { type: part.type === "image" ? "text" : "input_text", text } : part));
	const isReplacement = (part: unknown) => isJsonObject(part) && part.text === text;
	// Only while images are blocked does Pi also drop a repeated text that was in the message itself.
	const isRepeated = (part: unknown, index: number) =>
		isReplacement(part) && isReplacement(parts[index - 1]) && (blockImages || isImage(content[index]));
	return { ...message, content: parts.filter((part, index) => !isRepeated(part, index)) };
}

/** The stored history as it is sent; the checkpoint keeps its images for when they can be sent again. */
function replayedHistory(checkpoint: NativeCheckpointRef, model: Model<any>, blockImages: boolean): ResponseItem[] {
	return checkpoint.details.replacementHistory.map((item) => withoutImages(normalizeItem(item), model, blockImages));
}

function placeholderText(checkpoint: NativeCheckpointRef): string {
	return `Native Responses compaction checkpoint ${checkpoint.entryId}.`;
}

/** Handlers get copies whose content other extensions may have edited, so compare where a message came from. */
function messageOrigin(message: AgentMessage): string {
	if (message.role === "compactionSummary") return message.role;
	return `${message.role}:${message.timestamp}:${message.role === "toolResult" ? message.toolCallId : ""}`;
}

/**
 * Put one placeholder between the messages up to the checkpoint and the later ones. The earlier ones stay for readers of
 * the context that cannot use the checkpoint, such as relay side requests; `replayCheckpoint` leaves them out of the request.
 * Returns undefined when none of them is found; the request is then blocked for lack of a placeholder.
 */
export function withCheckpointPlaceholder(
	messages: AgentMessage[],
	branch: SessionEntry[],
	checkpoint: NativeCheckpointRef,
): AgentMessage[] | undefined {
	const replaced = buildSessionContext(branch.slice(0, checkpoint.entryIndex + 1)).messages.map(messageOrigin);
	let boundary = 0;
	for (const [index, message] of messages.entries()) {
		const match = replaced.indexOf(messageOrigin(message));
		if (match < 0) continue;
		// Match in order: queued messages on both sides of the checkpoint can share a timestamp.
		replaced.splice(0, match + 1);
		boundary = index + 1;
	}
	if (boundary === 0) return undefined;
	return [
		...messages.slice(0, boundary).filter((message) => message.role !== "compactionSummary"),
		{ role: "custom", customType: NATIVE_COMPACTION_KIND, content: placeholderText(checkpoint), display: false, timestamp: 0 },
		...messages.slice(boundary),
	];
}

/**
 * Replace the conversation up to the placeholder in the input Pi built with the replacement history; the system prompt,
 * tool declarations, and every later item are sent as Pi built them.
 */
export function replayCheckpoint(
	input: unknown,
	lookup: Exclude<CheckpointLookup | CheckpointLookupReadOnly, { status: "none" }>,
	model: Model<any>,
	blockImages = false,
): ResponseItem[] {
	const checkpoint = requireReplayable(lookup, model);
	const items: ResponseItem[] = Array.isArray(input) ? input : [];
	const text = placeholderText(checkpoint);
	const index = items.findIndex(
		(item) =>
			isJsonObject(item) &&
			item.role === "user" &&
			Array.isArray(item.content) &&
			item.content.length === 1 &&
			isJsonObject(item.content[0]) &&
			item.content[0].text === text,
	);
	if (index < 0) throw new Error("The request does not show where the native compaction checkpoint belongs.");
	return [
		...items.slice(0, index).filter((item) => item.role === "developer" || item.role === "system"),
		...replayedHistory(checkpoint, model, blockImages),
		...items.slice(index + 1),
	];
}
function normalizedItemId(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const s = value
		.replace(/[^a-zA-Z0-9_-]/g, "_")
		.slice(0, 64)
		.replace(/_+$/, "");
	return s.startsWith("fc_") ? s : `fc_${s}`.slice(0, 64);
}
function textSignature(value: unknown): { id?: string; phase?: "commentary" | "final_answer" } {
	if (typeof value !== "string" || !value) return {};
	const p = parseJson(value);
	if (p === undefined) return { id: value };
	if (!isJsonObject(p)) return {};
	const phase = p.phase === "commentary" || p.phase === "final_answer" ? p.phase : undefined;
	return { id: typeof p.id === "string" ? p.id : undefined, phase };
}
function contentToUserParts(content: unknown): unknown[] {
	if (typeof content === "string") return content ? [{ type: "input_text", text: content }] : [];
	if (!Array.isArray(content)) return [];
	const parts: unknown[] = [];
	for (const p of content) {
		if (!isJsonObject(p)) continue;
		if (p.type === "text" && typeof p.text === "string") parts.push({ type: "input_text", text: p.text });
		else if (p.type === "image") parts.push(...toInputImage(p));
	}
	return parts;
}
function toolResultOutput(message: JsonObject): unknown {
	const content = Array.isArray(message.content) ? message.content : [];
	const text = content.flatMap((p) => (isJsonObject(p) && p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n");
	const images = content.filter((p): p is JsonObject => isJsonObject(p) && p.type === "image");
	if (!images.length) return text || "(no tool output)";
	return [...(text ? [{ type: "input_text", text }] : []), ...images.flatMap(toInputImage)];
}
const toSearchTool = ({ name, description, parameters }: ToolInfo) => ({
	type: "function",
	name,
	description,
	parameters: parameters as unknown,
	strict: null,
	defer_loading: true,
});

function messagesToResponseItems(messages: Message[], tools: ToolInfo[]): ResponseItem[] {
	const items: ResponseItem[] = [];
	const toolsByName = new Map(tools.map((t) => [t.name, t]));
	const pending = new Map<string, string>();
	const flushOrphaned = () => {
		for (const call_id of pending.values()) items.push({ type: "function_call_output", call_id, output: "No result provided" });
		pending.clear();
	};
	for (const [mi, msg] of (messages as unknown as JsonObject[]).entries()) {
		if (msg.role === "user") {
			flushOrphaned();
			const content = contentToUserParts(msg.content);
			if (content.length) items.push({ role: "user", content });
		} else if (msg.role === "assistant" && Array.isArray(msg.content)) {
			flushOrphaned();
			if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
			let ti = 0;
			for (const b of msg.content) {
				if (!isJsonObject(b)) continue;
				if (b.type === "thinking" && typeof b.thinkingSignature === "string") {
					const r = parseJson(b.thinkingSignature);
					if (isJsonObject(r) && r.type === "reasoning") items.push(normalizeItem(r));
				} else if (b.type === "text" && typeof b.text === "string") {
					const sig = textSignature(b.textSignature);
					const rawId = sig.id || (ti === 0 ? `msg_pi_${mi}` : `msg_pi_${mi}_${ti}`);
					ti++;
					const id = rawId.length <= 64 ? rawId : `msg_${shortHash(rawId)}`;
					const content = [{ type: "output_text", text: b.text, annotations: [] }];
					items.push({ type: "message", role: "assistant", id, content, ...(sig.phase ? { phase: sig.phase } : {}) });
				} else if (b.type === "toolCall" && typeof b.id === "string") {
					const [call_id = "", rawItemId] = b.id.split("|");
					const id = normalizedItemId(rawItemId);
					pending.set(b.id, call_id);
					const name = String(b.name ?? "");
					items.push({
						type: "function_call",
						call_id,
						...(id ? { id } : {}),
						name,
						status: "completed",
						arguments: JSON.stringify(b.arguments ?? {}),
					});
				}
			}
		} else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
			const [call_id] = msg.toolCallId.split("|");
			pending.delete(msg.toolCallId);
			items.push({ type: "function_call_output", call_id, output: toolResultOutput(msg) });
			const added = Array.isArray(msg.addedToolNames)
				? msg.addedToolNames.flatMap((n) => (typeof n === "string" && toolsByName.has(n) ? [toolsByName.get(n)!] : []))
				: [];
			if (added.length) {
				const names = added.map((t) => t.name);
				const meta = {
					call_id: `pi_tool_load_${shortHash(`${msg.toolCallId}:${names.join(",")}`)}`,
					execution: "client",
					status: "completed",
				};
				items.push(
					{ type: "tool_search_call", ...meta, arguments: { query: names.join(" "), limit: added.length } },
					{ type: "tool_search_output", ...meta, tools: added.map(toSearchTool) },
				);
			}
		}
	}
	flushOrphaned();
	return items;
}
/**
 * Canonical input for a compaction request, which carries no system prompt. `applyContext` makes other extensions'
 * context changes to the messages built from `entries`.
 */
export function effectiveInputForBranch({
	branch: raw,
	model,
	tools,
	excludeLastAssistantError,
	checkpoint,
	applyContext,
	blockImages: rawBlockImages,
}: BranchInput): ResponseItem[] {
	let branch = raw;
	let excluded = false;
	if (excludeLastAssistantError) {
		const idx = branch.findLastIndex((e) => e.type === "message" && e.message.role === "assistant");
		if (idx >= 0) {
			const ex = branch[idx]!;
			branch = branch.filter((_, i) => i !== idx).map((e) => (e.parentId === ex.id ? { ...e, parentId: ex.parentId } : e));
			excluded = true;
		}
	}
	const blockImages = rawBlockImages === true;
	const itemsFor = (entries: SessionEntry[]): ResponseItem[] => {
		const { messages } = buildSessionContext(entries);
		const llmMessages = convertToLlm(applyContext ? applyContext(messages, entries) : messages);
		return messagesToResponseItems(
			llmMessages.map((message) => withoutImages(message, model, blockImages)),
			tools,
		);
	};
	const lookup = !excluded && checkpoint !== undefined ? checkpoint : inspectNativeCheckpoint(branch);
	if (lookup.status === "none") return itemsFor(branch);
	const cp = requireReplayable(lookup, model);
	return [
		...replayedHistory(cp, model, blockImages),
		// Project only the tail: Pi stops at its missing checkpoint parent and applies context edits.
		...itemsFor(branch.slice(cp.entryIndex + 1)),
	];
}
export function resolveCompactUrl(baseUrl: string | undefined): string {
	const trimmed = baseUrl?.trim();
	if (!trimmed) throw new Error("The native Responses model has no base URL.");
	const parsed = parseMagpieGatewayOrigin(trimmed, { allowV1: true });
	if (!parsed.ok) {
		if (parsed.reason === "invalid-url") throw new Error("The native Responses model has an invalid base URL.");
		if (parsed.reason === "unsafe-origin")
			throw new Error("The native Responses model base URL must be an HTTP(S) origin or /v1 URL without credentials, query, or fragment.");
		throw new Error("The native Responses model base URL must be an HTTP(S) origin, optionally ending in /v1.");
	}
	return `${parsed.origin}/v1/responses`;
}
export function buildCompactHeaders(p: { apiKey: string; headers?: HeaderMap; sessionId: string }): Headers {
	const h = new Headers();
	for (const [k, v] of Object.entries(p.headers ?? {})) if (typeof v === "string") h.set(k, v);
	h.set("authorization", `Bearer ${p.apiKey}`);
	h.set("accept", "text/event-stream, application/json");
	h.set("content-type", "application/json");
	h.set("originator", "pi");
	h.set("user-agent", "pi-native-responses-compaction");
	h.set("x-codex-beta-features", "remote_compaction_v2");
	h.set("session-id", p.sessionId);
	h.set("x-client-request-id", p.sessionId);
	h.delete("chatgpt-account-id");
	return h;
}
export const buildCompactRequestBody = (model: Model<any>, input: ResponseItem[]): JsonObject => ({
	model: model.id,
	stream: true,
	instructions: "",
	input: [...input.map(normalizeItem), { type: "compaction_trigger" }],
});
export const shouldFallbackToBuiltinCompaction = (p: {
	checkpoint: CheckpointLookup | CheckpointLookupReadOnly;
	fallbackToBuiltin: boolean;
}): boolean => p.fallbackToBuiltin && p.checkpoint.status === "none";

function parseRetryDelay(response: Response): number | undefined {
	const cap = (ms: number) => Math.min(Math.max(0, ms), MAX_RETRY_DELAY_MS);
	const ms = response.headers.get("retry-after-ms")?.trim();
	if (ms && Number.isFinite(+ms) && +ms >= 0) return cap(+ms);
	const after = response.headers.get("retry-after")?.trim();
	if (!after) return undefined;
	const secs = Number(after);
	if (Number.isFinite(secs) && secs >= 0) return cap(secs * 1000);
	const date = Date.parse(after);
	return Number.isFinite(date) ? cap(date - Date.now()) : undefined;
}
const httpStatusErrorCode = (s?: number): RemoteCompactionErrorCode =>
	s === undefined
		? "upstream_error"
		: ((HTTP_STATUS_CODES as Record<number, RemoteCompactionErrorCode>)[s] ??
			(s >= 400 && s < 500 ? "client_error" : s >= 500 && s < 600 ? "server_error" : "upstream_error"));
const remoteErr = (code: RemoteCompactionErrorCode, retryable: boolean, message: string, status?: number) =>
	new RemoteCompactionError({ code, retryable, message, status });
const responseTooLargeError = () => remoteErr("response_too_large", false, "Native Responses compaction failed: response_too_large");

function isAuthUnavailableStreamEvent(msg: JsonObject): boolean {
	const fields = (o: unknown) => (isJsonObject(o) ? [o.message, o.code, o.type] : []);
	const resp = isJsonObject(msg.response) ? msg.response : undefined;
	return [msg.message, msg.code, msg.error, ...fields(msg.error), resp?.error, ...fields(resp?.error)].some(
		(v) => typeof v === "string" && isAuthUnavailable(v.slice(0, MAX_ERROR_PREFIX_BYTES)),
	);
}
async function delay(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) throw abortError(signal);
	if (ms <= 0) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const wait = new Promise<void>((r) => void (timer = setTimeout(r, ms)));
		await (signal ? abortable(wait, signal, abortError) : wait);
	} finally {
		clearTimeout(timer);
	}
}
export function usageFromResponse(model: Model<any>, value: unknown): Usage | undefined {
	if (!isJsonObject(value)) return undefined;
	const n = (v: unknown) => (typeof v === "number" ? v : 0);
	const [inTok, outTok] = [n(value.input_tokens), n(value.output_tokens)];
	const det = isJsonObject(value.input_tokens_details) ? value.input_tokens_details : undefined;
	const [cacheRead, cacheWrite] = [n(det?.cached_tokens), n(det?.cache_write_tokens)];
	const totalTokens = typeof value.total_tokens === "number" ? value.total_tokens : inTok + outTok;
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const usage: Usage = { input: Math.max(0, inTok - cacheRead - cacheWrite), output: outTok, cacheRead, cacheWrite, totalTokens, cost };
	calculateCost(model, usage);
	const pricing = (model.cost as { magpiePricing?: unknown }).magpiePricing;
	return pricing === "estimate" || pricing === "unavailable" ? markMagpieUsage(usage, pricing) : usage;
}
async function readBoundedUtf8(res: Response, maxBytes: number, overflow: "truncate" | "reject", signal?: AbortSignal): Promise<string> {
	const onTooLarge = overflow === "reject" ? responseTooLargeError : undefined;
	const bytes = await readBoundedBytes(res, { maxBytes, signal, overflow, onTooLarge, makeAbortError: abortError, awaitCancel: true });
	return new TextDecoder().decode(bytes);
}
function parseSseFrame(eventName: string, payload: string): CompactResponse | undefined {
	if (!payload) return undefined;
	if (payload === "[DONE]") throw new Error("Native Responses stream ended without response.completed.");
	const msg = parseJson(payload, "Native Responses returned an invalid JSON stream event.");
	if (!isJsonObject(msg)) throw new Error("Native Responses returned a non-object stream event.");
	if (eventName && msg.type !== undefined && eventName !== msg.type)
		throw new Error("Native Responses returned conflicting stream event types.");
	const type = msg.type ?? eventName;
	if (typeof type === "string" && STREAM_ERROR_TYPES.has(type)) {
		const authUnavailable = isAuthUnavailableStreamEvent(msg);
		const code: RemoteCompactionErrorCode = authUnavailable ? "auth_unavailable" : "upstream_stream_error";
		throw remoteErr(code, !authUnavailable, `Native Responses compaction stream failed (${type}): ${code}`);
	}
	return type === "response.completed" ? parseCompactResponse(msg.response) : undefined;
}
async function readCompactResponse(response: Response, signal?: AbortSignal): Promise<CompactResponse> {
	if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "text/event-stream") {
		const text = await readBoundedUtf8(response, MAX_COMPACT_RESPONSE_BYTES, "reject", signal);
		return parseCompactResponse(parseJson(text, "Native Responses returned invalid JSON."));
	}
	const decoder = new TextDecoder();
	let buffer = "";
	let lineStart = 0;
	let scanOffset = 0;
	let event = "";
	let data: string[] = [];
	const onMissingBody = () => new Error("Native Responses returned an empty event stream.");
	const baseOpts = { maxBytes: MAX_COMPACT_RESPONSE_BYTES, signal, awaitCancel: true, onTooLarge: responseTooLargeError };
	const completed = await streamBoundedResponse<CompactResponse>(
		response,
		{ ...baseOpts, onMissingBody, makeAbortError: abortError },
		(value, done) => {
			const chunk = decoder.decode(value, { stream: !done });
			if (chunk) buffer += chunk;
			const len = buffer.length;
			while (scanOffset < len) {
				const ch = buffer.charCodeAt(scanOffset);
				if (ch !== 10 && ch !== 13) {
					scanOffset++;
					continue;
				}
				if (!done && ch === 13 && scanOffset === len - 1) break;
				const line = buffer.slice(lineStart, scanOffset);
				scanOffset += ch === 13 && scanOffset + 1 < len && buffer.charCodeAt(scanOffset + 1) === 10 ? 2 : 1;
				lineStart = scanOffset;
				if (line === "") {
					const parsed = parseSseFrame(event, data.join("\n"));
					event = "";
					data = [];
					if (parsed) return { stop: true, value: parsed };
					continue;
				}
				const colon = line.indexOf(":");
				const field = colon === -1 ? line : line.slice(0, colon);
				const content = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
				if (field === "data") data.push(content);
				else if (field === "event") event = content;
			}
			if (lineStart > 0) {
				buffer = lineStart >= len ? "" : buffer.slice(lineStart);
				scanOffset -= lineStart;
				lineStart = 0;
			}
			return undefined;
		},
	);
	if (!completed) throw new Error("Native Responses stream ended without response.completed.");
	return completed;
}
export async function callRemoteCompaction(params: RemoteCompactionParams): Promise<RemoteCompactionResult> {
	const { url, headers, body, model, signal, fetchImpl = fetch, timeoutMs = DEFAULT_REMOTE_COMPACTION_TIMEOUT_MS } = params;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError(`Invalid remote compaction timeoutMs: ${String(timeoutMs)}`);
	for (let attempt = 0; ; attempt++) {
		let errorResponse: Response | undefined;
		try {
			const timeout = new AbortController();
			const attemptSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
			const onTimeout = () => timeout.abort(new Error(`Native Responses compaction timed out after ${timeoutMs}ms.`));
			const timer = attemptSignal.aborted ? undefined : setTimeout(onTimeout, timeoutMs);
			try {
				const init: RequestInit = { method: "POST", redirect: "error", headers, body: JSON.stringify(body), signal: attemptSignal };
				const response = await waitForAbort(fetchImpl(url, init), attemptSignal, (late) => void late.body?.cancel().catch(() => {}));
				if (!response.ok) {
					errorResponse = response;
					const prefix = await readBoundedUtf8(response, MAX_ERROR_PREFIX_BYTES, "truncate", attemptSignal).catch((e) => {
						if (attemptSignal.aborted) throw e;
						return "";
					});
					const status = Number.isInteger(response.status) ? response.status : undefined;
					const authUnavailable = isAuthUnavailable(prefix);
					const code: RemoteCompactionErrorCode = authUnavailable ? "auth_unavailable" : httpStatusErrorCode(status);
					const retryable = Boolean(status && (status === 408 || status === 409 || status === 429 || status >= 500) && !authUnavailable);
					throw remoteErr(code, retryable, `Native Responses compaction failed (${status ?? "unknown"}): ${code}`, status);
				}
				const parsed = await readCompactResponse(response, attemptSignal);
				attemptSignal.throwIfAborted();
				const input = Array.isArray(body.input)
					? (body.input as unknown[]).filter((i): i is ResponseItem => isResponseItem(i) && i.type !== "compaction_trigger")
					: [];
				const replacementHistory = buildRemoteCompactionV2ReplacementHistory(input, parsed.output);
				return { replacementHistory, usage: usageFromResponse(model, parsed.usage) };
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		} catch (error) {
			if (attempt === MAX_REMOTE_RETRIES) throw error;
			if (error instanceof RemoteCompactionError && !error.retryable) throw error;
			// For retryable HTTP responses, delay propagates a caller abort during reader cleanup.
			if (!errorResponse && signal?.aborted) throw error;
			const retryAfterMs = errorResponse && parseRetryDelay(errorResponse);
			await delay(retryAfterMs ?? Math.min(1000 * 2 ** attempt, MAX_RETRY_DELAY_MS), signal);
		}
	}
}
