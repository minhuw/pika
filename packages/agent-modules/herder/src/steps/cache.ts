import { DEFAULT_ROLE, TRAILER_FINGERPRINT, TRAILER_STEP } from "../config.ts";
import { findCompletion, type RunState } from "../journal/fold.ts";
import { stepFingerprint, stepId } from "../journal/keys.ts";
import type { AgentOptions, CheckSpec, RoleDefinition, StepCompletedEvent, Vcs } from "../types.ts";
import { resolveCheckSpecs } from "../utils.ts";

export interface StepIdentity { id: string; explicitId: boolean; fingerprint: string; role: RoleDefinition; write: boolean; base: string; gates: CheckSpec[] }

export function resolveIdentity(prompt: string, opts: AgentOptions, roles: ReadonlyMap<string, RoleDefinition>, checks: readonly CheckSpec[], base: string): StepIdentity {
	if (typeof prompt !== "string" || !prompt) throw new Error("agent() needs a non-empty prompt");
	const name = opts.role ?? DEFAULT_ROLE, defined = roles.get(name);
	if (!defined) throw new Error(`unknown role ${JSON.stringify(name)}; known roles: ${[...roles.keys()].join(", ")}`);
	if (opts.write === true && !defined.write) throw new Error(`role ${JSON.stringify(name)} is read-only; it cannot run with write: true`);
	const write = opts.write ?? defined.write;
	const gateIds = opts.gate === undefined ? [] : typeof opts.gate === "string" ? [opts.gate] : opts.gate;
	const gates = resolveCheckSpecs(checks, gateIds, (id, known) => `unknown gate ${JSON.stringify(id)}; the goal's checks are: ${known || "(none)"}`);
	if (opts.id !== undefined && (typeof opts.id !== "string" || !opts.id)) throw new Error("agent() id must be a non-empty string");
	const role = write === defined.write ? defined : { ...defined, write };
	const fingerprint = stepFingerprint({ kind: "agent", role: name, roleSha: defined.sha256, prompt, schema: opts.schema, write, base, gates });
	return { id: opts.id ?? stepId("agent", name, prompt), explicitId: opts.id !== undefined, fingerprint, role, write, base, gates };
}

type Lookup =
	| { kind: "hit"; completion: StepCompletedEvent }
	| { kind: "adopt"; commit: string; changed: boolean }
	| { kind: "miss"; changed: boolean; staleRef: boolean };

export function lookupStep(state: RunState, vcs: Vcs, ref: string, key: string, identity: StepIdentity, fresh: boolean): Lookup {
	const { fingerprint, base } = identity, current = vcs.readRef(ref), record = state.steps.get(key);
	const latest = record?.completed ?? record?.started ?? record?.failed;
	const changed = latest !== undefined && latest.fingerprint !== fingerprint;
	if (fresh) return { kind: "miss", changed, staleRef: current !== null };
	const completion = findCompletion(state, key, fingerprint);
	if (completion && (completion.commit === undefined || current === completion.commit)) return { kind: "hit", completion };
	if (current !== null && !completion && adoptable(vcs, current, key, fingerprint, base)) return { kind: "adopt", commit: current, changed };
	return { kind: "miss", changed, staleRef: current !== null };
}

function adoptable(vcs: Vcs, commit: string, key: string, fingerprint: string, base: string): boolean {
	const parents = vcs.parentsOf(commit), trailers = vcs.trailers(commit);
	return parents.length === 1 && parents[0] === base && trailers[TRAILER_FINGERPRINT.toLowerCase()] === fingerprint && trailers[TRAILER_STEP.toLowerCase()] === key;
}

export const TRAILER_REPLY = "Herder-Reply";
export const stepMessage = (key: string, fingerprint: string, replyRef?: string) =>
	`herder step ${key}\n\n${TRAILER_STEP}: ${key}\n${TRAILER_FINGERPRINT}: ${fingerprint}\n${replyRef === undefined ? "" : `${TRAILER_REPLY}: ${replyRef}\n`}`;
