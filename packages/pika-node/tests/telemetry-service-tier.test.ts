/**
 * Unit and integration tests for live Agent View HUD telemetry aggregation, per-tool `durationMs`,
 * throttled telemetry broadcasting, best-effort Relay chatroom summaries, and `serviceTier` support.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	isAgentInfo,
	isAgentTelemetrySnapshot,
	parseNodeMessage,
	utf8Length,
	type AgentInfo,
	type AgentTelemetrySnapshot,
	type NodeMessage,
} from "@pika/protocol/protocol";
import { projectSessionEvent } from "../src/agent-host.ts";
import {
	AgentTelemetryTracker,
	estimateBranchContextComposition,
	estimateSessionContextComposition,
	forwardServiceTierToSession,
	inferContextWindowFromModelId,
	installServiceTierWrapper,
	MAX_SPARKLINE_SAMPLES,
	MAX_TELEMETRY_TURNS,
	MAX_TOOL_HOTSPOTS,
	modelSupportsServiceTier,
	reconstructTelemetryFromBranchEntries,
	serviceTierToProviderValue,
	summarizeToolArgs,
	TelemetryBroadcaster,
	type ModelCostLike,
	type ServiceTierSessionLike,
} from "../src/agent-telemetry.ts";
import { Daemon, type Peer } from "../src/daemon.ts";
import type { ModelsManagerOptions } from "../src/models.ts";
import { ensureDirs } from "../src/paths.ts";
import { saveConfig } from "../src/store.ts";
import { Inbox, innerClient, ROOT, tempHome, tempWorkspace, type InnerClient } from "./support.ts";

const MOCK_WORKER = join(ROOT, "tests", "fixtures", "mock-agent-host.mjs");
const REAL_WORKER = join(ROOT, "src", "agent-host.ts");

interface TestEnv {
	home: ReturnType<typeof tempHome>;
	workspace: ReturnType<typeof tempWorkspace>;
	daemon: Daemon;
	connect(role?: "admin" | "member", name?: string): InnerClient;
	cleanup(): Promise<void>;
}

const activeEnvs: TestEnv[] = [];

afterEach(async () => {
	while (activeEnvs.length > 0) {
		await activeEnvs.pop()!.cleanup();
	}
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
): TestEnv {
	const home = options.home ?? tempHome();
	const workspace = options.workspace ?? tempWorkspace();
	ensureDirs(home);
	saveConfig(home, {
		version: 1,
		roots: [workspace.dir],
		server: { url: "https://pika.example", credential: `pkn_${"b".repeat(43)}` },
	});
	options.beforeDaemon?.(home, workspace);

	const daemon = new Daemon({
		paths: home,
		account: { home: workspace.dir, user: "tester", shell: "/bin/sh" },
		agentOptions: {
			workerPath: options.workerPath ?? MOCK_WORKER,
			...(options.injectFauxProvider !== undefined ? { injectFauxProvider: options.injectFauxProvider } : {}),
			...(options.skipAgentModules !== undefined ? { skipAgentModules: options.skipAgentModules } : {}),
			...(options.idleHibernateMs !== undefined ? { idleHibernateMs: options.idleHibernateMs } : {}),
			...(options.telemetryThrottleMs !== undefined ? { telemetryThrottleMs: options.telemetryThrottleMs } : {}),
		},
		...(options.modelsOptions ? { modelsOptions: options.modelsOptions } : {}),
	});

	let peerSeq = 0;
	const connect = (role: "admin" | "member" = "admin", name = `peer-${++peerSeq}`): InnerClient => {
		const inbox = new Inbox();
		let closed = false;
		const peer: Peer = {
			name,
			channelId: `ch-tel-${peerSeq}`,
			clientFingerprint: `${peerSeq}`.padStart(64, "c"),
			role,
			get closed() {
				return closed;
			},
			send(message: NodeMessage) {
				if (closed) return;
				const parsed = parseNodeMessage(message);
				if (!parsed.ok) {
					throw new Error(`daemon emitted invalid ${message.type}: ${JSON.stringify(message).slice(0, 500)}`);
				}
				inbox.push(message as NodeMessage & Record<string, unknown>);
			},
			buffered: () => 0,
		};
		daemon.addPeer(peer);
		return innerClient(
			inbox,
			(msg) => daemon.handle(peer, msg),
			() => {
				if (closed) return;
				closed = true;
				daemon.removePeer(peer);
			},
		);
	};

	const env: TestEnv = {
		home,
		workspace,
		daemon,
		connect,
		async cleanup() {
			await daemon.shutdown();
			if (!options.home) home.cleanup();
			if (!options.workspace) workspace.cleanup();
		},
	};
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

		const tracker = new AgentTelemetryTracker({
			now: () => now,
			sparklineIntervalMs: 100,
			modelCostProvider: () => modelCost,
			contextProvider: () => ({
				contextUsage: { tokens: ctxTokens, contextWindow: 200_000, percent: Math.round((ctxTokens / 200_000) * 100) },
				contextWindow: 200_000,
				systemTokens: 8_000,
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
		// Context breakdown sums exactly to ctxTokens (56_000) with system carved cleanly from cacheRead prefix.
		expect(snap.contextBreakdown).toEqual({
			system: 8_000,
			cacheRead: 32_000,
			input: 15_760,
			thinking: 100,
			output: 140,
			window: 200_000,
		});
		const bd = snap.contextBreakdown!;
		expect(bd.system + bd.cacheRead + bd.input + bd.thinking + bd.output).toBe(ctxTokens);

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
		// promptBudget stays anchored (zero cacheRead/input shrinkage) and Turn 1's thinking/output are never double-counted.
		now = 5_000;
		tracker.onEvent({ type: "turn_start" });
		now = 5_300;
		tracker.onEvent({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "t".repeat(2_000) }, // 500 tok
		});
		const turn2MidA = tracker.snapshot()!.contextBreakdown!;
		expect(turn2MidA).toEqual({
			system: 8_000,
			cacheRead: 32_000,
			input: 16_000,
			thinking: 500, // strictly Turn 2 in-flight, NOT 100 + 500
			output: 0, // strictly Turn 2 in-flight, NOT 140 + 0
			window: 200_000,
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
			system: 8_000, // zero shrinkage
			cacheRead: 32_000, // zero shrinkage
			input: 16_000, // zero shrinkage
			thinking: 1_200,
			output: 400,
			window: 200_000,
		});

		// Turn 2 settles with updated context usage -> breakdown reflects authoritative Turn 2 totals.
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
		expect(turn2Settled).toEqual({
			system: 8_000,
			cacheRead: 40_000,
			input: 9_400,
			thinking: 1_200,
			output: 400,
			window: 200_000,
		});
		expect(
			turn2Settled.system + turn2Settled.cacheRead + turn2Settled.input + turn2Settled.thinking + turn2Settled.output,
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
				systemTokens: raw.systemPrompt + raw.toolDefinitions,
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
		expect(bd.toolResults).toBeGreaterThan(bd.systemPrompt!);
		expect(bd.thinking).toBeGreaterThan(0);

		// All 7 semantic buckets sum EXACTLY to authoritative context usage
		const semanticSum =
			bd.systemPrompt! + bd.toolDefinitions! + bd.userMessages! + bd.assistantText! + bd.toolCalls! + bd.toolResults! + bd.thinking;
		expect(semanticSum).toBe(authoritativeTokens);
		// Legacy 6 fields ALSO sum EXACTLY to authoritative context usage for N-1 clients
		expect(bd.system + bd.cacheRead + bd.input + bd.thinking + bd.output).toBe(authoritativeTokens);
	});

	it("tracks Relay chatrooms best-effort (rooms list, incoming unread, send/read clear, representative) and omits when empty", () => {
		let now = 5_000;
		const tracker = new AgentTelemetryTracker({
			now: () => now,
			sessionIdProvider: () => "sess-self",
		});

		// Empty by default -> no chatrooms field.
		expect(tracker.snapshot()).toBeUndefined();

		// HTTP GET /api/relay/v1/rooms response
		const changed1 = tracker.ingestRelayHttpReply("/api/relay/v1/rooms", {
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
		expect(tracker.snapshot()?.chatrooms).toEqual([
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
		tracker.ingestRelayFrame(
			{
				type: "message",
				room: "#release-prep",
				from: { kind: "session", sessionId: "sess-3", name: "QA" },
				text: "Verified \x1b[31mdiff\x1b[0m cleanly",
				sentAt: 5_500,
			},
			"in",
		);
		expect(tracker.snapshot()?.chatrooms?.[0]).toMatchObject({
			room: "release-prep",
			unread: 1,
			lastSender: "QA",
			lastPreview: "Verified diff cleanly",
			lastAt: 5_500,
		});

		// Outbound send clears unread
		now = 6_000;
		tracker.ingestRelayFrame({ type: "send", to: "#release-prep", text: "Merging now" }, "out");
		expect(tracker.snapshot()?.chatrooms?.[0]).toMatchObject({
			room: "release-prep",
			unread: 0,
			lastSender: "you",
			lastPreview: "Merging now",
			lastAt: 6_000,
		});

		// Representative change frame updates isRep
		tracker.ingestRelayFrame({ type: "room", room: "release-prep", representative: "sess-2" }, "in");
		expect(tracker.snapshot()?.chatrooms?.[0]?.isRep).toBe(false);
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

	it("seeds cumulative usage from historical session entries on rebind/resume", () => {
		const tracker = new AgentTelemetryTracker({
			modelCostProvider: () => ({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
		});
		tracker.seedFromEntries([
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "thinking", thinking: "a".repeat(400) }, { type: "text", text: "done" }],
					usage: { input: 1_000, output: 200, cacheRead: 10_000, cacheWrite: 0, totalTokens: 11_200 },
				},
			},
		]);
		const snap = tracker.snapshot()!;
		expect(snap.usage).toEqual({
			input: 1_000,
			thinking: 100, // estimated from 400-char thinking block
			output: 100,
			cacheRead: 10_000,
			cacheWrite: 0,
			totalTokens: 11_200,
			costUsd: 0.009,
			cacheSavedUsd: 0.027,
		});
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

			// Welcome advertises additive telemetry & service_tier capabilities
			const welcome = await c.inbox.waitFor((m) => m.type === "welcome");
			expect(welcome.capabilities).toContain("agent.telemetry");
			expect(welcome.capabilities).toContain("agent.service_tier");

			// Spawn with initial serviceTier: "fast"
			const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
				cwd: workspace.dir,
				name: "Tiered Agent",
				serviceTier: "fast",
			});
			expect(agent.serviceTier).toBe("fast");

			// Switch via dedicated agent.set_service_tier RPC -> "flex"
			const { agent: updated } = await c.request<{ agent: AgentInfo }>("agent.set_service_tier", {
				agentId: agent.agentId,
				serviceTier: "flex",
			});
			expect(updated.serviceTier).toBe("flex");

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

			// Verify agents.json stays at schema version 1 (rollback safe!)
			const savedCatalog = JSON.parse(readFileSync(home.agents, "utf8")) as { version: number; agents: Array<{ serviceTier?: string }> };
			expect(savedCatalog.version).toBe(1);
			expect(savedCatalog.agents[0]?.serviceTier).toBe("fast");

			// Shutdown & restart daemon -> hibernated agent retains serviceTier and accepts set_service_tier without hydrating
			await env1.daemon.shutdown();
			activeEnvs.pop();

			const env2 = createEnv({ home, workspace });
			const c2 = env2.connect("admin");
			const listed2 = await c2.request<{ agents: AgentInfo[] }>("agent.list", {});
			const restored = listed2.agents.find((a) => a.agentId === agent.agentId)!;
			expect(restored.runState).toBe("hibernated");
			expect(restored.serviceTier).toBe("fast");

			const { agent: hibUpdated } = await c2.request<{ agent: AgentInfo }>("agent.set_service_tier", {
				agentId: agent.agentId,
				serviceTier: "flex",
			});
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
			cwd: env.workspace.dir,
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
		const { agent: flexAgent } = await c.request<{ agent: AgentInfo }>("agent.set_service_tier", {
			agentId: agent.agentId,
			serviceTier: "flex",
		});
		expect(flexAgent.serviceTier).toBe("flex");
	}, 25_000);

	it("reconstructs full historical HUD telemetry (tokens, cost, 7-category breakdown, waterfall timings, tool stats) from JSONL entries", () => {
		expect(inferContextWindowFromModelId("grok/grok-4.7@500k")).toBe(500_000);
		expect(inferContextWindowFromModelId("claude-opus-5-5@1m")).toBe(1_000_000);
		expect(inferContextWindowFromModelId("gpt-6.2-sol")).toBeUndefined();

		const t0 = 1_796_667_796_000;
		const entries = [
			{ id: "mc1", parentId: null, type: "model_change", provider: "magpie", modelId: "grok/grok-4.7@500k" },
			{
				id: "cs1",
				parentId: "mc1",
				type: "custom",
				customType: "pi-extensions.context-snapshot",
				data: {
					hash: "abc",
					sections: { preamble: "System prompt instructions ".repeat(80) },
					tools: [
						{ name: "web_search", description: "Search the web", parameters: { type: "object", properties: { q: { type: "string" } } } },
					],
				},
			},
			{
				id: "u1",
				parentId: "cs1",
				type: "message",
				timestamp: new Date(t0).toISOString(),
				message: { role: "user", content: [{ type: "text", text: "Evaluate the 100-server study sample." }], timestamp: t0 },
			},
			{
				id: "a1",
				parentId: "u1",
				type: "message",
				timestamp: new Date(t0 + 14_000).toISOString(),
				message: {
					role: "assistant",
					provider: "magpie",
					model: "grok/grok-4.7@500k",
					timestamp: t0 + 10,
					stopReason: "toolUse",
					content: [
						{ type: "thinking", thinking: "Thinking through study sample criteria ".repeat(40) },
						{ type: "toolCall", id: "tc-1", name: "web_search", arguments: { query: "server benchmark sample" } },
					],
					usage: {
						input: 5_000,
						output: 1_000,
						reasoning: 800,
						cacheRead: 1_000,
						cacheWrite: 0,
						totalTokens: 7_000,
						cost: { input: 0.01, output: 0.006, cacheRead: 0.0005, cacheWrite: 0, total: 0.0165 },
					},
				},
			},
			{
				id: "tm1",
				parentId: "a1",
				type: "custom",
				customType: "pi-extensions.timing",
				data: { targetEntryId: "a1", sentAt: t0, responseAt: t0 + 3_950, firstTokenAt: t0 + 4_000, firstToken: "thinking" },
			},
			{
				id: "tr1",
				parentId: "tm1",
				type: "message",
				timestamp: new Date(t0 + 16_500).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "web_search",
					isError: false,
					content: [{ type: "text", text: "Search findings ".repeat(30) }],
					timestamp: t0 + 16_500,
				},
			},
			{
				id: "a2",
				parentId: "tr1",
				type: "message",
				timestamp: new Date(t0 + 26_500).toISOString(),
				message: {
					role: "assistant",
					provider: "magpie",
					model: "grok/grok-4.7@500k",
					timestamp: t0 + 16_520,
					stopReason: "stop",
					content: [
						{ type: "thinking", thinking: "Synthesizing findings ".repeat(20) },
						{ type: "text", text: "Here is a defensible 100-server study design ".repeat(30) },
					],
					usage: {
						input: 1_000,
						output: 800,
						reasoning: 300,
						cacheRead: 6_500,
						cacheWrite: 0,
						totalTokens: 8_300,
						cost: { input: 0.002, output: 0.0048, cacheRead: 0.00325, cacheWrite: 0, total: 0.01005 },
					},
				},
			},
			{
				id: "tm2",
				parentId: "a2",
				type: "custom",
				customType: "pi-extensions.timing",
				data: { targetEntryId: "a2", sentAt: t0 + 16_500, responseAt: t0 + 18_400, firstTokenAt: t0 + 18_500, firstToken: "thinking" },
			},
		];

		const comp = estimateBranchContextComposition(entries);
		expect(comp.composition?.systemPrompt).toBeGreaterThan(0);
		expect(comp.composition?.toolDefinitions).toBeGreaterThan(0);
		expect(comp.composition?.toolCalls).toBeGreaterThan(0);
		expect(comp.composition?.toolResults).toBeGreaterThan(0);

		const reconstructed = reconstructTelemetryFromBranchEntries(entries);
		expect(reconstructed.provider).toBe("magpie");
		expect(reconstructed.model).toBe("grok/grok-4.7@500k");
		expect(reconstructed.contextWindow).toBe(500_000);
		expect(reconstructed.contextUsage).toEqual({ tokens: 8_300, contextWindow: 500_000, percent: 2 });

		const tel = reconstructed.telemetry!;
		expect(tel).toBeDefined();
		expect(isAgentTelemetrySnapshot(tel)).toBe(true);
		// Cumulative tokens + cost across both turns
		expect(tel.usage?.input).toBe(6_000);
		expect(tel.usage?.cacheRead).toBe(7_500);
		expect(tel.usage?.thinking).toBe(1_100);
		expect(tel.usage?.output).toBe(700);
		expect(tel.usage?.costUsd).toBeCloseTo(0.02655, 5);
		// Waterfall timings: turn 1 = 4s TTFT + 10s gen (1000 tok => 100 tok/s) + 2.5s tool; turn 2 = 2s TTFT + 8s gen (800 tok => 100 tok/s)
		expect(tel.turns?.length).toBe(2);
		expect(tel.turns?.[0]?.ttftMs).toBe(4_000);
		expect(tel.turns?.[0]?.thinkingMs).toBe(8_000);
		expect(tel.turns?.[0]?.outputMs).toBe(2_000);
		expect(tel.turns?.[0]?.toolMs).toBe(2_500);
		expect(tel.turns?.[0]?.tokensPerSec).toBe(100);
		expect(tel.turns?.[1]?.ttftMs).toBe(2_000);
		expect(tel.turns?.[1]?.tokensPerSec).toBe(100);
		expect(tel.ttftMs).toBe(2_000);
		expect(tel.tokensPerSec).toBe(100);
		// Tool stats
		expect(tel.toolStats?.totalCalls).toBe(1);
		expect(tel.toolStats?.errorCount).toBe(0);
		expect(tel.toolStats?.totalDurationMs).toBe(2_500);
		expect(tel.toolStats?.byTool[0]?.name).toBe("web_search");
		// Semantic 7-category contextBreakdown sums cleanly to 8,300
		const cb = tel.contextBreakdown!;
		expect(cb.window).toBe(500_000);
		const semanticTotal =
			(cb.systemPrompt ?? 0) +
			(cb.toolDefinitions ?? 0) +
			(cb.userMessages ?? 0) +
			(cb.assistantText ?? 0) +
			(cb.toolCalls ?? 0) +
			(cb.toolResults ?? 0) +
			cb.thinking;
		expect(semanticTotal).toBe(8_300);
	});

	it("returns reconstructed telemetry on hibernated agent.attach with 0 live workers and hydrates model contextWindow in background", async () => {
		const t0 = 1_796_667_800_000;
		const env = createEnv({
			modelsOptions: {
				runtimeFactory: async () => ({
					getProviders: () => [{ id: "magpie", name: "Magpie" }],
					getModels: (providerId?: string) =>
						providerId === "magpie"
							? [
									{
										id: "gpt-6.2-sol",
										name: "GPT-6.2 Sol",
										reasoning: true,
										contextWindow: 1_050_000,
										cost: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 0 },
									},
								]
							: [],
					listCredentials: async () => [{ providerId: "magpie", type: "api_key" as const }],
					login: async () => {
						throw new Error("unused");
					},
					logout: async () => {},
				}),
			},
			beforeDaemon(home) {
				const convDir1 = join(home.conversationsDir, "sess_hist_grok");
				const convDir2 = join(home.conversationsDir, "sess_hist_sol");
				mkdirSync(convDir1, { recursive: true });
				mkdirSync(convDir2, { recursive: true });

				const file1 = join(convDir1, "sess_hist_grok.jsonl");
				writeFileSync(
					file1,
					[
						JSON.stringify({ type: "session", version: 3, id: "sess_hist_grok", timestamp: new Date(t0).toISOString(), cwd: convDir1 }),
						JSON.stringify({ id: "m1", parentId: null, type: "model_change", provider: "magpie", modelId: "grok/grok-4.7@500k" }),
						JSON.stringify({
							id: "c1",
							parentId: "m1",
							type: "custom",
							customType: "pi-extensions.context-snapshot",
							data: { hash: "h1", sections: { preamble: "System instructions ".repeat(60) }, tools: [] },
						}),
						JSON.stringify({
							id: "u1",
							parentId: "c1",
							type: "message",
							timestamp: new Date(t0).toISOString(),
							message: { role: "user", content: [{ type: "text", text: "Assess sample size" }], timestamp: t0 },
						}),
						JSON.stringify({
							id: "a1",
							parentId: "u1",
							type: "message",
							timestamp: new Date(t0 + 24_000).toISOString(),
							message: {
								role: "assistant",
								provider: "magpie",
								model: "grok/grok-4.7@500k",
								stopReason: "stop",
								timestamp: t0 + 10,
								content: [
									{ type: "thinking", thinking: "Reasoning ".repeat(50) },
									{ type: "text", text: "Answer ".repeat(50) },
								],
								usage: {
									input: 5_000,
									output: 2_000,
									reasoning: 1_500,
									cacheRead: 1_000,
									cacheWrite: 0,
									totalTokens: 8_000,
									cost: { input: 0.01, output: 0.012, cacheRead: 0.0005, cacheWrite: 0, total: 0.0225 },
								},
							},
						}),
						JSON.stringify({
							id: "t1",
							parentId: "a1",
							type: "custom",
							customType: "pi-extensions.timing",
							data: { targetEntryId: "a1", sentAt: t0, responseAt: t0 + 3_980, firstTokenAt: t0 + 4_000, firstToken: "thinking" },
						}),
					].join("\n") + "\n",
					"utf8",
				);

				const file2 = join(convDir2, "sess_hist_sol.jsonl");
				writeFileSync(
					file2,
					[
						JSON.stringify({ type: "session", version: 3, id: "sess_hist_sol", timestamp: new Date(t0).toISOString(), cwd: convDir2 }),
						JSON.stringify({ id: "m1", parentId: null, type: "model_change", provider: "magpie", modelId: "gpt-6.2-sol" }),
						JSON.stringify({
							id: "c1",
							parentId: "m1",
							type: "custom",
							customType: "pi-extensions.context-snapshot",
							data: { hash: "h2", sections: { preamble: "System instructions ".repeat(60) }, tools: [] },
						}),
						JSON.stringify({
							id: "a1",
							parentId: "c1",
							type: "message",
							timestamp: new Date(t0 + 12_000).toISOString(),
							message: {
								role: "assistant",
								provider: "magpie",
								model: "gpt-6.2-sol",
								stopReason: "stop",
								timestamp: t0 + 10,
								content: [{ type: "text", text: "Methodology review ".repeat(50) }],
								usage: {
									input: 11_000,
									output: 10_000,
									reasoning: 8_000,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 21_000,
									cost: { input: 0.022, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.122 },
								},
							},
						}),
						JSON.stringify({
							id: "t1",
							parentId: "a1",
							type: "custom",
							customType: "pi-extensions.timing",
							data: { targetEntryId: "a1", sentAt: t0, responseAt: t0 + 1_900, firstTokenAt: t0 + 2_000, firstToken: "thinking" },
						}),
					].join("\n") + "\n",
					"utf8",
				);

				writeFileSync(
					home.conversations,
					JSON.stringify({
						version: 1,
						conversations: [
							{
								agentId: "a3333333333333333",
								sessionId: "sess_hist_grok",
								rootSessionId: "sess_hist_grok",
								sessionIds: ["sess_hist_grok"],
								kind: "conversation",
								name: "Grok Sample Study",
								cwd: convDir1,
								realCwd: convDir1,
								provider: "magpie",
								model: "grok/grok-4.7@500k",
								archived: false,
								pinned: false,
								generation: 1,
								leafId: "t1",
								sessionFile: file1,
								createdAt: 1000,
								updatedAt: 2000,
								runState: "hibernated",
							},
							{
								agentId: "a4444444444444444",
								sessionId: "sess_hist_sol",
								rootSessionId: "sess_hist_sol",
								sessionIds: ["sess_hist_sol"],
								kind: "conversation",
								name: "Sol Corpus Review",
								cwd: convDir2,
								realCwd: convDir2,
								provider: "magpie",
								model: "gpt-6.2-sol",
								archived: false,
								pinned: false,
								generation: 1,
								leafId: "t1",
								sessionFile: file2,
								createdAt: 1000,
								updatedAt: 3000,
								runState: "hibernated",
							},
						],
					}),
					"utf8",
				);
			},
		});

		const c = env.connect("admin", "history-stats-peer");

		// 1. `@500k` model: returns complete telemetry + contextUsage + 7-category breakdown synchronously on attach (0 live workers).
		const attachGrok = await c.request<{ agent: AgentInfo }>("agent.attach", { agentId: "a3333333333333333" });
		expect(env.daemon.agents.liveCount).toBe(0);
		expect(isAgentInfo(attachGrok.agent)).toBe(true);
		expect(attachGrok.agent.contextUsage).toEqual({ tokens: 8_000, contextWindow: 500_000, percent: 2 });
		expect(attachGrok.agent.telemetry?.usage?.costUsd).toBeCloseTo(0.0225, 5);
		expect(attachGrok.agent.telemetry?.tokensPerSec).toBe(100);
		expect(attachGrok.agent.telemetry?.ttftMs).toBe(4_000);
		expect(attachGrok.agent.telemetry?.contextBreakdown?.window).toBe(500_000);
		expect(attachGrok.agent.telemetry?.contextBreakdown?.systemPrompt).toBeGreaterThan(0);

		// 2. Model without suffix (`gpt-6.2-sol`): immediately returns usage/turns/speed on attach, then hydrates
		//    `contextWindow = 1_050_000` from ModelsManager in background and broadcasts `agent.status` (still 0 live workers!).
		const hydratedStatus = c.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === "a4444444444444444" &&
				(m.agent as AgentInfo).contextUsage?.contextWindow === 1_050_000,
			5_000,
		);
		const attachSol = await c.request<{ agent: AgentInfo }>("agent.attach", { agentId: "a4444444444444444" });
		expect(env.daemon.agents.liveCount).toBe(0);
		expect(attachSol.agent.telemetry?.usage?.totalTokens).toBe(21_000);
		expect(attachSol.agent.telemetry?.usage?.costUsd).toBeCloseTo(0.122, 5);
		expect(attachSol.agent.telemetry?.tokensPerSec).toBe(1_000);

		const solUpdated = (await hydratedStatus).agent as AgentInfo;
		expect(env.daemon.agents.liveCount).toBe(0);
		expect(solUpdated.contextUsage).toEqual({ tokens: 21_000, contextWindow: 1_050_000, percent: 2 });
		expect(solUpdated.telemetry?.contextBreakdown?.window).toBe(1_050_000);
		expect(solUpdated.telemetry?.contextBreakdown?.systemPrompt).toBeGreaterThan(0);

		// Persisted `contextWindow` in conversations.json so future cold starts have it synchronously.
		const saved = JSON.parse(readFileSync(env.home.conversations, "utf8")) as {
			conversations: Array<{ agentId: string; contextWindow?: number }>;
		};
		expect(saved.conversations.find((item) => item.agentId === "a3333333333333333")?.contextWindow).toBe(500_000);
		expect(saved.conversations.find((item) => item.agentId === "a4444444444444444")?.contextWindow).toBe(1_050_000);
	});
});
