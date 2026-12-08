/**
 * cross-extension-rpc.ts — Cross-extension RPC handlers over `pi.events` (`subagents:rpc:*`, `subagents:host:stop`).
 */

import { isTopLevelAgent } from "./agent-manager.js";
import { type ModelRegistry, resolveModel } from "./model-resolver.js";
import { checkModelScope } from "./model-scope.js";
import type { AgentRecord } from "./types.js";

export interface EventBus {
	on(event: string, handler: (data: unknown) => void): () => void;
	emit(event: string, data: unknown): void;
}

export type RpcReply<T = void> = { success: true; data?: T } | { success: false; error: string };

export const PROTOCOL_VERSION = 3;

export type SendDelivery = "steered" | "resumed";

export interface SpawnCapable {
	spawn(pi: unknown, ctx: unknown, type: string, prompt: string, options: any): string;
	awaitStartup(id: string): Promise<void>;
	abort(id: string): boolean;
	abortSubtree?(id: string): string[];
	getRecord(id: string): Pick<AgentRecord, "parentAgentId" | "workflowId"> | undefined;
	consumeResult(id: string): boolean;
	steer(id: string, message: string): boolean;
	send(id: string, text: string): Promise<SendDelivery>;
	reopen(pi: unknown, ctx: unknown, sessionFile: unknown, type: unknown, prompt: unknown, options: unknown): string;
	release(id: string): boolean;
}

export interface RpcDeps {
	events: EventBus;
	pi: unknown;
	getCtx: () => unknown | undefined;
	manager: SpawnCapable;
}

export interface RpcHandle {
	unsubPing: () => void;
	unsubSpawn: () => void;
	unsubStop: () => void;
	unsubHostStop: () => void;
	unsubConsume: () => void;
	unsubSteer: () => void;
	unsubSend: () => void;
	unsubReopen: () => void;
	unsubRelease: () => void;
}

function handleRpc<P extends { requestId: string }>(
	events: EventBus,
	channel: string,
	fn: (params: P) => unknown | Promise<unknown>,
): () => void {
	return events.on(channel, async (raw: unknown) => {
		const params = raw as P;
		try {
			const data = await fn(params);
			const reply: { success: true; data?: unknown } = { success: true };
			if (data !== undefined) reply.data = data;
			events.emit(`${channel}:reply:${params.requestId}`, reply);
		} catch (err: any) {
			events.emit(`${channel}:reply:${params.requestId}`, { success: false, error: err?.message ?? String(err) });
		}
	});
}

/** Register cross-extension RPC handlers on `deps.events`. */
export function registerRpcHandlers(deps: RpcDeps): RpcHandle {
	const { events, pi, getCtx, manager } = deps;

	const requireCtx = () => {
		const ctx = getCtx();
		if (!ctx) throw new Error("No active session");
		return ctx;
	};

	const assertOwned = (agentId: string): void => {
		const record = manager.getRecord(agentId);
		if (!record) throw new Error("Agent not found");
		if (!isTopLevelAgent(record)) throw new Error("Agent is owned by another agent or workflow");
	};

	const unsubPing = handleRpc(events, "subagents:rpc:ping", () => ({ version: PROTOCOL_VERSION }));

	const unsubSpawn = handleRpc<{ requestId: string; type: string; prompt: string; options?: any }>(
		events,
		"subagents:rpc:spawn",
		async ({ type, prompt, options }) => {
			const ctx = requireCtx();
			let normalizedOptions = options ?? {};
			const override = normalizedOptions.model;
			if (override != null) {
				const { modelRegistry, cwd } = ctx as { modelRegistry?: ModelRegistry; cwd?: string };
				const label = typeof override === "string" ? override : `${override.provider}/${override.id}`;
				if (!modelRegistry) throw new Error(`Model override "${label}" provided but ctx.modelRegistry is unavailable`);
				let model = override;
				if (typeof override === "string") {
					const resolved = resolveModel(override, modelRegistry);
					if (typeof resolved === "string") throw new Error(resolved);
					model = resolved;
					normalizedOptions = { ...normalizedOptions, model: resolved };
				}
				const verdict = checkModelScope({
					model,
					cwd: cwd ?? normalizedOptions.cwd ?? ".",
					modelRegistry,
					callerSupplied: true,
					agentLabel: type,
					modelInput: label,
				});
				if (verdict.kind === "error") throw new Error(verdict.message);
			}

			if (normalizedOptions.model && !normalizedOptions.invocation) {
				normalizedOptions = {
					...normalizedOptions,
					invocation: {
						modelName: `${normalizedOptions.model.provider}/${normalizedOptions.model.id}`,
						thinking: normalizedOptions.thinkingLevel,
						serviceTier: normalizedOptions.serviceTier,
						maxTurns: normalizedOptions.maxTurns,
						isolated: normalizedOptions.isolated,
						runInBackground: normalizedOptions.isBackground,
						isolation: normalizedOptions.isolation,
					},
				};
			}

			const id = manager.spawn(pi, ctx, type, prompt, normalizedOptions);
			await manager.awaitStartup(id);
			return { id };
		},
	);

	const unsubStop = handleRpc<{ requestId: string; agentId: string }>(events, "subagents:rpc:stop", ({ agentId }) => {
		assertOwned(agentId);
		if (!manager.abort(agentId)) throw new Error("Agent is not running");
	});

	const unsubHostStop = handleRpc<{ requestId: string; subagentId?: string; agentId?: string }>(
		events,
		"subagents:host:stop",
		({ subagentId, agentId }) => {
			const targetId = subagentId ?? agentId;
			if (typeof targetId !== "string" || !targetId) throw new Error("subagentId is required");
			const abortedIds = manager.abortSubtree ? manager.abortSubtree(targetId) : manager.abort(targetId) ? [targetId] : [];
			return { stopped: abortedIds.length > 0, abortedIds };
		},
	);

	const unsubConsume = handleRpc<{ requestId: string; agentId: string }>(events, "subagents:rpc:consume", ({ agentId }) => {
		if (!manager.consumeResult(agentId)) throw new Error("Agent not found or still running");
	});

	const unsubSteer = handleRpc<{ requestId: string; agentId: string; message: unknown }>(
		events,
		"subagents:rpc:steer",
		({ agentId, message }) => {
			if (typeof message !== "string" || message.trim().length === 0) throw new Error("Steer message must be a non-empty string");
			assertOwned(agentId);
			if (!manager.steer(agentId, message)) throw new Error("Agent is not running");
		},
	);

	const unsubSend = handleRpc<{ requestId: string; agentId: string; text: string }>(
		events,
		"subagents:rpc:send",
		async ({ agentId, text }) => {
			requireCtx();
			return { delivery: await manager.send(agentId, text) };
		},
	);

	const unsubReopen = handleRpc<{ requestId: string; sessionFile: string; type: string; prompt: string; options?: unknown }>(
		events,
		"subagents:rpc:reopen",
		async ({ sessionFile, type, prompt, options }) => {
			const ctx = requireCtx();
			const id = manager.reopen(pi, ctx, sessionFile, type, prompt, options);
			await manager.awaitStartup(id);
			return { id };
		},
	);

	const unsubRelease = handleRpc<{ requestId: string; agentId: string }>(events, "subagents:rpc:release", ({ agentId }) => {
		assertOwned(agentId);
		if (!manager.release(agentId)) throw new Error("Agent is owned by another agent or workflow");
	});

	return { unsubPing, unsubSpawn, unsubStop, unsubHostStop, unsubConsume, unsubSteer, unsubSend, unsubReopen, unsubRelease };
}
