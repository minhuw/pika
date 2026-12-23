/**
 * council/index.ts — Opt-in 3-model read-only technical Council deliberation running directly on WorkerRuntime.
 *
 * Zero EventBus RPC (`subagents:rpc:*`). Spawns and resumes pinned read-only advisors directly via
 * `OrchestrationKernel.runtime`, tracks state in `OrchestrationKernel` for `OrchestrationHostBridge`,
 * and delivers the final synthesis report as a `council-report` follow-up message.
 */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { OrchestrationKernel } from "../kernel.ts";
import { omitBlankOptionals } from "../optional-args.ts";
import {
	COUNCIL_REPORT_MESSAGE_TYPE,
	errorMessage,
	type OrchestrationCouncil,
	type OrchestrationCouncilAdvisor,
} from "../types.ts";

export const COUNCIL_MEMBER_IDS = ["caspar", "melchior", "balthasar"] as const;
export type CouncilMemberId = (typeof COUNCIL_MEMBER_IDS)[number];
export { COUNCIL_REPORT_MESSAGE_TYPE };

export interface CouncilMemberSpec {
	id: CouncilMemberId;
	role: `council-${CouncilMemberId}`;
	model: string;
	thinking: "high" | "xhigh" | "max";
	label: string;
}

const defineMember = (
	id: CouncilMemberId,
	displayName: string,
	model: string,
	thinking: "high" | "xhigh" | "max",
): CouncilMemberSpec => ({
	id,
	role: `council-${id}`,
	model,
	thinking,
	label: `${displayName} (${model})`,
});

export const COUNCIL_MEMBERS: Record<CouncilMemberId, CouncilMemberSpec> = {
	caspar: defineMember("caspar", "Caspar", "magpie/gemini-4-carbon", "high"),
	melchior: defineMember("melchior", "Melchior", "magpie/gpt-6.3-astra", "max"),
	balthasar: defineMember("balthasar", "Balthasar", "magpie/claude-fable-5-2", "high"),
};

type PeerLabel = "Peer A" | "Peer B";
interface CouncilPeerMapping {
	label: PeerLabel;
	member: CouncilMemberId;
	model: string;
}
interface CouncilRoundEntryBase {
	member: CouncilMemberId;
	role: string;
	model: string;
	label: string;
	workerId: string;
	durationMs?: number;
	toolUses?: number;
}
interface CouncilRound1Entry extends CouncilRoundEntryBase {
	proposal: string;
}
interface CouncilRound2Entry extends CouncilRoundEntryBase {
	peers: CouncilPeerMapping[];
	response: string;
}
interface CouncilMemberFailure {
	member: CouncilMemberId;
	role: string;
	model: string;
	round: 1 | 2;
	error: string;
}

export interface CouncilModelRegistry {
	find(provider: string, modelId: string): { provider: string; id: string } | undefined;
	getAvailable?(): ReadonlyArray<{ provider: string; id: string }>;
	hasConfiguredAuth?(model: unknown): boolean;
}

export const COUNCIL_MENTION_RE = /\bcouncil(?:-(?:caspar|melchior|balthasar))?\b/i;

const CouncilParameters = Type.Object({
	topic: Type.String({ minLength: 1, description: "The architectural, design, or technical question for the council to deliberate." }),
	paths: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { description: "Optional repository file or directory paths for advisors to inspect first." }),
	),
	rounds: Type.Optional(
		Type.Union([Type.Literal(1), Type.Literal(2)], {
			description: "Deliberation depth: 1 (independent proposals) or 2 (independent proposals + anonymized peer cross-examination). Defaults to 2.",
		}),
	),
	members: Type.Optional(
		Type.Array(Type.Union([Type.Literal("caspar"), Type.Literal("melchior"), Type.Literal("balthasar")]), {
			minItems: 2,
			maxItems: 3,
			description: "Distinct council members to convene (minimum 2). Defaults to caspar, melchior, balthasar.",
		}),
	),
});

function splitModelRef(model: string): { provider: string; modelId: string } | undefined {
	const slash = model.indexOf("/");
	if (slash <= 0 || slash >= model.length - 1) return undefined;
	return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

function requireTopic(raw: unknown): string {
	const topic = typeof raw === "string" ? raw.trim() : "";
	if (!topic) throw new Error("Council topic must not be empty.");
	return topic;
}

export function resolveCouncilMembers(members?: readonly string[]): CouncilMemberSpec[] {
	const rawList = members === undefined ? [...COUNCIL_MEMBER_IDS] : members;
	if (!Array.isArray(rawList)) {
		throw new Error("Council members must be an array of at least 2 distinct member IDs (caspar, melchior, balthasar).");
	}
	const seen = new Set<CouncilMemberId>();
	const resolved: CouncilMemberSpec[] = [];
	for (const raw of rawList) {
		const id = typeof raw === "string" ? raw.trim() : "";
		if (!Object.hasOwn(COUNCIL_MEMBERS, id)) {
			throw new Error(`Unknown council member "${String(raw)}". Valid members: caspar, melchior, balthasar.`);
		}
		const memberId = id as CouncilMemberId;
		if (seen.has(memberId)) throw new Error(`Duplicate council member "${memberId}". Council members must be distinct.`);
		seen.add(memberId);
		resolved.push(COUNCIL_MEMBERS[memberId]);
	}
	if (resolved.length < 2) throw new Error(`Council deliberation requires at least 2 distinct members (received ${resolved.length}).`);
	if (resolved.length > 3) throw new Error(`Council deliberation supports at most 3 members (received ${resolved.length}).`);
	return resolved;
}

export function assertCouncilModelsAvailable(
	specs: readonly CouncilMemberSpec[],
	modelRegistry: CouncilModelRegistry | undefined,
): void {
	if (!modelRegistry || typeof modelRegistry.find !== "function") {
		throw new Error("Council deliberation failed: model registry is unavailable to verify pinned council models.");
	}
	const availableKeys =
		typeof modelRegistry.getAvailable === "function"
			? new Set(modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`))
			: undefined;

	const unavailable: string[] = [];
	for (const spec of specs) {
		const ref = splitModelRef(spec.model);
		const found = ref ? modelRegistry.find(ref.provider, ref.modelId) : undefined;
		if (!found) {
			unavailable.push(`${spec.id} (${spec.model}: model not registered)`);
			continue;
		}
		const hasAuth = typeof modelRegistry.hasConfiguredAuth === "function" ? modelRegistry.hasConfiguredAuth(found) : undefined;
		const inAvailable = availableKeys ? availableKeys.has(`${ref!.provider}/${ref!.modelId}`) : undefined;
		if (hasAuth === false || inAvailable === false) {
			unavailable.push(`${spec.id} (${spec.model}: model unavailable or missing credentials)`);
		}
	}
	if (unavailable.length > 0) {
		throw new Error(`Council deliberation failed: pinned council model(s) unavailable — ${unavailable.join("; ")}.`);
	}
}

export function rotatePeersForMember<T extends { member: CouncilMemberId }>(
	proposals: readonly T[],
	selfIndex: number,
): Array<T & { label: PeerLabel }> {
	if (proposals.length < 2 || proposals.length > 3) {
		throw new Error(`rotatePeersForMember requires 2 or 3 proposals (received ${proposals.length}).`);
	}
	if (!Number.isInteger(selfIndex) || selfIndex < 0 || selfIndex >= proposals.length) {
		throw new Error(`Invalid selfIndex ${selfIndex} for ${proposals.length} proposals.`);
	}
	const rotated: Array<T & { label: PeerLabel }> = [];
	for (let step = 1; step < proposals.length; step++) {
		const peerIndex = (selfIndex + step) % proposals.length;
		rotated.push({ ...proposals[peerIndex]!, label: step === 1 ? "Peer A" : "Peer B" });
	}
	return rotated;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const IDENTITY_LEAK_PATTERNS: readonly RegExp[] = Object.values(COUNCIL_MEMBERS)
	.flatMap((m) => {
		const ref = splitModelRef(m.model);
		return ref ? [m.model, m.role, ref.modelId] : [m.model, m.role];
	})
	.map((token) => new RegExp(`\\b${escapeRegExp(token)}\\b`, "gi"));

export const scrubModelIdentity = (text: string): string =>
	IDENTITY_LEAK_PATTERNS.reduce((acc, pattern) => acc.replace(pattern, "[redacted-advisor]"), text);

export function buildRound1Prompt(input: { topic: string; paths?: readonly string[] }): string {
	const topic = requireTopic(input.topic);
	const paths = (input.paths ?? []).map((p) => p.trim()).filter(Boolean);
	const pathSection =
		paths.length > 0
			? ["## Starting Paths", ...paths.map((p) => `- \`${p}\``), "", "Inspect the listed paths using read-only tools before formulating your proposal."]
			: ["## Codebase Inspection", "Locate and inspect the relevant files, types, interfaces, and call sites using read-only tools before formulating your proposal."];
	return [
		"# Council Deliberation — Round 1 (Independent Proposal)",
		"",
		"## Topic",
		topic,
		"",
		...pathSection,
		"",
		"## Instructions",
		"- Ground every claim in concrete `file:line` codebase evidence. Distinguish observed facts from assumptions.",
		"- Keep your proposal concise, structured, and high-signal.",
		"- Respond using these exact sections:",
		"",
		"### 1. Proposed Design / API Contract",
		"Concrete architecture, boundaries, data flow, and type/function signatures.",
		"",
		"### 2. Key Tradeoffs & Assumptions",
		"Why this design beats realistic alternatives, and what assumptions it relies on.",
		"",
		"### 3. Edge Cases & Failure Modes",
		"Critical edge cases, failure handling, and how the design should be verified.",
	].join("\n");
}

export function buildRound2Prompt(input: { topic: string; peers: readonly { label: string; text: string }[] }): string {
	const topic = requireTopic(input.topic);
	if (!Array.isArray(input.peers) || input.peers.length === 0) {
		throw new Error("Round 2 requires at least one peer proposal.");
	}
	const peerBlocks = input.peers.flatMap((peer) => [`## ${peer.label}`, scrubModelIdentity(peer.text.trim()), ""]);
	return [
		"# Council Deliberation — Round 2 (Anonymized Peer Cross-Examination)",
		"",
		"## Original Topic",
		topic,
		"",
		"## Anonymized Peer Proposals",
		"Peer identities and presentation order have been randomized and anonymized.",
		"",
		...peerBlocks,
		"## Evaluation Rubric",
		"- Evaluate each peer proposal strictly on technical soundness, simplicity, and verifiable `file:line` codebase evidence.",
		"- Ignore response length, formatting polish, and rhetorical confidence.",
		"- Do not herd toward majority opinion if codebase evidence contradicts it.",
		"- Do not speculate about which advisor authored any peer proposal.",
		"",
		"## Required Output Sections",
		"### 1. Adopt",
		"### 2. Critique",
		"### 3. Revised Design & Verdict",
		"- **Stance:** `converged` or `tradeoff`.",
		"- **Revised Design:** Your updated recommendation or crisp characterization of the remaining tradeoff.",
	].join("\n");
}

export function formatCouncilReport(input: {
	councilId?: string;
	topic: string;
	paths?: readonly string[];
	rounds: 1 | 2;
	members: readonly CouncilMemberId[];
	round1: readonly CouncilRound1Entry[];
	round2: readonly CouncilRound2Entry[];
	failures: readonly CouncilMemberFailure[];
}): string {
	const lines: string[] = [
		"# Council Deliberation Report",
		"",
		...(input.councilId ? [`- **Council ID:** \`${input.councilId}\``] : []),
		`- **Topic:** ${input.topic}`,
		...(input.paths?.length ? [`- **Paths:** ${input.paths.map((p) => `\`${p}\``).join(", ")}`] : []),
		`- **Rounds:** ${input.rounds}`,
		`- **Panel:** ${input.members.map((id) => COUNCIL_MEMBERS[id].label).join(", ")}`,
	];
	if (input.failures.length > 0) {
		lines.push("", "## Member Failures");
		for (const f of input.failures) lines.push(`- **${COUNCIL_MEMBERS[f.member].label}** (Round ${f.round}): ${f.error}`);
	}
	lines.push("", "## Round 1 — Independent Proposals");
	for (const entry of input.round1) lines.push("", `### ${entry.label}`, "", entry.proposal.trim());
	if (input.rounds === 2 && input.round2.length > 0) {
		lines.push("", "## Round 2 — Cross-Examination & Revised Designs");
		for (const entry of input.round2) {
			const mapping = entry.peers.map((p) => `${p.label} = ${COUNCIL_MEMBERS[p.member].label}`).join(", ");
			lines.push("", `### ${entry.label}`, `_Anonymized peer mapping: ${mapping}_`, "", entry.response.trim());
		}
	}
	lines.push(
		"",
		"## Stake-Free Parent Synthesis Instructions",
		"You did not author any of the proposals above. Act as a stake-free judge:",
		"1. **Convergence:** Identify where the advisors converged after cross-examination.",
		"2. **Evidence over verbosity:** Resolve disagreements using cited `file:line` evidence and simplicity.",
		"3. **Recommendation:** Present the synthesized design (or surface any genuine `tradeoff` fork for a user decision).",
	);
	return lines.join("\n");
}

const COUNCIL_USAGE = [
	"Usage:",
	"  /council <topic or design question>   start a background council deliberation",
	"  /council status                       show active council deliberations",
	"  /council stop [councilId]             cancel active council deliberation(s)",
	"Pinned council members:",
	...COUNCIL_MEMBER_IDS.map((id) => {
		const m = COUNCIL_MEMBERS[id];
		return `  - ${id}: ${m.role} (${m.model}, thinking: ${m.thinking})`;
	}),
].join("\n");

interface ActiveCouncilRun {
	councilId: string;
	sessionId: string;
	topic: string;
	shortTopic: string;
	rounds: 1 | 2;
	phase: 1 | 2;
	advisors: Map<CouncilMemberId, OrchestrationCouncilAdvisor>;
	workerIds: Set<string>;
	startedAt: number;
	cancel: (reason: string) => void;
}

const registeredTargets = new WeakSet<object>();

function hasCouncilBranchState(branch: readonly SessionEntry[] | undefined): boolean {
	return Boolean(
		branch?.some(
			(entry) =>
				(entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "council") ||
				(entry.type === "custom" &&
					entry.customType === "pi-extensions.command" &&
					(entry.data as { command?: unknown } | undefined)?.command === "council"),
		),
	);
}

function toSnapshot(run: ActiveCouncilRun, status: string, running: boolean): OrchestrationCouncil {
	return {
		councilId: run.councilId,
		title: run.shortTopic,
		status,
		running,
		phase: running ? `Round ${run.phase}` : status,
		advisors: [...run.advisors.values()].map((a) => ({ ...a })),
	};
}

export function registerCouncil(pi: ExtensionAPI, kernel: OrchestrationKernel): void {
	// Deduplicate across extension facades belonging to the same Pi session (e.g. orchestration/index.ts
	// + optional orchestration/council.ts both share one `pi.events` bus).
	const dedupeKey: object = (pi.events as object | undefined) ?? pi;
	if (registeredTargets.has(dedupeKey)) return;
	registeredTargets.add(dedupeKey);

	const activeRuns = new Map<string, ActiveCouncilRun>();
	let currentSessionId: string | undefined;
	let statusSetter: ((key: string, text: string | undefined) => void) | undefined;

	function refreshStatus(overrideSetter?: (key: string, text: string | undefined) => void): void {
		if (overrideSetter) statusSetter = overrideSetter;
		if (!statusSetter) return;
		let text: string | undefined;
		if (activeRuns.size === 1) {
			const run = activeRuns.values().next().value!;
			const done = [...run.advisors.values()].filter((a) => !a.running).length;
			text = `council R${run.phase} (${done}/${run.advisors.size})`;
		} else if (activeRuns.size > 1) {
			text = `council ×${activeRuns.size}`;
		}
		try {
			statusSetter("council", text);
		} catch {}
	}

	function cancelAll(reason: string): string[] {
		const runs = [...activeRuns.values()];
		for (const run of runs) run.cancel(reason);
		return runs.map((r) => r.councilId);
	}

	function activateCouncilTool(): void {
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		const active = pi.getActiveTools();
		if (!active.includes("council")) pi.setActiveTools([...active, "council"]);
	}

	function bindSession(ctx: ExtensionContext | undefined): void {
		const sid = ctx?.sessionManager?.getSessionId?.();
		if (!sid) return;
		currentSessionId = sid;
		kernel.ensureSession(sid);
		kernel.registerSessionHandlers(sid, {
			stopCouncil: (councilId) => {
				const run = activeRuns.get(councilId);
				if (!run || run.sessionId !== sid) return false;
				run.cancel("Council deliberation stopped by host.");
				return true;
			},
		});
		if (hasCouncilBranchState(ctx?.sessionManager?.getBranch?.())) activateCouncilTool();
	}

	pi.on("session_start", (_event, ctx) => bindSession(ctx));
	pi.on("session_tree", (_event, ctx) => bindSession(ctx));
	pi.on("session_before_switch", () => {
		cancelAll("Council deliberation cancelled: session switched.");
	});
	pi.on("session_shutdown", () => {
		cancelAll("Council deliberation cancelled: session shutdown.");
		currentSessionId = undefined;
	});
	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user" && typeof event.prompt === "string" && COUNCIL_MENTION_RE.test(event.prompt)) {
			activateCouncilTool();
		}
	});

	pi.registerTool({
		name: "council",
		label: "Council",
		defaultActive: false,
		description: `Convene a 3-model read-only technical council (Caspar, Melchior, Balthasar) asynchronously for a 2-round deliberation on difficult architecture or design tradeoffs. Returns a launch receipt immediately; Round 1 independent proposals and Round 2 anonymized peer cross-examination run directly on WorkerRuntime in the background, and the completed report arrives as a follow-up message.`,
		promptSnippet:
			"Convene the 3-model read-only technical council asynchronously for 2-round architectural deliberation (returns immediately; report arrives as a follow-up message)",
		parameters: CouncilParameters,
		prepareArguments: (raw: unknown) => omitBlankOptionals(CouncilParameters, raw, { dropZeroKeys: ["rounds"] }),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if ((params as Record<string, unknown>).model !== undefined) {
				throw new Error("Model overrides are not permitted on council; members use pinned council advisor roles.");
			}
			const topic = requireTopic(params.topic);
			const rounds: 1 | 2 = params.rounds ?? 2;
			if (rounds !== 1 && rounds !== 2) throw new Error("Council rounds must be 1 or 2.");
			const specs = resolveCouncilMembers(params.members);
			const paths = params.paths?.map((p) => p.trim()).filter(Boolean);
			if (signal?.aborted) throw new Error("Council deliberation aborted.");

			assertCouncilModelsAvailable(specs, ctx?.modelRegistry as CouncilModelRegistry | undefined);

			const sessionId = ctx.sessionManager.getSessionId();
			const sessionFile = ctx.sessionManager.getSessionFile?.() ?? undefined;
			bindSession(ctx);

			const councilId = `council-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
			const shortTopic = topic.replace(/\s+/g, " ").slice(0, 60);
			const memberIds = specs.map((s) => s.id);
			const advisors = new Map<CouncilMemberId, OrchestrationCouncilAdvisor>(
				specs.map((s) => [
					s.id,
					{
						advisorId: s.id,
						label: s.label,
						role: s.role,
						model: s.model,
						status: "running",
						running: true,
					},
				]),
			);

			let cancelled = false;
			let cleanedUp = false;
			const workerIds = new Set<string>();
			const runStatusSetter = typeof ctx?.ui?.setStatus === "function" ? ctx.ui.setStatus.bind(ctx.ui) : undefined;

			const activeRun: ActiveCouncilRun = {
				councilId,
				sessionId,
				topic,
				shortTopic,
				rounds,
				phase: 1,
				advisors,
				workerIds,
				startedAt: Date.now(),
				cancel: (reason: string) => {
					if (cancelled) return;
					cancelled = true;
					for (const wid of workerIds) {
						kernel.runtime.stop(wid, reason);
					}
					for (const adv of advisors.values()) {
						if (adv.running) {
							adv.running = false;
							adv.status = "stopped";
						}
					}
					cleanup("stopped");
				},
			};

			const cleanup = (finalStatus: string) => {
				if (cleanedUp) return;
				cleanedUp = true;
				activeRuns.delete(councilId);
				kernel.upsertCouncil(sessionId, toSnapshot(activeRun, finalStatus, false));
				refreshStatus();
				for (const wid of workerIds) {
					void kernel.runtime.releaseSession(wid);
				}
			};

			const round1Prompt = buildRound1Prompt({ topic, paths });
			const launched: Array<{ spec: CouncilMemberSpec; workerId: string; promise: ReturnType<typeof kernel.runtime.spawn>["promise"] }> = [];
			const launchFailures: CouncilMemberFailure[] = [];

			for (const spec of specs) {
				try {
					const handle = kernel.runtime.spawn({
						ownerSessionId: sessionId,
						ownerSessionFile: sessionFile,
						kind: "council",
						role: spec.role,
						prompt: round1Prompt,
						description: `Council R1 (${spec.id}): ${shortTopic}`,
						cwd: ctx.cwd,
						background: true,
						model: spec.model,
						thinking: spec.thinking,
						councilId,
						retainSession: rounds === 2,
						notifyParent: false,
						parentCtx: ctx,
					});
					workerIds.add(handle.workerId);
					const adv = advisors.get(spec.id)!;
					adv.workerId = handle.workerId;
					launched.push({ spec, workerId: handle.workerId, promise: handle.promise });
				} catch (error) {
					const msg = errorMessage(error);
					launchFailures.push({ member: spec.id, role: spec.role, model: spec.model, round: 1, error: msg });
					const adv = advisors.get(spec.id)!;
					adv.running = false;
					adv.status = "failed";
					adv.summary = msg;
				}
			}

			if (launched.length < 2) {
				for (const item of launched) kernel.runtime.stop(item.workerId, "Insufficient council quorum");
				throw new Error(
					`Council deliberation failed: at least 2 members must start in Round 1, but only ${launched.length} started. Failures: ${launchFailures.map((f) => `${f.member} (${f.error})`).join("; ")}`,
				);
			}

			activeRuns.set(councilId, activeRun);
			kernel.upsertCouncil(sessionId, toSnapshot(activeRun, "running", true));
			refreshStatus(runStatusSetter);

			// Background orchestration across Round 1 and Round 2.
			void (async () => {
				const round1: CouncilRound1Entry[] = [];
				const round2: CouncilRound2Entry[] = [];
				const failures: CouncilMemberFailure[] = [...launchFailures];

				const deliver = (content: string, details: Record<string, unknown>) => {
					if (cancelled) return;
					try {
						pi.sendMessage(
							{ customType: COUNCIL_REPORT_MESSAGE_TYPE, content, display: true, details },
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					} catch {
						// Ignore disposed session handles.
					}
				};

				try {
					const r1Results = await Promise.all(
						launched.map(async ({ spec, workerId, promise }) => {
							const res = await promise;
							const adv = advisors.get(spec.id)!;
							adv.sessionId = res.sessionId;
							const text = res.output.trim();
							if (res.status === "done" && text) {
								adv.status = rounds === 2 ? "round1_done" : "done";
								adv.running = rounds === 2;
								kernel.upsertCouncil(sessionId, toSnapshot(activeRun, "running", true));
								refreshStatus();
								return { ok: true as const, spec, workerId, text, res };
							}
							const err = res.error ?? (!text ? "Empty Round 1 proposal" : `status ${res.status}`);
							adv.status = "failed";
							adv.running = false;
							adv.summary = err;
							kernel.upsertCouncil(sessionId, toSnapshot(activeRun, "running", true));
							refreshStatus();
							return { ok: false as const, spec, error: err };
						}),
					);

					if (cancelled) return;

					for (const item of r1Results) {
						if (item.ok) {
							round1.push({
								member: item.spec.id,
								role: item.spec.role,
								model: item.spec.model,
								label: item.spec.label,
								workerId: item.workerId,
								proposal: item.text,
								durationMs: item.res.durationMs,
								toolUses: item.res.toolUses,
							});
						} else {
							failures.push({
								member: item.spec.id,
								role: item.spec.role,
								model: item.spec.model,
								round: 1,
								error: item.error,
							});
						}
					}

					if (round1.length < 2) {
						const errMsg = `Council deliberation failed: at least 2 members must succeed in Round 1, but only ${round1.length} succeeded.`;
						cleanup("failed");
						deliver(`# Council Deliberation Failed (\`${councilId}\`)\n\n- **Topic:** ${topic}\n- **Error:** ${errMsg}`, {
							councilId,
							topic,
							error: errMsg,
							failures,
						});
						return;
					}

					if (rounds === 2) {
						activeRun.phase = 2;
						for (const entry of round1) {
							const adv = advisors.get(entry.member)!;
							adv.running = true;
							adv.status = "running";
						}
						kernel.upsertCouncil(sessionId, toSnapshot(activeRun, "running", true));
						refreshStatus();

						const r2Results = await Promise.all(
							round1.map(async (entry, idx) => {
								const peers = rotatePeersForMember(round1, idx);
								const prompt = buildRound2Prompt({
									topic,
									peers: peers.map((p) => ({ label: p.label, text: p.proposal })),
								});
								try {
									const handle = kernel.runtime.resume(entry.workerId, prompt, {
										background: true,
										notifyParent: false,
										retainSession: false,
										parentCtx: ctx,
									});
									const res = await handle.promise;
									const adv = advisors.get(entry.member)!;
									adv.running = false;
									const text = res.output.trim();
									if (res.status === "done" && text) {
										adv.status = "done";
										kernel.upsertCouncil(sessionId, toSnapshot(activeRun, "running", true));
										refreshStatus();
										return {
											ok: true as const,
											entry,
											peers: peers.map((p) => ({ label: p.label, member: p.member, model: p.model })),
											text,
											res,
										};
									}
									const err = res.error ?? (!text ? "Empty Round 2 response" : `status ${res.status}`);
									adv.status = "failed";
									adv.summary = err;
									kernel.upsertCouncil(sessionId, toSnapshot(activeRun, "running", true));
									refreshStatus();
									return { ok: false as const, entry, error: err };
								} catch (error) {
									const err = errorMessage(error);
									const adv = advisors.get(entry.member)!;
									adv.running = false;
									adv.status = "failed";
									adv.summary = err;
									return { ok: false as const, entry, error: err };
								}
							}),
						);

						if (cancelled) return;

						for (const item of r2Results) {
							if (item.ok) {
								round2.push({
									member: item.entry.member,
									role: item.entry.role,
									model: item.entry.model,
									label: item.entry.label,
									workerId: item.entry.workerId,
									peers: item.peers,
									response: item.text,
									durationMs: item.res.durationMs,
									toolUses: item.res.toolUses,
								});
							} else {
								failures.push({
									member: item.entry.member,
									role: item.entry.role,
									model: item.entry.model,
									round: 2,
									error: item.error,
								});
							}
						}
					}

					const report = formatCouncilReport({
						councilId,
						topic,
						paths,
						rounds,
						members: memberIds,
						round1,
						round2,
						failures,
					});
					cleanup("completed");
					deliver(report, { councilId, topic, paths, rounds, members: memberIds, round1, round2, failures });
				} catch (error) {
					if (cancelled) return;
					const errMsg = errorMessage(error);
					cleanup("failed");
					deliver(`# Council Deliberation Failed (\`${councilId}\`)\n\n- **Topic:** ${topic}\n- **Error:** ${errMsg}`, {
						councilId,
						topic,
						error: errMsg,
						failures,
					});
				}
			})();

			return {
				content: [
					{
						type: "text",
						text: [
							`Council deliberation \`${councilId}\` started in the background (${rounds} round${rounds === 1 ? "" : "s"}).`,
							`- **Topic:** ${topic}`,
							`- **Panel:** ${specs.map((s) => s.label).join(", ")}`,
							"End your turn and wait for the `council-report` follow-up message; do not poll.",
						].join("\n"),
					},
				],
				details: { councilId, topic, rounds, members: memberIds, workerIds: [...workerIds] },
			};
		},
	});

	pi.registerCommand("council", {
		description: "Convene the three-model technical council on an architectural or design question: /council <topic> | status | stop [id]",
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "council", kind: "extension", extension: "orchestration" });
			const trimmed = args.trim();
			if (!trimmed || trimmed === "help") {
				ctx.ui.notify(COUNCIL_USAGE, "info");
				return;
			}
			const [sub, ...rest] = trimmed.split(/\s+/);
			const action = sub!.toLowerCase();
			if (action === "status") {
				const runs = [...activeRuns.values()].filter((r) => !currentSessionId || r.sessionId === currentSessionId);
				if (runs.length === 0) {
					ctx.ui.notify("No active council deliberations.", "info");
					return;
				}
				const lines = runs.map((r) => {
					const done = [...r.advisors.values()].filter((a) => !a.running).length;
					return `- ${r.councilId}: Round ${r.phase}/${r.rounds} (${done}/${r.advisors.size}) — ${r.shortTopic}`;
				});
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			if (action === "stop") {
				const targetId = rest[0]?.trim();
				if (targetId) {
					const run = activeRuns.get(targetId);
					if (!run) {
						ctx.ui.notify(`No active council deliberation "${targetId}".`, "warning");
						return;
					}
					run.cancel("Council deliberation stopped by user.");
					ctx.ui.notify(`Stopped council deliberation ${targetId}.`, "info");
					return;
				}
				const stopped = cancelAll("Council deliberation stopped by user.");
				ctx.ui.notify(
					stopped.length ? `Stopped ${stopped.length} council deliberation(s): ${stopped.join(", ")}.` : "No active council deliberations.",
					"info",
				);
				return;
			}

			activateCouncilTool();
			pi.sendMessage(
				{
					customType: "council-request",
					content: `Convene the technical council on this topic by calling the \`council\` tool:\n\n${trimmed}`,
					display: true,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		},
	});
}
