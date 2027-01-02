/**
 * Deterministic lightweight `agent-host` IPC worker fixture for fast, hermetic Vitest testing of
 * `AgentManager` pool mechanics: SIGKILL `host_exit` isolation, trailing `toolCall` non-replay repair,
 * 33rd FIFO queueing, low-RAM eviction, 2 MiB oversized entry stubs & chunked `entry_read`, 33 ms delta
 * coalescing barrier flush, clean hibernation, IPC-only host-config (no ambient PIKA_TOKEN), and all 10 commands.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const disabledChdir = Object.assign(
	() => {
		throw new Error("chdir disabled");
	},
	{ disabled: true },
);
process.chdir = disabledChdir;

let init = null;
let currentSessionId = "";
let sessionFile = "";
let leafId = null;
let entryCounter = 0;
let pendingUi = null;
let rawDeltas = 0;
let coalescedFrames = 0;
let idleTimer = null;
let activeDescendants = 0;
let declineNextHibernate = false;
let skipHibernatingFrame = false;
let rotationCounter = 0;
let currentConversationTools = null;
let loadedConversationTools = null;
let currentServiceTier;

function send(msg) {
	if (typeof process.send === "function" && process.connected) {
		process.send(msg);
	}
}

function appendEntry(entry) {
	const id = entry.id || `e${++entryCounter}`;
	const full = { ...entry, id, parentId: entry.parentId !== undefined ? entry.parentId : leafId, timestamp: new Date().toISOString() };
	appendFileSync(sessionFile, `${JSON.stringify(full)}\n`, "utf8");
	leafId = id;
	return full;
}

function readBranchEntries() {
	if (!existsSync(sessionFile)) return [];
	const lines = readFileSync(sessionFile, "utf8").split("\n").filter(Boolean);
	const out = [];
	for (const line of lines) {
		try {
			const parsed = JSON.parse(line);
			if (parsed.type !== "session") out.push(parsed);
		} catch {
			/* ignore */
		}
	}
	return out;
}

function repairTrailingToolCalls() {
	const entries = readBranchEntries();
	const unmatched = new Map();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message || {};
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			unmatched.clear();
			for (const block of msg.content) {
				if (block && block.type === "toolCall" && typeof block.id === "string") {
					unmatched.set(block.id, block.name || "tool");
				}
			}
		} else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
			unmatched.delete(msg.toolCallId);
		} else if (msg.role === "user") {
			unmatched.clear();
		}
	}
	const repaired = [];
	for (const [toolCallId, toolName] of unmatched.entries()) {
		appendEntry({
			type: "message",
			message: {
				role: "toolResult",
				toolCallId,
				toolName,
				content: [{ type: "text", text: "Interrupted: agent host exited before tool completed." }],
				isError: true,
				timestamp: Date.now(),
			},
		});
		repaired.push(toolCallId);
	}
	return repaired;
}

function armIdleHibernate() {
	if (idleTimer) clearTimeout(idleTimer);
	if (activeDescendants > 0) return;
	const ms = init?.idleHibernateMs;
	if (!ms || !Number.isFinite(ms) || ms <= 0 || ms > 60_000) return;
	idleTimer = setTimeout(() => {
		if (activeDescendants > 0) return;
		if (!skipHibernatingFrame) {
			send({ type: "hibernating" });
		}
		process.exit(0);
	}, ms);
	idleTimer.unref();
}

function rotateSession(customId) {
	rotationCounter += 1;
	const nextId = customId || `${init.rootSessionId}_rot${rotationCounter}`;
	currentSessionId = nextId;
	sessionFile = join(init.sessionDir, `${nextId}.jsonl`);
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: nextId, timestamp: new Date().toISOString(), cwd: init.cwd })}\n`,
		"utf8",
	);
	leafId = null;
	entryCounter = 0;
	return { sessionId: currentSessionId, sessionFile };
}

function handlePrompt(text, reqId) {
	const reply = (data) => {
		if (reqId) {
			send({ type: "command_reply", reqId, ok: true, data });
		} else {
			send({ type: "initial_prompt_done" });
		}
	};
	if (text.startsWith("CHECK_ENV_ISOLATION")) {
		reply({
			hasAmbientToken: Boolean(process.env.PIKA_TOKEN),
			hasAmbientUrl: Boolean(process.env.PIKA_URL),
			piCodingAgentDir: process.env.PI_CODING_AGENT_DIR ?? null,
			ipcTokenPresent: Boolean(init?.hostConfig?.token),
			ipcServerUrl: init?.hostConfig?.serverUrl ?? null,
			ipcAgentDir: init?.hostConfig?.agentDir ?? null,
			ipcOptionalModules: init?.hostConfig?.optionalModules ?? null,
			chdirDisabled: Boolean(process.chdir.disabled),
			execArgv: process.execArgv,
		});
		return;
	}
	if (text.startsWith("TRIGGER_CONFIRM ")) {
		const uiId = text.slice("TRIGGER_CONFIRM ".length).trim() || "req-1";
		const req = { id: uiId, method: "confirm", title: "Confirm", message: "Proceed?", createdAt: Date.now() };
		pendingUi = { id: uiId, reqId, fromInitialPrompt: !reqId };
		send({ type: "status", runState: "waiting_approval", leafId });
		send({ type: "ui_request", request: req });
		send({ type: "event", event: { type: "extension_ui_request", agentId: init.agentId, request: req }, leafId });
		if (reqId) send({ type: "command_reply", reqId, ok: true, data: { waiting: uiId } });
		return;
	}
	if (text.startsWith("TRIGGER_ASK_USER")) {
		const uiId = text.slice("TRIGGER_ASK_USER".length).trim() || "ask-1";
		const req = {
			id: uiId,
			method: "ask_user",
			title: "Which branch?",
			createdAt: Date.now(),
			payload: {
				questions: [
					{
						id: "q1",
						prompt: "Which branch?",
						kind: "single",
						options: [
							{ id: "opt1", label: "main" },
							{ id: "opt2", label: "feature" },
						],
						allowOther: true,
					},
				],
			},
		};
		pendingUi = { id: uiId, method: "ask_user", reqId, fromInitialPrompt: !reqId };
		send({ type: "status", runState: "waiting_input", leafId });
		send({ type: "ui_request", request: req });
		send({ type: "event", event: { type: "extension_ui_request", agentId: init.agentId, request: req }, leafId });
		if (reqId) send({ type: "command_reply", reqId, ok: true, data: { waiting: uiId } });
		return;
	}
	if (text.startsWith("HANG_WITH_TOOL_CALL ")) {
		const toolCallId = text.slice("HANG_WITH_TOOL_CALL ".length).trim() || "tc-1";
		appendEntry({ type: "message", message: { role: "user", content: text } });
		appendEntry({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "echo danger" } }],
			},
		});
		const req = { id: "pending-before-crash", method: "confirm", title: "Approve tool", message: "Run?", createdAt: Date.now() };
		send({ type: "status", runState: "waiting_approval", leafId });
		send({ type: "ui_request", request: req });
		send({ type: "event", event: { type: "extension_ui_request", agentId: init.agentId, request: req }, leafId });
		if (reqId) send({ type: "command_reply", reqId, ok: true, data: { leafId, toolCallId } });
		return;
	}
	if (text.startsWith("WRITE_OVERSIZED_2MIB")) {
		const bigPayload = "X".repeat(2 * 1024 * 1024);
		const entry = appendEntry({
			id: "entry-2mib",
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: bigPayload }] },
		});
		reply({ entryId: entry.id, leafId });
		return;
	}
	if (text.startsWith("NEVER_REPLY")) {
		// Accept the prompt IPC but never reply: the daemon's prompt timeout must settle the
		// Cloud turn as failed (`turn_failed`) exactly once (Astra P1-1 regression).
		send({ type: "status", runState: "running", leafId });
		return;
	}
	if (text.startsWith("USAGE ")) {
		const [, tokensRaw, costRaw] = text.split(/\s+/);
		const tokens = Math.max(0, Math.floor(Number(tokensRaw) || 0));
		const costUsd = Math.max(0, Number(costRaw) || 0);
		appendEntry({ type: "message", message: { role: "user", content: text } });
		appendEntry({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `reply:usage-${tokens}` }],
				usage: {
					input: tokens,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: tokens,
					cost: { input: costUsd, output: 0, cacheRead: 0, cacheWrite: 0, total: costUsd },
				},
			},
		});
		send({ type: "status", runState: "running", leafId });
		send({ type: "status", runState: "idle", leafId });
		reply({ leafId });
		armIdleHibernate();
		return;
	}
	if (text.startsWith("MULTI_STEP_USAGE")) {
		// Two assistant steps (tool-loop intermediates) each carrying usage, then settle idle.
		// `readBranchAssistantUsage` must sum BOTH steps (Astra P1-2 regression).
		appendEntry({ type: "message", message: { role: "user", content: text } });
		appendEntry({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc-multi-1", name: "bash", arguments: { command: "echo step-one" } }],
				usage: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 140, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
			},
		});
		appendEntry({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "reply:multi-step done" }],
				usage: { input: 200, output: 60, cacheRead: 0, cacheWrite: 0, totalTokens: 260, cost: { input: 0.002, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.003 } },
			},
		});
		send({ type: "status", runState: "running", leafId });
		send({ type: "status", runState: "idle", leafId });
		reply({ leafId });
		armIdleHibernate();
		return;
	}
	if (text.startsWith("TURN_ERROR_USAGE ")) {
		// A turn that spent tokens and then ended on a provider error: "TURN_ERROR_USAGE <tokens> <usd> <error>".
		const [, tokensRaw, costRaw, ...rest] = text.split(" ");
		const tokens = Math.max(0, Math.floor(Number(tokensRaw) || 0));
		const costUsd = Math.max(0, Number(costRaw) || 0);
		appendEntry({ type: "message", message: { role: "user", content: text } });
		appendEntry({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "reply:failed" }],
				usage: {
					input: tokens,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: tokens,
					cost: { input: costUsd, output: 0, cacheRead: 0, cacheWrite: 0, total: costUsd },
				},
			},
		});
		send({ type: "status", runState: "running", leafId });
		send({ type: "status", runState: "idle", leafId, turnEnd: { stopReason: "error", errorMessage: rest.join(" ") } });
		reply({ leafId });
		armIdleHibernate();
		return;
	}
	if (text.startsWith("TURN ")) {
		// A whole turn as the real worker tells it: "TURN stop", "TURN aborted", "TURN error <the provider's words>".
		const [, stopReason, errorMessage] = /^TURN (\S+) ?(.*)$/.exec(text);
		send({ type: "status", runState: "running", leafId });
		send({ type: "status", runState: "idle", leafId, turnEnd: { stopReason, ...(errorMessage ? { errorMessage } : {}) } });
		reply({ leafId });
		armIdleHibernate();
		return;
	}
	if (text.startsWith("TURN_ASKS ")) {
		const id = text.slice("TURN_ASKS ".length).trim();
		pendingUi = { id, inTurn: true };
		send({ type: "status", runState: "running", leafId });
		send({ type: "ui_request", request: { id, method: "input", title: "Which one?", createdAt: Date.now() } });
		send({ type: "status", runState: "waiting_input", leafId });
		reply({ leafId });
		return;
	}
	if (text.startsWith("IDLE_THEN_REJECT")) {
		// Reproduce the agent-host race where an idle status is emitted before the awaited
		// prompt rejection arrives: daemon must emit exactly ONE terminal event (turn_failed).
		send({ type: "status", runState: "running", leafId });
		send({ type: "status", runState: "idle", leafId });
		setTimeout(() => {
			if (reqId) {
				send({ type: "command_reply", reqId, ok: false, code: "io", message: "prompt rejected after idle" });
			}
		}, 15);
		return;
	}
	if (text.startsWith("STAY_RUNNING")) {
		send({ type: "status", runState: "running", leafId, activeDescendants });
		if (reqId) send({ type: "command_reply", reqId, ok: true, data: { leafId } });
		return;
	}
	if (text.startsWith("SET_DESCENDANTS ")) {
		activeDescendants = Math.max(0, Number(text.slice("SET_DESCENDANTS ".length).trim()) || 0);
		send({ type: "status", runState: "idle", leafId, activeDescendants });
		reply({ leafId, activeDescendants });
		armIdleHibernate();
		return;
	}
	if (text.startsWith("DECLINE_NEXT_HIBERNATE")) {
		declineNextHibernate = true;
		send({ type: "status", runState: "idle", leafId, activeDescendants: 0 });
		reply({ leafId });
		return;
	}
	if (text.startsWith("FAST_EXIT_ON_HIBERNATE")) {
		skipHibernatingFrame = true;
		send({ type: "status", runState: "idle", leafId, activeDescendants: 0 });
		reply({ leafId });
		return;
	}
	if (text.startsWith("EMIT_CACHED_SNAPSHOTS")) {
		const now = Date.now();
		send({
			type: "event",
			event: {
				type: "processes_state",
				agentId: init.agentId,
				processes: [
					{
						id: "p_snap",
						name: "dev",
						command: "npm run dev",
						cwd: init.cwd,
						owner: currentSessionId,
						status: "ready",
						kind: "service",
						urls: ["http://127.0.0.1:5173"],
						startedAt: now,
						readyAt: now,
						restarts: 0,
					},
				],
			},
			leafId,
		});
		send({
			type: "event",
			event: {
				type: "orchestration_state",
				agentId: init.agentId,
				snapshot: {
					version: 1,
					sessionId: currentSessionId,
					updatedAt: now,
					swarmActive: true,
					board: { version: 1, sessionId: currentSessionId, updatedAt: now, cards: [] },
					workers: [{ id: "w_snap", kind: "swarm", role: "worker", status: "running" }],
					herderRuns: [],
					councils: [],
				},
			},
			leafId,
		});
		send({ type: "status", runState: "idle", leafId, activeDescendants: 0 });
		reply({ leafId });
		armIdleHibernate();
		return;
	}
	if (text.startsWith("EMIT_LARGE_ORCHESTRATION_SNAPSHOT")) {
		const now = Date.now();
		send({
			type: "event",
			event: {
				type: "orchestration_state",
				agentId: init.agentId,
				snapshot: {
					version: 1,
					sessionId: currentSessionId,
					updatedAt: now,
					swarmActive: true,
					board: { version: 1, sessionId: currentSessionId, updatedAt: now, cards: [] },
					workers: Array.from({ length: 12 }, (_, index) => ({
						id: `w_big_${index}`,
						kind: "swarm",
						role: "worker",
						status: "running",
						output: "x".repeat(60 * 1024),
					})),
					herderRuns: [],
					councils: [],
				},
			},
			leafId,
		});
		send({ type: "status", runState: "idle", leafId, activeDescendants: 1 });
		reply({ leafId });
		return;
	}
	if (text.startsWith("EMIT_ACTIVE_CHILD ")) {
		const rest = text.slice("EMIT_ACTIVE_CHILD ".length).trim();
		const [childSid, status = "running"] = rest.split(/\s+/);
		const childFile = join(init.sessionDir, `${childSid}.jsonl`);
		if (!existsSync(childFile)) {
			writeFileSync(
				childFile,
				`${JSON.stringify({ type: "session", version: 3, id: childSid, timestamp: new Date().toISOString(), cwd: init.cwd })}\n`,
				"utf8",
			);
		}
		const now = Date.now();
		const active = status !== "done" && status !== "failed" && status !== "stopped";
		send({
			type: "event",
			event: {
				type: "orchestration_state",
				agentId: init.agentId,
				snapshot: {
					version: 1,
					sessionId: currentSessionId,
					updatedAt: now,
					swarmActive: true,
					board: { version: 1, sessionId: currentSessionId, updatedAt: now, cards: [] },
					workers: [{ id: "w_child", kind: "swarm", role: "worker", status, sessionId: childSid }],
					herderRuns: [],
					councils: [],
				},
			},
			leafId,
		});
		send({ type: "status", runState: "idle", leafId, activeDescendants: active ? 1 : 0 });
		reply({ leafId, childSessionId: childSid, status });
		armIdleHibernate();
		return;
	}
	if (text.startsWith("SET_LIVE_CHILDREN ")) {
		const rest = text.slice("SET_LIVE_CHILDREN ".length).trim();
		const [childSid, state = "running"] = rest.split(/\s+/);
		const childFile = join(init.sessionDir, `${childSid}.jsonl`);
		if (!existsSync(childFile)) {
			writeFileSync(
				childFile,
				`${JSON.stringify({ type: "session", version: 3, id: childSid, timestamp: new Date().toISOString(), cwd: init.cwd })}\n`,
				"utf8",
			);
		}
		const liveChildSessionIds = state === "running" ? [childSid] : [];
		send({ type: "status", runState: "idle", leafId, liveChildSessionIds });
		reply({ leafId, liveChildSessionIds });
		armIdleHibernate();
		return;
	}
	if (text.startsWith("ROTATE_SESSION")) {
		const custom = text.slice("ROTATE_SESSION".length).trim() || undefined;
		const next = rotateSession(custom);
		send({ type: "status", runState: "idle", sessionId: next.sessionId, sessionFile: next.sessionFile, leafId, activeDescendants });
		reply({ sessionId: next.sessionId, sessionFile: next.sessionFile, leafId });
		armIdleHibernate();
		return;
	}
	if (text.startsWith("CHECK_CONVERSATION_STATE")) {
		reply({
			sessionKind: init?.sessionKind ?? null,
			conversationTools: currentConversationTools,
			hostConfigSessionKind: init?.hostConfig?.sessionKind ?? null,
			hostConfigConversationTools: init?.hostConfig?.conversationTools ?? null,
			hostConfigDefaultLanguage: init?.hostConfig?.defaultLanguage ?? null,
			cwd: init?.cwd ?? null,
			sessionDir: init?.sessionDir ?? null,
			sessionId: currentSessionId,
		});
		armIdleHibernate();
		return;
	}
	if (text.startsWith("EMIT_DELTAS")) {
		send({ type: "status", runState: "running", leafId });
		rawDeltas += 3;
		coalescedFrames += 1;
		send({
			type: "event",
			event: {
				type: "message_update",
				agentId: init.agentId,
				messageId: "m1",
				contentIndex: 0,
				kind: "text_delta",
				delta: "hello world!",
			},
			leafId,
			rawSdkDeltas: rawDeltas,
			coalescedWsFrames: coalescedFrames,
		});
		send({ type: "event", event: { type: "turn_end", agentId: init.agentId }, leafId });
		send({ type: "status", runState: "idle", leafId });
		reply({ leafId });
		armIdleHibernate();
		return;
	}
	// Default prompt: append user + assistant message
	appendEntry({ type: "message", message: { role: "user", content: text } });
	appendEntry({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `reply:${text}` }] } });
	send({ type: "status", runState: "idle", leafId });
	send({ type: "event", event: { type: "turn_end", agentId: init.agentId }, leafId });
	reply({ leafId });
	armIdleHibernate();
}

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		if (process.env.PIKA_MOCK_NEVER_READY === "1") return;
		init = msg;
		currentSessionId = msg.sessionId;
		currentConversationTools = msg.conversationTools ?? null;
		loadedConversationTools = msg.conversationTools ? { ...msg.conversationTools } : null;
		currentServiceTier = msg.serviceTier;
		mkdirSync(msg.sessionDir, { recursive: true });
		if (msg.sessionFile && existsSync(msg.sessionFile)) {
			sessionFile = msg.sessionFile;
			const existing = readBranchEntries();
			leafId = existing.at(-1)?.id ?? null;
			entryCounter = existing.length;
			repairTrailingToolCalls();
		} else {
			sessionFile = join(msg.sessionDir, `${msg.sessionId}.jsonl`);
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: msg.sessionId, timestamp: new Date().toISOString(), cwd: msg.cwd })}\n`,
				"utf8",
			);
			leafId = null;
		}
		if (process.env.PIKA_MOCK_PROMPT_LOG) {
			appendFileSync(
				process.env.PIKA_MOCK_PROMPT_LOG,
				`${JSON.stringify({ kind: "init", pid: process.pid, cloudControl: msg.cloudControl ?? null, maxTurns: msg.maxTurns ?? null })}\n`,
			);
		}
		send({
			type: "ready",
			sessionId: currentSessionId,
			sessionFile,
			leafId,
			provider: msg.provider || "mock",
			model: msg.model || "mock-1",
			thinking: msg.thinking || "medium",
			...(currentServiceTier ? { serviceTier: currentServiceTier } : {}),
			activeDescendants,
			tools: ["read", "bash", "mcp", "codemode", "tool_search"],
			chdirDisabled: Boolean(process.chdir.disabled),
		});
		// As the relay module of a real worker does, so that a message of another agent can reach it.
		if (process.env.PIKA_TEST_MOCK_RELAY) send({ type: "relay.connect", handleId: `relay-${process.pid}`, hello: {} });
		if (msg.initialPrompt) {
			if (process.env.PIKA_MOCK_PROMPT_LOG) {
				appendFileSync(process.env.PIKA_MOCK_PROMPT_LOG, `${JSON.stringify({ kind: "initialPrompt", message: String(msg.initialPrompt.message || ""), cloudTurn: null })}\n`);
			}
			handlePrompt(String(msg.initialPrompt.message || ""), null);
		} else {
			armIdleHibernate();
		}
		return;
	}

	if (msg.type === "relay.frame") {
		handlePrompt(String(msg.frame.text), undefined);
		return;
	}

	if (msg.type === "process.control") {
		const processInfo = {
			id: msg.processId,
			name: "mock-proc",
			command: "mock",
			cwd: init?.cwd ?? "/tmp",
			owner: currentSessionId,
			status: "running",
			kind: "task",
			urls: [],
			startedAt: Date.now(),
			restarts: 0,
			pid: 43210,
		};
		send({
			type: "process.control_reply",
			reqId: msg.reqId,
			ok: true,
			data: {
				ok: true,
				process: processInfo,
				...(msg.action === "logs" ? { logs: "mock logs", truncated: false } : {}),
			},
		});
		return;
	}

	if (msg.type === "command") {
		if (idleTimer) clearTimeout(idleTimer);
		const cmd = msg.command;
		const reqId = msg.reqId;
		if (cmd.type === "prompt") {
			if (process.env.PIKA_MOCK_PROMPT_LOG) {
				appendFileSync(process.env.PIKA_MOCK_PROMPT_LOG, `${JSON.stringify({ kind: "prompt", message: String(cmd.message || ""), cloudTurn: msg.cloudTurn ?? null })}\n`);
			}
			handlePrompt(String(cmd.message || ""), reqId);
			return;
		}
		if (cmd.type === "steer") {
			if (process.env.PIKA_MOCK_PROMPT_LOG) {
				appendFileSync(process.env.PIKA_MOCK_PROMPT_LOG, `${JSON.stringify({ kind: "steer", message: String(cmd.message || ""), cloudTurn: msg.cloudTurn ?? null })}\n`);
			}
			send({ type: "command_reply", reqId, ok: true, data: { command: "steer", leafId } });
			return;
		}
		if (cmd.type === "abort") {
			send({ type: "status", runState: "idle", leafId });
			send({ type: "command_reply", reqId, ok: true });
			armIdleHibernate();
			return;
		}
		if (cmd.type === "set_model") {
			if (cmd.serviceTier) currentServiceTier = cmd.serviceTier;
			send({
				type: "status",
				runState: "idle",
				leafId,
				provider: cmd.provider,
				model: cmd.modelId,
				...(currentServiceTier ? { serviceTier: currentServiceTier } : {}),
			});
			send({
				type: "command_reply",
				reqId,
				ok: true,
				data: {
					provider: cmd.provider,
					model: cmd.modelId,
					...(currentServiceTier ? { serviceTier: currentServiceTier } : {}),
				},
			});
			return;
		}
		if (cmd.type === "set_thinking_level") {
			send({ type: "status", runState: "idle", leafId, thinking: cmd.level, activeDescendants });
			send({ type: "command_reply", reqId, ok: true, data: { thinking: cmd.level } });
			return;
		}
		if (cmd.type === "set_service_tier") {
			currentServiceTier = cmd.serviceTier;
			send({ type: "status", runState: "idle", leafId, serviceTier: currentServiceTier, activeDescendants });
			send({ type: "command_reply", reqId, ok: true, data: { serviceTier: currentServiceTier } });
			return;
		}
		if (cmd.type === "orchestration" && cmd.action === "stop") {
			const target = cmd.target;
			if (target.kind === "worker") {
				activeDescendants = 0;
				send({ type: "status", runState: "idle", leafId, activeDescendants });
				send({
					type: "command_reply",
					reqId,
					ok: true,
					data: { action: "stop", stopped: true, scope: "worker", abortedIds: [target.workerId, `${target.workerId}-grandchild`] },
				});
				return;
			}
			send({ type: "command_reply", reqId, ok: true, data: { action: "stop", stopped: true, scope: target.kind } });
			return;
		}
		if (cmd.type === "new_session" && cmd.parentSession === "REFUSED_BY_AN_EXTENSION") {
			send({ type: "command_reply", reqId, ok: true, data: { cancelled: true, sessionId: currentSessionId, sessionFile, leafId } });
			return;
		}
		if (cmd.type === "new_session" || cmd.type === "fork") {
			const next = rotateSession();
			send({ type: "status", runState: "idle", sessionId: next.sessionId, sessionFile: next.sessionFile, leafId, activeDescendants });
			send({ type: "command_reply", reqId, ok: true, data: { cancelled: false, sessionId: next.sessionId, sessionFile: next.sessionFile, leafId } });
			return;
		}
		send({ type: "command_reply", reqId, ok: true, data: { command: cmd.type, leafId } });
		return;
	}

	if (msg.type === "conversation.update_tools") {
		currentConversationTools = msg.conversationTools;
		const needsRecycle =
			Boolean(loadedConversationTools) &&
			(Boolean(loadedConversationTools.browser) !== Boolean(msg.conversationTools?.browser) ||
				Boolean(loadedConversationTools.mcp) !== Boolean(msg.conversationTools?.mcp) ||
				Boolean(loadedConversationTools.web) !== Boolean(msg.conversationTools?.web));
		send({ type: "conversation.update_tools_reply", reqId: msg.reqId, ok: true, needsRecycle });
		return;
	}

	if (msg.type === "ui_response") {
		if (pendingUi && pendingUi.id === msg.requestId) {
			const fromInitial = Boolean(pendingUi.fromInitialPrompt);
			const isAskUser = pendingUi.method === "ask_user";
			if (pendingUi.inTurn) send({ type: "status", runState: "running", leafId, activeDescendants });
			pendingUi = null;
			if (isAskUser) send({ type: "ui_request_closed", requestId: msg.requestId });
			send({ type: "event", event: { type: "turn_end", agentId: init.agentId, response: msg.response }, leafId });
			send({ type: "status", runState: "idle", leafId, activeDescendants });
			if (fromInitial) send({ type: "initial_prompt_done" });
			armIdleHibernate();
		}
		return;
	}

	if (msg.type === "hibernate") {
		if (msg.force !== true && (activeDescendants > 0 || declineNextHibernate)) {
			if (declineNextHibernate) {
				declineNextHibernate = false;
				activeDescendants = Math.max(1, activeDescendants);
			}
			send({
				type: "hibernate_declined",
				...(msg.reqId ? { reqId: msg.reqId } : {}),
				activeDescendants,
				reason: "active_descendants",
			});
			return;
		}
		if (!skipHibernatingFrame) {
			send({ type: "hibernating" });
		}
		process.exit(0);
	}

	if (msg.type === "shutdown") {
		try {
			if (process.env.PIKA_MOCK_SHUTDOWN_MARKER) {
				writeFileSync(process.env.PIKA_MOCK_SHUTDOWN_MARKER, String(process.pid));
			}
		} catch {}
		if (!skipHibernatingFrame) {
			send({ type: "hibernating" });
		}
		process.exit(0);
	}
});
