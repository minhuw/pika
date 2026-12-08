/**
 * Native Pika Bot runtime module (`packages/agent-modules/bot/index.ts`).
 *
 * Headless, RFC-004 compliant extension that:
 * - Reads Bot session metadata from `BotHostBridge` (`Symbol.for("pi-extensions.bot-bridge")`)
 * - Pins the Bot system prompt section at session start (identity, SOUL.md, MEMORY.md,
 *   machine-change awareness, untrusted external data rules, and permission mode)
 * - Publishes `ProposeOnlyPolicy` (`Symbol.for("pi-extensions.propose-only")`) and propagates
 *   runtime policy enforcement to child workers in `propose-only` / `read-only` / `memory_upkeep`
 * - Enforces runtime tool permissions in `tool_call`
 * - Registers `bot_report_need` and `bot_update_memory` structured tools
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type BotHostBridge,
	type BotSessionMetadata,
	type ChildSessionHook,
	clearProposeOnlyPolicy,
	getBotBridge,
	setProposeOnlyPolicy,
	setSessionMode,
	syncNamedChildSessionHook,
} from "../runtime-registry.ts";
import {
	buildBotSystemPromptSection,
	checkProposeOnlyShellCommand,
	evaluateBotToolCall,
	findGitRepoInfo,
	findSecretPattern,
	isBotToolEnabled,
} from "./policy.ts";

export {
	buildBotSystemPromptSection,
	canonicalPath,
	checkProposeOnlyShellCommand,
	evaluateBotToolCall,
	findGitRepoInfo,
	findSecretPattern,
	isAllowedProposeOnlyWritePath,
	isBotToolEnabled,
	resolveToolPath,
} from "./policy.ts";

const CHILD_HOOK_NAME = "bot-policy";

const ReportNeedParameters = Type.Object({
	kind: Type.Union([
		Type.Literal("approval"),
		Type.Literal("proposal"),
		Type.Literal("suggestion"),
		Type.Literal("question"),
	]),
	title: Type.String({
		minLength: 1,
		maxLength: 200,
		description: "Concise title shown in the user's Needs you inbox",
	}),
	body: Type.String({
		minLength: 1,
		maxLength: 16_000,
		description: "Markdown details, context, diff summary, or concrete options",
	}),
	workerBranch: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Isolated git branch name for a code proposal, if applicable",
		}),
	),
	runId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Associated Herder or bot run ID, if applicable",
		}),
	),
	url: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Related URL (commit, PR, issue, or artifact), if applicable",
		}),
	),
});

const UpdateMemoryParameters = Type.Object({
	memoryMd: Type.String({
		maxLength: 64_000,
		description: "Full updated Markdown contents for the bot's MEMORY.md (must not contain secrets)",
	}),
	reason: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 500,
			description: "Brief explanation of what changed in memory",
		}),
	),
});

interface ActiveBotState {
	readonly sessionId: string;
	readonly metadata: BotSessionMetadata;
	readonly pinnedPrompt: string;
	readonly sessionRoot?: string;
	readonly gitCommonDir?: string;
	readonly childHook?: ChildSessionHook;
	readonly publishedProposeOnly: boolean;
}

export default function botExtension(pi: ExtensionAPI): void {
	let active: ActiveBotState | undefined;

	function teardownActive(): void {
		if (!active) return;
		if (active.publishedProposeOnly) {
			clearProposeOnlyPolicy(active.sessionId);
			setSessionMode(active.sessionId, "propose-only", false);
		}
		if (active.childHook) {
			syncNamedChildSessionHook(CHILD_HOOK_NAME, active.childHook, false);
		}
		active = undefined;
	}

	function ensureBound(ctx: ExtensionContext): ActiveBotState | undefined {
		const bridge: BotHostBridge | undefined = getBotBridge();
		if (!bridge) {
			teardownActive();
			return undefined;
		}
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? `bot:${bridge.metadata.botId}`;
		if (active && active.sessionId === sessionId && active.metadata.botId === bridge.metadata.botId) {
			return active;
		}

		teardownActive();

		const metadata: BotSessionMetadata = { ...bridge.metadata };
		const pinnedPrompt = buildBotSystemPromptSection(metadata);
		const gitInfo = ctx.cwd ? findGitRepoInfo(ctx.cwd) : undefined;
		const sessionRoot = gitInfo?.toplevel ?? ctx.cwd;
		const gitCommonDir = gitInfo?.commonDir;

		const shouldPublishProposeOnly =
			metadata.permissionMode === "propose-only" && metadata.triggerKind !== "memory_upkeep";
		if (shouldPublishProposeOnly) {
			setProposeOnlyPolicy({
				id: sessionId,
				...(gitCommonDir ? { commonDir: gitCommonDir } : {}),
				...(gitInfo?.toplevel ? { toplevel: gitInfo.toplevel } : {}),
				text: `Bot "${metadata.name}" (@${metadata.slug}) propose-only policy`,
				since: new Date().toISOString(),
				checkCommand: (command) => checkProposeOnlyShellCommand(command),
			});
			setSessionMode(sessionId, "propose-only", true);
		}

		let childHook: ChildSessionHook | undefined;
		const hasToolRestrictions =
			metadata.tools?.mcp === false || metadata.tools?.web === false || metadata.tools?.memory === false;
		const shouldGuardChildren =
			metadata.triggerKind === "memory_upkeep" ||
			metadata.permissionMode === "read-only" ||
			metadata.permissionMode === "propose-only" ||
			hasToolRestrictions;
		if (shouldGuardChildren) {
			childHook = {
				name: CHILD_HOOK_NAME,
				extensionFactory: (childPi) => {
					childPi.on("tool_call", (event, childCtx) =>
						evaluateBotToolCall({
							toolName: event.toolName,
							input: event.input,
							cwd: childCtx.cwd,
							metadata,
							sessionRoot,
							gitCommonDir,
						}),
					);
				},
			};
			syncNamedChildSessionHook(CHILD_HOOK_NAME, childHook, true);
		}

		active = {
			sessionId,
			metadata,
			pinnedPrompt,
			sessionRoot,
			gitCommonDir,
			childHook,
			publishedProposeOnly: shouldPublishProposeOnly,
		};
		return active;
	}

	pi.on("session_start", (_event, ctx) => {
		ensureBound(ctx);
	});

	pi.on("session_shutdown", () => {
		teardownActive();
	});

	pi.on("before_agent_start", (event, ctx) => {
		const state = ensureBound(ctx);
		if (!state) return undefined;
		if (event?.systemPromptOptions) {
			event.systemPromptOptions.sections ??= {};
			event.systemPromptOptions.sections.bot = state.pinnedPrompt;
		}
		return undefined;
	});

	pi.on("tool_call", (event, ctx) => {
		const state = ensureBound(ctx);
		if (!state) return undefined;
		return evaluateBotToolCall({
			toolName: event.toolName,
			input: event.input,
			cwd: ctx.cwd,
			metadata: state.metadata,
			sessionRoot: state.sessionRoot,
			gitCommonDir: state.gitCommonDir,
		});
	});

	pi.registerTool({
		name: "bot_report_need",
		label: "Report Bot Need",
		executionMode: "sequential",
		description:
			"Surface an approval request, code proposal (e.g. parked Herder run or worker branch), suggestion, or question to the user's Needs you inbox.",
		promptSnippet: "Report an approval, code proposal, suggestion, or question to the user's Needs you inbox",
		parameters: ReportNeedParameters,
		async execute(_toolCallId, params) {
			const bridge = getBotBridge();
			if (!bridge) {
				throw new Error("BotHostBridge is not available in this session.");
			}
			if (!isBotToolEnabled(bridge.metadata, "memory")) {
				throw new Error('Refused to update MEMORY.md: "memory" tool is disabled for this bot.');
			}
			const title = params.title.trim();
			const body = params.body.trim();
			if (!title) throw new Error("bot_report_need requires a non-empty title.");
			if (!body) throw new Error("bot_report_need requires a non-empty body.");

			const payload = {
				kind: params.kind,
				title,
				body,
				...(params.workerBranch?.trim() ? { workerBranch: params.workerBranch.trim() } : {}),
				...(params.runId?.trim() ? { runId: params.runId.trim() } : {}),
				...(params.url?.trim() ? { url: params.url.trim() } : {}),
			};
			const result = await bridge.reportNeed(payload);
			if (!result.ok) {
				throw new Error(result.error ?? "Failed to report bot need.");
			}
			const summary = `Reported ${payload.kind} need "${payload.title}"${result.needId ? ` (${result.needId})` : ""}.`;
			return {
				content: [{ type: "text" as const, text: summary }],
				details: {
					ok: true,
					kind: payload.kind,
					title: payload.title,
					...(result.needId ? { needId: result.needId } : {}),
					...(payload.workerBranch ? { workerBranch: payload.workerBranch } : {}),
					...(payload.runId ? { runId: payload.runId } : {}),
					...(payload.url ? { url: payload.url } : {}),
				},
			};
		},
	});

	pi.registerTool({
		name: "bot_update_memory",
		label: "Update Bot Memory",
		executionMode: "sequential",
		description:
			"Replace the bot's durable MEMORY.md with updated notes (previous version is saved for Undo). Never include secrets, tokens, or private keys.",
		promptSnippet: "Persist updated durable non-secret notes to the bot's MEMORY.md (with Undo support)",
		parameters: UpdateMemoryParameters,
		async execute(_toolCallId, params) {
			const secretMatch = findSecretPattern(params.memoryMd);
			if (secretMatch) {
				throw new Error(
					`Refused to update MEMORY.md: detected a potential secret (${secretMatch}). Remove credentials and tokens before saving memory.`,
				);
			}

			const bridge = getBotBridge();
			if (!bridge) {
				throw new Error("BotHostBridge is not available in this session.");
			}
			if (!isBotToolEnabled(bridge.metadata, "memory")) {
				throw new Error('Refused to update MEMORY.md: "memory" tool is disabled for this bot.');
			}

			const reason = params.reason?.trim();
			const result = await bridge.updateMemory({
				memoryMd: params.memoryMd,
				...(reason ? { reason } : {}),
			});
			if (!result.ok) {
				throw new Error(result.error ?? "Failed to update bot memory.");
			}
			const summary = `Updated MEMORY.md (${params.memoryMd.length} chars)${result.hasUndo ? "; previous version saved for Undo" : ""}.`;
			return {
				content: [{ type: "text" as const, text: summary }],
				details: {
					ok: true,
					length: params.memoryMd.length,
					hasUndo: Boolean(result.hasUndo),
					...(reason ? { reason } : {}),
				},
			};
		},
	});
}
