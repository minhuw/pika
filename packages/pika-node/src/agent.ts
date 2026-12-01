/**
 * Managed `pi --mode rpc` agent processes (`RFC-002` §5.3): safe `shell: false` execution, LF-only NDJSON framing,
 * bounded per-agent replay ring buffer (`min(500 events, 4 MiB)`), zero-auto-approval `(agentId, requestId)` blocking UI
 * requests, disconnect survival, exited tombstones (1 h TTL, max 32 LRU), and clean daemon shutdown.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { place, type Placement } from "./checkouts.ts";
import { NodeError } from "./errors.ts";
import {
    isAbsolutePath, LIMITS, LineDecoder, LineTooLong, parseJson, timing, utf8Length,
    type AgentCommand, type AgentCommandResponse, type AgentInfo, type AgentSignal, type AgentStatus,
    type AgentUIResponse, type Checkout, type NodeEvent, type PendingAgentUIRequest,
} from "@pika/protocol/protocol";
import { agentSpawnEnv, type Account } from "./spawn.ts";

const KiB = 1024;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const BLOCKING_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const MAX_RESOLVED_HISTORY = 256;
const MAX_STDERR_BYTES = 4 * KiB;
const MAX_STDOUT_LINE_BYTES = 32 * 1024 * 1024;
const MAX_SUMMARY_PENDING_BYTES = 24 * KiB;
const MAX_LIST_REPLY_BYTES = 900 * KiB;
const MAX_INTERNAL_PENDING_REQUESTS = 1024;
const MAX_INTERNAL_SELECT_OPTIONS = 2048;

export interface AgentPeer {
    readonly name: string;
    readonly closed: boolean;
    send(message: NodeEvent): void;
}

export interface AgentManagerOptions {
    account: Account;
    piPath: string | undefined;
    place: (realCwd: string) => Placement | undefined;
    broadcast: (message: NodeEvent, exclude?: AgentPeer) => void;
    log: (line: string) => void;
    onChanged?: () => void;
}

interface RingEntry {
    seq: number;
    event: Record<string, unknown>;
    bytes: number;
    pendingRequestId?: string;
}

interface InternalPendingUIRequest {
    id: string;
    method: "select" | "confirm" | "input" | "editor";
    title: string;
    timeout?: number;
    createdAt: number;
    options?: string[];
    allowedOptions?: Set<string>;
    message?: string;
    placeholder?: string;
    prefill?: string;
}

interface InFlightSpawn {
    child: ChildProcessByStdio<Writable, Readable, Readable>;
    exited: boolean;
    abort: () => void;
}

interface AgentAttachment {
    peer: AgentPeer;
    buffering: boolean;
    queue: { seq: number; event: Record<string, unknown> }[];
}

interface PendingCommand {
    id: string;
    command: string;
    resolve: (response: AgentCommandResponse) => void;
    reject: (error: NodeError) => void;
    timer: NodeJS.Timeout;
}

interface ManagedAgent {
    id: string;
    name: string | undefined;
    cwd: string;
    realCwd: string;
    pid: number;
    createdAt: number;
    provider: string | undefined;
    model: string | undefined;
    thinking: string | undefined;
    sessionId: string | undefined;
    sessionFile: string | undefined;
    status: AgentStatus;
    streaming: boolean;
    exited: { code: number | null; signal: string | null } | undefined;
    exitedAt: number | undefined;
    lastUsedAt: number;
    placed: Placement | undefined;
    child: ChildProcessByStdio<Writable, Readable, Readable>;
    pendingRequests: Map<string, InternalPendingUIRequest>;
    resolvedRequestIds: Set<string>;
    pendingCommands: Map<string, PendingCommand>;
    cmdCounter: number;
    ring: RingEntry[];
    ringBytes: number;
    evictedMaxSeq: number;
    latestSeq: number;
    attachments: Map<AgentPeer, AgentAttachment>;
    stopping: boolean;
    killTimer: NodeJS.Timeout | undefined;
    ttlTimer: NodeJS.Timeout | undefined;
}

const newId = (): string => randomBytes(9).toString("base64url");
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function truncUtf8(value: unknown, maxBytes: number): string {
    if (typeof value !== "string") return "";
    if (utf8Length(value) <= maxBytes) return value;
    let out = "";
    let bytes = 0;
    for (const char of value) {
        const len = utf8Length(char);
        if (bytes + len > maxBytes) break;
        out += char;
        bytes += len;
    }
    return out;
}

function compactValue(value: unknown, maxStringBytes: number, depth = 0): unknown {
    if (typeof value === "string") {
        if (utf8Length(value) <= maxStringBytes) return value;
        const suffix = "... [truncated]";
        const budget = Math.max(0, maxStringBytes - utf8Length(suffix));
        return `${truncUtf8(value, budget)}${suffix}`;
    }
    if (value === null || typeof value !== "object") return value;
    if (depth >= 6) return "[truncated]";
    if (Array.isArray(value)) {
        const limit = depth === 0 ? 64 : 32;
        const sliced = value.slice(0, limit).map(item => compactValue(item, maxStringBytes, depth + 1));
        if (value.length > limit) sliced.push(`[... ${value.length - limit} more items truncated]`);
        return sliced;
    }
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    const limit = 128;
    for (let i = 0; i < entries.length && i < limit; i++) {
        const [k, v] = entries[i]!;
        out[k] = compactValue(v, maxStringBytes, depth + 1);
    }
    if (entries.length > limit) out.__truncatedKeys = entries.length - limit;
    return out;
}

function compactEvent(agentId: string, seq: number, event: Record<string, unknown>): Record<string, unknown> {
    const fits = (candidate: Record<string, unknown>): boolean =>
        utf8Length(JSON.stringify({ type: "agent.event", agentId, seq, event: candidate })) <= LIMITS.maxAgentEventBytes;

    if (fits(event)) return event;

    if (event.type === "agent_end") {
        const count = Array.isArray(event.messages) ? event.messages.length : 0;
        const compacted: Record<string, unknown> = {
            type: "agent_end",
            messages: [],
            willRetry: Boolean(event.willRetry),
            truncated: true,
            messageCount: count,
        };
        if (fits(compacted)) return compacted;
    }

    for (const strLimit of [64 * KiB, 8 * KiB, 1024, 256]) {
        const compacted = compactValue(event, strLimit) as Record<string, unknown>;
        compacted.type = event.type;
        compacted.truncated = true;
        if (fits(compacted)) return compacted;
    }

    return {
        type: event.type,
        truncated: true,
        ...(typeof event.toolCallId === "string" ? { toolCallId: truncUtf8(event.toolCallId, 256) } : {}),
        ...(typeof event.toolName === "string" ? { toolName: truncUtf8(event.toolName, 256) } : {}),
    };
}

function sanitizeLabel(value: unknown, maxLen: number): string | undefined {
    if (typeof value !== "string") return undefined;
    const stripped = value.replace(CONTROL_RE, "").trim();
    if (!stripped) return undefined;
    let sliced = stripped.slice(0, maxLen);
    if (sliced.length === maxLen && maxLen > 0) {
        const last = sliced.charCodeAt(sliced.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) sliced = sliced.slice(0, -1);
    }
    const clean = sliced.trim();
    return clean.length > 0 ? clean : undefined;
}

function sanitizeSessionFile(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value.replace(CONTROL_RE, "");
    return isAbsolutePath(cleaned) ? cleaned : undefined;
}

function parsePendingUIRequest(event: Record<string, unknown>, now: number): InternalPendingUIRequest | undefined {
    const method = event.method;
    const id = event.id;
    if (typeof method !== "string" || !BLOCKING_UI_METHODS.has(method)) return undefined;
    if (typeof id !== "string" || !REQUEST_ID_RE.test(id)) return undefined;
    const timeout = typeof event.timeout === "number" && Number.isSafeInteger(event.timeout) && event.timeout >= 0
        ? event.timeout
        : undefined;
    const title = truncUtf8(event.title, 16 * KiB);
    switch (method) {
        case "select": {
            const rawOptions = Array.isArray(event.options)
                ? event.options.filter((opt): opt is string => typeof opt === "string").slice(0, MAX_INTERNAL_SELECT_OPTIONS)
                : [];
            const allowedOptions = new Set<string>();
            const options: string[] = [];
            for (const opt of rawOptions) {
                if (utf8Length(opt) <= LIMITS.maxAgentCommandBytes) {
                    allowedOptions.add(opt);
                }
                if (options.length < 64) {
                    options.push(truncUtf8(opt, 1024));
                }
            }
            return { id, method: "select", title, options, allowedOptions, ...(timeout !== undefined ? { timeout } : {}), createdAt: now };
        }
        case "confirm": {
            const message = truncUtf8(event.message, 64 * KiB);
            return { id, method: "confirm", title, message, ...(timeout !== undefined ? { timeout } : {}), createdAt: now };
        }
        case "input": {
            const placeholder = typeof event.placeholder === "string" ? truncUtf8(event.placeholder, 4 * KiB) : undefined;
            return { id, method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}), ...(timeout !== undefined ? { timeout } : {}), createdAt: now };
        }
        case "editor": {
            const prefill = typeof event.prefill === "string" ? truncUtf8(event.prefill, 256 * KiB) : undefined;
            return { id, method: "editor", title, ...(prefill !== undefined ? { prefill } : {}), createdAt: now };
        }
        default:
            return undefined;
    }
}

function summarizePendingRequest(req: InternalPendingUIRequest, fieldBudgetBytes: number): PendingAgentUIRequest {
    const title = fieldBudgetBytes > 0
        ? truncUtf8(req.title, Math.min(1024, Math.max(64, fieldBudgetBytes)))
        : truncUtf8(req.title, 64);
    switch (req.method) {
        case "select": {
            const options: string[] = [];
            if (fieldBudgetBytes > 0 && req.options) {
                let optBytes = 2;
                const maxOptBytes = Math.min(1024, Math.max(32, Math.floor(fieldBudgetBytes / 2)));
                for (const opt of req.options) {
                    if (options.length >= 32) break;
                    const truncated = truncUtf8(opt, maxOptBytes);
                    const cost = utf8Length(truncated) + 3;
                    if (optBytes + cost > fieldBudgetBytes) break;
                    options.push(truncated);
                    optBytes += cost;
                }
            }
            return { id: req.id, method: "select", title, options, ...(req.timeout !== undefined ? { timeout: req.timeout } : {}), createdAt: req.createdAt };
        }
        case "confirm": {
            const message = fieldBudgetBytes > 0 ? truncUtf8(req.message ?? "", fieldBudgetBytes) : "";
            return { id: req.id, method: "confirm", title, message, ...(req.timeout !== undefined ? { timeout: req.timeout } : {}), createdAt: req.createdAt };
        }
        case "input": {
            const placeholder = req.placeholder !== undefined && fieldBudgetBytes > 0
                ? truncUtf8(req.placeholder, Math.min(1024, fieldBudgetBytes))
                : undefined;
            return { id: req.id, method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}), ...(req.timeout !== undefined ? { timeout: req.timeout } : {}), createdAt: req.createdAt };
        }
        case "editor": {
            const prefill = req.prefill !== undefined && fieldBudgetBytes > 0
                ? truncUtf8(req.prefill, fieldBudgetBytes)
                : undefined;
            return { id: req.id, method: "editor", title, ...(prefill !== undefined ? { prefill } : {}), createdAt: req.createdAt };
        }
    }
}

function summarizePendingRequests(
    pending: ReadonlyMap<string, InternalPendingUIRequest>,
    maxItems: number = LIMITS.maxAgentPendingRequests,
    maxBytes: number = MAX_SUMMARY_PENDING_BYTES,
): PendingAgentUIRequest[] {
    if (pending.size === 0 || maxItems <= 0 || maxBytes <= 2) return [];
    const slice: InternalPendingUIRequest[] = [];
    for (const req of pending.values()) {
        slice.push(req);
        if (slice.length >= maxItems) break;
    }
    const perItemBudget = slice.length === 1
        ? Math.min(16 * KiB, Math.max(0, maxBytes - 200))
        : Math.max(0, Math.floor((maxBytes - slice.length * 180) / slice.length));
    const out: PendingAgentUIRequest[] = [];
    let usedBytes = 2;
    for (const req of slice) {
        let item = summarizePendingRequest(req, perItemBudget);
        let itemBytes = utf8Length(JSON.stringify(item)) + 1;
        if (usedBytes + itemBytes > maxBytes) {
            item = summarizePendingRequest(req, 0);
            itemBytes = utf8Length(JSON.stringify(item)) + 1;
            if (usedBytes + itemBytes > maxBytes) break;
        }
        out.push(item);
        usedBytes += itemBytes;
    }
    return out;
}

export class AgentManager {
    readonly #account: Account;
    readonly #piPath: string | undefined;
    readonly #place: (realCwd: string) => Placement | undefined;
    readonly #broadcast: (message: NodeEvent, exclude?: AgentPeer) => void;
    readonly #log: (line: string) => void;
    readonly #onChanged: () => void;
    #agents = new Map<string, ManagedAgent>();
    #inFlightSpawns = new Set<InFlightSpawn>();
    #startingCount = 0;
    #shuttingDown = false;

    constructor(options: AgentManagerOptions) {
        this.#account = options.account;
        this.#piPath = options.piPath;
        this.#place = options.place;
        this.#broadcast = options.broadcast;
        this.#log = options.log;
        this.#onChanged = options.onChanged ?? (() => {});
    }

    get piPath(): string | undefined { return this.#piPath; }
    get count(): number { this.#pruneExpired(); return this.#agents.size; }
    get liveCount(): number {
        let count = 0;
        for (const agent of this.#agents.values()) if (agent.status !== "exited") count++;
        return count;
    }

    list(): AgentInfo[] {
        this.#pruneExpired();
        const sorted = [...this.#agents.values()]
            .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
        const agents = sorted.map(agent => this.#info(agent));
        const envelopeOverhead = 128;
        let totalBytes = envelopeOverhead + utf8Length(JSON.stringify(agents));
        if (totalBytes > MAX_LIST_REPLY_BYTES) {
            const stripped = sorted.map(agent => this.#info(agent, 0));
            const baseBytes = envelopeOverhead + utf8Length(JSON.stringify(stripped));
            const budget = Math.max(0, MAX_LIST_REPLY_BYTES - baseBytes);
            const withPending = sorted.filter(a => a.pendingRequests.size > 0).length;
            const perAgentBudget = withPending > 0 ? Math.floor(budget / withPending) : 0;
            for (let i = 0; i < sorted.length; i++) {
                if (sorted[i]!.pendingRequests.size > 0) {
                    agents[i] = this.#info(sorted[i]!, perAgentBudget);
                }
            }
            totalBytes = envelopeOverhead + utf8Length(JSON.stringify(agents));
            if (totalBytes > MAX_LIST_REPLY_BYTES) {
                for (let i = 0; i < sorted.length; i++) {
                    if (agents[i]!.pendingRequests.length > 0) {
                        agents[i] = { ...agents[i]!, pendingRequests: [] };
                    }
                }
            }
        }
        return agents;
    }

    async spawn(
        creator: AgentPeer | undefined,
        params: { cwd: string; name?: string; provider?: string; model?: string; thinking?: string },
    ): Promise<AgentInfo> {
        if (this.#shuttingDown) throw new NodeError("exited", "daemon shutting down");
        if (!this.#piPath) throw new NodeError("not_found", "pi executable not found on this node");
        if (!isAbsolutePath(params.cwd)) throw new NodeError("invalid", "cwd must be an absolute path");
        if (params.provider !== undefined && params.model === undefined) {
            throw new NodeError("invalid", "provider requires model");
        }
        if (this.liveCount + this.#startingCount >= LIMITS.maxAgents) {
            throw new NodeError("limit", `at most ${LIMITS.maxAgents} live agents`);
        }
        let stat;
        try { stat = statSync(params.cwd); }
        catch { throw new NodeError("not_found", `no directory ${params.cwd}`); }
        if (!stat.isDirectory()) throw new NodeError("not_a_directory", `${params.cwd} is not a directory`);
        const realCwd = realpathSync(params.cwd);
        if (this.#shuttingDown) throw new NodeError("exited", "daemon shutting down");

        const trimmedName = sanitizeLabel(params.name, LIMITS.maxAgentName);
        const argv: string[] = ["--mode", "rpc"];
        if (trimmedName) argv.push("--name", trimmedName);
        if (params.provider) argv.push("--provider", params.provider);
        if (params.model) argv.push("--model", params.model);
        if (params.thinking) argv.push("--thinking", params.thinking);

        const env = agentSpawnEnv({ account: this.#account, lang: process.env.LANG });
        this.#startingCount++;
        let inFlight: InFlightSpawn | undefined;
        try {
            const child = spawn(this.#piPath, argv, {
                cwd: realCwd,
                env,
                shell: false,
                stdio: ["pipe", "pipe", "pipe"],
            });
            child.stdin.on("error", () => {});

            const decoder = new LineDecoder(MAX_STDOUT_LINE_BYTES);
            const bufferedEvents: Record<string, unknown>[] = [];
            let stderrText = "";
            child.stderr.setEncoding("utf8");
            child.stderr.on("data", (chunk: string) => {
                if (utf8Length(stderrText) < MAX_STDERR_BYTES) {
                    stderrText = truncUtf8(stderrText + chunk, MAX_STDERR_BYTES);
                }
            });

            const stateData = await new Promise<Record<string, unknown>>((resolve, reject) => {
                let settled = false;
                const cleanup = (pauseStdout = false) => {
                    clearTimeout(timer);
                    child.stdout.off("data", onData);
                    child.off("error", onError);
                    child.off("exit", onExit);
                    if (pauseStdout) child.stdout.pause();
                };
                const fail = (error: NodeError, killChild = true) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (killChild) {
                        try { child.kill("SIGKILL"); } catch { /* already dead */ }
                    }
                    reject(error);
                };
                inFlight = {
                    child,
                    exited: child.exitCode !== null || child.signalCode !== null,
                    abort: () => fail(new NodeError("exited", "daemon shutting down"), false),
                };
                this.#inFlightSpawns.add(inFlight);
                child.once("exit", () => {
                    if (inFlight) inFlight.exited = true;
                });

                const timer = setTimeout(() => {
                    fail(new NodeError("io", "pi --mode rpc startup probe timed out"));
                }, timing.agentStartupTimeoutMs);
                timer.unref();

                const onError = (error: NodeJS.ErrnoException) => {
                    const msg = error.code === "ENOENT" ? `pi executable not found: ${this.#piPath}` : error.message;
                    fail(new NodeError(error.code === "ENOENT" ? "not_found" : "io", msg));
                };
                const onExit = (code: number | null, signal: string | null) => {
                    const detail = stderrText.trim();
                    const summary = detail
                        ? `: ${detail.split("\n").slice(-3).join(" | ")}`
                        : "";
                    fail(new NodeError("io", `pi exited during startup (code=${code}, signal=${signal})${summary}`));
                };
                const onData = (chunk: string) => {
                    let lines: string[];
                    try { lines = decoder.push(chunk); }
                    catch (error) {
                        if (error instanceof LineTooLong) {
                            fail(new NodeError("io", "pi emitted an oversized line during startup"));
                            return;
                        }
                        throw error;
                    }
                    for (let i = 0; i < lines.length; i++) {
                        const parsed = parseJson(lines[i]!);
                        if (!isRecord(parsed) || typeof parsed.type !== "string") continue;
                        if (parsed.type === "response" && parsed.id === "__init_1") {
                            if (parsed.success === true) {
                                for (let j = i + 1; j < lines.length; j++) {
                                    const trailing = parseJson(lines[j]!);
                                    if (isRecord(trailing) && typeof trailing.type === "string") {
                                        bufferedEvents.push(trailing);
                                    }
                                }
                                settled = true;
                                cleanup(true);
                                resolve(isRecord(parsed.data) ? parsed.data : {});
                                return;
                            }
                            const errMsg = typeof parsed.error === "string" ? parsed.error : "pi get_state failed";
                            fail(new NodeError("io", errMsg));
                            return;
                        }
                        bufferedEvents.push(parsed);
                    }
                };

                child.stdout.setEncoding("utf8");
                child.stdout.on("data", onData);
                child.once("error", onError);
                child.once("exit", onExit);

                try {
                    child.stdin.write(`${JSON.stringify({ id: "__init_1", type: "get_state" })}\n`);
                } catch (error) {
                    fail(new NodeError("io", `failed to write startup probe: ${(error as Error).message}`));
                }
            });

            if (this.#shuttingDown) {
                try { child.kill("SIGKILL"); } catch { /* already dead */ }
                throw new NodeError("exited", "daemon shutting down");
            }

            const id = newId();
            const now = Date.now();
            const stateModel = isRecord(stateData.model) ? stateData.model : undefined;
            const provider = sanitizeLabel(stateModel?.provider, 256) ?? sanitizeLabel(params.provider, 256);
            const model = sanitizeLabel(stateModel?.id, 256)
                ?? sanitizeLabel(stateData.model, 256)
                ?? sanitizeLabel(params.model, 256);
            const thinking = sanitizeLabel(stateData.thinkingLevel, 256) ?? sanitizeLabel(params.thinking, 256);
            const sessionId = sanitizeLabel(stateData.sessionId, 256);
            const sessionFile = sanitizeSessionFile(stateData.sessionFile);
            const sessionName = sanitizeLabel(stateData.sessionName, LIMITS.maxAgentName) ?? trimmedName;
            const streaming = Boolean(stateData.isStreaming);

            const agent: ManagedAgent = {
                id,
                name: sessionName,
                cwd: params.cwd,
                realCwd,
                pid: child.pid ?? 0,
                createdAt: now,
                provider,
                model,
                thinking,
                sessionId,
                sessionFile,
                status: streaming ? "running" : "waiting_input",
                streaming,
                exited: undefined,
                exitedAt: undefined,
                lastUsedAt: now,
                placed: this.#place(realCwd),
                child,
                pendingRequests: new Map(),
                resolvedRequestIds: new Set(),
                pendingCommands: new Map(),
                cmdCounter: 0,
                ring: [],
                ringBytes: 0,
                evictedMaxSeq: 0,
                latestSeq: 0,
                attachments: new Map(),
                stopping: false,
                killTimer: undefined,
                ttlTimer: undefined,
            };

            this.#agents.set(id, agent);
            this.#log(`agent ${id} pid ${agent.pid}: ${this.#piPath} ${argv.join(" ")}`);
            const createdInfo = this.#info(agent);
            this.#announce(creator, createdInfo);

            let bufferedMetaChanged = false;
            for (const ev of bufferedEvents) {
                if (this.#handleStdoutEvent(agent, ev, { suppressStatus: true })) {
                    bufferedMetaChanged = true;
                }
            }
            if (bufferedMetaChanged) {
                setImmediate(() => {
                    if (this.#agents.get(id) === agent && !this.#shuttingDown) {
                        this.#broadcast({ type: "agent.status", agent: this.#info(agent) });
                    }
                });
            }

            this.#wireChild(agent, decoder);
            this.#onChanged();
            return createdInfo;
        } finally {
            if (inFlight) this.#inFlightSpawns.delete(inFlight);
            this.#startingCount--;
        }
    }

    attach(peer: AgentPeer, agentId: string, afterSeq = 0): { agent: AgentInfo; truncated: boolean; latestSeq: number } {
        const agent = this.#get(agentId);
        agent.lastUsedAt = Date.now();
        const truncated = afterSeq < agent.evictedMaxSeq;
        const replay = agent.ring.filter(entry => entry.seq > afterSeq).map(entry => ({ seq: entry.seq, event: entry.event }));
        const attachment: AgentAttachment = { peer, buffering: true, queue: [] };
        agent.attachments.set(peer, attachment);
        setImmediate(() => {
            if (peer.closed || agent.attachments.get(peer) !== attachment) return;
            for (const item of replay) {
                peer.send({ type: "agent.event", agentId: agent.id, seq: item.seq, event: item.event });
            }
            attachment.buffering = false;
            while (attachment.queue.length > 0) {
                const live = attachment.queue.shift()!;
                if (peer.closed || agent.attachments.get(peer) !== attachment) return;
                peer.send({ type: "agent.event", agentId: agent.id, seq: live.seq, event: live.event });
            }
        });
        return { agent: this.#info(agent), truncated, latestSeq: agent.latestSeq };
    }

    detach(peer: AgentPeer, agentId: string): void {
        const agent = this.#get(agentId);
        agent.attachments.delete(peer);
    }

    detachPeer(peer: AgentPeer): void {
        for (const agent of this.#agents.values()) {
            agent.attachments.delete(peer);
        }
    }

    async command(agentId: string, command: AgentCommand): Promise<{ response: AgentCommandResponse }> {
        const agent = this.#get(agentId);
        if (agent.status === "exited") throw new NodeError("exited", "the agent has exited");
        if (agent.stopping) throw new NodeError("exited", "the agent is stopping");

        const clean: AgentCommand = (() => {
            switch (command.type) {
                case "prompt":
                    return {
                        type: "prompt",
                        message: command.message,
                        ...(command.images ? { images: command.images.map(img => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })) } : {}),
                        ...(command.streamingBehavior ? { streamingBehavior: command.streamingBehavior } : {}),
                    };
                case "steer":
                    return {
                        type: "steer",
                        message: command.message,
                        ...(command.images ? { images: command.images.map(img => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })) } : {}),
                    };
                case "follow_up":
                    return {
                        type: "follow_up",
                        message: command.message,
                        ...(command.images ? { images: command.images.map(img => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })) } : {}),
                    };
                case "abort":
                    return { type: "abort" };
            }
        })();

        if (utf8Length(JSON.stringify(clean)) > LIMITS.maxAgentCommandBytes) {
            throw new NodeError("too_large", `command exceeds ${LIMITS.maxAgentCommandBytes} bytes`);
        }

        if (agent.child.stdin.destroyed || !agent.child.stdin.writable) {
            throw new NodeError("io", "agent stdin is not writable");
        }

        const cmdId = `cmd_${++agent.cmdCounter}`;
        const wire = JSON.stringify({ id: cmdId, ...clean });
        const response = await new Promise<AgentCommandResponse>((resolve, reject) => {
            const timer = setTimeout(() => {
                agent.pendingCommands.delete(cmdId);
                reject(new NodeError("io", `agent command ${clean.type} timed out`));
            }, timing.agentCommandTimeoutMs);
            timer.unref();
            agent.pendingCommands.set(cmdId, { id: cmdId, command: clean.type, resolve, reject, timer });
            try {
                agent.child.stdin.write(`${wire}\n`);
            } catch (error) {
                clearTimeout(timer);
                agent.pendingCommands.delete(cmdId);
                reject(new NodeError("io", `failed to write command: ${(error as Error).message}`));
            }
        });
        return { response };
    }

    respond(agentId: string, requestId: string, response: AgentUIResponse): AgentInfo {
        const agent = this.#get(agentId);
        if (agent.status === "exited") throw new NodeError("exited", "the agent has exited");
        if (agent.stopping) throw new NodeError("exited", "the agent is stopping");

        const pending = agent.pendingRequests.get(requestId);
        if (!pending) {
            if (agent.resolvedRequestIds.has(requestId)) {
                throw new NodeError("conflict", `request ${requestId} was already resolved`);
            }
            throw new NodeError("not_found", `no pending request ${requestId} for agent ${agentId}`);
        }

        const cancelled = "cancelled" in response && response.cancelled === true;
        if (!cancelled) {
            if (pending.method === "confirm") {
                if (!("confirmed" in response) || typeof response.confirmed !== "boolean") {
                    throw new NodeError("invalid", "confirm request requires { confirmed: boolean } or { cancelled: true }");
                }
            } else if (pending.method === "select") {
                if (!("value" in response) || typeof response.value !== "string" || !pending.allowedOptions?.has(response.value)) {
                    throw new NodeError("invalid", "select request requires a listed option value or { cancelled: true }");
                }
            } else {
                if (!("value" in response) || typeof response.value !== "string") {
                    throw new NodeError("invalid", `${pending.method} request requires { value: string } or { cancelled: true }`);
                }
            }
        }

        const wire = JSON.stringify({ type: "extension_ui_response", id: requestId, ...response });
        if (utf8Length(wire) > LIMITS.maxAgentCommandBytes) {
            throw new NodeError("too_large", `response exceeds ${LIMITS.maxAgentCommandBytes} bytes`);
        }
        if (agent.child.stdin.destroyed || !agent.child.stdin.writable) {
            throw new NodeError("io", "agent stdin is not writable");
        }

        // Remove synchronously before writing so a second concurrent respond gets `conflict`.
        agent.pendingRequests.delete(requestId);
        agent.resolvedRequestIds.add(requestId);
        if (agent.resolvedRequestIds.size > MAX_RESOLVED_HISTORY) {
            const oldest = agent.resolvedRequestIds.values().next().value;
            if (oldest !== undefined) agent.resolvedRequestIds.delete(oldest);
        }
        this.#recomputeStatus(agent);

        try {
            agent.child.stdin.write(`${wire}\n`);
        } catch (error) {
            throw new NodeError("io", `failed to write UI response: ${(error as Error).message}`);
        }

        this.#emitEvent(agent, {
            type: "extension_ui_resolved",
            requestId,
            status: agent.status,
            resolution: cancelled ? "cancelled" : "responded",
            response,
        });
        const info = this.#info(agent);
        this.#broadcast({ type: "agent.status", agent: info });
        return info;
    }

    stop(agentId: string, signal: AgentSignal = "SIGTERM"): void {
        const agent = this.#get(agentId);
        if (agent.status === "exited") {
            this.#deleteAgent(agent);
            return;
        }
        agent.stopping = true;
        try { agent.child.kill(signal); } catch { /* already exiting */ }
        if (signal !== "SIGKILL" && !agent.killTimer) {
            agent.killTimer = setTimeout(() => {
                agent.killTimer = undefined;
                if (agent.status !== "exited") {
                    try { agent.child.kill("SIGKILL"); } catch { /* already dead */ }
                }
            }, timing.agentStopGraceMs);
            agent.killTimer.unref();
        } else if (signal === "SIGKILL" && agent.killTimer) {
            clearTimeout(agent.killTimer);
            agent.killTimer = undefined;
        }
    }

    reconcileCheckouts(checkouts: readonly Checkout[]): void {
        for (const agent of this.#agents.values()) {
            const placed = agent.status === "exited"
                ? agent.placed && checkouts.some(c => c.id === agent.placed!.checkoutId) ? agent.placed : undefined
                : place(agent.realCwd, checkouts);
            if (placed?.checkoutId === agent.placed?.checkoutId && placed?.worktreePath === agent.placed?.worktreePath) continue;
            agent.placed = placed;
            this.#broadcast({ type: "agent.status", agent: this.#info(agent) });
        }
    }

    async shutdown(): Promise<void> {
        this.#shuttingDown = true;
        const inFlight = [...this.#inFlightSpawns];
        for (const entry of inFlight) {
            entry.abort();
            if (!entry.exited) {
                try { entry.child.kill("SIGTERM"); } catch { /* already dead */ }
            }
        }
        const live = [...this.#agents.values()].filter(agent => agent.status !== "exited");
        for (const agent of live) {
            agent.stopping = true;
            if (agent.killTimer) {
                clearTimeout(agent.killTimer);
                agent.killTimer = undefined;
            }
            try { agent.child.kill("SIGTERM"); } catch { /* already dead */ }
        }
        const graceMs = Math.min(timing.agentStopGraceMs, 2_000);
        const hasSurvivors = () =>
            live.some(agent => agent.status !== "exited")
            || inFlight.some(entry => !entry.exited);
        for (let waited = 0; waited < graceMs && hasSurvivors(); waited += 25) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        let sentSigkill = false;
        for (const entry of inFlight) {
            if (!entry.exited) {
                sentSigkill = true;
                try { entry.child.kill("SIGKILL"); } catch { /* already dead */ }
            }
        }
        for (const agent of [...this.#agents.values()]) {
            if (agent.status !== "exited") {
                sentSigkill = true;
                try { agent.child.kill("SIGKILL"); } catch { /* already dead */ }
            }
            if (agent.killTimer) clearTimeout(agent.killTimer);
            if (agent.ttlTimer) clearTimeout(agent.ttlTimer);
            for (const pending of agent.pendingCommands.values()) {
                clearTimeout(pending.timer);
                pending.reject(new NodeError("exited", "daemon shutting down"));
            }
            agent.pendingCommands.clear();
            this.#agents.delete(agent.id);
        }
        if (sentSigkill) {
            for (let waited = 0; waited < 1_000 && hasSurvivors(); waited += 20) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Internals

    #get(agentId: string): ManagedAgent {
        this.#pruneExpired();
        const agent = this.#agents.get(agentId);
        if (!agent) throw new NodeError("not_found", `no agent ${agentId}`);
        return agent;
    }

    #info(agent: ManagedAgent, pendingBudgetBytes = MAX_SUMMARY_PENDING_BYTES): AgentInfo {
        const build = (budget: number): AgentInfo => ({
            agentId: agent.id,
            ...(agent.name ? { name: agent.name } : {}),
            cwd: agent.cwd,
            pid: agent.pid,
            createdAt: agent.createdAt,
            ...(agent.provider ? { provider: agent.provider } : {}),
            ...(agent.model ? { model: agent.model } : {}),
            ...(agent.thinking ? { thinking: agent.thinking } : {}),
            ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
            ...(agent.sessionFile ? { sessionFile: agent.sessionFile } : {}),
            status: agent.status,
            ...(agent.exited ? { exited: agent.exited } : {}),
            pendingRequests: summarizePendingRequests(agent.pendingRequests, LIMITS.maxAgentPendingRequests, budget),
            latestSeq: agent.latestSeq,
            ...(agent.placed ? { checkoutId: agent.placed.checkoutId, worktreePath: agent.placed.worktreePath } : {}),
        });
        let info = build(pendingBudgetBytes);
        const totalBytes = utf8Length(JSON.stringify(info));
        if (totalBytes > LIMITS.maxAgentInfoBytes && info.pendingRequests.length > 0) {
            const pendingBytes = utf8Length(JSON.stringify(info.pendingRequests));
            const baseBytes = totalBytes - pendingBytes;
            const remaining = Math.max(0, LIMITS.maxAgentInfoBytes - baseBytes - 32);
            info = build(remaining);
            if (utf8Length(JSON.stringify(info)) > LIMITS.maxAgentInfoBytes) {
                info = { ...info, pendingRequests: [] };
            }
        }
        return info;
    }

    #announce(creator: AgentPeer | undefined, agent: AgentInfo): void {
        const message: NodeEvent = { type: "agent.created", agent };
        this.#broadcast(message, creator);
        if (creator) {
            setImmediate(() => { if (!creator.closed) creator.send(message); });
        }
    }

    #recomputeStatus(agent: ManagedAgent): boolean {
        if (agent.exited) return false;
        const next: AgentStatus = agent.pendingRequests.size > 0
            ? "waiting_approval"
            : agent.streaming
                ? "running"
                : "waiting_input";
        if (next === agent.status) return false;
        agent.status = next;
        return true;
    }

    #wireChild(agent: ManagedAgent, initialDecoder: LineDecoder): void {
        let decoder = initialDecoder;
        let discardingOversizedLine = false;
        const processLines = (lines: string[]) => {
            for (const line of lines) {
                const parsed = parseJson(line);
                if (!isRecord(parsed) || typeof parsed.type !== "string") continue;
                this.#handleStdoutEvent(agent, parsed);
            }
        };
        const onData = (chunk: string) => {
            let pending = chunk;
            while (pending.length > 0) {
                if (discardingOversizedLine) {
                    const nl = pending.indexOf("\n");
                    if (nl === -1) return;
                    discardingOversizedLine = false;
                    pending = pending.slice(nl + 1);
                    continue;
                }
                let lines: string[];
                try {
                    lines = decoder.push(pending);
                    pending = "";
                } catch (error) {
                    if (error instanceof LineTooLong) {
                        processLines(error.validLines);
                        this.#log(`agent ${agent.id}: stdout line exceeded ${MAX_STDOUT_LINE_BYTES} bytes; resetting decoder`);
                        decoder = new LineDecoder(MAX_STDOUT_LINE_BYTES);
                        this.#emitEvent(agent, { type: "extension_error", error: "oversized stdout line dropped", truncated: true });
                        if (error.hasNewline) {
                            pending = error.remainder;
                            continue;
                        }
                        discardingOversizedLine = true;
                        return;
                    }
                    throw error;
                }
                processLines(lines);
            }
        };
        agent.child.stdout.on("data", onData);
        agent.child.stdout.resume();
        agent.child.once("exit", (code, signal) => this.#onChildExit(agent, code, signal));
    }

    #handleStdoutEvent(agent: ManagedAgent, event: Record<string, unknown>, options?: { suppressStatus?: boolean }): boolean {
        if (event.type === "response") {
            const id = typeof event.id === "string" ? event.id : undefined;
            if (id === "__init_1") return false;
            if (id && agent.pendingCommands.has(id)) {
                const pending = agent.pendingCommands.get(id)!;
                agent.pendingCommands.delete(id);
                clearTimeout(pending.timer);
                if (event.success === true) {
                    const data = isRecord(event.data) ? event.data : undefined;
                    pending.resolve({
                        command: typeof event.command === "string" ? event.command : pending.command,
                        ...(data ? { data } : {}),
                    });
                } else {
                    const errMsg = typeof event.error === "string" ? event.error : `command ${pending.command} failed`;
                    pending.reject(new NodeError("invalid", errMsg));
                }
            }
            return false;
        }

        let metaChanged = false;
        let pendingRequestId: string | undefined;
        switch (event.type) {
            case "agent_start":
                agent.streaming = true;
                if (this.#recomputeStatus(agent)) metaChanged = true;
                break;
            case "agent_settled":
                agent.streaming = false;
                if (this.#recomputeStatus(agent)) metaChanged = true;
                break;
            case "message_end":
                if (isRecord(event.message) && event.message.role === "assistant") {
                    const nextProvider = sanitizeLabel(event.message.provider, 256);
                    if (nextProvider && nextProvider !== agent.provider) {
                        agent.provider = nextProvider;
                        metaChanged = true;
                    }
                    const nextModel = sanitizeLabel(event.message.model, 256);
                    if (nextModel && nextModel !== agent.model) {
                        agent.model = nextModel;
                        metaChanged = true;
                    }
                }
                break;
            case "session_info_changed": {
                const nextName = sanitizeLabel(event.name, LIMITS.maxAgentName);
                if (nextName !== agent.name) {
                    agent.name = nextName;
                    metaChanged = true;
                }
                break;
            }
            case "thinking_level_changed": {
                const nextThinking = sanitizeLabel(event.level, 256);
                if (nextThinking && nextThinking !== agent.thinking) {
                    agent.thinking = nextThinking;
                    metaChanged = true;
                }
                break;
            }
            case "extension_ui_request": {
                const pending = parsePendingUIRequest(event, Date.now());
                if (pending && (agent.pendingRequests.has(pending.id) || agent.pendingRequests.size < MAX_INTERNAL_PENDING_REQUESTS)) {
                    agent.pendingRequests.set(pending.id, pending);
                    pendingRequestId = pending.id;
                    this.#recomputeStatus(agent);
                    metaChanged = true; // pendingRequests changed on AgentInfo
                }
                break;
            }
        }

        this.#emitEvent(agent, event, pendingRequestId);
        if (metaChanged && !options?.suppressStatus) {
            this.#broadcast({ type: "agent.status", agent: this.#info(agent) });
        }
        return metaChanged;
    }

    #emitEvent(agent: ManagedAgent, rawEvent: Record<string, unknown>, pendingRequestId?: string): void {
        const seq = ++agent.latestSeq;
        const safeType = sanitizeLabel(rawEvent.type, 128) ?? "unknown_event";
        const normalizedEvent = safeType === rawEvent.type ? rawEvent : { ...rawEvent, type: safeType };
        const event = compactEvent(agent.id, seq, normalizedEvent);
        const bytes = utf8Length(JSON.stringify({ seq, event }));
        agent.ring.push({ seq, event, bytes, ...(pendingRequestId ? { pendingRequestId } : {}) });
        agent.ringBytes += bytes;
        while (agent.ring.length > LIMITS.maxAgentRingEvents || agent.ringBytes > LIMITS.maxAgentRingBytes) {
            let evictIdx = agent.ring.findIndex(entry => !entry.pendingRequestId || !agent.pendingRequests.has(entry.pendingRequestId));
            if (evictIdx === -1) evictIdx = 0;
            const [dropped] = agent.ring.splice(evictIdx, 1);
            if (!dropped) break;
            agent.ringBytes -= dropped.bytes;
            if (dropped.seq > agent.evictedMaxSeq) agent.evictedMaxSeq = dropped.seq;
        }
        for (const [peer, attachment] of agent.attachments) {
            if (peer.closed) {
                agent.attachments.delete(peer);
                continue;
            }
            if (attachment.buffering) {
                attachment.queue.push({ seq, event });
            } else {
                peer.send({ type: "agent.event", agentId: agent.id, seq, event });
            }
        }
    }

    #onChildExit(agent: ManagedAgent, code: number | null, signal: string | null): void {
        if (agent.killTimer) {
            clearTimeout(agent.killTimer);
            agent.killTimer = undefined;
        }
        if (agent.status === "exited") return;
        agent.status = "exited";
        agent.streaming = false;
        const safeSignal = signal !== null ? (sanitizeLabel(signal, 32) ?? null) : null;
        agent.exited = { code, signal: safeSignal };
        agent.exitedAt = Date.now();
        agent.lastUsedAt = agent.exitedAt;
        const clearedIds = [...agent.pendingRequests.keys()];
        agent.pendingRequests.clear();

        for (const pending of agent.pendingCommands.values()) {
            clearTimeout(pending.timer);
            pending.reject(new NodeError("exited", this.#shuttingDown ? "daemon shutting down" : "the agent has exited"));
        }
        agent.pendingCommands.clear();

        if (this.#shuttingDown) return;

        for (const requestId of clearedIds) {
            this.#emitEvent(agent, {
                type: "extension_ui_resolved",
                requestId,
                status: "exited",
                resolution: "exited",
            });
        }
        this.#emitEvent(agent, { type: "process_exit", code, signal: safeSignal });

        if (agent.stopping) {
            this.#deleteAgent(agent);
            return;
        }

        this.#broadcast({ type: "agent.status", agent: this.#info(agent) });
        this.#enforceExitedCap();
        agent.ttlTimer = setTimeout(() => {
            agent.ttlTimer = undefined;
            if (this.#agents.get(agent.id) === agent && agent.status === "exited") {
                this.#deleteAgent(agent);
            }
        }, timing.agentExitedTtlMs);
        agent.ttlTimer.unref();
        this.#onChanged();
    }

    #deleteAgent(agent: ManagedAgent): void {
        if (agent.killTimer) {
            clearTimeout(agent.killTimer);
            agent.killTimer = undefined;
        }
        if (agent.ttlTimer) {
            clearTimeout(agent.ttlTimer);
            agent.ttlTimer = undefined;
        }
        if (!this.#agents.delete(agent.id)) return;
        this.#broadcast({ type: "agent.removed", agentId: agent.id });
        this.#onChanged();
    }

    #enforceExitedCap(): void {
        const exited = [...this.#agents.values()].filter(a => a.status === "exited");
        if (exited.length <= LIMITS.maxExitedAgents) return;
        exited.sort((a, b) => a.lastUsedAt - b.lastUsedAt || (a.exitedAt ?? 0) - (b.exitedAt ?? 0));
        while (exited.length > LIMITS.maxExitedAgents) {
            const victim = exited.shift()!;
            this.#deleteAgent(victim);
        }
    }

    #pruneExpired(now = Date.now()): void {
        for (const agent of [...this.#agents.values()]) {
            if (agent.status === "exited" && agent.exitedAt !== undefined && now - agent.exitedAt >= timing.agentExitedTtlMs) {
                this.#deleteAgent(agent);
            }
        }
    }
}
