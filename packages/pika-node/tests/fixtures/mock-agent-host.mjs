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
let sessionFile = "";
let leafId = null;
let entryCounter = 0;
let pendingUi = null;
let rawDeltas = 0;
let coalescedFrames = 0;
let idleTimer = null;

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
	const ms = init?.idleHibernateMs;
	if (!ms || !Number.isFinite(ms) || ms <= 0 || ms > 60_000) return;
	idleTimer = setTimeout(() => {
		send({ type: "hibernating" });
		process.exit(0);
	}, ms);
	idleTimer.unref();
}

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		init = msg;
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
		send({
			type: "ready",
			sessionId: msg.sessionId,
			sessionFile,
			leafId,
			provider: msg.provider || "mock",
			model: msg.model || "mock-1",
			thinking: msg.thinking || "medium",
			tools: ["read", "bash", "mcp", "codemode", "tool_search"],
			chdirDisabled: Boolean(process.chdir.disabled),
		});
		armIdleHibernate();
		return;
	}

	if (msg.type === "command") {
		if (idleTimer) clearTimeout(idleTimer);
		const cmd = msg.command;
		const reqId = msg.reqId;
		if (cmd.type === "prompt") {
			const text = String(cmd.message || "");
			if (text.startsWith("CHECK_ENV_ISOLATION")) {
				send({
					type: "command_reply",
					reqId,
					ok: true,
					data: {
						hasAmbientToken: Boolean(process.env.PIKA_TOKEN),
						hasAmbientUrl: Boolean(process.env.PIKA_URL),
						piCodingAgentDir: process.env.PI_CODING_AGENT_DIR ?? null,
						ipcTokenPresent: Boolean(init?.hostConfig?.token),
						ipcAgentDir: init?.hostConfig?.agentDir ?? null,
						ipcOptionalModules: init?.hostConfig?.optionalModules ?? null,
						chdirDisabled: Boolean(process.chdir.disabled),
						execArgv: process.execArgv,
					},
				});
				return;
			}
			if (text.startsWith("TRIGGER_CONFIRM ")) {
				const uiId = text.slice("TRIGGER_CONFIRM ".length).trim() || "req-1";
				const req = { id: uiId, method: "confirm", title: "Confirm", message: "Proceed?", createdAt: Date.now() };
				pendingUi = { id: uiId, reqId };
				send({ type: "status", runState: "waiting_approval", leafId });
				send({ type: "ui_request", request: req });
				send({ type: "event", event: { type: "extension_ui_request", agentId: init.agentId, request: req }, leafId });
				send({ type: "command_reply", reqId, ok: true, data: { waiting: uiId } });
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
				send({ type: "command_reply", reqId, ok: true, data: { leafId, toolCallId } });
				return;
			}
			if (text.startsWith("WRITE_OVERSIZED_2MIB")) {
				const bigPayload = "X".repeat(2 * 1024 * 1024);
				const entry = appendEntry({
					id: "entry-2mib",
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: bigPayload }] },
				});
				send({ type: "command_reply", reqId, ok: true, data: { entryId: entry.id, leafId } });
				return;
			}
			if (text.startsWith("STAY_RUNNING")) {
				send({ type: "status", runState: "running", leafId });
				send({ type: "command_reply", reqId, ok: true, data: { leafId } });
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
				send({ type: "command_reply", reqId, ok: true, data: { leafId } });
				armIdleHibernate();
				return;
			}
			// Default prompt: append user + assistant message
			appendEntry({ type: "message", message: { role: "user", content: text } });
			appendEntry({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `reply:${text}` }] } });
			send({ type: "status", runState: "idle", leafId });
			send({ type: "event", event: { type: "turn_end", agentId: init.agentId }, leafId });
			send({ type: "command_reply", reqId, ok: true, data: { leafId } });
			armIdleHibernate();
			return;
		}
		if (cmd.type === "abort") {
			send({ type: "status", runState: "idle", leafId });
			send({ type: "command_reply", reqId, ok: true });
			armIdleHibernate();
			return;
		}
		if (cmd.type === "set_model") {
			send({ type: "status", runState: "idle", leafId, provider: cmd.provider, model: cmd.modelId });
			send({ type: "command_reply", reqId, ok: true, data: { provider: cmd.provider, model: cmd.modelId } });
			return;
		}
		if (cmd.type === "set_thinking_level") {
			send({ type: "status", runState: "idle", leafId, thinking: cmd.level });
			send({ type: "command_reply", reqId, ok: true, data: { thinking: cmd.level } });
			return;
		}
		send({ type: "command_reply", reqId, ok: true, data: { command: cmd.type, leafId } });
		return;
	}

	if (msg.type === "ui_response") {
		if (pendingUi && pendingUi.id === msg.requestId) {
			pendingUi = null;
			send({ type: "event", event: { type: "turn_end", agentId: init.agentId, response: msg.response }, leafId });
			send({ type: "status", runState: "idle", leafId });
			armIdleHibernate();
		}
		return;
	}

	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" });
		process.exit(0);
	}
});
