import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	checkBotFirstTurnPromptBudget,
	checkBotFirstTurnSchemaBudget,
	deriveBotCompactionPolicy,
	evaluateBotContextWindowBudget,
	formatPinnedMemoryBlock,
	PINNED_MEMORY_WRAPPER_BYTES,
} from "../src/admission.ts";
import { deriveDoName, signCloudConvHeaders, utf8ByteLength } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { LIVE_LINKS_PROMPT } from "../src/live-links.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import {
	buildBotFirstTurnPersonaPrompt,
	LANGUAGE_KEEP_CODE,
	languageSectionText,
	measureBotFirstTurnPersonaBytes,
	measureRegisteredToolSchemasBytes,
	PIKA_CLOUD_BASE_PROMPT,
} from "../src/tools.ts";
import {
	BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
	BOT_PROMPT_BUDGET_TOKENS,
	type CloudDataAccessMode,
	type CloudModelDescriptor,
	type CloudOwnerKind,
	type Env,
	type PolicyEffect,
	SOUL_MD_MAX_BYTES,
	type TrustClass,
} from "../src/types.ts";

const typedEnv = env as unknown as Env;
const DOCS_SECRET = "item47-docs-secret";

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-item47",
	name: "GPT Item47",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 4_096,
};

function makeAssistant(
	model: Model<Api>,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 15,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 25,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

async function signedFetch(
	uid: string,
	convId: string,
	method: string,
	actionPath: string,
	opts?: { body?: unknown; scopeExtra?: string },
): Promise<Response> {
	const headers = await signCloudConvHeaders(typedEnv, {
		dir: "e2c",
		uid,
		convId,
		method,
		relPath: actionPath,
		scopeExtra: opts?.scopeExtra,
	});
	return SELF.fetch(
		`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}`,
		{
			method,
			headers: {
				...headers,
				...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
			},
			...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
		},
	);
}

async function configureMockEdge(patch: Record<string, unknown>): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

async function resetMockEdge(): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
}

async function waitForStatus(
	uid: string,
	convId: string,
	expected: string,
	timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
	const start = Date.now();
	for (;;) {
		const res = await signedFetch(uid, convId, "GET", "/status");
		const json = (await res.json()) as Record<string, unknown>;
		if (json.status === expected) return json;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for status=${expected}, got ${JSON.stringify(json)}`);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

async function initConv(
	uid: string,
	convId: string,
	opts?: {
		ownerKind?: CloudOwnerKind;
		botId?: string | null;
		trustClass?: TrustClass;
		projectId?: string | null;
		botEpoch?: number;
		soulMd?: string | null;
		toolEffects?: Record<string, PolicyEffect> | null;
		allowedMemoryScopes?: string[] | null;
		tools?: { memory?: boolean; web?: boolean; mcp?: boolean; browser?: boolean; nodes?: boolean; waits?: boolean };
		dataAccessMode?: CloudDataAccessMode;
		paused?: boolean;
		docsService?: Fetcher;
		modelMeta?: CloudModelDescriptor;
		language?: string | null;
	},
): Promise<DurableObjectStub> {
	const nonce = `nonce-${convId}`;
	const ownerKind = opts?.ownerKind ?? "human";
	const botId = opts?.botId ?? (ownerKind === "human" ? null : "bot_item47");
	const trustClass = opts?.trustClass ?? "owner_trusted";
	const projectId = opts?.projectId ?? null;
	const botEpoch = opts?.botEpoch ?? 1;
	const modelMeta = opts?.modelMeta ?? MODEL_META;
	const language = opts?.language ?? null;
	const tools = {
		memory: true,
		web: false,
		mcp: false,
		browser: false,
		...(opts?.tools ?? {}),
	};
	const dataAccessMode = opts?.dataAccessMode ?? (tools.web || tools.mcp ? "external_tools" : "unrestricted");

	await configureMockEdge({
		configResponse: {
			status: 200,
			body: {
				conversationId: convId,
				lifecycleState: "active",
				initNonce: nonce,
				configRevision: 1,
				archiveEpoch: 1,
				sessionId: `sess-${convId}`,
				dataAccessMode,
				paused: opts?.paused ?? false,
				ownerKind,
				botId,
				botEpoch,
				trustClass,
				projectId,
				soulMd: opts?.soulMd ?? null,
				toolEffects: opts?.toolEffects ?? null,
				allowedMemoryScopes: opts?.allowedMemoryScopes ?? null,
				language,
				provider: modelMeta.provider,
				model: modelMeta.id,
				snapshotRev: 7,
				thinking: "off",
				serviceTier: "standard",
				tools,
				modelMeta,
				magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
			},
		},
	});

	const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
	if (opts?.docsService) {
		await runInDurableObject(stub, (instance: ConversationDO) => {
			const target = instance as unknown as { env: Env };
			target.env = { ...target.env, PIKA_DOCS: opts.docsService, PIKA_DOCS_SECRET: DOCS_SECRET };
		});
	}

	const resp = await signedFetch(uid, convId, "POST", "/__internal/init", {
		scopeExtra: nonce,
		body: {
			uid,
			conversationId: convId,
			initNonce: nonce,
			sessionId: `sess-${convId}`,
			ownerKind,
			botId,
			trustClass,
			projectId,
			botEpoch,
			soulMd: opts?.soulMd ?? undefined,
			toolEffects: opts?.toolEffects ?? undefined,
			allowedMemoryScopes: opts?.allowedMemoryScopes ?? undefined,
			language: language ?? undefined,
			tools,
			dataAccessMode,
			modelMeta,
		},
	});
	expect(resp.status).toBe(200);
	return stub;
}

interface CapturedRun {
	toolNames: string[];
	sections: Record<string, string | null>;
	userText: string;
}

function captureRun(ctx: { messages: ReadonlyArray<{ role: string; content?: unknown; sections?: Record<string, string | null>; toolsAdded?: ReadonlyArray<{ name: string }> }> }): CapturedRun {
	const sysMsgs = ctx.messages.filter((m) => m.role === "system");
	const addedTools = sysMsgs.flatMap((m) => m.toolsAdded ?? []);
	const sections: Record<string, string | null> = {};
	for (const msg of sysMsgs) {
		if (!msg.sections) continue;
		for (const [key, value] of Object.entries(msg.sections)) sections[key] = value;
	}
	const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
	let userText = "";
	if (lastUser) {
		const content = lastUser.content;
		if (typeof content === "string") {
			userText = content;
		} else if (Array.isArray(content)) {
			userText = content
				.filter((b): b is { type: "text"; text: string } => !!b && typeof b === "object" && (b as { type?: unknown }).type === "text")
				.map((b) => b.text)
				.join("\n");
		}
	}
	return { toolNames: addedTools.map((t) => t.name).sort(), sections, userText };
}

function installCapturingProvider(runs: CapturedRun[], reply = "ok"): void {
	setTestProviderStreamFactory((model, ctx) => {
		runs.push(captureRun(ctx as never));
		const s = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const msg = makeAssistant(model, [{ type: "text", text: reply }]);
			s.push({ type: "done", reason: "stop", message: msg });
			s.end(msg);
		});
		return s;
	});
}

// Full Rust `resolve_conversation_tool_effects` map for `Proposer × OwnerSchedule × OwnerTrusted`
// (all 36 `CONVERSATION_RUNTIME_TOOLS`; `memory_forget` denied by Proposer, everything else
// allow/ask). `document_upload` is allowed in the Rust map but not registered in `pika-conv`, so
// selected registered tools = 36 with `PIKA_DOCS` bound and 26 without documents.
const PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS: Record<string, PolicyEffect> = {
	document_list: "allow",
	document_create: "allow",
	document_read: "allow",
	document_links: "allow",
	document_picture: "allow",
	document_output: "allow",
	document_comments: "allow",
	document_reply: "allow",
	document_edit: "ask",
	document_script: "ask",
	document_upload: "allow",
	memory_read: "allow",
	memory_save: "ask",
	memory_forget: "deny",
	recall_search: "allow",
	recall_read: "allow",
	recall_herder: "allow",
	bot_ask: "allow",
	bot_item: "allow",
	agent_answer: "allow",
	bot_propose_memory: "allow",
	wait_create: "allow",
	wait_cancel: "allow",
	room_read: "allow",
	room_post: "allow",
	relay_room: "allow",
	relay_list: "allow",
	relay_status: "allow",
	relay_send: "allow",
	mcp__magpie_web_search__web_search: "allow",
	cloud_mcp_list_tools: "allow",
	cloud_mcp_call: "ask",
	node_list: "allow",
	worktree_create: "allow",
	agent_spawn: "allow",
	agent_send: "allow",
	agent_status: "allow",
	agent_stop: "allow",
};

const REGISTERED_DOC_TOOL_NAMES = new Set([
	"document_list",
	"document_create",
	"document_read",
	"document_links",
	"document_picture",
	"document_script",
	"document_edit",
	"document_output",
	"document_comments",
	"document_reply",
]);

const REGISTERED_NON_DOC_TOOL_NAMES = new Set([
	"memory_read",
	"memory_save",
	"memory_forget",
	"recall_search",
	"recall_read",
	"recall_herder",
	"bot_ask",
	"bot_item",
	"agent_answer",
	"bot_propose_memory",
	"wait_create",
	"wait_cancel",
	"room_read",
	"room_post",
	"relay_room",
	"relay_list",
	"relay_status",
	"relay_send",
	"mcp__magpie_web_search__web_search",
	"cloud_mcp_list_tools",
	"cloud_mcp_call",
	"node_list",
	"worktree_create",
	"agent_spawn",
	"agent_send",
	"agent_status",
	"agent_stop",
]);

const EXPECTED_OWNER_SCHEDULE_36_TOOLS = [
	"agent_send",
	"agent_spawn",
	"agent_status",
	"agent_stop",
	"bot_propose_memory",
	"bot_ask",
	"bot_item",
	"agent_answer",
	"cloud_mcp_call",
	"cloud_mcp_list_tools",
	"document_comments",
	"document_create",
	"document_edit",
	"document_links",
	"document_list",
	"document_output",
	"document_picture",
	"document_read",
	"document_reply",
	"document_script",
	"mcp__magpie_web_search__web_search",
	"memory_read",
	"memory_save",
	"node_list",
	"recall_herder",
	"recall_read",
	"recall_search",
	"relay_list",
	"relay_room",
	"relay_send",
	"relay_status",
	"room_post",
	"room_read",
	"wait_cancel",
	"wait_create",
	"worktree_create",
].sort();

const EXPECTED_OWNER_SCHEDULE_26_TOOLS = EXPECTED_OWNER_SCHEDULE_36_TOOLS.filter(
	(name) => !REGISTERED_DOC_TOOL_NAMES.has(name),
);

// Full Rust `resolve_conversation_tool_effects` map for `Operator × OwnerSchedule × OwnerTrusted`:
// the Proposer map plus the Operator preset's own changes (`document_edit`, `document_script`,
// `memory_save` and `cloud_mcp_call` allowed, `memory_forget` ask). `document_upload` is still
// not registered in `pika-conv`, so selected registered tools = 37 with `PIKA_DOCS` bound.
const OPERATOR_OWNER_SCHEDULE_TOOL_EFFECTS: Record<string, PolicyEffect> = {
	...PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
	document_edit: "allow",
	document_script: "allow",
	memory_save: "allow",
	memory_forget: "ask",
	cloud_mcp_call: "allow",
};

const EXPECTED_OPERATOR_OWNER_SCHEDULE_37_TOOLS = [...EXPECTED_OWNER_SCHEDULE_36_TOOLS, "memory_forget"].sort();

function expectedSelectedToolNames(
	effects: Record<string, PolicyEffect>,
	docsAvailable: boolean,
	allowedMemoryScopes: readonly string[] = [],
): string[] {
	const names = new Set<string>();
	for (const [name, effect] of Object.entries(effects)) {
		if (effect !== "allow" && effect !== "ask") continue;
		if (REGISTERED_DOC_TOOL_NAMES.has(name)) {
			if (docsAvailable) names.add(name);
		} else if (REGISTERED_NON_DOC_TOOL_NAMES.has(name)) {
			names.add(name);
		}
	}
	if (allowedMemoryScopes.length > 0) {
		names.add("memory_read");
		names.add("memory_save");
	}
	return [...names].sort();
}

const PROPOSER_LOOK_AROUND_TOOL_EFFECTS: Record<string, PolicyEffect> = {
	document_list: "allow",
	document_create: "deny",
	document_read: "allow",
	document_links: "allow",
	document_picture: "allow",
	document_output: "allow",
	document_comments: "allow",
	document_reply: "deny",
	document_edit: "deny",
	document_script: "deny",
	document_upload: "deny",
	memory_read: "deny",
	memory_save: "deny",
	memory_forget: "deny",
	recall_search: "allow",
	recall_read: "allow",
	recall_herder: "allow",
	bot_ask: "allow",
	bot_item: "deny",
	agent_answer: "allow",
	bot_propose_memory: "allow",
	wait_create: "allow",
	wait_cancel: "allow",
	room_read: "allow",
	room_post: "deny",
	relay_room: "deny",
	relay_list: "allow",
	relay_status: "allow",
	relay_send: "deny",
	mcp__magpie_web_search__web_search: "deny",
	cloud_mcp_list_tools: "deny",
	cloud_mcp_call: "deny",
	node_list: "allow",
	worktree_create: "deny",
	agent_spawn: "deny",
	agent_send: "deny",
	agent_status: "allow",
	agent_stop: "allow",
};

const PROPOSER_WEBHOOK_TOOL_EFFECTS: Record<string, PolicyEffect> = {
	document_list: "allow",
	document_create: "deny",
	document_read: "allow",
	document_links: "allow",
	document_picture: "allow",
	document_output: "allow",
	document_comments: "allow",
	document_reply: "allow",
	document_edit: "ask",
	document_script: "ask",
	document_upload: "deny",
	memory_read: "deny",
	memory_save: "deny",
	memory_forget: "deny",
	recall_search: "deny",
	recall_read: "deny",
	recall_herder: "deny",
	bot_ask: "allow",
	bot_item: "deny",
	agent_answer: "allow",
	bot_propose_memory: "allow",
	wait_create: "allow",
	wait_cancel: "allow",
	room_read: "deny",
	room_post: "ask",
	relay_room: "ask",
	relay_list: "allow",
	relay_status: "deny",
	relay_send: "deny",
	mcp__magpie_web_search__web_search: "ask",
	cloud_mcp_list_tools: "deny",
	cloud_mcp_call: "ask",
	node_list: "allow",
	worktree_create: "ask",
	agent_spawn: "ask",
	agent_send: "ask",
	agent_status: "allow",
	agent_stop: "allow",
};

const PROPOSER_ROOM_NON_OWNER_TOOL_EFFECTS: Record<string, PolicyEffect> = {
	...PROPOSER_WEBHOOK_TOOL_EFFECTS,
	room_read: "allow",
	room_post: "allow",
	relay_room: "allow",
	relay_list: "allow",
};

const PROPOSER_OWNER_DOC_BATCH_TOOL_EFFECTS: Record<string, PolicyEffect> = {
	...PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
	bot_item: "deny",
	agent_answer: "deny",
	room_read: "deny",
	room_post: "deny",
	relay_room: "deny",
	relay_list: "deny",
	relay_status: "deny",
	relay_send: "deny",
};

const PROPOSER_OWNER_DOC_BATCH_NARROWED_TOOL_EFFECTS: Record<string, PolicyEffect> = Object.fromEntries(
	Object.entries(PROPOSER_OWNER_DOC_BATCH_TOOL_EFFECTS).map(([tool, effect]) => {
		const keep =
			tool.startsWith("document_") ||
			["memory_read", "memory_save", "bot_ask", "bot_propose_memory"].includes(tool);
		return [tool, keep ? effect : "deny"];
	}),
) as Record<string, PolicyEffect>;

const fakeDocs = {
	fetch: async () => Response.json({ items: [] }),
} as unknown as Fetcher;

describe("Item 47 — Bot first-turn prompt budget & model-aware context admission", () => {
	beforeEach(async () => {
		await resetMockEdge();
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	it("separates the 4,096 persona/memory allowance from the 12,288 tool schema ceiling with exact delimiters and LANGUAGE_KEEP_CODE", () => {
		const pinnedLanguage = "简体中文";
		const soul = "Careful reviewer persona.";
		const persona = buildBotFirstTurnPersonaPrompt({ pinnedLanguage, soulMd: soul });
		expect(persona.combinedSystemText).toBe(
			`<pika_cloud>\n${PIKA_CLOUD_BASE_PROMPT}\n</pika_cloud>\n\n<soul>\n${soul}\n</soul>\n\n<language>\n${languageSectionText(pinnedLanguage)}\n</language>\n\n<live_links>\n${LIVE_LINKS_PROMPT}\n</live_links>`,
		);
		expect(persona.languageText).toContain(LANGUAGE_KEEP_CODE);
		expect(persona.languageText).toContain(pinnedLanguage);
		const measured = measureBotFirstTurnPersonaBytes({ pinnedLanguage, soulMd: soul });
		expect(measured.totalFixedBytes).toBe(utf8ByteLength(persona.combinedSystemText));
		expect(measured.baseSystemBytes + measured.soulMdBytes).toBe(measured.totalFixedBytes);
		// Exact non-ASCII language section bytes include section tags + separator.
		expect(measureBotFirstTurnPersonaBytes({ pinnedLanguage, soulMd: null }).baseSystemBytes).toBe(
			utf8ByteLength(`<pika_cloud>\n${PIKA_CLOUD_BASE_PROMPT}\n</pika_cloud>\n\n<language>\n${languageSectionText(pinnedLanguage)}\n</language>\n\n<live_links>\n${LIVE_LINKS_PROMPT}\n</live_links>`),
		);

		// Real 36-tool schema bytes = 25,635 B = 8,545 est. tokens (<= 12,288 schema ceiling).
		const schemaBytes35 = 26_190;
		expect(measureRegisteredToolSchemasBytes([])).toBe(2);
		expect(checkBotFirstTurnSchemaBudget(schemaBytes35)).toEqual({
			ok: true,
			schemaTokens: 8_730,
			limitTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
		});
		expect(checkBotFirstTurnSchemaBudget(BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS * 3)).toMatchObject({ ok: true });
		expect(checkBotFirstTurnSchemaBudget(BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS * 3 + 1)).toEqual({
			ok: false,
			schemaTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS + 1,
			limitTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
		});

		// Persona exact boundary: base + soul = 12,288 B => 4,096 tokens; +1 B => reject.
		expect(
			checkBotFirstTurnPromptBudget({
				baseSystemBytes: 288,
				toolSchemasBytes: schemaBytes35,
				soulMdBytes: 12_000,
			}),
		).toMatchObject({
			ok: true,
			fixedTokens: BOT_PROMPT_BUDGET_TOKENS,
			limitTokens: BOT_PROMPT_BUDGET_TOKENS,
			schemaTokens: 8_730,
			schemaLimitTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
			remainingBytes: 0,
		});
		expect(
			checkBotFirstTurnPromptBudget({
				baseSystemBytes: 289,
				toolSchemasBytes: schemaBytes35,
				soulMdBytes: 12_000,
			}),
		).toMatchObject({
			ok: false,
			reason: "persona_budget_exceeded",
			fixedTokens: 4_097,
			limitTokens: BOT_PROMPT_BUDGET_TOKENS,
		});
		// Oversized SOUL.md (> 4,096 estimated tokens on its own) still fails persona budget.
		expect(
			checkBotFirstTurnPromptBudget({
				baseSystemBytes: 216,
				toolSchemasBytes: schemaBytes35,
				soulMdBytes: 12_289,
			}),
		).toMatchObject({ ok: false, reason: "persona_budget_exceeded" });
		// Oversized schema set (> 12,288 est. tokens) fails schema budget independently, measured
		// from real tool declaration JSON bytes (including array/object delimiters).
		expect(
			checkBotFirstTurnPromptBudget({
				baseSystemBytes: 216,
				toolSchemasBytes: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS * 3 + 1,
				soulMdBytes: 0,
			}),
		).toMatchObject({
			ok: false,
			reason: "schema_budget_exceeded",
			schemaTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS + 1,
			schemaLimitTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
		});
		const hugeSchemaBytes = measureRegisteredToolSchemasBytes([
			{ name: "huge_tool", description: "x".repeat(37_000), parameters: { type: "object" } },
		]);
		expect(hugeSchemaBytes).toBeGreaterThan(BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS * 3);
		expect(checkBotFirstTurnSchemaBudget(hugeSchemaBytes).ok).toBe(false);
		expect(
			checkBotFirstTurnPromptBudget({
				baseSystemBytes: 216,
				toolSchemasBytes: hugeSchemaBytes,
				soulMdBytes: 0,
			}),
		).toMatchObject({ ok: false, reason: "schema_budget_exceeded" });

		// Model-aware headroom: 16,384 context - 4,096 output reserve = 12,288 tokens; a schema +
		// persona reserve at/above that leaves zero viable input room and is rejected.
		expect(
			evaluateBotContextWindowBudget(
				{ ...MODEL_META, contextWindow: 16_384, maxTokens: 4_096 },
				BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
			),
		).toMatchObject({
			hasWindow: true,
			ok: false,
			headroomTokens: 0,
			availableInputTokens: 0,
			reserveTokens: 12_288,
		});
		expect(
			evaluateBotContextWindowBudget(
				{ ...MODEL_META, contextWindow: 16_384, maxTokens: 4_096 },
				12_287,
			),
		).toMatchObject({ hasWindow: true, ok: true, headroomTokens: 1, availableInputTokens: 1 });

		// Pinned memory truncates cleanly inside the remaining persona bytes including wrapper delimiters.
		const zhWithSoul = measureBotFirstTurnPersonaBytes({
			pinnedLanguage,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
		});
		const trunc = checkBotFirstTurnPromptBudget({
			baseSystemBytes: zhWithSoul.baseSystemBytes,
			toolSchemasBytes: schemaBytes35,
			soulMdBytes: zhWithSoul.soulMdBytes,
			pinnedMemory: "P".repeat(8_000),
		});
		expect(trunc.ok).toBe(true);
		if (trunc.ok) {
			expect(trunc.wasTruncated).toBe(true);
			expect(trunc.remainingBytes).toBe(BOT_PROMPT_BUDGET_TOKENS * 3 - zhWithSoul.totalFixedBytes);
			const maxPinnedContent = trunc.remainingBytes - PINNED_MEMORY_WRAPPER_BYTES;
			expect(maxPinnedContent).toBeGreaterThan(0);
			expect(utf8ByteLength(trunc.pinnedMemory!)).toBeLessThanOrEqual(maxPinnedContent);
			expect(
				zhWithSoul.totalFixedBytes + utf8ByteLength(formatPinnedMemoryBlock(trunc.pinnedMemory!)),
			).toBeLessThanOrEqual(BOT_PROMPT_BUDGET_TOKENS * 3);
		}
	});

	it("real Rust proposer owner_schedule contract: 36 tools with docs / 26 without pass first turn with empty and 8 KiB SOUL", async () => {
		expect(Object.keys(PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS)).toHaveLength(38);
		const allowAsk = Object.entries(PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS)
			.filter(([, effect]) => effect === "allow" || effect === "ask")
			.map(([name]) => name);
		expect(allowAsk).toHaveLength(37);
		expect(PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS.memory_forget).toBe("deny");
		expect(EXPECTED_OWNER_SCHEDULE_36_TOOLS).toHaveLength(36);
		expect(EXPECTED_OWNER_SCHEDULE_26_TOOLS).toHaveLength(26);
		expect(expectedSelectedToolNames(PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS, true)).toEqual(
			EXPECTED_OWNER_SCHEDULE_36_TOOLS,
		);
		expect(expectedSelectedToolNames(PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS, false)).toEqual(
			EXPECTED_OWNER_SCHEDULE_26_TOOLS,
		);

		const uid = "alice";
		const runs: CapturedRun[] = [];
		installCapturingProvider(runs, "Scheduled turn done.");

		const cases: Array<{
			convId: string;
			ownerKind: CloudOwnerKind;
			docs: boolean;
			soulMd: string;
			pinnedMemory: string;
			expectedTools: string[];
			expectTruncated: boolean;
		}> = [
			{
				convId: "cc_item47_sched_docs_empty",
				ownerKind: "bot_persistent",
				docs: true,
				soulMd: "",
				pinnedMemory: "Pinned preference.",
				expectedTools: EXPECTED_OWNER_SCHEDULE_36_TOOLS,
				expectTruncated: false,
			},
			{
				convId: "cc_item47_sched_docs_soul8k",
				ownerKind: "bot_persistent",
				docs: true,
				soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
				pinnedMemory: "P".repeat(8_000),
				expectedTools: EXPECTED_OWNER_SCHEDULE_36_TOOLS,
				expectTruncated: true,
			},
			{
				convId: "cc_item47_fresh_nodocs_empty",
				ownerKind: "bot_automated",
				docs: false,
				soulMd: "",
				pinnedMemory: "",
				expectedTools: EXPECTED_OWNER_SCHEDULE_26_TOOLS,
				expectTruncated: false,
			},
			{
				convId: "cc_item47_fresh_nodocs_soul8k",
				ownerKind: "bot_automated",
				docs: false,
				soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
				pinnedMemory: "P".repeat(8_000),
				expectedTools: EXPECTED_OWNER_SCHEDULE_26_TOOLS,
				expectTruncated: true,
			},
		];

		for (const c of cases) {
			await initConv(uid, c.convId, {
				ownerKind: c.ownerKind,
				botId: "bot_item47_schedule",
				botEpoch: 1,
				soulMd: c.soulMd,
				toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
				docsService: c.docs ? fakeDocs : undefined,
			});
			const admit = await signedFetch(uid, c.convId, "POST", "/__internal/admit", {
				body: {
					producer: "schedule",
					occurrenceId: `occ-${c.convId}`,
					kind: "schedule",
					triggerKind: "owner_schedule",
					trustClass: "owner_trusted",
					botEpoch: 1,
					pinnedMemory: c.pinnedMemory || undefined,
					text: "Run scheduled job.",
				},
			});
			expect(admit.status, c.convId).toBe(200);
			expect(await admit.json()).toMatchObject({ ok: true, admitted: true, deduplicated: false });
			await waitForStatus(uid, c.convId, "idle");

			const run = runs[runs.length - 1]!;
			expect(run.toolNames, c.convId).toEqual(c.expectedTools);
			expect(run.toolNames.length, c.convId).toBe(c.docs ? 36 : 26);
			expect(run.sections.pika_cloud).toContain(PIKA_CLOUD_BASE_PROMPT);
			if (c.soulMd) {
				expect(run.sections.soul).toContain("<soul>");
				expect(run.sections.soul).toContain(c.soulMd.slice(0, 32));
			} else {
				expect(run.sections.soul).toBeUndefined();
			}
			if (c.pinnedMemory) {
				expect(run.userText).toContain("<pinned_memory>");
				expect(run.userText.includes("...[pinned memory truncated]")).toBe(c.expectTruncated);
				const pinnedMatch = run.userText.match(/<pinned_memory>\n([\s\S]*?)\n<\/pinned_memory>/);
				expect(pinnedMatch).not.toBeNull();
				const personaBytes = measureBotFirstTurnPersonaBytes({ pinnedLanguage: null, soulMd: c.soulMd });
				const pinnedContentBytes = utf8ByteLength(pinnedMatch![1]!);
				expect(pinnedContentBytes).toBeLessThanOrEqual(
					BOT_PROMPT_BUDGET_TOKENS * 3 - personaBytes.totalFixedBytes - PINNED_MEMORY_WRAPPER_BYTES,
				);
			}
		}
	});

	it("real Rust operator owner_schedule contract: 37 tools with docs and 8,969 schema tokens", async () => {
		expect(Object.keys(OPERATOR_OWNER_SCHEDULE_TOOL_EFFECTS)).toHaveLength(38);
		const allowAsk = Object.entries(OPERATOR_OWNER_SCHEDULE_TOOL_EFFECTS)
			.filter(([, effect]) => effect === "allow" || effect === "ask")
			.map(([name]) => name);
		expect(allowAsk).toHaveLength(38);
		expect(OPERATOR_OWNER_SCHEDULE_TOOL_EFFECTS.memory_forget).toBe("ask");
		expect(EXPECTED_OPERATOR_OWNER_SCHEDULE_37_TOOLS).toHaveLength(37);
		expect(expectedSelectedToolNames(OPERATOR_OWNER_SCHEDULE_TOOL_EFFECTS, true)).toEqual(
			EXPECTED_OPERATOR_OWNER_SCHEDULE_37_TOOLS,
		);
		expect(EXPECTED_OPERATOR_OWNER_SCHEDULE_37_TOOLS.filter((name) => !REGISTERED_DOC_TOOL_NAMES.has(name))).toHaveLength(27);

		// Operator adds `memory_forget` to the Proposer's 36 registered tools: 37 tools, 26,907 B,
		// 8,969 estimated schema tokens (<= 12,288 schema ceiling).
		expect(checkBotFirstTurnSchemaBudget(26_907)).toEqual({
			ok: true,
			schemaTokens: 8_969,
			limitTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
		});

		const uid = "alice";
		const runs: CapturedRun[] = [];
		installCapturingProvider(runs, "Operator turn done.");
		const convId = "cc_item47_operator_docs";
		await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_item47_operator",
			botEpoch: 1,
			soulMd: "",
			toolEffects: OPERATOR_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
		});
		const admit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "occ-operator-docs",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Run scheduled operator job.",
			},
		});
		expect(admit.status).toBe(200);
		expect(await admit.json()).toMatchObject({ ok: true, admitted: true, deduplicated: false });
		await waitForStatus(uid, convId, "idle");
		const run = runs[runs.length - 1]!;
		expect(run.toolNames).toEqual(EXPECTED_OPERATOR_OWNER_SCHEDULE_37_TOOLS);
		expect(run.toolNames).toHaveLength(37);
		const status = await signedFetch(uid, convId, "GET", "/status");
		expect(await status.json()).toMatchObject({
			selectedSchemaTokens: 8_969,
		});
	});

	it("model-aware context admission rejects tiny-context Bot models, counts non-ASCII language/LANGUAGE_KEEP_CODE without double-charging pinned memory, and leaves Human budgets untouched", async () => {
		const uid = "alice";
		const runs: CapturedRun[] = [];
		installCapturingProvider(runs, "Turn complete.");

		// 1. Non-ASCII pinned language + LANGUAGE_KEEP_CODE + large pinned memory fills the persona
		// allowance (~11.8 KiB) while the model context window (20K, 4,096 output, 35 tools = 8,545
		// schema tokens, 204 persona tokens) leaves 7,422 input tokens: pinned memory is counted
		// once as message content, NOT double-charged in the fixed reserve.
		const langConv = "cc_item47_lang_nodouble";
		await initConv(uid, langConv, {
			ownerKind: "bot_persistent",
			botId: "bot_item47_lang",
			botEpoch: 1,
			soulMd: "",
			language: "简体中文",
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
			modelMeta: { ...MODEL_META, id: "small-20k", contextWindow: 20_000, maxTokens: 4_096 },
		});
		const pinnedContent = "记".repeat(3_800); // 11,400 UTF-8 bytes, fits under 12,288 - 611 - 35
		const admitLang = await signedFetch(uid, langConv, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "occ-lang",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				pinnedMemory: pinnedContent,
				text: "x".repeat(1_000),
			},
		});
		expect(admitLang.status).toBe(200);
		expect(await admitLang.json()).toMatchObject({ ok: true, admitted: true });
		const langStatus = await waitForStatus(uid, langConv, "idle");
		expect(langStatus).toMatchObject({
			contextReserveTokens: 204 + 8_730,
			fixedPersonaTokens: 204,
			selectedSchemaTokens: 8_730,
			availableInputContextTokens: 20_000 - 4_096 - 204 - 8_730,
		});
		const langRun = runs[runs.length - 1]!;
		expect(langRun.toolNames).toEqual(EXPECTED_OWNER_SCHEDULE_36_TOOLS);
		expect(langRun.sections.language).toContain("简体中文");
		expect(langRun.sections.language).toContain(LANGUAGE_KEEP_CODE);
		expect(langRun.userText).toContain(pinnedContent);
		expect(langRun.userText).not.toContain("...[pinned memory truncated]");

		// 2. Tiny 12,288-context / 4,096-output model with 36 tools + 8 KiB SOUL leaves negative
		// input headroom (12,288 - 4,096 - 2,886 - 8,238 = -2,972) -> rejected 400 prompt_budget_exceeded.
		const tinyConv = "cc_item47_tiny_negative";
		await initConv(uid, tinyConv, {
			ownerKind: "bot_persistent",
			botId: "bot_item47_tiny",
			botEpoch: 1,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
			modelMeta: { ...MODEL_META, id: "tiny-12k", contextWindow: 12_288, maxTokens: 4_096 },
		});
		const admitTiny = await signedFetch(uid, tinyConv, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "occ-tiny",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "hi",
			},
		});
		expect(admitTiny.status).toBe(400);
		expect(await admitTiny.json()).toMatchObject({
			error: "prompt_budget_exceeded",
			reason: "context_window_insufficient",
			contextWindow: 12_288,
			maxTokens: 4_096,
			reserveTokens: 2_886 + 8_730,
			availableInputTokens: 0,
		});

		// 3. 16,384-context / 4,096-output with 36 tools + 8 KiB SOUL leaves 1,124 input tokens:
		// short turn passes, oversized next message is rejected 413 with the model-aware budget.
		const edgeConv = "cc_item47_edge_16k";
		await initConv(uid, edgeConv, {
			ownerKind: "bot_persistent",
			botId: "bot_item47_edge",
			botEpoch: 1,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
			modelMeta: { ...MODEL_META, id: "edge-16k", contextWindow: 16_384, maxTokens: 4_096 },
		});
		const admitEdge = await signedFetch(uid, edgeConv, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "occ-edge-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "short",
			},
		});
		expect(admitEdge.status).toBe(200);
		await waitForStatus(uid, edgeConv, "idle");
		const edgeStatus = await signedFetch(uid, edgeConv, "GET", "/status");
		expect(await edgeStatus.json()).toMatchObject({
			contextReserveTokens: 2_886 + 8_730,
			availableInputContextTokens: 16_384 - 4_096 - 2_886 - 8_730,
		});
		const admitEdgeTooBig = await signedFetch(uid, edgeConv, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "occ-edge-2",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "x".repeat(5_000),
			},
		});
		expect(admitEdgeTooBig.status).toBe(413);
		expect(await admitEdgeTooBig.json()).toMatchObject({ error: "message_exceeds_context_window" });

		// 4. Human conversation on the same 16,384/4,096 model keeps the fixed 4,096 system reserve
		// (available = 8,192 tokens), so a ~4,000-token message still passes untouched.
		const humanConv = "cc_item47_human_16k";
		await initConv(uid, humanConv, {
			ownerKind: "human",
			botId: null,
			modelMeta: { ...MODEL_META, id: "edge-16k-human", contextWindow: 16_384, maxTokens: 4_096 },
		});
		const humanMsg = await signedFetch(uid, humanConv, "POST", "/messages", {
			body: { requestId: "human-1", text: "y".repeat(12_000) },
		});
		expect(humanMsg.status).toBe(202);
		await waitForStatus(uid, humanConv, "idle");

		// 5. Config-sync model switch on a Bot conversation also enforces the model-aware reserve.
		const switchConv = "cc_item47_switch";
		await initConv(uid, switchConv, {
			ownerKind: "bot_persistent",
			botId: "bot_item47_switch",
			botEpoch: 1,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
		});
		const switchTiny = await signedFetch(uid, switchConv, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 2,
				modelMeta: { ...MODEL_META, id: "switch-12k", contextWindow: 12_288, maxTokens: 4_096 },
				soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
				toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			},
		});
		expect(switchTiny.status).toBe(400);
		expect(await switchTiny.json()).toMatchObject({ error: "prompt_budget_exceeded" });
	});

	it("covers direct chat, room owner/non-owner, look-around, webhook, and owner_doc_batch first turns with realistic Rust maps", async () => {
		const uid = "alice";
		const runs: CapturedRun[] = [];
		installCapturingProvider(runs, "Trigger turn done.");

		const cases: Array<{
			convId: string;
			ownerKind: CloudOwnerKind;
			trustClass: TrustClass;
			triggerKind: "owner_chat" | "look_around" | "external_webhook" | "room_mention_owner" | "room_mention_non_owner" | "owner_doc_batch";
			kind: "user_chat" | "schedule" | "webhook" | "room_mention" | "doc_batch";
			toolEffects: Record<string, PolicyEffect>;
			allowedMemoryScopes: string[];
			targetRoom?: string;
			targetDocId?: string;
			docs: boolean;
			expectedCount: number;
		}> = [
			{
				convId: "cc_item47_direct",
				ownerKind: "bot_persistent",
				trustClass: "owner_trusted",
				triggerKind: "owner_chat",
				kind: "user_chat",
				toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
				allowedMemoryScopes: ["bot:bot_item47"],
				docs: true,
				expectedCount: 36,
			},
			{
				convId: "cc_item47_look",
				ownerKind: "bot_automated",
				trustClass: "owner_trusted",
				triggerKind: "look_around",
				kind: "schedule",
				toolEffects: PROPOSER_LOOK_AROUND_TOOL_EFFECTS,
				allowedMemoryScopes: ["bot:bot_item47"],
				docs: true,
				expectedCount: 22,
			},
			{
				convId: "cc_item47_webhook",
				ownerKind: "bot_automated",
				trustClass: "untrusted_external",
				triggerKind: "external_webhook",
				kind: "webhook",
				toolEffects: PROPOSER_WEBHOOK_TOOL_EFFECTS,
				allowedMemoryScopes: ["bot:bot_item47"],
				docs: true,
				expectedCount: 27,
			},
			{
				convId: "cc_item47_room_owner",
				ownerKind: "bot_persistent",
				trustClass: "owner_trusted",
				triggerKind: "room_mention_owner",
				kind: "room_mention",
				toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
				allowedMemoryScopes: ["bot:bot_item47", "user", "project:proj_item47"],
				targetRoom: "ops",
				docs: true,
				expectedCount: 36,
			},
			{
				convId: "cc_item47_room_nonowner",
				ownerKind: "bot_persistent",
				trustClass: "untrusted_external",
				triggerKind: "room_mention_non_owner",
				kind: "room_mention",
				toolEffects: PROPOSER_ROOM_NON_OWNER_TOOL_EFFECTS,
				allowedMemoryScopes: ["bot:bot_item47"],
				targetRoom: "ops",
				docs: true,
				expectedCount: 28,
			},
			{
				convId: "cc_item47_docbatch_full",
				ownerKind: "bot_persistent",
				trustClass: "owner_trusted",
				triggerKind: "owner_doc_batch",
				kind: "doc_batch",
				toolEffects: PROPOSER_OWNER_DOC_BATCH_TOOL_EFFECTS,
				allowedMemoryScopes: ["bot:bot_item47"],
				targetDocId: "doc_item47",
				docs: true,
				expectedCount: 28,
			},
			{
				convId: "cc_item47_docbatch_narrow",
				ownerKind: "bot_persistent",
				trustClass: "owner_trusted",
				triggerKind: "owner_doc_batch",
				kind: "doc_batch",
				toolEffects: PROPOSER_OWNER_DOC_BATCH_NARROWED_TOOL_EFFECTS,
				allowedMemoryScopes: ["bot:bot_item47"],
				targetDocId: "doc_item47",
				docs: true,
				expectedCount: 14,
			},
		];

		for (const c of cases) {
			const expectedNames = expectedSelectedToolNames(
				c.toolEffects,
				c.docs,
				c.allowedMemoryScopes,
			);
			expect(expectedNames, c.convId).toHaveLength(c.expectedCount);
			await initConv(uid, c.convId, {
				ownerKind: c.ownerKind,
				botId: `bot_${c.convId}`,
				botEpoch: 1,
				trustClass: c.trustClass,
				projectId: c.targetRoom ? "proj_item47" : null,
				soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
				toolEffects: c.toolEffects,
				allowedMemoryScopes: c.allowedMemoryScopes,
				docsService: c.docs ? fakeDocs : undefined,
			});
			const admit = await signedFetch(uid, c.convId, "POST", "/__internal/admit", {
				body: {
					producer: "trigger",
					occurrenceId: `occ-${c.convId}`,
					kind: c.kind,
					triggerKind: c.triggerKind,
					trustClass: c.trustClass,
					projectId: c.targetRoom ? "proj_item47" : undefined,
					targetRoom: c.targetRoom,
					targetDocId: c.targetDocId,
					botEpoch: 1,
					pinnedMemory: "Pinned trigger note.",
					text: "Triggered first turn.",
				},
			});
			expect(admit.status, c.convId).toBe(200);
			expect(await admit.json()).toMatchObject({ ok: true, admitted: true, deduplicated: false });
			await waitForStatus(uid, c.convId, "idle");
			const run = runs[runs.length - 1]!;
			expect(run.toolNames, c.convId).toEqual(expectedNames);
			expect(run.userText).toContain("<pinned_memory>");
		}
	});
	it("does not double-count the persisted pi.system baseline on turn 2+ and derives Bot compaction budgets from effective input headroom", async () => {
		const uid = "alice";
		const runs: CapturedRun[] = [];
		let summaryRequests = 0;
		setTestProviderStreamFactory((model, ctx) => {
			const isSummary = ctx.messages.some(
				(m) =>
					m.role === "system" &&
					typeof m.content === "string" &&
					m.content.includes("context summarization assistant"),
			);
			const s = createAssistantMessageEventStream();
			const estimatedInputTokens = estimateContextTokens(ctx.messages).tokens;
			if (isSummary) {
				summaryRequests++;
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "## Goal\nKeep context compact." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
				return s;
			}
			runs.push(captureRun(ctx as never));
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
				msg.usage = {
					...msg.usage,
					input: estimatedInputTokens,
					output: 2,
					totalTokens: estimatedInputTokens + 2,
				};
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		const convId = "cc_item47_turn2_16k";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_turn2",
			botEpoch: 1,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
			modelMeta: { ...MODEL_META, id: "small-16k", contextWindow: 16_384, maxTokens: 4_096 },
		});
		const admitTurn = async (occ: string, text: string) => {
			const res = await signedFetch(uid, convId, "POST", "/__internal/admit", {
				body: {
					producer: "schedule",
					occurrenceId: occ,
					kind: "schedule",
					triggerKind: "owner_schedule",
					trustClass: "owner_trusted",
					botEpoch: 1,
					text,
				},
			});
			expect(res.status, `${occ} body=${await res.clone().text()}`).toBe(200);
			await waitForStatus(uid, convId, "idle");
		};

		// Turn 1 persists `pi.system` (persona + 35 tool declarations).
		await admitTurn("turn-1", "hi");
		const statusTurn1 = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			activeContextTokens: number;
			contextReserveTokens: number;
			pendingInboxTokens: number;
		};
		expect(statusTurn1.contextReserveTokens).toBe(2_886 + 8_730);
		expect(statusTurn1.activeContextTokens).toBeLessThan(50);
		expect(statusTurn1.pendingInboxTokens).toBe(0);

		// Turn 2 with a 1-byte message MUST succeed: the persisted system baseline is covered by
		// contextReserveTokens and must not be double-counted as active history.
		await admitTurn("turn-2", "x");
		expect(runs.length).toBeGreaterThanOrEqual(2);

		// Public Bot `/messages` second/third turn also succeeds with 1 byte.
		const pubMsg = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "pub-turn-3", text: "y" },
		});
		expect(pubMsg.status).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// Compaction policy derives from effective input headroom (1,124 tokens), not blind 16,384/20,000.
		const policy = deriveBotCompactionPolicy({
			contextWindow: 16_384,
			maxTokens: 4_096,
			effectiveInputTokens: 1_124,
			piSystemBaselineTokens: 9_354,
		});
		expect(policy.reserveTokens).toBeLessThan(16_384);
		expect(policy.keepRecentTokens).toBeLessThanOrEqual(Math.floor(1_124 / 4));
		expect(policy.backgroundTokens).toBeLessThanOrEqual(Math.floor(1_124 / 8));
		expect(policy.triggerBudgetTokens).toBeLessThan(1_124);
		expect(policy.blockingThresholdTokens).toBeGreaterThan(9_354);

		// History approaching the effective input limit triggers automatic compaction headroom.
		for (let i = 0; i < 10 && summaryRequests === 0; i++) {
			await admitTurn(`turn-extra-${i}`, "m".repeat(200));
		}
		expect(summaryRequests).toBeGreaterThan(0);
		const compactionEntries = await runInDurableObject(stub, (_i, state) => {
			const row = state.storage.sql
				.exec(`SELECT COUNT(*) AS c FROM pi_entries WHERE record LIKE '%"kind":"pi.compaction"%'`)
				.one() as { c: number };
			return row.c;
		});
		expect(compactionEntries).toBeGreaterThan(0);
		await admitTurn("turn-after-compaction", "z");
	});

	it("includes pending queued inputs in busy admission, status, preflight, and config-sync", async () => {
		const uid = "alice";

		// Case A: busy admission sums existing queued inputs + incoming message + active history.
		let startedA = false;
		let releaseA = false;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			if (!startedA) {
				startedA = true;
				let aborted = false;
				opts?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						const msg = makeAssistant(model, [], "aborted");
						s.push({ type: "error", reason: "aborted", error: msg });
						s.end(msg);
					},
					{ once: true },
				);
				const poll = () => {
					if (aborted) return;
					if (releaseA) {
						const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
						return;
					}
					setTimeout(poll, 10);
				};
				setTimeout(poll, 10);
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});
		const convA = "cc_item47_pending_busy";
		await initConv(uid, convA, {
			ownerKind: "bot_persistent",
			botId: "bot_pending_a",
			botEpoch: 1,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
			modelMeta: { ...MODEL_META, id: "small-16k-busy", contextWindow: 16_384, maxTokens: 4_096 },
		});
		const startA = await signedFetch(uid, convA, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "busy-start",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "start",
			},
		});
		expect(startA.status).toBe(200);
		await waitForStatus(uid, convA, "running");
		const queuedOk = await signedFetch(uid, convA, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "busy-q1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "a".repeat(300),
			},
		});
		expect(queuedOk.status).toBe(200);
		const queuedOverflow = await signedFetch(uid, convA, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "busy-q2",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "b".repeat(4_000),
			},
		});
		expect(queuedOverflow.status).toBe(413);
		expect(await queuedOverflow.json()).toMatchObject({ error: "message_exceeds_context_window" });
		const statusA = (await (await signedFetch(uid, convA, "GET", "/status")).json()) as {
			pendingInboxTokens: number;
		};
		expect(statusA.pendingInboxTokens).toBeGreaterThan(90);
		releaseA = true;
		await waitForStatus(uid, convA, "idle");

		// Case B: large model queues a large input while busy, then config-sync/preflight include
		// pending queued inputs when validating a smaller target model.
		let startedB = false;
		let releaseB = false;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			if (!startedB) {
				startedB = true;
				let aborted = false;
				opts?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						const msg = makeAssistant(model, [], "aborted");
						s.push({ type: "error", reason: "aborted", error: msg });
						s.end(msg);
					},
					{ once: true },
				);
				const poll = () => {
					if (aborted) return;
					if (releaseB) {
						const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
						return;
					}
					setTimeout(poll, 10);
				};
				setTimeout(poll, 10);
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});
		const convB = "cc_item47_pending_config";
		await initConv(uid, convB, {
			ownerKind: "bot_persistent",
			botId: "bot_pending_b",
			botEpoch: 1,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
		});
		const startB = await signedFetch(uid, convB, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "busy-b-start",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "start",
			},
		});
		expect(startB.status).toBe(200);
		await waitForStatus(uid, convB, "running");
		const queueBig = await signedFetch(uid, convB, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "busy-b-q1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "q".repeat(3_000),
			},
		});
		expect(queueBig.status).toBe(200);
		const preflight = await signedFetch(uid, convB, "POST", "/__internal/patch-preflight", {
			body: {},
		});
		expect(preflight.status).toBe(200);
		expect(await preflight.json()).toMatchObject({
			pendingInboxTokens: expect.any(Number),
			contextReserveTokens: 2_886 + 8_730,
		});
		const preflightJson = (await (await signedFetch(uid, convB, "POST", "/__internal/patch-preflight", {
			body: {},
		})).json()) as { pendingInboxTokens: number; activeContextTokens: number };
		expect(preflightJson.pendingInboxTokens).toBeGreaterThan(900);
		expect(preflightJson.activeContextTokens).toBeLessThan(100);
		const syncSmaller = await signedFetch(uid, convB, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 2,
				modelMeta: { ...MODEL_META, id: "switch-16k", contextWindow: 16_000, maxTokens: 4_096 },
				tools: { memory: true, web: false, mcp: false, browser: false },
				soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
				toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			},
		});
		expect(syncSmaller.status).toBe(409);
		expect(await syncSmaller.json()).toMatchObject({ error: "context_exceeds_target_model_window" });
		releaseB = true;
		await waitForStatus(uid, convB, "idle");
	});

	it("preflight computes prospective reserve for incoming language and rejects overflowing combined model+language config-sync", async () => {
		const uid = "alice";
		const convId = "cc_item47_patch_lang";
		// 17 tokens of input fit without the language section, and none with it.
		const contextWindow = 17_088;
		await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_patch_lang",
			botEpoch: 1,
			soulMd: "",
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
			modelMeta: { ...MODEL_META, id: "edge-16k-8k", contextWindow, maxTokens: 8_192 },
		});
		const before = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			contextReserveTokens: number;
			availableInputContextTokens: number;
			configRevision: number;
			language: string | null;
		};
		expect(before.contextReserveTokens).toBe(149 + 8_730);
		expect(before.availableInputContextTokens).toBe(contextWindow - 8_192 - (149 + 8_730));
		expect(before.language).toBeNull();

		const preflight = await signedFetch(uid, convId, "POST", "/__internal/patch-preflight", {
			body: { language: "简体中文" },
		});
		expect(preflight.status).toBe(200);
		expect(await preflight.json()).toMatchObject({
			activeContextTokens: 0,
			pendingInboxTokens: 0,
			contextReserveTokens: 204 + 8_730,
			fixedPersonaTokens: 204,
			selectedSchemaTokens: 8_730,
		});

		// Direct config-sync with the prospective model + language overflows the reserve and is
		// rejected before mutating host_meta (the same check PikaDO performs with preflight reserve).
		const sync = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 2,
				modelMeta: { ...MODEL_META, id: "edge-16k-8k", contextWindow, maxTokens: 8_192 },
				language: "简体中文",
				tools: { memory: true, web: false, mcp: false, browser: false },
				soulMd: "",
				toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			},
		});
		expect(sync.status).toBe(400);
		expect(await sync.json()).toMatchObject({ error: "prompt_budget_exceeded" });
		const after = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			contextReserveTokens: number;
			configRevision: number;
			language: string | null;
		};
		expect(after.language).toBeNull();
		expect(after.configRevision).toBe(before.configRevision);
		expect(after.contextReserveTokens).toBe(149 + 8_730);
	});

	it("enforces separated persona/schema caps and model-aware context on public Bot /messages", async () => {
		const uid = "alice";
		const runs: CapturedRun[] = [];
		installCapturingProvider(runs, "ok");
		const convId = "cc_item47_messages";
		await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_messages",
			botEpoch: 1,
			soulMd: "",
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
		});
		const normalMsg = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "pub-normal-1", text: "hello" },
		});
		expect(normalMsg.status).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(runs[runs.length - 1]!.toolNames).toEqual(EXPECTED_OWNER_SCHEDULE_36_TOOLS);

		const overSoulConv = "cc_item47_messages_soul";
		const overSoulStub = await initConv(uid, overSoulConv, {
			ownerKind: "bot_persistent",
			botId: "bot_messages_soul",
			botEpoch: 1,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
		});
		await runInDurableObject(overSoulStub, (_i, state) => {
			state.storage.sql.exec(`UPDATE host_meta SET soul_md = ? WHERE singleton = 1`, "S".repeat(12_289));
		});
		const overSoulMsg = await signedFetch(uid, overSoulConv, "POST", "/messages", {
			body: { requestId: "pub-soul-1", text: "hello" },
		});
		expect(overSoulMsg.status).toBe(400);
		expect(await overSoulMsg.json()).toMatchObject({
			error: "prompt_budget_exceeded",
			reason: "persona_budget_exceeded",
		});

		const tinyConv = "cc_item47_messages_tiny";
		await initConv(uid, tinyConv, {
			ownerKind: "bot_persistent",
			botId: "bot_messages_tiny",
			botEpoch: 1,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: PROPOSER_OWNER_SCHEDULE_TOOL_EFFECTS,
			docsService: fakeDocs,
			modelMeta: { ...MODEL_META, id: "tiny-12k-pub", contextWindow: 12_288, maxTokens: 4_096 },
		});
		const tinyMsg = await signedFetch(uid, tinyConv, "POST", "/messages", {
			body: { requestId: "pub-tiny-1", text: "hi" },
		});
		expect(tinyMsg.status).toBe(400);
		expect(await tinyMsg.json()).toMatchObject({
			error: "prompt_budget_exceeded",
			reason: "context_window_insufficient",
		});
	});
});
