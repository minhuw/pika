/**
 * kernel.ts — Process-global OrchestrationKernel & unified OrchestrationHostBridge (`Symbol.for("pi-pika.orchestration")`).
 *
 * Single source of truth connecting WorkerRuntime, Swarm, Herder, Council, and the Pika Host Bridge.
 */
import {
	countActiveOrchestrationItems,
	createEmptyOrchestrationSnapshot,
	isOrchestrationWorkerActive,
	type OrchestrationBoard,
	type OrchestrationCommandResult,
	type OrchestrationControlCommand,
	type OrchestrationCouncil,
	type OrchestrationHerderRun,
	type OrchestrationHerderStopScope,
	type OrchestrationHostBridge,
	type OrchestrationStateSnapshot,
	type OrchestrationStopResult,
	type OrchestrationStopTarget,
	resolveOrchestrationStopTargetId,
	setOrchestrationBridge,
} from "../../orchestration-contract.ts";
import {
	getOrCreateProcessSingleton,
	notifyActiveDescendantsChanged,
	registerActiveDescendantsContributor,
} from "../../runtime-registry.ts";
import { WorkerRuntime } from "./runtime.ts";
import { errorMessage } from "./types.ts";

const KERNEL_SINGLETON_KEY = Symbol.for("pi-pika.orchestration.kernel");

export interface SessionControlHandlers {
	setSwarm?: (enabled: boolean) => Promise<void> | void;
	clearBoard?: () => void;
	stopHerder?: (runId: string, scope: OrchestrationHerderStopScope) => Promise<boolean> | boolean;
	stopCouncil?: (councilId: string) => Promise<boolean> | boolean;
}

interface SessionState {
	sessionId: string;
	updatedAt: number;
	swarmActive: boolean;
	board: OrchestrationBoard;
	herderRuns: Map<string, OrchestrationHerderRun>;
	councils: Map<string, OrchestrationCouncil>;
	handlers: SessionControlHandlers;
}

function cloneBoard(board: OrchestrationBoard): OrchestrationBoard {
	return {
		version: 1,
		...(board.sessionId !== undefined ? { sessionId: board.sessionId } : {}),
		...(board.updatedAt !== undefined ? { updatedAt: board.updatedAt } : {}),
		cards: board.cards.map((card) => ({ ...card })),
	};
}

function cloneHerderRun(run: OrchestrationHerderRun): OrchestrationHerderRun {
	return {
		...run,
		steps: run.steps.map((step) => ({ ...step })),
	};
}

function cloneCouncil(council: OrchestrationCouncil): OrchestrationCouncil {
	return {
		...council,
		advisors: council.advisors.map((advisor) => ({ ...advisor })),
	};
}

export class OrchestrationKernel {
	readonly runtime: WorkerRuntime;
	readonly bridge: OrchestrationHostBridge;
	private readonly sessions = new Map<string, SessionState>();
	private readonly listeners = new Set<(snapshot: OrchestrationStateSnapshot) => void>();
	private disposeActiveDescendants?: () => void;
	private lastActiveTotal = 0;

	constructor(runtime?: WorkerRuntime) {
		this.runtime = runtime ?? new WorkerRuntime();
		this.runtime.subscribe((event) => {
			this.touch(event.ownerSessionId);
		});

		this.bridge = {
			getSnapshot: (sessionId) => this.getSnapshot(sessionId),
			subscribe: (listener) => this.subscribe(listener),
			dispatchCommand: (sessionId, command) => this.dispatchCommand(sessionId, command),
			stopTarget: (sessionId, target) => this.stopTarget(sessionId, target),
			countActive: (sessionId) => this.countActive(sessionId),
		};

		this.registerHostIntegrations();
	}

	registerHostIntegrations(): void {
		setOrchestrationBridge(this.bridge);
		this.disposeActiveDescendants ??= registerActiveDescendantsContributor("orchestration", () => this.countActive());
	}

	/** Resets state (intended for test isolation). */
	reset(): void {
		this.sessions.clear();
		this.listeners.clear();
		this.lastActiveTotal = 0;
		this.registerHostIntegrations();
		notifyActiveDescendantsChanged();
	}

	ensureSession(sessionId: string): SessionState {
		let state = this.sessions.get(sessionId);
		if (!state) {
			const now = Date.now();
			const empty = createEmptyOrchestrationSnapshot(sessionId, now);
			state = {
				sessionId,
				updatedAt: now,
				swarmActive: false,
				board: empty.board,
				herderRuns: new Map(),
				councils: new Map(),
				handlers: {},
			};
			this.sessions.set(sessionId, state);
		}
		return state;
	}

	registerSessionHandlers(sessionId: string, handlers: Partial<SessionControlHandlers>): void {
		const state = this.ensureSession(sessionId);
		Object.assign(state.handlers, handlers);
	}

	removeSession(sessionId: string): void {
		this.sessions.delete(sessionId);
		this.syncActiveDescendants();
	}

	setSwarmActive(sessionId: string, active: boolean): void {
		const state = this.ensureSession(sessionId);
		if (state.swarmActive === active) return;
		state.swarmActive = active;
		this.touch(sessionId);
	}

	setBoard(sessionId: string, board: OrchestrationBoard): void {
		const state = this.ensureSession(sessionId);
		state.board = cloneBoard(board);
		this.touch(sessionId);
	}

	upsertHerderRun(sessionId: string, run: OrchestrationHerderRun): void {
		const state = this.ensureSession(sessionId);
		state.herderRuns.set(run.runId, cloneHerderRun(run));
		this.touch(sessionId);
	}

	removeHerderRun(sessionId: string, runId: string): void {
		const state = this.sessions.get(sessionId);
		if (!state?.herderRuns.delete(runId)) return;
		this.touch(sessionId);
	}

	upsertCouncil(sessionId: string, council: OrchestrationCouncil): void {
		const state = this.ensureSession(sessionId);
		state.councils.set(council.councilId, cloneCouncil(council));
		this.touch(sessionId);
	}

	removeCouncil(sessionId: string, councilId: string): void {
		const state = this.sessions.get(sessionId);
		if (!state?.councils.delete(councilId)) return;
		this.touch(sessionId);
	}

	getSnapshot(sessionId: string): OrchestrationStateSnapshot | undefined {
		const state = this.sessions.get(sessionId);
		if (!state) return undefined;
		return {
			version: 1,
			sessionId: state.sessionId,
			updatedAt: state.updatedAt,
			swarmActive: state.swarmActive,
			board: cloneBoard(state.board),
			workers: this.runtime.listWorkers(sessionId),
			herderRuns: [...state.herderRuns.values()].map(cloneHerderRun),
			councils: [...state.councils.values()].map(cloneCouncil),
		};
	}

	subscribe(listener: (snapshot: OrchestrationStateSnapshot) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	countActive(sessionId?: string): number {
		if (sessionId !== undefined) {
			return countActiveOrchestrationItems(this.getSnapshot(sessionId));
		}
		let total = 0;
		for (const id of this.sessions.keys()) {
			total += countActiveOrchestrationItems(this.getSnapshot(id));
		}
		return total;
	}

	async dispatchCommand(sessionId: string, command: OrchestrationControlCommand): Promise<OrchestrationCommandResult> {
		const state = this.sessions.get(sessionId);
		if (!state) {
			return { ok: false, error: `Unknown orchestration session "${sessionId}".` };
		}
		try {
			switch (command.action) {
				case "set_swarm": {
					if (state.handlers.setSwarm) {
						await state.handlers.setSwarm(command.enabled);
					} else {
						this.setSwarmActive(sessionId, command.enabled);
					}
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "set_selfdrive":
					return { ok: false, error: "set_selfdrive is managed by selfdrive, not orchestration." };
				case "board_clear": {
					if (state.handlers.clearBoard) {
						state.handlers.clearBoard();
					} else {
						state.board = {
							...state.board,
							updatedAt: Date.now(),
							cards: state.board.cards.filter((c) => c.status === "todo" || c.status === "doing" || c.status === "blocked"),
						};
						this.touch(sessionId);
					}
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "worker_steer": {
					const rec = this.runtime.getRecord(command.workerId);
					if (!rec || rec.ownerSessionId !== sessionId) {
						return { ok: false, error: `Worker "${command.workerId}" does not belong to session "${sessionId}".` };
					}
					await this.runtime.steer(command.workerId, command.message);
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "worker_stop": {
					const rec = this.runtime.getRecord(command.workerId);
					if (!rec || rec.ownerSessionId !== sessionId) {
						return { ok: false, error: `Worker "${command.workerId}" does not belong to session "${sessionId}".` };
					}
					this.runtime.stop(command.workerId, "Stopped by host");
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "herder_stop": {
					const scope: OrchestrationHerderStopScope = command.scope ?? "launch";
					const stopped = state.handlers.stopHerder ? await state.handlers.stopHerder(command.runId, scope) : false;
					if (!stopped) {
						return { ok: false, error: `No active Herder ${scope} found for run "${command.runId}".` };
					}
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "council_stop": {
					const stopped = state.handlers.stopCouncil ? await state.handlers.stopCouncil(command.councilId) : false;
					if (!stopped) {
						return { ok: false, error: `No active council "${command.councilId}" found.` };
					}
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
			}
		} catch (error) {
			return { ok: false, error: errorMessage(error) };
		}
	}

	async stopTarget(sessionId: string, target: OrchestrationStopTarget): Promise<OrchestrationStopResult> {
		const targetId = resolveOrchestrationStopTargetId(target);
		if (!targetId) {
			return { ok: false, stopped: false, error: `Missing target id for stop kind "${target.kind}".` };
		}
		const state = this.sessions.get(sessionId);
		if (!state) {
			return { ok: false, stopped: false, error: `Unknown orchestration session "${sessionId}".` };
		}

		try {
			switch (target.kind) {
				case "worker":
				case "subagent": {
					const rec = this.runtime.getRecord(targetId);
					if (!rec || rec.ownerSessionId !== sessionId) {
						return { ok: false, stopped: false, error: `Worker "${targetId}" not found in session "${sessionId}".` };
					}
					if (!isOrchestrationWorkerActive(rec.worker.status)) {
						return { ok: true, stopped: false, alreadyStopped: true };
					}
					const stopped = this.runtime.stop(targetId, "Stopped by host");
					return { ok: true, stopped: stopped.length > 0, ...(stopped.length === 0 ? { alreadyStopped: true } : {}) };
				}
				case "herder_launch":
				case "herder_run": {
					const scope: OrchestrationHerderStopScope = target.kind === "herder_launch" ? "launch" : "run";
					const run = state.herderRuns.get(targetId);
					if (run && !run.running && !run.launchActive && scope === "launch") {
						return { ok: true, stopped: false, alreadyStopped: true };
					}
					const stopped = state.handlers.stopHerder ? await state.handlers.stopHerder(targetId, scope) : false;
					if (stopped) return { ok: true, stopped: true };
					if (run) return { ok: true, stopped: false, alreadyStopped: true };
					return { ok: false, stopped: false, error: `Herder run "${targetId}" not found.` };
				}
				case "council": {
					const council = state.councils.get(targetId);
					if (council && !council.running) {
						return { ok: true, stopped: false, alreadyStopped: true };
					}
					const stopped = state.handlers.stopCouncil ? await state.handlers.stopCouncil(targetId) : false;
					if (stopped) return { ok: true, stopped: true };
					if (council) return { ok: true, stopped: false, alreadyStopped: true };
					return { ok: false, stopped: false, error: `Council "${targetId}" not found.` };
				}
			}
		} catch (error) {
			return { ok: false, stopped: false, error: errorMessage(error) };
		}
	}

	private touch(sessionId: string): void {
		const state = this.sessions.get(sessionId);
		if (!state) return;
		state.updatedAt = Math.max(Date.now(), state.updatedAt + 1);
		const snapshot = this.getSnapshot(sessionId);
		this.syncActiveDescendants();
		if (!snapshot) return;
		for (const listener of [...this.listeners]) {
			try {
				listener(snapshot);
			} catch {
				// Listener failures never break orchestration state transitions.
			}
		}
	}

	private syncActiveDescendants(): void {
		const next = this.countActive();
		if (next !== this.lastActiveTotal) {
			this.lastActiveTotal = next;
			notifyActiveDescendantsChanged();
		}
	}
}

export function getOrchestrationKernel(): OrchestrationKernel {
	const kernel = getOrCreateProcessSingleton(KERNEL_SINGLETON_KEY, () => new OrchestrationKernel());
	kernel.registerHostIntegrations();
	return kernel;
}
