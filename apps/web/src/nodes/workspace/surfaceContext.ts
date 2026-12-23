/**
 * Transparent removable Composer Context Chips model (`docs/specs/DESIGN.workspace.v2.md` §4.1).
 * Serialized purely into outgoing user message payloads (never `systemPromptOptions.sections`) to preserve prompt prefix caches.
 */

import { type AgentImage, LIMITS } from "../contract";
import { baseName } from "../files";

export interface CodeContextSelection {
	path: string;
	startLine?: number;
	endLine?: number;
	snippet?: string;
}

/** Builds a deterministic persistent `CodeSelectionChip` for explicit `Add to Chat` actions. */
export function buildCodeSelectionChip(selection: CodeContextSelection): CodeSelectionChip {
	const name = baseName(selection.path);
	const hasRange = typeof selection.startLine === "number" && Number.isFinite(selection.startLine);
	const start = hasRange ? Math.max(1, Math.trunc(selection.startLine!)) : undefined;
	const end =
		start !== undefined && typeof selection.endLine === "number" && Number.isFinite(selection.endLine)
			? Math.max(start, Math.trunc(selection.endLine))
			: start;
	const rangeSuffix = start !== undefined ? (end && end > start ? `:L${start}-${end}` : `:L${start}`) : "";
	return {
		id: `code-pin:${selection.path}${rangeSuffix}`,
		kind: "code-selection",
		label: `${name}${rangeSuffix}`,
		file: selection.path,
		...(start !== undefined ? { startLine: start } : {}),
		...(end !== undefined ? { endLine: end } : {}),
		...(selection.snippet ? { snippet: selection.snippet } : {}),
		dismissible: true,
	};
}

/** Focuses the active Companion chat composer (or visible main chat composer), retrying once if just opened. */
export function focusActiveChatComposer(): void {
	if (typeof document === "undefined") return;
	const pick = (): HTMLTextAreaElement | null => {
		const companion = document.querySelector<HTMLTextAreaElement>("[data-companion-agent] [data-composer-textarea]");
		if (companion && !companion.disabled && companion.offsetParent !== null) return companion;
		for (const el of document.querySelectorAll<HTMLTextAreaElement>("[data-composer-textarea]")) {
			if (!el.disabled && el.offsetParent !== null) return el;
		}
		return null;
	};
	const first = pick();
	if (first) {
		first.focus();
		return;
	}
	if (typeof requestAnimationFrame === "function") {
		requestAnimationFrame(() => {
			const next = pick();
			if (next) next.focus();
			else setTimeout(() => pick()?.focus(), 40);
		});
	}
}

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

export interface CodeSelectionChip extends SurfaceContextChipBase { kind: "code-selection"; }
export interface WritingRangeChip extends SurfaceContextChipBase { kind: "writing-range"; }
export interface CompileErrorChip extends SurfaceContextChipBase { kind: "compile-error"; }
export interface BrowserUrlChip extends SurfaceContextChipBase { kind: "browser-url"; }
export interface BrowserPinChip extends SurfaceContextChipBase { kind: "browser-pin"; }
export interface DesktopDisplayChip extends SurfaceContextChipBase { kind: "desktop-display"; }
export interface DesktopFrameChip extends SurfaceContextChipBase { kind: "desktop-frame"; }

export type SurfaceContextChip =
	| CodeSelectionChip
	| WritingRangeChip
	| CompileErrorChip
	| BrowserUrlChip
	| BrowserPinChip
	| DesktopDisplayChip
	| DesktopFrameChip;

const DATA_URL_RE = /^data:([^;,]+);base64,(.*)$/is;
const escapeXmlAttr = (value: string): string =>
	value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\r\n]+/g, " ");
const formatCoord = (value: number): string => (Number.isFinite(value) ? String(Number(value.toFixed(4))) : "0");
const formatBox = (b: SurfaceContextBox): string => `x=${formatCoord(b.x)},y=${formatCoord(b.y)},w=${formatCoord(b.width)},h=${formatCoord(b.height)}`;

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
	return data && mimeType.startsWith("image/") ? { mimeType, data } : undefined;
}

export function formatSurfaceContextPrefix(chips: readonly SurfaceContextChip[]): string {
	if (chips.length === 0) return "";
	const entries = chips.map((chip) => {
		const attrs = [`kind="${escapeXmlAttr(chip.kind)}"`];
		const pushAttr = (name: string, val?: string) => {
			const clean = val?.trim();
			if (clean) attrs.push(`${name}="${escapeXmlAttr(clean)}"`);
		};
		pushAttr("label", chip.label);
		pushAttr("file", chip.file);
		const lines = formatLineRange(chip.startLine, chip.endLine);
		if (lines) attrs.push(`lines="${lines}"`);
		pushAttr("url", chip.url);
		pushAttr("selector", chip.selector);
		if (chip.box) attrs.push(`box="${formatBox(chip.box)}"`);
		const normalizedImage = normalizeImagePayload(chip.image);
		if (normalizedImage) {
			const name = chip.image?.name?.trim();
			attrs.push(`image="${escapeXmlAttr(name ? `${name} (${normalizedImage.mimeType})` : normalizedImage.mimeType)}"`);
		}
		const rawSnippet = chip.snippet?.trim();
		return rawSnippet
			? `<context ${attrs.join(" ")}>\n${rawSnippet.replace(/\r\n?/g, "\n").replace(/<\/(context|workspace_context)>/gi, "<\\/$1>")}\n</context>`
			: `<context ${attrs.join(" ")} />`;
	});
	return `<workspace_context>\n${entries.join("\n")}\n</workspace_context>`;
}

export function prependSurfaceContext(message: string, chips: readonly SurfaceContextChip[]): string {
	const prefix = formatSurfaceContextPrefix(chips);
	if (!prefix) return message;
	return message.trim().length > 0 ? `${prefix}\n\n${message}` : prefix;
}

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
		out.push({ type: "image", mimeType: normalized.mimeType, data: normalized.data });
	}
	return out;
}
