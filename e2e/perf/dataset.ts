// Deterministic 1-year corpus generator with inline timing/context-snapshot and RFC-003 CJK + pko_ fixtures.

import { createHash } from "node:crypto";
import { Alias, Rng } from "./rng.ts";
import { CJK_PHRASES, CROSS_SCRIPT_TOKENS, IDIOMS, SCRUB_MARKER, Vocab, makePkoToken } from "./text.ts";

export const SEED = 0x7069_6b61_7065_7266n;
export const DAY_MS = 86_400_000;
/** 2025-10-26T00:00:00Z */
export const START_MS = 1_761_436_800_000;

export const DEVICES = ["laptop", "desktop", "workstation", "homelab", "travel"] as const;
const HOMES = ["/Users/minh/code", "/home/minh/src", "/home/minh/work", "/srv/minh", "/Users/minh/dev"] as const;
export const PROJECTS = 40;

export interface ModelDef {
	readonly id: string;
	readonly provider: string;
	readonly api: string;
	readonly price: readonly [number, number, number, number];
}

export const MODELS: readonly ModelDef[] = [
	{ id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages", price: [3.0, 15.0, 0.3, 3.75] },
	{ id: "claude-opus-4-1", provider: "anthropic", api: "anthropic-messages", price: [15.0, 75.0, 1.5, 18.75] },
	{ id: "claude-haiku-4-5", provider: "anthropic", api: "anthropic-messages", price: [1.0, 5.0, 0.1, 1.25] },
	{ id: "gpt-5", provider: "openai", api: "openai-responses", price: [1.25, 10.0, 0.125, 0.0] },
	{ id: "gpt-5-mini", provider: "openai", api: "openai-responses", price: [0.25, 2.0, 0.025, 0.0] },
	{ id: "gemini-2.5-pro", provider: "google", api: "google-generative-ai", price: [1.25, 10.0, 0.31, 0.0] },
];

const ROOT_MODEL_WEIGHTS = [35.0, 10.0, 12.0, 23.0, 10.0, 10.0] as const;
const CHILD_MODEL_WEIGHTS = [30.0, 3.0, 40.0, 10.0, 12.0, 5.0] as const;
const AGENT_TYPES = ["recon", "worker", "reviewer", "expert"] as const;
export const TOOLS = ["bash", "read", "edit", "write", "codemode", "web_search", "Agent"] as const;
const TOOL_WEIGHTS = [35.0, 30.0, 16.0, 6.0, 7.0, 6.0] as const;

export const BIG_SIZE = 5_000;
export const HUGE_SIZE = 20_000;
export const BIG_SESSIONS = 5;
export const HUGE_SESSIONS = 2;
const MIN_SIZE = 6;
const MAX_SIZE = 4_000;

export interface PerfConfig {
	readonly sessions: number;
	readonly entries: number;
	readonly herderRuns: number;
	readonly timedSessions: number;
	readonly days: number;
	readonly bigSize: number;
	readonly hugeSize: number;
	readonly bigSessions: number;
	readonly hugeSessions: number;
	readonly isFull: boolean;
}

export function configFull(): PerfConfig {
	return {
		sessions: 10_000,
		entries: 2_560_000,
		herderRuns: 20,
		timedSessions: 50,
		days: 365,
		bigSize: BIG_SIZE,
		hugeSize: HUGE_SIZE,
		bigSessions: BIG_SESSIONS,
		hugeSessions: HUGE_SESSIONS,
		isFull: true,
	};
}

export function configScaled(scale: number): PerfConfig {
	if (!Number.isFinite(scale) || scale <= 0) {
		throw new Error(`invalid scale: ${scale}`);
	}
	const full = configFull();
	const n = (x: number): number => Math.max(1, Math.round(x * scale));
	if (scale >= 0.05) {
		return {
			sessions: Math.max(200, n(full.sessions)),
			entries: Math.max(100_000, Math.floor(full.entries * scale)),
			herderRuns: n(full.herderRuns),
			timedSessions: n(full.timedSessions),
			days: full.days,
			bigSize: BIG_SIZE,
			hugeSize: HUGE_SIZE,
			bigSessions: BIG_SESSIONS,
			hugeSessions: HUGE_SESSIONS,
			isFull: false,
		};
	}
	const ratio = Math.min(1, scale / 0.05);
	const bigSessions = Math.max(2, Math.round(BIG_SESSIONS * ratio));
	const hugeSessions = Math.max(1, Math.round(HUGE_SESSIONS * ratio));
	const bigSize = Math.max(80, Math.round(BIG_SIZE * ratio));
	const hugeSize = Math.max(160, Math.round(HUGE_SIZE * ratio));
	const minSpecialEntries = bigSessions * bigSize + hugeSessions * hugeSize;
	return {
		sessions: Math.max(60, n(full.sessions)),
		entries: Math.max(minSpecialEntries + 4_000, Math.floor(full.entries * scale)),
		herderRuns: Math.max(1, n(full.herderRuns)),
		timedSessions: Math.max(2, n(full.timedSessions)),
		days: full.days,
		bigSize,
		hugeSize,
		bigSessions,
		hugeSessions,
		isFull: false,
	};
}

export function configSelfCheck(): PerfConfig {
	return {
		sessions: 120,
		entries: 3_600,
		herderRuns: 2,
		timedSessions: 4,
		days: 365,
		bigSize: 80,
		hugeSize: 160,
		bigSessions: 2,
		hugeSessions: 1,
		isFull: false,
	};
}

export type SessionRole =
	| { readonly kind: "Root" }
	| { readonly kind: "Subagent"; readonly headerOnly: boolean; readonly workflow: string | null; readonly agentType: string }
	| { readonly kind: "Orchestrator"; readonly run: number }
	| { readonly kind: "Step"; readonly run: number; readonly attempt: number };

export interface SessionPlan {
	size: number;
	parent: number | null;
	role: SessionRole;
	children: number[];
	timed: boolean;
	injectCjk: boolean;
	injectSecret: boolean;
}

export type StepOutcome = "Ok" | "Retry" | "Stopped";

export interface StepAttempt {
	readonly key: string;
	readonly task: string;
	readonly role: string;
	readonly attempt: number;
	launch: number;
	session: number;
	outcome: StepOutcome;
}

export interface RunPlan {
	orchestrator: number;
	readonly steps: StepAttempt[];
	readonly resumeAt: number | null;
	readonly finished: boolean;
}

export interface Family {
	readonly root: number;
	readonly startMs: number;
	readonly device: number;
	project: number;
}

export interface SecretSessionInfo {
	readonly sessionId: string;
	readonly token: string;
	readonly marker: string;
	readonly project: string;
	readonly published: boolean;
}

export interface Plan {
	readonly config: PerfConfig;
	readonly sessions: SessionPlan[];
	readonly families: Family[];
	readonly runs: RunPlan[];
	readonly projects: string[];
	readonly publishedProject: string;
	readonly cjkSessionIds: string[];
	readonly secretSessions: SecretSessionInfo[];
}

export interface PlanMetadata {
	readonly devices: readonly string[];
	readonly projects: readonly string[];
	readonly models: readonly string[];
	readonly startMs: number;
	readonly endMs: number;
	readonly sessions: number;
	readonly entries: number;
	readonly herderRuns: number;
	readonly timedSessions: number;
	readonly publishedProject: string;
	readonly bigSize?: number;
	readonly hugeSize?: number;
	readonly bigSessions: readonly string[];
	readonly hugeSessions: readonly string[];
	readonly timedSessionIds: readonly string[];
	readonly cjkSessionIds: readonly string[];
	readonly secretSessions: readonly SecretSessionInfo[];
	readonly commonWords: readonly string[];
	readonly midWords: readonly string[];
	readonly rareWords: readonly string[];
	readonly idioms: readonly string[];
	readonly cjkQueries: readonly string[];
	readonly identQueries: readonly string[];
	readonly scrubQueries: readonly string[];
}

export interface StreamOut {
	readonly key: string;
	readonly kind: "session" | "herder-journal";
	readonly path: string;
	readonly lines: string[];
}

export interface DocumentOut {
	readonly key: string;
	readonly kind: "herder-goal" | "herder-plan";
	readonly runId: string;
	readonly content: string;
}

export interface FamilyOut {
	readonly device: number;
	readonly streams: StreamOut[];
	readonly documents: DocumentOut[];
}

interface Spawn {
	readonly parentId: string;
	readonly parentFile: string;
	readonly callId: string | null;
	readonly parentAgent: string | null;
	readonly startMs: number;
}

export function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

export function formatIsoMs(ms: number): string {
	return new Date(ms).toISOString();
}

export function sessionIdForIndex(index: number): string {
	const rng = Rng.fork(SEED ^ 0x1dn, index);
	return rng.uuid();
}

function secretForSession(index: number, vocab: Vocab): { text: string; token: string; marker: string } {
	const rng = Rng.fork(SEED ^ 0x5eccn, index);
	return vocab.secretSnippet(rng, SCRUB_MARKER);
}

function weightedPick(rng: Rng, cumulative: readonly number[]): number {
	const total = cumulative[cumulative.length - 1] ?? 0;
	const x = rng.f64() * total;
	let lo = 0;
	let hi = cumulative.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (cumulative[mid]! <= x) lo = mid + 1;
		else hi = mid;
	}
	return Math.min(lo, cumulative.length - 1);
}

function childCapacity(size: number): number {
	return Math.floor(Math.max(0, size - 8) / 6);
}

export function buildPlan(config: PerfConfig, vocab: Vocab): Plan {
	const rng = Rng.fork(SEED, 0);
	const n = config.sessions;

	const projects: string[] = [];
	const seenProjects = new Set<string>();
	while (projects.length < PROJECTS) {
		const choice = rng.below(3);
		let name: string;
		if (choice === 0) {
			name = vocab.words[200 + rng.below(3000)]!;
		} else if (choice === 1) {
			name = `${vocab.words[100 + rng.below(2000)]!}-${vocab.words[100 + rng.below(2000)]!}`;
		} else {
			name = `pi-${vocab.words[300 + rng.below(4000)]!}`;
		}
		if (!seenProjects.has(name)) {
			seenProjects.add(name);
			projects.push(name);
		}
	}

	// Herder runs
	const runs: RunPlan[] = [];
	let stepAttempts = 0;
	for (let r = 0; r < config.herderRuns; r++) {
		const tasks = 2 + rng.below(3);
		const resumed = rng.chance(0.3);
		const steps: StepAttempt[] = [];
		for (let task = 1; task <= tasks; task++) {
			for (const [prefix, role] of [["impl", "worker"], ["review", "reviewer"]] as const) {
				const key = `${prefix}-T${task}`;
				const retries = rng.chance(0.2) ? 1 : 0;
				for (let attempt = 0; attempt <= retries; attempt++) {
					const outcome: StepOutcome = attempt < retries ? "Retry" : "Ok";
					steps.push({
						key,
						task: `T${task}`,
						role,
						attempt: attempt + 1,
						launch: 1,
						session: 0,
						outcome,
					});
				}
			}
		}
		const finished = rng.chance(0.85);
		if (!finished && steps.length > 0) {
			steps[steps.length - 1]!.outcome = "Stopped";
		}
		const resumeAt = resumed ? 1 + rng.below(Math.max(2, steps.length) - 1) : null;
		if (resumeAt !== null) {
			const prev = steps[resumeAt - 1]!;
			const retried: StepAttempt = { ...prev, attempt: 1 };
			prev.outcome = "Retry";
			steps.splice(resumeAt, 0, retried);
			for (let idx = resumeAt; idx < steps.length; idx++) {
				steps[idx]!.launch = 2;
			}
		}
		stepAttempts += steps.length;
		runs.push({ orchestrator: 0, steps, resumeAt, finished });
	}

	const childrenTotal = Math.round(n * 0.3);
	const subagents = Math.max(0, childrenTotal - stepAttempts);
	const roots = n - subagents - stepAttempts;
	const specials = config.bigSessions + config.hugeSessions;
	if (roots <= specials + runs.length) {
		throw new Error(`too few sessions (${n}) for plan: roots=${roots}, specials=${specials}, runs=${runs.length}`);
	}

	const sizes = new Array<number>(n);
	for (let i = 0; i < n; i++) {
		sizes[i] = Math.round(rng.lognormal(95.0, 1.25));
	}
	for (let i = 0; i < specials; i++) {
		sizes[i] = i < config.bigSessions ? config.bigSize : config.hugeSize;
	}
	const specialTotal = config.bigSessions * config.bigSize + config.hugeSessions * config.hugeSize;
	const maxRegularSize = Math.max(MAX_SIZE, Math.ceil(config.entries / Math.max(1, n - specials)));
	let factor = 1.0;
	for (let iter = 0; iter < 6; iter++) {
		let sum = 0;
		for (let i = specials; i < n; i++) {
			const clamped = Math.min(maxRegularSize, Math.max(MIN_SIZE, Math.round(sizes[i]! * factor)));
			sum += clamped;
		}
		if (sum > 0) {
			factor *= (config.entries - specialTotal) / sum;
		}
	}
	for (let i = specials; i < n; i++) {
		sizes[i] = Math.min(maxRegularSize, Math.max(MIN_SIZE, Math.round(sizes[i]! * factor)));
	}
	let total = 0;
	for (const s of sizes) total += s;
	let guard = 0;
	while (total < config.entries && guard < n * 200) {
		guard += 1;
		const i = specials + rng.below(n - specials);
		const add = Math.min(config.entries - total, 1 + rng.below(40));
		if (sizes[i]! + add <= maxRegularSize) {
			sizes[i]! += add;
			total += add;
		}
	}

	const sessions: SessionPlan[] = sizes.map((size) => ({
		size,
		parent: null,
		role: { kind: "Root" },
		children: [],
		timed: false,
		injectCjk: false,
		injectSecret: false,
	}));

	for (let r = 0; r < runs.length; r++) {
		const orchestrator = specials + r;
		runs[r]!.orchestrator = orchestrator;
		sessions[orchestrator]!.role = { kind: "Orchestrator", run: r };
		sessions[orchestrator]!.size = Math.max(60, sessions[orchestrator]!.size);
	}

	let nextStepIdx = roots + subagents;
	for (let r = 0; r < runs.length; r++) {
		const run = runs[r]!;
		for (let a = 0; a < run.steps.length; a++) {
			const step = run.steps[a]!;
			step.session = nextStepIdx;
			sessions[nextStepIdx]!.role = { kind: "Step", run: r, attempt: a };
			sessions[nextStepIdx]!.parent = run.orchestrator;
			sessions[run.orchestrator]!.children.push(nextStepIdx);
			nextStepIdx += 1;
		}
	}

	const rootWeights: number[] = [];
	let accWeight = 0;
	for (let i = 0; i < roots; i++) {
		accWeight += sessions[i]!.role.kind === "Root" ? sessions[i]!.size : 0;
		rootWeights.push(accWeight);
	}

	const level1: number[] = [];
	const level1Weights: number[] = [];
	for (let child = roots; child < roots + subagents; child++) {
		const tryNested = level1.length > 0 && rng.chance(0.15);
		let parent: number | null = null;
		for (let attempt = 0; attempt < 50; attempt++) {
			const candidate = tryNested
				? level1[weightedPick(rng, level1Weights)]!
				: weightedPick(rng, rootWeights);
			if (sessions[candidate]!.children.length < childCapacity(sessions[candidate]!.size)) {
				parent = candidate;
				break;
			}
		}
		if (parent === null) {
			for (let i = 0; i < roots; i++) {
				if (sessions[i]!.children.length < childCapacity(sessions[i]!.size)) {
					parent = i;
					break;
				}
			}
		}
		if (parent === null) {
			throw new Error("no room for subagent");
		}
		const isNested = sessions[parent]!.role.kind !== "Root";
		sessions[parent]!.children.push(child);
		sessions[child]!.parent = parent;
		const workflow = rng.chance(0.15) ? `wf-${rng.hex(8)}` : null;
		sessions[child]!.role = {
			kind: "Subagent",
			headerOnly: rng.chance(0.12),
			workflow,
			agentType: rng.pick(AGENT_TYPES),
		};
		if (!isNested) {
			level1.push(child);
			const prev = level1Weights.length > 0 ? level1Weights[level1Weights.length - 1]! : 0;
			level1Weights.push(prev + sessions[child]!.size);
		}
	}

	// Select timed sessions (Step 0a replacement for .prq)
	const minTimedSize = config.sessions <= 60 ? 20 : 80;
	const candidates: number[] = [];
	for (let i = specials; i < roots; i++) {
		const sp = sessions[i]!;
		if (sp.role.kind === "Root" && sp.size >= minTimedSize && sp.size <= 600) {
			candidates.push(i);
		}
	}
	if (candidates.length === 0) {
		for (let i = specials; i < roots; i++) {
			if (sessions[i]!.role.kind === "Root") candidates.push(i);
		}
	}
	const timedLimit = Math.min(config.timedSessions, candidates.length);
	for (let k = 0; k < timedLimit; k++) {
		const j = k + rng.below(candidates.length - k);
		const tmp = candidates[k]!;
		candidates[k] = candidates[j]!;
		candidates[j] = tmp;
		sessions[candidates[k]!]!.timed = true;
	}

	// Build families over the year
	const projectZipf = Alias.zipf(PROJECTS, 0.9);
	const families: Family[] = [];
	for (let root = 0; root < roots; root++) {
		let day: number;
		if (root < specials) {
			day = Math.floor((config.days * (root * 2 + 1)) / (specials * 2));
		} else {
			while (true) {
				const d = rng.range(0, config.days - 1);
				if ((d + 6) % 7 < 5 || rng.chance(0.4)) {
					day = d;
					break;
				}
			}
		}
		const hour = Math.min(23.9, Math.max(0.0, 14.0 + 3.5 * rng.normal()));
		const startMs = START_MS + day * DAY_MS + Math.floor(hour * 3_600_000) + rng.range(0, 59_999);
		const project = projectZipf.sample(rng);
		const pRoll = rng.f64();
		let device: number;
		if (pRoll < 0.75) device = project % DEVICES.length;
		else if (pRoll < 0.95) device = (project * 3 + 1) % DEVICES.length;
		else device = rng.below(DEVICES.length);
		families.push({ root, startMs, device, project });
	}
	families.sort((a, b) => a.startMs - b.startMs || a.root - b.root);

	// Guarantee selective published project (Zipf tail PROJECTS - 1, <= 1% of sessions when >= 100 families)
	const publishedProjectIdx = PROJECTS - 1;
	const publishedProject = projects[publishedProjectIdx]!;
	const tailFamilies = families.filter((f) => f.project === publishedProjectIdx);
	const maxPublishedFamilies = Math.max(1, Math.floor((n * 0.01) / 1.4));
	if (tailFamilies.length === 0) {
		const fallback =
			families.find((f) => f.root >= specials + runs.length && sessions[f.root]!.size >= 16) ??
			families[families.length - 1]!;
		fallback.project = publishedProjectIdx;
	} else if (families.length >= 100 && tailFamilies.length > maxPublishedFamilies) {
		for (let i = maxPublishedFamilies; i < tailFamilies.length; i++) {
			tailFamilies[i]!.project = 0;
		}
	}

	// Deterministic CJK & pko_ secret injection
	const cjkSessionIds: string[] = [];
	const secretSessions: SecretSessionInfo[] = [];
	const injectRng = Rng.fork(SEED ^ 0x434a_4b53n, 0);
	let publishedCjkSet = false;
	let publishedSecretSet = false;

	for (const fam of families) {
		const sp = sessions[fam.root]!;
		const isPublished = fam.project === publishedProjectIdx;
		if (isPublished && !publishedCjkSet) {
			sp.injectCjk = true;
			publishedCjkSet = true;
		} else if (injectRng.chance(0.03)) {
			sp.injectCjk = true;
		}
		if (isPublished && !publishedSecretSet) {
			sp.injectSecret = true;
			publishedSecretSet = true;
		} else if (injectRng.chance(0.01)) {
			sp.injectSecret = true;
		}
		const sid = sessionIdForIndex(fam.root);
		if (sp.injectCjk) {
			cjkSessionIds.push(sid);
		}
		if (sp.injectSecret) {
			const sec = secretForSession(fam.root, vocab);
			secretSessions.push({
				sessionId: sid,
				token: sec.token,
				marker: sec.marker,
				project: projects[fam.project]!,
				published: isPublished,
			});
		}
	}

	return {
		config,
		sessions,
		families,
		runs,
		projects,
		publishedProject,
		cjkSessionIds,
		secretSessions,
	};
}

export function familySessions(plan: Plan, root: number): number[] {
	const out = [root];
	for (let i = 0; i < out.length; i++) {
		const children = plan.sessions[out[i]!]!.children;
		for (const c of children) out.push(c);
	}
	return out;
}

export function buildPlanMetadata(plan: Plan, vocab: Vocab): PlanMetadata {
	const idsOfSize = (size: number): string[] => {
		const out: string[] = [];
		for (let i = 0; i < plan.sessions.length; i++) {
			if (plan.sessions[i]!.size === size) out.push(sessionIdForIndex(i));
		}
		return out;
	};
	const timedSessionIds: string[] = [];
	let totalEntries = 0;
	for (let i = 0; i < plan.sessions.length; i++) {
		const sp = plan.sessions[i]!;
		totalEntries += sp.size;
		if (sp.timed) timedSessionIds.push(sessionIdForIndex(i));
	}
	return {
		devices: [...DEVICES],
		projects: plan.projects,
		models: MODELS.map((m) => m.id),
		startMs: START_MS,
		endMs: START_MS + plan.config.days * DAY_MS,
		sessions: plan.sessions.length,
		entries: totalEntries,
		herderRuns: plan.runs.length,
		timedSessions: timedSessionIds.length,
		publishedProject: plan.publishedProject,
		bigSize: plan.config.bigSize,
		hugeSize: plan.config.hugeSize,
		bigSessions: idsOfSize(plan.config.bigSize),
		hugeSessions: idsOfSize(plan.config.hugeSize),
		timedSessionIds,
		cjkSessionIds: plan.cjkSessionIds,
		secretSessions: plan.secretSessions,
		commonWords: vocab.words.slice(0, 100),
		midWords: vocab.words.slice(1_000, 5_000),
		rareWords: vocab.words.slice(12_000),
		idioms: [...IDIOMS],
		cjkQueries: [...CJK_PHRASES],
		identQueries: [...CROSS_SCRIPT_TOKENS],
		scrubQueries: [SCRUB_MARKER],
	};
}

function sessionFile(dir: string, at: number, id: string): string {
	const stamp = formatIsoMs(at).replace(/[:.]/g, "-");
	return `${dir}/${stamp}_${id}.jsonl`;
}

function sessionsDir(cwd: string): string {
	const trimmed = cwd.replace(/^\/+/, "").replace(/[/:]/g, "-");
	return `/Users/minh/.pi/agent/sessions/--${trimmed}--`;
}

function agentIdFor(sessionId: string): string {
	return `agent-${sessionId.slice(0, 8)}`;
}

function systemPrompt(vocab: Vocab, rng: Rng, cwd: string): string {
	const toolLines = TOOLS.map((t) => `- ${t}: ${vocab.phrase(rng, 8)}`).join("\n");
	return (
		`You are an expert coding assistant operating inside pi, a coding agent harness.\n\n` +
		`<tools>\n${toolLines}\n</tools>\n\n` +
		`<rules>\n${vocab.prose(rng, 6_000)}\n</rules>\n\n` +
		`Current working directory: ${cwd}`
	);
}

interface ToolDef {
	readonly name: string;
	readonly description: string;
	readonly input_schema: {
		readonly type: "object";
		readonly properties: { readonly command: { readonly type: "string"; readonly description: string } };
	};
}

function toolDefs(vocab: Vocab, rng: Rng): ToolDef[] {
	return TOOLS.map((name) => ({
		name,
		description: vocab.prose(rng, 300),
		input_schema: {
			type: "object",
			properties: {
				command: { type: "string", description: vocab.phrase(rng, 6) },
			},
		},
	}));
}

interface ContentBlock {
	readonly type: string;
	readonly [key: string]: unknown;
}

interface TimingData {
	sentAt: number;
	responseAt?: number;
	firstTokenAt: number;
	firstToken: "thinking" | "text" | "toolCall";
}

function callTiming(content: readonly ContentBlock[], bytes: number, ts: number, responseId: string): { timing: TimingData; durationMs: number } {
	const seedHex = responseId.slice(5, 21);
	const seed = BigInt(`0x${seedHex}`);
	const rng = Rng.fork(seed, 0x7151n);
	const has = (ty: string): boolean => content.some((b) => b.type === ty);
	const firstToken: "thinking" | "text" | "toolCall" = has("thinking") ? "thinking" : has("text") ? "text" : "toolCall";
	const sentAt = ts + rng.range(2, 50);
	const responseAt = sentAt + rng.range(150, 900);
	const median = firstToken === "thinking" ? 2_500.0 : 900.0;
	const ttft = Math.min(8_000, Math.max(300, Math.floor(rng.lognormal(median, 0.6))));
	const firstTokenAt = Math.max(sentAt + ttft, responseAt + rng.range(5, 120));
	const end = firstTokenAt + Math.floor((Math.floor(bytes / 4) * 1_000) / 60) + rng.range(50, 600);
	const timing: TimingData = rng.chance(0.1)
		? { sentAt, firstTokenAt, firstToken }
		: { sentAt, responseAt, firstTokenAt, firstToken };
	return { timing, durationMs: end - ts };
}

class SessionGen {
	readonly vocab: Vocab;
	readonly rng: Rng;
	readonly size: number;
	readonly project: string;
	readonly timed: boolean;
	readonly lines: string[] = [];
	prev: string | null = null;
	t: number;
	model: number;
	switchAt: [number, number] | null;
	contextTokens = 0;
	sinceCompaction = 0;
	compactionEvery = 250;
	nameAtTurn: number | null = null;
	turns = 0;
	pending: Array<[number, number]>;
	readonly spawned: Array<[number, number, string]> = [];
	notice: string | null = null;
	systemText = "";
	tools: ToolDef[] = [];
	lastContextHash: string | null = null;
	injectCjkText: string | null;
	injectSecretText: string | null;

	constructor(opts: {
		vocab: Vocab;
		rng: Rng;
		size: number;
		project: string;
		timed: boolean;
		t: number;
		model: number;
		switchAt: [number, number] | null;
		pending: Array<[number, number]>;
		injectCjkText: string | null;
		injectSecretText: string | null;
	}) {
		this.vocab = opts.vocab;
		this.rng = opts.rng;
		this.size = opts.size;
		this.project = opts.project;
		this.timed = opts.timed;
		this.t = opts.t;
		this.model = opts.model;
		this.switchAt = opts.switchAt;
		this.pending = opts.pending;
		this.injectCjkText = opts.injectCjkText;
		this.injectSecretText = opts.injectSecretText;
	}

	full(): boolean {
		return this.lines.length >= this.size;
	}

	remaining(): number {
		return this.size - this.lines.length;
	}

	childDue(): boolean {
		if (this.pending.length === 0) return false;
		const at = this.pending[0]![0];
		return this.lines.length >= at || this.remaining() <= 4 * this.pending.length + 12;
	}

	entry(ty: string, fields: Record<string, unknown>): string | null {
		if (this.full()) return null;
		const id = this.rng.hex(8);
		const obj: Record<string, unknown> = {
			type: ty,
			id,
			parentId: this.prev,
			timestamp: formatIsoMs(this.t),
			...fields,
		};
		this.lines.push(JSON.stringify(obj));
		this.prev = id;
		this.sinceCompaction += 1;
		return id;
	}

	emitContextSnapshotIfChanged(preambleOverride?: string): void {
		if (!this.timed || this.full()) return;
		const sections = { preamble: preambleOverride ?? this.systemText, memory: null };
		const payload = { sections, tools: this.tools };
		const hash = sha256Hex(JSON.stringify(payload));
		if (hash === this.lastContextHash) return;
		this.lastContextHash = hash;
		this.entry("custom", {
			customType: "pi-extensions.context-snapshot",
			data: { hash, sections, tools: this.tools },
		});
	}

	message(msg: Record<string, unknown>): string | null {
		const bytes = Buffer.byteLength(JSON.stringify(msg), "utf8");
		return this.messageCounted(msg, bytes);
	}

	messageCounted(msg: Record<string, unknown>, bytes: number): string | null {
		if (this.full()) return null;
		this.contextTokens += Math.floor(bytes / 4);
		return this.entry("message", { message: msg });
	}

	advance(medianMs: number, sigma: number): void {
		this.t += Math.floor(Math.max(5.0, this.rng.lognormal(medianMs, sigma)));
	}

	usage(outputBytes: number): Record<string, unknown> {
		const m = MODELS[this.model]!;
		const input = 2_500 + this.contextTokens;
		const output = Math.floor(outputBytes / 4) + 20;
		const cacheRead = Math.floor((input * 85) / 100);
		const cacheWrite = input - cacheRead;
		const fresh = input - cacheRead - cacheWrite;
		const price = (tokens: number, idx: number): number => (tokens * m.price[idx]!) / 1e6;
		const ci = price(fresh, 0);
		const co = price(output, 1);
		const cr = price(cacheRead, 2);
		const cw = price(cacheWrite, 3);
		return {
			input: fresh,
			output,
			cacheRead,
			cacheWrite,
			totalTokens: input + output,
			cost: { input: ci, output: co, cacheRead: cr, cacheWrite: cw, total: ci + co + cr + cw },
		};
	}

	assistant(content: ContentBlock[], stop: string): void {
		if (this.full()) return;
		this.advance(6_000.0, 0.9);
		if (this.switchAt !== null && this.lines.length >= this.switchAt[0]) {
			const newModel = this.switchAt[1];
			this.switchAt = null;
			this.model = newModel;
			const switched = MODELS[newModel]!;
			this.entry("model_change", { provider: switched.provider, modelId: switched.id });
			this.emitContextSnapshotIfChanged(`${this.systemText}\n[model:${switched.id}]`);
			this.advance(2_000.0, 0.5);
			if (this.full()) return;
		}
		let bytes = 0;
		for (const block of content) {
			bytes += Buffer.byteLength(JSON.stringify(block), "utf8");
		}
		const usage = this.usage(bytes);
		const responseId = `resp_${this.rng.hex(24)}`;
		const ts = this.t;
		const timed = this.timed ? callTiming(content, bytes, ts, responseId) : null;
		const m = MODELS[this.model]!;
		const msg: Record<string, unknown> = {
			role: "assistant",
			content,
			api: m.api,
			provider: m.provider,
			model: m.id,
			usage,
			stopReason: stop,
			timestamp: ts,
			responseId,
		};
		const counted = Buffer.byteLength(JSON.stringify(msg), "utf8");
		if (timed !== null) {
			msg.durationMs = timed.durationMs;
			this.t = ts + timed.durationMs;
		}
		const assistantEntryId = this.messageCounted(msg, counted);
		if (timed !== null && assistantEntryId !== null && !this.full()) {
			this.entry("custom", {
				customType: "pi-extensions.timing",
				data: {
					targetEntryId: assistantEntryId,
					...timed.timing,
				},
			});
		}
	}

	thinking(): ContentBlock | null {
		if (!this.rng.chance(0.6)) return null;
		const bytes = Math.floor(this.rng.lognormal(280.0, 0.8));
		return {
			type: "thinking",
			thinking: this.vocab.prose(this.rng, bytes),
			thinkingSignature: this.rng.hex(32),
		};
	}

	resultSize(median: number, sigma: number): number {
		if (this.rng.chance(0.001)) {
			return Math.floor(this.rng.lognormal(50_000.0, 0.15));
		}
		return Math.min(200_000, Math.max(20, Math.floor(this.rng.lognormal(median, sigma))));
	}

	tool(): { call: ContentBlock; result: string } {
		const v = this.vocab;
		let totalWeight = 0;
		for (const w of TOOL_WEIGHTS) totalWeight += w;
		const roll = this.rng.f64() * totalWeight;
		let kind = 5;
		if (roll < 35.0) kind = 0;
		else if (roll < 65.0) kind = 1;
		else if (roll < 81.0) kind = 2;
		else if (roll < 87.0) kind = 3;
		else if (roll < 94.0) kind = 4;

		const name = TOOLS[kind]!;
		let args: Record<string, unknown>;
		let result: string;
		if (name === "bash") {
			const sub = this.rng.below(5);
			let command: string;
			if (sub === 0) command = `cargo test -p ${this.project} ${v.ident(this.rng)}`;
			else if (sub === 1) command = `npm run ${v.word(this.rng)} -- ${v.path(this.rng)}`;
			else if (sub === 2) command = `rg -n "${v.ident(this.rng)}" ${v.path(this.rng)}`;
			else if (sub === 3) command = `git diff --stat ${this.rng.hex(7)}`;
			else command = `ls -la ${v.path(this.rng)}`;
			const size = this.resultSize(1_000.0, 0.8);
			args = { command };
			result = v.log(this.rng, size, this.project);
		} else if (name === "read") {
			const size = this.resultSize(1_600.0, 0.6);
			args = { path: v.path(this.rng) };
			result = v.code(this.rng, size);
		} else if (name === "edit") {
			const path = v.path(this.rng);
			const oldText = v.codePlus(this.rng, 60, 300);
			const newText = v.codePlus(this.rng, 60, 350);
			args = { path, edits: [{ oldText, newText }] };
			result = `Successfully replaced 1 block(s) in ${path}.`;
		} else if (name === "write") {
			const path = v.path(this.rng);
			const content = v.codePlus(this.rng, 200, 1_800);
			args = { path, content };
			result = `Successfully wrote ${Buffer.byteLength(content, "utf8")} bytes to ${path}`;
		} else if (name === "codemode") {
			const code = v.codePlus(this.rng, 150, 600);
			const size = this.resultSize(700.0, 1.0);
			args = { code };
			result = v.log(this.rng, size, this.project);
		} else {
			const query = v.phrasePlus(this.rng, 3, 4);
			const size = this.resultSize(1_500.0, 0.5);
			let text = "";
			let i = 1;
			while (Buffer.byteLength(text, "utf8") < size) {
				text += `${i}. ${v.phrase(this.rng, 5)}\n   https://${v.word(this.rng)}.example.com/${v.word(this.rng)}/${v.ident(this.rng)}\n   ${v.prose(this.rng, 160)}\n`;
				i += 1;
			}
			args = { query };
			result = text;
		}
		const call: ContentBlock = {
			type: "toolCall",
			id: `call_${this.rng.hex(24)}`,
			name,
			arguments: args,
		};
		return { call, result };
	}

	toolResult(call: ContentBlock, text: string): void {
		this.advance(1_500.0, 1.2);
		const isError = this.rng.chance(0.04);
		const content: ContentBlock[] = [
			{
				type: "text",
				text: isError ? `Error: ${this.vocab.prose(this.rng, 120)}` : text,
			},
		];
		if (call.name === "read" && this.rng.chance(0.003)) {
			const b64 = Buffer.from(this.rng.hex(300), "utf8").toString("base64");
			content.push({ type: "image", data: b64, mimeType: "image/png" });
		}
		const ts = this.t;
		this.message({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content,
			isError,
			timestamp: ts,
		});
	}

	step(): void {
		const content: ContentBlock[] = [];
		const thought = this.thinking();
		if (thought) content.push(thought);
		if (this.rng.chance(0.4)) {
			const bytes = 60 + this.rng.below(200);
			content.push({ type: "text", text: this.vocab.prose(this.rng, bytes) });
		}
		if (this.childDue()) {
			const [, child] = this.pending.shift()!;
			const callId = `call_${this.rng.hex(24)}`;
			const description = this.vocab.phrasePlus(this.rng, 3, 5);
			const prompt = this.vocab.prosePlus(this.rng, 200, 500);
			const call: ContentBlock = {
				type: "toolCall",
				id: callId,
				name: "Agent",
				arguments: {
					agent: this.rng.pick(AGENT_TYPES),
					description,
					prompt,
				},
			};
			content.push(call);
			this.assistant(content, "toolUse");
			this.spawned.push([child, this.t + 500, callId]);
			const size = this.resultSize(1_200.0, 0.6);
			const summary = this.vocab.prose(this.rng, size);
			this.t += this.rng.range(20_000, 600_000);
			this.toolResult(call, summary);
			return;
		}
		const calls = this.rng.chance(0.15) ? 2 + this.rng.below(2) : 1;
		const results: Array<{ call: ContentBlock; result: string }> = [];
		for (let i = 0; i < calls; i++) {
			const t = this.tool();
			content.push(t.call);
			results.push(t);
		}
		this.assistant(content, "toolUse");
		for (const { call, result } of results) {
			this.toolResult(call, result);
		}
	}

	extras(): void {
		const v = this.vocab;
		if (this.nameAtTurn === this.turns) {
			const raw = v.phrasePlus(this.rng, 3, 4);
			const name = raw.length > 0 ? raw.charAt(0).toUpperCase() + raw.slice(1) : raw;
			this.advance(500.0, 0.5);
			this.entry("session_info", { name });
		}
		if (this.sinceCompaction >= this.compactionEvery) {
			this.advance(20_000.0, 0.5);
			const firstKept = this.prev;
			const summaryBytes = 1_000 + this.rng.below(2_500);
			const usage = this.usage(summaryBytes);
			const readFiles = [v.path(this.rng), v.path(this.rng), v.path(this.rng)];
			const modifiedFiles = [v.path(this.rng), v.path(this.rng)];
			const summary = v.prose(this.rng, summaryBytes);
			const tokensBefore = this.contextTokens + 2_500;
			this.entry("compaction", {
				summary,
				firstKeptEntryId: firstKept,
				tokensBefore,
				usage,
				details: { readFiles, modifiedFiles },
			});
			this.contextTokens = Math.floor(summaryBytes / 4);
			this.sinceCompaction = 0;
			this.emitContextSnapshotIfChanged(`${this.systemText}\n[compaction:${firstKept ?? "root"}]`);
		}
		const roll = this.rng.below(200);
		if (roll <= 5) {
			const customType = this.rng.pick(["pi.virtual-model-state", "goal-state", "autoresearch.state", "statusline.cache"]);
			const data = { state: v.word(this.rng), count: this.rng.below(100), note: v.phrase(this.rng, 4) };
			this.entry("custom", { customType, data });
		} else if (roll <= 7) {
			this.notice = v.prosePlus(this.rng, 100, 300);
		} else if (roll <= 9) {
			const m = MODELS[this.model]!;
			this.entry("usage", { kind: "cache_warm", provider: m.provider, model: m.id, usage: this.usage(0) });
		} else if (roll === 10) {
			this.entry("label", { targetId: this.prev, label: v.phrase(this.rng, 2) });
		}
	}

	turn(firstPrompt: string | null): void {
		if (this.remaining() > 4 * this.pending.length + 16) {
			this.extras();
		}
		this.advance(this.turns === 0 ? 3_000.0 : 90_000.0, 1.2);
		let prompt: string;
		if (firstPrompt !== null) {
			prompt = firstPrompt;
		} else {
			const bytes = Math.floor(this.rng.lognormal(250.0, 0.9));
			let text = this.vocab.prose(this.rng, bytes);
			if (this.rng.chance(0.03)) {
				const paste = 4_000 + this.rng.below(16_000);
				text += `\n\n\`\`\`\n${this.vocab.log(this.rng, paste, this.project)}\`\`\`\n`;
			}
			prompt = text;
		}
		if (this.turns === 0) {
			if (this.injectCjkText !== null) {
				prompt = `${this.injectCjkText}\n${prompt}`;
				this.injectCjkText = null;
			}
			if (this.injectSecretText !== null) {
				prompt = `${this.injectSecretText}\n${prompt}`;
				this.injectSecretText = null;
			}
		}
		const ts = this.t;
		this.message({ role: "user", content: prompt, timestamp: ts });
		this.turns += 1;
		const calls = 1 + Math.floor(Math.log(Math.max(this.rng.f64(), 1e-12)) / Math.log(0.75));
		let call = 0;
		while (call < Math.min(calls, 30) || this.childDue()) {
			if (this.full()) return;
			this.step();
			call += 1;
			if (this.notice !== null) {
				const content = this.notice;
				this.notice = null;
				this.entry("custom_message", { customType: "subagent-notification", content, display: true });
			}
		}
		const content: ContentBlock[] = [];
		const thought = this.thinking();
		if (thought) content.push(thought);
		const bytes = Math.floor(this.rng.lognormal(350.0, 0.8));
		content.push({ type: "text", text: this.vocab.prose(this.rng, bytes) });
		this.assistant(content, "stop");
	}
}

function stripNulls(v: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, val] of Object.entries(v)) {
		if (val === null || val === undefined) continue;
		if (typeof val === "object" && !Array.isArray(val)) {
			out[k] = stripNulls(val as Record<string, unknown>);
		} else {
			out[k] = val;
		}
	}
	return out;
}

class RunState {
	readonly runId: string;
	readonly lines: string[] = [];
	t: number;
	head: string;

	constructor(rng: Rng, title: string, orchestratorId: string, repo: string, t: number) {
		const iso = formatIsoMs(t);
		this.runId = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}-${rng.hex(4)}`;
		this.t = t;
		this.head = rng.hex(40);
		this.event("run.started", {
			runId: this.runId,
			title,
			base: this.head,
			runtime: "1.4.0",
			repo,
			sessionId: orchestratorId,
		});
	}

	event(t: string, fields: Record<string, unknown>): void {
		this.lines.push(
			JSON.stringify({
				v: 1,
				t,
				at: formatIsoMs(this.t),
				...fields,
			}),
		);
	}

	begin(rng: Rng, vocab: Vocab, documents: DocumentOut[]): void {
		const goal = `# Goal\n\n${vocab.prose(rng, 800)}\n\n## Acceptance criteria\n\n${vocab.prose(rng, 1_200)}\n`;
		const plan = `# Plan\n\n${vocab.prose(rng, 1_500)}\n\n## Tasks\n\n${vocab.prose(rng, 2_500)}\n`;
		this.t += 60_000;
		this.event("goal.approved", {
			sha256: sha256Hex(goal),
			checks: [{ id: "test", command: "npm test", timeoutMs: 600_000, integrate: true }],
			approvedBy: "user",
		});
		this.t += 60_000;
		this.event("plan.updated", { sha256: sha256Hex(plan) });
		this.t += 30_000;
		this.event("script.launched", { launch: 1, scriptSha256: rng.hex(64), args: null, head: this.head });
		documents.push(
			{ key: `herder:${this.runId}:goal.md`, kind: "herder-goal", runId: this.runId, content: goal },
			{ key: `herder:${this.runId}:plan.md`, kind: "herder-plan", runId: this.runId, content: plan },
		);
	}

	stepStarted(rng: Rng, plan: Plan, run: number, attempt: number, at: number, sessionId: string, label: string): void {
		const r = plan.runs[run]!;
		const step = r.steps[attempt]!;
		if (r.resumeAt === attempt) {
			this.t = Math.max(this.t, at - 120_000);
			this.event("script.launched", { launch: 2, scriptSha256: rng.hex(64), args: null, head: this.head });
		}
		this.t = Math.max(this.t, at - 1_000);
		this.event("step.started", {
			key: step.key,
			id: step.key,
			occurrence: 0,
			fingerprint: rng.hex(16),
			attempt: step.attempt,
			role: step.role,
			write: step.role === "worker",
			base: this.head,
			task: step.task,
			launch: step.launch,
			label,
			phase: step.role === "worker" ? "build" : "review",
			sessionId,
		});
	}

	stepEnded(rng: Rng, plan: Plan, run: number, attempt: number, at: number, sessionId: string, file: string): void {
		const step = plan.runs[run]!.steps[attempt]!;
		this.t = Math.max(this.t, at + 1_000);
		if (step.outcome === "Ok") {
			const commit = step.role === "worker" ? rng.hex(40) : null;
			this.event("step.completed", {
				key: step.key,
				fingerprint: rng.hex(16),
				status: "ok",
				commit,
				sessionId,
				sessionFile: file,
			});
			if (commit !== null) {
				this.t += 5_000;
				const from = this.head;
				this.head = rng.hex(40);
				this.event("integrate.completed", {
					key: step.key,
					from,
					source: commit,
					head: this.head,
					tree: rng.hex(40),
					message: `feat: ${step.task}`,
					task: step.task,
					checks: [],
				});
			}
		} else if (step.outcome === "Retry") {
			this.event("step.failed", {
				key: step.key,
				fingerprint: rng.hex(16),
				attempt: step.attempt,
				errorClass: "transient",
				message: "rate limited",
				final: false,
				sessionId,
				sessionFile: file,
			});
		} else {
			this.event("step.failed", {
				key: step.key,
				fingerprint: rng.hex(16),
				attempt: step.attempt,
				errorClass: "stopped",
				message: "stopped by user",
				final: true,
				sessionId,
				sessionFile: file,
			});
		}
	}

	finish(rng: Rng, finished: boolean): void {
		if (!finished) return;
		this.t += 60_000;
		this.event("verify.completed", { head: this.head, checks: [], verdict: "met", criteria: [], verifierRan: true });
		this.t += 60_000;
		this.event("delivery.completed", { mode: "series", target: "main", tip: this.head, commits: [rng.hex(40)] });
		this.t += 1_000;
		this.event("run.finished", { status: "delivered", reason: "done" });
	}
}

export function generateFamily(plan: Plan, vocab: Vocab, family: Family): FamilyOut {
	const rng = Rng.fork(SEED, 1 + family.root);
	const project = plan.projects[family.project]!;
	const cwd = `${HOMES[family.device]!}/${project}`;
	const streams: StreamOut[] = [];
	const documents: DocumentOut[] = [];
	const spawns = new Map<number, Spawn>();
	const rootModels = new Alias(ROOT_MODEL_WEIGHTS);
	const childModels = new Alias(CHILD_MODEL_WEIGHTS);
	let runState: RunState | null = null;

	for (const index of familySessions(plan, family.root)) {
		const sp = plan.sessions[index]!;
		const id = sessionIdForIndex(index);
		const spawn = spawns.get(index);
		if (spawn) spawns.delete(index);

		let start = spawn ? spawn.startMs : family.startMs;
		let sessionCwd = cwd;
		let file = sessionFile(sessionsDir(cwd), start, id);
		let headerParent: string | null = null;
		let link: Record<string, unknown> | null = null;

		if (sp.role.kind === "Root" || sp.role.kind === "Orchestrator") {
			link = null;
		} else if (sp.role.kind === "Subagent" && spawn) {
			if (sp.role.headerOnly) {
				headerParent = spawn.parentFile;
			} else {
				link = {
					kind: "subagent",
					parentSessionId: spawn.parentId,
					parentSessionFile: spawn.parentFile,
					parentToolCallId: spawn.callId,
					agentId: agentIdFor(id),
					parentAgentId: spawn.parentAgent,
					workflowId: sp.role.workflow,
					agentType: sp.role.agentType,
					description: vocab.phrase(rng, 4),
				};
			}
		} else if (sp.role.kind === "Step" && spawn) {
			if (!runState) throw new Error("orchestrator before steps");
			start = Math.max(start, runState.t + 30_000);
			const step = plan.runs[sp.role.run]!.steps[sp.role.attempt]!;
			const label = vocab.phrase(rng, 4);
			runState.stepStarted(rng, plan, sp.role.run, sp.role.attempt, start, id, label);
			sessionCwd = `${cwd}/.git/herder/worktrees/${runState.runId}/${step.key}-${sp.role.attempt}`;
			file = sessionFile(`${cwd}/.git/herder/runs/${runState.runId}/sessions`, start, id);
			link = {
				kind: "herder-step",
				parentSessionId: spawn.parentId,
				herder: {
					runId: runState.runId,
					stepKey: step.key,
					stepId: step.key,
					task: step.task,
					role: step.role,
					attempt: step.attempt,
					launch: step.launch,
					repo: project,
				},
			};
		} else {
			throw new Error(`session ${index} was not started by its parent`);
		}

		const isChild = sp.parent !== null;
		const model = isChild ? childModels.sample(rng) : rootModels.sample(rng);
		const switchAt: [number, number] | null = rng.chance(0.12)
			? [Math.floor(sp.size / 3) + rng.below(Math.floor(sp.size / 2) + 1), rng.below(MODELS.length)]
			: null;
		const pending: Array<[number, number]> =
			sp.role.kind === "Orchestrator"
				? []
				: sp.children.map((c): [number, number] => [5 + rng.below(Math.max(1, sp.size - 10)), c]).sort((a, b) => a[0] - b[0]);

		let injectCjkText: string | null = null;
		if (sp.injectCjk) {
			const cjkRng = Rng.fork(SEED ^ 0x434a_4b21n, index);
			injectCjkText =
				family.project === PROJECTS - 1
					? `${CJK_PHRASES.join(" ")} ${CROSS_SCRIPT_TOKENS.join(" ")} ${vocab.cjkSnippet(cjkRng)}`
					: vocab.cjkSnippet(cjkRng);
		}
		const injectSecretText = sp.injectSecret ? secretForSession(index, vocab).text : null;

		const g = new SessionGen({
			vocab,
			rng,
			size: sp.size,
			project,
			timed: sp.timed,
			t: start,
			model,
			switchAt,
			pending,
			injectCjkText,
			injectSecretText,
		});
		g.compactionEvery =
			sp.size < 500 && index < plan.config.bigSessions + plan.config.hugeSessions
				? Math.max(20, Math.floor(sp.size / 2))
				: g.rng.range(150, 450);
		g.nameAtTurn = g.rng.chance(0.4) ? g.rng.below(3) : null;

		const header: Record<string, unknown> = {
			type: "session",
			version: 3,
			id,
			timestamp: formatIsoMs(start),
			cwd: sessionCwd,
		};
		if (headerParent !== null) {
			header.parentSession = headerParent;
		}
		g.lines.push(JSON.stringify(header));

		const m = MODELS[model]!;
		g.t += 5;
		g.entry("model_change", { provider: m.provider, modelId: m.id });
		if (link !== null) {
			g.entry("custom", { customType: "pi-extensions.session-link", data: stripNulls(link) });
		}
		if (g.rng.chance(0.3)) {
			const level = g.rng.pick(["low", "medium", "high"]);
			g.entry("thinking_level_change", { thinkingLevel: level });
		}
		const system = systemPrompt(vocab, g.rng, sessionCwd);
		g.systemText = system;
		if (sp.timed) {
			g.tools = toolDefs(vocab, g.rng);
		}
		const ts = g.t;
		g.entry("message", {
			message: { role: "system", content: "", sections: { preamble: system }, timestamp: ts },
		});
		if (sp.timed) {
			g.emitContextSnapshotIfChanged();
		}

		let first = true;
		while (!g.full()) {
			const prompt = first && isChild ? vocab.prosePlus(g.rng, 300, 600) : null;
			first = false;
			g.turn(prompt);
		}
		if (g.pending.length > 0 || g.lines.length !== sp.size) {
			throw new Error(`session ${index} mismatch: pending=${g.pending.length}, lines=${g.lines.length}, size=${sp.size}`);
		}

		const parentAgent = sp.role.kind === "Subagent" ? agentIdFor(id) : null;
		for (const [child, at, callId] of g.spawned) {
			spawns.set(child, {
				parentId: id,
				parentFile: file,
				callId,
				parentAgent,
				startMs: at,
			});
		}

		if (sp.role.kind === "Orchestrator") {
			const rawTitle = vocab.phrasePlus(rng, 3, 4);
			const title = rawTitle.length > 0 ? rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1) : rawTitle;
			const state = new RunState(rng, title, id, cwd, start + 30_000);
			state.begin(rng, vocab, documents);
			for (const step of plan.runs[sp.role.run]!.steps) {
				spawns.set(step.session, {
					parentId: id,
					parentFile: file,
					callId: null,
					parentAgent: null,
					startMs: state.t,
				});
			}
			runState = state;
		} else if (sp.role.kind === "Step") {
			if (!runState) throw new Error("orchestrator before steps");
			runState.stepEnded(rng, plan, sp.role.run, sp.role.attempt, g.t, id, file);
		}

		streams.push({
			key: `session:${id}`,
			kind: "session",
			path: file,
			lines: g.lines,
		});
	}

	if (runState !== null) {
		const rootRole = plan.sessions[family.root]!.role;
		if (rootRole.kind !== "Orchestrator") throw new Error("expected orchestrator role");
		runState.finish(rng, plan.runs[rootRole.run]!.finished);
		streams.push({
			key: `herder:${runState.runId}`,
			kind: "herder-journal",
			path: `${cwd}/.git/herder/runs/${runState.runId}/journal.jsonl`,
			lines: runState.lines,
		});
	}

	return {
		device: family.device,
		streams,
		documents,
	};
}
