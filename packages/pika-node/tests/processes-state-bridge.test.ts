/**
 * Real `processes_state` bridge, late-attach replay cache, and live process stats regressions.
 *
 * 1. Real headless `agent-host` + real `processes` module event bus (`processes:changed` /
 *    `processes:request:list`) emits schema-valid `processes_state` with raw statuses, URLs, PIDs,
 *    owner, redacted/bounded rows, and no `logPath` / `sandboxKey`.
 * 2. Clearing all processes (`/ps` -> Clear finished) emits an empty `processes_state` and zeroes
 *    live process stats / `servicePids`.
 * 3. A late-attaching browser receives replayed cached `processes_state` AND `orchestration_state`.
 * 4. Worker crash/exit, hibernation, and linked-session rotation clear both cached snapshots.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createAgentHostContext } from "@pika/agent-modules/host-context";
import {
	isOrchestrationStateSnapshot,
	parseNodeMessage,
	producerJsonBudgetForFrame,
	timing,
	type AgentEventPayload,
	type AgentInfo,
	type AgentProcessesStateEvent,
	type NodeDiagnosticsResult,
	type OrchestrationStateSnapshot,
} from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessesStateBridge, projectProcessesForWire } from "../src/agent-host.ts";
import {
	createDaemonTestEnv,
	MOCK_AGENT_WORKER,
	REAL_AGENT_WORKER,
	until,
	type DaemonTestEnv,
	type InnerClient,
} from "./support.ts";

const activeEnvs: DaemonTestEnv[] = [];

afterEach(async () => {
	while (activeEnvs.length > 0) await activeEnvs.pop()!.cleanup().catch(() => {});
});

function makeEnv(options: Parameters<typeof createDaemonTestEnv>[0] = {}): DaemonTestEnv {
	const env = createDaemonTestEnv(options);
	activeEnvs.push(env);
	return env;
}

const processStatesFor = (client: InnerClient, agentId: string): AgentProcessesStateEvent[] =>
	client.inbox.messages
		.filter(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agentId &&
				(m.event as { type?: string }).type === "processes_state",
		)
		.map((m) => m.event as AgentProcessesStateEvent);

const snapshotEventsFor = (client: InnerClient, agentId: string): AgentEventPayload[] =>
	client.inbox.messages
		.filter((m) => m.type === "agent.event" && m.agentId === agentId)
		.map((m) => m.event as AgentEventPayload)
		.filter((ev) => ev.type === "processes_state" || ev.type === "orchestration_state");

/** Sends a prompt to a real `agent-host` worker and returns the assistant's final text. */
async function promptAndCollect(client: InnerClient, agentId: string, message: string, timeoutMs = 25_000): Promise<string> {
	const before = client.inbox.messages.length;
	const waitDone = client.inbox.next(
		(m) => m.type === "agent.event" && m.agentId === agentId && (m.event as { type?: string }).type === "agent_end",
		timeoutMs,
		`agent_end for ${message.slice(0, 60)}`,
	);
	await client.request("agent.command", { agentId, command: { type: "prompt", message } });
	await waitDone;
	let lastText = "";
	for (const m of client.inbox.messages.slice(before)) {
		if (m.type !== "agent.event" || m.agentId !== agentId) continue;
		const ev = m.event as Record<string, unknown>;
		if (ev.type !== "entry_appended") continue;
		const entry = ev.entry as { type?: string; message?: unknown } | undefined;
		if (entry?.type !== "message") continue;
		const msg = entry.message as { role?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		const text = msg.content
			.filter((b) => b.type === "text" && typeof b.text === "string")
			.map((b) => b.text)
			.join("");
		if (text) lastText = text;
	}
	return lastText;
}

const realWorkerEnv = () =>
	makeEnv({
		server: null,
		config: { sandbox: { enabled: false } },
		agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false },
	});

/**
 * Real `agent-host` worker with one test-only extension tool that opens extension UI dialogs
 * through `ctx.ui`, so the worker's real `requestUi` timeout timer can be driven end to end.
 */
function writeTimeoutQuestionWorker(dir: string): string {
	const file = join(dir, "timeout-question-worker.mjs");
	const agentHostUrl = new URL("../src/agent-host.ts", import.meta.url).href;
	const manifestUrl = new URL("../../agent-modules/manifest.ts", import.meta.url).href;
	writeFileSync(
		file,
		`import { fileURLToPath } from "node:url";
const manifest = await import(${JSON.stringify(manifestUrl)});
const realPikaModule = manifest.AGENT_MODULE_FACTORIES["./pika/index.ts"];
manifest.AGENT_MODULE_FACTORIES["./pika/index.ts"] = (host) => {
	const realFactory = realPikaModule(host);
	return (pi) => {
		realFactory(pi);
		pi.registerTool({
			name: "timed_questions",
			label: "Timed Questions",
			description: "Test-only pair of extension UI questions, the first with a timeout",
			parameters: { type: "object", properties: {} },
			async execute(_id, _params, _signal, _onUpdate, ctx) {
				const first = ctx.ui.input("Timed question", undefined, { timeout: 150 });
				const second = ctx.ui.confirm("Second question", "Proceed?");
				const [a, b] = await Promise.all([first, second]);
				return { content: [{ type: "text", text: JSON.stringify({ first: a, second: b }) }], details: {} };
			},
		});
	};
};
process.argv[1] = fileURLToPath(${JSON.stringify(agentHostUrl)});
await import(${JSON.stringify(agentHostUrl)});
`,
		"utf8",
	);
	return file;
}

/**
 * Real `agent-host` worker that holds a real `process-event` notice turn inside
 * `before_agent_start` (after Pi marks `isStreaming = true` and before `agent_start`
 * emits `runState: "running"`) until `/release-notice` runs. Forces the exact
 * notice-vs-prompt race without sleeps.
 */
function writeNoticeGateWorker(dir: string): string {
	const file = join(dir, "notice-gate-worker.mjs");
	const agentHostUrl = new URL("../src/agent-host.ts", import.meta.url).href;
	const manifestUrl = new URL("../../agent-modules/manifest.ts", import.meta.url).href;
	writeFileSync(
		file,
		`import { fileURLToPath } from "node:url";
const manifest = await import(${JSON.stringify(manifestUrl)});
const realPikaModule = manifest.AGENT_MODULE_FACTORIES["./pika/index.ts"];
manifest.AGENT_MODULE_FACTORIES["./pika/index.ts"] = (host) => {
	const realFactory = realPikaModule(host);
	return (pi) => {
		realFactory(pi);
		let releaseNotice = null;
		let releasedEarly = false;
		pi.registerCommand("release-notice", {
			description: "Release held process-event notice turn",
			handler: async () => {
				if (releaseNotice) {
					const fn = releaseNotice;
					releaseNotice = null;
					fn();
				} else {
					releasedEarly = true;
				}
			},
		});
		pi.on("before_agent_start", async (event, ctx) => {
			if (event.messageType === "custom" && event.message?.customType === "process-event") {
				ctx.ui.notify("NOTICE_TURN_HELD", "info");
				if (releasedEarly) {
					releasedEarly = false;
					return undefined;
				}
				await new Promise((resolve) => {
					releaseNotice = resolve;
				});
			}
			return undefined;
		});
		pi.registerTool({
			name: "steer_probe",
			label: "Steer Probe",
			description: "Test-only tool used to verify faux-provider tool calls survive a steered process-event notice",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: JSON.stringify({ probed: true }) }], details: {} };
			},
		});
		pi.on("before_agent_start", async (event) => {
			if (event.messageType === "user" && typeof event.prompt === "string" && event.prompt.includes("steer_probe")) {
				pi.sendMessage(
					{ customType: "process-event", content: "[process quick-task] exited with code 0", display: true },
					{ deliverAs: "steer", triggerTurn: true },
				);
			}
			return undefined;
		});
		let releaseCompact = null;
		let compactReleasedEarly = false;
		pi.registerCommand("release-compact", {
			description: "Release held compaction hook",
			handler: async () => {
				if (releaseCompact) {
					const fn = releaseCompact;
					releaseCompact = null;
					fn();
				} else {
					compactReleasedEarly = true;
				}
			},
		});
		pi.registerCommand("hold-ext", {
			description: "Open a confirmation dialog without starting a turn",
			handler: async (_args, ctx) => {
				await ctx.ui.confirm("Hold Extension", "Continue?");
			},
		});
		pi.on("session_before_compact", async (event, ctx) => {
			ctx.ui.notify("COMPACT_HELD", "info");
			if (compactReleasedEarly) {
				compactReleasedEarly = false;
			} else {
				await new Promise((resolve) => {
					releaseCompact = resolve;
				});
			}
			return {
				compaction: {
					summary: "test compaction",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
				},
			};
		});
	};
};
process.argv[1] = fileURLToPath(${JSON.stringify(agentHostUrl)});
await import(${JSON.stringify(agentHostUrl)});
`,
		"utf8",
	);
	return file;
}

describe("projectProcessesForWire hygiene & bounds", () => {
	it("preserves raw statuses, strips host-only paths/keys, redacts secrets, and bounds rows/strings", () => {
		const longCommand = `echo ${"x".repeat(4_000)}`;
		const rawRows: Array<Record<string, unknown>> = [
			{
				id: "p_starting",
				name: "dev",
				command: 'curl -H "Authorization: Bearer fake-token-value-1234567890" --password supersecret DB_PASSWORD=verysecret',
				cwd: "/tmp/project",
				owner: "sess_1",
				pid: 4242,
				status: "starting",
				kind: "service",
				urls: ["http://127.0.0.1:5173"],
				startedAt: 1_000,
				logPath: "/private/host/processes/p_starting.log",
				sandboxKey: "secret-policy-key",
				attached: false,
			},
			{
				id: "p_ready",
				name: "api",
				command: "npm run dev",
				cwd: "/tmp/project",
				owner: "sess_1",
				pid: 4243,
				status: "ready",
				kind: "service",
				urls: ["http://127.0.0.1:5174"],
				startedAt: 1_001,
				readyAt: 1_100,
				restarts: 0,
				logPath: "/private/host/processes/p_ready.log",
			},
			{
				id: "p_running",
				name: "build",
				command: "npm run build",
				cwd: "/tmp/project",
				owner: "sess_1",
				pid: 4244,
				status: "running",
				kind: "task",
				urls: [],
				startedAt: 1_002,
				restarts: 0,
			},
			{
				id: "p_exited",
				name: "quick",
				command: longCommand,
				cwd: "/tmp/project",
				owner: "sess_1",
				pid: 4245,
				status: "exited",
				kind: "task",
				urls: [],
				startedAt: 1_003,
				endedAt: 1_500,
				exitCode: 0,
				signal: null,
				restarts: 0,
			},
			{
				id: "p_attached",
				name: "bash",
				command: "sleep 30",
				cwd: "/tmp/project",
				owner: "sess_1",
				pid: 4246,
				status: "running",
				kind: "service",
				urls: [],
				startedAt: 1_004,
				attached: true,
			},
		];
		for (let i = 0; i < 80; i++) {
			rawRows.push({
				id: `p_extra_${i}`,
				name: `extra-${i}`,
				command: "true",
				cwd: "/tmp/project",
				owner: "sess_1",
				pid: 5000 + i,
				status: "exited",
				kind: "task",
				urls: [],
				startedAt: 2_000,
				restarts: 0,
			});
		}

		const projected = projectProcessesForWire(rawRows);
		expect(projected.length).toBeLessThanOrEqual(64);
		expect(projected.some((row) => row.id === "p_attached")).toBe(false);
		expect(projected.slice(0, 4).map((row) => row.status)).toEqual(["starting", "ready", "running", "exited"]);
		for (const row of projected) {
			expect("logPath" in row).toBe(false);
			expect("sandboxKey" in row).toBe(false);
			expect("attached" in row).toBe(false);
		}
		const starting = projected.find((row) => row.id === "p_starting")!;
		expect(starting.pid).toBe(4242);
		expect(starting.owner).toBe("sess_1");
		expect(starting.urls).toEqual(["http://127.0.0.1:5173"]);
		const startingCommand = String(starting.command);
		expect(startingCommand).toContain("[REDACTED]");
		expect(startingCommand).toContain("--password [REDACTED]");
		expect(startingCommand).toContain("DB_PASSWORD=[REDACTED]");
		expect(startingCommand).not.toContain("fake-token-value-1234567890");
		expect(startingCommand).not.toContain("supersecret");
		expect(startingCommand).not.toContain("verysecret");
		const exited = projected.find((row) => row.id === "p_exited")!;
		expect(String(exited.command).length).toBeLessThanOrEqual(2_048);
		expect(exited.exitCode).toBe(0);
		expect(exited.endedAt).toBe(1_500);
	});

	it("redacts common CLI secret flags and secret env assignments in commands", () => {
		const base = {
			name: "cmd",
			cwd: "/tmp/project",
			owner: "sess_1",
			pid: 9001,
			status: "running",
			kind: "task",
			urls: [],
			startedAt: 1_000,
			restarts: 0,
		};
		const projected = projectProcessesForWire([
			{
				...base,
				id: "p_flag_space",
				command: "tool --password supersecret --token abc --api-key xyz --auth-token qqq",
			},
			{
				...base,
				id: "p_flag_eq",
				command: "tool --passwd=verysecret --secret=abc --apikey=xyz --auth-token=qqq",
			},
			{
				...base,
				id: "p_env",
				command: "DB_PASSWORD=verysecret MY_TOKEN=abc API_KEY=xyz PRIVATE_KEY=qqq node server.js",
			},
		]);
		const byId = new Map(projected.map((row) => [String(row.id), String(row.command)]));
		expect(byId.get("p_flag_space")).toBe(
			"tool --password [REDACTED] --token [REDACTED] --api-key [REDACTED] --auth-token [REDACTED]",
		);
		expect(byId.get("p_flag_eq")).toBe(
			"tool --passwd=[REDACTED] --secret=[REDACTED] --apikey=[REDACTED] --auth-token=[REDACTED]",
		);
		expect(byId.get("p_env")).toBe(
			"DB_PASSWORD=[REDACTED] MY_TOKEN=[REDACTED] API_KEY=[REDACTED] PRIVATE_KEY=[REDACTED] node server.js",
		);
	});
});

describe("ProcessesStateBridge event-bus protocol", () => {
	it("subscribes to processes:changed, requests processes:request:list, tracks live stats, and emits empty on clear", () => {
		const bus = createEventBus();
		const host = createAgentHostContext();
		let rows: Array<Record<string, unknown>> = [
			{
				id: "p_svc",
				name: "svc",
				command: "npm run dev",
				cwd: "/tmp",
				owner: "sess_1",
				pid: 7_001,
				status: "ready",
				kind: "service",
				urls: [],
				startedAt: 1,
				restarts: 0,
			},
			{
				id: "p_task",
				name: "task",
				command: "npm run build",
				cwd: "/tmp",
				owner: "sess_1",
				pid: 7_002,
				status: "running",
				kind: "task",
				urls: [],
				startedAt: 2,
				restarts: 0,
			},
			{
				id: "p_done",
				name: "done",
				command: "true",
				cwd: "/tmp",
				owner: "sess_1",
				pid: 7_003,
				status: "exited",
				kind: "task",
				urls: [],
				startedAt: 3,
				restarts: 0,
			},
		];
		host.setState("processes.state", { manager: { list: () => rows } });
		let listRequests = 0;
		bus.on("processes:request:list", (data) => {
			listRequests++;
			const reply = (data as { reply?: (value: unknown) => void }).reply;
			reply?.(
				rows.map((row) => ({
					...row,
					status: row.status === "ready" ? "running" : row.status,
					success: false,
				})),
			);
		});
		const snapshots: Array<{ processes: Array<Record<string, unknown>>; liveCount: number }> = [];
		const bridge = new ProcessesStateBridge({
			eventBus: bus,
			getRawProcesses: () => host.getState<{ manager?: { list?: () => unknown } }>("processes.state")?.manager?.list?.(),
			onSnapshot: (snapshot) => snapshots.push(snapshot),
		});
		bridge.start();
		bridge.refresh(true);
		expect(listRequests).toBeGreaterThan(0);
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]!.processes.map((row) => row.status)).toEqual(["ready", "running", "exited"]);
		expect([...bridge.servicePids].sort()).toEqual([7_001, 7_002]);
		expect(bridge.activeServiceProcesses).toBe(1);
		expect(bridge.activeOneShotProcesses).toBe(1);

		rows = [];
		bus.emit("processes:changed", {});
		expect(snapshots).toHaveLength(2);
		expect(snapshots[1]!.processes).toEqual([]);
		expect(snapshots[1]!.liveCount).toBe(0);
		expect(bridge.servicePids.size).toBe(0);
		expect(bridge.activeServiceProcesses).toBe(0);
		expect(bridge.activeOneShotProcesses).toBe(0);
		bridge.dispose();
	});

	it("falls back to processes:request:list replies when no raw manager is reachable", () => {
		const bus = createEventBus();
		bus.on("processes:request:list", (data) => {
			(data as { reply?: (value: unknown) => void }).reply?.([
				{
					id: "p_reply",
					name: "reply",
					command: "npm test",
					cwd: "/tmp",
					owner: "sess_1",
					pid: 8_001,
					status: "running",
					kind: "task",
					urls: [],
					startedAt: 5,
					restarts: 0,
				},
			]);
		});
		const snapshots: Array<{ processes: Array<Record<string, unknown>> }> = [];
		const bridge = new ProcessesStateBridge({ eventBus: bus, onSnapshot: (snapshot) => snapshots.push(snapshot) });
		bridge.refresh(true);
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]!.processes[0]).toMatchObject({ id: "p_reply", status: "running", pid: 8_001 });
		expect(bridge.activeOneShotProcesses).toBe(1);
	});

	it("scopes rows/stats to allowed owners and counts untruncated live rows beyond the display cap", () => {
		const rows: Array<Record<string, unknown>> = [];
		for (let i = 0; i < 40; i++) {
			rows.push({
				id: `p_svc_${i}`,
				name: `svc-${i}`,
				command: "npm run dev",
				cwd: "/tmp",
				owner: "sess_cur",
				pid: 10_000 + i,
				status: "ready",
				kind: "service",
				urls: [],
				startedAt: 1,
				restarts: 0,
			});
		}
		for (let i = 0; i < 30; i++) {
			rows.push({
				id: `p_task_${i}`,
				name: `task-${i}`,
				command: "npm run build",
				cwd: "/tmp",
				owner: "sess_cur",
				pid: 20_000 + i,
				status: "running",
				kind: "task",
				urls: [],
				startedAt: 2,
				restarts: 0,
			});
		}
		rows.push({
			id: "p_old_live",
			name: "old-live",
			command: "npm run dev",
			cwd: "/tmp",
			owner: "sess_old",
			pid: 30_001,
			status: "ready",
			kind: "service",
			urls: [],
			startedAt: 3,
			restarts: 0,
		});
		rows.push({
			id: "p_old_exited",
			name: "old-exited",
			command: "true",
			cwd: "/tmp",
			owner: "sess_old",
			pid: 30_002,
			status: "exited",
			kind: "task",
			urls: [],
			startedAt: 4,
			restarts: 0,
		});
		const bus = createEventBus();
		const snapshots: Array<{
			processes: Array<Record<string, unknown>>;
			liveCount: number;
			activeServiceProcesses: number;
			activeOneShotProcesses: number;
		}> = [];
		const bridge = new ProcessesStateBridge({
			eventBus: bus,
			getRawProcesses: () => rows,
			getAllowedOwners: () => new Set(["sess_cur"]),
			onSnapshot: (snapshot) => snapshots.push(snapshot),
		});
		bridge.refresh(true);
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]!.processes).toHaveLength(64);
		expect(snapshots[0]!.processes.every((row) => row.owner === "sess_cur")).toBe(true);
		expect(snapshots[0]!.activeServiceProcesses).toBe(40);
		expect(snapshots[0]!.activeOneShotProcesses).toBe(30);
		expect(snapshots[0]!.liveCount).toBe(70);
		expect(bridge.servicePids.size).toBe(70);
	});

	it("preserves child-session rows under the current root while excluding a prior rotated root's exited row", () => {
		const rows: Array<Record<string, unknown>> = [
			{
				id: "p_root_exited",
				name: "root-exited",
				command: "true",
				cwd: "/tmp",
				owner: "sess_root",
				pid: 40_001,
				status: "exited",
				kind: "task",
				urls: [],
				startedAt: 1,
				restarts: 0,
			},
			{
				id: "p_child_live",
				name: "child-live",
				command: "npm run dev",
				cwd: "/tmp",
				owner: "sess_child",
				pid: 40_002,
				status: "ready",
				kind: "service",
				urls: [],
				startedAt: 2,
				restarts: 0,
			},
			{
				id: "p_old_root_exited",
				name: "old-root-exited",
				command: "true",
				cwd: "/tmp",
				owner: "sess_old_root",
				pid: 40_003,
				status: "exited",
				kind: "task",
				urls: [],
				startedAt: 3,
				restarts: 0,
			},
		];
		const bridge = new ProcessesStateBridge({
			eventBus: createEventBus(),
			getRawProcesses: () => rows,
			getAllowedOwners: () => new Set(["sess_root", "sess_child"]),
		});
		const snapshot = bridge.refresh(false);
		expect(snapshot.processes.map((row) => row.id)).toEqual(["p_root_exited", "p_child_live"]);
		expect(snapshot.processes.some((row) => row.owner === "sess_old_root")).toBe(false);
		expect(snapshot.activeServiceProcesses).toBe(1);
		expect(snapshot.servicePids.has(40_002)).toBe(true);
	});
});

describe("processes_state bridge (real agent-host + processes module)", () => {
	it("emits schema-valid raw processes_state rows, live stats, and clears counts on process exit", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Processes Bridge",
		});
		await client.request("agent.attach", { agentId: agent.agentId });

		const svcUrl = "http://127.0.0.1:59991";
		await promptAndCollect(
			client,
			agent.agentId,
			`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({
				name: "dev-svc",
				kind: "service",
				command: `node -e "console.log('READY ${svcUrl}'); setInterval(()=>{}, 1000)"`,
				ready: { pattern: "READY" },
			})}`,
		);
		await until(
			() =>
				processStatesFor(client, agent.agentId).some((event) =>
					(event.processes as Array<Record<string, unknown>>).some(
						(row) => row.name === "dev-svc" && row.status === "ready",
					),
				),
			15_000,
			"dev-svc ready processes_state",
		);

		const svcRows = processStatesFor(client, agent.agentId)
			.flatMap((event) => event.processes as Array<Record<string, unknown>>)
			.filter((row) => row.name === "dev-svc");
		const readyRow = svcRows.find((row) => row.status === "ready")!;
		expect(readyRow).toBeDefined();
		expect(readyRow.urls).toEqual([svcUrl]);
		expect(typeof readyRow.pid).toBe("number");
		expect(readyRow.pid).toBeGreaterThan(0);
		expect(readyRow.owner).toBe(agent.sessionId);
		expect(readyRow.kind).toBe("service");
		expect("logPath" in readyRow).toBe(false);
		expect("sandboxKey" in readyRow).toBe(false);
		expect(new Set(svcRows.map((row) => row.status))).toEqual(new Set(["starting", "ready"]));

		await promptAndCollect(
			client,
			agent.agentId,
			`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({
				name: "build-task",
				kind: "task",
				command: `node -e "setInterval(()=>{}, 1000)"`,
			})}`,
		);
		await until(
			() =>
				processStatesFor(client, agent.agentId).some((event) =>
					(event.processes as Array<Record<string, unknown>>).some(
						(row) => row.name === "build-task" && row.status === "running" && row.kind === "task",
					),
				),
			15_000,
			"build-task running processes_state",
		);

		await promptAndCollect(
			client,
			agent.agentId,
			`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({
				name: "quick-task",
				kind: "task",
				command: `node -e "process.exit(0)"`,
			})}`,
		);
		await until(
			() =>
				processStatesFor(client, agent.agentId).some((event) =>
					(event.processes as Array<Record<string, unknown>>).some(
						(row) => row.name === "quick-task" && row.status === "exited" && row.exitCode === 0,
					),
				),
			15_000,
			"quick-task exited processes_state",
		);

		const allEvents = processStatesFor(client, agent.agentId);
		const seenStatuses = new Set(
			allEvents.flatMap((event) => (event.processes as Array<Record<string, unknown>>).map((row) => String(row.status))),
		);
		for (const status of ["starting", "ready", "running", "exited"]) expect(seenStatuses.has(status)).toBe(true);
		for (const event of allEvents) {
			expect(parseNodeMessage({ type: "agent.event", agentId: agent.agentId, event })).toMatchObject({ ok: true });
			for (const row of event.processes as Array<Record<string, unknown>>) {
				expect("logPath" in row).toBe(false);
				expect("sandboxKey" in row).toBe(false);
			}
		}

		// Host stats.reply reports real live managed counts (1 service + 1 task; no double counting with daemon servicePids).
		const liveDiag = await client.request<NodeDiagnosticsResult>("node.diagnostics", { includeLogs: false });
		expect(liveDiag.activeProcessesCount).toBe(2);

		await promptAndCollect(client, agent.agentId, `__FAUX_CALL_TOOL__ process_stop ${JSON.stringify({ name: "dev-svc" })}`);
		await promptAndCollect(client, agent.agentId, `__FAUX_CALL_TOOL__ process_stop ${JSON.stringify({ name: "build-task" })}`);
		await until(
			() => {
				const latest = processStatesFor(client, agent.agentId).at(-1);
				if (!latest) return false;
				const rows = latest.processes as Array<Record<string, unknown>>;
				return (
					rows.some((row) => row.name === "dev-svc" && row.status === "stopped") &&
					rows.some((row) => row.name === "build-task" && row.status === "stopped") &&
					rows.every((row) => row.status === "stopped" || row.status === "exited")
				);
			},
			10_000,
			"all managed processes stopped",
		);
		const idleDiag = await client.request<NodeDiagnosticsResult>("node.diagnostics", { includeLogs: false });
		expect(idleDiag.activeProcessesCount).toBe(0);
	}, 90_000);

	it("emits empty processes_state when /ps clears all finished processes and zeroes live stats", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Processes Clear",
		});
		await client.request("agent.attach", { agentId: agent.agentId });

		await promptAndCollect(
			client,
			agent.agentId,
			`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({
				name: "quick-task",
				kind: "task",
				command: `node -e "process.exit(0)"`,
			})}`,
		);
		await until(
			() =>
				processStatesFor(client, agent.agentId).some((event) =>
					(event.processes as Array<Record<string, unknown>>).some(
						(row) => row.name === "quick-task" && row.status === "exited",
					),
				),
			15_000,
			"quick-task exited before /ps clear",
		);
		expect(processStatesFor(client, agent.agentId).some((event) => event.processes.length > 0)).toBe(true);
		const beforeClearIndex = client.inbox.messages.length;

		const uiWait = client.inbox.waitFor(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agent.agentId &&
				(m.event as { type?: string }).type === "extension_ui_request" &&
				(m.event as { request?: { method?: string } }).request?.method === "select",
			10_000,
			"/ps select request",
		);
		await client.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "/ps" } });
		const uiMessage = await uiWait;
		const requestId = (uiMessage.event as { request: { id: string } }).request.id;
		await client.request("agent.respond", {
			agentId: agent.agentId,
			requestId,
			response: { value: "Clear finished" },
		});
		await until(
			() =>
				client.inbox.messages.slice(beforeClearIndex).some((message) => {
					if (message.type !== "agent.event" || message.agentId !== agent.agentId) return false;
					const event = message.event as { type?: string; processes?: unknown };
					return event.type === "processes_state" && Array.isArray(event.processes) && event.processes.length === 0;
				}),
			10_000,
			"new empty processes_state after /ps clear",
		);
		const diag = await client.request<NodeDiagnosticsResult>("node.diagnostics", { includeLogs: false });
		expect(diag.activeProcessesCount).toBe(0);
	}, 90_000);

	it("clears a question when abort ends the waiting turn", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Question Abort",
		});
		await client.request("agent.attach", { agentId: agent.agentId });
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: {
				type: "prompt",
				message: `__FAUX_CALL_TOOL__ ask_user ${JSON.stringify({
					title: "Decision",
					questions: [{ id: "q1", prompt: "Which way?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }],
				})}`,
			},
		});
		const pending = await client.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).pendingRequests.length === 1,
			15_000,
			"one pending question",
		);
		expect((pending.agent as AgentInfo).pendingRequests[0]?.method).toBe("ask_user");
		const beforeAbort = client.inbox.messages.length;
		await client.request("agent.command", { agentId: agent.agentId, command: { type: "abort" } });
		let idle: AgentInfo | undefined;
		await until(
			() => {
				const status = client.inbox.messages
					.slice(beforeAbort)
					.find(
						(m) =>
							m.type === "agent.status" &&
							(m.agent as AgentInfo).agentId === agent.agentId &&
							(m.agent as AgentInfo).runState === "idle",
					);
				if (status) idle = status.agent as AgentInfo;
				return status !== undefined;
			},
			15_000,
			"idle after abort",
		);
		expect(idle?.pendingRequests).toEqual([]);
	}, 60_000);

	it("clears an answered question without a second status", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Question Answered",
		});
		await client.request("agent.attach", { agentId: agent.agentId });
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: {
				type: "prompt",
				message: `__FAUX_CALL_TOOL__ ask_user ${JSON.stringify({
					title: "Decision",
					questions: [{ id: "q1", prompt: "Which way?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }],
				})}`,
			},
		});
		const pending = await client.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).pendingRequests.length === 1,
			15_000,
			"pending question to answer",
		);
		const requestId = (pending.agent as AgentInfo).pendingRequests[0]!.id;
		const beforeAnswer = client.inbox.messages.length;
		await client.request("agent.respond", {
			agentId: agent.agentId,
			requestId,
			response: { answers: [{ questionId: "q1", selected: ["a"] }] },
		});
		let idle: AgentInfo | undefined;
		await until(
			() => {
				const status = client.inbox.messages
					.slice(beforeAnswer)
					.find(
						(m) =>
							m.type === "agent.status" &&
							(m.agent as AgentInfo).agentId === agent.agentId &&
							(m.agent as AgentInfo).runState === "idle",
					);
				if (status) idle = status.agent as AgentInfo;
				return status !== undefined;
			},
			15_000,
			"idle after answer",
		);
		expect(idle?.pendingRequests).toEqual([]);
	}, 60_000);

	it("clears a timed-out real question without a second status while another stays pending", async () => {
		const env = makeEnv({
			server: null,
			config: { sandbox: { enabled: false } },
			agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false },
		});
		env.restart({ agentOptions: { workerPath: writeTimeoutQuestionWorker(env.workspace.dir) } });
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Two Questions Real",
		});
		await client.request("agent.attach", { agentId: agent.agentId });
		const statusesFor = (): AgentInfo[] =>
			client.inbox.messages
				.filter((m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId)
				.map((m) => m.agent as AgentInfo);

		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "__FAUX_CALL_TOOL__ timed_questions {}" },
		});
		// The confirm is requested last, so the worker's `waiting_approval` status is the last frame with both pending.
		let baseline = -1;
		await until(
			() => {
				baseline = statusesFor().findIndex(
					(info) => info.runState === "waiting_approval" && info.pendingRequests.length === 2,
				);
				return baseline !== -1;
			},
			10_000,
			"two real pending questions",
		);
		const bothPending = statusesFor()[baseline]!;
		const [timedRequest, secondRequest] = bothPending.pendingRequests;
		const timedId = timedRequest!.id;
		const secondId = secondRequest!.id;
		expect(bothPending.pendingRequests.map((r) => r.title)).toEqual(["Timed question", "Second question"]);
		expect(timedRequest!.method).toBe("input");
		expect("timeout" in timedRequest! ? timedRequest.timeout : undefined).toBe(150);

		// The real worker's requestUi timeout timer closes only the timed request; its one `ui_request_closed`
		// frame removes it from the daemon's pendingRequests with exactly one status and no duplicate after it.
		await until(
			() => statusesFor().slice(baseline + 1).some((info) => info.pendingRequests.length === 1),
			10_000,
			"timed-out question cleared while the second stays pending",
		);
		const afterTimeout = statusesFor().slice(baseline + 1);
		expect(afterTimeout).toHaveLength(1);
		expect(afterTimeout[0]).toMatchObject({ runState: "waiting_approval", pendingRequests: [{ id: secondId }] });
		expect(afterTimeout[0]!.pendingRequests.some((r) => r.id === timedId)).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(statusesFor().length).toBe(baseline + 2);

		const beforeAnswer = statusesFor().length;
		await client.request("agent.respond", {
			agentId: agent.agentId,
			requestId: secondId,
			response: { confirmed: true },
		});
		let idle: AgentInfo | undefined;
		await until(
			() => {
				idle = statusesFor()
					.slice(beforeAnswer)
					.find((info) => info.runState === "idle" && info.pendingRequests.length === 0);
				return idle !== undefined;
			},
			10_000,
			"idle after the remaining real question is answered",
		);
		expect(idle?.pendingRequests).toEqual([]);
	}, 60_000);

	it("excludes prior-owner rows after /new rotation", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Processes New Session",
		});
		await client.request("agent.attach", { agentId: agent.agentId });

		await promptAndCollect(
			client,
			agent.agentId,
			`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({
				name: "old-task",
				kind: "task",
				command: `node -e "process.exit(0)"`,
			})}`,
		);
		await until(
			() =>
				processStatesFor(client, agent.agentId).some((event) =>
					(event.processes as Array<Record<string, unknown>>).some(
						(row) => row.name === "old-task" && row.owner === agent.sessionId && row.status === "exited",
					),
				),
			15_000,
			"old-task exited before /new",
		);

		const beforeRotateIndex = client.inbox.messages.length;
		const rotated = await client.request<{ response: { data?: { sessionId?: string } } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/new" },
		});
		const nextSessionId = rotated.response.data?.sessionId;
		expect(nextSessionId).toBeTruthy();
		expect(nextSessionId).not.toBe(agent.sessionId);
		await until(
			() =>
				client.inbox.messages.slice(beforeRotateIndex).some((message) => {
					if (message.type !== "agent.event" || message.agentId !== agent.agentId) return false;
					const event = message.event as { type?: string; processes?: unknown };
					return event.type === "processes_state" && Array.isArray(event.processes);
				}),
			10_000,
			"processes_state after /new rotation",
		);
		const postRotateRows = client.inbox.messages
			.slice(beforeRotateIndex)
			.flatMap((message) => {
				if (message.type !== "agent.event" || message.agentId !== agent.agentId) return [];
				const event = message.event as { type?: string; processes?: unknown };
				return event.type === "processes_state" && Array.isArray(event.processes)
					? (event.processes as Array<Record<string, unknown>>)
					: [];
			});
		expect(postRotateRows.some((row) => row.owner === agent.sessionId || row.name === "old-task")).toBe(false);
		const latestAfterRotate = client.inbox.messages
			.slice(beforeRotateIndex)
			.filter(
				(message) =>
					message.type === "agent.event" &&
					message.agentId === agent.agentId &&
					(message.event as { type?: string }).type === "processes_state",
			)
			.at(-1);
		expect((latestAfterRotate!.event as { processes: unknown[] }).processes).toEqual([]);
	}, 90_000);

	it("cleans up live service PIDs on unexpected worker crash", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Processes Crash Cleanup",
		});
		await client.request("agent.attach", { agentId: agent.agentId });
		await promptAndCollect(
			client,
			agent.agentId,
			`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({
				name: "crash-svc",
				kind: "service",
				command: `node -e "console.log('READY'); setInterval(()=>{}, 1000)"`,
				ready: { pattern: "READY" },
			})}`,
		);
		await until(
			() =>
				processStatesFor(client, agent.agentId).some((event) =>
					(event.processes as Array<Record<string, unknown>>).some(
						(row) => row.name === "crash-svc" && row.status === "ready" && typeof row.pid === "number",
					),
				),
			15_000,
			"crash-svc ready",
		);
		const serviceRow = processStatesFor(client, agent.agentId)
			.flatMap((event) => event.processes as Array<Record<string, unknown>>)
			.find((row) => row.name === "crash-svc" && row.status === "ready")!;
		const servicePid = Number(serviceRow.pid);
		try {
			expect(env.daemon.agents.activeProcessesCount()).toBe(1);
			process.kill(agent.pid!, "SIGKILL");
			await until(
				async () => {
					const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
					return agents.find((item) => item.agentId === agent.agentId)?.runState === "interrupted";
				},
				10_000,
				"worker interrupted after SIGKILL",
			);
			expect(env.daemon.agents.activeProcessesCount()).toBe(0);
			await until(
				() => {
					try {
						process.kill(-servicePid, 0);
						return false;
					} catch (error) {
						return (error as NodeJS.ErrnoException).code === "ESRCH";
					}
				},
				5_000,
				"crashed worker service process group reaped",
			);
		} finally {
			try {
				process.kill(-servicePid, "SIGKILL");
			} catch {
				/* already reaped */
			}
		}
	}, 90_000);

	it("queues a prompt without streamingBehavior when a process-exit notice starts a turn and runs it once", async () => {
		const env = makeEnv({
			server: null,
			config: { sandbox: { enabled: false } },
			agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false },
		});
		env.restart({ agentOptions: { workerPath: writeNoticeGateWorker(env.workspace.dir) } });
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Notice Prompt Race",
		});
		await client.request("agent.attach", { agentId: agent.agentId });

		const exitFlag = join(env.workspace.dir, "exit-quick-task.flag");
		const exitScript = join(env.workspace.dir, "wait-and-exit.mjs");
		writeFileSync(
			exitScript,
			`import { existsSync } from "node:fs";
const flag = process.argv[2];
const timer = setInterval(() => {
	if (existsSync(flag)) {
		clearInterval(timer);
		process.exit(0);
	}
}, 15);
`,
			"utf8",
		);
		await promptAndCollect(
			client,
			agent.agentId,
			`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({
				name: "quick-task",
				kind: "task",
				command: `node ${JSON.stringify(exitScript)} ${JSON.stringify(exitFlag)}`,
			})}`,
		);
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((item) => item.agentId === agent.agentId)?.runState === "idle";
			},
			10_000,
			"worker idle before triggering quick-task exit",
		);
		const heldWait = client.inbox.waitFor(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agent.agentId &&
				(m.event as { type?: string; message?: string }).type === "notify" &&
				(m.event as { message?: string }).message === "NOTICE_TURN_HELD",
			15_000,
			"process-event notice turn held in before_agent_start",
		);
		writeFileSync(exitFlag, "exit\n", "utf8");
		await heldWait;

		// At this exact point Pi has already started the notice turn (isStreaming === true)
		// while agent_start has not fired yet, so the daemon and browser still see runState === "idle"
		// and the web composer dispatches `{ type: "prompt" }` with no `streamingBehavior`.
		const beforeList = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(beforeList.agents.find((item) => item.agentId === agent.agentId)?.runState).toBe("idle");

		const ownerText = "owner follow-up during process notice";
		const queued = await client.request<{ response: { data?: Record<string, unknown> }; agent?: AgentInfo }>(
			"agent.command",
			{
				agentId: agent.agentId,
				command: { type: "prompt", message: ownerText, messageId: "owner-notice-race-1" },
			},
		);
		expect(queued.response.data?.disposition).toBe("queued");
		expect(queued.agent?.runState).toBe("running");

		// Duplicate messageId replay must not queue the message a second time.
		const replay = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: ownerText, messageId: "owner-notice-race-1" },
		});
		expect(replay.response.data?.disposition).toBe("queued");

		// A subsequent default owner steer must not overtake the earlier raced prompt.
		const secondOwnerText = "subsequent default steer after raced prompt";
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "steer", message: secondOwnerText },
		});

		const settledIdle = client.inbox.next(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).runState === "idle",
			15_000,
			"idle after notice turn and queued owner prompts finish",
		);
		const releaseReply = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/release-notice" },
		});
		expect(releaseReply.response.data?.disposition).toBe("handled");
		await settledIdle;

		// Inspect the persisted branch from a fresh attach: notice ran, then ownerText, then secondOwnerText, each once.
		const inspector = env.connect("admin");
		const attached = await inspector.request<{ entries: Array<{ type: string; customType?: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } }> }>(
			"agent.attach",
			{ agentId: agent.agentId },
		);
		const textOf = (entry: (typeof attached.entries)[number]): string =>
			Array.isArray(entry.message?.content)
				? entry.message.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
				: "";
		const noticeIndex = attached.entries.findIndex(
			(e) => e.type === "custom_message" && e.customType === "process-event",
		);
		expect(noticeIndex).toBeGreaterThan(-1);
		const ownerIndices = attached.entries
			.map((e, i) => (e.type === "message" && e.message?.role === "user" && textOf(e) === ownerText ? i : -1))
			.filter((i) => i !== -1);
		expect(ownerIndices).toHaveLength(1);
		const ownerIndex = ownerIndices[0]!;
		expect(ownerIndex).toBeGreaterThan(noticeIndex);
		const secondOwnerIndices = attached.entries
			.map((e, i) => (e.type === "message" && e.message?.role === "user" && textOf(e) === secondOwnerText ? i : -1))
			.filter((i) => i !== -1);
		expect(secondOwnerIndices).toHaveLength(1);
		const secondOwnerIndex = secondOwnerIndices[0]!;
		expect(secondOwnerIndex).toBeGreaterThan(ownerIndex);
		const replyAfterSecond = attached.entries
			.slice(secondOwnerIndex + 1)
			.find((e) => e.type === "message" && e.message?.role === "assistant");
		expect(replyAfterSecond).toBeDefined();
		expect(textOf(replyAfterSecond!)).toContain("faux reply");
	}, 60_000);

	it("queues a prompt during an in-flight tool call without injecting a synthetic interrupted toolResult or clobbering waiting_input", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Prompt During Tool",
		});
		await client.request("agent.attach", { agentId: agent.agentId });

		await client.request("agent.command", {
			agentId: agent.agentId,
			command: {
				type: "prompt",
				message: `__FAUX_CALL_TOOL__ ask_user ${JSON.stringify({
					title: "Decision",
					questions: [{ id: "q1", prompt: "Pick one", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] }],
				})}`,
			},
		});
		const waiting = await client.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).runState === "waiting_input" &&
				(m.agent as AgentInfo).pendingRequests.length === 1,
			15_000,
			"waiting_input for ask_user",
		);
		const requestId = (waiting.agent as AgentInfo).pendingRequests[0]!.id;

		const queuedText = "follow-up sent while ask_user is open";
		const queued = await client.request<{ response: { data?: Record<string, unknown> }; agent?: AgentInfo }>(
			"agent.command",
			{
				agentId: agent.agentId,
				command: { type: "prompt", message: queuedText },
			},
		);
		expect(queued.response.data?.disposition).toBe("queued");
		expect(queued.agent?.runState).toBe("waiting_input");
		expect(queued.agent?.pendingRequests.map((r) => r.id)).toEqual([requestId]);

		const idleAfterAll = client.inbox.next(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).runState === "idle",
			15_000,
			"idle after ask_user answer and queued prompt",
		);
		await client.request("agent.respond", {
			agentId: agent.agentId,
			requestId,
			response: { answers: [{ questionId: "q1", selected: ["a"] }] },
		});
		await idleAfterAll;

		const inspector = env.connect("admin");
		const attached = await inspector.request<{
			entries: Array<{
				type: string;
				message?: { role?: string; isError?: boolean; content?: Array<{ type?: string; text?: string }> };
			}>;
		}>("agent.attach", { agentId: agent.agentId });
		const textOf = (entry: (typeof attached.entries)[number]): string =>
			Array.isArray(entry.message?.content)
				? entry.message.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
				: "";
		const toolResults = attached.entries.filter((e) => e.type === "message" && e.message?.role === "toolResult");
		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]!.message?.isError).toBe(false);
		expect(textOf(toolResults[0]!)).not.toContain("Interrupted: agent host exited");
		expect(textOf(toolResults[0]!)).toContain("Alpha");

		const queuedUsers = attached.entries.filter(
			(e) => e.type === "message" && e.message?.role === "user" && textOf(e) === queuedText,
		);
		expect(queuedUsers).toHaveLength(1);
		const lastEntry = attached.entries.at(-1);
		expect(lastEntry?.type).toBe("message");
		expect(lastEntry?.message?.role).toBe("assistant");
		expect(textOf(lastEntry!)).toContain("faux reply");
	}, 60_000);

	it("starts a turn when steer or follow_up arrives after the worker has already become idle", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Steer FollowUp When Idle",
		});
		await client.request("agent.attach", { agentId: agent.agentId });

		for (const [type, text] of [
			["steer", "steer after turn ended"],
			["follow_up", "follow_up after turn ended"],
		] as const) {
			const idleWait = client.inbox.next(
				(m) =>
					m.type === "agent.status" &&
					(m.agent as AgentInfo).agentId === agent.agentId &&
					(m.agent as AgentInfo).runState === "idle",
				15_000,
				`idle after ${type} on idle worker`,
			);
			const res = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type, message: text },
			});
			expect(res.response.data?.disposition).toBe("started");
			await idleWait;
		}

		const inspector = env.connect("admin");
		const attached = await inspector.request<{
			entries: Array<{ type: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } }>;
		}>("agent.attach", { agentId: agent.agentId });
		const userTexts = attached.entries
			.filter((e) => e.type === "message" && e.message?.role === "user")
			.map((e) => (e.message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(""));
		expect(userTexts).toEqual(["steer after turn ended", "follow_up after turn ended"]);
	}, 60_000);

	it("does not abort or end a running turn when /compact is sent as steer", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Steer Slash Command",
		});
		await client.request("agent.attach", { agentId: agent.agentId });

		await client.request("agent.command", {
			agentId: agent.agentId,
			command: {
				type: "prompt",
				message: `__FAUX_CALL_TOOL__ ask_user ${JSON.stringify({
					title: "Keep going",
					questions: [{ id: "q1", prompt: "Choose", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] }],
				})}`,
			},
		});
		const waiting = await client.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).runState === "waiting_input" &&
				(m.agent as AgentInfo).pendingRequests.length === 1,
			15_000,
			"waiting_input before /compact steer",
		);
		const requestId = (waiting.agent as AgentInfo).pendingRequests[0]!.id;

		// /compact typed while the agent is working arrives as steer: it must queue for the model
		// without invoking compactSession() or aborting the active turn.
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "steer", message: "/compact" },
		});

		const duringList = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
		const liveAgent = duringList.agents.find((item) => item.agentId === agent.agentId);
		expect(liveAgent?.runState).toBe("waiting_input");
		expect(liveAgent?.pendingRequests.map((r) => r.id)).toEqual([requestId]);

		const idleAfterAll = client.inbox.next(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).runState === "idle",
			15_000,
			"idle after answering ask_user and draining steered /compact",
		);
		await client.request("agent.respond", {
			agentId: agent.agentId,
			requestId,
			response: { answers: [{ questionId: "q1", selected: ["a"] }] },
		});
		await idleAfterAll;

		const inspector = env.connect("admin");
		const attached = await inspector.request<{
			entries: Array<{
				type: string;
				message?: { role?: string; isError?: boolean; content?: Array<{ type?: string; text?: string }> };
			}>;
		}>("agent.attach", { agentId: agent.agentId });
		const textOf = (entry: (typeof attached.entries)[number]): string =>
			Array.isArray(entry.message?.content)
				? entry.message.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
				: "";
		expect(attached.entries.some((e) => e.type === "compaction")).toBe(false);
		const toolResults = attached.entries.filter((e) => e.type === "message" && e.message?.role === "toolResult");
		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]!.message?.isError).toBe(false);
		expect(textOf(toolResults[0]!)).toContain("Alpha");
		const compactIndex = attached.entries.findIndex(
			(e) => e.type === "message" && e.message?.role === "user" && textOf(e) === "/compact",
		);
		expect(compactIndex).toBeGreaterThan(-1);
		const replyAfterCompact = attached.entries
			.slice(compactIndex + 1)
			.find((e) => e.type === "message" && e.message?.role === "assistant");
		expect(replyAfterCompact).toBeDefined();
		expect(textOf(replyAfterCompact!)).toContain("faux reply");
	}, 60_000);

	it("still executes faux-provider tool directives when a steered process-event notice lands before the first model call", async () => {
		const env = makeEnv({
			server: null,
			config: { sandbox: { enabled: false } },
			agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false },
		});
		env.restart({ agentOptions: { workerPath: writeNoticeGateWorker(env.workspace.dir) } });
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Steered Notice Faux Directive",
		});
		await client.request("agent.attach", { agentId: agent.agentId });

		const reply = await promptAndCollect(client, agent.agentId, "__FAUX_CALL_TOOL__ steer_probe {}");
		expect(reply).toContain('"toolName":"steer_probe"');
		expect(reply).toContain('\\"probed\\":true');

		const inspector = env.connect("admin");
		const attached = await inspector.request<{
			entries: Array<{ type: string; customType?: string; message?: { role?: string; toolName?: string } }>;
		}>("agent.attach", { agentId: agent.agentId });
		expect(attached.entries.some((e) => e.type === "custom_message" && e.customType === "process-event")).toBe(true);
		expect(
			attached.entries.some((e) => e.type === "message" && e.message?.role === "toolResult" && e.message?.toolName === "steer_probe"),
		).toBe(true);
	}, 60_000);

	it("runs both prompts once in order when two messages arrive together while a sleeping agent wakes up", async () => {
		const env = makeEnv({
			server: null,
			config: { sandbox: { enabled: false } },
			agentOptions: {
				workerPath: REAL_AGENT_WORKER,
				injectFauxProvider: true,
				skipAgentModules: false,
				idleHibernateMs: 250,
			},
		});
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Wake Concurrent Prompts",
		});
		await client.request("agent.attach", { agentId: agent.agentId });

		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				const info = agents.find((item) => item.agentId === agent.agentId);
				return info?.runState === "hibernated" && info.pid === undefined;
			},
			10_000,
			"agent hibernated before concurrent wake prompts",
		);

		const firstText = "first message while sleeping agent wakes";
		const secondText = "second message while sleeping agent wakes";
		const beforeWake = client.inbox.messages.length;
		const [firstRes, secondRes] = await Promise.all([
			client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: firstText },
			}),
			client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: secondText },
			}),
		]);
		expect(firstRes.response.data?.disposition).toBe("started");
		expect(["queued", "started"]).toContain(secondRes.response.data?.disposition);

		await until(
			() => {
				const slice = client.inbox.messages.slice(beforeWake);
				const secondAppendedIdx = slice.findIndex((m) => {
					if (m.type !== "agent.event" || m.agentId !== agent.agentId) return false;
					const ev = m.event as { type?: string; entry?: { type?: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } } };
					if (ev.type !== "entry_appended" || ev.entry?.type !== "message" || ev.entry.message?.role !== "user") return false;
					const text = (ev.entry.message.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
					return text === secondText;
				});
				if (secondAppendedIdx === -1) return false;
				const assistantAfterSecondIdx = slice.findIndex((m, idx) => {
					if (idx <= secondAppendedIdx || m.type !== "agent.event" || m.agentId !== agent.agentId) return false;
					const ev = m.event as { type?: string; entry?: { type?: string; message?: { role?: string } } };
					return ev.type === "entry_appended" && ev.entry?.type === "message" && ev.entry.message?.role === "assistant";
				});
				if (assistantAfterSecondIdx === -1) return false;
				const statuses = slice
					.filter((m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId)
					.map((m) => (m.agent as AgentInfo).runState);
				const lastState = statuses.at(-1);
				return statuses.includes("running") && (lastState === "idle" || lastState === "hibernated");
			},
			15_000,
			"agent settled to idle after both waking prompts ran",
		);

		const inspector = env.connect("admin");
		const attached = await inspector.request<{
			entries: Array<{ type: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } }>;
		}>("agent.attach", { agentId: agent.agentId });
		const textOf = (entry: (typeof attached.entries)[number]): string =>
			Array.isArray(entry.message?.content)
				? entry.message.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
				: "";
		const userEntries = attached.entries
			.map((entry, index) => (entry.type === "message" && entry.message?.role === "user" ? { index, text: textOf(entry) } : null))
			.filter((item): item is { index: number; text: string } => item !== null);
		expect(userEntries.map((item) => item.text)).toEqual([firstText, secondText]);
		const secondIndex = userEntries[1]!.index;
		const replyAfterSecond = attached.entries
			.slice(secondIndex + 1)
			.find((e) => e.type === "message" && e.message?.role === "assistant");
		expect(replyAfterSecond).toBeDefined();
		expect(textOf(replyAfterSecond!)).toContain("faux reply");
	}, 60_000);

	it("refuses a message during /compact immediately without running it afterwards, and does not block behind an extension command dialog", async () => {
		const savedTimeout = timing.agentCommandTimeoutMs;
		try {
			const env = makeEnv({
				server: null,
				config: { sandbox: { enabled: false } },
				agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false },
			});
			env.restart({ agentOptions: { workerPath: writeNoticeGateWorker(env.workspace.dir) } });
			const client = env.connect("admin");
			const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: env.workspace.dir },
				name: "Compact And Ext Command Slot",
			});
			await client.request("agent.attach", { agentId: agent.agentId });

			// Seed enough history so prepareCompaction finds a cut point (> 20k keepRecentTokens in turn-two alone).
			await promptAndCollect(client, agent.agentId, `turn-one ${"a".repeat(100_000)}`);
			await promptAndCollect(client, agent.agentId, `turn-two ${"b".repeat(100_000)}`);

			const compactHeld = client.inbox.waitFor(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === agent.agentId &&
					(m.event as { type?: string; message?: string }).type === "notify" &&
					(m.event as { message?: string }).message === "COMPACT_HELD",
				15_000,
				"compaction held in session_before_compact",
			);
			const compactPromise = client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: "/compact" },
			});
			compactPromise.catch(() => {});
			await compactHeld;

			// Short command timeout: a prompt sent during /compact must be refused immediately,
			// never wait behind /compact until agentCommandTimeoutMs expires and run afterwards.
			timing.agentCommandTimeoutMs = 1_500;
			const blockedText = "message during active compaction";
			const err = await client.requestError("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: blockedText },
			});
			expect(err.message).toContain("Cannot submit a prompt while compaction is in progress");
			expect(err.message).not.toContain("timed out");

			// Release compaction via extension command (which must also not be stuck behind /compact).
			const releaseRes = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: "/release-compact" },
			});
			expect(releaseRes.response.data?.disposition).toBe("handled");
			const compactRes = await compactPromise;
			expect(compactRes.response.data?.handledCommand).toBe("compact");

			// Verify /compact succeeded and the refused prompt did not run afterwards.
			const inspector = env.connect("admin");
			const attachedAfterCompact = await inspector.request<{
				entries: Array<{ type: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } }>;
			}>("agent.attach", { agentId: agent.agentId });
			const textOf = (entry: (typeof attachedAfterCompact.entries)[number]): string =>
				Array.isArray(entry.message?.content)
					? entry.message.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
					: "";
			expect(attachedAfterCompact.entries.some((e) => e.type === "compaction")).toBe(true);
			expect(attachedAfterCompact.entries.some((e) => e.type === "message" && e.message?.role === "user" && textOf(e) === blockedText)).toBe(false);

			// Extension command opening a dialog must also release the slot immediately so a follow-up prompt does not time out.
			const extUiWait = client.inbox.waitFor(
				(m) =>
					m.type === "agent.status" &&
					(m.agent as AgentInfo).agentId === agent.agentId &&
					(m.agent as AgentInfo).pendingRequests.some((r) => r.title === "Hold Extension"),
				10_000,
				"Hold Extension dialog open",
			);
			const extRes = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: "/hold-ext" },
			});
			expect(extRes.response.data?.disposition).toBe("waiting_ui");
			const extStatus = await extUiWait;
			const extReqId = (extStatus.agent as AgentInfo).pendingRequests.find((r) => r.title === "Hold Extension")!.id;

			const duringExtText = "prompt while extension dialog is open";
			const reply = await promptAndCollect(client, agent.agentId, duringExtText);
			expect(reply).toContain("faux reply");

			await client.request("agent.respond", {
				agentId: agent.agentId,
				requestId: extReqId,
				response: { confirmed: true },
			});
		} finally {
			timing.agentCommandTimeoutMs = savedTimeout;
		}
	}, 60_000);

	it("answers a message behind an open project-trust dialog as waiting_ui without timing out and runs it once afterwards", async () => {
		const savedTimeout = timing.agentCommandTimeoutMs;
		try {
			const env = realWorkerEnv();
			mkdirSync(join(env.workspace.dir, ".agents", "skills"), { recursive: true });
			const client = env.connect("admin");
			const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: env.workspace.dir },
				name: "Held Behind Trust Dialog",
			});
			await client.request("agent.attach", { agentId: agent.agentId });

			timing.agentCommandTimeoutMs = 1_500;
			const trustWait = client.inbox.waitFor(
				(m) =>
					m.type === "agent.status" &&
					(m.agent as AgentInfo).agentId === agent.agentId &&
					(m.agent as AgentInfo).pendingRequests.some((r) => r.method === "confirm" && r.title === "Trust project resources?"),
				10_000,
				"project trust confirm card",
			);
			const firstText = "first prompt opening project trust";
			const firstRes = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: firstText },
			});
			expect(firstRes.response.data?.disposition).toBe("waiting_ui");
			const trustStatus = await trustWait;
			const trustReqId = (trustStatus.agent as AgentInfo).pendingRequests.find((r) => r.title === "Trust project resources?")!.id;

			// Second prompt arrives while the owner has not yet answered the trust dialog:
			// it must be answered immediately as waiting_ui (never timing out after agentCommandTimeoutMs)
			// and run once in order after the dialog is approved.
			const secondText = "second prompt behind project trust";
			const secondRes = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: secondText },
			});
			expect(secondRes.response.data?.disposition).toBe("waiting_ui");

			const beforeApprove = client.inbox.messages.length;
			await client.request("agent.respond", {
				agentId: agent.agentId,
				requestId: trustReqId,
				response: { confirmed: true },
			});
			await until(
				() => {
					const slice = client.inbox.messages.slice(beforeApprove);
					const secondIdx = slice.findIndex((m) => {
						if (m.type !== "agent.event" || m.agentId !== agent.agentId) return false;
						const ev = m.event as { type?: string; entry?: { type?: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } } };
						if (ev.type !== "entry_appended" || ev.entry?.type !== "message" || ev.entry.message?.role !== "user") return false;
						return (ev.entry.message.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("") === secondText;
					});
					if (secondIdx === -1) return false;
					const hasReply = slice.slice(secondIdx + 1).some((m) => {
						if (m.type !== "agent.event" || m.agentId !== agent.agentId) return false;
						const ev = m.event as { type?: string; entry?: { type?: string; message?: { role?: string } } };
						return ev.type === "entry_appended" && ev.entry?.type === "message" && ev.entry.message?.role === "assistant";
					});
					if (!hasReply) return false;
					const statuses = slice
						.filter((m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId)
						.map((m) => (m.agent as AgentInfo).runState);
					return statuses.at(-1) === "idle";
				},
				15_000,
				"both prompts ran and settled to idle after trust approval",
			);

			const inspector = env.connect("admin");
			const attached = await inspector.request<{
				entries: Array<{ type: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } }>;
			}>("agent.attach", { agentId: agent.agentId });
			const textOf = (entry: (typeof attached.entries)[number]): string =>
				Array.isArray(entry.message?.content)
					? entry.message.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
					: "";
			const userTexts = attached.entries
				.filter((e) => e.type === "message" && e.message?.role === "user")
				.map(textOf);
			expect(userTexts).toEqual([firstText, secondText]);
		} finally {
			timing.agentCommandTimeoutMs = savedTimeout;
		}
	}, 60_000);

	it("holds a message behind initialPrompt project-trust dialog as waiting_ui and runs both once in order", async () => {
		const savedTimeout = timing.agentCommandTimeoutMs;
		try {
			const env = realWorkerEnv();
			mkdirSync(join(env.workspace.dir, ".agents", "skills"), { recursive: true });
			const client = env.connect("admin");

			timing.agentCommandTimeoutMs = 1_500;
			const firstText = "initial prompt opening project trust";
			const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: env.workspace.dir },
				name: "InitialPrompt Trust Race",
				initialPrompt: { message: firstText },
			});
			await client.request("agent.attach", { agentId: agent.agentId });

			let trustReqId = "";
			await until(
				async () => {
					const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
					const req = agents
						.find((item) => item.agentId === agent.agentId)
						?.pendingRequests.find((r) => r.method === "confirm" && r.title === "Trust project resources?");
					if (req) trustReqId = req.id;
					return Boolean(req);
				},
				10_000,
				"initialPrompt project trust confirm card",
			);

			const secondText = "second prompt during initialPrompt trust dialog";
			const secondRes = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: secondText },
			});
			expect(secondRes.response.data?.disposition).toBe("waiting_ui");

			const beforeApprove = client.inbox.messages.length;
			await client.request("agent.respond", {
				agentId: agent.agentId,
				requestId: trustReqId,
				response: { confirmed: true },
			});
			await until(
				() => {
					const slice = client.inbox.messages.slice(beforeApprove);
					const secondIdx = slice.findIndex((m) => {
						if (m.type !== "agent.event" || m.agentId !== agent.agentId) return false;
						const ev = m.event as { type?: string; entry?: { type?: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } } };
						if (ev.type !== "entry_appended" || ev.entry?.type !== "message" || ev.entry.message?.role !== "user") return false;
						return (ev.entry.message.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("") === secondText;
					});
					if (secondIdx === -1) return false;
					const hasReply = slice.slice(secondIdx + 1).some((m) => {
						if (m.type !== "agent.event" || m.agentId !== agent.agentId) return false;
						const ev = m.event as { type?: string; entry?: { type?: string; message?: { role?: string } } };
						return ev.type === "entry_appended" && ev.entry?.type === "message" && ev.entry.message?.role === "assistant";
					});
					if (!hasReply) return false;
					const statuses = slice
						.filter((m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId)
						.map((m) => (m.agent as AgentInfo).runState);
					return statuses.at(-1) === "idle";
				},
				15_000,
				"initialPrompt and follow-up prompt settled to idle after trust approval",
			);

			const inspector = env.connect("admin");
			const attached = await inspector.request<{
				entries: Array<{ type: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } }>;
			}>("agent.attach", { agentId: agent.agentId });
			const textOf = (entry: (typeof attached.entries)[number]): string =>
				Array.isArray(entry.message?.content)
					? entry.message.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
					: "";
			const userTexts = attached.entries
				.filter((e) => e.type === "message" && e.message?.role === "user")
				.map(textOf);
			expect(userTexts).toEqual([firstText, secondText]);
		} finally {
			timing.agentCommandTimeoutMs = savedTimeout;
		}
	}, 60_000);
});

describe("agent.attach snapshot replay & cache invalidation", () => {
	const spawnMock = async (env: DaemonTestEnv, client: InnerClient, name = "Replay") => {
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name,
		});
		return agent;
	};

	it("replays cached processes_state and orchestration_state to a late-attaching browser immediately", async () => {
		const env = makeEnv({ server: null, agentOptions: { workerPath: MOCK_AGENT_WORKER } });
		const client = env.connect("admin");
		const agent = await spawnMock(env, client);
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "EMIT_CACHED_SNAPSHOTS" },
		});

		const late = env.connect("admin");
		const before = late.inbox.messages.length;
		await late.request("agent.attach", { agentId: agent.agentId });
		const replayed = late.inbox.messages
			.slice(before)
			.filter((m) => m.type === "agent.event" && m.agentId === agent.agentId)
			.map((m) => m.event as AgentEventPayload);
		const processesEvent = replayed.find((ev) => ev.type === "processes_state") as
			| AgentProcessesStateEvent
			| undefined;
		expect(processesEvent).toBeDefined();
		expect(processesEvent!.processes).toEqual([
			expect.objectContaining({
				id: "p_snap",
				name: "dev",
				status: "ready",
				owner: agent.sessionId,
				urls: ["http://127.0.0.1:5173"],
			}),
		]);
		expect(processesEvent!.processes[0]).not.toHaveProperty("pid");
		const orchestrationEvent = replayed.find((ev) => ev.type === "orchestration_state") as
			| { snapshot?: OrchestrationStateSnapshot }
			| undefined;
		expect(orchestrationEvent).toBeDefined();
		expect(isOrchestrationStateSnapshot(orchestrationEvent!.snapshot)).toBe(true);
		expect(orchestrationEvent!.snapshot!.workers.some((worker) => worker.id === "w_snap")).toBe(true);
		for (const event of replayed) {
			expect(parseNodeMessage({ type: "agent.event", agentId: agent.agentId, event })).toMatchObject({ ok: true });
		}
	});

	it("clears cached snapshots on linked-session rotation", async () => {
		const env = makeEnv({ server: null, agentOptions: { workerPath: MOCK_AGENT_WORKER } });
		const client = env.connect("admin");
		const agent = await spawnMock(env, client, "Rotation");
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "EMIT_CACHED_SNAPSHOTS" },
		});
		const rotated = await client.request<{ response: { data?: { sessionId?: string } } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "ROTATE_SESSION" },
		});
		expect(rotated.response.data?.sessionId).toBeTruthy();
		expect(rotated.response.data?.sessionId).not.toBe(agent.sessionId);

		const late = env.connect("admin");
		await late.request("agent.attach", { agentId: agent.agentId });
		expect(snapshotEventsFor(late, agent.agentId)).toEqual([]);
	});

	it("clears cached snapshots on unexpected worker crash/exit", async () => {
		const env = makeEnv({ server: null, agentOptions: { workerPath: MOCK_AGENT_WORKER } });
		const client = env.connect("admin");
		const agent = await spawnMock(env, client, "Crash");
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "EMIT_CACHED_SNAPSHOTS" },
		});
		expect(typeof agent.pid).toBe("number");
		process.kill(agent.pid!, "SIGKILL");
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				return agents.find((item) => item.agentId === agent.agentId)?.runState === "interrupted";
			},
			10_000,
			"agent interrupted after SIGKILL",
		);
		const late = env.connect("admin");
		await late.request("agent.attach", { agentId: agent.agentId });
		expect(snapshotEventsFor(late, agent.agentId)).toEqual([]);
	});

	it("clears cached snapshots on hibernation", async () => {
		const env = makeEnv({
			server: null,
			agentOptions: { workerPath: MOCK_AGENT_WORKER, idleHibernateMs: 150 },
		});
		const client = env.connect("admin");
		const agent = await spawnMock(env, client, "Hibernate");
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "EMIT_CACHED_SNAPSHOTS" },
		});
		await until(
			async () => {
				const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list", {});
				const info = agents.find((item) => item.agentId === agent.agentId);
				return info?.runState === "hibernated" && info.pid === undefined;
			},
			10_000,
			"agent hibernated",
		);
		const late = env.connect("admin");
		await late.request("agent.attach", { agentId: agent.agentId });
		expect(snapshotEventsFor(late, agent.agentId)).toEqual([]);
	});

	it("keeps peer A sequence contiguous when peer B attaches and avoids duplicate replay on repeat attach", async () => {
		const env = makeEnv({ server: null, agentOptions: { workerPath: MOCK_AGENT_WORKER } });
		const clientA = env.connect("admin");
		const agent = await spawnMock(env, clientA, "Two Peer");
		await clientA.request("agent.attach", { agentId: agent.agentId });
		await clientA.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "EMIT_CACHED_SNAPSHOTS" },
		});
		const eventsFor = (client: InnerClient) =>
			client.inbox.messages.filter((m) => m.type === "agent.event" && m.agentId === agent.agentId);
		expect(eventsFor(clientA).map((m) => m.seq)).toEqual([1, 2]);

		const clientB = env.connect("admin");
		const bBefore = clientB.inbox.messages.length;
		await clientB.request("agent.attach", { agentId: agent.agentId });
		const bReplay = clientB.inbox.messages
			.slice(bBefore)
			.filter((m) => m.type === "agent.event" && m.agentId === agent.agentId);
		expect(bReplay.map((m) => (m.event as { type?: string }).type)).toEqual([
			"processes_state",
			"orchestration_state",
		]);
		expect(bReplay.map((m) => m.seq)).toEqual([1, 2]);

		// Repeat attach from an already-attached peer must not replay duplicates or advance sequence numbers.
		const aCountBefore = eventsFor(clientA).length;
		await clientA.request("agent.attach", { agentId: agent.agentId });
		expect(eventsFor(clientA).length).toBe(aCountBefore);
		expect(eventsFor(clientA).map((m) => m.seq)).toEqual([1, 2]);

		await clientA.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "EMIT_CACHED_SNAPSHOTS" },
		});
		expect(eventsFor(clientA).map((m) => m.seq)).toEqual([1, 2, 3, 4]);
		expect(eventsFor(clientB).map((m) => m.seq)).toEqual([1, 2, 3, 4]);
	});

	it("preserves live caches when a busy resume is refused", async () => {
		const env = makeEnv({ server: null, agentOptions: { workerPath: MOCK_AGENT_WORKER } });
		const client = env.connect("admin");
		const agent = await spawnMock(env, client, "Busy Resume");
		const rotated = await client.request<{ response: { data?: { sessionId?: string } } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "ROTATE_SESSION" },
		});
		const currentSessionId = rotated.response.data?.sessionId;
		expect(currentSessionId).toBeTruthy();
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "EMIT_CACHED_SNAPSHOTS" },
		});
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "SET_DESCENDANTS 1" },
		});
		const refused = await client.requestError("agent.resume", { sessionId: agent.sessionId });
		expect(refused.code).toBe("busy");

		const late = env.connect("admin");
		await late.request("agent.attach", { agentId: agent.agentId });
		const replayed = snapshotEventsFor(late, agent.agentId);
		expect(replayed.some((event) => event.type === "processes_state")).toBe(true);
		const orchestration = replayed.find((event) => event.type === "orchestration_state") as
			| { snapshot?: OrchestrationStateSnapshot }
			| undefined;
		expect(orchestration).toBeDefined();
		expect(orchestration!.snapshot?.sessionId).toBe(currentSessionId);
	});

	it("compacts oversized orchestration_state replay within the frame budget", async () => {
		const env = makeEnv({ server: null, agentOptions: { workerPath: MOCK_AGENT_WORKER } });
		const client = env.connect("admin");
		const agent = await spawnMock(env, client, "Large Replay");
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "EMIT_LARGE_ORCHESTRATION_SNAPSHOT" },
		});
		const late = env.connect("admin");
		const before = late.inbox.messages.length;
		await late.request("agent.attach", { agentId: agent.agentId });
		const messages = late.inbox.messages
			.slice(before)
			.filter((m) => m.type === "agent.event" && m.agentId === agent.agentId);
		expect(messages.length).toBeGreaterThan(0);
		for (const message of messages) {
			expect(Buffer.byteLength(JSON.stringify(message), "utf8")).toBeLessThanOrEqual(producerJsonBudgetForFrame());
			expect(parseNodeMessage(message)).toMatchObject({ ok: true });
		}
		const orchestrationMessage = messages.find(
			(m) => (m.event as { type?: string }).type === "orchestration_state",
		);
		expect(orchestrationMessage).toBeDefined();
		const snapshot = (orchestrationMessage!.event as { snapshot?: OrchestrationStateSnapshot }).snapshot;
		expect(isOrchestrationStateSnapshot(snapshot)).toBe(true);
		expect(snapshot!.workers).toHaveLength(12);
		for (const worker of snapshot!.workers) {
			expect(worker.id).toMatch(/^w_big_\d+$/);
			expect((worker.output ?? "").length).toBeLessThanOrEqual(1_100);
		}
	});
});
