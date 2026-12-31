import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import { activeOrchestrationChildSessionIds } from "../../orchestration-contract.ts";
import { OrchestrationKernel } from "../src/kernel.ts";
import { loadRoles, resolveRole, setRoleModelOverride } from "../src/roles.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import type { ExecuteSessionContext } from "../src/types.ts";
import { createMockPiHarness } from "./support/git-fixture.ts";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

afterEach(() => {
	for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
	vi.useRealTimers();
});

describe("roles & per-role model overrides", () => {
	it("loads built-in roles and layers project .agents/*.md overrides", () => {
		const agentDir = makeTempDir("orch-agent-");
		const projectDir = makeTempDir("orch-proj-");
		mkdirSync(join(projectDir, ".agents"), { recursive: true });
		writeFileSync(
			join(projectDir, ".agents", "specialist.md"),
			[
				"---",
				"name: specialist",
				"description: Custom project specialist",
				"tools: read, grep",
				"model: openai/gpt-test",
				"thinking: medium",
				"---",
				"Inspect carefully.",
			].join("\n"),
		);

		const roles = loadRoles({ cwd: projectDir, agentDir });
		expect(roles.has("worker")).toBe(true);
		expect(roles.has("explorer")).toBe(true);
		expect(roles.has("verifier")).toBe(true);
		expect(roles.has("tester")).toBe(true);
		expect(roles.has("curator")).toBe(true);
		expect(roles.has("resolver")).toBe(true);
		expect(roles.has("council-caspar")).toBe(true);
		expect(roles.has("council-melchior")).toBe(true);
		expect(roles.has("council-balthasar")).toBe(true);
		expect(resolveRole(roles, "recon")).toBeUndefined();

		const spec = resolveRole(roles, "specialist");
		expect(spec).toMatchObject({
			name: "specialist",
			write: false,
			tools: ["read", "grep"],
			model: "openai/gpt-test",
			thinking: "medium",
			prompt: "Inspect carefully.",
		});

		const updated = setRoleModelOverride("worker", "anthropic/claude-test", agentDir);
		expect(updated.worker).toBe("anthropic/claude-test");
		expect(() => setRoleModelOverride("council-caspar", "openai/other", agentDir)).toThrow(/not permitted/);
		const reset = setRoleModelOverride("worker", "reset", agentDir);
		expect(reset.worker).toBeUndefined();
	});
});

describe("WorkerRuntime", () => {
	it("executes foreground & background workers, emits notifications on turn end, and supports resume with fresh executionId", async () => {
		vi.useFakeTimers();
		const agentDir = makeTempDir("orch-rt-");
		const h = createMockPiHarness({ sessionId: "sess-1" });
		const steers: string[] = [];
		const resolvers = new Map<string, (text: string) => void>();

		const runtime = new WorkerRuntime({
			executor: async (ctx: ExecuteSessionContext) => {
				ctx.onSession({
					id: `child-${ctx.workerId}`,
					session: {
						steer: async (msg: string) => {
							steers.push(`${ctx.workerId}:${msg}`);
						},
						abort: async () => {},
						dispose: () => {},
						extensionRunner: { hasHandlers: () => false },
					} as any,
				});
				ctx.onActiveTool("read");
				ctx.onToolUse();
				const text = await new Promise<string>((resolve) => {
					resolvers.set(ctx.executionId, resolve);
				});
				ctx.onActiveTool(undefined);
				return { text, usage: { input: 10, output: 5, cost: 0.01 }, sessionId: `child-${ctx.workerId}` };
			},
		});

		const detach = runtime.attachSessionChannel("sess-1", h.pi);
		runtime.onParentAgentStart("sess-1");

		const bg = runtime.spawn({
			ownerSessionId: "sess-1",
			kind: "agent",
			role: "worker",
			prompt: "first pass",
			description: "First task",
			cwd: agentDir,
			agentDir,
			background: true,
			notifyParent: true,
			retainSession: true,
		});

		expect(runtime.getWorker(bg.workerId)?.status).toBe("running");
		expect(runtime.getWorker(bg.workerId)?.activeTool).toBe("read");
		expect(runtime.countActive("sess-1")).toBe(1);

		await runtime.steer(bg.workerId, "focus on tests");
		expect(steers).toEqual([`${bg.workerId}:focus on tests`]);

		resolvers.get(bg.executionId)!("done pass 1");
		const res1 = await bg.promise;
		expect(res1.status).toBe("done");
		expect(res1.output).toBe("done pass 1");
		expect(runtime.countActive("sess-1")).toBe(0);

		runtime.onParentTurnEnd("sess-1", "toolUse");
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]!.message.customType).toBe("subagent-notification");
		expect(h.sentMessages[0]!.message.details).toMatchObject({
			id: bg.workerId,
			executionId: bg.executionId,
			status: "done",
			totalCost: 0.01,
		});

		const resumed = runtime.resume(bg.workerId, "second pass", { background: true, notifyParent: true });
		expect(resumed.executionId).not.toBe(bg.executionId);
		resolvers.get(resumed.executionId)!("done pass 2");
		const res2 = await resumed.promise;
		expect(res2.output).toBe("done pass 2");
		runtime.onParentTurnEnd("sess-1", "toolUse");
		expect(h.sentMessages).toHaveLength(2);
		expect(h.sentMessages[1]!.message.details.executionId).toBe(resumed.executionId);

		detach();
		await runtime.disposeSession("sess-1");
	});

	it("enforces nesting depth guard and cascades stop across descendant workers", async () => {
		const agentDir = makeTempDir("orch-nest-");
		const abortedIds: string[] = [];
		const runtime = new WorkerRuntime({
			maxDepth: 1,
			executor: async (ctx) =>
				new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => {
						abortedIds.push(ctx.workerId);
						resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } });
					});
				}),
		});

		const parent = runtime.spawn({
			ownerSessionId: "sess-nest",
			kind: "agent",
			role: "worker",
			prompt: "root",
			cwd: agentDir,
			agentDir,
			background: true,
		});
		const child = runtime.spawn({
			ownerSessionId: "sess-nest",
			parentWorkerId: parent.workerId,
			kind: "agent",
			role: "explorer",
			prompt: "nested",
			cwd: agentDir,
			agentDir,
			background: true,
		});

		expect(() =>
			runtime.spawn({
				ownerSessionId: "sess-nest",
				parentWorkerId: child.workerId,
				kind: "agent",
				role: "explorer",
				prompt: "too deep",
				cwd: agentDir,
				agentDir,
				background: true,
			}),
		).toThrow(/depth limit exceeded/i);

		const stopped = runtime.stop(parent.workerId, "cancel tree");
		expect(stopped).toEqual([parent.workerId, child.workerId]);
		const [r1, r2] = await Promise.all([parent.promise, child.promise]);
		expect([r1.status, r2.status]).toEqual(["stopped", "stopped"]);
		expect(abortedIds.sort()).toEqual([parent.workerId, child.workerId].sort());
		await runtime.disposeSession("sess-nest");
	});

	it("disposes disk-backed sessions on completion, enforces LRU+TTL for in-memory retained sessions, evicts settled records, clamps stored output, and bounds concurrency without nested deadlock", async () => {
		vi.useFakeTimers();
		const agentDir = makeTempDir("orch-perf-");
		const diskSessionFile = join(agentDir, "child.jsonl");
		writeFileSync(diskSessionFile, '{"type":"session"}\n');

		const shutdownReasons: string[] = [];
		const disposedIds: string[] = [];
		let resumedWithFile: string | undefined;
		let resumedWithLive: unknown;

		const makeFakeSession = (label: string) =>
			({
				steer: async () => {},
				abort: async () => {},
				dispose: () => {
					disposedIds.push(label);
				},
				extensionRunner: {
					hasHandlers: (name: string) => name === "session_shutdown",
					emit: async (ev: { type: string; reason: string }) => {
						shutdownReasons.push(`${label}:${ev.type}:${ev.reason}`);
					},
				},
			}) as any;

		const bigOutput = "Z".repeat(80 * 1024);
		const rtDisk = new WorkerRuntime({
			maxSettledRecords: 3,
			executor: async (ctx) => {
				if (ctx.request.prompt === "resume-disk") {
					resumedWithFile = ctx.resumeSessionFile;
					resumedWithLive = ctx.resumeSession;
				}
				const sess = makeFakeSession(ctx.executionId);
				ctx.onSession({ id: `s-${ctx.workerId}`, file: diskSessionFile, session: sess });
				return {
					text: ctx.request.prompt === "big" ? bigOutput : "ok",
					data: { huge: [1, 2, 3] },
					usage: { input: 1, output: 1 },
					session: sess,
					sessionId: `s-${ctx.workerId}`,
					sessionFile: diskSessionFile,
				};
			},
		});

		const hBig = rtDisk.spawn({
			ownerSessionId: "s-disk",
			kind: "agent",
			role: "worker",
			prompt: "big",
			cwd: agentDir,
			agentDir,
			retainSession: true,
			parentCtx: { fakeParent: true } as any,
		});
		const bigRes = await hBig.promise;
		expect(bigRes.output.length).toBe(80 * 1024);
		expect(bigRes.data).toEqual({ huge: [1, 2, 3] });
		expect(shutdownReasons).toEqual([`${hBig.executionId}:session_shutdown:quit`]);
		expect(disposedIds).toEqual([hBig.executionId]);
		const rec = rtDisk.getRecord(hBig.workerId)!;
		expect(rec.liveSession).toBeUndefined();
		expect(rec.parentCtx).toBeUndefined();
		expect(rec.data).toBeUndefined();
		expect(Buffer.byteLength(rec.worker.output ?? "", "utf8")).toBeLessThanOrEqual(64 * 1024);

		const hResume = rtDisk.resume(hBig.workerId, "resume-disk");
		await hResume.promise;
		expect(resumedWithFile).toBe(diskSessionFile);
		expect(resumedWithLive).toBeUndefined();

		const settledIds = [hBig.workerId];
		for (let i = 0; i < 4; i++) {
			const h = rtDisk.spawn({ ownerSessionId: "s-disk", kind: "agent", role: "worker", prompt: `p-${i}`, cwd: agentDir, agentDir });
			await h.promise;
			settledIds.push(h.workerId);
		}
		expect(rtDisk.listWorkers("s-disk")).toHaveLength(3);
		expect(rtDisk.getRecord(settledIds[0]!)).toBeUndefined();
		expect(rtDisk.getRecord(settledIds[1]!)).toBeUndefined();
		expect(rtDisk.getRecord(settledIds[4]!)).toBeDefined();

		const memDisposed: string[] = [];
		const rtMem = new WorkerRuntime({
			maxRetainedSessions: 2,
			retainedSessionTtlMs: 5_000,
			executor: async (ctx) => {
				const sess = {
					steer: async () => {},
					abort: async () => {},
					dispose: () => memDisposed.push(ctx.request.prompt),
					extensionRunner: { hasHandlers: () => false },
				} as any;
				ctx.onSession({ id: `m-${ctx.workerId}`, session: sess });
				return { text: ctx.request.prompt, usage: { input: 1, output: 1 }, session: sess };
			},
		});
		const m1 = rtMem.spawn({ ownerSessionId: "s-mem", kind: "agent", role: "worker", prompt: "m1", cwd: agentDir, agentDir, retainSession: true });
		await m1.promise;
		const m2 = rtMem.spawn({ ownerSessionId: "s-mem", kind: "agent", role: "worker", prompt: "m2", cwd: agentDir, agentDir, retainSession: true });
		await m2.promise;
		expect(memDisposed).toEqual([]);
		const m3 = rtMem.spawn({ ownerSessionId: "s-mem", kind: "agent", role: "worker", prompt: "m3", cwd: agentDir, agentDir, retainSession: true });
		await m3.promise;
		expect(memDisposed).toEqual(["m1"]);
		expect(rtMem.getRecord(m1.workerId)?.liveSession).toBeUndefined();
		expect(rtMem.getRecord(m2.workerId)?.liveSession).toBeDefined();
		expect(rtMem.getRecord(m3.workerId)?.liveSession).toBeDefined();

		await vi.advanceTimersByTimeAsync(5_001);
		expect(memDisposed).toEqual(["m1", "m2", "m3"]);
		expect(rtMem.getRecord(m2.workerId)?.liveSession).toBeUndefined();
		expect(rtMem.getRecord(m3.workerId)?.liveSession).toBeUndefined();

		vi.useRealTimers();
		let concurrentDepth0 = 0;
		let peakDepth0 = 0;
		const gateResolvers = new Map<string, () => void>();
		const rtConc: WorkerRuntime = new WorkerRuntime({
			maxConcurrentWorkers: 2,
			maxDepth: 2,
			executor: async (ctx) => {
				if ((ctx.request.depth ?? 0) === 0) {
					concurrentDepth0++;
					peakDepth0 = Math.max(peakDepth0, concurrentDepth0);
				}
				try {
					if (ctx.request.prompt === "parent-with-nested") {
						const nested = rtConc.spawn({
							ownerSessionId: ctx.request.ownerSessionId,
							parentWorkerId: ctx.workerId,
							kind: "agent",
							role: "explorer",
							prompt: "nested-child",
							cwd: agentDir,
							agentDir,
						});
						const nestedRes = await nested.promise;
						return { text: `parent:${nestedRes.output}`, usage: { input: 1, output: 1 } };
					}
					if (ctx.request.prompt === "nested-child") {
						return { text: "child-ok", usage: { input: 1, output: 1 } };
					}
					await new Promise<void>((resolve) => {
						gateResolvers.set(ctx.request.prompt, resolve);
						ctx.signal.addEventListener("abort", () => resolve(), { once: true });
					});
					return { text: ctx.request.prompt, aborted: ctx.signal.aborted, usage: { input: 1, output: 1 } };
				} finally {
					if ((ctx.request.depth ?? 0) === 0) concurrentDepth0--;
				}
			},
		});

		const w1 = rtConc.spawn({ ownerSessionId: "s-conc", kind: "agent", role: "worker", prompt: "w1", cwd: agentDir, agentDir, background: true });
		const w2 = rtConc.spawn({ ownerSessionId: "s-conc", kind: "agent", role: "worker", prompt: "parent-with-nested", cwd: agentDir, agentDir, background: true });
		const w3 = rtConc.spawn({ ownerSessionId: "s-conc", kind: "agent", role: "worker", prompt: "w3", cwd: agentDir, agentDir, background: true });
		const w4 = rtConc.spawn({ ownerSessionId: "s-conc", kind: "agent", role: "worker", prompt: "w4", cwd: agentDir, agentDir, background: true });

		expect(rtConc.getWorker(w3.workerId)?.status).toBe("queued");
		expect(rtConc.getWorker(w4.workerId)?.status).toBe("queued");

		rtConc.stop(w4.workerId, "cancel queued");
		const r4 = await w4.promise;
		expect(r4.status).toBe("stopped");

		const r2 = await w2.promise;
		expect(r2.output).toBe("parent:child-ok");

		await new Promise((r) => setTimeout(r, 10));
		gateResolvers.get("w1")?.();
		gateResolvers.get("w3")?.();
		const [r1, r3] = await Promise.all([w1.promise, w3.promise]);
		expect([r1.status, r3.status]).toEqual(["done", "done"]);
		expect(peakDepth0).toBe(2);

		await rtDisk.disposeSession("s-disk");
		await rtMem.disposeSession("s-mem");
		await rtConc.disposeSession("s-conc");
	});

	it("tracks all live child session ids including hidden Arena candidates and clears on finish, crash, and hibernation", async () => {
		const dir = makeTempDir("orch-live-");
		const host = createAgentHostContext();
		const gates = new Map<string, () => void>();
		const runtime = new WorkerRuntime({
			host,
			acquireArenaWorktree: async (_cwd, workerId, baseSha) => ({
				vcs: {} as never,
				path: dir,
				workPath: dir,
				branch: `pika/arena/${workerId}`,
				baseSha,
				workerId,
			}),
			finalizeArenaWorktree: async () => ({ hasChanges: false }),
			executor: async (ctx) => {
				ctx.onSession({ id: `live-${ctx.workerId}`, session: { abort: async () => {}, dispose: () => {} } as any });
				if (ctx.request.prompt === "CRASH") {
					await new Promise<void>((resolve) => gates.set(ctx.workerId, resolve));
					throw new Error("boom");
				}
				if (ctx.request.prompt === "HOLD") {
					await new Promise<void>((resolve) => {
						gates.set(ctx.workerId, resolve);
						ctx.signal.addEventListener("abort", () => resolve(), { once: true });
					});
					return { text: "", aborted: ctx.signal.aborted, usage: { input: 0, output: 0 }, sessionId: `live-${ctx.workerId}` };
				}
				return { text: "ok", usage: { input: 0, output: 0 }, sessionId: `live-${ctx.workerId}` };
			},
		});
		const kernel = new OrchestrationKernel(runtime, host);
		const changes: string[] = [];
		const unsub = kernel.bridge.subscribeLiveChildSessionIds?.((owner) => changes.push(owner));
		const until = async (cond: () => boolean, ms = 2_000) => {
			for (const deadline = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 10))) {
				if (Date.now() > deadline) throw new Error("timed out waiting for live child session");
			}
		};

		const arena = runtime.spawn({
			ownerSessionId: "live-root",
			kind: "swarm",
			role: "worker",
			prompt: "HOLD",
			cwd: dir,
			agentDir: dir,
			foremanArena: { baseSha: "a".repeat(40), matchId: "match-1" },
		});
		const arenaSid = `live-${arena.workerId}`;
		await until(() => runtime.liveChildSessionIds("live-root").includes(arenaSid));
		expect(runtime.liveChildSessionIds("live-root")).toEqual([arenaSid]);
		expect(kernel.bridge.liveChildSessionIds?.("live-root")).toEqual([arenaSid]);
		// Arena candidates stay hidden from visible worker lists/snapshots.
		expect(runtime.listWorkers("live-root")).toEqual([]);
		expect(kernel.bridge.getSnapshot("live-root")?.workers ?? []).toEqual([]);
		gates.get(arena.workerId)?.();
		await arena.promise;
		expect(runtime.liveChildSessionIds("live-root")).toEqual([]);
		expect(changes).toContain("live-root");

		const crashing = runtime.spawn({
			ownerSessionId: "live-root",
			kind: "swarm",
			role: "worker",
			prompt: "CRASH",
			cwd: dir,
			agentDir: dir,
		});
		await until(() => runtime.liveChildSessionIds("live-root").includes(`live-${crashing.workerId}`));
		gates.get(crashing.workerId)?.();
		await crashing.promise;
		expect(runtime.liveChildSessionIds("live-root")).toEqual([]);

		const hibernated = runtime.spawn({
			ownerSessionId: "live-root",
			kind: "swarm",
			role: "worker",
			prompt: "HOLD",
			cwd: dir,
			agentDir: dir,
			foremanArena: { baseSha: "a".repeat(40), matchId: "match-2" },
		});
		await until(() => runtime.liveChildSessionIds("live-root").includes(`live-${hibernated.workerId}`));
		await runtime.disposeSession("live-root");
		expect(runtime.liveChildSessionIds("live-root")).toEqual([]);
		await hibernated.promise;
		unsub?.();
	});

	it("excludes settled blocked workers from live child sessions and allows resuming them", async () => {
		const dir = makeTempDir("orch-blocked-");
		const host = createAgentHostContext();
		let releaseSecond!: () => void;
		let runs = 0;
		const runtime = new WorkerRuntime({
			host,
			executor: async (ctx) => {
				ctx.onSession({ id: `blocked-child-${ctx.workerId}`, session: { abort: async () => {}, dispose: () => {} } as any });
				runs++;
				if (runs === 1) {
					return { text: "### Status\nBLOCKED\nwaiting", usage: { input: 0, output: 0 }, sessionId: `blocked-child-${ctx.workerId}` };
				}
				await new Promise<void>((resolve) => {
					releaseSecond = resolve;
				});
				return { text: "done", usage: { input: 0, output: 0 }, sessionId: `blocked-child-${ctx.workerId}` };
			},
		});
		const handle = runtime.spawn({
			ownerSessionId: "owner",
			kind: "swarm",
			role: "worker",
			prompt: "block",
			cwd: dir,
			agentDir: dir,
		});
		const first = await handle.promise;
		expect(first.status).toBe("blocked");
		const worker = runtime.getWorker(handle.workerId)!;
		expect(worker.status).toBe("blocked");
		expect(typeof worker.finishedAt).toBe("number");
		expect(runtime.liveChildSessionIds("owner")).toEqual([]);
		expect(
			activeOrchestrationChildSessionIds({
				version: 1,
				sessionId: "owner",
				updatedAt: Date.now(),
				swarmActive: false,
				board: { version: 1, cards: [] },
				workers: [worker],
				herderRuns: [],
				councils: [],
			}),
		).toEqual([]);

		const resumed = runtime.resume(handle.workerId, "continue");
		expect(resumed.workerId).toBe(handle.workerId);
		expect(runtime.liveChildSessionIds("owner")).toEqual([`blocked-child-${handle.workerId}`]);
		releaseSecond();
		const second = await resumed.promise;
		expect(second.status).toBe("done");
		expect(runtime.liveChildSessionIds("owner")).toEqual([]);
	});
});
