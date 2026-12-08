/**
 * mention-clone.ts — Start an `@type` mentioned agent via an off-screen conversation clone.
 */

import { writeFileSync } from "node:fs";
import type { Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionContext,
	type ExtensionToolContext,
	getAgentDir,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { shutdownChildSession } from "./agent-manager.js";
import { resolveChildSessionDir } from "./agent-runner.js";
import { getAgentConfig } from "./agent-types.js";
import { runInChildSessionContext } from "./child-context.js";
import {
	buildSubagentSessionLink,
	childSessionHookFactories,
	getChildSessionHooks,
	SESSION_LINK_CUSTOM_TYPE,
} from "./child-session-hooks.js";
import { errorMessage } from "./internal-helpers.js";
import { agentMentionReminder } from "./mention.js";
import type { SubagentType } from "./types.js";

export interface MentionCloneOptions {
	ctx: ExtensionContext;
	type: SubagentType;
	message: string;
	agentTool: ToolDefinition;
}

export interface MentionCloneResult {
	spawned: boolean;
	error?: string;
}

function persistedCloneSession(ctx: ExtensionContext, type: SubagentType): SessionManager {
	const settingsManager = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
	const sessionDir = resolveChildSessionDir(getAgentConfig(type)?.sessionDir, ctx.cwd, settingsManager);
	const parentSessionFile = ctx.sessionManager.getSessionFile();
	const fresh = SessionManager.create(ctx.cwd, sessionDir, { parentSession: parentSessionFile });
	const file = fresh.getSessionFile();
	if (!file) throw new Error("the clone session has no file");
	const entries = [fresh.getHeader(), ...ctx.sessionManager.getBranch()];
	writeFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), { flag: "wx" });
	const sessionManager = SessionManager.open(file, fresh.getSessionDir());
	sessionManager.appendCustomEntry(
		SESSION_LINK_CUSTOM_TYPE,
		buildSubagentSessionLink({
			parentSessionId: ctx.sessionManager.getSessionId(),
			parentSessionFile,
			agentType: type,
			description: "@mention clone",
		}),
	);
	return sessionManager;
}

/** Clone the parent branch off-screen so the model can invoke `Agent` in background once. */
export async function runMentionClone(opts: MentionCloneOptions): Promise<MentionCloneResult> {
	const { ctx, type, message, agentTool } = opts;

	let spawned = false;
	const cloneAgentTool: ToolDefinition = {
		...agentTool,
		execute: (_cloneToolCallId, params, signal, onUpdate, _cloneCtx) => {
			if (spawned) {
				return Promise.resolve({
					content: [{ type: "text" as const, text: "Already started an agent for this mention. Stop here." }],
					details: undefined,
					isError: true,
				});
			}
			spawned = true;
			return agentTool.execute(
				undefined as never,
				{ ...(params as Record<string, unknown>), run_in_background: true } as typeof params,
				signal,
				onUpdate,
				ctx as ExtensionToolContext,
			);
		},
	};

	const childSessionHooks = getChildSessionHooks();
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		const parentModelRuntime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
		const thinkingLevel = ctx.thinkingLevel;
		const systemPrompt = ctx.getSystemPrompt();
		const loader = new DefaultResourceLoader({
			cwd: ctx.cwd,
			agentDir: getAgentDir(),
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: childSessionHookFactories(childSessionHooks),
			systemPromptOverride: (base: string | undefined) => systemPrompt || base,
			appendSystemPromptOverride: () => [],
		});
		await runInChildSessionContext(() => loader.reload());
		const created = await runInChildSessionContext(() =>
			createAgentSession({
				cwd: ctx.cwd,
				sessionManager:
					childSessionHooks.length > 0
						? persistedCloneSession(ctx, type)
						: SessionManager.inMemory(ctx.cwd, undefined, ctx.sessionManager.getBranch()),
				resourceLoader: loader,
				model: ctx.model as Model<never> | undefined,
				...(thinkingLevel && { thinkingLevel }),
				modelRegistry: ctx.modelRegistry,
				...(parentModelRuntime !== undefined && { modelRuntime: parentModelRuntime as never }),
				tools: [cloneAgentTool.name],
				customTools: [cloneAgentTool],
			} as Parameters<typeof createAgentSession>[0]),
		);
		session = created.session;
		if (childSessionHooks.length > 0) {
			session.setSessionName(`@${type} mention clone`);
			await session.bindExtensions({});
		}
		await session.prompt(`${message}\n\n${agentMentionReminder(type)}`);
	} catch (err) {
		return { spawned, error: errorMessage(err) };
	} finally {
		if (childSessionHooks.length > 0) await shutdownChildSession(session);
		else session?.dispose?.();
	}

	return spawned ? { spawned: true } : { spawned: false, error: "the conversation clone did not start it" };
}
