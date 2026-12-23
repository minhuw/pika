/**
 * Unit and integration tests for live Agent View HUD telemetry aggregation, per-tool `durationMs`,
 * throttled telemetry broadcasting, best-effort Relay chatroom summaries, and `serviceTier` support.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	isAgentInfo,
	isAgentTelemetrySnapshot,
	utf8Length,
	type AgentContextDetailsResult,
	type AgentInfo,
	type AgentTelemetrySnapshot,
} from "@pika/protocol/protocol";
import { projectSessionEvent } from "../src/agent-host.ts";
import {
	AgentTelemetryTracker,
	estimateSessionContextComposition,
	extractBranchContextDetails,
	extractSessionContextDetails,
	forwardServiceTierToSession,
	installServiceTierWrapper,
	MAX_SPARKLINE_SAMPLES,
	MAX_TELEMETRY_TURNS,
	MAX_TOOL_HOTSPOTS,
	modelSupportsServiceTier,
	serviceTierToProviderValue,
	summarizeToolArgs,
	TelemetryBroadcaster,
	type ModelCostLike,
	type ServiceTierSessionLike,
} from "../src/agent-telemetry.ts";
import type { ModelsManagerOptions } from "../src/models.ts";
import { NODE_DB_SCHEMA_VERSION, openNodeDb } from "../src/node-db.ts";
import { RelayChatroomTracker } from "../src/relay.ts";
import {
	createDaemonTestEnv,
	readSessionRows,
	REAL_AGENT_WORKER as REAL_WORKER,
	seedSessionRows,
	tempHome,
	tempWorkspace,
	writeJsonl,
	type DaemonTestEnv,
} from "./support.ts";

const activeEnvs: DaemonTestEnv[] = [];

afterEach(async () => {
	while (activeEnvs.length > 0) await activeEnvs.pop()!.cleanup();
});

function createEnv(
	options: {
		workerPath?: string;
		injectFauxProvider?: boolean;
		skipAgentModules?: boolean;
		idleHibernateMs?: number;
		telemetryThrottleMs?: number;
		home?: ReturnType<typeof tempHome>;
		workspace?: ReturnType<typeof tempWorkspace>;
		modelsOptions?: Partial<ModelsManagerOptions>;
		beforeDaemon?: (home: ReturnType<typeof tempHome>, workspace: ReturnType<typeof tempWorkspace>) => void;
	} = {},
): DaemonTestEnv {
	const { home, workspace, modelsOptions, beforeDaemon, ...agentOptions } = options;
	const env = createDaemonTestEnv({
		...(home ? { home } : {}),
		...(workspace ? { workspace } : {}),
		server: { url: "https://pika.example", credential: `pkn_${"b".repeat(43)}` },
		...(beforeDaemon ? { beforeDaemon } : {}),
		...(modelsOptions ? { modelsOptions } : {}),
		agentOptions,
		fpChar: "c",
	});
	activeEnvs.push(env);
	return env;
}

describe("AgentTelemetryTracker live HUD aggregation", () => {
	it("computes TTFT, live tok/s, rolling sparkline (max 12), usage, cache savings, context breakdown, and waterfall turns", () => {
		let now = 1_000;
		const modelCost: ModelCostLike = {
			input: 5.0, // $5 / 1M input
			output: 25.0, // $25 / 1M output
			cacheRead: 0.5, // $0.50 / 1M cache read ($4.50 saved per 1M!)
			cacheWrite: 6.25, // $6.25 / 1M cache write
		};
		let ctxTokens = 56_000;
		let composition:
			| {
					systemPrompt: number;
					toolDefinitions: number;
					userMessages: number;
					assistantText: number;
					toolCalls: number;
					toolResults: number;
					thinking: number;
			  }
			| undefined = {
			systemPrompt: 5_000,
			toolDefinitions: 3_000,
			userMessages: 10_000,
			assistantText: 4_000,
			toolCalls: 4_000,
			toolResults: 29_000,
			thinking: 1_000,
		};

		const tracker = new AgentTelemetryTracker({
			now: () => now,
			sparklineIntervalMs: 100,
			modelCostProvider: () => modelCost,
			contextProvider: () => ({
				contextUsage: { tokens: ctxTokens, contextWindow: 200_000, percent: Math.round((ctxTokens / 200_000) * 100) },
				contextWindow: 200_000,
				...(composition ? { composition } : {}),
			}),
		});

		// Before any context tokens or turns exist, snapshot is undefined.
		ctxTokens = 0;
		expect(tracker.snapshot()).toBeUndefined();
		ctxTokens = 56_000;

		// Turn 1 starts at t=1000
		tracker.onEvent({ type: "turn_start" });
		// First thinking token arrives at t=1450 -> TTFT = 450ms
		now = 1_450;
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
		now = 1_950;
		// 200 chars = ~50 tokens over 500ms -> 100 tok/s
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "a".repeat(200) },
		});
		const liveMid = tracker.snapshot()!;
		expect(isAgentTelemetrySnapshot(liveMid)).toBe(true);
		expect(liveMid.ttftMs).toBe(450);
		expect(liveMid.tokensPerSec).toBe(100);
		expect(liveMid.sparkline).toEqual([100]);
		expect(liveMid.turns).toHaveLength(1);
		expect(liveMid.turns![0]!.ttftMs).toBe(450);

		// End thinking at t=2450 (thinkingMs = 1000), stream text from 2450..3450 (outputMs = 1000)
		now = 2_450;
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } });
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 1 } });
		now = 2_950;
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "b".repeat(160) },
		});
		now = 3_450;
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "c".repeat(160) },
		});
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1 } });

		// Two parallel tool calls overlapping [3500..4100] and [3600..3900] -> wall toolMs = 600, total tool duration = 900
		now = 3_500;
		tracker.onEvent({
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "bash",
			args: { command: "pnpm test" },
		});
		now = 3_600;
		tracker.onEvent({
			type: "tool_execution_start",
			toolCallId: "tc-2",
			toolName: "read",
			args: { path: "packages/protocol/src/protocol.ts" },
		});
		now = 3_900;
		const end2 = tracker.onEvent({
			type: "tool_execution_end",
			toolCallId: "tc-2",
			toolName: "read",
			isError: false,
		});
		expect(end2.durationMs).toBe(300);

		now = 4_100;
		const end1 = tracker.onEvent({
			type: "tool_execution_end",
			toolCallId: "tc-1",
			toolName: "bash",
			isError: true,
		});
		expect(end1.durationMs).toBe(600);

		// Authoritative usage delivered at message_end AND echoed at turn_end -> must NEVER double-count!
		const assistantMsg = {
			role: "assistant",
			content: [{ type: "thinking", thinking: "a".repeat(200) }, { type: "text", text: "b".repeat(320) }],
			usage: {
				input: 4_000,
				output: 240, // includes 100 reasoning tokens -> 100 thinking + 140 output
				reasoning: 100,
				cacheRead: 40_000,
				cacheWrite: 2_000,
				totalTokens: 46_240,
				cost: {
					input: 0.02,
					output: 0.006,
					cacheRead: 0.02,
					cacheWrite: 0.0125,
					total: 0.0585,
				},
			},
		};
		tracker.onEvent({ type: "message_end", message: assistantMsg });
		tracker.onEvent({ type: "turn_end", message: assistantMsg });
		tracker.onEvent({ type: "agent_end", messages: [assistantMsg] });

		const snap = tracker.snapshot()!;
		expect(isAgentTelemetrySnapshot(snap)).toBe(true);
		expect(snap.ttftMs).toBe(450);
		// Finalized turn: 240 generated tokens over (1000 + 1000)ms = 120 tok/s
		expect(snap.tokensPerSec).toBe(120);
		expect(snap.usage).toEqual({
			input: 4_000,
			output: 140,
			thinking: 100,
			cacheRead: 40_000,
			cacheWrite: 2_000,
			totalTokens: 46_240,
			costUsd: 0.0585,
			// 40k cacheRead * ($5 - $0.50)/1M = $0.18 saved!
			cacheSavedUsd: 0.18,
		});
		// Context breakdown sums exactly to ctxTokens (56_000) across the 7 canonical semantic buckets.
		expect(snap.contextBreakdown).toEqual({
			window: 200_000,
			systemPrompt: 5_000,
			toolDefinitions: 3_000,
			userMessages: 10_000,
			assistantText: 4_000,
			toolCalls: 4_000,
			toolResults: 29_000,
			thinking: 1_000,
		});
		const bd = snap.contextBreakdown!;
		expect(
			bd.systemPrompt + bd.toolDefinitions + bd.userMessages + bd.assistantText + bd.toolCalls + bd.toolResults + bd.thinking,
		).toBe(ctxTokens);

		// When semantic composition is unavailable, contextBreakdown is omitted cleanly (no legacy fallback).
		const savedComp = composition;
		composition = undefined;
		expect(tracker.snapshot()?.contextBreakdown).toBeUndefined();
		composition = savedComp;

		// Waterfall turn entry has exact timings, zero middle-dots, and tool count.
		expect(snap.turns).toHaveLength(1);
		expect(snap.turns![0]).toMatchObject({
			id: "turn-1",
			turnIndex: 1,
			ttftMs: 450,
			thinkingMs: 1_000,
			outputMs: 1_000,
			toolMs: 600, // parallel wall-clock time!
			tokensPerSec: 120,
			thinkingTokens: 100,
			outputTokens: 140,
			toolCount: 2,
			costUsd: 0.0585,
		});
		expect(snap.turns![0]!.detail).not.toContain("·");

		// Tool stats reflect both calls, error count, sorted byTool, and hotspots.
		expect(snap.toolStats).toEqual({
			totalCalls: 2,
			errorCount: 1,
			totalDurationMs: 900,
			byTool: [
				{ name: "bash", calls: 1, errors: 1, totalMs: 600 },
				{ name: "read", calls: 1, errors: 0, totalMs: 300 },
			],
			hotspots: [
				{ callId: "tc-1", name: "bash", summary: "pnpm test", durationMs: 600, isError: true },
				{ callId: "tc-2", name: "read", summary: "packages/protocol/src/protocol.ts", durationMs: 300 },
			],
		});

		// Turn 2 streaming in-flight (while ctxTokens is still Turn 1's settled 56_000):
		// settled prompt categories stay anchored (zero shrinkage) while in-flight thinking/assistantText grow cleanly.
		now = 5_000;
		tracker.onEvent({ type: "turn_start" });
		now = 5_300;
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "t".repeat(2_000) }, // 500 tok
		});
		const turn2MidA = tracker.snapshot()!.contextBreakdown!;
		expect(turn2MidA).toEqual({
			window: 200_000,
			systemPrompt: 5_000,
			toolDefinitions: 3_000,
			userMessages: 10_000,
			assistantText: 4_000,
			toolCalls: 4_000,
			toolResults: 29_000,
			thinking: 1_500, // settled 1_000 + in-flight 500
		});

		now = 5_800;
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "t".repeat(2_800) }, // +700 => 1200 tok
		});
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "o".repeat(1_600) }, // 400 tok
		});
		const turn2MidB = tracker.snapshot()!.contextBreakdown!;
		expect(turn2MidB).toEqual({
			window: 200_000,
			systemPrompt: 5_000, // zero shrinkage
			toolDefinitions: 3_000, // zero shrinkage
			userMessages: 10_000, // zero shrinkage
			assistantText: 4_400, // settled 4_000 + in-flight 400
			toolCalls: 4_000,
			toolResults: 29_000,
			thinking: 2_200, // settled 1_000 + in-flight 1_200
		});

		// Turn 2 settles with updated context usage -> breakdown reflects authoritative Turn 2 total (59_000).
		ctxTokens = 59_000;
		tracker.onEvent({
			type: "turn_end",
			message: {
				role: "assistant",
				usage: {
					input: 9_400,
					output: 1_600,
					reasoning: 1_200,
					cacheRead: 48_000,
					cacheWrite: 0,
					totalTokens: 59_000,
				},
			},
		});
		const turn2Settled = tracker.snapshot()!.contextBreakdown!;
		expect(turn2Settled.window).toBe(200_000);
		expect(
			turn2Settled.systemPrompt +
				turn2Settled.toolDefinitions +
				turn2Settled.userMessages +
				turn2Settled.assistantText +
				turn2Settled.toolCalls +
				turn2Settled.toolResults +
				turn2Settled.thinking,
		).toBe(59_000);
	});

	it("caps sparkline at 12 samples, turns at 16 most recent, and hotspots at top 6 slowest calls", () => {
		let now = 0;
		const tracker = new AgentTelemetryTracker({ now: () => now, sparklineIntervalMs: 50 });

		// Run 20 turns with 1 tool call each (durations 100..2000ms)
		for (let i = 1; i <= 20; i++) {
			now += 100;
			tracker.onEvent({ type: "turn_start" });
			now += 100;
			tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
			now += 500;
			tracker.onEvent({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x".repeat(40 * i) },
			});
			tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0 } });
			tracker.onEvent({
				type: "tool_execution_start",
				toolCallId: `tc-${i}`,
				toolName: i % 2 === 0 ? "bash" : "read",
				args: i % 2 === 0 ? { command: `cmd-${i}` } : { path: `file-${i}.ts` },
			});
			now += i * 100;
			tracker.onEvent({
				type: "tool_execution_end",
				toolCallId: `tc-${i}`,
				toolName: i % 2 === 0 ? "bash" : "read",
				isError: i === 18,
				durationMs: i * 100,
			});
			tracker.onEvent({
				type: "turn_end",
				message: {
					role: "assistant",
					usage: { input: 100, output: 10 * i, cacheRead: 0, cacheWrite: 0, totalTokens: 100 + 10 * i },
				},
			});
		}

		const snap = tracker.snapshot()!;
		expect(isAgentTelemetrySnapshot(snap)).toBe(true);
		expect(snap.sparkline!.length).toBe(MAX_SPARKLINE_SAMPLES);
		expect(snap.turns!.length).toBe(MAX_TELEMETRY_TURNS);
		expect(snap.turns![0]!.turnIndex).toBe(5); // 20 - 16 + 1
		expect(snap.turns!.at(-1)!.turnIndex).toBe(20);
		expect(snap.toolStats!.totalCalls).toBe(20);
		expect(snap.toolStats!.errorCount).toBe(1);
		expect(snap.toolStats!.hotspots).toHaveLength(MAX_TOOL_HOTSPOTS);
		expect(snap.toolStats!.hotspots.map((h) => h.durationMs)).toEqual([2000, 1900, 1800, 1700, 1600, 1500]);
		expect(snap.toolStats!.hotspots[2]).toMatchObject({ callId: "tc-18", isError: true });
	});

	it("avoids 1500/7000 tok/s TCP burst spikes, post-pause 1 tok/s collapses, and buffered-flush artifacts", () => {
		let now = 1_000;
		const tracker = new AgentTelemetryTracker({ now: () => now, sparklineIntervalMs: 250 });

		// 1. Initial coalesced TCP burst (multiple chunks arriving 1-2ms apart right after first token)
		tracker.onEvent({ type: "turn_start" });
		now = 2_000;
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
		now = 2_001;
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "a".repeat(28) } }); // 7 tok
		now = 2_002;
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "b".repeat(28) } }); // 7 tok
		// Under 250ms minimum window -> must NOT emit 7000 tok/s spike!
		expect(tracker.snapshot()?.tokensPerSec).toBeUndefined();

		// 2. Steady ~80 tok/s streaming for 4 seconds (32 chars = 8 tok every 100ms)
		for (let step = 1; step <= 40; step++) {
			now = 2_000 + step * 100;
			tracker.onEvent({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "x".repeat(32) },
			});
		}
		const steady = tracker.snapshot()!;
		expect(steady.tokensPerSec).toBeGreaterThanOrEqual(70);
		expect(steady.tokensPerSec).toBeLessThanOrEqual(95);

		// 3. Long 2.6s stall (evicts entire 2s window), then 1-token chunk followed 1ms later by 7-token burst:
		// Must NOT drop to 1 tok/s on the first chunk and must NOT explode to 7000 tok/s on the 1ms-later chunk!
		now += 2_600;
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "abcd" }, // 1 tok
		});
		const afterStall1 = tracker.snapshot()!.tokensPerSec!;
		expect(afterStall1).toBeGreaterThan(2);
		expect(afterStall1).toBeLessThan(120);

		now += 1;
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "z".repeat(28) }, // 7 tok in 1ms
		});
		const afterStallBurst = tracker.snapshot()!.tokensPerSec!;
		expect(afterStallBurst).toBeGreaterThan(2);
		expect(afterStallBurst).toBeLessThan(120);

		// Resumed steady streaming after stall continues tracking ~80 tok/s smoothly
		for (let step = 1; step <= 10; step++) {
			now += 100;
			tracker.onEvent({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "r".repeat(32) },
			});
		}
		const afterResume = tracker.snapshot()!.tokensPerSec!;
		expect(afterResume).toBeGreaterThanOrEqual(65);
		expect(afterResume).toBeLessThanOrEqual(105);

		// End Turn 1 cleanly
		tracker.onEvent({ type: "turn_end" });

		// 4. Buffered/non-streaming gateway flush: 2000ms TTFT, then 200 tokens dumped in 2ms
		now += 500;
		tracker.onEvent({ type: "turn_start" });
		now += 2_000; // TTFT = 2000ms
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
		now += 2;
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "w".repeat(800) },
		});
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0 } });
		tracker.onEvent({
			type: "message_end",
			message: {
				role: "assistant",
				usage: { input: 500, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 700 },
			},
		});
		const bufferedSnap = tracker.snapshot()!;
		// Must fall back to request wall time (~200 tokens / 2.002s ~= 100 tok/s), NOT 100,000 tok/s!
		expect(bufferedSnap.tokensPerSec).toBeGreaterThanOrEqual(80);
		expect(bufferedSnap.tokensPerSec).toBeLessThanOrEqual(120);
	});

	it("estimates Magpie-style semantic context composition (systemPrompt, toolDefinitions, user, assistant, toolCalls, toolResults, thinking) and normalizes exactly to authoritative total", () => {
		const fakeSession = {
			systemPrompt: "S".repeat(4_000), // ~1000 tok
			agent: {
				state: {
					tools: [
						{
							name: "bash",
							description: "Run shell commands in the repository",
							parameters: { type: "object", properties: { command: { type: "string", description: "D".repeat(1_200) } } },
						},
						{
							name: "read",
							description: "Read a file from disk",
							parameters: { type: "object", properties: { path: { type: "string", description: "P".repeat(1_200) } } },
						},
					],
					messages: [
						{ role: "user", content: [{ type: "text", text: "U".repeat(2_000) }] }, // ~500 tok
						{
							role: "assistant",
							content: [
								{ type: "thinking", thinking: "T".repeat(1_600) }, // ~400 tok
								{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "A".repeat(800) } }, // ~200 tok
								{ type: "text", text: "R".repeat(1_200) }, // ~300 tok
							],
						},
						{
							role: "toolResult",
							toolCallId: "tc-1",
							content: [{ type: "text", text: "F".repeat(16_000) }], // ~4000 tok
						},
					],
				},
			},
		};

		const raw = estimateSessionContextComposition(fakeSession)!;
		expect(raw).toBeDefined();
		expect(raw.systemPrompt).toBe(1_000);
		expect(raw.toolDefinitions).toBeGreaterThan(500);
		expect(raw.userMessages).toBe(500);
		expect(raw.thinking).toBe(400);
		expect(raw.toolCalls).toBeGreaterThan(180);
		expect(raw.assistantText).toBe(300);
		expect(raw.toolResults).toBe(4_000);

		const authoritativeTokens = 10_000;
		const tracker = new AgentTelemetryTracker({
			contextProvider: () => ({
				contextUsage: { tokens: authoritativeTokens, contextWindow: 200_000, percent: 5 },
				contextWindow: 200_000,
				composition: raw,
			}),
		});

		const snap = tracker.snapshot()!;
		expect(isAgentTelemetrySnapshot(snap)).toBe(true);
		const bd = snap.contextBreakdown!;
		expect(bd.systemPrompt).toBeGreaterThan(0);
		expect(bd.toolDefinitions).toBeGreaterThan(0);
		expect(bd.userMessages).toBeGreaterThan(0);
		expect(bd.assistantText).toBeGreaterThan(0);
		expect(bd.toolCalls).toBeGreaterThan(0);
		expect(bd.toolResults).toBeGreaterThan(bd.systemPrompt);
		expect(bd.thinking).toBeGreaterThan(0);

		// All 7 semantic buckets sum EXACTLY to authoritative context usage
		const semanticSum =
			bd.systemPrompt + bd.toolDefinitions + bd.userMessages + bd.assistantText + bd.toolCalls + bd.toolResults + bd.thinking;
		expect(semanticSum).toBe(authoritativeTokens);
	});

	it("tracks Relay chatrooms on daemon RelayChatroomTracker (rooms list, incoming unread, send/read clear, representative) and omits when empty", () => {
		let now = 5_000;
		const tracker = new RelayChatroomTracker(() => now);

		// Empty by default -> undefined chatrooms.
		expect(tracker.snapshot("sess-self")).toBeUndefined();

		// HTTP GET /api/node/relay/rooms response
		const changed1 = tracker.ingestHttpReply("sess-self", "/api/node/relay/rooms", {
			items: [
				{
					name: "release-prep",
					representative: "sess-self",
					members: [{ sessionId: "sess-self" }, { sessionId: "sess-2" }, { sessionId: "sess-3" }],
					lastMessage: {
						from: { kind: "session", sessionId: "sess-2", name: "Builder" },
						text: "Green build on main",
						at: 4_800,
					},
				},
				{
					// Not a member -> ignored
					name: "unrelated-room",
					members: [{ sessionId: "sess-other" }],
				},
			],
		});
		expect(changed1).toBe(true);
		expect(tracker.snapshot("sess-self")).toEqual([
			{
				room: "release-prep",
				unread: 0,
				peerCount: 3,
				lastSender: "Builder",
				lastPreview: "Green build on main",
				lastAt: 4_800,
				isRep: true,
			},
		]);

		// Inbound room message increments unread and updates preview
		now = 5_500;
		tracker.ingestFrame(
			"sess-self",
			{
				type: "message",
				room: "#release-prep",
				from: { kind: "session", sessionId: "sess-3", name: "QA" },
				text: "Verified \x1b[31mdiff\x1b[0m cleanly",
				sentAt: 5_500,
			},
			"in",
		);
		expect(tracker.snapshot("sess-self")?.[0]).toMatchObject({
			room: "release-prep",
			unread: 1,
			lastSender: "QA",
			lastPreview: "Verified diff cleanly",
			lastAt: 5_500,
		});

		// Outbound send clears unread
		now = 6_000;
		tracker.ingestFrame("sess-self", { type: "send", room: "release-prep", text: "Merging now" }, "out");
		expect(tracker.snapshot("sess-self")?.[0]).toMatchObject({
			room: "release-prep",
			unread: 0,
			lastSender: "you",
			lastPreview: "Merging now",
			lastAt: 6_000,
		});

		// Representative change frame updates isRep
		tracker.ingestFrame("sess-self", { type: "room", room: "release-prep", representative: "sess-2" }, "in");
		expect(tracker.snapshot("sess-self")?.[0]?.isRep).toBe(false);

		// Session delete clears state cleanly
		tracker.clearSession("sess-self");
		expect(tracker.snapshot("sess-self")).toBeUndefined();
	});

	it("attaches durationMs onto projected tool_execution_end events and summarizes tool args cleanly", () => {
		const projectedComputed = projectSessionEvent(
			"a1",
			{
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "bash",
				result: { content: [] },
				isError: false,
			} as never,
			{ durationMs: 247.6 },
		);
		expect(projectedComputed).toMatchObject({
			type: "tool_execution_end",
			agentId: "a1",
			toolCallId: "tc-1",
			durationMs: 248,
		});

		const projectedNative = projectSessionEvent("a1", {
			type: "tool_execution_end",
			toolCallId: "tc-2",
			toolName: "read",
			result: { content: [] },
			isError: false,
			durationMs: 19,
		} as never);
		expect(projectedNative).toMatchObject({ durationMs: 19 });

		expect(summarizeToolArgs("bash", { command: "pnpm   test\n--run" })).toBe("pnpm test --run");
		expect(summarizeToolArgs("ffgrep", { pattern: "ServiceTier", path: "packages/protocol" })).toBe(
			"ServiceTier in packages/protocol",
		);
		expect(summarizeToolArgs("relay_post", { room: "#backend", text: "hi" })).toBe("#backend");
	});

	it("projects toolcall_start with empty delta + toolName and drops raw toolcall_delta JSON argument chunks", () => {
		expect(
			projectSessionEvent("a1", {
				type: "message_update",
				message: { id: "m1", timestamp: 100 },
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 1,
					partial: { content: [{ type: "text", text: "" }, { type: "toolCall", name: "edit" }] },
				},
			} as never),
		).toEqual({
			type: "message_update",
			agentId: "a1",
			messageId: "m1",
			contentIndex: 1,
			kind: "toolcall_start",
			delta: "",
			toolName: "edit",
		});

		expect(
			projectSessionEvent("a1", {
				type: "message_update",
				message: { id: "m1", timestamp: 100 },
				assistantMessageEvent: {
					type: "toolcall_delta",
					contentIndex: 1,
					delta: '{"path":"src/index.ts","oldText":"abc"}',
				},
			} as never),
		).toBeUndefined();

		expect(
			projectSessionEvent("a1", {
				type: "message_update",
				message: { id: "m1", timestamp: 100 },
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: 0,
					delta: "Checking file",
				},
			} as never),
		).toEqual({
			type: "message_update",
			agentId: "a1",
			messageId: "m1",
			contentIndex: 0,
			kind: "text_delta",
			delta: "Checking file",
		});
	});

	it("restores persisted telemetry snapshot cleanly on wake/rebind and continues accumulating turns", () => {
		let now = 20_000;
		const tracker = new AgentTelemetryTracker({
			now: () => now,
			modelCostProvider: () => ({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
		});
		tracker.restoreSnapshot({
			tokensPerSec: 84,
			ttftMs: 450,
			sparkline: [60, 72, 84],
			usage: {
				input: 1_000,
				thinking: 100,
				output: 100,
				cacheRead: 10_000,
				cacheWrite: 0,
				totalTokens: 11_200,
				costUsd: 0.009,
				cacheSavedUsd: 0.027,
			},
			turns: [{ id: "t-1", turnIndex: 1, ttftMs: 450, thinkingMs: 500, outputMs: 700, toolMs: 0, toolCount: 0, tokensPerSec: 84 }],
			toolStats: {
				totalCalls: 1,
				errorCount: 0,
				totalDurationMs: 250,
				byTool: [{ name: "read", calls: 1, errors: 0, totalMs: 250 }],
				hotspots: [{ callId: "tc-1", name: "read", durationMs: 250, summary: "README.md" }],
			},
		});
		const restored = tracker.snapshot()!;
		expect(restored.tokensPerSec).toBe(84);
		expect(restored.ttftMs).toBe(450);
		expect(restored.sparkline).toEqual([60, 72, 84]);
		expect(restored.usage?.totalTokens).toBe(11_200);
		expect(restored.turns?.length).toBe(1);
		expect(restored.toolStats?.totalCalls).toBe(1);

		// A subsequent live turn appends to restored cumulative usage & turn index 2.
		tracker.onEvent({ type: "turn_start" });
		now += 300;
		tracker.onEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
		now += 1_000;
		tracker.onEvent({
			type: "turn_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 550 },
			},
		});
		const after = tracker.snapshot()!;
		expect(after.usage?.input).toBe(1_500);
		expect(after.usage?.output).toBe(150);
		expect(after.usage?.totalTokens).toBe(11_750);
		expect(after.turns?.length).toBe(2);
		expect(after.turns?.[1]?.turnIndex).toBe(2);
	});
});

describe("TelemetryBroadcaster throttling", () => {
	it("coalesces rapid delta bursts to leading + trailing emissions without flooding, and flushes barriers immediately", async () => {
		const emitted: AgentTelemetrySnapshot[] = [];
		const broadcaster = new TelemetryBroadcaster((snap) => emitted.push(snap), 40);

		// Burst of 30 rapid updates -> leading emit immediately, rest coalesced into 1 trailing emit.
		for (let i = 1; i <= 30; i++) {
			broadcaster.schedule(() => ({ tokensPerSec: i }), false);
		}
		expect(emitted).toEqual([{ tokensPerSec: 1 }]);

		await new Promise((r) => setTimeout(r, 70));
		expect(emitted).toEqual([{ tokensPerSec: 1 }, { tokensPerSec: 30 }]);

		// Barrier update flushes immediately even inside throttle window.
		broadcaster.schedule(() => ({ tokensPerSec: 40 }), false);
		broadcaster.schedule(() => ({ tokensPerSec: 99 }), true);
		expect(emitted.at(-1)).toEqual({ tokensPerSec: 99 });
		broadcaster.cancel();
	});
});

describe("Service Tier forwarding & graceful degradation", () => {
	it("maps standard/fast/flex to OpenAI Responses service_tier without stacking wrappers and ignores unsupported APIs", async () => {
		expect(serviceTierToProviderValue("standard")).toBe("default");
		expect(serviceTierToProviderValue("fast")).toBe("priority");
		expect(serviceTierToProviderValue("flex")).toBe("flex");
		expect(modelSupportsServiceTier({ api: "openai-responses" })).toBe(true);
		expect(modelSupportsServiceTier({ api: "openai-codex-responses" })).toBe(true);
		expect(modelSupportsServiceTier({ api: "anthropic-messages" })).toBe(false);

		let activeTier: "standard" | "fast" | "flex" = "fast";
		const capturedCalls: Array<{ model: Record<string, unknown>; options?: Record<string, unknown>; payload?: unknown }> = [];
		const baseStream = async (model: { api?: string } & Record<string, unknown>, _ctx: unknown, options?: Record<string, unknown>) => {
			const basePayload = { model: model.id, input: [] };
			const transformed =
				typeof options?.onPayload === "function"
					? await (options.onPayload as (p: unknown, m: unknown) => unknown)(basePayload, model)
					: basePayload;
			capturedCalls.push({ model, options, payload: transformed ?? basePayload });
			return {};
		};

		const nativeCalls: string[] = [];
		const session: ServiceTierSessionLike = {
			setServiceTier: (tier) => {
				nativeCalls.push(tier);
			},
			agent: { streamFunction: baseStream },
		};

		// Installing repeatedly never stacks wrappers.
		installServiceTierWrapper(session, () => activeTier);
		const wrappedFn = session.agent!.streamFunction;
		forwardServiceTierToSession(session, "fast", () => activeTier);
		expect(session.agent!.streamFunction).toBe(wrappedFn);
		expect(nativeCalls).toEqual(["fast"]);

		// 1. OpenAI Responses + fast -> priority
		await session.agent!.streamFunction!({ api: "openai-responses", id: "gpt-6.2-astra" }, {}, {});
		expect(capturedCalls[0]!.options?.serviceTier).toBe("priority");
		expect(capturedCalls[0]!.payload).toEqual({ model: "gpt-6.2-astra", input: [], service_tier: "priority" });

		// 2. Switch to flex -> flex
		activeTier = "flex";
		await session.agent!.streamFunction!({ api: "openai-codex-responses", id: "gpt-6.2-sol" }, {}, {});
		expect(capturedCalls[1]!.options?.serviceTier).toBe("flex");
		expect(capturedCalls[1]!.payload).toEqual({ model: "gpt-6.2-sol", input: [], service_tier: "flex" });

		// 3. Switch to standard -> passes through untouched
		activeTier = "standard";
		await session.agent!.streamFunction!({ api: "openai-responses", id: "gpt-6.2-astra" }, {}, {});
		expect(capturedCalls[2]!.options?.serviceTier).toBeUndefined();
		expect(capturedCalls[2]!.payload).toEqual({ model: "gpt-6.2-astra", input: [] });

		// 4. Unsupported API (Anthropic) with fast -> passes through untouched without error
		activeTier = "fast";
		await session.agent!.streamFunction!({ api: "anthropic-messages", id: "claude-fable-5-2" }, {}, {});
		expect(capturedCalls[3]!.options?.serviceTier).toBeUndefined();
		expect(capturedCalls[3]!.payload).toEqual({ model: "claude-fable-5-2", input: [] });

		// 5. Older Pi build whose setServiceTier throws synchronously or rejects asynchronously -> degrades gracefully
		const throwingSession: ServiceTierSessionLike = {
			setServiceTier: () => {
				throw new Error("unsupported in older Pi build");
			},
		};
		expect(() => forwardServiceTierToSession(throwingSession, "fast")).not.toThrow();

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const asyncRejectSession: ServiceTierSessionLike = {
				setServiceTier: () => Promise.reject(new Error("async unsupported tier")),
			};
			const asyncRejectAgentSession: ServiceTierSessionLike = {
				agent: {
					setServiceTier: () => Promise.reject(new Error("async agent unsupported tier")),
				},
			};
			expect(() => forwardServiceTierToSession(asyncRejectSession, "fast")).not.toThrow();
			expect(() => forwardServiceTierToSession(asyncRejectAgentSession, "flex")).not.toThrow();
			await new Promise((r) => setTimeout(r, 25));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

describe("Daemon & AgentManager integration (serviceTier RPC, persistence, real agent-host telemetry)", () => {
	it("persists serviceTier via spawn, agent.set_service_tier, and agent.command across restart & hibernation, and merges workspace rooms", async () => {
		const home = tempHome();
		const workspace = tempWorkspace();
		try {
			const env1 = createEnv({ home, workspace });
			const c = env1.connect("admin");

			// Welcome advertises slimmed Wave 2 capabilities
			const welcome = await c.inbox.waitFor((m) => m.type === "welcome");
			expect(welcome.capabilities).toContain("agent");

			// Spawn with initial serviceTier: "fast"
			const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: workspace.dir },
				name: "Tiered Agent",
				serviceTier: "fast",
			});
			expect(agent.serviceTier).toBe("fast");

			// Switch via agent.command set_service_tier -> "flex"
			const flexReply = await c.request<{ response: { command: string; data?: { serviceTier?: string } } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "set_service_tier", serviceTier: "flex" },
			});
			expect(flexReply.response.data?.serviceTier).toBe("flex");
			const listAfterFlex = await c.request<{ agents: AgentInfo[] }>("agent.list", {});
			expect(listAfterFlex.agents.find((a) => a.agentId === agent.agentId)?.serviceTier).toBe("flex");

			// Switch via agent.command set_model with serviceTier -> "standard"
			await c.request("agent.command", {
				agentId: agent.agentId,
				command: { type: "set_model", provider: "openai", modelId: "gpt-6.2-astra", serviceTier: "standard" },
			});
			const listAfterModel = await c.request<{ agents: AgentInfo[] }>("agent.list", {});
			expect(listAfterModel.agents.find((a) => a.agentId === agent.agentId)?.serviceTier).toBe("standard");

			// Switch back to "fast" via agent.command set_service_tier
			await c.request("agent.command", {
				agentId: agent.agentId,
				command: { type: "set_service_tier", serviceTier: "fast" },
			});

			// Workspace sync with rooms (including >256-byte ASCII & multi-byte UTF-8 names) clamps cleanly and validates
			const longAsciiRoom = `#${"r".repeat(400)}`;
			const longEmojiRoom = `#${"🚀".repeat(120)}`; // 480 UTF-8 bytes
			const changed = env1.daemon.agents.applyWorkspaceSync([
				{ agentId: agent.agentId, workspaceId: "ws_123", rooms: ["#ws-123", "backend-team", longAsciiRoom, longEmojiRoom] },
			]);
			expect(changed).toBe(true);
			const listWithRooms = await c.request<{ agents: AgentInfo[] }>("agent.list", {});
			const withRooms = listWithRooms.agents.find((a) => a.agentId === agent.agentId)!;
			expect(isAgentInfo(withRooms)).toBe(true);
			const roomNames = withRooms.telemetry?.chatrooms?.map((r) => r.room) ?? [];
			expect(roomNames.slice(0, 2)).toEqual(["ws-123", "backend-team"]);
			expect(roomNames).toHaveLength(4);
			for (const roomName of roomNames) {
				expect(utf8Length(roomName)).toBeLessThanOrEqual(256);
				expect(roomName.length).toBeGreaterThan(0);
			}

			// Verify node.sqlite stays at schema user_version 1 and persists service_tier
			const db = openNodeDb(home.db);
			try {
				expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(NODE_DB_SCHEMA_VERSION);
			} finally {
				db.close();
			}
			const savedRows = readSessionRows(home);
			expect(savedRows[0]?.service_tier).toBe("fast");

			// Shutdown & restart daemon -> hibernated agent retains serviceTier and accepts set_service_tier without hydrating
			await env1.daemon.shutdown();
			activeEnvs.pop();

			const env2 = createEnv({ home, workspace });
			const c2 = env2.connect("admin");
			const listed2 = await c2.request<{ agents: AgentInfo[] }>("agent.list", {});
			const restored = listed2.agents.find((a) => a.agentId === agent.agentId)!;
			expect(restored.runState).toBe("hibernated");
			expect(restored.serviceTier).toBe("fast");

			const hibFlexReply = await c2.request<{ response: { command: string; data?: { serviceTier?: string } } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "set_service_tier", serviceTier: "flex" },
			});
			expect(hibFlexReply.response.data?.serviceTier).toBe("flex");
			const listedAfterHibFlex = await c2.request<{ agents: AgentInfo[] }>("agent.list", {});
			const hibUpdated = listedAfterHibFlex.agents.find((a) => a.agentId === agent.agentId)!;
			expect(hibUpdated.serviceTier).toBe("flex");
			expect(hibUpdated.runState).toBe("hibernated");
		} finally {
			while (activeEnvs.length > 0) {
				await activeEnvs.pop()!.cleanup();
			}
			home.cleanup();
			workspace.cleanup();
		}
	});

	it("emits live HUD telemetry and tool_execution_end durationMs from a real headless agent-host worker", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			injectFauxProvider: true,
			skipAgentModules: true,
			telemetryThrottleMs: 10,
		});
		const sampleFile = join(env.workspace.dir, "hello.txt");
		writeFileSync(sampleFile, "hello telemetry world\n", "utf8");

		const c = env.connect("admin");
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Real Telemetry Worker",
			serviceTier: "fast",
		});
		expect(agent.serviceTier).toBe("fast");
		await c.request("agent.attach", { agentId: agent.agentId });

		// Trigger a real tool call (`read`) followed by assistant completion through Pi's faux provider.
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: {
				type: "prompt",
				message: `__FAUX_CALL_TOOL__ read ${JSON.stringify({ path: sampleFile })}`,
			},
		});

		// Wait for tool_execution_end event carrying numeric durationMs
		const toolEndFrame = await c.inbox.waitFor(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agent.agentId &&
				(m.event as Record<string, unknown>).type === "tool_execution_end",
			15_000,
		);
		const toolEndPayload = toolEndFrame.event as Record<string, unknown>;
		expect(toolEndPayload.toolName).toBe("read");
		expect(typeof toolEndPayload.durationMs).toBe("number");
		expect(toolEndPayload.durationMs as number).toBeGreaterThanOrEqual(0);

		// Wait for idle status with finalized live telemetry snapshot
		const idleStatus = await c.inbox.waitFor(
			(m) => {
				if (m.type !== "agent.status") return false;
				const info = m.agent as AgentInfo;
				return info.agentId === agent.agentId && info.runState === "idle" && (info.telemetry?.toolStats?.totalCalls ?? 0) >= 1;
			},
			15_000,
		);
		const settledAgent = idleStatus.agent as AgentInfo;
		expect(isAgentInfo(settledAgent)).toBe(true);
		expect(settledAgent.serviceTier).toBe("fast");
		expect(settledAgent.telemetry).toBeDefined();
		expect(isAgentTelemetrySnapshot(settledAgent.telemetry)).toBe(true);
		expect(settledAgent.telemetry!.toolStats!.totalCalls).toBeGreaterThanOrEqual(1);
		expect(settledAgent.telemetry!.toolStats!.byTool.some((t) => t.name === "read")).toBe(true);
		expect(settledAgent.telemetry!.toolStats!.hotspots[0]?.name).toBe("read");
		expect(settledAgent.telemetry!.toolStats!.hotspots[0]?.summary).toContain("hello.txt");
		expect((settledAgent.telemetry!.turns?.length ?? 0)).toBeGreaterThanOrEqual(1);

		// Switch service tier live on the real worker -> persists and broadcasts cleanly without error
		const flexStatusWait = c.inbox.next(
			(m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId && (m.agent as AgentInfo).serviceTier === "flex",
			5_000,
			"serviceTier flex status",
		);
		const flexLiveReply = await c.request<{ response: { command: string; data?: { serviceTier?: string } } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "set_service_tier", serviceTier: "flex" },
		});
		expect(flexLiveReply.response.data?.serviceTier).toBe("flex");
		const flexAgent = (await flexStatusWait).agent as AgentInfo;
		expect(flexAgent.serviceTier).toBe("flex");
	}, 25_000);

	it("persists telemetry_summary_json in node.sqlite on hibernate and restores immediately on zero-wake attach & across restart", async () => {
		const persistedSummary: AgentTelemetrySnapshot = {
			tokensPerSec: 100,
			ttftMs: 2_000,
			sparkline: [85, 95, 100],
			usage: {
				input: 6_000,
				thinking: 1_100,
				output: 700,
				cacheRead: 7_500,
				cacheWrite: 0,
				totalTokens: 15_300,
				costUsd: 0.02655,
				cacheSavedUsd: 0.01125,
			},
			contextBreakdown: {
				window: 500_000,
				systemPrompt: 1_200,
				toolDefinitions: 600,
				userMessages: 500,
				assistantText: 1_400,
				toolCalls: 400,
				toolResults: 3_100,
				thinking: 1_100,
			},
			turns: [
				{ id: "t-1", turnIndex: 1, ttftMs: 4_000, thinkingMs: 8_000, outputMs: 2_000, toolMs: 2_500, toolCount: 1, tokensPerSec: 100 },
				{ id: "t-2", turnIndex: 2, ttftMs: 2_000, thinkingMs: 3_000, outputMs: 5_000, toolMs: 0, toolCount: 0, tokensPerSec: 100 },
			],
			toolStats: {
				totalCalls: 1,
				errorCount: 0,
				totalDurationMs: 2_500,
				byTool: [{ name: "web_search", calls: 1, errors: 0, totalMs: 2_500 }],
				hotspots: [{ callId: "tc-ws-1", name: "web_search", durationMs: 2_500, summary: "server benchmark sample" }],
			},
		};
		const persistedContextUsage = { tokens: 8_300, contextWindow: 500_000, percent: 2 };

		const env = createEnv({
			beforeDaemon(home, workspace) {
				const sessDir = join(home.agentSessions, "sess_hist_sqlite");
				mkdirSync(sessDir, { recursive: true });
				const file = join(sessDir, "sess_hist_sqlite.jsonl");
				writeJsonl(file, [
					{ type: "session", version: 3, id: "sess_hist_sqlite", timestamp: "2026-12-08T00:00:00.000Z", cwd: workspace.dir },
					{
						id: "u1",
						parentId: null,
						type: "message",
						timestamp: "2026-12-08T00:00:01.000Z",
						message: { role: "user", content: [{ type: "text", text: "Evaluate the 100-server study sample." }] },
					},
				]);
				seedSessionRows(home, [
					{
						agentId: "a3333333333333333",
						sessionId: "sess_hist_sqlite",
						rootSessionId: "sess_hist_sqlite",
						sessionIds: ["sess_hist_sqlite"],
						kind: "agent",
						name: "SQLite Persisted Telemetry",
						cwd: workspace.dir,
						realCwd: workspace.dir,
						provider: "magpie",
						model: "grok/grok-4.7@500k",
						contextWindow: 500_000,
						leafId: "u1",
						sessionFile: file,
						runState: "hibernated",
						telemetrySummary: {
							telemetry: persistedSummary,
							contextUsage: persistedContextUsage,
						},
					},
				]);
			},
		});

		const c = env.connect("admin", "history-stats-peer");

		// 1. Zero-wake hibernated attach returns full persisted telemetry + contextUsage directly from node.sqlite (0 live workers).
		const attached = await c.request<{ agent: AgentInfo }>("agent.attach", { agentId: "a3333333333333333" });
		expect(env.daemon.agents.liveCount).toBe(0);
		expect(isAgentInfo(attached.agent)).toBe(true);
		expect(attached.agent.contextUsage).toEqual(persistedContextUsage);
		expect(attached.agent.telemetry?.usage?.costUsd).toBeCloseTo(0.02655, 5);
		expect(attached.agent.telemetry?.tokensPerSec).toBe(100);
		expect(attached.agent.telemetry?.ttftMs).toBe(2_000);
		expect(attached.agent.telemetry?.contextBreakdown?.window).toBe(500_000);
		expect(attached.agent.telemetry?.contextBreakdown?.systemPrompt).toBe(1_200);
		expect(attached.agent.telemetry?.turns?.length).toBe(2);
		expect(attached.agent.telemetry?.toolStats?.totalCalls).toBe(1);
	});

	it("persists real headless worker telemetry to node.sqlite on hibernate and restores it across daemon restart", async () => {
		const home = tempHome();
		const workspace = tempWorkspace();
		const sampleFile = join(workspace.dir, "persist-telemetry.txt");
		writeFileSync(sampleFile, "persisted telemetry payload\n", "utf8");
		try {
			const env1 = createEnv({
				home,
				workspace,
				workerPath: REAL_WORKER,
				injectFauxProvider: true,
				skipAgentModules: true,
				telemetryThrottleMs: 10,
			});
			const c1 = env1.connect("admin");
			const { agent } = await c1.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: workspace.dir },
				name: "Hibernate Telemetry Roundtrip",
			});
			await c1.request("agent.attach", { agentId: agent.agentId });
			await c1.request("agent.command", {
				agentId: agent.agentId,
				command: {
					type: "prompt",
					message: `__FAUX_CALL_TOOL__ read ${JSON.stringify({ path: sampleFile })}`,
				},
			});
			const settledStatus = await c1.inbox.waitFor(
				(m) => {
					if (m.type !== "agent.status") return false;
					const info = m.agent as AgentInfo;
					return info.agentId === agent.agentId && info.runState === "idle" && (info.telemetry?.toolStats?.totalCalls ?? 0) >= 1;
				},
				15_000,
			);
			const beforeShutdown = (settledStatus.agent as AgentInfo).telemetry!;
			expect(beforeShutdown.toolStats?.totalCalls).toBeGreaterThanOrEqual(1);

			// Graceful shutdown hibernates worker and flushes telemetry_summary_json to node.sqlite
			await env1.daemon.shutdown();
			activeEnvs.pop();

			const savedRow = readSessionRows(home).find((r) => r.agent_id === agent.agentId);
			expect(typeof savedRow?.telemetry_summary_json).toBe("string");
			expect(String(savedRow?.telemetry_summary_json)).toContain("read");

			// Fresh daemon boots from node.sqlite with 0 live workers and serves full telemetry synchronously
			const env2 = createEnv({
				home,
				workspace,
				workerPath: REAL_WORKER,
				injectFauxProvider: true,
				skipAgentModules: true,
			});
			const c2 = env2.connect("admin");
			const attachedAfterRestart = await c2.request<{ agent: AgentInfo }>("agent.attach", { agentId: agent.agentId });
			expect(env2.daemon.agents.liveCount).toBe(0);
			expect(attachedAfterRestart.agent.runState).toBe("hibernated");
			expect(attachedAfterRestart.agent.telemetry?.toolStats?.totalCalls).toBe(beforeShutdown.toolStats?.totalCalls);
			expect(attachedAfterRestart.agent.telemetry?.turns?.length).toBe(beforeShutdown.turns?.length);

			// Hibernated agent.context_details reads snapshot/branch directly from disk without waking worker (liveCount stays 0)
			const snapUser = await c2.request<AgentContextDetailsResult>("agent.context_details", {
				agentId: agent.agentId,
				category: "userMessages",
			});
			expect(env2.daemon.agents.liveCount).toBe(0);
			expect(snapUser.source).toBe("snapshot");
			expect(snapUser.items?.entries.length).toBeGreaterThanOrEqual(1);
			expect(snapUser.items?.entries[0]?.text).toContain("__FAUX_CALL_TOOL__");
		} finally {
			while (activeEnvs.length > 0) {
				await activeEnvs.pop()!.cleanup();
			}
			home.cleanup();
			workspace.cleanup();
		}
	}, 30_000);

	it("extractSessionContextDetails & extractBranchContextDetails return exact per-category details and strictly enforce wire byte budgets", () => {
		const fakeSession = {
			systemPrompt: "# Role\nYou are Pika.\n\n<rules>\nBe concise.\n</rules>",
			model: { provider: "anthropic", id: "claude-opus-4", contextWindow: 200_000 },
			agent: {
				state: {
					tools: [
						{
							name: "read",
							description: "Read a file from disk",
							parameters: {
								type: "object",
								properties: { path: { type: "string", description: "File path" } },
								required: ["path"],
							},
						},
						{
							name: "bash",
							description: "Run shell commands",
							parameters: {
								type: "object",
								properties: { command: { type: "string" } },
								required: ["command"],
							},
						},
					],
					messages: [
						{ role: "user", content: "Inspect README.md" },
						{
							role: "assistant",
							content: [
								{ type: "thinking", thinking: "Let me read the README first." },
								{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
								{ type: "text", text: "Reading README now." },
							],
						},
						{
							role: "toolResult",
							toolCallId: "call-1",
							toolName: "read",
							content: [{ type: "text", text: "Hello from README\n".repeat(4_000) }],
						},
					],
				},
			},
		};

		const sysRes = extractSessionContextDetails(fakeSession, {
			agentId: "ag-1",
			sessionId: "sess-1",
			category: "systemPrompt",
		});
		expect(sysRes.source).toBe("live");
		expect(sysRes.window).toBe(200_000);
		expect(sysRes.systemPrompt?.text).toContain("You are Pika.");
		expect(sysRes.toolDefinitions).toBeUndefined();

		const toolsRes = extractSessionContextDetails(fakeSession, {
			agentId: "ag-1",
			sessionId: "sess-1",
			category: "toolDefinitions",
		});
		expect(toolsRes.toolDefinitions?.count).toBe(2);
		expect(toolsRes.toolDefinitions?.tools.map((t) => t.name)).toEqual(["read", "bash"]);
		expect(toolsRes.toolDefinitions?.tools[0]?.parameters).toBeDefined();

		const callsRes = extractSessionContextDetails(fakeSession, {
			agentId: "ag-1",
			sessionId: "sess-1",
			category: "toolCalls",
		});
		expect(callsRes.items?.entries).toHaveLength(1);
		expect(callsRes.items?.entries[0]?.toolName).toBe("read");
		expect(callsRes.items?.entries[0]?.text).toContain("README.md");
		// Tool calls are paired with their matching toolResult by toolCallId.
		expect(callsRes.items?.entries[0]?.pairedText).toContain("Hello from README");
		expect(callsRes.items?.entries[0]?.pairedTokens).toBeGreaterThan(0);

		const resultsRes = extractSessionContextDetails(fakeSession, {
			agentId: "ag-1",
			sessionId: "sess-1",
			category: "toolResults",
		});
		expect(resultsRes.items?.entries).toHaveLength(1);
		expect(resultsRes.items?.entries[0]?.pairedText).toContain("README.md");
		expect(resultsRes.items?.entries[0]?.pairedTokens).toBeGreaterThan(0);

		const thinkRes = extractSessionContextDetails(fakeSession, {
			agentId: "ag-1",
			sessionId: "sess-1",
			category: "thinking",
		});
		expect(thinkRes.items?.entries).toHaveLength(1);
		expect(thinkRes.items?.entries[0]?.text).toContain("Let me read the README first.");

		// Wire byte cap strictly bounds huge toolResult payloads without failing.
		const tinyBudget = 12 * 1024;
		const bounded = extractSessionContextDetails(fakeSession, {
			agentId: "ag-1",
			sessionId: "sess-1",
			category: "toolResults",
			maxBytes: tinyBudget,
		});
		expect(bounded.items?.entries[0]?.truncated).toBe(true);
		expect(utf8Length(JSON.stringify(bounded))).toBeLessThanOrEqual(tinyBudget);

		// Branch snapshot extractor reconstructs context-snapshot + post-compaction messages cleanly.
		const branchRes = extractBranchContextDetails(
			[
				{ id: "e1", type: "message", message: { role: "user", content: "old pre-compaction message" } },
				{ id: "e2", type: "compaction", summary: "Compacted summary", firstKeptEntryId: "e2" },
				{
					id: "e3",
					type: "custom",
					customType: "pi-extensions.context-snapshot",
					data: {
						sections: { preamble: "System preamble", rules: "Follow rules" },
						tools: [{ name: "grep", description: "Search files", parameters: { type: "object", properties: {} } }],
					},
				},
				{ id: "e4", type: "message", message: { role: "user", content: "kept post-compaction question" } },
			],
			{ agentId: "ag-2", sessionId: "sess-2", category: "systemPrompt", contextWindow: 128_000 },
		);
		expect(branchRes.source).toBe("snapshot");
		expect(branchRes.systemPrompt?.sections?.map((s) => s.title)).toEqual(["preamble", "rules"]);
		expect(branchRes.breakdown.toolDefinitions).toBeGreaterThan(0);

		const branchUser = extractBranchContextDetails(
			[
				{ id: "e1", type: "message", message: { role: "user", content: "old pre-compaction message" } },
				{ id: "e2", type: "compaction", summary: "Compacted summary", firstKeptEntryId: "e2" },
				{ id: "e4", type: "message", message: { role: "user", content: "kept post-compaction question" } },
			],
			{ agentId: "ag-2", sessionId: "sess-2", category: "userMessages", contextWindow: 128_000 },
		);
		expect(branchUser.items?.entries.map((e) => e.text)).toEqual(["Compacted summary", "kept post-compaction question"]);
	});

	it("serves live agent.context_details from a running agent-host worker", async () => {
		const home = tempHome();
		const workspace = tempWorkspace();
		try {
			const env = createEnv({
				home,
				workspace,
				workerPath: REAL_WORKER,
				injectFauxProvider: true,
				skipAgentModules: true,
			});
			const client = env.connect("admin");
			const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: workspace.dir },
				name: "Live Context Inspector",
			});
			await client.request("agent.attach", { agentId: agent.agentId });
			const sysDetails = await client.request<AgentContextDetailsResult>("agent.context_details", {
				agentId: agent.agentId,
				category: "systemPrompt",
			});
			expect(sysDetails.source).toBe("live");
			expect(sysDetails.agentId).toBe(agent.agentId);
			expect(sysDetails.systemPrompt?.text.length).toBeGreaterThan(0);

			const toolDetails = await client.request<AgentContextDetailsResult>("agent.context_details", {
				agentId: agent.agentId,
				category: "toolDefinitions",
			});
			expect(toolDetails.source).toBe("live");
			expect(toolDetails.toolDefinitions?.count).toBeGreaterThan(0);
			expect(toolDetails.toolDefinitions?.tools.some((t) => t.name === "read")).toBe(true);
		} finally {
			while (activeEnvs.length > 0) {
				await activeEnvs.pop()!.cleanup();
			}
			home.cleanup();
			workspace.cleanup();
		}
	}, 30_000);
});
