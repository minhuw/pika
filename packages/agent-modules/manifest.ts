/**
 * Canonical standalone Pika agent-module manifest.
 *
 * - `AGENT_RUNTIME_MODULES` lists the 15 always-on runtime modules loaded by
 *   Pi/agent-host for coding Agents in order, with `./pika/index.ts` strictly
 *   last so payload capture runs last.
 * - `AGENT_CONVERSATION_MODULES` lists the 6 base runtime modules loaded for
 *   repo-less Conversations (`kind: "conversation"`), with `./pika/index.ts`
 *   strictly last. `resolveConversationManifest()` inserts `./agent-browser/index.ts`
 *   strictly before `./pika/index.ts` iff `tools?.browser === true`.
 * - `AGENT_OPTIONAL_MODULES` lists opt-in runtime modules (currently `council`
 *   from `./orchestration/council.ts`) loaded only when explicitly enabled via
 *   `$PIKA_NODE_HOME/config.json` (`optionalModules`) or `PIKA_OPTIONAL_MODULES`,
 *   always inserted before `./pika/index.ts`.
 * - `AGENT_SKILL_DIRS` lists the 5 static prompt/skill-only module directories
 *   (no runtime entry point).
 */
export const AGENT_RUNTIME_MODULES = [
	"./magpie-provider/index.ts",
	"./goal/index.ts",
	"./molt/index.ts",
	"./language/index.ts",
	"./spokesman/index.ts",
	"./orchestration/index.ts",
	"./selfdrive/index.ts",
	"./session-name/index.ts",
	"./agent-browser/index.ts",
	"./agent-desktop/index.ts",
	"./agents-md/index.ts",
	"./fff/index.ts",
	"./scratch/index.ts",
	"./processes/index.ts",
	"./pika/index.ts",
] as const;

export const AGENT_CONVERSATION_MODULES = [
	"./magpie-provider/index.ts",
	"./molt/index.ts",
	"./language/index.ts",
	"./spokesman/index.ts",
	"./session-name/index.ts",
	"./pika/index.ts",
] as const;

export interface ConversationManifestTools {
	browser?: boolean;
	mcp?: boolean;
	memory?: boolean;
	web?: boolean;
}

export interface OptionalAgentModule {
	readonly entry: string;
	readonly skills?: readonly string[];
	readonly prompts?: readonly string[];
}

export const AGENT_OPTIONAL_MODULES = {
	council: {
		entry: "./orchestration/council.ts",
	},
} as const satisfies Record<string, OptionalAgentModule>;

export type OptionalAgentModuleName = keyof typeof AGENT_OPTIONAL_MODULES;

export const AGENT_SKILL_DIRS = [
	"./commit/prompts",
	"./continue-session/prompts",
	"./recap/prompts",
	"./quality/prompts",
	"./writer/prompts",
] as const;

export const AGENT_SKILLS = [
	"./orchestration/skills",
	"./agent-browser/skills",
	"./agent-desktop/skills",
] as const;

export const AGENT_PROMPTS = [
	"./commit/prompts/commit.md",
	"./continue-session/prompts/continue-session.md",
	"./recap/prompts/recap.md",
	"./quality/prompts/simplify.md",
	"./quality/prompts/review.md",
	"./quality/prompts/verify.md",
	"./quality/prompts/deslop.md",
	"./writer/prompts/conference-reviewer.md",
	"./writer/prompts/evaluate.md",
	"./writer/prompts/grammar-checker.md",
	"./writer/prompts/paper-validator.md",
	"./writer/prompts/polish.md",
	"./writer/prompts/selection.md",
	"./writer/prompts/summary.md",
	"./writer/prompts/validation.md",
	"./agents-md/prompts/agents-md.md",
] as const;

/**
 * Resolves the effective runtime module, skill, and prompt entries for a session,
 * inserting any enabled opt-in modules strictly before `./pika/index.ts`.
 */
export function resolveRuntimeManifest(enabledOptional: readonly string[] = []): {
	runtimeModules: string[];
	skills: string[];
	prompts: string[];
	enabledOptional: OptionalAgentModuleName[];
} {
	const coreWithoutPika = AGENT_RUNTIME_MODULES.slice(0, -1);
	const pikaEntry = AGENT_RUNTIME_MODULES.at(-1)!;
	const seen = new Set<string>();
	const resolvedOptional: OptionalAgentModuleName[] = [];
	const extraEntries: string[] = [];
	const extraSkills: string[] = [];
	const extraPrompts: string[] = [];

	for (const rawName of enabledOptional) {
		const name = rawName.trim();
		if (!name || seen.has(name)) continue;
		if (!Object.prototype.hasOwnProperty.call(AGENT_OPTIONAL_MODULES, name)) continue;
		const key = name as OptionalAgentModuleName;
		seen.add(key);
		resolvedOptional.push(key);
		const spec: OptionalAgentModule = AGENT_OPTIONAL_MODULES[key];
		extraEntries.push(spec.entry);
		if (spec.skills) extraSkills.push(...spec.skills);
		if (spec.prompts) extraPrompts.push(...spec.prompts);
	}

	return {
		runtimeModules: [...coreWithoutPika, ...extraEntries, pikaEntry],
		skills: [...AGENT_SKILLS, ...extraSkills],
		prompts: [...AGENT_PROMPTS, ...extraPrompts],
		enabledOptional: resolvedOptional,
	};
}

/**
 * Resolves the effective runtime module, skill, and prompt entries for a
 * repo-less Conversation (`kind: "conversation"`), inserting `./agent-browser/index.ts`
 * strictly before `./pika/index.ts` iff `tools?.browser === true`.
 */
export function resolveConversationManifest(tools?: ConversationManifestTools): {
	runtimeModules: string[];
	skills: string[];
	prompts: string[];
} {
	const coreWithoutPika = AGENT_CONVERSATION_MODULES.slice(0, -1);
	const pikaEntry = AGENT_CONVERSATION_MODULES.at(-1)!;
	const includeBrowser = tools?.browser === true;
	return {
		runtimeModules: includeBrowser
			? [...coreWithoutPika, "./agent-browser/index.ts", pikaEntry]
			: [...coreWithoutPika, pikaEntry],
		skills: includeBrowser ? ["./agent-browser/skills"] : [],
		prompts: [],
	};
}
