import { Check, ChevronDown, ChevronRight, Copy, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CodeBlock } from "../../../components/code";
import { UI_ICON_STROKE } from "../../../components/icons";
import { Markdown } from "../../../components/Markdown";
import { cx } from "../../../components/ui";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "../../../components/ui-shadcn/dialog";
import { sectionsToSystemText, systemSections } from "../../../context/payload";
import { useCopyFeedback } from "../../../lib/clipboard";
import type { AgentThreadState } from "../../client";
import type {
	AgentContextBreakdown,
	AgentContextCategory,
	AgentContextDetailsResult,
	AgentContextMessageItem,
	AgentContextSystemSection,
	AgentContextToolDefinition,
	AgentInfo,
} from "../../contract";
import type { HarnessContextUsage } from "../ComposerDock";
import { formatContextWindow } from "../modelPreferences";
import { WorkingRing } from "../status";
import { fmtTok, type AgentTelemetrySnapshot } from "./types";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true } as const;
const ITEM_PREVIEW_CHARS = 4000;
const ITEM_PREVIEW_LINES = 80;

export interface ContextCategoryMeta {
	key: AgentContextCategory;
	label: string;
	shortLabel: string;
	color: string;
	opacity: number;
}

export const CONTEXT_CATEGORY_META: readonly ContextCategoryMeta[] = [
	{ key: "systemPrompt", label: "System prompt", shortLabel: "System prompt", color: "var(--color-subtle)", opacity: 0.7 },
	{ key: "toolDefinitions", label: "Tool definitions", shortLabel: "Tool definitions", color: "var(--color-yellow)", opacity: 0.95 },
	{ key: "userMessages", label: "User", shortLabel: "User", color: "var(--color-blue)", opacity: 1 },
	{ key: "assistantText", label: "Assistant", shortLabel: "Assistant", color: "var(--color-ink)", opacity: 1 },
	{ key: "toolCalls", label: "Tool calls", shortLabel: "Tool calls", color: "var(--color-hud-agent)", opacity: 0.95 },
	{ key: "toolResults", label: "Tool results", shortLabel: "Tool results", color: "var(--color-green)", opacity: 0.95 },
	{ key: "thinking", label: "Thinking", shortLabel: "Thinking", color: "var(--color-hud-think)", opacity: 1 },
] as const;

export interface ContextDetailsDialogProps {
	open: boolean;
	initialCategory: AgentContextCategory;
	onOpenChange: (open: boolean) => void;
	agent?: AgentInfo;
	thread?: AgentThreadState;
	telemetry?: AgentTelemetrySnapshot;
	contextUsage?: HarnessContextUsage;
	connected?: boolean;
	onReadContextDetails?: (category: AgentContextCategory) => Promise<AgentContextDetailsResult>;
}

type ToolSortMode = "tokens" | "name" | "order";
type SystemViewMode = "sections" | "markdown" | "raw";
type ContentRenderMode = "rendered" | "raw";
type MessageCategory = Exclude<AgentContextCategory, "systemPrompt" | "toolDefinitions">;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function estTokensApprox(text: string): number {
	return text.length > 0 ? Math.max(1, Math.round(text.length / 4)) : 0;
}

function formatJsonPretty(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "";
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return content === undefined || content === null ? "" : formatJsonPretty(content);
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === "string") {
			if (block) parts.push(block);
			continue;
		}
		if (!isRecord(block)) continue;
		if (block.type === "image") {
			parts.push(`[image: ${typeof block.mimeType === "string" && block.mimeType ? block.mimeType : "image"}]`);
		} else if (typeof block.text === "string" && block.text) {
			parts.push(block.text);
		} else if (typeof block.thinking === "string" && block.thinking) {
			parts.push(block.thinking);
		}
	}
	return parts.join("\n");
}

function isUnsupportedContextDetailsError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const code = (err as { code?: unknown }).code;
	if (code === "unsupported" || code === "unknown_type" || code === "invalid_message" || code === "not_implemented") return true;
	const msg = err instanceof Error ? err.message : String(err);
	return /unknown(?:\s+request|\s+message)?\s+type|unsupported|agent\.context_details/i.test(msg);
}

/**
 * Client-side fallback reconstructing active context details from loaded `thread.entries`
 * when connected to an older `pika-node` daemon or when offline.
 */
export function buildLocalContextDetailsFallback(opts: {
	agent?: AgentInfo;
	thread?: AgentThreadState;
	telemetry?: AgentTelemetrySnapshot;
	contextUsage?: HarnessContextUsage;
	category: AgentContextCategory;
}): AgentContextDetailsResult {
	const rawEntries = opts.thread?.entries ?? [];
	const loaded = opts.thread?.loadedEntries ?? {};
	const parsedEntries: Record<string, unknown>[] = [];
	for (const entry of rawEntries) {
		if ("oversized" in entry && entry.oversized) {
			const rawLoaded = loaded[entry.id];
			if (rawLoaded) {
				try {
					const parsed = JSON.parse(rawLoaded);
					if (isRecord(parsed)) parsedEntries.push(parsed);
				} catch {
					/* ignore */
				}
			}
			continue;
		}
		if (isRecord(entry)) parsedEntries.push(entry);
	}

	let compactionIdx = -1;
	for (let i = parsedEntries.length - 1; i >= 0; i--) {
		if (parsedEntries[i]?.type === "compaction") {
			compactionIdx = i;
			break;
		}
	}
	let activeEntries = parsedEntries;
	if (compactionIdx >= 0) {
		const comp = parsedEntries[compactionIdx]!;
		const firstKeptId = typeof comp.firstKeptEntryId === "string" && comp.firstKeptEntryId ? comp.firstKeptEntryId : undefined;
		let kept: Record<string, unknown>[] = [];
		if (firstKeptId && firstKeptId !== comp.id) {
			const keptIdx = parsedEntries.slice(0, compactionIdx).findIndex((e) => e.id === firstKeptId);
			if (keptIdx >= 0) kept = parsedEntries.slice(keptIdx, compactionIdx);
		}
		activeEntries = [comp, ...kept, ...parsedEntries.slice(compactionIdx + 1)];
	}

	let sysText = "";
	let sysSections: AgentContextSystemSection[] | undefined;
	const tools: AgentContextToolDefinition[] = [];
	for (let i = activeEntries.length - 1; i >= 0; i--) {
		const entry = activeEntries[i]!;
		if (entry.type === "custom" && entry.customType === "pi-extensions.context-snapshot" && isRecord(entry.data)) {
			const sectionsRec = isRecord(entry.data.sections) ? entry.data.sections : undefined;
			const content = typeof entry.data.content === "string" ? entry.data.content : undefined;
			if (sectionsRec) {
				sysText = [content, sectionsToSystemText(sectionsRec)].filter(Boolean).join("\n\n");
				const secs: AgentContextSystemSection[] = [];
				if (content) secs.push({ title: "preamble", text: content, tokens: estTokensApprox(content) });
				for (const [k, v] of Object.entries(sectionsRec)) {
					if (typeof v === "string" && v.length > 0) secs.push({ title: k, text: v, tokens: estTokensApprox(v) });
				}
				if (secs.length > 0) sysSections = secs;
			} else if (content) {
				sysText = content;
			}
			const rawTools = Array.isArray(entry.data.tools) ? entry.data.tools : Array.isArray(entry.data.toolsAdded) ? entry.data.toolsAdded : [];
			for (const raw of rawTools) {
				if (!isRecord(raw)) continue;
				const fn = isRecord(raw.function) ? raw.function : raw;
				const name = typeof fn.name === "string" ? fn.name : undefined;
				if (!name) continue;
				const description = typeof fn.description === "string" ? fn.description : undefined;
				const parameters = fn.parameters ?? fn.inputSchema;
				const paramText = parameters !== undefined ? formatJsonPretty(parameters) : "";
				tools.push({
					name,
					...(description ? { description } : {}),
					...(parameters !== undefined ? { parameters } : {}),
					tokens: Math.max(1, Math.round((48 + name.length + (description?.length ?? 0) + paramText.length) / 4)),
				});
			}
			break;
		}
		if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "system") {
			const msg = entry.message;
			const sectionsRec = isRecord(msg.sections) ? msg.sections : undefined;
			const content = extractTextFromContent(msg.content);
			sysText = [content, sectionsRec ? sectionsToSystemText(sectionsRec) : null].filter(Boolean).join("\n\n");
			break;
		}
	}

	const itemsByCategory: Record<MessageCategory, AgentContextMessageItem[]> = {
		userMessages: [],
		assistantText: [],
		toolCalls: [],
		toolResults: [],
		thinking: [],
	};
	for (const entry of activeEntries) {
		if (entry.type === "compaction") {
			const text = typeof entry.summary === "string" ? entry.summary : "";
			if (text) {
				itemsByCategory.userMessages.push({
					index: itemsByCategory.userMessages.length + 1,
					role: "compactionSummary",
					label: "Compaction summary",
					text,
					chars: text.length,
					tokens: estTokensApprox(text),
				});
			}
			continue;
		}
		if (entry.type === "branch_summary") {
			const text = typeof entry.summary === "string" ? entry.summary : "";
			if (text) {
				itemsByCategory.userMessages.push({
					index: itemsByCategory.userMessages.length + 1,
					role: "branchSummary",
					label: "Branch summary",
					text,
					chars: text.length,
					tokens: estTokensApprox(text),
				});
			}
			continue;
		}
		if (entry.type === "custom_message") {
			const text = extractTextFromContent(entry.content);
			if (text) {
				itemsByCategory.userMessages.push({
					index: itemsByCategory.userMessages.length + 1,
					role: "custom",
					label: typeof entry.customType === "string" && entry.customType ? entry.customType : "Custom",
					text,
					chars: text.length,
					tokens: estTokensApprox(text),
				});
			}
			continue;
		}
		if (entry.type !== "message" || !isRecord(entry.message)) continue;
		const msg = entry.message;
		const role = typeof msg.role === "string" ? msg.role : "unknown";
		if (role === "user") {
			const text = extractTextFromContent(msg.content);
			if (text) {
				itemsByCategory.userMessages.push({
					index: itemsByCategory.userMessages.length + 1,
					role,
					label: "User",
					text,
					chars: text.length,
					tokens: estTokensApprox(text),
				});
			}
		} else if (role === "toolResult") {
			const text = extractTextFromContent(msg.content);
			itemsByCategory.toolResults.push({
				index: itemsByCategory.toolResults.length + 1,
				role,
				...(typeof msg.toolName === "string" ? { toolName: msg.toolName } : {}),
				...(typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
				...(msg.isError === true ? { isError: true } : {}),
				text,
				chars: text.length,
				tokens: estTokensApprox(text),
			});
		} else if (role === "bashExecution" && msg.excludeFromContext !== true) {
			const cmd = typeof msg.command === "string" ? msg.command : "";
			const out = typeof msg.output === "string" ? msg.output : "";
			const cmdText = cmd ? formatJsonPretty({ command: cmd }) : "";
			const outText = out || extractTextFromContent(msg.content);
			itemsByCategory.toolResults.push({
				index: itemsByCategory.toolResults.length + 1,
				role,
				toolName: "bash",
				text: outText,
				chars: outText.length,
				tokens: estTokensApprox(outText),
				...(cmdText
					? {
							pairedText: cmdText,
							pairedChars: cmdText.length,
							pairedTokens: estTokensApprox(cmd),
						}
					: {}),
			});
		} else if (role === "assistant") {
			if (typeof msg.content === "string" && msg.content) {
				itemsByCategory.assistantText.push({
					index: itemsByCategory.assistantText.length + 1,
					role: "assistant",
					label: "Assistant",
					text: msg.content,
					chars: msg.content.length,
					tokens: estTokensApprox(msg.content),
				});
			} else if (Array.isArray(msg.content)) {
				const textParts: string[] = [];
				for (const block of msg.content) {
					if (!isRecord(block)) continue;
					if (block.type === "thinking") {
						const raw = typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : "";
						const redacted = block.redacted === true;
						const text = raw || (redacted ? "[redacted thinking block]" : "");
						if (text) {
							itemsByCategory.thinking.push({
								index: itemsByCategory.thinking.length + 1,
								role: "assistant",
								label: redacted ? "Thinking (redacted)" : "Thinking",
								text,
								chars: raw.length,
								tokens: estTokensApprox(raw),
							});
						}
					} else if (block.type === "toolCall") {
						const toolName = typeof block.name === "string" ? block.name : "tool";
						const text = formatJsonPretty(block.arguments ?? {});
						itemsByCategory.toolCalls.push({
							index: itemsByCategory.toolCalls.length + 1,
							role: "assistant",
							toolName,
							...(typeof block.id === "string" ? { toolCallId: block.id } : {}),
							text,
							chars: text.length,
							tokens: Math.max(1, Math.round((32 + toolName.length + text.length) / 4)),
						});
					} else if (typeof block.text === "string" && block.text) {
						textParts.push(block.text);
					}
				}
				const joined = textParts.join("\n");
				if (joined) {
					itemsByCategory.assistantText.push({
						index: itemsByCategory.assistantText.length + 1,
						role: "assistant",
						label: "Assistant",
						text: joined,
						chars: joined.length,
						tokens: estTokensApprox(joined),
					});
				}
			}
		}
	}

	// Pair toolCalls <-> toolResults by `toolCallId` in local fallback too.
	const localCallsById = new Map<string, AgentContextMessageItem>();
	for (const call of itemsByCategory.toolCalls) {
		if (call.toolCallId) localCallsById.set(call.toolCallId, call);
	}
	const localResultsById = new Map<string, AgentContextMessageItem>();
	for (const res of itemsByCategory.toolResults) {
		if (res.toolCallId) localResultsById.set(res.toolCallId, res);
	}
	for (const call of itemsByCategory.toolCalls) {
		const res = call.toolCallId ? localResultsById.get(call.toolCallId) : undefined;
		if (!res) continue;
		call.pairedText = res.text;
		call.pairedChars = res.chars;
		call.pairedTokens = res.tokens;
		if (res.isError) call.pairedIsError = true;
	}
	for (const res of itemsByCategory.toolResults) {
		const call = res.toolCallId ? localCallsById.get(res.toolCallId) : undefined;
		if (!call) continue;
		if (!res.toolName && call.toolName) res.toolName = call.toolName;
		res.pairedText = call.text;
		res.pairedChars = call.chars;
		res.pairedTokens = call.tokens;
	}

	const fallbackBreakdown: AgentContextBreakdown = opts.telemetry?.contextBreakdown ?? {
		window: opts.contextUsage?.contextWindow ?? 0,
		systemPrompt: estTokensApprox(sysText),
		toolDefinitions: tools.reduce((sum, t) => sum + t.tokens, 0),
		userMessages: itemsByCategory.userMessages.reduce((sum, i) => sum + i.tokens, 0),
		assistantText: itemsByCategory.assistantText.reduce((sum, i) => sum + i.tokens, 0),
		toolCalls: itemsByCategory.toolCalls.reduce((sum, i) => sum + i.tokens, 0),
		toolResults: itemsByCategory.toolResults.reduce((sum, i) => sum + i.tokens, 0),
		thinking: itemsByCategory.thinking.reduce((sum, i) => sum + i.tokens, 0),
	};

	const base: AgentContextDetailsResult = {
		agentId: opts.agent?.agentId ?? "local",
		sessionId: opts.agent?.sessionId ?? "local",
		source: "snapshot",
		category: opts.category,
		...(opts.agent?.provider ? { provider: opts.agent.provider } : {}),
		...(opts.agent?.model ? { model: opts.agent.model } : {}),
		window: fallbackBreakdown.window,
		breakdown: fallbackBreakdown,
	};
	if (opts.category === "systemPrompt") {
		return {
			...base,
			systemPrompt: {
				text: sysText,
				chars: sysText.length,
				tokens: fallbackBreakdown.systemPrompt,
				...(sysSections ? { sections: sysSections } : {}),
			},
		};
	}
	if (opts.category === "toolDefinitions") {
		return {
			...base,
			toolDefinitions: { count: tools.length, tokens: fallbackBreakdown.toolDefinitions, tools },
		};
	}
	const entries = itemsByCategory[opts.category];
	return {
		...base,
		items: {
			category: opts.category,
			totalCount: entries.length,
			tokens: fallbackBreakdown[opts.category],
			entries,
		},
	};
}

interface ParsedSchemaProp {
	name: string;
	typeLabel: string;
	required: boolean;
	description?: string;
	enumValues?: readonly unknown[];
}

function parseToolParameters(parameters: unknown): ParsedSchemaProp[] | null {
	if (!isRecord(parameters) || !isRecord(parameters.properties)) return null;
	const reqSet = new Set(Array.isArray(parameters.required) ? parameters.required.filter((v): v is string => typeof v === "string") : []);
	const props: ParsedSchemaProp[] = [];
	for (const [name, rawDef] of Object.entries(parameters.properties)) {
		if (!isRecord(rawDef)) continue;
		let typeLabel = "any";
		if (typeof rawDef.type === "string") {
			typeLabel = rawDef.type;
			if (rawDef.type === "array" && isRecord(rawDef.items) && typeof rawDef.items.type === "string") {
				typeLabel = `${rawDef.items.type}[]`;
			}
		} else if (Array.isArray(rawDef.type)) {
			typeLabel = rawDef.type.join(" | ");
		} else if (Array.isArray(rawDef.anyOf)) {
			const types = rawDef.anyOf
				.map((item) => (isRecord(item) && typeof item.type === "string" ? item.type : isRecord(item) && item.const !== undefined ? JSON.stringify(item.const) : undefined))
				.filter((t): t is string => Boolean(t));
			if (types.length > 0) typeLabel = types.join(" | ");
		} else if (rawDef.const !== undefined) {
			typeLabel = JSON.stringify(rawDef.const);
		}
		props.push({
			name,
			typeLabel,
			required: reqSet.has(name),
			...(typeof rawDef.description === "string" && rawDef.description ? { description: rawDef.description } : {}),
			...(Array.isArray(rawDef.enum) ? { enumValues: rawDef.enum } : {}),
		});
	}
	return props;
}

function CopyIconButton({ text, label = "Copy", compact = false }: { text: string; label?: string; compact?: boolean }) {
	const { copied, copy } = useCopyFeedback();
	return (
		<button
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				copy(text);
			}}
			aria-label={copied ? "Copied" : label}
			title={copied ? "Copied" : label}
			className={cx(
				"inline-flex shrink-0 items-center gap-1 rounded-[5px] text-[11px] font-medium transition-colors duration-[120ms] outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
				compact ? "h-[22px] px-1.5 text-subtle hover:bg-hover hover:text-ink" : "h-[26px] px-2 text-muted hover:bg-hover hover:text-ink",
			)}
		>
			{copied ? <Check size={12} {...ICON} className="text-green" /> : <Copy size={12} {...ICON} />}
			{!compact && <span>{copied ? "Copied" : label}</span>}
		</button>
	);
}

function closeDanglingFence(text: string): string {
	let fenceOpen = false;
	for (const line of text.split("\n")) {
		if (/^\s*```/.test(line)) fenceOpen = !fenceOpen;
	}
	return fenceOpen ? `${text}\n\`\`\`` : text;
}

const STANDALONE_OPEN_TAG_RE = /^\s*<([A-Za-z_][\w.-]*)(\s[^>]*)?>\s*$/;
const STANDALONE_CLOSE_TAG_RE = /^\s*<\/([A-Za-z_][\w.-]*)>\s*$/;

function unescapeXmlEntities(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

/** Strips a single matching outer `<tag>...</tag>` wrapper when it spans the entire block. */
function unwrapSingleOuterXmlTag(text: string): string {
	const trimmed = text.trim();
	const lines = trimmed.split("\n");
	if (lines.length < 2) return trimmed;
	const openMatch = STANDALONE_OPEN_TAG_RE.exec(lines[0]!);
	const closeMatch = STANDALONE_CLOSE_TAG_RE.exec(lines[lines.length - 1]!);
	if (!openMatch || !closeMatch || openMatch[1] !== closeMatch[1]) return trimmed;
	const tagName = openMatch[1]!;
	// Verify the opening tag doesn't close before the final line (avoid unwrapping `<x>1</x>\n<x>2</x>`).
	let depth = 0;
	let inFence = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const om = STANDALONE_OPEN_TAG_RE.exec(line);
		if (om && om[1] === tagName) {
			depth++;
		} else {
			const cm = STANDALONE_CLOSE_TAG_RE.exec(line);
			if (cm && cm[1] === tagName) {
				depth--;
				if (depth === 0 && i < lines.length - 1) return trimmed;
			}
		}
	}
	return depth === 0 ? lines.slice(1, -1).join("\n").trim() : trimmed;
}

function formatSkillXmlBlocks(body: string): string {
	const skillRe = /<skill>\s*([\s\S]*?)\s*<\/skill>/g;
	const items: string[] = [];
	let match: RegExpExecArray | null;
	while ((match = skillRe.exec(body)) !== null) {
		const inner = match[1]!;
		const pick = (tag: string) => {
			const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(inner);
			return m ? unescapeXmlEntities(m[1]!.trim()) : "";
		};
		const name = pick("name");
		const desc = pick("description");
		const loc = pick("location");
		if (!name && !desc && !loc) continue;
		const head = name ? `**${name}**${desc ? ` — ${desc}` : ""}` : desc;
		items.push(loc ? `- ${head}\n  \`${loc}\`` : `- ${head}`);
	}
	return items.length > 0 ? items.join("\n") : body;
}

/**
 * Prepares LLM prompt text for CommonMark `<Markdown>` rendering without altering Raw/Copy output:
 * - Unwraps a single outer `<section>...</section>` wrapper (which CommonMark otherwise treats as a raw HTML block,
 *   suppressing all Markdown lists/headings inside and collapsing newlines into a single wall of text).
 * - Formats `<available_skills><skill>...</skill></available_skills>` entries into readable Markdown lists.
 * - Converts remaining standalone XML wrapper tags (`<tag>` / `</tag>` outside fenced code blocks) into
 *   clean Markdown subheadings + blank-line boundaries so inner Markdown renders cleanly.
 */
export function preparePromptMarkdown(text: string, opts: { unwrapOuterTag?: boolean; headingLevel?: "##" | "###" } = {}): string {
	let source = opts.unwrapOuterTag ? unwrapSingleOuterXmlTag(text) : text;
	const heading = opts.headingLevel ?? "###";

	// Format `<available_skills>...</available_skills>` blocks outside code fences into crisp bullet lists.
	const lines = source.split("\n");
	const out: string[] = [];
	let inFence = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			out.push(line);
			continue;
		}
		if (inFence) {
			out.push(line);
			continue;
		}
		const openMatch = STANDALONE_OPEN_TAG_RE.exec(line);
		if (openMatch) {
			const tagName = openMatch[1]!;
			const attrs = openMatch[2]?.trim();
			// Look ahead for a matching closing tag outside code fences.
			let closeIdx = -1;
			let depth = 1;
			let scanFence = false;
			for (let j = i + 1; j < lines.length; j++) {
				const cand = lines[j]!;
				if (/^\s*```/.test(cand)) {
					scanFence = !scanFence;
					continue;
				}
				if (scanFence) continue;
				const om = STANDALONE_OPEN_TAG_RE.exec(cand);
				if (om && om[1] === tagName) depth++;
				else {
					const cm = STANDALONE_CLOSE_TAG_RE.exec(cand);
					if (cm && cm[1] === tagName) {
						depth--;
						if (depth === 0) {
							closeIdx = j;
							break;
						}
					}
				}
			}
			if (closeIdx > i) {
				const inner = lines.slice(i + 1, closeIdx).join("\n").trim();
				if (tagName === "available_skills" && inner.includes("<skill>")) {
					out.push("", `${heading} ${tagName}`, "", formatSkillXmlBlocks(inner), "");
				} else {
					const title = attrs ? `${tagName} ${attrs}` : tagName;
					const renderedInner = preparePromptMarkdown(inner, { unwrapOuterTag: false, headingLevel: "###" });
					out.push("", `${heading} ${title}`, "", renderedInner, "");
				}
				i = closeIdx;
				continue;
			}
		}
		if (STANDALONE_CLOSE_TAG_RE.test(line)) {
			out.push("");
			continue;
		}
		out.push(line);
	}
	source = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	return source;
}

function ExpandableContent({
	text,
	mode = "raw",
	compact = false,
	unwrapOuterTag = false,
	headingLevel,
}: {
	text: string;
	mode?: "markdown" | "json" | "raw";
	compact?: boolean;
	unwrapOuterTag?: boolean;
	headingLevel?: "##" | "###";
}) {
	const [expanded, setExpanded] = useState(false);
	const prepared = useMemo(
		() => (mode === "markdown" ? preparePromptMarkdown(text, { unwrapOuterTag, ...(headingLevel ? { headingLevel } : {}) }) : text),
		[headingLevel, mode, text, unwrapOuterTag],
	);
	const lines = useMemo(() => prepared.split("\n"), [prepared]);
	const isLong = prepared.length > ITEM_PREVIEW_CHARS || lines.length > ITEM_PREVIEW_LINES;
	const display = useMemo(() => {
		if (!isLong || expanded) return prepared;
		const sliced = lines.slice(0, ITEM_PREVIEW_LINES).join("\n").slice(0, ITEM_PREVIEW_CHARS);
		return mode === "markdown" ? closeDanglingFence(`${sliced}…`) : `${sliced}…`;
	}, [expanded, isLong, lines, mode, prepared]);

	if (!text) {
		return <span className="text-[12px] text-subtle italic">(empty)</span>;
	}

	return (
		<div>
			{mode === "markdown" ? (
				<Markdown
					text={display}
					className={cx("select-text [overflow-wrap:anywhere] text-ink", compact ? "text-[12px] leading-[1.55]" : "text-[13px] leading-[1.6]")}
				/>
			) : mode === "json" ? (
				<CodeBlock code={display} language="json" maxHeight="22rem" wrap />
			) : (
				<pre className="whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[12px] leading-[1.55] text-ink/90 select-text">
					{display}
				</pre>
			)}
			{isLong && (
				<button
					type="button"
					onClick={() => setExpanded((v) => !v)}
					className="mt-2 inline-flex items-center rounded-[4px] bg-soft px-2 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
				>
					{expanded ? "Show less" : `Show all ${prepared.length.toLocaleString("en-US")} chars`}
				</button>
			)}
		</div>
	);
}

function ToolDefinitionCard({
	tool,
	totalToolTokens,
	open,
	onToggle,
}: {
	tool: AgentContextToolDefinition;
	totalToolTokens: number;
	open: boolean;
	onToggle: () => void;
}) {
	const [showRawSchema, setShowRawSchema] = useState(false);
	const sharePct = totalToolTokens > 0 ? Math.round((tool.tokens / totalToolTokens) * 100) : 0;
	const parsedProps = useMemo(() => parseToolParameters(tool.parameters), [tool.parameters]);
	const rawSchemaText = useMemo(() => (tool.parameters !== undefined ? formatJsonPretty(tool.parameters) : ""), [tool.parameters]);
	const fullCopyPayload = useMemo(
		() =>
			formatJsonPretty({
				name: tool.name,
				...(tool.description ? { description: tool.description } : {}),
				...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
			}),
		[tool],
	);

	return (
		<div className="overflow-hidden rounded-[8px] border border-line bg-float" data-ctx-tool-card={tool.name}>
			<div
				role="button"
				tabIndex={0}
				aria-expanded={open}
				onClick={onToggle}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						onToggle();
					}
				}}
				className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-hover/60 outline-none focus-visible:bg-hover"
			>
				{open ? <ChevronDown size={13} {...ICON} className="shrink-0 text-subtle" /> : <ChevronRight size={13} {...ICON} className="shrink-0 text-subtle" />}
				<span className="shrink-0 font-mono text-[12px] font-semibold text-ink">{tool.name}</span>
				{!open && tool.description && <span className="min-w-0 flex-1 truncate text-[12px] text-subtle">{tool.description.replace(/\s+/g, " ")}</span>}
				{open && <span className="min-w-0 flex-1" />}
				<span className="hidden h-[4px] w-14 shrink-0 overflow-hidden rounded-[2px] bg-soft sm:inline-flex" aria-hidden="true">
					<span className="h-full rounded-[2px] bg-yellow/80" style={{ width: `${Math.max(4, Math.min(100, sharePct))}%` }} />
				</span>
				<span className="shrink-0 font-mono text-[11px] font-medium text-ink tnum">{fmtTok(tool.tokens)}</span>
				<span className="w-8 shrink-0 text-right font-mono text-[11px] text-subtle tnum">{tool.tokens > 0 && sharePct === 0 ? "<1%" : `${sharePct}%`}</span>
				<CopyIconButton text={fullCopyPayload} label={`Copy ${tool.name} definition`} compact />
			</div>

			{open && (
				<div className="space-y-3 border-t border-line bg-page/60 px-3.5 py-3">
					{tool.description ? (
						<ExpandableContent text={tool.description} mode="markdown" compact />
					) : (
						<div className="text-[12px] text-subtle italic">No description provided.</div>
					)}

					{tool.parameters !== undefined ? (
						<div className="space-y-2">
							<div className="flex items-center justify-between gap-2">
								<span className="text-[11px] font-medium tracking-[0.02em] text-subtle uppercase">
									Parameters{parsedProps ? ` (${parsedProps.length})` : ""}
								</span>
								{parsedProps && parsedProps.length > 0 && (
									<button
										type="button"
										onClick={() => setShowRawSchema((v) => !v)}
										className="rounded-[4px] bg-soft px-2 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
									>
										{showRawSchema ? "Structured" : "Raw JSON"}
									</button>
								)}
							</div>

							{!showRawSchema && parsedProps && parsedProps.length > 0 ? (
								<div className="divide-y divide-line rounded-[6px] border border-line bg-float">
									{parsedProps.map((prop) => (
										<div key={prop.name} className="flex flex-col gap-0.5 px-2.5 py-2 text-[12px]">
											<div className="flex flex-wrap items-center gap-1.5">
												<span className="font-mono font-medium text-ink">{prop.name}</span>
												<span className="rounded-[4px] bg-soft px-1.5 py-0.5 font-mono text-[11px] text-muted">{prop.typeLabel}</span>
												{prop.required && (
													<span className="rounded-[4px] bg-yellow-soft px-1.5 py-0.5 text-[11px] font-medium text-yellow">required</span>
												)}
											</div>
											{prop.description && <Markdown text={prop.description} className="text-[12px] leading-[1.45] text-muted select-text" />}
											{prop.enumValues && prop.enumValues.length > 0 && (
												<div className="mt-0.5 flex flex-wrap items-center gap-1 font-mono text-[11px] text-subtle">
													<span>enum:</span>
													{prop.enumValues.slice(0, 12).map((val, idx) => (
														<span key={idx} className="rounded-[4px] bg-soft px-1.5 py-0.5 text-ink/85">
															{JSON.stringify(val)}
														</span>
													))}
													{prop.enumValues.length > 12 && <span>+{prop.enumValues.length - 12} more</span>}
												</div>
											)}
										</div>
									))}
								</div>
							) : (
								<ExpandableContent text={rawSchemaText} mode="json" />
							)}
						</div>
					) : tool.truncated ? (
						<div className="rounded-[6px] bg-soft px-2.5 py-1.5 text-[11px] text-subtle">Parameter schema omitted to stay within wire frame budget.</div>
					) : null}
				</div>
			)}
		</div>
	);
}

/** Graphite Flat Compact modal inspecting the live or snapshot contents of every Context Window breakdown category. */
export function ContextDetailsDialog({
	open,
	initialCategory,
	onOpenChange,
	agent,
	thread,
	telemetry,
	contextUsage,
	connected = true,
	onReadContextDetails,
}: ContextDetailsDialogProps) {
	const [category, setCategory] = useState<AgentContextCategory>(initialCategory);
	const [cache, setCache] = useState<Partial<Record<AgentContextCategory, AgentContextDetailsResult>>>({});
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [usedLocalFallback, setUsedLocalFallback] = useState(false);
	const [search, setSearch] = useState("");
	const [systemView, setSystemView] = useState<SystemViewMode>("sections");
	const [itemRenderModes, setItemRenderModes] = useState<Partial<Record<MessageCategory, ContentRenderMode>>>({});
	const [toolSort, setToolSort] = useState<ToolSortMode>("tokens");
	const [openKeys, setOpenKeys] = useState<Record<string, boolean>>({});
	const [refreshNonce, setRefreshNonce] = useState(0);
	const [syncKey, setSyncKey] = useState("");
	const cacheRef = useRef<Partial<Record<AgentContextCategory, AgentContextDetailsResult>>>({});
	const fetchSeqRef = useRef(0);
	const agentKey = agent?.agentId ?? "";

	// Synchronously align active tab & reset stale cache on open or agent switch before effects fire.
	const nextSyncKey = open ? `${agentKey}:${initialCategory}` : "";
	if (nextSyncKey !== syncKey) {
		setSyncKey(nextSyncKey);
		if (open) {
			setCategory(initialCategory);
			setSearch("");
			setOpenKeys({});
			if (!syncKey || !syncKey.startsWith(`${agentKey}:`)) {
				setCache({});
				setError(null);
				setUsedLocalFallback(false);
			}
		} else {
			setCache({});
			setError(null);
			setUsedLocalFallback(false);
		}
	}

	useEffect(() => {
		cacheRef.current = cache;
	}, [cache]);

	const fetchCategory = useCallback(
		async (targetCat: AgentContextCategory, force = false) => {
			if (!open) return;
			if (!force && cacheRef.current[targetCat]) return;
			const seq = ++fetchSeqRef.current;
			setError(null);
			if (!onReadContextDetails || !connected) {
				const local = buildLocalContextDetailsFallback({ agent, thread, telemetry, contextUsage, category: targetCat });
				setUsedLocalFallback(true);
				cacheRef.current = { ...cacheRef.current, [targetCat]: local };
				setCache((prev) => ({ ...prev, [targetCat]: local }));
				return;
			}
			setLoading(true);
			try {
				const res = await onReadContextDetails(targetCat);
				if (fetchSeqRef.current !== seq) return;
				setUsedLocalFallback(false);
				cacheRef.current = { ...cacheRef.current, [targetCat]: res };
				setCache((prev) => ({ ...prev, [targetCat]: res }));
			} catch (err) {
				if (fetchSeqRef.current !== seq) return;
				if (isUnsupportedContextDetailsError(err)) {
					const local = buildLocalContextDetailsFallback({ agent, thread, telemetry, contextUsage, category: targetCat });
					setUsedLocalFallback(true);
					cacheRef.current = { ...cacheRef.current, [targetCat]: local };
					setCache((prev) => ({ ...prev, [targetCat]: local }));
				} else {
					setError(err instanceof Error ? err.message : String(err));
				}
			} finally {
				if (fetchSeqRef.current === seq) setLoading(false);
			}
		},
		[agent, connected, contextUsage, onReadContextDetails, open, telemetry, thread],
	);

	const lastRefreshRef = useRef(0);
	useEffect(() => {
		if (!open) {
			cacheRef.current = {};
			return;
		}
		const force = refreshNonce !== lastRefreshRef.current;
		lastRefreshRef.current = refreshNonce;
		if (force) cacheRef.current = {};
		void fetchCategory(category, force);
	}, [open, category, refreshNonce, fetchCategory]);

	const activeData = cache[category];
	const anyCached = activeData ?? Object.values(cache).find((v): v is AgentContextDetailsResult => Boolean(v));
	const breakdown: AgentContextBreakdown | undefined = activeData?.breakdown ?? anyCached?.breakdown ?? telemetry?.contextBreakdown;
	const contextWindow = breakdown?.window || contextUsage?.contextWindow || 0;

	const totalUsed = useMemo(() => {
		if (!breakdown) return contextUsage?.tokens ?? 0;
		return (
			breakdown.systemPrompt +
			breakdown.toolDefinitions +
			breakdown.userMessages +
			breakdown.assistantText +
			breakdown.toolCalls +
			breakdown.toolResults +
			breakdown.thinking
		);
	}, [breakdown, contextUsage?.tokens]);

	const pct = contextWindow > 0 ? Math.max(0, Math.min(100, Math.round((totalUsed / contextWindow) * 100))) : contextUsage?.percent ?? 0;
	const remaining = Math.max(0, contextWindow - totalUsed);

	const segments = useMemo(() => {
		if (!breakdown || contextWindow <= 0) return [];
		const denom = Math.max(contextWindow, totalUsed);
		return CONTEXT_CATEGORY_META.map((m) => {
			const val = breakdown[m.key];
			return { ...m, val, width: val > 0 ? Math.max(1.2, (val / denom) * 100) : 0 };
		}).filter((s) => s.width > 0);
	}, [breakdown, contextWindow, totalUsed]);

	const query = search.trim().toLowerCase();

	// Parsed system prompt sections (preferring explicit sections from snapshot, else `systemSections(text)`).
	const parsedSystemSections = useMemo((): AgentContextSystemSection[] => {
		const sp = activeData?.systemPrompt;
		if (!sp) return [];
		if (sp.sections && sp.sections.length > 0) return sp.sections;
		if (!sp.text) return [];
		const parsed = systemSections(sp.text);
		return parsed.map((sec, i) => ({
			title: sec.title || (i === 0 ? "Overview" : `Section ${i + 1}`),
			text: sec.text,
			tokens: estTokensApprox(sec.text),
		}));
	}, [activeData?.systemPrompt]);

	const filteredSections = useMemo(() => {
		if (!query) return parsedSystemSections;
		return parsedSystemSections.filter((s) => s.title.toLowerCase().includes(query) || s.text.toLowerCase().includes(query));
	}, [parsedSystemSections, query]);

	const sortedFilteredTools = useMemo(() => {
		const list = activeData?.toolDefinitions?.tools ?? [];
		const filtered = query
			? list.filter((t) => t.name.toLowerCase().includes(query) || (t.description ?? "").toLowerCase().includes(query))
			: list;
		if (toolSort === "order") return filtered;
		const copy = [...filtered];
		if (toolSort === "tokens") copy.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
		else copy.sort((a, b) => a.name.localeCompare(b.name));
		return copy;
	}, [activeData?.toolDefinitions?.tools, query, toolSort]);

	const filteredMessageItems = useMemo(() => {
		const list = activeData?.items?.entries ?? [];
		if (!query) return list;
		return list.filter(
			(item) =>
				item.text.toLowerCase().includes(query) ||
				(item.pairedText ?? "").toLowerCase().includes(query) ||
				(item.toolName ?? "").toLowerCase().includes(query) ||
				(item.label ?? "").toLowerCase().includes(query) ||
				(item.toolCallId ?? "").toLowerCase().includes(query),
		);
	}, [activeData?.items?.entries, query]);

	const copyAllText = useMemo(() => {
		if (!activeData) return "";
		if (category === "systemPrompt") return activeData.systemPrompt?.text ?? "";
		if (category === "toolDefinitions") return formatJsonPretty(activeData.toolDefinitions?.tools ?? []);
		const isToolTab = category === "toolCalls" || category === "toolResults";
		return (activeData.items?.entries ?? [])
			.map((item) => {
				const hdr = `#${item.index} ${item.toolName ?? item.label ?? item.role}${item.isError || item.pairedIsError ? " [error]" : ""}`;
				if (isToolTab && item.pairedText !== undefined) {
					const callText = category === "toolCalls" ? item.text : item.pairedText;
					const respText = category === "toolCalls" ? item.pairedText : item.text;
					return `${hdr}\nCall:\n${callText}\n\nResponse:\n${respText}`;
				}
				return `${hdr}\n${item.text}`;
			})
			.join("\n\n---\n\n");
	}, [activeData, category]);

	const toggleKey = (key: string, defaultOpen: boolean) => {
		setOpenKeys((prev) => ({ ...prev, [key]: !(prev[key] ?? defaultOpen) }));
	};

	const setAllExpanded = (keys: readonly string[], expanded: boolean) => {
		setOpenKeys((prev) => {
			const next = { ...prev };
			for (const k of keys) next[k] = expanded;
			return next;
		});
	};

	const handleRefresh = () => {
		setCache({});
		setRefreshNonce((n) => n + 1);
	};

	const handleSelectCategory = (next: AgentContextCategory) => {
		setCategory(next);
		setSearch("");
		setOpenKeys({});
	};

	const sourceBadge = usedLocalFallback
		? { label: "Local", cls: "bg-soft text-muted", title: "Reconstructed from loaded thread entries" }
		: activeData?.source === "live"
			? { label: "Live", cls: "bg-green-soft text-green", title: "Read directly from active agent runtime" }
			: activeData?.source === "snapshot"
				? { label: "Snapshot", cls: "bg-soft text-muted", title: "Reconstructed from persisted session branch (worker hibernated)" }
				: null;

	const currentMeta = CONTEXT_CATEGORY_META.find((m) => m.key === category)!;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				data-context-details-dialog=""
				className="flex h-[min(78vh,700px)] w-[min(920px,calc(100vw-32px))] max-w-none flex-col overflow-hidden rounded-[12px] border border-menu-line bg-float p-0 shadow-float"
			>
				{/* Calm 44px Graphite header */}
				<div className="flex h-[44px] shrink-0 items-center justify-between gap-3 border-b border-line px-4">
					<div className="flex min-w-0 items-center gap-2">
						<DialogTitle className="shrink-0 text-[14px] font-semibold tracking-[-0.01em] text-ink">Context Inspector</DialogTitle>
						<DialogDescription className="sr-only">Inspect the system prompt, active tool definitions, and messages in the current context window.</DialogDescription>
						{sourceBadge && (
							<span title={sourceBadge.title} className={cx("shrink-0 rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium", sourceBadge.cls)}>
								{sourceBadge.label}
							</span>
						)}
						{contextWindow > 0 && (
							<span className="hidden truncate font-mono text-[12px] text-subtle tnum sm:inline">
								{fmtTok(totalUsed)} / {formatContextWindow(contextWindow) ?? fmtTok(contextWindow)} · {pct}%
							</span>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-1">
						{copyAllText.length > 0 && <CopyIconButton text={copyAllText} label="Copy" />}
						<button
							type="button"
							onClick={handleRefresh}
							disabled={loading}
							aria-label="Refresh context details"
							title="Refresh"
							className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
						>
							<RefreshCw size={13} {...ICON} className={cx(loading && "animate-spin")} />
						</button>
						<DialogClose
							aria-label="Close context inspector"
							className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink"
						>
							<X size={14} {...ICON} />
						</DialogClose>
					</div>
				</div>

				{/* Interactive proportional context map strip */}
				{segments.length > 0 && (
					<div className="flex h-[5px] w-full shrink-0 gap-px bg-soft" aria-hidden="true">
						{segments.map((seg) => (
							<button
								key={seg.key}
								type="button"
								tabIndex={-1}
								title={`${seg.label}: ${fmtTok(seg.val)} tokens`}
								onClick={() => handleSelectCategory(seg.key)}
								className={cx("h-full cursor-pointer transition-opacity hover:opacity-100", seg.key === category ? "opacity-100" : "opacity-65")}
								style={{ width: `${seg.width.toFixed(2)}%`, background: seg.color }}
							/>
						))}
					</div>
				)}

				{/* Main 2-column split: left category rail + right detail pane */}
				<div className="flex min-h-0 flex-1 overflow-hidden">
					{/* Left semantic category rail */}
					<nav
						aria-label="Context categories"
						className="flex w-[196px] shrink-0 flex-col justify-between overflow-y-auto border-r border-line bg-sidebar p-2 select-none"
					>
						<div className="space-y-0.5">
							{CONTEXT_CATEGORY_META.map((cat) => {
								const val = breakdown?.[cat.key] ?? 0;
								const share = contextWindow > 0 ? Math.round((val / contextWindow) * 100) : 0;
								const active = cat.key === category;
								return (
									<button
										key={cat.key}
										type="button"
										onClick={() => handleSelectCategory(cat.key)}
										data-ctx-tab={cat.key}
										aria-current={active ? "page" : undefined}
										className={cx(
											"flex h-[30px] w-full items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[12px] transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
											active ? "bg-selected font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
										)}
									>
										<span className="inline-flex min-w-0 items-center gap-2">
											<span
												className="inline-block h-2.5 w-[2.5px] shrink-0 rounded-full"
												style={{ background: cat.color, opacity: cat.opacity }}
											/>
											<span className="truncate">{cat.label}</span>
										</span>
										<span className="inline-flex shrink-0 items-baseline gap-1 font-mono text-[11px] tnum">
											<span className={active ? "text-ink" : "text-muted"}>{fmtTok(val)}</span>
											{contextWindow > 0 && val > 0 && (
												<span className="text-subtle">{share === 0 ? "<1%" : `${share}%`}</span>
											)}
										</span>
									</button>
								);
							})}
						</div>

						{/* Footer metadata */}
						<div className="mt-3 space-y-1 border-t border-line pt-2.5 px-1.5 text-[11px] text-subtle">
							{(activeData?.model ?? agent?.model) && (
								<div className="truncate font-mono text-muted" title={activeData?.model ?? agent?.model}>
									{activeData?.model ?? agent?.model}
								</div>
							)}
							{contextWindow > 0 && (
								<div className="flex items-center justify-between font-mono tnum">
									<span>Free</span>
									<span className="text-muted">{fmtTok(remaining)}</span>
								</div>
							)}
						</div>
					</nav>

					{/* Right detail panel */}
					<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-page">
						{/* Sub-toolbar: search + view controls */}
						<div className="flex h-[40px] shrink-0 items-center justify-between gap-2 border-b border-line px-3.5">
							<div className="relative flex min-w-0 flex-1 max-w-[300px] items-center">
								<Search size={12} {...ICON} className="pointer-events-none absolute left-2.5 text-subtle" />
								<input
									type="text"
									value={search}
									onChange={(e) => setSearch(e.target.value)}
									placeholder={
										category === "systemPrompt"
											? "Search system prompt…"
											: category === "toolDefinitions"
												? "Filter tools by name or description…"
												: `Search ${currentMeta.label.toLowerCase()}…`
									}
									aria-label={`Search ${currentMeta.label}`}
									data-ctx-search=""
									className="h-[26px] w-full rounded-[6px] bg-soft pr-7 pl-7 text-[12px] text-ink placeholder:text-subtle outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
								/>
								{search && (
									<button
										type="button"
										onClick={() => setSearch("")}
										aria-label="Clear search"
										className="absolute right-1.5 inline-flex size-4 items-center justify-center rounded-[4px] text-subtle hover:bg-hover hover:text-ink"
									>
										<X size={11} {...ICON} />
									</button>
								)}
							</div>

							<div className="flex shrink-0 items-center gap-2 text-[11px] text-muted">
								{category === "systemPrompt" && activeData?.systemPrompt && (
									<>
										<span className="hidden font-mono text-subtle tnum md:inline">
											{activeData.systemPrompt.chars.toLocaleString("en-US")} chars · {fmtTok(activeData.systemPrompt.tokens)} tok
										</span>
										<div className="inline-flex rounded-[6px] bg-soft p-0.5">
											{(
												[
													{ id: "sections", label: "Sections" },
													{ id: "markdown", label: "Markdown" },
													{ id: "raw", label: "Raw" },
												] as const
											).map((mode) => (
												<button
													key={mode.id}
													type="button"
													onClick={() => setSystemView(mode.id)}
													data-ctx-sys-view={mode.id}
													className={cx(
														"rounded-[4px] px-2 py-0.5 text-[11px] font-medium transition-colors",
														systemView === mode.id ? "bg-float text-ink" : "text-muted hover:text-ink",
													)}
												>
													{mode.label}
												</button>
											))}
										</div>
									</>
								)}

								{category === "toolDefinitions" && activeData?.toolDefinitions && (
									<>
										<span className="font-mono text-subtle tnum">
											{sortedFilteredTools.length === activeData.toolDefinitions.count
												? `${activeData.toolDefinitions.count} tools`
												: `${sortedFilteredTools.length} / ${activeData.toolDefinitions.count} tools`}
										</span>
										<div className="inline-flex rounded-[6px] bg-soft p-0.5">
											{(
												[
													{ id: "tokens", label: "Largest" },
													{ id: "name", label: "A–Z" },
													{ id: "order", label: "Order" },
												] as const
											).map((opt) => (
												<button
													key={opt.id}
													type="button"
													onClick={() => setToolSort(opt.id)}
													className={cx(
														"rounded-[4px] px-2 py-0.5 text-[11px] font-medium transition-colors",
														toolSort === opt.id ? "bg-float text-ink" : "text-muted hover:text-ink",
													)}
												>
													{opt.label}
												</button>
											))}
										</div>
									</>
								)}

								{category !== "systemPrompt" && category !== "toolDefinitions" && activeData?.items && (
									<>
										<span className="font-mono text-subtle tnum">
											{filteredMessageItems.length === activeData.items.totalCount
												? `${activeData.items.totalCount} ${activeData.items.totalCount === 1 ? "item" : "items"}`
												: `${filteredMessageItems.length} / ${activeData.items.totalCount}`}
										</span>
										<div className="inline-flex rounded-[6px] bg-soft p-0.5">
											{(
												category === "toolCalls" || category === "toolResults"
													? ([
															{ id: "raw", label: "Code" },
															{ id: "rendered", label: "Markdown" },
														] as const)
													: ([
															{ id: "rendered", label: "Markdown" },
															{ id: "raw", label: "Raw" },
														] as const)
											).map((opt) => {
												const activeMode: ContentRenderMode =
													itemRenderModes[category] ?? (category === "toolCalls" || category === "toolResults" ? "raw" : "rendered");
												return (
													<button
														key={opt.id}
														type="button"
														onClick={() => setItemRenderModes((prev) => ({ ...prev, [category]: opt.id }))}
														data-ctx-item-view={opt.id}
														className={cx(
															"rounded-[4px] px-2 py-0.5 text-[11px] font-medium transition-colors",
															activeMode === opt.id ? "bg-float text-ink" : "text-muted hover:text-ink",
														)}
													>
														{opt.label}
													</button>
												);
											})}
										</div>
										{filteredMessageItems.length > 1 && (
											<button
												type="button"
												onClick={() => {
													const keys = filteredMessageItems.map((it) => `msg:${category}:${it.index}`);
													const anyCollapsed = keys.some((k, idx) => !(openKeys[k] ?? idx < 5));
													setAllExpanded(keys, anyCollapsed);
												}}
												className="rounded-[5px] bg-soft px-2 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
											>
												{filteredMessageItems.some((it, idx) => !(openKeys[`msg:${category}:${it.index}`] ?? idx < 5)) ? "Expand all" : "Collapse all"}
											</button>
										)}
									</>
								)}
							</div>
						</div>

						{/* Scrollable detail content */}
						<div className="min-h-0 flex-1 overflow-y-auto p-3.5" data-ctx-body={category}>
							{loading && !activeData ? (
								<div className="flex h-full items-center justify-center gap-2 text-[12px] text-muted">
									<WorkingRing size={13} />
									<span>Loading {currentMeta.label.toLowerCase()}…</span>
								</div>
							) : error ? (
								<div className="rounded-[8px] border border-red/30 bg-red-soft px-3.5 py-3 text-[12px] text-red">
									<div className="font-medium">Failed to load context details</div>
									<div className="mt-1 text-red/90">{error}</div>
								</div>
							) : category === "systemPrompt" ? (
								activeData?.systemPrompt?.text ? (
									<div className="space-y-2.5">
										{activeData.systemPrompt.truncated && (
											<div className="rounded-[6px] bg-soft px-3 py-1.5 text-[11px] text-muted">
												System prompt truncated to fit wire frame budget ({activeData.systemPrompt.chars.toLocaleString("en-US")} chars total).
											</div>
										)}
										{systemView === "sections" && parsedSystemSections.length > 0 ? (
											filteredSections.length > 0 ? (
												filteredSections.map((sec, idx) => {
													const key = `sec:${idx}:${sec.title}`;
													const defaultOpen = idx < 4 || Boolean(query);
													const isOpen = openKeys[key] ?? defaultOpen;
													const totalSysTok = activeData.systemPrompt?.tokens || 1;
													const share = Math.round((sec.tokens / totalSysTok) * 100);
													return (
														<div key={key} className="overflow-hidden rounded-[8px] border border-line bg-float" data-ctx-sys-section={sec.title}>
															<div
																role="button"
																tabIndex={0}
																aria-expanded={isOpen}
																onClick={() => toggleKey(key, defaultOpen)}
																onKeyDown={(e) => {
																	if (e.key === "Enter" || e.key === " ") {
																		e.preventDefault();
																		toggleKey(key, defaultOpen);
																	}
																}}
																className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-hover/60"
															>
																<span className="inline-flex min-w-0 items-center gap-1.5">
																	{isOpen ? (
																		<ChevronDown size={13} {...ICON} className="shrink-0 text-subtle" />
																	) : (
																		<ChevronRight size={13} {...ICON} className="shrink-0 text-subtle" />
																	)}
																	<span className="truncate font-mono text-[12px] font-medium text-ink">{sec.title}</span>
																</span>
																<span className="inline-flex shrink-0 items-center gap-2 font-mono text-[11px] text-subtle tnum">
																	<span className="text-muted">{fmtTok(sec.tokens)}</span>
																	<span>{sec.tokens > 0 && share === 0 ? "<1%" : `${share}%`}</span>
																	<CopyIconButton text={sec.text} label={`Copy ${sec.title}`} compact />
																</span>
															</div>
															{isOpen && (
																<div className="border-t border-line bg-page/60 px-3.5 py-2.5">
																	<ExpandableContent text={sec.text} mode="markdown" unwrapOuterTag />
																</div>
															)}
														</div>
													);
												})
											) : (
												<div className="py-10 text-center text-[12px] text-subtle">No sections matching “{search}”.</div>
											)
										) : systemView === "markdown" ? (
											<div className="rounded-[8px] border border-line bg-float p-4">
												<Markdown
													text={preparePromptMarkdown(activeData.systemPrompt.text, { unwrapOuterTag: false, headingLevel: "##" })}
													className="text-[13px] leading-[1.6] [overflow-wrap:anywhere] text-ink select-text"
												/>
											</div>
										) : (
											<div className="rounded-[8px] border border-line bg-float p-3.5">
												<pre className="font-mono text-[12px] leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere] text-ink/90 select-text">
													{activeData.systemPrompt.text}
												</pre>
											</div>
										)}
									</div>
								) : (
									<div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
										<div className="text-[13px] font-medium text-ink">No system prompt captured</div>
										<div className="max-w-[380px] text-[12px] text-subtle">
											{usedLocalFallback
												? "The connected node daemon does not expose live context details yet, and no context snapshot entry was found in loaded history."
												: activeData?.source === "snapshot"
													? "This session is hibernated and has not recorded a context snapshot yet. Send a turn or wake the agent to inspect the live system prompt."
													: "No system prompt is active on this session."}
										</div>
									</div>
								)
							) : category === "toolDefinitions" ? (
								activeData?.toolDefinitions && activeData.toolDefinitions.tools.length > 0 ? (
									<div className="space-y-2">
										{activeData.toolDefinitions.truncated && (
											<div className="rounded-[6px] bg-soft px-3 py-1.5 text-[11px] text-muted">
												Showing {activeData.toolDefinitions.tools.length} of {activeData.toolDefinitions.count} tools within wire frame budget.
											</div>
										)}
										{sortedFilteredTools.length > 0 ? (
											sortedFilteredTools.map((tool) => {
												const key = `tool:${tool.name}`;
												const defaultOpen = activeData.toolDefinitions!.tools.length === 1;
												return (
													<ToolDefinitionCard
														key={key}
														tool={tool}
														totalToolTokens={activeData.toolDefinitions!.tokens || sortedFilteredTools.reduce((s, t) => s + t.tokens, 0)}
														open={openKeys[key] ?? defaultOpen}
														onToggle={() => toggleKey(key, defaultOpen)}
													/>
												);
											})
										) : (
											<div className="py-10 text-center text-[12px] text-subtle">No tools matching “{search}”.</div>
										)}
									</div>
								) : (
									<div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
										<div className="text-[13px] font-medium text-ink">No tool definitions</div>
										<div className="max-w-[380px] text-[12px] text-subtle">
											{usedLocalFallback
												? "No tool definitions were found in loaded thread entries."
												: activeData?.source === "snapshot"
													? "No tool definitions were recorded in the latest snapshot for this hibernated session."
													: "No tools are active in this session's current context."}
										</div>
									</div>
								)
							) : activeData?.items && activeData.items.entries.length > 0 ? (
								<div className="space-y-2">
									{activeData.items.truncated && (
										<div className="rounded-[6px] bg-soft px-3 py-1.5 text-[11px] text-muted">
											Showing {activeData.items.entries.length} of {activeData.items.totalCount} items (large entries truncated to fit frame budget).
										</div>
									)}
									{filteredMessageItems.length > 0 ? (
										filteredMessageItems.map((item, idx) => {
											const key = `msg:${category}:${item.index}`;
											const defaultOpen = idx < 5 || Boolean(query);
											const isOpen = openKeys[key] ?? defaultOpen;
											const isToolTab = category === "toolCalls" || category === "toolResults";
											const title = item.toolName ?? item.label ?? item.role;
											const hasError = Boolean(item.isError || item.pairedIsError);
											const callText = isToolTab ? (category === "toolCalls" ? item.text : item.pairedText) : undefined;
											const callChars = isToolTab ? (category === "toolCalls" ? item.chars : item.pairedChars) : undefined;
											const callTokens = isToolTab ? (category === "toolCalls" ? item.tokens : item.pairedTokens) : undefined;
											const callTruncated = isToolTab ? (category === "toolCalls" ? item.truncated : item.pairedTruncated) : false;
											const respText = isToolTab ? (category === "toolCalls" ? item.pairedText : item.text) : undefined;
											const respChars = isToolTab ? (category === "toolCalls" ? item.pairedChars : item.chars) : undefined;
											const respTokens = isToolTab ? (category === "toolCalls" ? item.pairedTokens : item.tokens) : undefined;
											const respTruncated = isToolTab ? (category === "toolCalls" ? item.pairedTruncated : item.truncated) : false;
											const previewSource = isToolTab && callText ? callText : item.text;
											const previewLine = previewSource.replace(/\s+/g, " ").trim();
											const activeRenderMode: ContentRenderMode =
												itemRenderModes[category] ?? (isToolTab ? "raw" : "rendered");
											const copyPayload =
												isToolTab && callText !== undefined && respText !== undefined
													? `Call (${title}):\n${callText}\n\nResponse:\n${respText}`
													: item.text;
											return (
												<div key={key} className="overflow-hidden rounded-[8px] border border-line bg-float" data-ctx-item={String(item.index)}>
													<div
														role="button"
														tabIndex={0}
														aria-expanded={isOpen}
														onClick={() => toggleKey(key, defaultOpen)}
														onKeyDown={(e) => {
															if (e.key === "Enter" || e.key === " ") {
																e.preventDefault();
																toggleKey(key, defaultOpen);
															}
														}}
														className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-hover/60"
													>
														{isOpen ? (
															<ChevronDown size={13} {...ICON} className="shrink-0 text-subtle" />
														) : (
															<ChevronRight size={13} {...ICON} className="shrink-0 text-subtle" />
														)}
														<span className="shrink-0 font-mono text-[11px] text-subtle tnum">#{item.index}</span>
														<span className={cx("shrink-0 text-[12px] font-medium text-ink", isToolTab && "font-mono")}>{title}</span>
														{hasError && (
															<span className="shrink-0 rounded-[4px] bg-red-soft px-1.5 py-0.5 text-[11px] font-medium text-red">error</span>
														)}
														{item.toolCallId && (
															<span className="hidden max-w-[140px] shrink-0 truncate font-mono text-[11px] text-subtle sm:inline">{item.toolCallId}</span>
														)}
														{!isOpen && previewLine && <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-subtle">{previewLine}</span>}
														{isOpen && <span className="min-w-0 flex-1" />}
														{isToolTab ? (
															<span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] tnum">
																{callTokens !== undefined && (
																	<span className={category === "toolCalls" ? "font-medium text-ink" : "text-subtle"}>
																		in {fmtTok(callTokens)}
																	</span>
																)}
																{callTokens !== undefined && respTokens !== undefined && <span className="text-line-strong">·</span>}
																{respTokens !== undefined ? (
																	<span className={category === "toolResults" ? "font-medium text-ink" : "text-subtle"}>
																		out {fmtTok(respTokens)}
																	</span>
																) : (
																	<span className="text-subtle">pending</span>
																)}
															</span>
														) : (
															<span className="shrink-0 font-mono text-[11px] text-muted tnum">{fmtTok(item.tokens)}</span>
														)}
														<CopyIconButton text={copyPayload} label={`Copy item ${item.index}`} compact />
													</div>
													{isOpen && (
														isToolTab ? (
															<div className="divide-y divide-line border-t border-line bg-page/60">
																{/* Call / Arguments section */}
																<div className="px-3.5 py-2.5" data-ctx-tool-call-part="">
																	<div className="mb-1.5 flex items-center justify-between gap-2">
																		<span className="inline-flex items-center gap-1.5 text-[11px] font-medium tracking-[0.02em] text-subtle uppercase">
																			<span className="inline-block h-2 w-[2.5px] rounded-full" style={{ background: "var(--color-hud-agent)" }} />
																			<span>Call arguments</span>
																			{callTokens !== undefined && (
																				<span className="font-mono font-normal normal-case text-muted tnum">{fmtTok(callTokens)}</span>
																			)}
																		</span>
																		{callText && <CopyIconButton text={callText} label="Copy call arguments" compact />}
																	</div>
																	{callText !== undefined ? (
																		<>
																			<ExpandableContent text={callText} mode="json" />
																			{callTruncated && callChars !== undefined && (
																				<div className="mt-1.5 text-[11px] text-subtle">
																					Truncated ({callChars.toLocaleString("en-US")} chars total).
																				</div>
																			)}
																		</>
																	) : (
																		<div className="text-[12px] text-subtle italic">Matching tool call not in active context window.</div>
																	)}
																</div>

																{/* Response / Output section */}
																<div className="px-3.5 py-2.5" data-ctx-tool-result-part="">
																	<div className="mb-1.5 flex items-center justify-between gap-2">
																		<span className="inline-flex items-center gap-1.5 text-[11px] font-medium tracking-[0.02em] text-subtle uppercase">
																			<span className="inline-block h-2 w-[2.5px] rounded-full" style={{ background: "var(--color-green)" }} />
																			<span>Tool response</span>
																			{hasError && (
																				<span className="rounded-[4px] bg-red-soft px-1.5 py-0.5 font-sans text-[11px] font-medium normal-case text-red">error</span>
																			)}
																			{respTokens !== undefined && (
																				<span className="font-mono font-normal normal-case text-muted tnum">{fmtTok(respTokens)}</span>
																			)}
																		</span>
																		{respText && <CopyIconButton text={respText} label="Copy tool response" compact />}
																	</div>
																	{respText !== undefined ? (
																		<>
																			<ExpandableContent text={respText} mode={activeRenderMode === "rendered" ? "markdown" : "raw"} />
																			{respTruncated && respChars !== undefined && (
																				<div className="mt-1.5 text-[11px] text-subtle">
																					Truncated ({respChars.toLocaleString("en-US")} chars total).
																				</div>
																			)}
																		</>
																	) : (
																		<div className="text-[12px] text-subtle italic">No tool response recorded in context yet.</div>
																	)}
																</div>
															</div>
														) : (
															<div className="border-t border-line bg-page/60 px-3.5 py-2.5">
																<ExpandableContent text={item.text} mode={activeRenderMode === "raw" ? "raw" : "markdown"} />
																{item.truncated && (
																	<div className="mt-1.5 text-[11px] text-subtle">
																		Truncated ({item.chars.toLocaleString("en-US")} chars total).
																	</div>
																)}
															</div>
														)
													)}
												</div>
											);
										})
									) : (
										<div className="py-10 text-center text-[12px] text-subtle">No items matching “{search}”.</div>
									)}
								</div>
							) : (
								<div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
									<div className="text-[13px] font-medium text-ink">No {currentMeta.label.toLowerCase()} in active context</div>
									<div className="max-w-[360px] text-[12px] text-subtle">
										There are currently no {currentMeta.label.toLowerCase()} blocks in the active context window.
									</div>
								</div>
							)}
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
