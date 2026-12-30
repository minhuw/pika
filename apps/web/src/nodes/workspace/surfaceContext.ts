/**
 * Transparent removable Composer Context Chips model (`docs/specs/DESIGN_SYSTEM.md`, "Conversations and the composer").
 * Serialized purely into outgoing user message payloads (never `systemPromptOptions.sections`) to preserve prompt prefix caches.
 */

import type { AgentImage } from "../contract";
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
	withActiveChatComposer((composer) => composer.focus());
}

/** Puts `text` into that composer, below a draft that is already there, and focuses it. Sends nothing. */
export function fillActiveChatComposer(text: string): void {
	withActiveChatComposer((composer) => {
		const value = composer.value.trim() ? `${composer.value.trimEnd()}\n\n${text}` : text;
		// React listens to `input` and compares with the value it last set through the prototype's setter.
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(composer, value);
		composer.dispatchEvent(new Event("input", { bubbles: true }));
		composer.focus();
		composer.setSelectionRange(value.length, value.length);
	});
}

/** Waits for a composer that is just being opened. False when none came, and nothing was written. */
export async function chatComposerShown(timeoutMs = 2_000): Promise<boolean> {
	for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50)))
		if (pickComposer()) return true;
	return false;
}

function pickComposer(): HTMLTextAreaElement | null {
	const companion = document.querySelector<HTMLTextAreaElement>("[data-companion-agent] [data-composer-textarea]");
	if (companion && !companion.disabled && companion.offsetParent !== null) return companion;
	for (const el of document.querySelectorAll<HTMLTextAreaElement>("[data-composer-textarea]")) {
		if (!el.disabled && el.offsetParent !== null) return el;
	}
	return null;
}

function withActiveChatComposer(use: (composer: HTMLTextAreaElement) => void): void {
	if (typeof document === "undefined") return;
	const pick = pickComposer;
	const first = pick();
	if (first) {
		use(first);
		return;
	}
	if (typeof requestAnimationFrame === "function") {
		requestAnimationFrame(() => {
			const next = pick();
			if (next) use(next);
			else
				setTimeout(() => {
					const last = pick();
					if (last) use(last);
				}, 40);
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
	| "desktop-frame"
	| "document-selection";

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
	/** The document title this chip names, when its label prefixes it. Title attrs are never split on dots. */
	documentTitle?: string;
	/** The cloud document the chip points into, and the places in it as the document tools take them. */
	document?: { id: string; title: string; type: string; proposal?: string; anchors: readonly string[] };
}

export interface CodeSelectionChip extends SurfaceContextChipBase {
	kind: "code-selection";
	/** A new thread gets its own Review tree when its agent id is known. */
	prepareReview?: CodeContextSelection;
	/** Automatic editor selections do not prepare checkouts just by moving the caret. */
	resolveForSend?: () => Promise<CodeSelectionChip>;
	reviewTree?: string;
	reviewOf?: string;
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

export interface DocumentSelectionChip extends SurfaceContextChipBase {
	kind: "document-selection";
	/** The selection as tracked by the currently open document. Rendering may shorten it to the section. */
	tracked?: boolean;
}

export type SurfaceContextChip =
	| CodeSelectionChip
	| WritingRangeChip
	| CompileErrorChip
	| BrowserUrlChip
	| BrowserPinChip
	| DesktopDisplayChip
	| DesktopFrameChip
	| DocumentSelectionChip;

const DATA_URL_RE = /^data:([^;,]+);base64,(.*)$/is;
const escapeXmlAttr = (value: string): string =>
	value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/[\r\n]+/g, " ");
const formatCoord = (value: number): string => (Number.isFinite(value) ? String(Number(value.toFixed(4))) : "0");
const formatBox = (b: SurfaceContextBox): string =>
	`x=${formatCoord(b.x)},y=${formatCoord(b.y)},w=${formatCoord(b.width)},h=${formatCoord(b.height)}`;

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
		pushAttr("document", chip.document?.id);
		pushAttr("proposal", chip.document?.proposal);
		pushAttr("title", chip.document?.title);
		pushAttr("type", chip.document?.type);
		if (chip.document?.anchors.length) pushAttr("anchor", chip.document.anchors.join(" "));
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

export interface ParsedContextChip {
	kind: string;
	label: string;
	title?: string;
	file?: string;
	lines?: string;
	url?: string;
	documentType?: string;
	snippet?: string;
}

export interface ParsedSurfaceMessage {
	chips: ParsedContextChip[];
	text: string;
}

const unescapeXmlAttr = (value: string): string =>
	value
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");

const WORKSPACE_CONTEXT_PREFIX_RE = /^\s*<workspace_context>\r?\n([\s\S]*?)\r?\n<\/workspace_context>(?:\r?\n\r?\n|\r?\n|$)/;
const CONTEXT_ENTRY_RE = /<context\s+([^>]*?)(?:\s*\/>|>([\s\S]*?)<\/context>)/g;
const XML_ATTR_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]*)"/g;

function chipLabelFromAttrs(attrs: Record<string, string>): string {
	const kind = attrs.kind ?? "";
	const label = attrs.label?.trim();
	const title = attrs.title?.trim();
	const file = attrs.file?.trim();
	const lines = attrs.lines?.trim();
	const url = attrs.url?.trim();
	if (kind === "document-selection") {
		if (label && !/^doc_[A-Za-z0-9_-]+$/.test(label)) return label;
		return title || "Document";
	}
	if (kind === "code-selection") {
		if (label) return label;
		if (file && lines) return `${file}:${lines}`;
		return file || "Selection";
	}
	if (kind === "browser-element" || kind === "browser-region") {
		return label || url || "Page selection";
	}
	if (kind === "terminal-selection") return label || "Terminal";
	return label || title || file || url || "Context";
}

/**
 * Splits a leading `<workspace_context>` prefix (as created by `prependSurfaceContext`) into structured chips and
 * the owner's typed message text. Leaves ordinary messages and malformed blocks untouched.
 */
export function parseSurfaceContextPrefix(raw: string): ParsedSurfaceMessage {
	const match = WORKSPACE_CONTEXT_PREFIX_RE.exec(raw);
	if (!match) return { chips: [], text: raw };
	const inner = match[1] ?? "";
	const chips: ParsedContextChip[] = [];
	CONTEXT_ENTRY_RE.lastIndex = 0;
	for (let entry = CONTEXT_ENTRY_RE.exec(inner); entry !== null; entry = CONTEXT_ENTRY_RE.exec(inner)) {
		const attrs: Record<string, string> = {};
		const rawAttrs = entry[1] ?? "";
		XML_ATTR_RE.lastIndex = 0;
		for (let attr = XML_ATTR_RE.exec(rawAttrs); attr !== null; attr = XML_ATTR_RE.exec(rawAttrs)) {
			attrs[attr[1]!] = unescapeXmlAttr(attr[2]!);
		}
		if (!attrs.kind) continue;
		const snippet = entry[2]?.trim().replace(/<\\\/(context|workspace_context)>/gi, "</$1>");
		chips.push({
			kind: attrs.kind,
			label: chipLabelFromAttrs(attrs),
			...(attrs.title ? { title: attrs.title } : {}),
			...(attrs.file ? { file: attrs.file } : {}),
			...(attrs.lines ? { lines: attrs.lines } : {}),
			...(attrs.url ? { url: attrs.url } : {}),
			...(attrs.type ? { documentType: attrs.type } : {}),
			...(snippet ? { snippet } : {}),
		});
	}
	if (chips.length === 0) return { chips: [], text: raw };
	return { chips, text: raw.slice(match[0].length) };
}

/** The pictures of the chips, by the id of their chip. */
export function contextPictures(chips: readonly SurfaceContextChip[]): Map<string, AgentImage> {
	return new Map(
		chips.flatMap((chip): [string, AgentImage][] => {
			const image = normalizeImagePayload(chip.image);
			return image ? [[chip.id, { type: "image", ...image }]] : [];
		}),
	);
}
