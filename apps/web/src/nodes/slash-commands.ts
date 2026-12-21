import { LIMITS, sanitize, type AgentKind, type AgentSlashCommand } from "./contract";

export const LEARNED_SLASH_COMMANDS_STORAGE_KEY = "pika.slashCommands.v1";

const SLASH_COMMAND_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/;
const VALID_SLASH_SOURCES: ReadonlySet<NonNullable<AgentSlashCommand["source"]>> = new Set(["builtin", "extension", "prompt", "skill"]);
const MAX_DESCRIPTION_CHARS = 256;
const MAX_STORED_NODES = 16;

function freezeSorted(commands: readonly AgentSlashCommand[]): readonly AgentSlashCommand[] {
	const sorted = [...commands].sort((a, b) => a.name.localeCompare(b.name)).map((cmd) => Object.freeze({ ...cmd }));
	return Object.freeze(sorted);
}

const CORE_BUILTINS: readonly AgentSlashCommand[] = [
	{ name: "compact", description: "Manually compact the session context", source: "builtin" },
	{ name: "new", description: "Start a new session", source: "builtin" },
];

/**
 * Extension commands present in BOTH `AGENT_RUNTIME_MODULES` and `AGENT_CONVERSATION_MODULES`
 * (`packages/agent-modules/manifest.ts`).
 */
const SHARED_EXTENSIONS: readonly AgentSlashCommand[] = [
	{
		name: "fast",
		description: "Toggle Fast for supported Magpie Responses models in this session",
		source: "extension",
	},
	{
		name: "handoff",
		description: "Have the model write a handover, then continue in a new session that starts from it",
		source: "extension",
	},
	{
		name: "language",
		description: "Show or switch the response language: /language [<name> | reset | default [<name> | off]]",
		source: "extension",
	},
	{
		name: "magpie-auto-continue",
		description: "Show, disable, cancel, or resume Magpie quota waits",
		source: "extension",
	},
	{
		name: "magpie-native-compaction",
		description: "Show whether native Magpie compaction is active for the selected model",
		source: "extension",
	},
	{
		name: "magpie-refresh",
		description: "Refresh Magpie's model list immediately",
		source: "extension",
	},
	{
		name: "memory",
		description: "Show memory dream status, start a dream now, stop the running one, or browse memory activity",
		source: "extension",
	},
	{
		name: "molt",
		description: "Start a new session that keeps the current model and thinking level",
		source: "extension",
	},
	{
		name: "pika",
		description: "Show pika upload status, or manage pika node session state",
		source: "extension",
	},
	{
		name: "relay",
		description: "Show pika relay status, send a message to another session, or manage chatrooms",
		source: "extension",
	},
	{
		name: "spokesman",
		description: "Configure or run the spokesman rewrite model",
		source: "extension",
	},
];

/** Coding-agent-only runtime extension commands aligned with `AGENT_RUNTIME_MODULES`. */
const AGENT_ONLY_EXTENSIONS: readonly AgentSlashCommand[] = [
	{
		name: "agent-browser",
		description: "Inspect or control the session's agent-browser daemon: /agent-browser [status | close | doctor]",
		source: "extension",
	},
	{
		name: "agent-desktop",
		description: "Inspect or control the session's agent-desktop state",
		source: "extension",
	},
	{
		name: "agents",
		description: "Manage subagents",
		source: "extension",
	},
	{
		name: "fff-health",
		description: "Show FFF file finder health and status",
		source: "extension",
	},
	{
		name: "fff-mode",
		description: "Show or set FFF mode: /fff-mode [tools-and-ui | tools-only | override]",
		source: "extension",
	},
	{
		name: "fff-rescan",
		description: "Trigger FFF to rescan files",
		source: "extension",
	},
	{
		name: "goal",
		description: "Work toward an objective: /goal <objective> | status | pause | resume | stop | budget <tokens>",
		source: "extension",
	},
	{
		name: "herder",
		description: "Durable, verified coding runs: /herder <goal> | status | resume | deliver | abort | clean",
		source: "extension",
	},
	{
		name: "herder-improve",
		description: "Read-only audit for vetted improvements; pick findings to run with Herder",
		source: "extension",
	},
	{
		name: "herder-simplify",
		description: "Read-only audit for vetted simplifications; pick findings to run with Herder",
		source: "extension",
	},
	{
		name: "ps",
		description: "Managed processes: logs, restart, stop, clear finished",
		source: "extension",
	},
	{
		name: "scratch",
		description: "Manage project scratch directories and external path permissions",
		source: "extension",
	},
	{
		name: "swarm",
		description: "Toggle swarm mode, background agents so the session keeps answering",
		source: "extension",
	},
];

/** Coding-agent prompt templates aligned with `AGENT_PROMPTS` in `packages/agent-modules/manifest.ts`. */
const AGENT_ONLY_PROMPTS: readonly AgentSlashCommand[] = [
	{
		name: "agents-md",
		description: "Audit the repository's AGENTS.md files against the code and move standing rules out of project memory",
		source: "prompt",
	},
	{
		name: "commit",
		description: "Commit existing changes as a self-contained patch series",
		source: "prompt",
	},
	{
		name: "conference-reviewer",
		description: "Review a paper as a top-tier systems conference reviewer",
		source: "prompt",
	},
	{
		name: "continue-session",
		description: "Read a recorded session's trajectory and continue its work here",
		source: "prompt",
	},
	{
		name: "deslop",
		description: "Find and fix AI code slop such as needless guards, narration comments, and hollow tests",
		source: "prompt",
	},
	{
		name: "evaluate",
		description: "Score research-paper text for flow, structure, and clarity",
		source: "prompt",
	},
	{
		name: "grammar-checker",
		description: "Scan and fix typos, grammar, and awkward academic phrasing",
		source: "prompt",
	},
	{
		name: "paper-validator",
		description: "Review a paper draft for weaknesses, evidence gaps, and structure",
		source: "prompt",
	},
	{
		name: "polish",
		description: "Polish academic text for grammar, fluency, and conference style",
		source: "prompt",
	},
	{
		name: "recap",
		description: "Recap this session's goal, recent progress, and where to pick up after a break",
		source: "prompt",
	},
	{
		name: "review",
		description: "Review changes for correctness bugs and regressions without editing",
		source: "prompt",
	},
	{
		name: "selection",
		description: "Propose scored word or phrase candidates for a placeholder",
		source: "prompt",
	},
	{
		name: "simplify",
		description: "Review and simplify changed code with bounded, behavior-preserving fixes",
		source: "prompt",
	},
	{
		name: "summary",
		description: "Summarize research-paper text while preserving technical claims",
		source: "prompt",
	},
	{
		name: "validation",
		description: "Validate whether a marked word or phrase fits academic usage",
		source: "prompt",
	},
	{
		name: "verify",
		description: "Run checks and exercise changed behavior, reporting evidence without repairs",
		source: "prompt",
	},
];

/** Tier 0 (0ms cold) static catalog for coding Agent threads (`kind: "agent"`). */
export const BUILTIN_AGENT_SLASH_COMMANDS: readonly AgentSlashCommand[] = freezeSorted([
	...CORE_BUILTINS,
	...SHARED_EXTENSIONS,
	...AGENT_ONLY_EXTENSIONS,
	...AGENT_ONLY_PROMPTS,
]);

/** Tier 0 (0ms cold) static catalog for repo-less Conversations (`kind: "conversation"`). */
export const BUILTIN_CONVERSATION_SLASH_COMMANDS: readonly AgentSlashCommand[] = freezeSorted([...CORE_BUILTINS, ...SHARED_EXTENSIONS]);

/** Returns the Tier 0 static built-in slash command catalog partitioned by `kind`. */
export function builtinSlashCommands(kind: AgentKind = "agent"): readonly AgentSlashCommand[] {
	return kind === "conversation" ? BUILTIN_CONVERSATION_SLASH_COMMANDS : BUILTIN_AGENT_SLASH_COMMANDS;
}

/** Sanitizes, validates, deduplicates, and bounds untrusted slash command lists from wire or storage. */
export function sanitizeSlashCommands(raw: unknown): AgentSlashCommand[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: AgentSlashCommand[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.name !== "string") continue;
		const name = sanitize(rec.name).replace(/^\/+/, "").trim();
		if (!name || !SLASH_COMMAND_NAME_RE.test(name) || seen.has(name)) continue;
		seen.add(name);
		let description: string | undefined;
		if (typeof rec.description === "string") {
			const clean = sanitize(rec.description).replace(/\s+/g, " ").trim();
			if (clean.length > 0) {
				description = clean.length > MAX_DESCRIPTION_CHARS ? `${clean.slice(0, MAX_DESCRIPTION_CHARS - 1)}…` : clean;
			}
		}
		const source =
			typeof rec.source === "string" && VALID_SLASH_SOURCES.has(rec.source as NonNullable<AgentSlashCommand["source"]>)
				? (rec.source as NonNullable<AgentSlashCommand["source"]>)
				: undefined;
		out.push({
			name,
			...(description ? { description } : {}),
			...(source ? { source } : {}),
		});
		if (out.length >= LIMITS.maxAvailableCommands) break;
	}
	return out;
}

export function slashCommandsEqual(a: readonly AgentSlashCommand[] | undefined, b: readonly AgentSlashCommand[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const ca = a[i]!;
		const cb = b[i]!;
		if (ca.name !== cb.name || ca.description !== cb.description || ca.source !== cb.source) return false;
	}
	return true;
}

/**
 * 3-Tier Instant Slash Command Resolver:
 * - Tier 2 (live): authoritative `liveCommands` from `agent.attach` / `agent.status` / `agent.spawn`
 * - Tier 1 (warm): per-`(node, kind)` learned commands from `NodesClient` (+ `localStorage` SWR)
 * - Tier 0 (cold): static built-in catalog aligned with `packages/agent-modules/manifest.ts`
 */
export function resolveSlashCommands(
	kind: AgentKind = "agent",
	liveCommands?: readonly AgentSlashCommand[],
	learnedCommands?: readonly AgentSlashCommand[],
): readonly AgentSlashCommand[] {
	if (liveCommands && liveCommands.length > 0) return liveCommands;
	if (learnedCommands && learnedCommands.length > 0) return learnedCommands;
	return builtinSlashCommands(kind);
}

export interface SlashStorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

interface StoredNodeCommands {
	agent?: AgentSlashCommand[];
	conversation?: AgentSlashCommand[];
	updatedAt?: number;
}

function defaultStorage(): SlashStorageLike | undefined {
	try {
		return typeof localStorage !== "undefined" ? localStorage : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Tier 1 per-`(node, kind)` learned slash-command cache backed by sanitized `localStorage` SWR persistence.
 */
export class LearnedSlashCommandsStore {
	readonly #storage?: SlashStorageLike;
	readonly #storageKey: string;
	#loaded = false;
	#byNode = new Map<string, { agent?: readonly AgentSlashCommand[]; conversation?: readonly AgentSlashCommand[]; updatedAt: number }>();
	#nodeSnapshots = new Map<string, { readonly agent?: readonly AgentSlashCommand[]; readonly conversation?: readonly AgentSlashCommand[] }>();

	constructor(options: { storage?: SlashStorageLike; storageKey?: string } = {}) {
		this.#storage = options.storage ?? defaultStorage();
		this.#storageKey = options.storageKey ?? LEARNED_SLASH_COMMANDS_STORAGE_KEY;
	}

	/** Returns the Tier 1 learned commands for `(node, kind)` (empty array if none learned yet). */
	get(node: string, kind: AgentKind = "agent"): readonly AgentSlashCommand[] {
		this.#ensureLoaded();
		const bucket = this.#byNode.get(node);
		if (!bucket) return [];
		return (kind === "conversation" ? bucket.conversation : bucket.agent) ?? [];
	}

	/** Records non-empty authoritative commands for `(node, kind)` and persists sanitized SWR state. */
	learn(node: string, kind: AgentKind, rawCommands: readonly AgentSlashCommand[] | undefined): boolean {
		if (!node || !rawCommands || rawCommands.length === 0) return false;
		const cleaned = sanitizeSlashCommands(rawCommands);
		if (cleaned.length === 0) return false;
		this.#ensureLoaded();
		const existing = this.#byNode.get(node);
		const prev = existing ? (kind === "conversation" ? existing.conversation : existing.agent) : undefined;
		if (slashCommandsEqual(prev, cleaned)) return false;

		const frozen = Object.freeze(cleaned.map((cmd) => Object.freeze({ ...cmd })));
		const next = {
			...(existing ?? {}),
			[kind]: frozen,
			updatedAt: Date.now(),
		};
		this.#byNode.delete(node);
		this.#byNode.set(node, next);
		this.#nodeSnapshots.delete(node);
		while (this.#byNode.size > MAX_STORED_NODES) {
			const oldest = this.#byNode.keys().next().value;
			if (oldest === undefined || oldest === node) break;
			this.#byNode.delete(oldest);
			this.#nodeSnapshots.delete(oldest);
		}
		this.#persist();
		return true;
	}

	/** Returns an immutable memoized snapshot of learned commands for `node`, if any. */
	forNode(
		node: string,
	): { readonly agent?: readonly AgentSlashCommand[]; readonly conversation?: readonly AgentSlashCommand[] } | undefined {
		this.#ensureLoaded();
		const bucket = this.#byNode.get(node);
		if (!bucket || (!bucket.agent && !bucket.conversation)) return undefined;
		let cached = this.#nodeSnapshots.get(node);
		if (!cached) {
			cached = Object.freeze({
				...(bucket.agent ? { agent: bucket.agent } : {}),
				...(bucket.conversation ? { conversation: bucket.conversation } : {}),
			});
			this.#nodeSnapshots.set(node, cached);
		}
		return cached;
	}

	clearNode(node: string): void {
		this.#ensureLoaded();
		this.#nodeSnapshots.delete(node);
		if (this.#byNode.delete(node)) {
			this.#persist();
		}
	}

	#ensureLoaded(): void {
		if (this.#loaded) return;
		this.#loaded = true;
		if (!this.#storage) return;
		try {
			const raw = this.#storage.getItem(this.#storageKey);
			if (!raw) return;
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
			const entries = Object.entries(parsed as Record<string, unknown>);
			for (const [nodeId, rawBucket] of entries.slice(0, MAX_STORED_NODES)) {
				const cleanNode = sanitize(nodeId).trim();
				if (!cleanNode || !rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
				const rec = rawBucket as StoredNodeCommands;
				const agent = sanitizeSlashCommands(rec.agent);
				const conversation = sanitizeSlashCommands(rec.conversation);
				if (agent.length === 0 && conversation.length === 0) continue;
				this.#byNode.set(cleanNode, {
					...(agent.length > 0 ? { agent: Object.freeze(agent.map((c) => Object.freeze({ ...c }))) } : {}),
					...(conversation.length > 0 ? { conversation: Object.freeze(conversation.map((c) => Object.freeze({ ...c }))) } : {}),
					updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
				});
			}
		} catch {
			// Ignore malformed/unavailable storage gracefully.
		}
	}

	#persist(): void {
		if (!this.#storage) return;
		try {
			const serialized: Record<string, StoredNodeCommands> = {};
			for (const [nodeId, bucket] of this.#byNode) {
				serialized[nodeId] = {
					...(bucket.agent ? { agent: bucket.agent.map((c) => ({ ...c })) } : {}),
					...(bucket.conversation ? { conversation: bucket.conversation.map((c) => ({ ...c })) } : {}),
					updatedAt: bucket.updatedAt,
				};
			}
			this.#storage.setItem(this.#storageKey, JSON.stringify(serialized));
		} catch {
			// Quota exceeded or restricted storage context — in-memory cache still works.
		}
	}
}
