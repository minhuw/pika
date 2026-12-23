import type { CloudImageAttachment } from "../lib/cloud";

/** RFC-010 §4.4.1 Stage 4 client-sized image & admission limits (zero server-side Wasm image decoding). */
export const CLOUD_MAX_IMAGES = 2;
export const CLOUD_MAX_IMAGE_BASE64_BYTES = 512 * 1024;
export const CLOUD_IDLE_WIRE_BUDGET_BYTES = Math.floor(1.5 * 1024 * 1024) - 512;
export const CLOUD_QUEUED_WIRE_BUDGET_BYTES = 512 * 1024;
export const CLOUD_MAX_INBOX_ITEMS = 8;
export const CLOUD_MAX_USER_INBOX_BYTES = 896 * 1024;
export const CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS = 4_096;
export const CLOUD_IMAGE_TOKEN_COST_ESTIMATE = 1_600;
export const CLOUD_BUDGET_WARN_RATIO = 0.85;

export type CloudAllowedImageMime = CloudImageAttachment["mimeType"];

const ALLOWED_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_EDGES = [2048, 1600, 1280, 1024, 768, 512, 384] as const;
const QUALITIES = [0.88, 0.78, 0.65, 0.52, 0.4] as const;

export interface DownscaledCloudImage extends CloudImageAttachment {
	name: string;
	originalBytes: number;
	encodedBase64Bytes: number;
	downscaled: boolean;
	width?: number;
	height?: number;
}

export interface CloudWireBudgetEstimate {
	wireBytes: number;
	limitBytes: number;
	queued: boolean;
	exceeds: boolean;
}

export interface CloudSendBudgetInput {
	message: string;
	images: readonly Pick<CloudImageAttachment, "data" | "mimeType">[];
	queued: boolean;
	contextWindow?: number | undefined;
	maxTokens?: number | undefined;
	existingContextTokens?: number | undefined;
	pendingInboxCount?: number | undefined;
	pendingInboxBytes?: number | undefined;
}

export interface CloudSendBudgetAssessment extends CloudWireBudgetEstimate {
	rawContentBytes: number;
	combinedWireBytes: number;
	estimatedPromptTokens: number;
	existingContextTokens: number;
	totalEstimatedTokens: number;
	availableInputTokens: number | null;
	contextWindow: number | null;
	effectiveMaxTokens: number | null;
	pendingInboxCount: number;
	pendingInboxBytes: number;
	wireLimitExceeded: boolean;
	inboxItemLimitExceeded: boolean;
	inboxBytesLimitExceeded: boolean;
	contextWindowExceeded: boolean;
	approachingLimit: boolean;
	severity: "none" | "warning" | "error";
	warning: string | null;
}

function utf8ByteLength(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

/**
 * Matches Rust `split_rpc/cloud.rs` default `max_tokens` derivation when a model does not report `maxTokens`:
 * `(context_window / 4).clamp(1_024, 64_000).min(context_window.saturating_sub(4_096).clamp(256, 1_000_000))`.
 */
export function deriveCloudMaxTokens(contextWindow: number): number {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
	const cw = Math.trunc(contextWindow);
	const quarter = Math.max(1_024, Math.min(64_000, Math.trunc(cw / 4)));
	const maxAllowedOutput = Math.max(
		256,
		Math.min(1_000_000, Math.max(0, cw - CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS)),
	);
	return Math.min(quarter, maxAllowedOutput);
}

/**
 * Unified input context window calculation matching `workers/pika-conv/src/admission.ts`
 * and Rust `available_input_context_window(context_window, max_tokens)`:
 * reserves output `maxTokens` plus fixed 4,096-token system prompt headroom.
 */
export function availableInputContextWindow(contextWindow: number, maxTokens: number): number {
	const ctxWin = Number.isFinite(contextWindow) ? Math.max(0, Math.trunc(contextWindow)) : 0;
	const maxOut = Number.isFinite(maxTokens) ? Math.max(0, Math.trunc(maxTokens)) : 0;
	return Math.max(0, ctxWin - maxOut - CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS);
}

/**
 * Conservative prompt token estimate matching `workers/pika-conv/src/admission.ts`:
 * `Math.ceil(textUtf8Bytes / 3) + imageCount * 1600`.
 * Image byte-size caps (`512 KiB` per image, `4 MiB` active context) are kept separate from token estimation.
 */
export function estimateCloudPromptTokens(textUtf8Bytes: number, imageCount = 0): number {
	const safeBytes = Math.max(0, textUtf8Bytes);
	const safeImages = Math.max(0, Math.trunc(imageCount));
	return Math.ceil(safeBytes / 3) + safeImages * CLOUD_IMAGE_TOKEN_COST_ESTIMATE;
}

function formatCloudTokenCount(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(tokens);
}

/** Estimates canonical projected line wire size for pre-send feedback in the Cloud composer. */
export function estimateCloudMessageWireBytes(
	message: string,
	images: readonly Pick<CloudImageAttachment, "data" | "mimeType">[],
	queued: boolean,
): CloudWireBudgetEstimate {
	const content: Array<Record<string, unknown>> = [{ type: "text", text: message }];
	for (const img of images) {
		content.push({ type: "image", mimeType: img.mimeType, data: img.data });
	}
	const envelope = {
		type: "message",
		id: "e_999999999999",
		parentId: "e_999999999998",
		timestamp: "2026-12-22T00:00:00.000Z",
		message: { role: "user", content, timestamp: 1_798_000_000_000 },
	};
	const wireBytes = utf8ByteLength(JSON.stringify(envelope)) + 1;
	const limitBytes = queued ? CLOUD_QUEUED_WIRE_BUDGET_BYTES : CLOUD_IDLE_WIRE_BUDGET_BYTES;
	return { wireBytes, limitBytes, queued, exceeds: wireBytes > limitBytes };
}

/**
 * Evaluates full pre-send Cloud composer budget against server wire caps, queued inbox capacity
 * (`<= 8` items, `<= 896 KiB` user inbox, `<= 512 KiB` queued item, `<= 1.5 MiB` idle placement),
 * and the target model's `availableInputContextWindow(contextWindow, maxTokens)`.
 */
export function estimateCloudSendBudget(input: CloudSendBudgetInput): CloudSendBudgetAssessment {
	const { message, images, queued } = input;
	const wireEst = estimateCloudMessageWireBytes(message, images, queued);
	const pendingInboxCount = Math.max(0, Math.trunc(input.pendingInboxCount ?? 0));
	const pendingInboxBytes = Math.max(0, Math.trunc(input.pendingInboxBytes ?? 0));

	const blocks: Array<Record<string, unknown>> = [];
	if (message.length > 0) blocks.push({ type: "text", text: message });
	for (const img of images) {
		blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
	}
	const rawContent = blocks.length === 1 && blocks[0]!.type === "text" ? message : blocks;
	const rawContentBytes = blocks.length > 0 ? utf8ByteLength(JSON.stringify(rawContent)) : 0;
	const combinedWireBytes = wireEst.wireBytes + pendingInboxBytes;

	const wireLimitExceeded = queued
		? wireEst.wireBytes > CLOUD_QUEUED_WIRE_BUDGET_BYTES
		: combinedWireBytes > CLOUD_IDLE_WIRE_BUDGET_BYTES;
	const inboxItemLimitExceeded = queued && pendingInboxCount >= CLOUD_MAX_INBOX_ITEMS;
	const inboxBytesLimitExceeded = queued && pendingInboxBytes + wireEst.wireBytes > CLOUD_MAX_USER_INBOX_BYTES;

	const hasContextWindow =
		typeof input.contextWindow === "number" && Number.isFinite(input.contextWindow) && input.contextWindow > 0;
	const contextWindow = hasContextWindow ? Math.trunc(input.contextWindow!) : null;
	const effectiveMaxTokens =
		contextWindow !== null
			? typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens) && input.maxTokens >= 0
				? Math.trunc(input.maxTokens)
				: deriveCloudMaxTokens(contextWindow)
			: null;
	const availableInputTokens =
		contextWindow !== null && effectiveMaxTokens !== null
			? availableInputContextWindow(contextWindow, effectiveMaxTokens)
			: null;

	const existingContextTokens = Math.max(0, Math.trunc(input.existingContextTokens ?? 0));
	const textUtf8Bytes = message.length > 0 ? utf8ByteLength(message) : 0;
	const textBytesForWindow = textUtf8Bytes + (!queued ? pendingInboxBytes : 0);
	const estimatedPromptTokens =
		blocks.length > 0 ? estimateCloudPromptTokens(textBytesForWindow, images.length) : 0;
	const totalEstimatedTokens = estimatedPromptTokens + existingContextTokens;
	const contextWindowExceeded =
		blocks.length > 0 &&
		availableInputTokens !== null &&
		(estimatedPromptTokens > availableInputTokens || totalEstimatedTokens > availableInputTokens);

	const hasDraftPayload = blocks.length > 0;
	const approachingWire =
		hasDraftPayload &&
		!wireLimitExceeded &&
		(queued
			? wireEst.wireBytes >= CLOUD_QUEUED_WIRE_BUDGET_BYTES * CLOUD_BUDGET_WARN_RATIO
			: combinedWireBytes >= CLOUD_IDLE_WIRE_BUDGET_BYTES * CLOUD_BUDGET_WARN_RATIO);
	const approachingInbox =
		hasDraftPayload &&
		queued &&
		!inboxItemLimitExceeded &&
		!inboxBytesLimitExceeded &&
		(pendingInboxCount >= CLOUD_MAX_INBOX_ITEMS - 1 ||
			pendingInboxBytes + wireEst.wireBytes >= CLOUD_MAX_USER_INBOX_BYTES * CLOUD_BUDGET_WARN_RATIO);
	const approachingContext =
		hasDraftPayload &&
		availableInputTokens !== null &&
		availableInputTokens > 0 &&
		!contextWindowExceeded &&
		totalEstimatedTokens >= availableInputTokens * CLOUD_BUDGET_WARN_RATIO;
	const approachingLimit = approachingWire || approachingInbox || approachingContext;

	const exceeds = wireLimitExceeded || inboxItemLimitExceeded || inboxBytesLimitExceeded;

	let severity: "none" | "warning" | "error" = "none";
	let warning: string | null = null;
	if (inboxItemLimitExceeded) {
		severity = "error";
		warning = `Queued inbox is full (${pendingInboxCount}/${CLOUD_MAX_INBOX_ITEMS} items). Wait for the active turn to drain before queuing more messages.`;
	} else if (inboxBytesLimitExceeded) {
		severity = "error";
		warning = `Queued messages (${formatCloudKiB(pendingInboxBytes + wireEst.wireBytes)}) exceed the ${formatCloudKiB(CLOUD_MAX_USER_INBOX_BYTES)} queued inbox limit.`;
	} else if (wireLimitExceeded) {
		severity = "error";
		warning = queued
			? `Queued message (${formatCloudKiB(wireEst.wireBytes)}) exceeds the ${formatCloudKiB(CLOUD_QUEUED_WIRE_BUDGET_BYTES)} queued item limit.`
			: pendingInboxBytes > 0
				? `Combined pending queue + message (${formatCloudKiB(combinedWireBytes)}) exceeds the ${formatCloudKiB(CLOUD_IDLE_WIRE_BUDGET_BYTES)} limit.`
				: `Message (${formatCloudKiB(wireEst.wireBytes)}) exceeds the ${formatCloudKiB(CLOUD_IDLE_WIRE_BUDGET_BYTES)} wire limit.`;
	} else if (contextWindowExceeded && availableInputTokens !== null) {
		severity = "warning";
		const estimateLabel =
			existingContextTokens > 0 && estimatedPromptTokens <= availableInputTokens
				? `Estimated ~${formatCloudTokenCount(totalEstimatedTokens)} tokens (including existing context)`
				: `Estimated ~${formatCloudTokenCount(estimatedPromptTokens)} tokens`;
		warning = `${estimateLabel} exceeds this model's ${formatCloudTokenCount(availableInputTokens)} available input window (${formatCloudTokenCount(contextWindow!)} context − ${formatCloudTokenCount(effectiveMaxTokens!)} output − 4k reserve). Reduce text/image size or choose a larger-context model.`;
	} else if (approachingContext && availableInputTokens !== null) {
		severity = "warning";
		warning = `Approaching this model's ${formatCloudTokenCount(availableInputTokens)} available input window (~${formatCloudTokenCount(totalEstimatedTokens)} tokens estimated).`;
	} else if (approachingInbox) {
		severity = "warning";
		warning = `Queued inbox nearly full (${pendingInboxCount}/${CLOUD_MAX_INBOX_ITEMS} items · ${formatCloudKiB(pendingInboxBytes + wireEst.wireBytes)} / ${formatCloudKiB(CLOUD_MAX_USER_INBOX_BYTES)}).`;
	} else if (approachingWire) {
		severity = "warning";
		warning = `Message is approaching the ${formatCloudKiB(wireEst.limitBytes)}${queued ? " queued" : ""} wire limit (${formatCloudKiB(queued ? wireEst.wireBytes : combinedWireBytes)}).`;
	}

	return {
		...wireEst,
		exceeds,
		rawContentBytes,
		combinedWireBytes,
		estimatedPromptTokens,
		existingContextTokens,
		totalEstimatedTokens,
		availableInputTokens,
		contextWindow,
		effectiveMaxTokens,
		pendingInboxCount,
		pendingInboxBytes,
		wireLimitExceeded,
		inboxItemLimitExceeded,
		inboxBytesLimitExceeded,
		contextWindowExceeded,
		approachingLimit,
		severity,
		warning,
	};
}

export function formatCloudKiB(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			if (typeof reader.result === "string") resolve(reader.result);
			else reject(new Error("Could not read image file."));
		};
		reader.onerror = () => reject(reader.error ?? new Error("Could not read image file."));
		reader.readAsDataURL(blob);
	});
}

function stripDataUrlPrefix(dataUrl: string): { mime: string; base64: string } {
	const match = /^data:([^;,]+);base64,(.*)$/i.exec(dataUrl);
	if (!match) throw new Error("Invalid image encoding.");
	return { mime: match[1]!.toLowerCase(), base64: match[2]! };
}

async function decodeImageElement(blob: Blob): Promise<{ width: number; height: number; source: CanvasImageSource; cleanup: () => void }> {
	if (typeof createImageBitmap === "function") {
		const bitmap = await createImageBitmap(blob);
		return { width: bitmap.width, height: bitmap.height, source: bitmap, cleanup: () => bitmap.close() };
	}
	const url = URL.createObjectURL(blob);
	try {
		const img = await new Promise<HTMLImageElement>((resolve, reject) => {
			const el = new Image();
			el.onload = () => resolve(el);
			el.onerror = () => reject(new Error("Browser could not decode this image."));
			el.src = url;
		});
		return {
			width: img.naturalWidth || img.width,
			height: img.naturalHeight || img.height,
			source: img,
			cleanup: () => URL.revokeObjectURL(url),
		};
	} catch (err) {
		URL.revokeObjectURL(url);
		throw err;
	}
}

function renderCanvasDataUrl(
	source: CanvasImageSource,
	targetWidth: number,
	targetHeight: number,
	mimeType: CloudAllowedImageMime,
	quality: number,
): string {
	const canvas = document.createElement("canvas");
	canvas.width = targetWidth;
	canvas.height = targetHeight;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D context is unavailable for image downscaling.");
	ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
	return canvas.toDataURL(mimeType, quality);
}

export interface DownscaleImageDeps {
	decode?: typeof decodeImageElement;
	render?: typeof renderCanvasDataUrl;
}

/**
 * Downscales & recompresses a user-selected image file client-side to fit RFC-010 §4.4.1 (`<= 512 KiB` base64,
 * PNG/JPEG/WebP only). Fast-paths already-compliant PNG/JPEG/WebP files without lossy recompression.
 */
export async function downscaleCloudImage(file: File, deps?: DownscaleImageDeps): Promise<DownscaledCloudImage> {
	if (!file.type || !file.type.startsWith("image/")) {
		throw new Error(`Unsupported file type "${file.type || "unknown"}". Choose a PNG, JPEG, or WebP image.`);
	}
	const dataUrl = await readBlobAsDataUrl(file);
	const parsed = stripDataUrlPrefix(dataUrl);
	if (ALLOWED_MIMES.has(parsed.mime) && parsed.base64.length <= CLOUD_MAX_IMAGE_BASE64_BYTES) {
		return {
			type: "image",
			name: file.name || "image",
			data: parsed.base64,
			mimeType: parsed.mime as CloudAllowedImageMime,
			originalBytes: file.size,
			encodedBase64Bytes: parsed.base64.length,
			downscaled: false,
		};
	}

	const decode = deps?.decode ?? decodeImageElement;
	const render = deps?.render ?? renderCanvasDataUrl;
	const decoded = await decode(file);
	try {
		const targetMimes: CloudAllowedImageMime[] = parsed.mime === "image/jpeg" ? ["image/jpeg", "image/webp"] : ["image/webp", "image/jpeg"];
		for (const maxEdge of MAX_EDGES) {
			const scale = Math.min(1, maxEdge / Math.max(1, decoded.width, decoded.height));
			const width = Math.max(1, Math.round(decoded.width * scale));
			const height = Math.max(1, Math.round(decoded.height * scale));
			for (const targetMime of targetMimes) {
				for (const quality of QUALITIES) {
					const encodedUrl = render(decoded.source, width, height, targetMime, quality);
					const out = stripDataUrlPrefix(encodedUrl);
					if (!ALLOWED_MIMES.has(out.mime)) continue;
					if (out.base64.length <= CLOUD_MAX_IMAGE_BASE64_BYTES) {
						return {
							type: "image",
							name: file.name || "image",
							data: out.base64,
							mimeType: out.mime as CloudAllowedImageMime,
							originalBytes: file.size,
							encodedBase64Bytes: out.base64.length,
							downscaled: true,
							width,
							height,
						};
					}
				}
			}
		}
	} finally {
		decoded.cleanup();
	}
	throw new Error(`Image "${file.name}" could not be compressed under 512 KiB base64.`);
}
