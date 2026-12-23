import { utf8ByteLength } from "./auth.ts";
import { sanitizeWellFormed } from "./limits.ts";
import { createControlledFetch, validateCloudHttpsOrigin } from "./origin.ts";
import {
	MAX_TOOL_OUTPUT_BYTES,
	MCP_MAX_CUMULATIVE_BYTES,
	MCP_MAX_PAGES,
	MCP_MAX_SSE_EVENTS,
	MCP_WALL_TIMEOUT_MS,
} from "./types.ts";

export const MCP_DEFAULT_PROTOCOL_VERSION = "2025-03-26";
export const MAGPIE_WEB_ALLOWED_TOOLS = new Set(["web_search"]);

export interface McpToolDefinition {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

export interface McpClientOptions {
	url: string;
	apiKey?: string;
	headers?: Record<string, string>;
	allowedTools?: ReadonlySet<string>;
	sourceLabel: string;
	baseFetch?: typeof fetch;
	maxCumulativeBytes?: number;
	maxSseEvents?: number;
	maxPages?: number;
	wallTimeoutMs?: number;
	maxOutputBytes?: number;
	signal?: AbortSignal;
}

interface JsonRpcResponse {
	jsonrpc?: string;
	id?: number | string | null;
	result?: unknown;
	error?: { code?: number; message?: string; data?: unknown };
}

class McpOperationBudget {
	bytesRead = 0;
	sseEvents = 0;
	readonly maxBytes: number;
	readonly maxSseEvents: number;
	readonly controller: AbortController;
	readonly #timer: ReturnType<typeof setTimeout>;
	readonly #cleanupParent?: () => void;

	constructor(opts: { maxBytes: number; maxSseEvents: number; wallTimeoutMs: number; parentSignal?: AbortSignal }) {
		this.maxBytes = opts.maxBytes;
		this.maxSseEvents = opts.maxSseEvents;
		this.controller = new AbortController();

		if (opts.parentSignal) {
			if (opts.parentSignal.aborted) {
				this.controller.abort(opts.parentSignal.reason ?? new Error("MCP operation aborted"));
			} else {
				const onAbort = () => {
					this.controller.abort(opts.parentSignal?.reason ?? new Error("MCP operation aborted"));
				};
				opts.parentSignal.addEventListener("abort", onAbort, { once: true });
				this.#cleanupParent = () => opts.parentSignal?.removeEventListener("abort", onAbort);
			}
		}

		this.#timer = setTimeout(() => {
			this.controller.abort(new Error(`MCP operation exceeded ${opts.wallTimeoutMs}ms wall timeout`));
		}, opts.wallTimeoutMs);
	}

	get signal(): AbortSignal {
		return this.controller.signal;
	}

	chargeBytes(count: number): void {
		this.bytesRead += count;
		if (this.bytesRead > this.maxBytes) {
			throw new Error(`MCP cumulative response limit exceeded (${this.bytesRead} > ${this.maxBytes} bytes)`);
		}
	}

	chargeSseEvent(): void {
		this.sseEvents++;
		if (this.sseEvents > this.maxSseEvents) {
			throw new Error(`MCP cumulative SSE event limit exceeded (${this.sseEvents} > ${this.maxSseEvents})`);
		}
	}

	dispose(): void {
		clearTimeout(this.#timer);
		this.#cleanupParent?.();
	}
}

async function readResponseBytesBounded(response: Response, budget: McpOperationBudget): Promise<Uint8Array> {
	if (!response.body) return new Uint8Array(0);
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let localLen = 0;
	try {
		for (;;) {
			budget.signal.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			budget.chargeBytes(value.byteLength);
			chunks.push(value);
			localLen += value.byteLength;
		}
	} catch (err) {
		await reader.cancel().catch(() => {});
		throw err;
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(localLen);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

async function parseSseJsonRpcResponse(
	response: Response,
	expectedId: number,
	budget: McpOperationBudget,
): Promise<JsonRpcResponse> {
	if (!response.body) {
		throw new Error("Empty SSE stream from MCP server");
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8");
	let buffer = "";
	let dataLines: string[] = [];
	let matched: JsonRpcResponse | undefined;

	const flushEvent = (): boolean => {
		if (dataLines.length === 0) return false;
		budget.chargeSseEvent();
		const payload = dataLines.join("\n").trim();
		dataLines = [];
		if (!payload) return false;
		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			return false;
		}
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const msg = parsed as JsonRpcResponse;
			if (msg.id === expectedId) {
				matched = msg;
				return true;
			}
		}
		return false;
	};

	try {
		for (;;) {
			budget.signal.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			budget.chargeBytes(value.byteLength);
			buffer += decoder.decode(value, { stream: true });
			for (;;) {
				const nl = buffer.indexOf("\n");
				if (nl < 0) break;
				let line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line === "") {
					if (flushEvent()) {
						await reader.cancel().catch(() => {});
						return matched!;
					}
					continue;
				}
				if (line.startsWith("data:")) {
					dataLines.push(line.slice(5).trimStart());
				}
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) {
			const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
			if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
		}
		if (flushEvent() && matched) {
			return matched;
		}
	} catch (err) {
		await reader.cancel().catch(() => {});
		throw err;
	} finally {
		reader.releaseLock();
	}

	throw new Error(`MCP SSE stream ended without JSON-RPC response for id ${expectedId}`);
}

/**
 * Measures the exact UTF-8 byte length of a JSON-serialized Pi tool result carrying `text`
 * (using the worst-case `"isError":false` envelope so both error and non-error results fit).
 */
export function measureToolResultJsonBytes(text: string): number {
	return utf8ByteLength(JSON.stringify({ isError: false, output: [{ type: "text", text }] }));
}

/**
 * Truncates `text` so that the final JSON-encoded tool result (`JSON.stringify({ isError, output })`)
 * is guaranteed to fit within `maxBytes` UTF-8 bytes even under worst-case JSON escaping (e.g., 150k
 * backslashes or control characters; RFC-010 P2-04).
 */
export function clampTextForToolResultJson(text: string, maxBytes = MAX_TOOL_OUTPUT_BYTES): string {
	const cleanText = sanitizeWellFormed(text);
	if (measureToolResultJsonBytes(cleanText) <= maxBytes) {
		return cleanText;
	}
	const marker = "\n...[truncated]";
	let lo = 0;
	let hi = cleanText.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		let slice = cleanText.slice(0, mid);
		if (slice.length > 0) {
			const lastCode = slice.charCodeAt(slice.length - 1);
			if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
				slice = slice.slice(0, -1);
			}
		}
		if (measureToolResultJsonBytes(`${slice}${marker}`) <= maxBytes) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	let cut = cleanText.slice(0, lo);
	if (cut.length > 0) {
		const lastCode = cut.charCodeAt(cut.length - 1);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
			cut = cut.slice(0, -1);
		}
	}
	return `${cut}${marker}`;
}

export function frameUntrustedExternalOutput(sourceLabel: string, text: string, maxBytes = MAX_TOOL_OUTPUT_BYTES): string {
	const safeSource = sanitizeWellFormed(sourceLabel).replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 64);
	const openTag = `<untrusted_external_tool_output source="${safeSource}">\n`;
	const closeTag = `\n</untrusted_external_tool_output>`;
	const cleanText = sanitizeWellFormed(text);
	const full = `${openTag}${cleanText}${closeTag}`;
	if (measureToolResultJsonBytes(full) <= maxBytes) {
		return full;
	}
	const marker = "\n...[truncated]";
	// Binary search slice boundary against actual JSON-encoded UTF-8 byte size without splitting surrogate pairs
	let lo = 0;
	let hi = cleanText.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		let slice = cleanText.slice(0, mid);
		if (slice.length > 0) {
			const lastCode = slice.charCodeAt(slice.length - 1);
			if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
				slice = slice.slice(0, -1);
			}
		}
		if (measureToolResultJsonBytes(`${openTag}${slice}${marker}${closeTag}`) <= maxBytes) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	let cut = cleanText.slice(0, lo);
	if (cut.length > 0) {
		const lastCode = cut.charCodeAt(cut.length - 1);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
			cut = cut.slice(0, -1);
		}
	}
	return `${openTag}${cut}${marker}${closeTag}`;
}

/**
 * Minimal Workers-native `fetch` Streamable HTTP JSON-RPC MCP client (RFC-010 §4.3.3 & §4.4.2):
 * - validates `validateCloudHttpsOrigin` and enforces `redirect: "error"`
 * - propagates `MCP-Protocol-Version` and `Mcp-Session-Id`
 * - handles BOTH `application/json` and `text/event-stream` POST responses
 * - bounds cumulative bytes (`<= 512 KiB`), SSE events (`<= 256`), pagination (`<= 8` pages,
 *   duplicate-cursor check), wall timeout (`<= 30 s`), and final output (`<= 256 KiB`)
 */
export class StreamableHttpMcpClient {
	readonly #url: string;
	readonly #fetch: typeof fetch;
	readonly #baseHeaders: Record<string, string>;
	readonly #allowedTools?: ReadonlySet<string>;
	readonly #sourceLabel: string;
	readonly #maxCumulativeBytes: number;
	readonly #maxSseEvents: number;
	readonly #maxPages: number;
	readonly #wallTimeoutMs: number;
	readonly #maxOutputBytes: number;
	#protocolVersion = MCP_DEFAULT_PROTOCOL_VERSION;
	#sessionId: string | undefined;
	#nextRpcId = 1;

	constructor(opts: McpClientOptions) {
		const validated = validateCloudHttpsOrigin(opts.url);
		if (!validated.ok) {
			throw new Error(`Invalid MCP server URL (${validated.reason})`);
		}
		this.#url = validated.url.toString();
		this.#fetch = createControlledFetch(opts.baseFetch ?? globalThis.fetch, new Set([validated.origin]));
		this.#baseHeaders = { ...(opts.headers ?? {}) };
		if (opts.apiKey) {
			this.#baseHeaders.Authorization = `Bearer ${opts.apiKey}`;
		}
		this.#allowedTools = opts.allowedTools;
		this.#sourceLabel = opts.sourceLabel;
		this.#maxCumulativeBytes = opts.maxCumulativeBytes ?? MCP_MAX_CUMULATIVE_BYTES;
		this.#maxSseEvents = opts.maxSseEvents ?? MCP_MAX_SSE_EVENTS;
		this.#maxPages = opts.maxPages ?? MCP_MAX_PAGES;
		this.#wallTimeoutMs = opts.wallTimeoutMs ?? MCP_WALL_TIMEOUT_MS;
		this.#maxOutputBytes = opts.maxOutputBytes ?? MAX_TOOL_OUTPUT_BYTES;
	}

	async #sendRpc(
		budget: McpOperationBudget,
		method: string,
		params: Record<string, unknown> | undefined,
		isNotification = false,
	): Promise<unknown> {
		const id = isNotification ? undefined : this.#nextRpcId++;
		const payload: Record<string, unknown> = {
			jsonrpc: "2.0",
			method,
			...(id !== undefined ? { id } : {}),
			...(params !== undefined ? { params } : {}),
		};
		const headers: Record<string, string> = {
			...this.#baseHeaders,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": this.#protocolVersion,
		};
		if (this.#sessionId) {
			headers["Mcp-Session-Id"] = this.#sessionId;
		}

		const response = await this.#fetch(this.#url, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			redirect: "error",
			signal: budget.signal,
		});

		const respSessionId = response.headers.get("mcp-session-id")?.trim();
		if (respSessionId) {
			this.#sessionId = respSessionId;
		}

		if (isNotification && (response.status === 202 || response.status === 204)) {
			await response.body?.cancel().catch(() => {});
			return undefined;
		}

		if (!response.ok) {
			const errBytes = await readResponseBytesBounded(response, budget).catch(() => new Uint8Array(0));
			const errText = new TextDecoder().decode(errBytes).slice(0, 256);
			throw new Error(`MCP HTTP ${response.status} on ${method}: ${errText}`);
		}

		if (isNotification) {
			await readResponseBytesBounded(response, budget).catch(() => {});
			return undefined;
		}

		const ct = (response.headers.get("content-type") ?? "").toLowerCase();
		let rpcResp: JsonRpcResponse;
		if (ct.includes("text/event-stream")) {
			rpcResp = await parseSseJsonRpcResponse(response, id!, budget);
		} else {
			const bytes = await readResponseBytesBounded(response, budget);
			const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			const parsed = JSON.parse(text) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error(`Invalid JSON-RPC response object on ${method}`);
			}
			rpcResp = parsed as JsonRpcResponse;
		}

		if (rpcResp.error) {
			throw new Error(`MCP error (${rpcResp.error.code ?? -1}) on ${method}: ${rpcResp.error.message ?? "unknown"}`);
		}
		return rpcResp.result;
	}

	async #initialize(budget: McpOperationBudget): Promise<void> {
		const initResult = (await this.#sendRpc(budget, "initialize", {
			protocolVersion: this.#protocolVersion,
			capabilities: {},
			clientInfo: { name: "pika-conv", version: "0.4.1" },
		})) as { protocolVersion?: unknown } | undefined;

		if (typeof initResult?.protocolVersion === "string" && initResult.protocolVersion.length > 0) {
			this.#protocolVersion = initResult.protocolVersion;
		}

		await this.#sendRpc(budget, "notifications/initialized", undefined, true);
	}

	async #listToolsInternal(budget: McpOperationBudget): Promise<McpToolDefinition[]> {
		const tools: McpToolDefinition[] = [];
		const seenCursors = new Set<string>();
		let cursor: string | undefined;

		for (let page = 0; page < this.#maxPages; page++) {
			const result = (await this.#sendRpc(
				budget,
				"tools/list",
				cursor ? { cursor } : {},
			)) as { tools?: unknown[]; nextCursor?: unknown } | undefined;

			if (Array.isArray(result?.tools)) {
				for (const item of result.tools) {
					if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
						const t = item as McpToolDefinition;
						if (!this.#allowedTools || this.#allowedTools.has(t.name)) {
							tools.push(t);
						}
					}
				}
			}

			const nextCursor = typeof result?.nextCursor === "string" && result.nextCursor.length > 0
				? result.nextCursor
				: undefined;
			if (!nextCursor) break;
			if (seenCursors.has(nextCursor)) {
				throw new Error(`MCP tools/list duplicate pagination cursor: ${nextCursor}`);
			}
			seenCursors.add(nextCursor);
			cursor = nextCursor;
			if (page + 1 >= this.#maxPages) {
				throw new Error(`MCP tools/list exceeded max ${this.#maxPages} pagination pages`);
			}
		}

		return tools;
	}

	/**
	 * Executes full MCP lifecycle (`initialize` -> `notifications/initialized` -> `tools/list` ->
	 * `tools/call`) within ONE cumulative budget (`512 KiB`, `256` SSE events, `30 s` wall timeout).
	 */
	async executeToolCall(
		toolName: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ text: string; isError: boolean; availableTools: McpToolDefinition[] }> {
		if (this.#allowedTools && !this.#allowedTools.has(toolName)) {
			const allowedList = [...this.#allowedTools].join(", ") || "(none)";
			throw new Error(`MCP tool "${toolName}" is not in the allowlist (allowed tools: ${allowedList})`);
		}

		const budget = new McpOperationBudget({
			maxBytes: this.#maxCumulativeBytes,
			maxSseEvents: this.#maxSseEvents,
			wallTimeoutMs: this.#wallTimeoutMs,
			parentSignal: signal,
		});

		try {
			await this.#initialize(budget);
			const availableTools = await this.#listToolsInternal(budget);
			if (!availableTools.some((t) => t.name === toolName)) {
				const availableNames = availableTools.map((t) => t.name).join(", ") || "(none)";
				throw new Error(
					`MCP server does not expose allowed tool "${toolName}" (available tools: ${availableNames})`,
				);
			}

			const callResult = (await this.#sendRpc(budget, "tools/call", {
				name: toolName,
				arguments: args,
			})) as {
				content?: Array<{ type?: string; text?: string; [k: string]: unknown }>;
				isError?: boolean;
			} | undefined;

			const parts: string[] = [];
			if (Array.isArray(callResult?.content)) {
				for (const item of callResult.content) {
					if (item?.type === "text" && typeof item.text === "string") {
						parts.push(item.text);
					} else if (item && typeof item === "object") {
						parts.push(JSON.stringify(item));
					}
				}
			} else if (callResult !== undefined) {
				parts.push(JSON.stringify(callResult));
			}

			const framed = frameUntrustedExternalOutput(
				`${this.#sourceLabel}:${toolName}`,
				parts.join("\n"),
				this.#maxOutputBytes,
			);
			return {
				text: framed,
				isError: Boolean(callResult?.isError),
				availableTools,
			};
		} finally {
			budget.dispose();
		}
	}

	async listTools(signal?: AbortSignal): Promise<McpToolDefinition[]> {
		const budget = new McpOperationBudget({
			maxBytes: this.#maxCumulativeBytes,
			maxSseEvents: this.#maxSseEvents,
			wallTimeoutMs: this.#wallTimeoutMs,
			parentSignal: signal,
		});
		try {
			await this.#initialize(budget);
			return await this.#listToolsInternal(budget);
		} finally {
			budget.dispose();
		}
	}
}
