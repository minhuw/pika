/**
 * Canonical standalone Pika agent-module manifest & static typed factory resolver.
 *
 * - `AGENT_RUNTIME_MODULES` lists the 14 always-on runtime modules loaded by
 *   `agent-host` for coding Agents in order, with `./pika/index.ts` strictly
 *   last so payload capture runs last.
 * - `AGENT_CONVERSATION_MODULES` lists the 6 base runtime modules loaded for
 *   repo-less Conversations (`kind: "conversation"`), with `./pika/index.ts`
 *   strictly last. `resolveConversationManifest()` inserts `./agent-browser/index.ts`
 *   strictly before `./pika/index.ts` iff `tools?.browser === true`.
 * - `AGENT_BOT_MODULES` lists the 12 default runtime modules loaded for
 *   `propose-only` and `full-access` Bots (`kind: "bot"`), with `./bot/index.ts`
 *   ahead of orchestration/file modules and `./pika/index.ts` strictly last.
 *   `resolveBotManifest()` selects the lightweight read-only profile (no
 *   `orchestration`, `processes`, or `scratch`) for `permissionMode: "read-only"`
 *   and inserts optional `agent-browser` / `agent-desktop` strictly before
 *   `./pika/index.ts`.
 * - `AGENT_OPTIONAL_MODULES` lists opt-in runtime modules (currently `council`
 *   from `./orchestration/council.ts`) loaded only when explicitly enabled via
 *   `$PIKA_NODE_HOME/config.json` (`optionalModules`) or `PIKA_OPTIONAL_MODULES`,
 *   always inserted before `./pika/index.ts`.
 * - `createRuntimeExtensions`, `createConversationExtensions`, and
 *   `createBotExtensions` statically instantiate each module's typed
 *   `createModule(host: AgentHostContext): ExtensionFactory` with zero dynamic
 *   path loading and zero `Symbol.for` process globals.
 * - `AGENT_SKILL_DIRS` lists the 5 static prompt/skill-only module directories
 *   (no runtime entry point).
 */
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { createModule as createAgentBrowserModule } from "./agent-browser/index.ts";
import { createModule as createAgentDesktopModule } from "./agent-desktop/index.ts";
import { createModule as createAgentsMdModule } from "./agents-md/index.ts";
import { createModule as createBotModule } from "./bot/index.ts";
import { createModule as createFffModule } from "./fff/index.ts";
import { createModule as createGoalModule } from "./goal/index.ts";
import type { AgentHostContext, AgentModuleFactory } from "./host-context.ts";
import { createModule as createLanguageModule } from "./language/index.ts";
import { createModule as createMagpieProviderModule } from "./magpie-provider/index.ts";
import { createModule as createMoltModule } from "./molt/index.ts";
import { createModule as createCouncilModule } from "./orchestration/council.ts";
import { createModule as createOrchestrationModule } from "./orchestration/index.ts";
import { createModule as createPikaModule } from "./pika/index.ts";
import { createModule as createProcessesModule } from "./processes/index.ts";
import { createModule as createScratchModule } from "./scratch/index.ts";
import { createModule as createSessionNameModule } from "./session-name/index.ts";
import { createModule as createSpokesmanModule } from "./spokesman/index.ts";

export const AGENT_RUNTIME_MODULES = [
	"./magpie-provider/index.ts",
	"./goal/index.ts",
	"./molt/index.ts",
	"./language/index.ts",
	"./spokesman/index.ts",
	"./orchestration/index.ts",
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

export const AGENT_BOT_READ_ONLY_MODULES = [
	"./magpie-provider/index.ts",
	"./molt/index.ts",
	"./language/index.ts",
	"./spokesman/index.ts",
	"./bot/index.ts",
	"./session-name/index.ts",
	"./fff/index.ts",
	"./pika/index.ts",
] as const;

export const AGENT_BOT_MODULES = [
	"./magpie-provider/index.ts",
	"./molt/index.ts",
	"./language/index.ts",
	"./spokesman/index.ts",
	"./bot/index.ts",
	"./orchestration/index.ts",
	"./session-name/index.ts",
	"./agents-md/index.ts",
	"./fff/index.ts",
	"./scratch/index.ts",
	"./processes/index.ts",
	"./pika/index.ts",
] as const;

export const AGENT_MODULE_FACTORIES: Readonly<Record<string, AgentModuleFactory>> = {
	"./magpie-provider/index.ts": createMagpieProviderModule,
	"./goal/index.ts": createGoalModule,
	"./molt/index.ts": createMoltModule,
	"./language/index.ts": createLanguageModule,
	"./spokesman/index.ts": createSpokesmanModule,
	"./bot/index.ts": createBotModule,
	"./orchestration/index.ts": createOrchestrationModule,
	"./orchestration/council.ts": createCouncilModule,
	"./session-name/index.ts": createSessionNameModule,
	"./agent-browser/index.ts": createAgentBrowserModule,
	"./agent-desktop/index.ts": createAgentDesktopModule,
	"./agents-md/index.ts": createAgentsMdModule,
	"./fff/index.ts": createFffModule,
	"./scratch/index.ts": createScratchModule,
	"./processes/index.ts": createProcessesModule,
	"./pika/index.ts": createPikaModule,
};

export interface ConversationManifestTools {
	browser?: boolean;
	mcp?: boolean;
	memory?: boolean;
	web?: boolean;
}

export type BotManifestPermissionMode = "read-only" | "propose-only" | "full-access";

export interface BotManifestTools extends ConversationManifestTools {
	desktop?: boolean;
}

export interface ResolveBotManifestOptions {
	permissionMode?: BotManifestPermissionMode;
	tools?: BotManifestTools;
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

function moduleNameFromEntry(entry: string): string {
	return entry.replace(/^\.\//, "").replace(/\/index\.ts$/, "").replace(/\.ts$/, "");
}

/** Instantiates static typed module factories for the ordered manifest entries. */
export function createExtensionsForEntries(entries: readonly string[], host: AgentHostContext): InlineExtension[] {
	return entries.map((entry) => {
		const factory = AGENT_MODULE_FACTORIES[entry];
		if (!factory) {
			throw new Error(`Unknown agent module entry in manifest: ${entry}`);
		}
		return {
			name: moduleNameFromEntry(entry),
			factory: factory(host),
		};
	});
}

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

/** Statically creates ordered coding-agent `InlineExtension` factories bound to `host` (with `pika` strictly last). */
export function createRuntimeExtensions(
	host: AgentHostContext,
	enabledOptional: readonly string[] = [],
): {
	extensions: InlineExtension[];
	skills: string[];
	prompts: string[];
	enabledOptional: OptionalAgentModuleName[];
} {
	const resolved = resolveRuntimeManifest(enabledOptional);
	return {
		extensions: createExtensionsForEntries(resolved.runtimeModules, host),
		skills: resolved.skills,
		prompts: resolved.prompts,
		enabledOptional: resolved.enabledOptional,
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

/** Statically creates ordered conversation `InlineExtension` factories bound to `host` (with `pika` strictly last). */
export function createConversationExtensions(
	host: AgentHostContext,
	tools?: ConversationManifestTools,
): {
	extensions: InlineExtension[];
	skills: string[];
	prompts: string[];
} {
	const resolved = resolveConversationManifest(tools);
	return {
		extensions: createExtensionsForEntries(resolved.runtimeModules, host),
		skills: resolved.skills,
		prompts: resolved.prompts,
	};
}

/**
 * Resolves the effective runtime module, skill, and prompt entries for a Bot
 * session (`kind: "bot"`), always keeping `./pika/index.ts` strictly last:
 * - `read-only`: lightweight read/search/memory profile (no `orchestration`,
 *   `processes`, or `scratch`), optionally adding `./agent-browser/index.ts`.
 * - `propose-only` (default) and `full-access`: includes `orchestration`,
 *   `agents-md`, `fff`, `scratch`, `processes`, and `bot`, optionally adding
 *   `./agent-browser/index.ts` and `./agent-desktop/index.ts`.
 */
export function resolveBotManifest(options: ResolveBotManifestOptions = {}): {
	runtimeModules: string[];
	skills: string[];
	prompts: string[];
} {
	const mode: BotManifestPermissionMode = options.permissionMode ?? "propose-only";
	const includeBrowser = options.tools?.browser === true;
	const includeDesktop = mode !== "read-only" && options.tools?.desktop === true;

	const base = mode === "read-only" ? AGENT_BOT_READ_ONLY_MODULES : AGENT_BOT_MODULES;
	const coreWithoutPika = base.slice(0, -1);
	const pikaEntry = base.at(-1)!;
	const extras: string[] = [];
	const skills: string[] = mode === "read-only" ? [] : ["./orchestration/skills"];

	if (includeBrowser) {
		extras.push("./agent-browser/index.ts");
		skills.push("./agent-browser/skills");
	}
	if (includeDesktop) {
		extras.push("./agent-desktop/index.ts");
		skills.push("./agent-desktop/skills");
	}

	return {
		runtimeModules: [...coreWithoutPika, ...extras, pikaEntry],
		skills,
		prompts: [],
	};
}

/** Statically creates ordered bot `InlineExtension` factories bound to `host` (with `pika` strictly last). */
export function createBotExtensions(
	host: AgentHostContext,
	options: ResolveBotManifestOptions = {},
): {
	extensions: InlineExtension[];
	skills: string[];
	prompts: string[];
} {
	const resolved = resolveBotManifest(options);
	return {
		extensions: createExtensionsForEntries(resolved.runtimeModules, host),
		skills: resolved.skills,
		prompts: resolved.prompts,
	};
}
