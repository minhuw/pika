import { randomUUID } from "node:crypto";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { notifyActiveDescendantsChanged, registerActiveDescendantsContributor, registerCouncilHostStop } from "../runtime-registry.ts";

const COUNCIL_MEMBER_IDS = ["caspar", "melchior", "balthasar"] as const;
export type CouncilMemberId = (typeof COUNCIL_MEMBER_IDS)[number];
export const COUNCIL_REPORT_MESSAGE_TYPE = "council-report";

interface CouncilMemberSpec {
	id: CouncilMemberId;
	agentType: `council-${CouncilMemberId}`;
	model: string;
	thinking: "high" | "xhigh";
	label: string;
}

const defineCouncilMember = (id: CouncilMemberId, displayName: string, model: string, thinking: "high" | "xhigh"): CouncilMemberSpec => ({
	id,
	agentType: `council-${id}`,
	model,
	thinking,
	label: `${displayName} (${model})`,
});

export const COUNCIL_MEMBERS: Record<CouncilMemberId, CouncilMemberSpec> = {
	caspar: defineCouncilMember("caspar", "Caspar", "magpie/gemini-4-carbon", "high"),
	melchior: defineCouncilMember("melchior", "Melchior", "magpie/gpt-6.2-astra", "xhigh"),
	balthasar: defineCouncilMember("balthasar", "Balthasar", "magpie/claude-fable-5-2", "high"),
};

const COUNCIL_AGENT_TYPES = new Set<string>(Object.values(COUNCIL_MEMBERS).map((m) => m.agentType));

type PeerLabel = "Peer A" | "Peer B";
interface CouncilPeerMapping { label: PeerLabel; member: CouncilMemberId; model: string }
interface CouncilRoundEntryBase {
	member: CouncilMemberId;
	agentType: string;
	model: string;
	label: string;
	agentId: string;
	durationMs?: number;
	toolUses?: number;
}
interface CouncilRound1Entry extends CouncilRoundEntryBase { proposal: string }
interface CouncilRound2Entry extends CouncilRoundEntryBase { peers: CouncilPeerMapping[]; response: string }
interface CouncilMemberFailure { member: CouncilMemberId; agentType: string; model: string; round: 1 | 2; error: string }
interface CouncilReportInput {
	councilId?: string;
	topic: string;
	paths?: readonly string[];
	rounds: 1 | 2;
	members: readonly CouncilMemberId[];
	round1: readonly CouncilRound1Entry[];
	round2: readonly CouncilRound2Entry[];
	failures: readonly CouncilMemberFailure[];
}

const CouncilParameters = Type.Object({
	topic: Type.String({ minLength: 1, description: "The architectural, design, or difficult technical question for the council to deliberate." }),
	paths: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { description: "Optional repository file or directory paths for council members to inspect first." }),
	),
	rounds: Type.Optional(
		Type.Union([Type.Literal(1), Type.Literal(2)], {
			description: "Deliberation depth: 1 (independent proposals only) or 2 (independent proposals + anonymized peer cross-examination). Defaults to 2.",
		}),
	),
	members: Type.Optional(
		Type.Array(Type.Union([Type.Literal("caspar"), Type.Literal("melchior"), Type.Literal("balthasar")]), {
			minItems: 2,
			maxItems: 3,
			description: "Distinct council members to convene (minimum 2). Defaults to all three: caspar, melchior, balthasar.",
		}),
	),
});

export interface CouncilModelRegistry {
	find(provider: string, modelId: string): { provider: string; id: string } | undefined;
	getAvailable?(): ReadonlyArray<{ provider: string; id: string }>;
	hasConfiguredAuth?(model: any): boolean;
}

function splitModelRef(model: string): { provider: string; modelId: string } | undefined {
	const slashIdx = model.indexOf("/");
	if (slashIdx <= 0 || slashIdx >= model.length - 1) return undefined;
	return { provider: model.slice(0, slashIdx), modelId: model.slice(slashIdx + 1) };
}

function requireTopic(raw: unknown): string {
	const topic = typeof raw === "string" ? raw.trim() : "";
	if (!topic) throw new Error("Council topic must not be empty.");
	return topic;
}

const formatPanel = (members: readonly CouncilMemberId[]) => members.map((id) => COUNCIL_MEMBERS[id].label).join(", ");
const formatFailureSummary = (failures: readonly CouncilMemberFailure[]) => failures.map((f) => `${f.member} (${f.error})`).join("; ");

function assertMinRound1(succeeded: number, failures: readonly CouncilMemberFailure[]): void {
	if (succeeded < 2) {
		throw new Error(
			`Council deliberation failed: at least 2 members must succeed in Round 1, but only ${succeeded} succeeded. Failures: ${formatFailureSummary(failures)}`,
		);
	}
}

export function assertCouncilModelsAvailable(specs: readonly CouncilMemberSpec[], modelRegistry: CouncilModelRegistry | undefined): void {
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
		return ref ? [m.model, m.agentType, ref.modelId] : [m.model, m.agentType];
	})
	.map((token) => new RegExp(`\\b${escapeRegExp(token)}\\b`, "gi"));

const scrubModelIdentity = (text: string) =>
	IDENTITY_LEAK_PATTERNS.reduce((acc, pattern) => acc.replace(pattern, "[redacted-advisor]"), text);

export function buildRound1Prompt(input: { topic: string; paths?: readonly string[] }): string {
	const topic = requireTopic(input.topic);
	const paths = (input.paths ?? []).map((p) => p.trim()).filter(Boolean);
	const pathSection =
		paths.length > 0
			? [
					"## Starting Paths",
					...paths.map((p) => `- \`${p}\``),
					"",
					"Inspect the listed paths (and any relevant callers, types, and tests) using read-only tools before formulating your proposal.",
				]
			: [
					"## Codebase Inspection",
					"Locate and inspect the relevant files, types, interfaces, and call sites using read-only tools before formulating your proposal.",
				];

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
		"- Keep your proposal concise, structured, and high-signal; avoid filler or unnecessary verbosity.",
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
		"## Evaluation Rubric (Bias & Verbosity Normalization)",
		"- Evaluate each peer proposal strictly on technical soundness, simplicity, and verifiable `file:line` codebase evidence.",
		"- Ignore response length, formatting polish, and rhetorical confidence: a shorter, evidence-backed design is superior to a longer, speculative one.",
		"- Do not herd toward majority opinion if codebase evidence contradicts it. Verify disputed claims with read-only tools when needed.",
		"- Do not speculate about which advisor authored any peer proposal.",
		"",
		"## Required Output Sections",
		"Respond using these exact sections:",
		"",
		"### 1. Adopt",
		"Specific ideas, invariants, or edge-case protections from `Peer A` or `Peer B` that strengthen your design.",
		"",
		"### 2. Critique",
		"Concrete technical flaws, over-engineering, unverified assumptions, or failure modes in `Peer A` or `Peer B`, citing `file:line` evidence.",
		"",
		"### 3. Revised Design & Verdict",
		"- **Stance:** `converged` (a clear best synthesis exists) or `tradeoff` (a genuine architectural fork requires a user decision).",
		"- **Revised Design:** Your updated, self-contained recommendation incorporating the strongest insights, or a crisp characterization of the remaining tradeoff.",
	].join("\n");
}

type CouncilReportMeta = Pick<CouncilReportInput, "topic" | "paths" | "rounds" | "members" | "failures">;

function formatCouncilReportHeader(
	input: CouncilReportMeta & { title: string; councilIdBullet?: string; error?: string },
): string[] {
	const lines: string[] = [
		input.title,
		"",
		...(input.councilIdBullet ? [`- **Council ID:** \`${input.councilIdBullet}\``] : []),
		`- **Topic:** ${input.topic}`,
		...(input.paths?.length ? [`- **Paths:** ${input.paths.map((p) => `\`${p}\``).join(", ")}`] : []),
		`- **Rounds:** ${input.rounds}`,
		`- **Panel:** ${formatPanel(input.members)}`,
		...(input.error !== undefined ? [`- **Error:** ${input.error}`] : []),
	];
	if (input.failures.length > 0) {
		lines.push("", "## Member Failures");
		for (const f of input.failures) lines.push(`- **${COUNCIL_MEMBERS[f.member].label}** (Round ${f.round}): ${f.error}`);
	}
	return lines;
}

export function formatCouncilReport(input: CouncilReportInput): string {
	const lines = formatCouncilReportHeader({ ...input, title: "# Council Deliberation Report", councilIdBullet: input.councilId });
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
		"1. **Convergence:** Identify where the council advisors converged after cross-examination.",
		"2. **Evidence over verbosity:** Resolve disagreements using cited `file:line` codebase evidence and architectural simplicity, discounting response length or rhetorical confidence.",
		"3. **Recommendation:** Present the synthesized design (or surface any genuine `tradeoff` fork that requires a user decision) and outline concrete next steps.",
	);
	return lines.join("\n");
}

interface RpcReply<T = unknown> { success: boolean; data?: T; error?: string }
interface LifecycleSettlePayload {
	id: string;
	type?: string;
	description?: string;
	result?: string;
	error?: string;
	status?: string;
	toolUses?: number;
	runToolUses?: number;
	durationMs?: number;
}
type SettleOutcome = { event: "completed" | "failed"; data: LifecycleSettlePayload };

const DEFAULT_PING_TIMEOUT_MS = 1000;

function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(total / 60);
	const seconds = total % 60;
	return minutes === 0 ? `${seconds}s` : `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

const formatCouncilFailure = (input: CouncilReportMeta & { councilId: string; error: string }) =>
	formatCouncilReportHeader({ ...input, title: `# Council Deliberation Failed (\`${input.councilId}\`)` }).join("\n");

interface ActiveCouncilRun {
	councilId: string;
	topic: string;
	shortTopic: string;
	rounds: 1 | 2;
	members: CouncilMemberId[];
	phase: 1 | 2;
	completedInPhase: number;
	totalInPhase: number;
	startedAt: number;
	cancel: (reason: string) => void;
}

const COUNCIL_USAGE = [
	"Usage:",
	"  /council <topic or design question>   start a background council deliberation",
	"  /council status                        show active council deliberations",
	"  /council stop [councilId]              cancel active council deliberation(s)",
	"Pinned council members:",
	...COUNCIL_MEMBER_IDS.map((id) => {
		const m = COUNCIL_MEMBERS[id];
		return `  - ${id}:${id === "balthasar" ? "  " : " "}${m.agentType} (${m.model}, thinking: ${m.thinking})`;
	}),
].join("\n");

export const COUNCIL_MENTION_RE = /\bcouncil(?:-(?:caspar|melchior|balthasar))?\b/i;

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

function parseSettledOutcome(
	settled: SettleOutcome,
	emptyError: string,
): { ok: true; text: string; durationMs?: number; toolUses?: number } | { ok: false; error: string } {
	const { status, error, durationMs, runToolUses, toolUses } = settled.data;
	const isSuccess = settled.event === "completed" && (status === undefined || status === "completed" || status === "steered");
	const text = typeof settled.data.result === "string" ? settled.data.result.trim() : "";
	if (!isSuccess || !text) {
		return { ok: false, error: error ?? (!text ? emptyError : `status ${String(status)}`) };
	}
	return { ok: true, text, durationMs, toolUses: runToolUses ?? toolUses };
}

export default function councilExtension(pi: ExtensionAPI): void {
	const activeRuns = new Map<string, ActiveCouncilRun>();
	const globalOwnedAgentIds = new Set<string>();
	let statusSetter: ((key: string, text: string | undefined) => void) | undefined;
	let disposeHostStop: (() => void) | undefined;
	let disposeActiveDescendants: (() => void) | undefined;

	const ensureHostHooks = () => {
		disposeHostStop ??= registerCouncilHostStop((councilId) => {
			const target = activeRuns.get(councilId);
			if (!target) return false;
			target.cancel("Council deliberation stopped by host.");
			return true;
		});
		disposeActiveDescendants ??= registerActiveDescendantsContributor("council", () => activeRuns.size);
	};

	const releaseHostHooks = () => {
		disposeHostStop?.();
		disposeHostStop = undefined;
		disposeActiveDescendants?.();
		disposeActiveDescendants = undefined;
	};

	function refreshStatus(overrideSetter?: (key: string, text: string | undefined) => void): void {
		if (overrideSetter) statusSetter = overrideSetter;
		if (!statusSetter) return;
		let nextText: string | undefined;
		if (activeRuns.size === 1) {
			const run = activeRuns.values().next().value!;
			nextText = `council R${run.phase} (${run.completedInPhase}/${run.totalInPhase})`;
		} else if (activeRuns.size > 1) {
			nextText = `council ×${activeRuns.size}`;
		}
		try {
			statusSetter("council", nextText);
		} catch {
			// Ignore stale/disposed UI handles during shutdown or session switch.
		}
	}

	function cancelAllActiveRuns(reason: string): string[] {
		const runs = [...activeRuns.values()];
		for (const run of runs) run.cancel(reason);
		return runs.map((r) => r.councilId);
	}

	function activateCouncilTool(): void {
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		const active = pi.getActiveTools();
		if (!active.includes("council")) pi.setActiveTools([...active, "council"]);
	}

	if (typeof pi.on === "function") {
		const restoreFromBranch = (_event: unknown, ctx?: { sessionManager?: { getBranch?: () => SessionEntry[] } }) => {
			if (hasCouncilBranchState(ctx?.sessionManager?.getBranch?.())) activateCouncilTool();
		};
		pi.on("session_start", (event, ctx) => {
			ensureHostHooks();
			restoreFromBranch(event, ctx);
		});
		pi.on("session_tree", restoreFromBranch);
		pi.on("session_shutdown", () => {
			cancelAllActiveRuns("Council deliberation cancelled: session shutdown.");
			releaseHostHooks();
		});
		pi.on("session_before_switch", () => {
			cancelAllActiveRuns("Council deliberation cancelled: session switched.");
		});
		pi.on("before_agent_start", (event) => {
			if (event.messageType === "user" && typeof event.prompt === "string" && COUNCIL_MENTION_RE.test(event.prompt)) {
				activateCouncilTool();
			}
		});
	}

	const callRpc = <T = unknown>(channel: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<RpcReply<T>> => {
		const requestId = randomUUID();
		return new Promise<RpcReply<T>>((resolve, reject) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (cb: () => void) => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) clearTimeout(timer);
				unsub?.();
				cb();
			};
			const unsub = pi.events.on(`subagents:rpc:${channel}:reply:${requestId}`, (raw: unknown) => {
				finish(() => resolve(raw as RpcReply<T>));
			});
			if (timeoutMs !== undefined) {
				timer = setTimeout(() => {
					finish(() =>
						reject(
							new Error(
								`Timed out waiting for subagents:rpc:${channel} reply. Ensure the subagents extension (RPC protocol >= 3) is active.`,
							),
						),
					);
				}, timeoutMs);
				timer.unref?.();
			}
			pi.events.emit(`subagents:rpc:${channel}`, { requestId, ...payload });
		});
	};

	pi.registerTool({
		name: "council",
		label: "Council",
		defaultActive: false,
		description: `Convene a 3-model read-only technical council (Caspar on ${COUNCIL_MEMBERS.caspar.model}, Melchior on ${COUNCIL_MEMBERS.melchior.model}, Balthasar on ${COUNCIL_MEMBERS.balthasar.model}) asynchronously for a 2-round deliberation on difficult architecture, design, or tradeoff questions. Returns immediately with a launch receipt once Round 1 advisors are spawned; Round 1 independent proposals and Round 2 anonymized, position-swapped peer cross-examination (Peer A, Peer B) run in the background, and the completed report arrives automatically as a follow-up message for stake-free synthesis. After calling this tool, end your turn and wait for the follow-up report — do not poll, sleep, or re-invoke council to wait for it.`,
		promptSnippet:
			"Convene the 3-model read-only technical council (Caspar, Melchior, Balthasar) asynchronously for 2-round architectural deliberation (returns immediately; report arrives as a follow-up message)",
		promptGuidelines: [
			"Use `council` when the user invokes `/council`, asks for the council, or faces a high-stakes architectural or design tradeoff that benefits from multi-model deliberation.",
			"Never pass a `model` override to `council`; council advisors are pinned to their dedicated agent definitions.",
			"`council` runs asynchronously in the background and returns a launch receipt immediately. End your turn and wait for the `council-report` follow-up message — never poll, sleep, or call `council` again to wait for an in-flight deliberation.",
		],
		parameters: CouncilParameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if ((params as Record<string, unknown>).model !== undefined) {
				throw new Error("Model overrides are not permitted on council; members use pinned council agent definitions.");
			}
			const topic = requireTopic(params.topic);
			const rounds: 1 | 2 = params.rounds ?? 2;
			if (rounds !== 1 && rounds !== 2) throw new Error("Council rounds must be 1 or 2.");
			const specs = resolveCouncilMembers(params.members);
			const paths = params.paths?.map((p) => p.trim()).filter(Boolean);
			if (signal?.aborted) throw new Error("Council deliberation aborted.");

			const pingReply = await callRpc<{ version?: number }>("ping", {}, DEFAULT_PING_TIMEOUT_MS);
			if (signal?.aborted) throw new Error("Council deliberation aborted.");
			if (!pingReply?.success || typeof pingReply.data?.version !== "number" || pingReply.data.version < 3) {
				const reason = !pingReply?.success
					? (pingReply?.error ?? "ping failed")
					: `unsupported protocol version ${String(pingReply.data?.version)}`;
				throw new Error(`Council requires pi-subagents RPC protocol >= 3 (${reason}).`);
			}
			assertCouncilModelsAvailable(specs, ctx?.modelRegistry);

			const councilId = `council-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
			const memberIds = specs.map((s) => s.id);
			const selectedAgentTypes = new Set<string>(specs.map((s) => s.agentType));
			const shortTopic = topic.replace(/\s+/g, " ").slice(0, 60);
			const expectedSpawnDescriptions = new Set<string>(specs.map((spec) => `Council R1 (${spec.id}): ${shortTopic}`));
			const runStatusSetter = typeof ctx?.ui?.setStatus === "function" ? ctx.ui.setStatus.bind(ctx.ui) : undefined;

			const ownedAgentIds = new Set<string>();
			const activeAgentIds = new Set<string>();
			const settledAgents = new Set<string>();
			const round1StoppedIds = new Set<string>();
			const releasedAgentIds = new Set<string>();
			const pendingWaiters = new Map<string, (outcome: SettleOutcome) => void>();
			const earlySettles = new Map<string, SettleOutcome>();
			const cancelWaiters = new Set<(err: Error) => void>();

			let inFlightSpawns = 0;
			let inRound2 = false;
			let cancelled = false;
			let cancelReason = "Council deliberation aborted.";
			let cleanedUp = false;
			let registeredInActiveRuns = false;

			const isCancelledOrDone = () => cancelled || cleanedUp;
			const claimAgent = (agentId: string) => {
				ownedAgentIds.add(agentId);
				if (!cleanedUp) globalOwnedAgentIds.add(agentId);
			};
			const emitRpc = (channel: string, payload: Record<string, unknown>) =>
				pi.events.emit(`subagents:rpc:${channel}`, { requestId: randomUUID(), ...payload });
			const stopAgent = (agentId: string) => {
				activeAgentIds.delete(agentId);
				if (!inRound2) round1StoppedIds.add(agentId);
				emitRpc("stop", { agentId });
			};
			const releaseAgent = (agentId: string, force = false) => {
				if (!force && releasedAgentIds.has(agentId)) return;
				releasedAgentIds.add(agentId);
				emitRpc("release", { agentId });
			};

			const unsubs: Array<() => void> = [];
			const cleanup = () => {
				if (cleanedUp) return;
				cleanedUp = true;
				for (const agentId of [...activeAgentIds]) stopAgent(agentId);
				for (const agentId of ownedAgentIds) releaseAgent(agentId);
				signal?.removeEventListener("abort", onLaunchAbort);
				for (const unsub of unsubs.splice(0)) unsub();
				pendingWaiters.clear();
				earlySettles.clear();
				cancelWaiters.clear();
				for (const agentId of ownedAgentIds) globalOwnedAgentIds.delete(agentId);
				if (registeredInActiveRuns) {
					activeRuns.delete(councilId);
					refreshStatus();
					notifyActiveDescendantsChanged();
				}
			};
			const cancel = (reason: string) => {
				if (cancelled) return;
				cancelled = true;
				cancelReason = reason;
				const cancelError = new Error(reason);
				for (const rejectWaiter of [...cancelWaiters]) rejectWaiter(cancelError);
				cancelWaiters.clear();
				cleanup();
			};
			const onLaunchAbort = () => cancel("Council deliberation aborted.");
			const cancelPromise = new Promise<never>((_resolve, reject) => {
				if (cancelled || signal?.aborted) reject(new Error(cancelReason));
				else cancelWaiters.add(reject);
			});
			cancelPromise.catch(() => {});
			signal?.addEventListener("abort", onLaunchAbort, { once: true });

			const matchesInFlightSpawn = (data: { id?: string; type?: string; description?: string }): boolean =>
				Boolean(data.id) &&
				!globalOwnedAgentIds.has(data.id!) &&
				inFlightSpawns > 0 &&
				typeof data.type === "string" &&
				selectedAgentTypes.has(data.type) &&
				COUNCIL_AGENT_TYPES.has(data.type) &&
				(!data.description || expectedSpawnDescriptions.has(data.description));

			const handleSettle = (event: "completed" | "failed", raw: unknown) => {
				const data = raw as LifecycleSettlePayload | undefined;
				const agentId = data?.id;
				if (!agentId || (!ownedAgentIds.has(agentId) && !matchesInFlightSpawn(data))) return;
				claimAgent(agentId);
				activeAgentIds.delete(agentId);
				settledAgents.add(agentId);
				// Synchronously consume completion so pi-subagents never schedules a parent notification.
				emitRpc("consume", { agentId });
				const outcome: SettleOutcome = { event, data };
				const waiter = pendingWaiters.get(agentId);
				if (waiter) {
					pendingWaiters.delete(agentId);
					waiter(outcome);
				} else {
					earlySettles.set(agentId, outcome);
				}
			};

			unsubs.push(
				pi.events.on("subagents:started", (raw: unknown) => {
					const data = raw as { id?: string; type?: string; description?: string } | undefined;
					if (!data?.id || (!ownedAgentIds.has(data.id) && !matchesInFlightSpawn(data))) return;
					claimAgent(data.id);
					if (isCancelledOrDone()) {
						if (inRound2 || !round1StoppedIds.has(data.id)) stopAgent(data.id);
						releaseAgent(data.id, inRound2);
					} else {
						activeAgentIds.add(data.id);
					}
				}),
				pi.events.on("subagents:completed", (raw: unknown) => handleSettle("completed", raw)),
				pi.events.on("subagents:failed", (raw: unknown) => handleSettle("failed", raw)),
			);

			const waitForAgentSettle = (agentId: string): Promise<SettleOutcome> => {
				if (cancelled) return Promise.reject(new Error(cancelReason));
				const early = earlySettles.get(agentId);
				if (early) {
					earlySettles.delete(agentId);
					return Promise.resolve(early);
				}
				return new Promise((resolve, reject) => {
					const onWaitCancel = (err: Error) => {
						pendingWaiters.delete(agentId);
						cancelWaiters.delete(onWaitCancel);
						reject(err);
					};
					cancelWaiters.add(onWaitCancel);
					pendingWaiters.set(agentId, (outcome) => {
						cancelWaiters.delete(onWaitCancel);
						resolve(outcome);
					});
				});
			};

			const collectOutcomes = <
				S extends CouncilMemberSpec | Pick<CouncilRound1Entry, "member" | "agentType" | "model">,
				V,
			>(
				outcomes: ReadonlyArray<{ source: S; ok: true; value: V } | { source: S; ok: false; error: string }>,
				dest: V[],
				failDest: CouncilMemberFailure[],
				round: 1 | 2,
			) => {
				for (const item of outcomes) {
					if (item.ok) dest.push(item.value);
					else {
						failDest.push({
							member: "member" in item.source ? item.source.member : item.source.id,
							agentType: item.source.agentType,
							model: item.source.model,
							round,
							error: item.error,
						});
					}
				}
			};

			const spawned: Array<{ spec: CouncilMemberSpec; agentId: string }> = [];
			const launchFailures: CouncilMemberFailure[] = [];

			try {
				const round1Prompt = buildRound1Prompt({ topic, paths });
				const spawnResults = await Promise.all(
					specs.map(async (spec) => {
						inFlightSpawns++;
						let handledLateSpawn = false;
						const stopAndReleaseLateSpawn = (agentId: string) => {
							if (handledLateSpawn) return;
							handledLateSpawn = true;
							ownedAgentIds.add(agentId);
							if (!settledAgents.has(agentId) && !round1StoppedIds.has(agentId)) stopAgent(agentId);
							releaseAgent(agentId);
						};
						// Keep observing in-flight spawns even if Promise.race rejects early
						// on abort/failure so late-returning advisors are stopped and released.
						const lateSpawnCleanup = callRpc<{ id: string }>("spawn", {
							type: spec.agentType,
							prompt: round1Prompt,
							options: {
								description: `Council R1 (${spec.id}): ${shortTopic}`,
								notifyParent: false,
								retain: rounds === 2,
								isBackground: true,
								bypassQueue: true,
							},
						})
							.then((reply) => {
								inFlightSpawns--;
								if (isCancelledOrDone() && reply?.success && reply.data?.id) stopAndReleaseLateSpawn(reply.data.id);
								return reply;
							})
							.catch((err) => {
								inFlightSpawns--;
								throw err;
							});
						lateSpawnCleanup.catch(() => {});

						const spawnReply = await Promise.race([lateSpawnCleanup, cancelPromise]);
						if (!spawnReply?.success || !spawnReply.data?.id) {
							return { source: spec, ok: false as const, error: spawnReply?.error ?? `Failed to spawn ${spec.agentType}` };
						}
						const agentId = spawnReply.data.id;
						claimAgent(agentId);
						if (isCancelledOrDone() || signal?.aborted) {
							stopAndReleaseLateSpawn(agentId);
							cancel("Council deliberation aborted.");
							throw new Error("Council deliberation aborted.");
						}
						if (!settledAgents.has(agentId)) activeAgentIds.add(agentId);
						return { source: spec, ok: true as const, value: { spec, agentId } };
					}),
				);

				if (cancelled || signal?.aborted) {
					cancel("Council deliberation aborted.");
					throw new Error("Council deliberation aborted.");
				}
				collectOutcomes(spawnResults, spawned, launchFailures, 1);
				assertMinRound1(spawned.length, launchFailures);
			} catch (err) {
				cleanup();
				throw err;
			}

			// Launch succeeded: detach from tool call's AbortSignal and hand off to background orchestration.
			signal?.removeEventListener("abort", onLaunchAbort);

			const phaseSettledIds = new Set<string>(spawned.filter((s) => settledAgents.has(s.agentId)).map((s) => s.agentId));
			const activeRun: ActiveCouncilRun = {
				councilId,
				topic,
				shortTopic,
				rounds,
				members: memberIds,
				phase: 1,
				completedInPhase: phaseSettledIds.size,
				totalInPhase: spawned.length,
				startedAt: Date.now(),
				cancel,
			};
			registeredInActiveRuns = true;
			ensureHostHooks();
			activeRuns.set(councilId, activeRun);
			refreshStatus(runStatusSetter);
			notifyActiveDescendantsChanged();

			const recordPhaseSettle = (agentId: string) => {
				phaseSettledIds.add(agentId);
				activeRun.completedInPhase = phaseSettledIds.size;
				if (!isCancelledOrDone()) refreshStatus();
			};
			const baseMeta = { councilId, topic, paths, rounds, members: memberIds };

			void (async () => {
				const round1: CouncilRound1Entry[] = [];
				const round2: CouncilRound2Entry[] = [];
				const failures: CouncilMemberFailure[] = [...launchFailures];
				const deliverReport = (content: string, details: Record<string, unknown>) => {
					if (cancelled) return;
					try {
						pi.sendMessage?.(
							{ customType: COUNCIL_REPORT_MESSAGE_TYPE, content, display: true, details },
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					} catch {
						// Ignore stale/disposed session handles if shutdown raced with delivery.
					}
				};

				try {
					const round1Outcomes = await Promise.all(
						spawned.map(async ({ spec, agentId }) => {
							const settled = await waitForAgentSettle(agentId);
							recordPhaseSettle(agentId);
							const parsed = parseSettledOutcome(settled, `${spec.agentType} returned an empty proposal`);
							if (!parsed.ok) return { source: spec, ok: false as const, error: parsed.error };
							const { id: member, agentType, model, label } = spec;
							return {
								source: spec,
								ok: true as const,
								value: {
									member,
									agentType,
									model,
									label,
									agentId,
									proposal: parsed.text,
									durationMs: parsed.durationMs,
									toolUses: parsed.toolUses,
								} satisfies CouncilRound1Entry,
							};
						}),
					);
					if (cancelled) return;
					collectOutcomes(round1Outcomes, round1, failures, 1);
					assertMinRound1(round1.length, failures);

					if (rounds === 2) {
						inRound2 = true;
						activeRun.phase = 2;
						phaseSettledIds.clear();
						activeRun.completedInPhase = 0;
						activeRun.totalInPhase = round1.length;
						if (!isCancelledOrDone()) refreshStatus();

						const round2Outcomes = await Promise.all(
							round1.map(async (r1Entry, index) => {
								const { member, agentType, model, label, agentId } = r1Entry;
								const rotatedPeers = rotatePeersForMember(round1, index);
								const round2Prompt = buildRound2Prompt({
									topic,
									peers: rotatedPeers.map((peer) => ({ label: peer.label, text: peer.proposal })),
								});

								earlySettles.delete(agentId);
								settledAgents.delete(agentId);
								const settlePromise = waitForAgentSettle(agentId);
								settlePromise.catch(() => {});

								let handledLateSend = false;
								const stopAndReleaseLateSend = (reply: RpcReply<{ delivery?: string }> | undefined) => {
									if (handledLateSend) return;
									handledLateSend = true;
									activeAgentIds.delete(agentId);
									pendingWaiters.delete(agentId);
									if (reply?.success) {
										if (!settledAgents.has(agentId)) stopAgent(agentId);
										releaseAgent(agentId, true);
									} else releaseAgent(agentId);
								};

								const lateSendCleanup = callRpc<{ delivery?: string }>("send", { agentId, text: round2Prompt }).then((reply) => {
									if (isCancelledOrDone()) stopAndReleaseLateSend(reply);
									return reply;
								});
								lateSendCleanup.catch(() => {});

								const sendReply = await Promise.race([lateSendCleanup, cancelPromise]);
								if (!sendReply?.success) {
									activeAgentIds.delete(agentId);
									pendingWaiters.delete(agentId);
									recordPhaseSettle(agentId);
									return { source: r1Entry, ok: false as const, error: sendReply?.error ?? `Failed to resume ${agentType} for Round 2` };
								}
								if (isCancelledOrDone()) {
									stopAndReleaseLateSend(sendReply);
									throw new Error(cancelReason);
								}
								if (!settledAgents.has(agentId)) activeAgentIds.add(agentId);

								const settled = await settlePromise;
								recordPhaseSettle(agentId);
								const parsed = parseSettledOutcome(settled, `${agentType} returned an empty Round 2 response`);
								if (!parsed.ok) return { source: r1Entry, ok: false as const, error: parsed.error };
								return {
									source: r1Entry,
									ok: true as const,
									value: {
										member,
										agentType,
										model,
										label,
										agentId,
										peers: rotatedPeers.map((p) => ({ label: p.label, member: p.member, model: p.model })),
										response: parsed.text,
										durationMs: parsed.durationMs,
										toolUses: parsed.toolUses,
									} satisfies CouncilRound2Entry,
								};
							}),
						);
						if (cancelled) return;
						collectOutcomes(round2Outcomes, round2, failures, 2);
					}

					const report = formatCouncilReport({ ...baseMeta, round1, round2, failures });
					cleanup();
					deliverReport(report, { ...baseMeta, status: "completed", round1, round2, failures });
				} catch (err) {
					cleanup();
					if (!cancelled) {
						const error = err instanceof Error ? err.message : String(err);
						deliverReport(formatCouncilFailure({ ...baseMeta, failures, error }), {
							...baseMeta,
							status: "failed",
							round1,
							round2: [],
							failures,
							error,
						});
					}
				} finally {
					cleanup();
				}
			})();

			const receiptLines = [
				`Council deliberation started in the background (\`${councilId}\`).`,
				`- **Topic:** ${shortTopic}`,
				`- **Rounds:** ${rounds}`,
				`- **Panel:** ${formatPanel(memberIds)}`,
				...(launchFailures.length > 0 ? [`- **Launch failures:** ${formatFailureSummary(launchFailures)}`] : []),
				"",
				"End your turn now and wait for the completion report — it will arrive automatically as a follow-up message. Do not poll, sleep, or call `council` again to wait for it.",
			];
			return {
				content: [{ type: "text", text: receiptLines.join("\n") }],
				details: {
					...baseMeta,
					status: "running" as const,
					agentIds: spawned.map((s) => s.agentId),
					...(launchFailures.length > 0 ? { failures: launchFailures } : {}),
				},
			};
		},
	});

	pi.registerCommand("council", {
		description:
			"Convene the 3-model technical council (caspar, melchior, balthasar) asynchronously: /council <topic>, /council status, or /council stop [councilId]",
		handler: async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "council", kind: "extension", extension: "council" });
			const trimmed = (args ?? "").trim();
			const lower = trimmed.toLowerCase();
			if (!trimmed || lower === "help" || (lower === "status" && activeRuns.size === 0)) {
				ctx.ui.notify(COUNCIL_USAGE, "info");
				return;
			}
			if (lower === "status") {
				const now = Date.now();
				const activeLines = [...activeRuns.values()].map(
					(r) => `  - ${r.councilId}: R${r.phase} (${r.completedInPhase}/${r.totalInPhase}), elapsed ${formatElapsed(now - r.startedAt)}, topic: ${r.shortTopic}`,
				);
				ctx.ui.notify(
					[`Active council deliberations (${activeRuns.size}):`, ...activeLines, "Use `/council stop` or `/council stop <councilId>` to cancel.", "", COUNCIL_USAGE].join("\n"),
					"info",
				);
				return;
			}
			const stopMatch = /^stop(?:\s+(\S+))?$/i.exec(trimmed);
			if (stopMatch) {
				const targetId = stopMatch[1];
				if (targetId) {
					const target = activeRuns.get(targetId);
					if (!target) {
						const activeHint =
							activeRuns.size > 0 ? ` Active: ${[...activeRuns.keys()].join(", ")}.` : " No council deliberations are currently active.";
						ctx.ui.notify(`Unknown council ID "${targetId}".${activeHint}`, "warning");
						return;
					}
					target.cancel("Council deliberation stopped by user.");
					ctx.ui.notify(`Stopped council deliberation ${targetId}.`, "info");
					return;
				}
				if (activeRuns.size === 0) {
					ctx.ui.notify("No active council deliberations to stop.", "info");
					return;
				}
				const stoppedIds = cancelAllActiveRuns("Council deliberation stopped by user.");
				ctx.ui.notify(`Stopped ${stoppedIds.length} active council deliberation(s): ${stoppedIds.join(", ")}.`, "info");
				return;
			}
			const userPrompt = [
				"Convene the technical council on the following topic by calling the `council` tool:",
				"",
				trimmed,
				"",
				"Pass any relevant repository `paths` if identified. Once the `council` tool starts the deliberation in the background, end your turn and wait for the Round 1 and Round 2 report to arrive as a follow-up message; then synthesize the consensus, tradeoffs, and recommended design as a stake-free judge.",
			].join("\n");
			activateCouncilTool();
			if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
				pi.sendUserMessage(userPrompt, { deliverAs: "followUp" });
			} else {
				pi.sendUserMessage(userPrompt);
			}
		},
	});
}
