// Normalizes reconstructed pi contexts into one shape for the "what the model saw" drawer.

import type { Entry, ModelRequest } from "../lib/types";

export type PayloadShape = "pi-context" | "generic";

export const SHAPE_LABELS: Record<PayloadShape, string> = {
	"pi-context": "pi context",
	generic: "Unrecognized payload",
};

export type Block =
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string; redacted?: boolean }
	| { kind: "tool-call"; name: string; id?: string; args: unknown }
	| { kind: "tool-result"; id?: string; name?: string; text: string; isError?: boolean }
	| { kind: "image"; label: string }
	| { kind: "missing"; hash: string }
	| { kind: "json"; label: string; value: unknown };

export interface NormalMessage {
	role: string;
	blocks: Block[];
	raw: unknown;
}

export interface ToolDeclaration {
	name: string;
	description?: string;
	parameters?: unknown;
	/** Hash of a tool declaration block that is not uploaded yet. */
	missing?: string;
}

export interface NormalRequest {
	shape: PayloadShape;
	system: string | null;
	/** Hashes of system prompt blocks that are not uploaded yet. */
	systemMissing: string[];
	tools: ToolDeclaration[];
	messages: NormalMessage[];
	/** Remaining top-level fields, e.g. model, max_tokens, temperature. */
	settings: Record<string, unknown>;
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** A block reference the server could not resolve yet (`{"$pika": hash}`). */
export function missingRef(value: unknown): string | undefined {
	if (!isRecord(value) || typeof value.$pika !== "string") return undefined;
	const keys = Object.keys(value);
	return keys.every((key) => key === "$pika" || key === "$type") ? value.$pika : undefined;
}

function stringify(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

/** Text of a content value that is a string or a list of text-like parts. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (missingRef(content)) return "";
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part === "string") return part;
				if (!isRecord(part)) return "";
				return str(part.text) ?? str(part.content) ?? (part.content !== undefined ? textOf(part.content) : "");
			})
			.filter(Boolean)
			.join("\n");
	}
	if (isRecord(content)) {
		if (typeof content.text === "string") return content.text;
		if (Array.isArray(content.parts)) return textOf(content.parts);
	}
	return content === undefined || content === null ? "" : stringify(content);
}

function missingMessage(hash: string): NormalMessage {
	return { role: "missing", blocks: [{ kind: "missing", hash }], raw: { $pika: hash } };
}

function missingTool(hash: string): ToolDeclaration {
	return { name: "tool", missing: hash };
}

interface SystemParts {
	system: string[];
	systemMissing: string[];
}

/** Adds a system prompt value: a string, a list of text parts, or a block reference. */
function addSystem(parts: SystemParts, value: unknown) {
	const items = Array.isArray(value) ? value : [value];
	const refs = items.flatMap((item) => missingRef(item) ?? []);
	parts.systemMissing.push(...refs);
	if (!Array.isArray(value)) {
		if (!refs.length) parts.system.push(textOf(value));
		return;
	}
	const text = textOf(items.filter((item) => !missingRef(item)));
	if (text) parts.system.push(text);
}

function systemFields({ system, systemMissing }: SystemParts): Pick<NormalRequest, "system" | "systemMissing"> {
	return { system: system.length ? system.join("\n\n") : null, systemMissing };
}

function contextTools(tools: unknown): ToolDeclaration[] {
	if (!Array.isArray(tools)) return [];
	return tools.map((tool): ToolDeclaration => {
		const hash = missingRef(tool);
		if (hash) return missingTool(hash);
		const t = isRecord(tool) ? tool : {};
		const fn = isRecord(t.function) ? t.function : t;
		return { name: str(fn.name) ?? str(t.type) ?? "tool", description: str(fn.description), parameters: fn.parameters };
	});
}

function isSystemRole(role: unknown): boolean {
	return role === "system" || role === "developer";
}

/** Splits leading system/developer messages off into the system prompt. */
function leadingSystem(items: unknown[], textFor: (item: Rec) => string): { parts: SystemParts; rest: unknown[] } {
	let index = 0;
	const parts: SystemParts = { system: [], systemMissing: [] };
	while (index < items.length) {
		const item = items[index];
		if (!isRecord(item) || !isSystemRole(item.role)) break;
		parts.system.push(textFor(item));
		index++;
	}
	return { parts, rest: items.slice(index) };
}

// pi context (fidelity "context") --------------------------------------------------------------

function piBlocks(message: Rec): Block[] {
	const role = str(message.role);
	if (role === "toolResult") {
		return [
			{
				kind: "tool-result",
				id: str(message.toolCallId),
				name: str(message.toolName),
				text: textOf(message.content),
				isError: message.isError === true,
			},
		];
	}
	if (role === "bashExecution") return [{ kind: "text", text: `$ ${str(message.command) ?? ""}\n${str(message.output) ?? ""}` }];
	if (role === "compactionSummary" || role === "branchSummary") return [{ kind: "text", text: str(message.summary) ?? "" }];
	const content = message.content;
	if (typeof content === "string") return [{ kind: "text", text: content }];
	if (!Array.isArray(content)) return content === undefined ? [] : [{ kind: "json", label: "content", value: content }];
	return content.map((block): Block => {
		if (!isRecord(block)) return { kind: "text", text: String(block) };
		switch (block.type) {
			case "text":
				return { kind: "text", text: str(block.text) ?? "" };
			case "thinking":
				return { kind: "thinking", text: str(block.thinking) ?? "", redacted: block.redacted === true };
			case "toolCall":
				return { kind: "tool-call", name: str(block.name) ?? "tool", id: str(block.id), args: block.arguments };
			case "image":
				return { kind: "image", label: str(block.mimeType) ?? "image" };
			default:
				return { kind: "json", label: String(block.type ?? "block"), value: block };
		}
	});
}

export function sectionsToSystemText(sections: Rec): string | null {
	const parts: string[] = [];
	for (const [name, value] of Object.entries(sections)) {
		if (value === null || value === undefined) continue;
		if (isRecord(value) && value.omitted === "memory") {
			parts.push(name === "preamble" ? "[memory omitted]" : `<${name}>\n[memory omitted]\n</${name}>`);
			continue;
		}
		if (typeof value === "string" && value.length > 0) {
			parts.push(value);
		}
	}
	return parts.length ? parts.join("\n\n") : null;
}

function normalizePiContext(payload: Rec): Omit<NormalRequest, "shape" | "settings"> {
	const { parts, rest } = leadingSystem(payload.messages as unknown[], (item) => textOf(item.content));
	const header: SystemParts = { system: [], systemMissing: [] };
	if (payload.systemPrompt !== undefined && payload.systemPrompt !== null && payload.systemPrompt !== "") {
		addSystem(header, payload.systemPrompt);
	}
	if (isRecord(payload.sections)) {
		const sectionText = sectionsToSystemText(payload.sections);
		if (sectionText) header.system.push(sectionText);
	}
	if (header.system.length || header.systemMissing.length) {
		parts.system.unshift(...header.system);
		parts.systemMissing.unshift(...header.systemMissing);
	}
	const messages = rest.map((message): NormalMessage => {
		const hash = missingRef(message);
		if (hash) return missingMessage(hash);
		const m = isRecord(message) ? message : {};
		return { role: str(m.role) ?? "unknown", blocks: piBlocks(m), raw: message };
	});
	const tools = Array.isArray(payload.tools) ? contextTools(payload.tools) : [];
	return { ...systemFields(parts), tools, messages };
}

interface SnapshotSystem {
	sections?: Rec;
	content?: string;
	tools: unknown[];
}

function extractSnapshotSystem(data: Rec): SnapshotSystem {
	const sections = isRecord(data.sections) ? data.sections : undefined;
	const content = typeof data.content === "string" && data.content.length > 0 ? data.content : undefined;
	const tools = Array.isArray(data.tools) ? data.tools : Array.isArray(data.toolsAdded) ? data.toolsAdded : [];
	return { sections, content, tools };
}

function findLatestSnapshot(entries: readonly Entry[]): SnapshotSystem | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const item = entries[i];
		const raw = item.raw as Rec;
		if (item.type === "custom" && raw.customType === "pi-extensions.context-snapshot" && isRecord(raw.data)) {
			return extractSnapshotSystem(raw.data);
		}
	}
	return undefined;
}

function findLatestSystemMessage(entries: readonly Entry[]): SnapshotSystem | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const item = entries[i];
		const raw = item.raw as Rec;
		if (item.type === "message" && isRecord(raw.message) && raw.message.role === "system") {
			return extractSnapshotSystem(raw.message);
		}
	}
	return undefined;
}

/**
 * Reconstructs a `fidelity: "context"` `ModelRequest` for `targetEntry` from its chronological
 * `parentId` ancestry (excluding `targetEntry` itself). Returns `null` when neither a
 * `pi-extensions.context-snapshot` nor a `compaction.systemMessage` nor a `system` message exists.
 */
export function reconstructContextFromAncestry(
	targetEntry: Entry,
	orderedAncestors: readonly Entry[],
	sessionId: string,
): ModelRequest | null {
	let compactionIndex = -1;
	for (let i = orderedAncestors.length - 1; i >= 0; i--) {
		if (orderedAncestors[i].type === "compaction") {
			compactionIndex = i;
			break;
		}
	}
	const compaction = compactionIndex >= 0 ? orderedAncestors[compactionIndex] : undefined;
	let kept: readonly Entry[] = [];
	let after: readonly Entry[] = orderedAncestors;
	if (compaction) {
		const firstKeptId = str((compaction.raw as Rec).firstKeptEntryId) ?? null;
		if (firstKeptId && firstKeptId !== compaction.id) {
			const keptIdx = orderedAncestors.slice(0, compactionIndex).findIndex((item) => item.id === firstKeptId);
			if (keptIdx >= 0) kept = orderedAncestors.slice(keptIdx, compactionIndex);
		}
		after = orderedAncestors.slice(compactionIndex + 1);
	}
	const activeEntries = compaction ? [compaction, ...kept, ...after] : orderedAncestors;

	const edits = new Map<string, { content: unknown } | null>();
	for (const item of activeEntries) {
		if (item.type !== "context_edit") continue;
		const raw = item.raw as Rec;
		const targetId = str(raw.targetId);
		if (!targetId) continue;
		if (raw.replacement === null) {
			edits.set(targetId, null);
		} else if (isRecord(raw.replacement) && "content" in raw.replacement) {
			edits.set(targetId, { content: raw.replacement.content });
		}
	}

	let snapshot = compaction ? findLatestSnapshot(after) : findLatestSnapshot(activeEntries);
	if (!snapshot && compaction && isRecord((compaction.raw as Rec).systemMessage)) {
		snapshot = extractSnapshotSystem((compaction.raw as Rec).systemMessage as Rec);
	}
	if (!snapshot && compaction) {
		snapshot = findLatestSnapshot(kept);
	}
	if (!snapshot) {
		snapshot = findLatestSystemMessage(activeEntries);
	}
	if (!snapshot) return null;

	const messages: unknown[] = [];
	for (const item of activeEntries) {
		const raw = item.raw as Rec;
		if (item.type === "compaction") {
			messages.push({
				role: "compactionSummary",
				summary: str(raw.summary) ?? "",
				tokensBefore: raw.tokensBefore,
			});
			continue;
		}
		if (item.type === "branch_summary") {
			messages.push({
				role: "branchSummary",
				summary: str(raw.summary) ?? "",
				fromId: raw.fromId ?? null,
			});
			continue;
		}
		if (item.type === "message") {
			const msg = isRecord(raw.message) ? raw.message : undefined;
			if (!msg) continue;
			const role = str(msg.role);
			if (role === "system") continue;
			if (role === "bashExecution" && msg.excludeFromContext === true) continue;
			if (item.id && edits.has(item.id)) {
				const edit = edits.get(item.id);
				if (edit === null) continue;
				if (edit !== undefined) {
					const content =
						typeof edit.content === "string" && (role === "assistant" || role === "toolResult")
							? [{ type: "text", text: edit.content }]
							: edit.content;
					messages.push({ ...msg, content });
					continue;
				}
			}
			messages.push(msg);
			continue;
		}
		if (item.type === "custom_message") {
			if (item.id && edits.has(item.id)) {
				const edit = edits.get(item.id);
				if (edit === null) continue;
				if (edit !== undefined) {
					messages.push({
						role: "custom",
						customType: raw.customType,
						content: edit.content,
						display: raw.display,
						details: raw.details,
					});
					continue;
				}
			}
			messages.push({
				role: "custom",
				customType: raw.customType,
				content: raw.content,
				display: raw.display,
				details: raw.details,
			});
		}
	}

	const targetMsg = isRecord((targetEntry.raw as Rec).message) ? ((targetEntry.raw as Rec).message as Rec) : undefined;
	const api = str(targetMsg?.api);
	const model = str(targetMsg?.model);
	const at = targetEntry.timestamp ?? new Date(Number(targetMsg?.timestamp ?? 0)).toISOString();
	return {
		id: `ctx:${sessionId}:${targetEntry.seq}`,
		sessionId,
		fidelity: "context",
		...(api ? { api } : {}),
		...(model ? { model } : {}),
		at,
		complete: true,
		payload: {
			...(snapshot.sections !== undefined ? { sections: snapshot.sections } : {}),
			...(snapshot.content !== undefined ? { systemPrompt: snapshot.content } : {}),
			tools: snapshot.tools,
			messages,
		},
	};
}

// Detection ------------------------------------------------------------------------------------

export function detectShape(payload: unknown, _hints: { fidelity?: string; api?: string } = {}): PayloadShape {
	if (!isRecord(payload)) return "generic";
	return Array.isArray(payload.messages) ? "pi-context" : "generic";
}

const CONTEXT_FIELDS = new Set(["messages", "systemPrompt", "sections", "tools"]);

export function normalizeRequest(payload: unknown, hints: { fidelity?: string; api?: string } = {}): NormalRequest {
	const shape = detectShape(payload, hints);
	if (shape === "generic" || !isRecord(payload))
		return { shape: "generic", system: null, systemMissing: [], tools: [], messages: [], settings: {} };
	const parts = normalizePiContext(payload);
	const settings: Rec = {};
	for (const [key, value] of Object.entries(payload)) {
		if (CONTEXT_FIELDS.has(key)) continue;
		settings[key] = value;
	}
	return { shape, ...parts, settings };
}

const isCachePoint = (block: unknown) => isRecord(block) && Object.keys(block).length === 1 && "cachePoint" in block;

/**
 * A message without prompt-caching markers. Providers mark only the last user message, so the same
 * message differs between consecutive requests: Anthropic adds `cache_control`, turning string
 * content into a single text block to hold it, and Bedrock appends a `cachePoint` content element.
 */
function comparable(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(comparable);
	if (!isRecord(value)) return value;
	const out: Rec = {};
	for (const [key, item] of Object.entries(value)) if (key !== "cache_control") out[key] = comparable(item);
	if (Array.isArray(out.content)) out.content = out.content.filter((block) => !isCachePoint(block));
	if (Array.isArray(out.content) && out.content.length === 1) {
		const [block] = out.content;
		if (isRecord(block) && block.type === "text" && typeof block.text === "string" && Object.keys(block).length === 2)
			out.content = block.text;
	}
	return out;
}

/**
 * Indices of messages that are new since `previous`: everything after the longest common prefix.
 * Returns undefined when there is no previous request to compare with.
 */
export function newMessageStart(current: NormalMessage[], previous: NormalMessage[] | undefined): number | undefined {
	if (!previous) return undefined;
	const same = (a: NormalMessage, b: NormalMessage) => a.raw === b.raw || stringify(comparable(a.raw)) === stringify(comparable(b.raw));
	let index = 0;
	while (index < current.length && index < previous.length && same(current[index], previous[index])) index++;
	return index;
}

export interface Section {
	title: string;
	text: string;
}

const TAG_OPEN = /^<([A-Za-z_][\w.-]*)(\s[^>]*)?>\s*$/;
const HEADING = /^(#{1,2})\s+(.+?)\s*#*\s*$/;

/**
 * Splits a system prompt into known sections: top-level `<tag>…</tag>` blocks and `#`/`##`
 * headings. Text before the first section becomes an untitled lead.
 */
export function systemSections(text: string): Section[] {
	const lines = text.split("\n");
	const sections: Section[] = [];
	let current: { title: string; lines: string[] } = { title: "", lines: [] };
	const flush = () => {
		const body = current.lines.join("\n").trim();
		if (body || current.title) sections.push({ title: current.title, text: body });
	};
	let fence = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.trimStart().startsWith("```")) fence = !fence;
		if (fence) {
			current.lines.push(line);
			continue;
		}
		const tag = TAG_OPEN.exec(line);
		if (tag) {
			const close = lines.findIndex((candidate, j) => j > i && candidate.trim() === `</${tag[1]}>`);
			if (close > i) {
				flush();
				const attrs = tag[2]?.trim();
				sections.push({
					title: attrs ? `${tag[1]} ${attrs}` : tag[1],
					text: lines
						.slice(i + 1, close)
						.join("\n")
						.trim(),
				});
				current = { title: "", lines: [] };
				i = close;
				continue;
			}
		}
		const heading = HEADING.exec(line);
		if (heading) {
			flush();
			current = { title: heading[2], lines: [] };
			continue;
		}
		current.lines.push(line);
	}
	flush();
	return sections;
}
