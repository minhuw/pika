/** Core type definitions for the subagent system. */

import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ServiceTierInput } from "./service-tier.js";
import type { LifetimeUsage } from "./usage.js";

export type { ServiceTierInput, ThinkingLevel };

export type SubagentType = string;
export const DEFAULT_AGENT_NAMES = ["recon", "worker", "analyst"] as const;
export const COUNCIL_AGENT_NAMES = ["council-caspar", "council-melchior", "council-balthasar"] as const;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type MemoryScope = "user" | "project" | "local";
/** `"off"` is an input/veto spelling collapsed to `undefined` by `resolveAgentInvocationConfig`. */
export type IsolationMode = "worktree" | "off";

export interface AgentConfig {
	name: string;
	displayName?: string;
	color?: string;
	description: string;
	builtinToolNames?: string[];
	/** Raw `ext:` selectors from `tools:`; presence flips extension tools to an allowlist. */
	extSelectors?: string[];
	/** Bare `mcp__` entries from `tools:` (exact names or `*` patterns). */
	mcpToolPatterns?: string[];
	disallowedTools?: string[];
	/** `true` = inherit all, `string[]` = allowlist, `false` = none. */
	extensions: true | string[] | false;
	excludeExtensions?: string[];
	/** `true` = inherit all, `string[]` = preload listed, `false` = none. */
	skills: true | string[] | false;
	model?: string;
	thinking?: ThinkingLevel;
	serviceTier?: ServiceTierInput;
	maxTurns?: number;
	persistSession?: boolean;
	outputTranscript?: boolean;
	sessionDir?: string;
	allowedSubagents?: "all" | string[];
	systemPrompt: string;
	promptMode: "replace" | "append";
	inheritContext?: boolean;
	runInBackground?: boolean;
	isolated?: boolean;
	memory?: MemoryScope;
	isolation?: IsolationMode;
	/** Spawn run that ends normally without any tool call fails as error (when active tools > 0). */
	requireToolUse?: boolean;
	/** `false` hides the type from model-facing paths; RPC and `/agents` still see it. */
	modelVisible?: boolean;
	/** Load bounded AGENTS.md/CLAUDE.md chain; in append mode, build child's own Pi prompt. */
	contextFiles?: boolean;
	isDefault?: boolean;
	enabled?: boolean;
	source?: "default" | "project" | "global" | "package";
	sourcePath?: string;
}

export type JoinMode = "async" | "group" | "smart";
export type WidgetMode = "all" | "background" | "off";
export type ViewerMarkdownMode = "off" | "assistant" | "all";
export type AgentMentionMode = "model" | "direct" | "off";

/** Evicted record stub retained so `@handle` can reopen its persisted session. */
export interface AgentTombstone {
	handle: string;
	alias?: string;
	id: string;
	type: SubagentType;
	description: string;
	sessionFile: string;
	completedAt: number;
	worktreeLost?: boolean;
}

export type MentionResolution = { kind: "live"; record: AgentRecord } | { kind: "tombstone"; entry: AgentTombstone };
export type Pool = "background" | "foreground";

export interface AgentRecord {
	id: string;
	executionId?: string;
	type: SubagentType;
	handle?: string;
	alias?: string;
	description: string;
	status: "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "error";
	result?: string;
	error?: string;
	owner?: string;
	rootActionId?: string;
	planId?: string;
	parentSessionId?: string;
	sessionId?: string;
	turnCount: number;
	maxTurns?: number;
	activeTools: string[];
	responseText: string;
	model?: string;
	thinking?: EffectiveThinkingLevel;
	serviceTier?: ServiceTierInput;
	toolUses: number;
	startedAt: number;
	completedAt?: number;
	session?: AgentSession;
	abortController?: AbortController;
	promise?: Promise<string>;
	/** True while an inline caller awaits `spawnAndWait` (bounded by `maxConcurrentForeground`). */
	blocking?: boolean;
	chargedPool?: Pool;
	detachParentAbort?: () => void;
	/** Resolves (never rejects) when a queued record leaves the queue. */
	startGate?: Promise<void>;
	groupId?: string;
	joinMode?: JoinMode;
	resultConsumed?: boolean;
	pendingSteers?: string[];
	worktree?: { path: string; branch: string; baseSha: string; workPath: string };
	worktreeResult?: { hasChanges: boolean; branch?: string; path?: string; error?: string };
	toolCallId?: string;
	parentToolCallId?: string;
	notifyParent?: boolean;
	retain?: boolean;
	runToolUses?: number;
	outputFile?: string;
	sessionFile?: string;
	contextPercent?: number;
	messageCount?: number;
	outputCleanup?: () => void;
	/** Lifetime usage including descendants (survives compaction). */
	lifetimeUsage: LifetimeUsage;
	/** This agent's own turns only (`lifetimeUsage` minus descendants). */
	ownUsage: LifetimeUsage;
	compactionCount: number;
	/** Tri-state: `true` = background, `false` = foreground inline, `undefined` = detached/RPC. */
	isBackground?: boolean;
	invocation?: AgentInvocation;
	depth?: number;
	structuredJson?: string;
	structuredRetried?: boolean;
	parentAgentId?: string;
	workflowId?: string;
	maxSubagentDepth?: number;
	rootSessionId?: string;
}

export type EffectiveThinkingLevel = ThinkingLevel | "off";

export interface AgentInvocation {
	modelName?: string;
	modelId?: string;
	thinking?: EffectiveThinkingLevel;
	requestedThinking?: EffectiveThinkingLevel;
	requestedModel?: string;
	serviceTier?: ServiceTierInput;
	maxTurns?: number;
	isolated?: boolean;
	inheritContext?: boolean;
	runInBackground?: boolean;
	isolation?: IsolationMode;
}

export interface NotificationDetails {
	id: string;
	executionId?: string;
	type: string;
	displayName: string;
	description: string;
	modelName?: string;
	identity?: string;
	invocationTags?: string[];
	status: string;
	toolUses: number;
	turnCount: number;
	maxTurns?: number;
	totalTokens: number;
	totalCost?: number;
	durationMs: number;
	outputFile?: string;
	error?: string;
	resultPreview: string;
	others?: NotificationDetails[];
}

export interface EnvInfo {
	isGitRepo: boolean;
	branch: string;
	platform: string;
}

export interface ScheduledSubagent {
	id: string;
	name: string;
	description: string;
	schedule: string;
	scheduleType: "cron" | "once" | "interval";
	intervalMs?: number;
	subagent_type: SubagentType;
	prompt: string;
	model?: string;
	thinking?: ThinkingLevel;
	service_tier?: ServiceTierInput;
	max_turns?: number;
	isolated?: boolean;
	isolation?: IsolationMode;
	enabled: boolean;
	createdAt: string;
	lastRun?: string;
	lastStatus?: "success" | "error" | "running";
	nextRun?: string;
	runCount: number;
}

export interface ScheduleStoreData {
	version: 1;
	jobs: ScheduledSubagent[];
}
