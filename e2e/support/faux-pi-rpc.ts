import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FAUX_PI_RPC_PATH = fileURLToPath(import.meta.url);

export interface FauxPiConfig {
	sessionId?: string;
	sessionDir?: string;
	name?: string;
	provider?: string;
	model?: string;
	requireApproval?: boolean;
	emitTiming?: boolean;
}

export function fauxPiSpawnArgs(extraArgs: string[] = []): string[] {
	return ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", FAUX_PI_RPC_PATH, ...extraArgs];
}

interface FauxCliOptions {
	sessionId: string;
	sessionDir?: string;
	name?: string;
	provider: string;
	model: string;
	requireApproval: boolean;
	emitTiming: boolean;
}

function parseCliArgs(argv: readonly string[]): FauxCliOptions {
	let sessionId = process.env.FAUX_PI_SESSION_ID || randomUUID();
	let sessionDir: string | undefined;
	let name: string | undefined;
	let provider = "faux-provider";
	let model = "faux-model";
	const requireApproval = process.env.FAUX_PI_REQUIRE_APPROVAL === "1";
	const emitTiming = process.env.FAUX_PI_EMIT_TIMING === "1";

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		const next = () => (i + 1 < argv.length ? argv[++i] : undefined);
		if (arg === "--session-dir") sessionDir = next();
		else if (arg === "--session-id") sessionId = next() || sessionId;
		else if (arg === "--name") name = next();
		else if (arg === "--provider") provider = next() || provider;
		else if (arg === "--model") model = next() || model;
		else if (arg === "--mode" || arg === "-e" || arg === "--extension") next();
	}
	return { sessionId, sessionDir, name, provider, model, requireApproval, emitTiming };
}

interface PendingUiWait {
	resolve: (response: Record<string, unknown>) => void;
	reject: (error: Error) => void;
}

class FauxPiRpcRuntime {
	private sessionId: string;
	private sessionDir?: string;
	private sessionFile?: string;
	private sessionName?: string;
	private readonly provider: string;
	private readonly model: string;
	private readonly defaultRequireApproval: boolean;
	private readonly defaultEmitTiming: boolean;

	private entries: Record<string, unknown>[] = [];
	private messages: Record<string, unknown>[] = [];
	private leafId: string | null = null;
	private seqCounter = 0;
	private lastContextHash = "";

	private isStreaming = false;
	private readonly queuedPrompts: Array<{ command: "prompt" | "steer" | "follow_up"; message: string }> = [];
	private activeRun: { aborted: boolean; cancelWait?: () => void } | null = null;
	private readonly pendingUi = new Map<string, PendingUiWait>();
	private runLoop: Promise<void> | null = null;

	constructor(opts: FauxCliOptions) {
		this.sessionId = opts.sessionId;
		this.sessionDir = opts.sessionDir;
		this.sessionName = opts.name;
		this.provider = opts.provider;
		this.model = opts.model;
		this.defaultRequireApproval = opts.requireApproval;
		this.defaultEmitTiming = opts.emitTiming;
		this.initSessionFile();
	}

	private initSessionFile(): void {
		if (!this.sessionDir) {
			this.sessionFile = undefined;
			return;
		}
		mkdirSync(this.sessionDir, { recursive: true });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		this.sessionFile = join(this.sessionDir, `${stamp}_${this.sessionId}.jsonl`);
		const header = {
			type: "session",
			version: 3,
			id: this.sessionId,
			timestamp: new Date().toISOString(),
			cwd: process.cwd(),
		};
		writeFileSync(this.sessionFile, `${JSON.stringify(header)}\n`, "utf8");
	}

	private emit(payload: Record<string, unknown>): void {
		process.stdout.write(`${JSON.stringify(payload)}\n`);
	}

	private respond(id: string | undefined, command: string, data?: unknown): void {
		const res: Record<string, unknown> = { type: "response", command, success: true };
		if (id !== undefined) res.id = id;
		if (data !== undefined) res.data = data;
		this.emit(res);
	}

	private respondError(id: string | undefined, command: string, error: string): void {
		const res: Record<string, unknown> = { type: "response", command, success: false, error };
		if (id !== undefined) res.id = id;
		this.emit(res);
	}

	private appendEntry(entry: Record<string, unknown>): Record<string, unknown> {
		const id = (++this.seqCounter).toString(16).padStart(8, "0");
		const full: Record<string, unknown> = {
			...entry,
			id,
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this.leafId = id;
		this.entries.push(full);
		if (this.sessionFile) {
			appendFileSync(this.sessionFile, `${JSON.stringify(full)}\n`, "utf8");
		}
		return full;
	}

	private waitForUiConfirm(title: string, message: string): Promise<Record<string, unknown>> {
		const reqId = `ui-${randomUUID().slice(0, 8)}`;
		this.emit({
			type: "extension_ui_request",
			id: reqId,
			method: "confirm",
			title,
			message,
		});
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			this.pendingUi.set(reqId, { resolve, reject });
		});
	}

	private async processQueue(): Promise<void> {
		while (this.queuedPrompts.length > 0) {
			const next = this.queuedPrompts.shift()!;
			await this.runTurn(next.message);
		}
		this.runLoop = null;
	}

	private async runTurn(promptText: string): Promise<void> {
		this.isStreaming = true;
		const run = { aborted: false as boolean, cancelWait: undefined as (() => void) | undefined };
		this.activeRun = run;

		const sentAt = Date.now();
		this.emit({ type: "agent_start" });
		this.emit({ type: "turn_start" });

		const userMessage = { role: "user", content: promptText, timestamp: sentAt };
		this.messages.push(userMessage);
		this.appendEntry({ type: "message", message: userMessage });
		this.emit({ type: "message_start", message: userMessage });
		this.emit({ type: "message_end", message: userMessage });

		const requireApproval = this.defaultRequireApproval || promptText.includes("[approve]");
		const burstMatch = /\[burst:(\d+)\]/.exec(promptText);
		const isSlow = promptText.includes("[slow]");
		const useTool = promptText.includes("[tool]");
		const emitTiming = this.defaultEmitTiming || promptText.includes("[timing]");

		let approvalDenied = false;
		if (requireApproval && !run.aborted) {
			try {
				const uiResp = await this.waitForUiConfirm("Approve action?", `Allow execution for: ${promptText.slice(0, 80)}`);
				if (uiResp.cancelled === true || uiResp.confirmed === false) {
					approvalDenied = true;
				}
			} catch {
				// Aborted while waiting for approval
				run.aborted = true;
			}
		}

		const responseAt = Date.now();
		let firstTokenAt = responseAt;
		const turnEntries: Record<string, unknown>[] = [];
		const toolResults: Record<string, unknown>[] = [];

		if (isSlow && !run.aborted) {
			const partialMsg = {
				role: "assistant",
				api: "openai-completions",
				provider: this.provider,
				model: this.model,
				content: [{ type: "text", text: "" }],
				stopReason: "stop",
				timestamp: responseAt,
			};
			this.emit({ type: "message_start", message: partialMsg });
			await new Promise<void>((resolve) => {
				if (run.aborted) {
					resolve();
					return;
				}
				run.cancelWait = resolve;
			});
			const stopReason = run.aborted ? "aborted" : "stop";
			const finalMsg = {
				...partialMsg,
				content: [{ type: "text", text: run.aborted ? "" : "Completed slow turn." }],
				stopReason,
				usage: { input: 10, output: run.aborted ? 0 : 4, cacheRead: 0, cacheWrite: 0, totalTokens: run.aborted ? 10 : 14, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: Date.now(),
			};
			this.messages.push(finalMsg);
			const assistantEntry = this.appendEntry({ type: "message", message: finalMsg });
			this.emit({ type: "message_end", message: finalMsg });
			// Unsettled timing MUST be cleared on abort (never emit pi-extensions.timing on aborted turns)
			this.emit({
				type: "turn_end",
				messageEntryId: assistantEntry.id,
				toolResults,
				entries: turnEntries,
			});
			this.emit({ type: "agent_end", messages: [userMessage, finalMsg] });
			this.emit({ type: "agent_settled" });
			this.activeRun = null;
			this.isStreaming = false;
			return;
		}

		if (run.aborted) {
			const abortedMsg = {
				role: "assistant",
				api: "openai-completions",
				provider: this.provider,
				model: this.model,
				content: [{ type: "text", text: "" }],
				stopReason: "aborted",
				usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: Date.now(),
			};
			this.messages.push(abortedMsg);
			const assistantEntry = this.appendEntry({ type: "message", message: abortedMsg });
			this.emit({ type: "message_start", message: abortedMsg });
			this.emit({ type: "message_end", message: abortedMsg });
			this.emit({ type: "turn_end", messageEntryId: assistantEntry.id, toolResults, entries: turnEntries });
			this.emit({ type: "agent_end", messages: [userMessage, abortedMsg] });
			this.emit({ type: "agent_settled" });
			this.activeRun = null;
			this.isStreaming = false;
			return;
		}

		if (emitTiming) {
			const sysHash = createHash("sha256")
				.update(JSON.stringify({ preamble: "Faux Pi system prompt", tools: useTool ? ["bash"] : [] }))
				.digest("hex");
			if (sysHash !== this.lastContextHash) {
				this.lastContextHash = sysHash;
				const snap = this.appendEntry({
					type: "custom",
					customType: "pi-extensions.context-snapshot",
					data: {
						hash: sysHash,
						sections: { preamble: "Faux Pi system prompt" },
						tools: useTool ? [{ name: "bash", description: "Run shell command" }] : [],
					},
				});
				turnEntries.push(snap);
			}
		}

		if (useTool && !approvalDenied) {
			const callId = `call_${randomUUID().slice(0, 8)}`;
			const toolCallMsg = {
				role: "assistant",
				api: "openai-completions",
				provider: this.provider,
				model: this.model,
				content: [
					{ type: "text", text: "Running tool." },
					{ type: "toolCall", id: callId, name: "bash", arguments: { command: "echo faux-ok" } },
				],
				stopReason: "toolUse",
				usage: { input: 12, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: Date.now(),
			};
			this.messages.push(toolCallMsg);
			this.appendEntry({ type: "message", message: toolCallMsg });
			this.emit({ type: "message_start", message: toolCallMsg });
			this.emit({ type: "message_end", message: toolCallMsg });
			this.emit({ type: "tool_execution_start", toolCallId: callId, toolName: "bash", args: { command: "echo faux-ok" } });
			const toolOutput = "faux-ok\n";
			this.emit({
				type: "tool_execution_end",
				toolCallId: callId,
				toolName: "bash",
				result: { content: [{ type: "text", text: toolOutput }], details: {} },
				isError: false,
			});
			const toolResultMsg = {
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				content: [{ type: "text", text: toolOutput }],
				isError: false,
				timestamp: Date.now(),
			};
			this.messages.push(toolResultMsg);
			this.appendEntry({ type: "message", message: toolResultMsg });
			toolResults.push(toolResultMsg);
			this.emit({ type: "message_start", message: toolResultMsg });
			this.emit({ type: "message_end", message: toolResultMsg });
		}

		const replyText = approvalDenied
			? "Action was denied by user."
			: burstMatch
				? `burst:${burstMatch[1]}`
				: `faux reply: ${promptText}`;

		const assistantStartMsg = {
			role: "assistant",
			api: "openai-completions",
			provider: this.provider,
			model: this.model,
			content: [{ type: "text", text: "" }],
			stopReason: "stop",
			timestamp: Date.now(),
		};
		this.emit({ type: "message_start", message: assistantStartMsg });
		firstTokenAt = Date.now();

		if (burstMatch) {
			const count = Math.max(1, Math.min(20_000, Number(burstMatch[1])));
			for (let i = 0; i < count; i++) {
				this.emit({
					type: "message_update",
					message: assistantStartMsg,
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `b${i} ` },
				});
			}
		} else {
			this.emit({
				type: "message_update",
				message: assistantStartMsg,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: replyText },
			});
		}

		const finalAssistantMsg = {
			...assistantStartMsg,
			content: [{ type: "text", text: replyText }],
			usage: { input: 15, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			timestamp: Date.now(),
		};
		this.messages.push(finalAssistantMsg);
		const assistantEntry = this.appendEntry({ type: "message", message: finalAssistantMsg });
		this.emit({ type: "message_end", message: finalAssistantMsg });

		if (emitTiming) {
			const timingEntry = this.appendEntry({
				type: "custom",
				customType: "pi-extensions.timing",
				data: {
					targetEntryId: assistantEntry.id,
					sentAt,
					responseAt,
					firstTokenAt,
					firstToken: "text",
				},
			});
			turnEntries.push(timingEntry);
		}

		this.emit({
			type: "turn_end",
			messageEntryId: assistantEntry.id,
			toolResults,
			entries: turnEntries,
		});
		this.emit({ type: "agent_end", messages: [userMessage, finalAssistantMsg] });
		this.emit({ type: "agent_settled" });
		this.activeRun = null;
		this.isStreaming = false;
	}

	handleCommand(cmd: Record<string, unknown>): void {
		const id = typeof cmd.id === "string" ? cmd.id : undefined;
		const type = String(cmd.type ?? "");
		switch (type) {
			case "get_state":
				this.respond(id, type, {
					thinkingLevel: "off",
					isStreaming: this.isStreaming,
					isCompacting: false,
					steeringMode: "all",
					followUpMode: "all",
					sessionFile: this.sessionFile,
					sessionId: this.sessionId,
					sessionName: this.sessionName,
					autoCompactionEnabled: false,
					messageCount: this.messages.length,
					pendingMessageCount: this.queuedPrompts.length,
				});
				return;
			case "get_entries":
				this.respond(id, type, { entries: this.entries, leafId: this.leafId });
				return;
			case "get_messages":
				this.respond(id, type, { messages: this.messages });
				return;
			case "get_commands":
				this.respond(id, type, { commands: [] });
				return;
			case "set_session_name":
				this.sessionName = String(cmd.name ?? "");
				this.respond(id, type);
				return;
			case "new_session":
				this.sessionId = randomUUID();
				this.entries = [];
				this.messages = [];
				this.leafId = null;
				this.seqCounter = 0;
				this.lastContextHash = "";
				this.initSessionFile();
				this.respond(id, type, { cancelled: false });
				return;
			case "prompt":
			case "steer":
			case "follow_up": {
				const message = String(cmd.message ?? "");
				const disposition = this.isStreaming ? "queued" : "started";
				this.queuedPrompts.push({ command: type, message });
				this.respond(id, type, { disposition });
				if (!this.runLoop) {
					this.runLoop = this.processQueue();
				}
				return;
			}
			case "abort": {
				if (this.activeRun) {
					this.activeRun.aborted = true;
					this.activeRun.cancelWait?.();
				}
				for (const [reqId, waiter] of this.pendingUi) {
					this.pendingUi.delete(reqId);
					waiter.reject(new Error("aborted"));
				}
				this.respond(id, type);
				return;
			}
			case "extension_ui_response": {
				const reqId = typeof cmd.id === "string" ? cmd.id : "";
				const waiter = this.pendingUi.get(reqId);
				if (waiter) {
					this.pendingUi.delete(reqId);
					waiter.resolve(cmd);
				}
				return;
			}
			default:
				this.respondError(id, type, `unsupported command: ${type}`);
		}
	}

	async run(): Promise<void> {
		let buffer = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk: string) => {
			buffer += chunk;
			for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
				const line = buffer.slice(0, end).replace(/\r$/, "");
				buffer = buffer.slice(end + 1);
				if (!line) continue;
				try {
					const parsed = JSON.parse(line) as Record<string, unknown>;
					this.handleCommand(parsed);
				} catch {
					// ignore malformed input lines
				}
			}
		});
		await new Promise<void>((resolveExit) => {
			process.stdin.once("end", async () => {
				if (this.runLoop) await this.runLoop.catch(() => {});
				resolveExit();
			});
		});
	}
}

function isMainEntry(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(resolve(entry)) === realpathSync(FAUX_PI_RPC_PATH);
	} catch {
		return resolve(entry) === FAUX_PI_RPC_PATH;
	}
}

if (isMainEntry()) {
	const opts = parseCliArgs(process.argv.slice(2));
	const runtime = new FauxPiRpcRuntime(opts);
	void runtime.run().then(() => process.exit(0));
}
