import { Type } from "typebox";
import { errorMessage } from "./internal-helpers.js";
import { parseServiceTier } from "./service-tier.js";
import {
	type AgentConfig,
	type IsolationMode,
	type JoinMode,
	type ServiceTierInput,
	THINKING_LEVELS,
	type ThinkingLevel,
} from "./types.js";

/** Matches blank/whitespace-only filler strings emitted by models for omitted optional fields. */
const BLANK_STRING_SCHEMA = Type.String({ pattern: "^\\s*$" });

const VALID_THINKING_LEVELS = new Set<string>(THINKING_LEVELS);
const VALID_ISOLATION_MODES = new Set<string>(["off", "worktree"]);

const isolationParamShape = {
	isolation: Type.Optional(
		Type.Union([Type.Literal("off"), Type.Literal("worktree"), BLANK_STRING_SCHEMA], {
			description:
				'Isolation mode. Default "off". "off" runs the agent in the current checkout, the same as omitting the field. "worktree" creates a temporary git worktree so the agent works on an isolated copy of the repo (a copy cannot see uncommitted or staged changes in the main checkout).',
		}),
	),
};

export function thinkingParam(description: string) {
	return Type.Optional(
		Type.Union(
			[
				Type.Literal("off"),
				Type.Literal("minimal"),
				Type.Literal("low"),
				Type.Literal("medium"),
				Type.Literal("high"),
				Type.Literal("xhigh"),
				Type.Literal("max"),
				BLANK_STRING_SCHEMA,
			],
			{ description },
		),
	);
}

export function serviceTierParam(description: string) {
	return Type.Optional(
		Type.Union(
			[
				Type.Literal("fast"),
				Type.Literal("standard"),
				Type.Literal("priority"),
				Type.Literal("default"),
				Type.Literal("flex"),
				Type.Literal("auto"),
				BLANK_STRING_SCHEMA,
			],
			{ description },
		),
	);
}

export function maxTurnsParam(description?: string) {
	return Type.Optional(Type.Number({ ...(description ? { description } : {}), minimum: 0 }));
}

export function normalizeOptionalString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeOptionalPositiveLimit(value: unknown, fieldName = "max_turns"): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`Invalid ${fieldName}: expected a non-negative number.`);
	}
	if (value < 0) {
		throw new Error(`Invalid ${fieldName}: ${value}. Must be >= 0 (0 or omitted for unlimited).`);
	}
	return value === 0 ? undefined : value;
}

function normalizeOptionalEnum<T extends string>(
	value: unknown,
	fieldName: string,
	allowed: ReadonlySet<string>,
	allowedLabel: string,
): T | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error(`Invalid ${fieldName}: expected string, got ${typeof value}.`);
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	const normalized = trimmed.toLowerCase();
	if (!allowed.has(normalized)) {
		throw new Error(`Invalid ${fieldName}: "${trimmed}". Expected one of: ${allowedLabel}.`);
	}
	return normalized as T;
}

export function normalizeOptionalThinking(value: unknown): ThinkingLevel | undefined {
	return normalizeOptionalEnum<ThinkingLevel>(value, "thinking", VALID_THINKING_LEVELS, THINKING_LEVELS.join(", "));
}

export function normalizeOptionalServiceTier(value: unknown): ServiceTierInput | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") return parseServiceTier(value);
	const trimmed = value.trim();
	return trimmed.length === 0 ? undefined : parseServiceTier(trimmed);
}

export function normalizeOptionalIsolation(value: unknown): IsolationMode | undefined {
	return normalizeOptionalEnum<IsolationMode>(value, "isolation", VALID_ISOLATION_MODES, "off, worktree");
}

export interface RawAgentToolParams {
	prompt: string;
	description: string;
	subagent_type: string;
	name?: unknown;
	thinking?: unknown;
	service_tier?: unknown;
	max_turns?: unknown;
	run_in_background?: boolean;
	resume?: unknown;
	isolated?: boolean;
	inherit_context?: boolean;
	isolation?: unknown;
	schedule?: unknown;
}

export interface NormalizedAgentToolParams {
	prompt: string;
	description: string;
	subagent_type: string;
	name?: string;
	thinking?: ThinkingLevel;
	service_tier?: ServiceTierInput;
	max_turns?: number;
	run_in_background?: boolean;
	resume?: string;
	isolated?: boolean;
	inherit_context?: boolean;
	isolation?: IsolationMode;
	schedule?: string;
}

export type NormalizeAgentToolParamsResult = { ok: true; params: NormalizedAgentToolParams } | { ok: false; error: string };

export function normalizeAgentToolParams(raw: RawAgentToolParams): NormalizeAgentToolParamsResult {
	try {
		return {
			ok: true,
			params: {
				prompt: raw.prompt,
				description: raw.description,
				subagent_type: raw.subagent_type,
				name: normalizeOptionalString(raw.name),
				thinking: normalizeOptionalThinking(raw.thinking),
				service_tier: normalizeOptionalServiceTier(raw.service_tier),
				max_turns: normalizeOptionalPositiveLimit(raw.max_turns, "max_turns"),
				run_in_background: raw.run_in_background,
				resume: normalizeOptionalString(raw.resume),
				isolated: raw.isolated,
				inherit_context: raw.inherit_context,
				isolation: normalizeOptionalIsolation(raw.isolation),
				schedule: normalizeOptionalString(raw.schedule),
			},
		};
	} catch (err) {
		return { ok: false, error: errorMessage(err) };
	}
}

export function isolationParam(enabled: boolean): Partial<typeof isolationParamShape> {
	return enabled ? isolationParamShape : {};
}

export const MODEL_SELECTION_GUIDANCE =
	"Select an existing agent type; its configured model is authoritative, otherwise inherit the current parent model. Model overrides are unavailable.";

export const MODEL_OVERRIDE_ERROR =
	"Model overrides are unavailable. Remove the model field and select an existing agent type (subagent_type or agentType); configure its model in the agent definition, or inherit the current parent model.";

interface AgentInvocationParams {
	model?: string;
	thinking?: string;
	service_tier?: string;
	max_turns?: number;
	run_in_background?: boolean;
	inherit_context?: boolean;
	isolated?: boolean;
	isolation?: unknown;
}

interface ResolveOptions {
	worktreeAllowed?: boolean;
	defaultRunInBackground?: boolean;
}

export function resolveAgentInvocationConfig(
	agentConfig: AgentConfig | undefined,
	params: AgentInvocationParams,
	opts?: ResolveOptions,
): {
	modelInput?: string;
	modelFromParams: boolean;
	thinking?: ThinkingLevel;
	serviceTier?: ServiceTierInput;
	serviceTierFromParams: boolean;
	maxTurns?: number;
	inheritContext: boolean;
	runInBackground: boolean;
	isolated: boolean;
	isolation?: IsolationMode;
	overridden?: { thinking?: ThinkingLevel; model?: string };
} {
	const paramModel = normalizeOptionalString(params.model);
	const paramThinking = normalizeOptionalString(params.thinking) as ThinkingLevel | undefined;
	const paramServiceTier = normalizeOptionalString(params.service_tier) as ServiceTierInput | undefined;
	const paramMaxTurns = params.max_turns === 0 ? undefined : params.max_turns;
	const paramIsolation = normalizeOptionalString(params.isolation);

	// Precedence before collapsing `"off"` so frontmatter `"off"` vetoes caller `"worktree"`.
	const requested = agentConfig?.isolation ?? paramIsolation;
	const isolation = requested === "worktree" && opts?.worktreeAllowed !== false ? "worktree" : undefined;

	const configThinking = normalizeOptionalString(agentConfig?.thinking) as ThinkingLevel | undefined;
	const configModel = normalizeOptionalString(agentConfig?.model);

	const overriddenThinking =
		configThinking != null && paramThinking != null && configThinking !== paramThinking ? paramThinking : undefined;
	const overriddenModel = configModel != null && paramModel != null && configModel !== paramModel ? paramModel : undefined;

	return {
		modelInput: configModel ?? paramModel,
		modelFromParams: configModel == null && paramModel != null,
		thinking: (configThinking ?? paramThinking) as ThinkingLevel | undefined,
		serviceTier: (agentConfig?.serviceTier ?? paramServiceTier) as ServiceTierInput | undefined,
		serviceTierFromParams: agentConfig?.serviceTier == null && paramServiceTier != null,
		maxTurns: agentConfig?.maxTurns ?? paramMaxTurns,
		inheritContext: agentConfig?.inheritContext ?? params.inherit_context ?? false,
		runInBackground: agentConfig?.runInBackground ?? params.run_in_background ?? opts?.defaultRunInBackground ?? false,
		isolated: agentConfig?.isolated ?? params.isolated ?? false,
		isolation,
		overridden: overriddenThinking || overriddenModel ? { thinking: overriddenThinking, model: overriddenModel } : undefined,
	};
}

export function resolveJoinMode(defaultJoinMode: JoinMode, runInBackground: boolean): JoinMode | undefined {
	return runInBackground ? defaultJoinMode : undefined;
}
