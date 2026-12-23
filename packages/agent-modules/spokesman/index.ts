import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Api, AssistantMessage, Context, Message, Model, TextContent, Usage } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	type ContextEvent,
	type CustomEntry,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { createAgentHostContext, resolveHostAgentDir, type AgentHostContext } from "../host-context.ts";

export interface TurnWorkItem {
	toolName: string;
	summary: string;
	outputExcerpt?: string;
	isError?: boolean;
}

export interface SpokesmanPromptInput {
	userRequest: string;
	recentDialogue?: string;
	workItems?: readonly TurnWorkItem[];
	draftReply: string;
	originalModel: string;
	language?: string;
}

export interface SpokesmanRewriteData {
	targetEntryId?: string;
	originalText: string;
	rewrittenText: string;
	originalModel: string;
	spokesmanModel: string;
	spokesmanProvider: string;
	mode?: "always";
	signals?: string[];
	usage?: Usage;
	provider?: string;
	durationMs?: number;
	timestamp: number;
}

export const SPOKESMAN_STATE_ENTRY = "spokesman";
export const SPOKESMAN_REWRITE_ENTRY = "spokesman-rewrite";
export const HIDDEN_ORIGINAL_MARKER = "<!-- spokesman:rewritten -->\n";

/** Sent by Magpie's native compaction; the contract is in packages/agent-modules/magpie-provider/native-compaction/lifecycle.ts. */
const COMPACTION_CONTEXT_EVENT = "pi-extensions.compaction-context.v1";
const SESSION_LINK_TYPE = "pi-extensions.session-link";
const RESERVED_SUBCOMMANDS = new Set(["off", "default", "status", "rewrite", "for"]);
const INVALID_MODEL_WARNING =
	'Invalid spokesman model name. Provide a model id like "openai/gpt-5.4" or "claude-haiku-4-5".';

type SpokesmanSessionEntry = { active: string | null };

interface SpokesmanConfig {
	default: string | undefined;
	mainModels: string[] | undefined;
	invalid?: true;
}

const agentConfigDir = (host?: AgentHostContext): string => resolveHostAgentDir(host) ?? getAgentDir();
const configPath = (host?: AgentHostContext): string => join(agentConfigDir(host), "spokesman.json");

function validModelPattern(value: string): string | undefined {
	if (/\p{Cc}/u.test(value)) return undefined;
	const trimmed = value.trim();
	if (trimmed.length < 1 || trimmed.length > 120 || /\s/.test(trimmed)) return undefined;
	return trimmed;
}

function validModelSpec(value: string): string | undefined {
	const trimmed = validModelPattern(value);
	return trimmed && !RESERVED_SUBCOMMANDS.has(trimmed.toLowerCase()) ? trimmed : undefined;
}

function parseMainModels(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const patterns: string[] = [];
	for (const item of value) {
		const pattern = typeof item === "string" ? validModelPattern(item) : undefined;
		if (!pattern) return undefined;
		if (!patterns.includes(pattern)) patterns.push(pattern);
	}
	return patterns;
}

/** Matches a main-model pattern case-insensitively (`*` wildcard; `/` matches `provider/id`). */
export function matchesModelPattern(pattern: string, model: { id?: string; provider?: string }): boolean {
	if (!model.id) return false;
	const lower = pattern.trim().toLowerCase();
	const regex = new RegExp(
		`^${lower.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`,
	);
	const targets = lower.includes("/") ? [`${model.provider ?? ""}/${model.id}`, model.id] : [model.id];
	return targets.some((target) => regex.test(target.toLowerCase()));
}

export function isMainModelEnabled(
	mainModels: readonly string[] | undefined,
	model: { id?: string; provider?: string } | undefined,
): boolean {
	if (!mainModels || mainModels.length === 0) return true;
	if (!model?.id) return false;
	return mainModels.some((pattern) => matchesModelPattern(pattern, model));
}

function splitProviderSpec(spec: string): [string, string] | undefined {
	const slash = spec.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = spec.slice(0, slash).trim();
	const id = spec.slice(slash + 1).trim();
	return provider && id ? [provider, id] : undefined;
}

export function resolveSpokesmanModel(spec: string, ctx: ExtensionContext): Model<Api> | undefined {
	const trimmed = spec.trim();
	if (!trimmed) return undefined;
	const registry = ctx.modelRegistry;
	const candidates = [
		...(ctx.scopedModels ?? []).map((entry) => entry.model),
		...(typeof registry?.getAvailable === "function" ? registry.getAvailable() : []),
		...(typeof registry?.getAll === "function" ? registry.getAll() : []),
	];

	const split = splitProviderSpec(trimmed);
	if (split) {
		const [provider, id] = split;
		const exact = typeof registry?.find === "function" ? registry.find(provider, id) : undefined;
		if (exact) return exact;
		const found = candidates.find(
			(m) => m.provider.toLowerCase() === provider.toLowerCase() && m.id.toLowerCase() === id.toLowerCase(),
		);
		if (found) return found;
	}
	const lower = trimmed.toLowerCase();
	return (
		candidates.find((m) => m.id === trimmed) ??
		candidates.find((m) => m.id.toLowerCase() === lower) ??
		(ctx.model?.provider && typeof registry?.find === "function" ? registry.find(ctx.model.provider, trimmed) : undefined)
	);
}

export function isSameAsMainModel(
	activeSpec: string | undefined,
	ctx: ExtensionContext,
	mainModel?: { id?: string; provider?: string },
): boolean {
	if (!activeSpec) return false;
	const main = mainModel ?? ctx.model;
	if (!main?.id) return false;
	const resolved = resolveSpokesmanModel(activeSpec, ctx);
	if (resolved) {
		if (resolved.id.toLowerCase() !== main.id.toLowerCase()) return false;
		return !main.provider || !resolved.provider || resolved.provider.toLowerCase() === main.provider.toLowerCase();
	}
	const trimmed = activeSpec.trim().toLowerCase();
	const targetId = main.id.toLowerCase();
	const split = splitProviderSpec(trimmed);
	if (split && split[1] === targetId && (!main.provider || split[0] === main.provider.toLowerCase())) return true;
	return trimmed === targetId;
}

export function buildSpokesmanPrompt(input: SpokesmanPromptInput): { systemPrompt: string; userPrompt: string } {
	const languageRule = input.language?.trim()
		? `Write the prose in ${input.language.trim()}. Keep code, identifiers, commands, and file paths unchanged.`
		: "Write in the same language as the user's request. Keep code, identifiers, commands, and file paths unchanged.";

	const systemPrompt = [
		"You are a clear, direct technical communicator acting as the spokesman for an AI coding agent.",
		"Rewrite the agent's draft response so a human developer can understand it immediately without losing any technical precision.",
		"",
		"Rules:",
		"1. Answer the user's latest request directly in the opening sentence.",
		"2. State clearly what was done, the outcome, where changes or evidence live, and any next step or caveat.",
		"3. Ground your explanation in the [Work record] so internal labels, shorthand, or tool outputs are explained plainly.",
		"4. Keep all fenced code blocks, inline code, identifiers, commands, file paths, clickable `file://` file links (e.g. `[basename](file:///abs/path#L10-L20)`), line numbers, URLs, and exact numbers accurate; wrap code identifiers, commands, CLI flags, config keys, env vars, and versions in inline backticks while keeping web URLs out of backticks.",
		"5. Do not invent facts, tool runs, or file edits not supported by the [Work record] or draft response.",
		`6. ${languageRule}`,
		"7. Output ONLY the rewritten response with no preamble, meta-commentary, or wrapper tags.",
	].join("\n");

	const sections = [`[User's latest request]\n${input.userRequest.trim() || "(none)"}`];
	if (input.recentDialogue?.trim()) sections.push(`[Recent conversation]\n${input.recentDialogue.trim()}`);
	if (input.workItems && input.workItems.length > 0) {
		const lines = input.workItems.map((item, idx) => {
			const base = `${idx + 1}. ${item.toolName}${item.isError ? " [error]" : ""}: ${item.summary.trim()}`;
			return item.outputExcerpt?.trim() ? `${base}\n   Output: ${item.outputExcerpt.trim()}` : base;
		});
		sections.push(`[Work record]\n${lines.join("\n")}`);
	}
	sections.push(`[Draft response from ${input.originalModel}]\n${input.draftReply.trim()}`);
	return { systemPrompt, userPrompt: sections.join("\n\n") };
}

function isEligible(ctx: ExtensionContext): boolean {
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") return false;
	return !ctx.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === SESSION_LINK_TYPE);
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((p): p is { type: "text"; text: string } => Boolean(p && typeof p === "object" && (p as { type?: string }).type === "text" && typeof (p as { text?: unknown }).text === "string"))
		.map((p) => p.text)
		.join("\n\n");
}

const hasMarker = (text: string): boolean => text.startsWith(HIDDEN_ORIGINAL_MARKER.trim());
const stripMarker = (text: string): string => (hasMarker(text) ? text.slice(HIDDEN_ORIGINAL_MARKER.trim().length).replace(/^\n/, "") : text);
const compact = (text: string, max = 220): string | undefined => {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean ? (clean.length > max ? `${clean.slice(0, max - 1)}…` : clean) : undefined;
};

function summarizeToolArgs(toolName: string, args: unknown): string {
	if (!args || typeof args !== "object") return typeof args === "string" ? args.slice(0, 120) : toolName;
	const r = args as Record<string, unknown>;
	if (typeof r.command === "string") return r.command.replace(/\s+/g, " ").trim().slice(0, 140);
	if (typeof r.pattern === "string" && r.pattern.trim()) {
		return `${r.pattern.trim()}${typeof r.path === "string" && r.path.trim() ? ` in ${r.path.trim()}` : ""}`.slice(0, 140);
	}
	for (const key of ["path", "query", "url"] as const) {
		if (typeof r[key] === "string") return (r[key] as string).trim().slice(0, 140);
	}
	try { return JSON.stringify(args).slice(0, 140); } catch { return toolName; }
}

/** Reads the active response language from `language` branch entries, if any. */
function readActiveLanguage(ctx: ExtensionContext): string | undefined {
	type LangPin = { base: string | null; fallback?: string };
	type LangEntry = LangPin | { active: string | null };
	let pin: LangPin | undefined;
	let latest: { active: string | null } | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== "language") continue;
		const data = entry.data as LangEntry | undefined;
		if (!data || typeof data !== "object") continue;
		if ("base" in data) pin = data;
		else if ("active" in data) latest = data;
	}
	const fallbackPin = (
		pin ??
		ctx.sessionManager.getEntries().find(
			(e): e is CustomEntry<LangPin> => e.type === "custom" && e.customType === "language" && Boolean(e.data && typeof e.data === "object" && "base" in e.data),
		)?.data
	);
	return latest?.active ?? fallbackPin?.base ?? fallbackPin?.fallback ?? undefined;
}

/** Reads the session-level spokesman override (`string` = active model, `null` = disabled, `undefined` = inherit default). */
function readSessionOverride(ctx: ExtensionContext): string | null | undefined {
	let override: string | null | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== SPOKESMAN_STATE_ENTRY) continue;
		const data = entry.data as Partial<SpokesmanSessionEntry> | undefined;
		if (data && typeof data === "object" && "active" in data) {
			override = typeof data.active === "string" ? data.active : null;
		}
	}
	return override;
}

async function readConfig(ctx?: ExtensionContext, host?: AgentHostContext): Promise<SpokesmanConfig> {
	const path = configPath(host);
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const record = parsed as { default?: unknown; mainModels?: unknown };
			const def = record.default === undefined ? undefined : typeof record.default === "string" ? validModelSpec(record.default) : null;
			const models = record.mainModels === undefined ? undefined : parseMainModels(record.mainModels) ?? null;
			if (def !== null && models !== null) {
				return { default: def, mainModels: models?.length ? models : undefined };
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { default: undefined, mainModels: undefined };
	}
	ctx?.ui.notify(`Ignoring ${path}: expected { "default"?: "<model>", "mainModels"?: ["<pattern>", ...] }.`, "warning");
	return { default: undefined, mainModels: undefined, invalid: true };
}

async function writeConfig(next: { default?: string; mainModels?: string[] }, host?: AgentHostContext): Promise<void> {
	const path = configPath(host);
	if (!next.default && !next.mainModels?.length) {
		await rm(path, { force: true });
		return;
	}
	const payload: { default?: string; mainModels?: string[] } = {};
	if (next.default) payload.default = next.default;
	if (next.mainModels?.length) payload.mainModels = next.mainModels;
	const tmp = `${path}.${randomUUID()}.tmp`;
	await mkdir(agentConfigDir(host), { recursive: true });
	try {
		await writeFile(tmp, `${JSON.stringify(payload)}\n`, { flag: "wx", mode: 0o600 });
		await rename(tmp, path);
	} finally {
		await rm(tmp, { force: true });
	}
}

function extractDialogueAndWork(ctx: ExtensionContext, upToEntryId?: string) {
	const branch = ctx.sessionManager.getBranch();
	const endIdx = upToEntryId ? branch.findIndex((e) => e.id === upToEntryId) : branch.length - 1;
	const relevant = endIdx >= 0 ? branch.slice(0, endIdx + 1) : branch;

	let lastUserIdx = -1;
	let userRequest = "";
	for (let i = relevant.length - 1; i >= 0; i--) {
		const entry = relevant[i]!;
		if (entry.type === "message" && entry.message.role === "user") {
			userRequest = extractText(entry.message.content).trim();
			lastUserIdx = i;
			break;
		}
		if (entry.type === "custom_message" && entry.display) {
			userRequest = extractText(entry.content).trim();
			lastUserIdx = i;
			break;
		}
	}

	const dialogue: string[] = [];
	const dialogueEnd = lastUserIdx >= 0 ? lastUserIdx : relevant.length;
	for (let i = Math.max(0, dialogueEnd - 8); i < dialogueEnd; i++) {
		const entry = relevant[i]!;
		if (entry.type !== "message") continue;
		if (entry.message.role === "user") {
			const t = compact(extractText(entry.message.content), 260);
			if (t) dialogue.push(`User: ${t}`);
		} else if (entry.message.role === "assistant") {
			const t = compact(stripMarker(extractText(entry.message.content)), 260);
			if (t) dialogue.push(`Assistant: ${t}`);
		}
	}

	const calls = new Map<string, { name: string; summary: string }>();
	const workItems: TurnWorkItem[] = [];
	for (let i = lastUserIdx >= 0 ? lastUserIdx + 1 : 0; i < relevant.length; i++) {
		const entry = relevant[i]!;
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "toolCall") {
					calls.set(block.id, { name: block.name, summary: summarizeToolArgs(block.name, block.arguments) });
				}
			}
		} else if (msg.role === "toolResult") {
			const info = calls.get(msg.toolCallId);
			workItems.push({
				toolName: msg.toolName || info?.name || "tool",
				summary: info?.summary ?? msg.toolName,
				outputExcerpt: compact(extractText(msg.content)),
				isError: msg.isError,
			});
		}
	}

	return {
		userRequest,
		recentDialogue: dialogue.length ? dialogue.slice(-4).join("\n") : undefined,
		workItems,
	};
}

async function callModel(
	model: Model<Api>,
	prompt: { systemPrompt: string; userPrompt: string },
	ctx: ExtensionContext,
): Promise<{ text: string; usage?: Usage; provider: string } | undefined> {
	const context: Context = {
		systemPrompt: prompt.systemPrompt,
		messages: [{ role: "user", content: prompt.userPrompt, timestamp: Date.now() }],
	};
	const registry = ctx.modelRegistry;
	const finalize = (finalMsg: AssistantMessage, fallback = "") => {
		if (finalMsg.stopReason === "error" || finalMsg.stopReason === "aborted") return undefined;
		const text = extractText(finalMsg.content).trim() || fallback.trim();
		return text ? { text, usage: finalMsg.usage, provider: finalMsg.provider } : undefined;
	};
	if (typeof registry?.streamSimple === "function") {
		const stream = registry.streamSimple(model, context, { signal: ctx.signal });
		let streamed = "";
		for await (const event of stream) if (event.type === "text_delta") streamed += event.delta;
		return finalize(await stream.result(), streamed);
	}
	if (typeof registry?.complete === "function") {
		return finalize(await registry.complete(model, context, { signal: ctx.signal }));
	}
	return undefined;
}

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	return function spokesmanExtension(pi: ExtensionAPI): void {
	const warnedModels = new Set<string>();
	let pendingRewrite: Omit<SpokesmanRewriteData, "targetEntryId"> | undefined;

	const warnOnce = (ctx: ExtensionContext, key: string, message: string, manual?: boolean) => {
		if (manual || !warnedModels.has(key)) {
			warnedModels.add(key);
			ctx.ui.notify(`${message}${manual ? "" : " Skipping rewrite."}`, "warning");
		}
	};

	const activeSpecOf = (ctx: ExtensionContext, configured: SpokesmanConfig): string | undefined => {
		const override = readSessionOverride(ctx);
		return override === null ? undefined : (override ?? configured.default);
	};

	async function performRewrite(options: {
		ctx: ExtensionContext;
		activeSpec: string;
		originalText: string;
		originalModelId: string;
		originalProvider?: string;
		targetEntryId?: string;
		manual?: boolean;
	}): Promise<{ data: SpokesmanRewriteData; model: Model<Api> } | undefined> {
		const { ctx, activeSpec, originalText, originalModelId, originalProvider, targetEntryId, manual } = options;
		const model = resolveSpokesmanModel(activeSpec, ctx);
		if (!model) {
			warnOnce(ctx, activeSpec, `Spokesman model "${activeSpec}" was not found.`, manual);
			return undefined;
		}
		if (typeof ctx.modelRegistry?.hasConfiguredAuth === "function" && !ctx.modelRegistry.hasConfiguredAuth(model)) {
			warnOnce(ctx, `auth:${model.provider}/${model.id}`, `No credentials configured for spokesman model "${model.provider}/${model.id}".`, manual);
			return undefined;
		}
		if (isSameAsMainModel(activeSpec, ctx, { id: originalModelId, provider: originalProvider })) {
			if (manual) ctx.ui.notify(`Spokesman is disabled because the main model is already ${model.id}.`, "info");
			return undefined;
		}

		const { userRequest, recentDialogue, workItems } = extractDialogueAndWork(ctx, targetEntryId);
		const prompt = buildSpokesmanPrompt({
			userRequest,
			recentDialogue,
			workItems,
			draftReply: originalText,
			originalModel: originalModelId,
			language: readActiveLanguage(ctx),
		});
		const startedAt = Date.now();
		try {
			const res = await callModel(model, prompt, ctx);
			if (!res?.text) {
				if (manual) ctx.ui.notify("Spokesman rewrite produced no output.", "warning");
				return undefined;
			}
			return {
				model,
				data: {
					...(targetEntryId ? { targetEntryId } : {}),
					originalText,
					rewrittenText: res.text,
					originalModel: originalModelId,
					spokesmanModel: model.id,
					spokesmanProvider: model.provider,
					mode: "always",
					signals: [manual ? "manual" : "always"],
					usage: res.usage,
					provider: res.provider ?? model.provider,
					durationMs: Date.now() - startedAt,
					timestamp: Date.now(),
				},
			};
		} catch (error) {
			if (manual) ctx.ui.notify(`Spokesman rewrite failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			return undefined;
		}
	}

	pi.on("message_end", async (event, ctx) => {
		if (!isEligible(ctx) || event.message.role !== "assistant") return undefined;
		const msg = event.message;
		if (msg.stopReason !== "stop" || !Array.isArray(msg.content) || msg.content.some((p) => p.type === "toolCall")) return undefined;
		const rawText = extractText(msg.content).trim();
		if (!rawText || hasMarker(rawText)) return undefined;

		const override = readSessionOverride(ctx);
		if (override === null) return undefined;
		const configured = await readConfig(ctx, host);
		const activeSpec = override ?? configured.default;
		if (!activeSpec) return undefined;

		const originalModelId = msg.model || ctx.model?.id || "assistant";
		const originalProvider = msg.provider || ctx.model?.provider;
		if (!isMainModelEnabled(configured.mainModels, { id: msg.model || ctx.model?.id, provider: originalProvider })) return undefined;

		const rewrite = await performRewrite({ ctx, activeSpec, originalText: rawText, originalModelId, originalProvider });
		if (!rewrite) return undefined;
		pendingRewrite = rewrite.data;
		const nonText = msg.content.filter((p) => p.type !== "text");
		const replaced: TextContent = { type: "text", text: `${HIDDEN_ORIGINAL_MARKER}${rewrite.data.rewrittenText}` };
		return { message: { ...msg, content: [...nonText, replaced] } };
	});

	pi.on("turn_end", async (event) => {
		if (!pendingRewrite) return undefined;
		const rewrite = pendingRewrite;
		pendingRewrite = undefined;
		const data: SpokesmanRewriteData = { ...rewrite, targetEntryId: event.messageEntryId };
		return {
			entries: [...event.entries, { type: "custom", customType: SPOKESMAN_REWRITE_ENTRY, data }],
		};
	});

	/** The messages with every rewritten reply as the transcript shows it and no marker, or undefined if none changes. */
	function withRewrites(
		contextMessages: ContextEvent["messages"],
		branch: SessionEntry[],
	): ContextEvent["messages"] | undefined {
		const rewritesByTarget = new Map<string, string>();
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== SPOKESMAN_REWRITE_ENTRY) continue;
			const data = entry.data as SpokesmanRewriteData | undefined;
			if (data?.targetEntryId && data.rewrittenText) rewritesByTarget.set(data.targetEntryId, data.rewrittenText);
		}
		const hasAnyMarker = contextMessages.some(
			(m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => b.type === "text" && hasMarker(b.text)),
		);
		if (rewritesByTarget.size === 0 && !hasAnyMarker) return undefined;

		let contextEntries: readonly SessionEntry[] = branch;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type !== "compaction") continue;
			const firstKept = branch.findIndex((kept) => kept.id === entry.firstKeptEntryId);
			contextEntries = [...(firstKept >= 0 && firstKept < i ? branch.slice(firstKept, i) : []), ...branch.slice(i + 1)];
			break;
		}
		const assistantEntries = contextEntries.filter(
			(e): e is SessionEntry & { type: "message"; message: AssistantMessage } =>
				e.type === "message" && e.message.role === "assistant",
		);

		let changed = false;
		let cursor = 0;
		const messages = contextMessages.map((message) => {
			if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
			const idx = assistantEntries.findIndex(
				(entry, i) => i >= cursor && typeof message.timestamp === "number" && entry.message.timestamp === message.timestamp,
			);
			const branchEntry = idx >= 0 ? assistantEntries[idx] : undefined;
			if (idx >= 0) cursor = idx + 1;
			const targetRewrite = branchEntry ? rewritesByTarget.get(branchEntry.id) : undefined;

			let modified = false;
			let emitted = false;
			const nextContent: AssistantMessage["content"] = [];
			for (const block of message.content) {
				if (block.type !== "text") {
					nextContent.push(block);
					continue;
				}
				if (targetRewrite !== undefined) {
					if (emitted) { modified = true; continue; }
					emitted = true;
					if (block.text !== targetRewrite) { modified = true; nextContent.push({ ...block, text: targetRewrite }); }
					else nextContent.push(block);
				} else if (hasMarker(block.text)) {
					modified = true;
					nextContent.push({ ...block, text: stripMarker(block.text) });
				} else {
					nextContent.push(block);
				}
			}
			if (!modified) return message;
			changed = true;
			return { ...message, content: nextContent } as Message;
		});
		return changed ? messages : undefined;
	}

	pi.on("context", (event, ctx) => {
		const messages = withRewrites(event.messages, ctx.sessionManager.getBranch());
		return messages ? { messages } : undefined;
	});

	pi.events?.on(COMPACTION_CONTEXT_EVENT, (data) => {
		const request = data as { messages: ContextEvent["messages"]; entries: SessionEntry[] };
		request.messages = withRewrites(request.messages, request.entries) ?? request.messages;
	});

	pi.registerCommand("spokesman", {
		description: "Configure or run the spokesman rewrite model: /spokesman [<model> | rewrite [<model>] | off | for [<pattern>... | all] | default [<model> | off] | status]",
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "spokesman", kind: "extension", extension: "spokesman" });
			if (!isEligible(ctx)) {
				ctx.ui.notify("/spokesman works only in top-level TUI and RPC sessions.", "warning");
				return;
			}
			const raw = args.trim();
			const configured = await readConfig(ctx, host);
			const refuseWrite = (): boolean => {
				if (!configured.invalid) return false;
				ctx.ui.notify(`Not writing ${configPath(host)}: the file is invalid. Fix or delete it, then retry.`, "warning");
				return true;
			};

			if (!raw || raw.toLowerCase() === "status") {
				const active = activeSpecOf(ctx, configured);
				const rewrites = new Set(
					ctx.sessionManager.getBranch()
						.filter((e): e is CustomEntry<SpokesmanRewriteData> => e.type === "custom" && e.customType === SPOKESMAN_REWRITE_ENTRY)
						.map((e) => e.data?.targetEntryId ?? e.id),
				).size;
				ctx.ui.notify(
					[
						`Active spokesman: ${active ?? "off"}`,
						`Default for new sessions: ${configured.default ?? "off"}`,
						`Main models: ${configured.mainModels?.join(", ") ?? "all"}`,
						`Session rewrites: ${rewrites}`,
					].join("\n"),
					"info",
				);
				return;
			}

			const forMatch = /^for(?:\s+([\s\S]+))?$/i.exec(raw);
			if (forMatch) {
				const rest = forMatch[1]?.trim();
				if (!rest) {
					ctx.ui.notify(`Spokesman runs for main models: ${configured.mainModels?.join(", ") ?? "all"}.`, "info");
					return;
				}
				const mainModels = rest.toLowerCase() === "all" ? undefined : parseMainModels(rest.split(/[\s,]+/).filter(Boolean));
				if (rest.toLowerCase() !== "all" && !mainModels?.length) {
					ctx.ui.notify('Invalid main-model pattern. Provide model ids or globs like "gpt-6-*" or "openai/*".', "warning");
					return;
				}
				if (refuseWrite()) return;
				await writeConfig({ default: configured.default, mainModels }, host);
				ctx.ui.notify(`Spokesman now runs for main models: ${mainModels?.join(", ") ?? "all"}.`, "info");
				return;
			}

			const defaultMatch = /^default(?:\s+([\s\S]+))?$/i.exec(raw);
			if (defaultMatch) {
				const rest = defaultMatch[1]?.trim();
				if (!rest) {
					ctx.ui.notify(`Default for new sessions: ${configured.default ?? "off"}.`, "info");
					return;
				}
				if (rest.toLowerCase() === "off") {
					if (refuseWrite()) return;
					await writeConfig({ mainModels: configured.mainModels }, host);
					ctx.ui.notify("Removed the default spokesman for new sessions.", "info");
					return;
				}
				const spec = validModelSpec(rest);
				if (!spec) { ctx.ui.notify(INVALID_MODEL_WARNING, "warning"); return; }
				if (refuseWrite()) return;
				await writeConfig({ default: spec, mainModels: configured.mainModels }, host);
				ctx.ui.notify(`Default spokesman set to ${spec}.`, "info");
				return;
			}

			if (raw.toLowerCase() === "off") {
				pi.appendEntry<SpokesmanSessionEntry>(SPOKESMAN_STATE_ENTRY, { active: null });
				ctx.ui.notify("Spokesman disabled for this session.", "info");
				return;
			}

			const rewriteMatch = /^rewrite(?:\s+([\s\S]+))?$/i.exec(raw);
			if (rewriteMatch) {
				const activeSpec = rewriteMatch[1]?.trim() || activeSpecOf(ctx, configured);
				if (!activeSpec) {
					ctx.ui.notify("No spokesman model is active. Configure one with /spokesman <model> first.", "warning");
					return;
				}
				const branch = ctx.sessionManager.getBranch();
				let target: (SessionEntry & { type: "message"; message: AssistantMessage }) | undefined;
				for (let i = branch.length - 1; i >= 0; i--) {
					const e = branch[i]!;
					if (e.type === "message" && e.message.role === "assistant" && !(Array.isArray(e.message.content) && e.message.content.some((p) => p.type === "toolCall")) && extractText(e.message.content).trim()) {
						target = e as SessionEntry & { type: "message"; message: AssistantMessage };
						break;
					}
				}
				if (!target) {
					ctx.ui.notify("No assistant response found on the current branch to rewrite.", "warning");
					return;
				}
				let originalText = stripMarker(extractText(target.message.content)).trim();
				for (let i = branch.length - 1; i >= 0; i--) {
					const e = branch[i]!;
					if (e.type === "custom" && e.customType === SPOKESMAN_REWRITE_ENTRY) {
						const d = e.data as SpokesmanRewriteData | undefined;
						if (d?.targetEntryId === target.id && d.originalText) { originalText = d.originalText; break; }
					}
				}
				const rewrite = await performRewrite({
					ctx,
					activeSpec,
					originalText,
					originalModelId: target.message.model || ctx.model?.id || "assistant",
					originalProvider: target.message.provider || ctx.model?.provider,
					targetEntryId: target.id,
					manual: true,
				});
				if (!rewrite) return;
				pi.appendEntry<SpokesmanRewriteData>(SPOKESMAN_REWRITE_ENTRY, rewrite.data);
				ctx.ui.notify(`Rewrote the latest response with ${rewrite.model.id}.`, "info");
				return;
			}

			const spec = validModelSpec(raw);
			if (!spec) { ctx.ui.notify(INVALID_MODEL_WARNING, "warning"); return; }
			pi.appendEntry<SpokesmanSessionEntry>(SPOKESMAN_STATE_ENTRY, { active: spec });
			ctx.ui.notify(`Spokesman set to ${spec} for this session.`, "info");
		},
	});
	};
}

export default function spokesmanExtension(pi: ExtensionAPI): void {
	createModule()(pi);
}
