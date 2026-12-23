/**
 * worker-tool.ts — Unified `worker` LLM tool (`spawn | status | wait | steer | resume | stop`).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isOrchestrationWorkerActive } from "../../orchestration-contract.ts";
import type { OrchestrationKernel } from "./kernel.ts";
import { omitBlankOptionals } from "./optional-args.ts";
import { clip, type OrchestrationWorker, type OrchestrationWorkerWorktree, type ThinkingLevel } from "./types.ts";

export const WorkerToolParameters = Type.Object({
	action: Type.Union([
		Type.Literal("spawn"),
		Type.Literal("status"),
		Type.Literal("wait"),
		Type.Literal("steer"),
		Type.Literal("resume"),
		Type.Literal("stop"),
	]),
	role: Type.Optional(Type.String({ description: 'spawn: worker role name (default "worker", e.g. worker, explorer, analyst, verifier, tester).' })),
	prompt: Type.Optional(Type.String({ description: "spawn/resume: task instructions for the worker." })),
	description: Type.Optional(Type.String({ description: "spawn: short human-readable task description." })),
	background: Type.Optional(Type.Boolean({ description: "spawn/resume: run in background and return immediately with workerId + executionId (default false)." })),
	isolation: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("worktree")])),
	cardId: Type.Optional(Type.String({ description: "spawn: Swarm board card ID to link to this worker." })),
	worker_slot: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "spawn (Foreman mode): 1-based approved worker slot from the active Foreman pool (defaults to 1).",
		}),
	),
	model: Type.Optional(Type.String({ description: 'spawn/resume: optional model override ("provider/modelId" or "inherit"). Not allowed for worker role in Foreman mode.' })),
	thinking: Type.Optional(
		Type.Union([
			Type.Literal("off"),
			Type.Literal("minimal"),
			Type.Literal("low"),
			Type.Literal("medium"),
			Type.Literal("high"),
			Type.Literal("xhigh"),
			Type.Literal("max"),
		]),
	),
	workerId: Type.Optional(Type.String({ description: "status/wait/steer/resume/stop: target worker ID." })),
	message: Type.Optional(Type.String({ description: "steer: redirect message to inject into the running worker." })),
	verbose: Type.Optional(Type.Boolean({ description: "status: include full output details." })),
	timeoutMs: Type.Optional(Type.Integer({ minimum: 100, description: "wait: optional timeout in milliseconds." })),
});

function formatWorktreeSummary(wt: OrchestrationWorkerWorktree | undefined): string {
	if (!wt) return "";
	switch (wt.status) {
		case "active":
			return `worktree: active (${wt.branch} @ ${wt.path})`;
		case "merged":
			return `worktree: auto-landed cleanly into main checkout${wt.diffStat ? `\n${wt.diffStat}` : ""}`;
		case "conflict":
			return `worktree: conflict — kept intact at ${wt.path} (branch ${wt.branch}; conflicts: ${wt.conflictFiles?.join(", ") ?? "unknown"})${wt.diffStat ? `\n${wt.diffStat}` : ""}`;
		case "kept":
			return `worktree: kept at ${wt.path} (branch ${wt.branch})${wt.diffStat ? `\n${wt.diffStat}` : ""}`;
		case "cleaned":
			return "worktree: cleaned (no changes)";
	}
}

function formatWorkerLine(w: OrchestrationWorker): string {
	const parts = [
		`${w.id} [${w.status}]`,
		`role=${w.role}`,
		...(w.kind !== "agent" ? [`kind=${w.kind}`] : []),
		...(w.description ? [`"${w.description}"`] : []),
		...(w.activeTool ? [`tool=${w.activeTool}`] : []),
		...(w.cardId ? [`card=${w.cardId}`] : []),
		...(w.worktree ? [`worktree=${w.worktree.status}`] : []),
	];
	return `- ${parts.join(" · ")}`;
}

export function registerWorkerTool(
	pi: ExtensionAPI,
	kernel: OrchestrationKernel,
	isSwarmActive: (ctx: ExtensionContext) => boolean,
): void {
	pi.registerTool({
		name: "worker",
		label: "Worker",
		description:
			'Unified worker orchestration tool. Actions: spawn (start a foreground or background worker with optional isolation: "worktree" conflict-free auto-land and cardId linking), status (inspect one or all workers), wait (wait for worker completion), steer (redirect a running worker), resume (continue a finished worker with a new prompt), stop (abort a worker and its descendants).',
		promptSnippet: "Spawn, inspect, wait on, steer, resume, or stop bounded worker agents (supports background execution and git worktree isolation)",
		parameters: WorkerToolParameters,
		prepareArguments: (raw: unknown) => omitBlankOptionals(WorkerToolParameters, raw),
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const sessionId = ctx.sessionManager.getSessionId();
			const sessionFile = ctx.sessionManager.getSessionFile?.() ?? undefined;
			kernel.ensureSession(sessionId);
			const foremanPool = kernel.getForemanPool(sessionId);

			switch (params.action) {
				case "spawn": {
					const prompt = params.prompt?.trim();
					if (!prompt) throw new Error("worker spawn requires a non-empty prompt.");
					const role = (params.role?.trim() || "worker").toLowerCase();
					const swarmOn = isSwarmActive(ctx);
					const background = params.background === true;

					let spawnModel = params.model?.trim() || undefined;
					let spawnThinking = params.thinking as ThinkingLevel | undefined;

					if (params.worker_slot !== undefined && (!foremanPool || role !== "worker")) {
						throw new Error('worker_slot is only valid for role "worker" while Foreman mode is active.');
					}
					if (foremanPool && role === "worker") {
						if (spawnModel !== undefined) {
							throw new Error(
								"Raw model overrides are not permitted on worker spawns in Foreman mode; choose an approved 1-based worker_slot instead.",
							);
						}
						if (spawnThinking !== undefined) {
							throw new Error(
								"Raw thinking overrides are not permitted on worker spawns in Foreman mode; thinking is pinned by the Foreman pool.",
							);
						}
						const slot = params.worker_slot ?? 1;
						const pair = foremanPool.workers[slot - 1];
						if (!pair) {
							throw new Error(
								`Invalid worker_slot ${slot}: Foreman pool has ${foremanPool.workers.length} approved slot(s) (1..${foremanPool.workers.length}).`,
							);
						}
						spawnModel = `${pair.provider}/${pair.modelId}`;
						spawnThinking = foremanPool.thinking as ThinkingLevel | undefined;
					}

					const handle = kernel.runtime.spawn({
						ownerSessionId: sessionId,
						ownerSessionFile: sessionFile,
						parentToolCallId: toolCallId,
						kind: swarmOn ? "swarm" : "agent",
						role,
						prompt,
						description: params.description?.trim() || undefined,
						cwd: ctx.cwd,
						background,
						isolation: params.isolation ?? "inherit",
						cardId: params.cardId?.trim() || undefined,
						model: spawnModel,
						thinking: spawnThinking,
						retainSession: !sessionFile,
						notifyParent: background,
						signal: background ? undefined : signal,
						parentCtx: ctx,
					});

					if (background) {
						const worker = kernel.runtime.getWorker(handle.workerId);
						const wtLine = formatWorktreeSummary(worker?.worktree);
						return {
							content: [
								{
									type: "text",
									text: [
										`Started background worker.`,
										`Worker ID: ${handle.workerId}`,
										`Execution ID: ${handle.executionId}`,
										`Role: ${role}`,
										...(wtLine ? [wtLine] : []),
										"A completion notification will arrive automatically when it finishes; do not poll.",
									].join("\n"),
								},
							],
							details: {
								id: handle.workerId,
								workerId: handle.workerId,
								executionId: handle.executionId,
								role,
								status: worker?.status ?? "running",
								...(worker?.cardId ? { cardId: worker.cardId } : {}),
								...(worker?.worktree ? { worktree: worker.worktree } : {}),
							},
						};
					}

					const res = await handle.promise;
					const wtLine = formatWorktreeSummary(res.worktree);
					const body = [
						...(res.error ? [`Worker ${res.workerId} (${role}) ${res.status}: ${res.error}`] : []),
						...(res.output ? [res.output] : []),
						...(wtLine ? [wtLine] : []),
					].join("\n\n");

					return {
						content: [{ type: "text", text: body || `Worker ${res.workerId} (${role}) finished with status ${res.status}.` }],
						isError: res.status === "failed",
						details: {
							id: res.workerId,
							workerId: res.workerId,
							executionId: res.executionId,
							role,
							status: res.status,
							durationMs: res.durationMs,
							toolUses: res.toolUses,
							...(res.sessionId ? { sessionId: res.sessionId } : {}),
							...(res.sessionFile ? { sessionFile: res.sessionFile } : {}),
							...(res.worktree ? { worktree: res.worktree } : {}),
						},
					};
				}

				case "status": {
					if (params.workerId) {
						const worker = kernel.runtime.getWorker(params.workerId);
						const rec = kernel.runtime.getRecord(params.workerId);
						if (!worker || !rec || rec.ownerSessionId !== sessionId) {
							throw new Error(`No worker "${params.workerId}" in this session.`);
						}
						const wtLine = formatWorktreeSummary(worker.worktree);
						const output = worker.output ? (params.verbose ? worker.output : clip(worker.output, 1500)) : undefined;
						const lines = [
							`Worker ${worker.id} (${worker.role}, ${worker.kind}): ${worker.status}`,
							...(worker.description ? [`Description: ${worker.description}`] : []),
							...(worker.model ? [`Model: ${worker.model}`] : []),
							...(worker.activeTool ? [`Active tool: ${worker.activeTool}`] : []),
							...(worker.cardId ? [`Card: ${worker.cardId}`] : []),
							...(wtLine ? [wtLine] : []),
							...(worker.error ? [`Error: ${worker.error}`] : []),
							...(output ? ["", output] : []),
						];
						return { content: [{ type: "text", text: lines.join("\n") }], details: { worker } };
					}

					const workers = kernel.runtime.listWorkers(sessionId);
					if (workers.length === 0) {
						return { content: [{ type: "text", text: "No workers in this session." }], details: { workers: [] } };
					}
					return {
						content: [{ type: "text", text: workers.map(formatWorkerLine).join("\n") }],
						details: { workers },
					};
				}

				case "wait": {
					if (params.workerId) {
						const rec = kernel.runtime.getRecord(params.workerId);
						if (!rec || rec.ownerSessionId !== sessionId) {
							throw new Error(`No worker "${params.workerId}" in this session.`);
						}
						const res = await kernel.runtime.wait(params.workerId, { timeoutMs: params.timeoutMs, signal });
						const wtLine = formatWorktreeSummary(res.worktree);
						const text = [
							`Worker ${res.workerId} ${res.status}.`,
							...(res.error ? [`Error: ${res.error}`] : []),
							...(wtLine ? [wtLine] : []),
							...(res.output ? ["", res.output] : []),
						].join("\n");
						return {
							content: [{ type: "text", text }],
							isError: res.status === "failed",
							details: res,
						};
					}

					const active = kernel.runtime.listWorkers(sessionId).filter((w) => isOrchestrationWorkerActive(w.status));
					if (active.length === 0) {
						return { content: [{ type: "text", text: "No active workers to wait for." }], details: { results: [] } };
					}
					const results = await Promise.all(
						active.map((w) => kernel.runtime.wait(w.id, { timeoutMs: params.timeoutMs, signal })),
					);
					const summary = results.map((r) => `- ${r.workerId}: ${r.status}${r.error ? ` (${r.error})` : ""}`).join("\n");
					return { content: [{ type: "text", text: summary }], details: { results } };
				}

				case "steer": {
					const workerId = params.workerId?.trim();
					const message = params.message?.trim();
					if (!workerId) throw new Error("worker steer requires workerId.");
					if (!message) throw new Error("worker steer requires a non-empty message.");
					const rec = kernel.runtime.getRecord(workerId);
					if (!rec || rec.ownerSessionId !== sessionId) {
						throw new Error(`No worker "${workerId}" in this session.`);
					}
					await kernel.runtime.steer(workerId, message);
					return {
						content: [{ type: "text", text: `Steered worker ${workerId}.` }],
						details: { workerId, steered: true },
					};
				}

				case "resume": {
					const workerId = params.workerId?.trim();
					const prompt = params.prompt?.trim();
					if (!workerId) throw new Error("worker resume requires workerId.");
					if (!prompt) throw new Error("worker resume requires a non-empty prompt.");
					const rec = kernel.runtime.getRecord(workerId);
					if (!rec || rec.ownerSessionId !== sessionId) {
						throw new Error(`No worker "${workerId}" in this session.`);
					}
					if (foremanPool && rec.worker.role === "worker") {
						if (params.model?.trim()) {
							throw new Error("Raw model overrides are not permitted on worker resume in Foreman mode; resumed workers keep their saved model.");
						}
						if (params.thinking !== undefined) {
							throw new Error("Raw thinking overrides are not permitted on worker resume in Foreman mode.");
						}
					}
					const background = params.background === true;
					const handle = kernel.runtime.resume(workerId, prompt, {
						background,
						model: foremanPool && rec.worker.role === "worker" ? undefined : params.model?.trim() || undefined,
						thinking: foremanPool && rec.worker.role === "worker" ? undefined : (params.thinking as ThinkingLevel | undefined),
						notifyParent: background,
						signal: background ? undefined : signal,
						parentCtx: ctx,
					});

					if (background) {
						return {
							content: [
								{
									type: "text",
									text: `Resumed worker ${handle.workerId} in background.\nWorker ID: ${handle.workerId}\nExecution ID: ${handle.executionId}`,
								},
							],
							details: {
								id: handle.workerId,
								workerId: handle.workerId,
								executionId: handle.executionId,
								status: "running",
							},
						};
					}

					const res = await handle.promise;
					return {
						content: [{ type: "text", text: res.output || res.error || `Worker ${res.workerId} ${res.status}.` }],
						isError: res.status === "failed",
						details: {
							id: res.workerId,
							workerId: res.workerId,
							executionId: res.executionId,
							status: res.status,
							durationMs: res.durationMs,
						},
					};
				}

				case "stop": {
					const workerId = params.workerId?.trim();
					if (!workerId) throw new Error("worker stop requires workerId.");
					const rec = kernel.runtime.getRecord(workerId);
					if (!rec || rec.ownerSessionId !== sessionId) {
						throw new Error(`No worker "${workerId}" in this session.`);
					}
					const stopped = kernel.runtime.stop(workerId, "Stopped via worker tool");
					return {
						content: [
							{
								type: "text",
								text: stopped.length
									? `Stopped worker(s): ${stopped.join(", ")}.`
									: `Worker ${workerId} is already ${rec.worker.status}.`,
							},
						],
						details: { workerId, stopped },
					};
				}
			}
		},
	});
}
