/**
 * Transparent removable Composer Context Chips model (`docs/specs/DESIGN.workspace.v2.md` §4.1).
 *
 * Prompt Prefix Cache Invariant: dynamic surface context is NEVER written into `systemPromptOptions.sections`.
 * It is serialized purely into the outgoing user message payload via `formatSurfaceContextPrefix` (text block)
 * and `extractContextImages` (existing `AgentImage` attachments), preserving Pi's prompt prefix cache.
 */

import { type AgentImage, LIMITS } from "../contract";

export interface SurfaceContextBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface SurfaceContextImage {
	mimeType: string;
	data: string;
	name?: string;
}

export type SurfaceContextChipKind =
	| "code-selection"
	| "writing-range"
	| "compile-error"
	| "browser-url"
	| "browser-pin"
	| "desktop-display"
	| "desktop-frame";

interface SurfaceContextChipBase {
	id: string;
	label: string;
	dismissible?: boolean;
	file?: string;
	startLine?: number;
	endLine?: number;
	snippet?: string;
	url?: string;
	selector?: string;
	box?: SurfaceContextBox;
	image?: SurfaceContextImage;
}

export interface CodeSelectionChip extends SurfaceContextChipBase {
	kind: "code-selection";
}

export interface WritingRangeChip extends SurfaceContextChipBase {
	kind: "writing-range";
}

export interface CompileErrorChip extends SurfaceContextChipBase {
	kind: "compile-error";
}

export interface BrowserUrlChip extends SurfaceContextChipBase {
	kind: "browser-url";
}

export interface BrowserPinChip extends SurfaceContextChipBase {
	kind: "browser-pin";
}

export interface DesktopDisplayChip extends SurfaceContextChipBase {
	kind: "desktop-display";
}

export interface DesktopFrameChip extends SurfaceContextChipBase {
	kind: "desktop-frame";
}

export type SurfaceContextChip =
	| CodeSelectionChip
	| WritingRangeChip
	| CompileErrorChip
	| BrowserUrlChip
	| BrowserPinChip
	| DesktopDisplayChip
	| DesktopFrameChip;

const DATA_URL_RE = /^data:([^;,]+);base64,(.*)$/is;

function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/[\r\n]+/g, " ");
}

function formatCoord(value: number): string {
	if (!Number.isFinite(value)) return "0";
	return String(Number(value.toFixed(4)));
}

function formatBox(box: SurfaceContextBox): string {
	return `x=${formatCoord(box.x)},y=${formatCoord(box.y)},w=${formatCoord(box.width)},h=${formatCoord(box.height)}`;
}

function formatLineRange(startLine?: number, endLine?: number): string | undefined {
	if (typeof startLine !== "number" || !Number.isFinite(startLine)) return undefined;
	const start = Math.max(1, Math.trunc(startLine));
	if (typeof endLine === "number" && Number.isFinite(endLine)) {
		const end = Math.max(start, Math.trunc(endLine));
		return end > start ? `${start}-${end}` : `${start}`;
	}
	return `${start}`;
}

function normalizeImagePayload(image: SurfaceContextImage | undefined): { mimeType: string; data: string } | undefined {
	if (!image) return undefined;
	let mimeType = image.mimeType.trim().toLowerCase();
	let data = image.data.trim();
	if (!data) return undefined;

	const match = DATA_URL_RE.exec(data);
	if (match) {
		if (!mimeType && match[1]) mimeType = match[1].trim().toLowerCase();
		data = (match[2] ?? "").trim();
	}
	if (!data || !mimeType.startsWith("image/")) return undefined;
	return { mimeType, data };
}

function sanitizeSnippetBody(snippet: string): string {
	return snippet.replace(/\r\n?/g, "\n").replace(/<\/(context|workspace_context)>/gi, "<\\/$1>");
}

/**
 * Formats active removable context chips into a concise structured `<workspace_context>` block
 * intended to be prepended solely to outgoing user message text. Returns `""` when empty.
 */
export function formatSurfaceContextPrefix(chips: readonly SurfaceContextChip[]): string {
	if (chips.length === 0) return "";

	const entries: string[] = [];
	for (const chip of chips) {
		const attrs: string[] = [`kind="${escapeXmlAttr(chip.kind)}"`];
		const cleanLabel = chip.label.trim();
		if (cleanLabel) attrs.push(`label="${escapeXmlAttr(cleanLabel)}"`);
		const cleanFile = chip.file?.trim();
		if (cleanFile) attrs.push(`file="${escapeXmlAttr(cleanFile)}"`);
		const lines = formatLineRange(chip.startLine, chip.endLine);
		if (lines) attrs.push(`lines="${lines}"`);
		const cleanUrl = chip.url?.trim();
		if (cleanUrl) attrs.push(`url="${escapeXmlAttr(cleanUrl)}"`);
		const cleanSelector = chip.selector?.trim();
		if (cleanSelector) attrs.push(`selector="${escapeXmlAttr(cleanSelector)}"`);
		if (chip.box) attrs.push(`box="${formatBox(chip.box)}"`);

		const normalizedImage = normalizeImagePayload(chip.image);
		if (normalizedImage) {
			const name = chip.image?.name?.trim();
			const imageTag = name ? `${name} (${normalizedImage.mimeType})` : normalizedImage.mimeType;
			attrs.push(`image="${escapeXmlAttr(imageTag)}"`);
		}

		const rawSnippet = chip.snippet?.trim();
		if (rawSnippet) {
			const body = sanitizeSnippetBody(rawSnippet);
			entries.push(`<context ${attrs.join(" ")}>\n${body}\n</context>`);
		} else {
			entries.push(`<context ${attrs.join(" ")} />`);
		}
	}

	return `<workspace_context>\n${entries.join("\n")}\n</workspace_context>`;
}

/**
 * Prepends formatted workspace context chips to an outgoing user prompt without touching system prompts.
 */
export function prependSurfaceContext(message: string, chips: readonly SurfaceContextChip[]): string {
	const prefix = formatSurfaceContextPrefix(chips);
	if (!prefix) return message;
	return message.trim().length > 0 ? `${prefix}\n\n${message}` : prefix;
}

/**
 * Extracts attached base64 image payloads from context chips into protocol `AgentImage` objects
 * (deduplicated, stripped of optional `data:` URI prefixes, and bounded to `LIMITS.maxAgentImages`).
 */
export function extractContextImages(chips: readonly SurfaceContextChip[]): AgentImage[] {
	const out: AgentImage[] = [];
	const seen = new Set<string>();

	for (const chip of chips) {
		if (out.length >= LIMITS.maxAgentImages) break;
		const normalized = normalizeImagePayload(chip.image);
		if (!normalized) continue;
		const key = `${normalized.mimeType}:${normalized.data}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({
			type: "image",
			mimeType: normalized.mimeType,
			data: normalized.data,
		});
	}

	return out;
}
