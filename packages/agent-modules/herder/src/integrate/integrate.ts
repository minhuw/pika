import { runChecksInWorktree } from "../checks/runner.ts";
import { findGateFailedCommit, findIntegration } from "../journal/fold.ts";
import { integrationKey } from "../journal/keys.ts";
import { integrationRef } from "../run/paths.ts";
import type { RunStore } from "../run/store.ts";
import { type CheckSpec, type Faults, INTEGRATE_OPTION_KEYS, type IntegrateOptions, type IntegrateResult, type JournalInput, noFaults, type StepResult, type Vcs } from "../types.ts";
import { combineSignals, failedCheckIds, gateFailedError, requireIntegrationHead, resolveCheckSpecs } from "../utils.ts";
import { hasHerderTrailer } from "../vcs/git.ts";

interface IntegrateDeps { runId: string; store: RunStore; vcs: Vcs; checks: readonly CheckSpec[]; faults?: Faults; signal?: AbortSignal; onProgress?: () => void }
export interface IntegrateContext { from?: string; signal?: AbortSignal; onCheck?: (id: string) => void }
interface Integrator { integrate(source: StepResult | string, opts: IntegrateOptions, ctx?: IntegrateContext): Promise<IntegrateResult>; head(): string }

const INTEGRATION_SLOT = "integration";
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const result = (queues.get(key) ?? Promise.resolve()).then(fn);
	const tail = result.catch(() => {});
	queues.set(key, tail);
	void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
	return result;
}

function validateOptions(opts: IntegrateOptions): void {
	if (opts === null || typeof opts !== "object") throw new Error("integrate: options must be an object with a message");
	const unknown = Object.keys(opts).filter((key) => !(INTEGRATE_OPTION_KEYS as readonly string[]).includes(key));
	if (unknown.length) throw new Error(`integrate: unknown option${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}`);
	if (typeof opts.message !== "string" || !opts.message.trim()) throw new Error("integrate: message must be a non-empty string");
	if (hasHerderTrailer(opts.message)) throw new Error("integrate: message must not contain Herder-* trailers; integration commits are delivered as they are");
	if (opts.task !== undefined && typeof opts.task !== "string") throw new Error("integrate: task must be a string");
	if (opts.checks !== undefined && (!Array.isArray(opts.checks) || opts.checks.some((id) => typeof id !== "string"))) throw new Error("integrate: checks must be a list of check ids");
}

const selectChecks = (checks: readonly CheckSpec[], ids: readonly string[] | undefined) =>
	ids === undefined
		? checks.filter((c) => c.integrate)
		: resolveCheckSpecs(checks, ids, (id, known) => `integrate: unknown check ${JSON.stringify(id)}; known checks: ${known || "none"}`);

export function createIntegrator(deps: IntegrateDeps): Integrator {
	const { runId, store, vcs } = deps, faults = deps.faults ?? noFaults, ref = integrationRef(runId);
	const realHead = () => requireIntegrationHead(vcs, runId, `run ${runId} has no integration ref ${ref}`);
	const append = (event: JournalInput) => { store.journal.append(event); deps.onProgress?.(); };

	async function integrateLocked(source: string, opts: IntegrateOptions, specs: CheckSpec[], logicalFrom: string, signal: AbortSignal | undefined, onCheck?: (id: string) => void): Promise<IntegrateResult> {
		const { message, task } = opts, key = integrationKey(logicalFrom, source, message);
		const recorded = findIntegration(store.state(), key);
		if (recorded) return { status: "integrated", head: recorded.head, checks: recorded.checks };

		const current = realHead(), parents = vcs.parentsOf(current);
		if (parents.length === 1 && parents[0] === logicalFrom && vcs.message(current).trimEnd() === message.trimEnd()) {
			const expected = vcs.mergeTree(logicalFrom, source), tree = vcs.treeOf(current);
			if (expected.clean && expected.tree === tree) {
				append({ t: "integrate.completed", key, from: logicalFrom, source, head: current, tree, message, task, checks: [] });
				return { status: "integrated", head: current, checks: [] };
			}
		}

		signal?.throwIfAborted();
		const from = current, merged = vcs.mergeTree(from, source);
		if (!merged.clean) {
			append({ t: "integrate.failed", key, from, source, reason: "conflict", conflicts: merged.conflicts, message, task });
			return { status: "conflict", conflicts: merged.conflicts };
		}
		if (merged.tree === vcs.treeOf(from)) {
			append({ t: "integrate.completed", key, from, source, head: from, tree: merged.tree, message, task, checks: [] });
			return { status: "integrated", head: from, checks: [] };
		}
		const commit = vcs.commitTree(merged.tree, [from], message);
		faults.hit("after-merge-commit", key);
		const checks = await runChecksInWorktree(specs, {
			runId, vcs, store, slot: INTEGRATION_SLOT, commit, purpose: "integrate", key, signal, onCheck,
			onProgress: deps.onProgress, progressOn: "each",
		});
		if (checks.some((c) => !c.passed)) {
			append({ t: "integrate.failed", key, from, source, reason: "checks_failed", checks, message, task });
			return { status: "checks_failed", checks };
		}
		signal?.throwIfAborted();
		faults.hit("before-ref-advance", key);
		vcs.updateRef(ref, commit, from);
		faults.hit("after-ref-advance", key);
		append({ t: "integrate.completed", key, from, source, head: commit, tree: merged.tree, message, task, checks });
		return { status: "integrated", head: commit, checks };
	}

	return {
		head: realHead,
		async integrate(source, opts, ctx = {}) {
			validateOptions(opts);
			const specs = selectChecks(deps.checks, opts.checks);
			let commit: string;
			if (typeof source === "string") commit = vcs.resolve(source);
			else if (source === null || typeof source !== "object") throw new Error("integrate: source must be a step result or a commit");
			else if (source.status === "failed" || source.status === "stopped") throw new Error(`integrate: step ${source.key} ${source.status}; only completed steps can be integrated`);
			else if (source.status === "gate_failed") {
				const recorded = source.commit ? findGateFailedCommit(store.state(), source.commit) : undefined;
				const failed = failedCheckIds(source.checks);
				throw gateFailedError(source.key, failed.length ? failed : recorded?.failedChecks, source.commit, true);
			}
			else if (source.commit !== undefined) commit = vcs.resolve(source.commit);
			else if (source.status === "no_changes") return { status: "integrated", head: ctx.from ?? realHead() };
			else throw new Error(`integrate: step ${source.key} has no commit (read-only steps cannot be integrated)`);
			const refused = findGateFailedCommit(store.state(), commit);
			if (refused) throw gateFailedError(refused.key, refused.failedChecks, refused.commit, true);
			return serialize(store.paths.dir, () => integrateLocked(commit, opts, specs, ctx.from ?? realHead(), combineSignals(ctx.signal, deps.signal), ctx.onCheck));
		},
	};
}
