/** Test helpers: temporary node homes, an inner-protocol client over the daemon socket, and a headless screen. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	encodeLine,
	LineDecoder,
	parseNodeMessage,
	PROTOCOL_VERSION,
	sanitize,
	type NodeEvent,
	type NodeMessage,
	type Snapshot,
} from "@pika/protocol/protocol";
import { Daemon, type DaemonOptions, type Peer } from "../src/daemon.ts";
import { asNodeError } from "../src/errors.ts";
import { GhosttyHeadless } from "../src/ghostty.ts";
import { openNodeDb, runInTransaction } from "../src/node-db.ts";
import { ensureDirs, paths, type Paths } from "../src/paths.ts";
import { saveConfig, type Config } from "../src/store.ts";
import { applyWidths } from "../src/widths.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const BIN = join(ROOT, "bin", "pika-node");
export const MOCK_AGENT_WORKER = join(ROOT, "tests", "fixtures", "mock-agent-host.mjs");
export const REAL_AGENT_WORKER = join(ROOT, "src", "agent-host.ts");

/** A short temporary home (unix socket paths are limited to ~104 bytes on macOS). */
export function tempHome(): Paths & { cleanup: () => void } {
    const base = realpathSync(process.platform === "darwin" ? "/tmp" : tmpdir());
    const home = mkdtempSync(join(base, "pn-"));
    return { ...paths(home), cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/** A temporary workspace directory outside `$PIKA_NODE_HOME` (respecting RFC-004 §3.2 path deny policy). */
export function tempWorkspace(): { dir: string; cleanup: () => void } {
    const base = realpathSync(process.platform === "darwin" ? "/tmp" : tmpdir());
    const dir = mkdtempSync(join(base, "pw-"));
    return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function cli(p: Paths, args: string[], options: { input?: string; env?: Record<string, string> } = {}): string {
    return execFileSync(BIN, args, { env: { ...process.env, PIKA_NODE_HOME: p.home, ...options.env }, input: options.input, encoding: "utf8", timeout: 30_000 });
}

/** Runs git in a test fixture directory with deterministic author and default-branch config. */
export function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { encoding: "utf8" }).trim();
}

/** Extracts the inner-protocol error code from an unknown error via `asNodeError`. */
export function errorCode(error: unknown): string {
    return asNodeError(error).code;
}

type Message = NodeMessage & Record<string, unknown>;

/** Collects messages and resolves waiters; shared by the socket client and the E2E test client. */
export class Inbox {
    messages: Message[] = [];
    #waiters: { match: (message: Message) => boolean; resolve: (message: Message) => void }[] = [];
    #next = 0;

    push(message: Message): void {
        this.messages.push(message);
        for (const waiter of [...this.#waiters]) {
            if (waiter.match(message)) {
                this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
                waiter.resolve(message);
            }
        }
    }

    /** The first message (already received or future) that matches. */
    waitFor(match: (message: Message) => boolean, timeoutMs = 10_000, label = "message"): Promise<Message> {
        const found = this.messages.find(match);
        if (found) return Promise.resolve(found);
        return this.next(match, timeoutMs, label);
    }

    /** The next future message that matches. */
    next(match: (message: Message) => boolean, timeoutMs = 10_000, label = "message"): Promise<Message> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#waiters = this.#waiters.filter(waiter => waiter.resolve !== done);
                reject(new Error(`timed out waiting for ${label}; last messages: ${JSON.stringify(this.messages.slice(-5)).slice(0, 2_000)}`));
            }, timeoutMs);
            const done = (message: Message) => { clearTimeout(timer); resolve(message); };
            this.#waiters.push({ match, resolve: done });
        });
    }

    newId(): string { return `r${++this.#next}`; }
}

export interface InnerClient {
    inbox: Inbox;
    send(message: object): void;
    request<T = Record<string, unknown>>(type: string, params?: object): Promise<T>;
    requestError(type: string, params?: object): Promise<{ code: string; message: string }>;
    close(): void;
}

export function innerClient(inbox: Inbox, send: (message: object) => void, close: () => void): InnerClient {
    const call = async (type: string, params: object = {}) => {
        const id = inbox.newId();
        send({ type, id, ...params });
        return inbox.waitFor(message => message.type === "reply" && message.id === id, 15_000, `reply to ${type}`) as Promise<Message & { result?: unknown; error?: { code: string; message: string } }>;
    };
    return {
        inbox,
        send,
        close,
        async request<T>(type: string, params?: object) {
            const reply = await call(type, params);
            if (reply.error) throw new Error(`${type} failed: ${reply.error.code}: ${reply.error.message}`);
            return reply.result as T;
        },
        async requestError(type: string, params?: object) {
            const reply = await call(type, params);
            if (!reply.error) throw new Error(`${type} unexpectedly succeeded`);
            return reply.error;
        },
    };
}

/** `role: "client"` on the daemon socket: what `pika-node attach` does. */
export async function socketClient(p: Paths): Promise<InnerClient & { socket: Socket }> {
    const socket = connect(p.socket);
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    const inbox = new Inbox();
    const decoder = new LineDecoder();
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { for (const line of decoder.push(chunk)) inbox.push(JSON.parse(line)); });
    socket.write(encodeLine({ type: "hello", role: "client", version: "test", protocolVersion: PROTOCOL_VERSION }));
    await inbox.waitFor(message => message.type === "welcome");
    return { ...innerClient(inbox, message => socket.write(encodeLine(message)), () => socket.destroy()), socket };
}

/** A client-side screen: a snapshot, then `term.output` from `outputSequence + 1`, as the web UI does. */
export class Screen {
    terminal: GhosttyHeadless;
    seq: number;
    constructor(snapshot: Snapshot) {
        this.terminal = new GhosttyHeadless({ cols: snapshot.cols, rows: snapshot.rows, scrollback: 1_000 });
        applyWidths(this.terminal);
        this.terminal.write(snapshot.data);
        this.seq = snapshot.outputSequence;
    }
    apply(messages: Message[], terminalId: string): void {
        for (const message of messages) {
            if (message.type !== "term.output" || message.terminalId !== terminalId) continue;
            const seq = message.seq as number;
            if (seq <= this.seq) continue;
            if (seq !== this.seq + 1) throw new Error(`gap: ${this.seq} → ${seq}`);
            this.terminal.write(message.data as string);
            this.seq = seq;
        }
    }
    /** The visible rows, trailing spaces trimmed. */
    lines(): string[] {
        this.terminal.vt.update();
        const rows: string[] = [];
        for (let y = 0; y < this.terminal.rows; y++) {
            const cells = this.terminal.vt.renderState.getRow(y) ?? [];
            const graphemes = this.terminal.vt.renderState.getRowGraphemes(y);
            let line = "";
            for (let x = 0; x < cells.length; x++) {
                const cell = cells[x]!;
                if (cell.width === 0) continue;
                if (cell.graphemeLen > 0) line += graphemes[x] ?? String.fromCodePoint(cell.codepoint);
                else line += cell.codepoint ? String.fromCodePoint(cell.codepoint) : " ";
            }
            rows.push(line.trimEnd());
        }
        return rows;
    }
    /** The visible rows, trailing spaces trimmed. */
    async text(): Promise<string> {
        return this.lines().join("\n").replace(/\n+$/, "");
    }
    dispose(): void { this.terminal.dispose(); }
}

/** All `term.output` data of a terminal after `after`, in seq order. */
export const outputAfter = (inbox: Inbox, terminalId: string, after = 0): string => inbox.messages
    .filter(message => message.type === "term.output" && message.terminalId === terminalId && (message.seq as number) > after)
    .map(message => message.data as string).join("");

export const until = async (check: () => boolean | Promise<boolean>, timeoutMs = 10_000, label = "condition"): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!await check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 25));
    }
};

/** Whether an attach reply's snapshot shows any text: a prompt printed before the attach is there, not in `term.output`. */
const snapshotShows = (message: Message, terminalId: string): boolean => {
    const result = message.type === "reply" ? message.result as { terminal?: { terminalId?: string }; snapshot?: { data?: string } } | undefined : undefined;
    return result?.terminal?.terminalId === terminalId && sanitize(result.snapshot?.data).trim() !== "";
};

/**
 * Waits until a terminal printed something and then stayed quiet for `quietMs` (a shell is at its prompt). What it
 * printed may be in an attach snapshot already in the inbox, and then no `term.output` need follow.
 */
export async function settle(inbox: Inbox, terminalId: string, quietMs = 700, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const count = () => inbox.messages.filter(message => (message.type === "term.output" && message.terminalId === terminalId) || snapshotShows(message, terminalId)).length;
    let seen = count();
    let quietSince = Date.now();
    while (seen === 0 || Date.now() - quietSince < quietMs) {
        if (Date.now() > deadline) throw new Error(`terminal ${terminalId} did not settle`);
        await new Promise(resolve => setTimeout(resolve, 50));
        const now = count();
        if (now !== seen) { seen = now; quietSince = Date.now(); }
    }
}

export interface ConnectedDaemonPeer {
    client: InnerClient;
    peer: Peer;
    welcome: Record<string, unknown>;
}

/** Connects an in-process `Peer` to `daemon`, optionally validating every emitted frame via `parseNodeMessage`. */
export function connectDaemonPeer(
    daemon: Daemon,
    options: {
        role?: "admin" | "member";
        name?: string;
        channelId?: string;
        fingerprint?: string;
        validate?: boolean;
        onClosedSend?: () => void;
    } = {},
): ConnectedDaemonPeer {
    const inbox = new Inbox();
    let closed = false;
    const peer: Peer = {
        name: options.name ?? "peer-1",
        ...(options.channelId ? { channelId: options.channelId } : {}),
        ...(options.fingerprint ? { clientFingerprint: options.fingerprint } : {}),
        role: options.role ?? "admin",
        get closed() { return closed; },
        send(message: NodeMessage) {
            if (closed) {
                options.onClosedSend?.();
                return;
            }
            if (options.validate !== false) {
                const parsed = parseNodeMessage(message);
                if (!parsed.ok) {
                    throw new Error(`daemon emitted invalid ${message.type}: ${JSON.stringify(message).slice(0, 500)}`);
                }
            }
            inbox.push(message as Message);
        },
        buffered: () => 0,
    };
    daemon.addPeer(peer);
    const welcome = (inbox.messages.find(m => m.type === "welcome") ?? {}) as Record<string, unknown>;
    const client = innerClient(
        inbox,
        msg => daemon.handle(peer, msg),
        () => {
            if (closed) return;
            closed = true;
            daemon.removePeer(peer);
        },
    );
    return { client, peer, welcome };
}

export interface DaemonTestEnvOptions {
    home?: Paths & { cleanup: () => void };
    workspace?: { dir: string; cleanup: () => void };
    accountHome?: string;
    nodeId?: string | (() => string);
    server?: { url: string; credential: string } | null;
    config?: Partial<Config>;
    beforeDaemon?: (home: Paths & { cleanup: () => void }, workspace: { dir: string; cleanup: () => void }) => void;
    agentOptions?: DaemonOptions["agentOptions"];
    modelsOptions?: DaemonOptions["modelsOptions"];
    browserOptions?: DaemonOptions["browserOptions"];
    rtcOptions?: DaemonOptions["rtcOptions"];
    autoUpgradeOptions?: DaemonOptions["autoUpgradeOptions"];
    gcOptions?: DaemonOptions["gcOptions"];
    cloudEntryPath?: string;
    cloudTransitionRetryMs?: number;
    onHardReset?: (reason: string) => Promise<void> | void;
    fpChar?: string;
}

export interface DaemonTestEnv {
    home: Paths & { cleanup: () => void };
    workspace: { dir: string; cleanup: () => void };
    readonly daemon: Daemon;
    connect(role?: "admin" | "member", name?: string, fp?: string): InnerClient;
    connectPeer(role?: "admin" | "member", name?: string, fp?: string): ConnectedDaemonPeer;
    restart(overrides?: Partial<DaemonTestEnvOptions>): Daemon;
    cleanup(): Promise<void>;
}

/** Creates an isolated in-process `Daemon` + `tempHome` + `tempWorkspace` test environment with protocol-validated peers. */
export function createDaemonTestEnv(options: DaemonTestEnvOptions = {}): DaemonTestEnv {
    const ownsHome = !options.home;
    const ownsWorkspace = !options.workspace;
    const home = options.home ?? tempHome();
    const workspace = options.workspace ?? tempWorkspace();
    ensureDirs(home);

    const serverCfg = options.server === undefined
        ? { url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` }
        : options.server;
    saveConfig(home, {
        version: 1,
        roots: [workspace.dir],
        ...(serverCfg ? { server: serverCfg } : {}),
        ...(options.config ?? {}),
    });
    options.beforeDaemon?.(home, workspace);

    const makeDaemon = (opts: DaemonTestEnvOptions): Daemon =>
        new Daemon({
            paths: home,
            account: { home: opts.accountHome ?? workspace.dir, user: "tester", shell: "/bin/sh" },
            ...(opts.nodeId !== undefined ? { nodeId: typeof opts.nodeId === "function" ? opts.nodeId : () => opts.nodeId as string } : {}),
            agentOptions: { workerPath: MOCK_AGENT_WORKER, ...(opts.agentOptions ?? {}) },
            ...(opts.modelsOptions ? { modelsOptions: opts.modelsOptions } : {}),
            ...(opts.browserOptions ? { browserOptions: opts.browserOptions } : {}),
            ...(opts.rtcOptions ? { rtcOptions: opts.rtcOptions } : {}),
            ...(opts.autoUpgradeOptions ? { autoUpgradeOptions: opts.autoUpgradeOptions } : {}),
            ...(opts.gcOptions ? { gcOptions: opts.gcOptions } : {}),
            ...(opts.cloudEntryPath ? { cloudEntryPath: opts.cloudEntryPath } : {}),
            ...(opts.cloudTransitionRetryMs !== undefined ? { cloudTransitionRetryMs: opts.cloudTransitionRetryMs } : {}),
            ...(opts.onHardReset ? { onHardReset: opts.onHardReset } : {}),
        });

    let daemon = makeDaemon(options);
    let peerSeq = 0;
    const fpChar = options.fpChar ?? "a";

    const connectPeer = (role: "admin" | "member" = "admin", name?: string, fp?: string): ConnectedDaemonPeer => {
        const id = ++peerSeq;
        return connectDaemonPeer(daemon, {
            role,
            name: name ?? `peer-${id}`,
            channelId: `ch-${id}`,
            fingerprint: fp ?? `${id}`.padStart(64, fpChar),
        });
    };

    return {
        home,
        workspace,
        get daemon() { return daemon; },
        connect(role, name, fp) { return connectPeer(role, name, fp).client; },
        connectPeer,
        restart(overrides = {}) {
            daemon = makeDaemon({
                ...options,
                ...overrides,
                agentOptions: { ...(options.agentOptions ?? {}), ...(overrides.agentOptions ?? {}) },
            });
            return daemon;
        },
        async cleanup() {
            await daemon.shutdown();
            if (ownsHome) home.cleanup();
            if (ownsWorkspace) workspace.cleanup();
        },
    };
}

/** Writes a JSONL file from an array of entry objects. */
export function writeJsonl(filePath: string, entries: readonly unknown[]): void {
    writeFileSync(filePath, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`, "utf8");
}

export interface SeedSessionSpec {
    agentId: string;
    sessionId?: string;
    rootSessionId?: string;
    sessionIds?: string[];
    kind?: "agent" | "conversation" | "bot";
    cwd: string;
    realCwd?: string;
    name?: string;
    archived?: boolean;
    pinned?: boolean;
    generation?: number;
    leafId?: string | null;
    provider?: string;
    model?: string;
    thinking?: string;
    serviceTier?: string;
    contextWindow?: number;
    sessionFile?: string;
    workspaceId?: string;
    projectKey?: string;
    projectName?: string;
    projectRoot?: string;
    conversationTools?: Record<string, boolean>;
    botId?: string;
    botPermissionMode?: string;
    botTriggerKind?: string;
    botTools?: Record<string, boolean>;
    runState?: string;
    telemetrySummary?: { telemetry?: unknown; contextUsage?: unknown };
    createdAt?: number;
    updatedAt?: number;
}

/** Seeds `$PIKA_NODE_HOME/node.sqlite` `sessions` (and `session_index`) rows for tests. */
export function seedSessionRows(home: Pick<Paths, "db">, specs: readonly SeedSessionSpec[]): void {
    const now = Date.now();
    const db = openNodeDb(home.db);
    try {
        runInTransaction(db, () => {
            const ins = db.prepare(`
                INSERT OR REPLACE INTO sessions (
                    agent_id, session_id, root_session_id, session_ids_json, kind, cwd, real_cwd, name,
                    archived, pinned, generation, leaf_id, provider, model, thinking, service_tier,
                    context_window, session_file, workspace_id, project_key, project_name, project_root,
                    conversation_tools_json, bot_id, bot_permission_mode, bot_trigger_kind, bot_tools_json,
                    run_state, telemetry_summary_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            const insIdx = db.prepare("INSERT OR REPLACE INTO session_index (session_id, agent_id, kind, session_file) VALUES (?, ?, ?, ?)");
            for (const spec of specs) {
                const sid = spec.sessionId ?? `sess_${spec.agentId}`;
                const rootSid = spec.rootSessionId ?? sid;
                const sids = spec.sessionIds ?? (rootSid === sid ? [sid] : [rootSid, sid]);
                const kind = spec.kind ?? "agent";
                ins.run(
                    spec.agentId,
                    sid,
                    rootSid,
                    JSON.stringify(sids),
                    kind,
                    spec.cwd,
                    spec.realCwd ?? spec.cwd,
                    spec.name ?? null,
                    spec.archived ? 1 : 0,
                    spec.pinned ? 1 : 0,
                    spec.generation ?? 1,
                    spec.leafId ?? null,
                    spec.provider ?? null,
                    spec.model ?? null,
                    spec.thinking ?? null,
                    spec.serviceTier ?? null,
                    spec.contextWindow ?? null,
                    spec.sessionFile ?? null,
                    spec.workspaceId ?? null,
                    spec.projectKey ?? null,
                    spec.projectName ?? null,
                    spec.projectRoot ?? null,
                    spec.conversationTools ? JSON.stringify(spec.conversationTools) : null,
                    spec.botId ?? null,
                    spec.botPermissionMode ?? null,
                    spec.botTriggerKind ?? null,
                    spec.botTools ? JSON.stringify(spec.botTools) : null,
                    spec.runState ?? "hibernated",
                    spec.telemetrySummary ? JSON.stringify(spec.telemetrySummary) : null,
                    spec.createdAt ?? now,
                    spec.updatedAt ?? now,
                );
                for (const id of sids) {
                    insIdx.run(id, spec.agentId, kind, id === sid ? (spec.sessionFile ?? null) : null);
                }
            }
        });
    } finally {
        db.close();
    }
}

/** Reads persisted rows from `$PIKA_NODE_HOME/node.sqlite` `sessions` table. */
export function readSessionRows(home: Pick<Paths, "db">): Array<Record<string, unknown>> {
    const db = openNodeDb(home.db);
    try {
        return db.prepare("SELECT * FROM sessions ORDER BY created_at ASC, agent_id ASC").all() as Array<Record<string, unknown>>;
    } finally {
        db.close();
    }
}

/** Reads persisted rows from `$PIKA_NODE_HOME/node.sqlite` `session_index` table. */
export function readSessionIndexRows(home: Pick<Paths, "db">): Record<string, { agentId: string; kind: string; sessionFile?: string }> {
    const db = openNodeDb(home.db);
    try {
        const rows = db.prepare("SELECT session_id, agent_id, kind, session_file FROM session_index").all() as Array<{
            session_id: string;
            agent_id: string;
            kind: string;
            session_file: string | null;
        }>;
        const out: Record<string, { agentId: string; kind: string; sessionFile?: string }> = {};
        for (const r of rows) {
            out[r.session_id] = { agentId: r.agent_id, kind: r.kind, ...(r.session_file ? { sessionFile: r.session_file } : {}) };
        }
        return out;
    } finally {
        db.close();
    }
}

/** Seeds `node.sqlite` `sessions` table with hibernated (or custom-state) catalog agent records. */
export function seedCatalogAgents(
    home: Paths,
    cwd: string,
    specs: ReadonlyArray<{ agentId: string; runState?: string; archived?: boolean; name?: string }>,
): void {
    seedSessionRows(
        home,
        specs.map(spec => ({
            agentId: spec.agentId,
            cwd,
            ...(spec.name ? { name: spec.name } : {}),
            ...(spec.archived !== undefined ? { archived: spec.archived } : {}),
            ...(spec.runState ? { runState: spec.runState } : {}),
        })),
    );
}

/** Lightweight mock event-collecting peer shared by `BrowserManager` and `RtcManager` unit tests. */
export function makeMockEventPeer(
    overrides: Partial<{ name: string; closed: boolean; channelId: string; clientFingerprint: string; clientLabel: string; role: "admin" | "member" }> = {},
) {
    const events: NodeEvent[] = [];
    return {
        name: overrides.name ?? "peer-1",
        closed: overrides.closed ?? false,
        channelId: overrides.channelId ?? "ch-1",
        clientFingerprint: overrides.clientFingerprint ?? "a".repeat(64),
        clientLabel: overrides.clientLabel ?? "laptop",
        role: overrides.role ?? ("admin" as const),
        events,
        send(message: NodeEvent) { events.push(message); },
    };
}

/** Generates a lightweight temporary IPC worker `.mjs` fixture for deterministic latency/failure/fork-count tests. */
export function writeMockWorkerScript(
    dir: string,
    filename: string,
    opts: {
        readyDelayMs?: number;
        hibernateDelayMs?: number;
        failInitName?: string;
        failInitMessage?: string;
        forkLogPath?: string;
        updateToolsDelayMs?: number;
        handleInitialPrompt?: boolean;
        onCommandBody?: string;
    } = {},
): string {
    const file = join(dir, filename);
    const readySend = `send({ type: "ready", sessionId: msg.sessionId, sessionFile, leafId: null, provider: "mock", model: "mock-1", tools: [], chdirDisabled: true });`;
    const body = `
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
let sessionFile = "", loadedTools = null, activeTools = null;
const send = (m, cb) => typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();
process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		${opts.forkLogPath ? `appendFileSync(${JSON.stringify(opts.forkLogPath)}, String(process.pid) + "\\n");` : ""}
		${opts.failInitName ? `if (msg.name === ${JSON.stringify(opts.failInitName)}) { send({ type: "init_error", message: ${JSON.stringify(opts.failInitMessage ?? "simulated boot failure")} }, () => process.exit(1)); return; }` : ""}
		loadedTools = msg.conversationTools ? { ...msg.conversationTools } : null;
		activeTools = msg.conversationTools ? { ...msg.conversationTools } : null;
		sessionFile = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		${opts.readyDelayMs ? `setTimeout(() => { ${readySend} }, ${opts.readyDelayMs});` : readySend}
		${opts.handleInitialPrompt ? `if (msg.initialPrompt) { if (msg.initialPrompt.message === "FAIL_PROMPT") { setTimeout(() => send({ type: "initial_prompt_error", message: "simulated initial prompt failure" }, () => process.exit(1)), 25); return; } setTimeout(() => { send({ type: "status", runState: "running", leafId: null }); send({ type: "event", event: { type: "turn_end", agentId: msg.agentId, text: msg.initialPrompt.message }, leafId: null }); send({ type: "status", runState: "idle", leafId: null }); send({ type: "initial_prompt_done" }); }, 25); }` : ""}
		return;
	}
	${opts.updateToolsDelayMs !== undefined ? `if (msg.type === "conversation.update_tools") { setTimeout(() => { activeTools = { ...msg.conversationTools }; const needsRecycle = Boolean(loadedTools) && (Boolean(loadedTools.browser) !== Boolean(activeTools.browser) || Boolean(loadedTools.mcp) !== Boolean(activeTools.mcp) || Boolean(loadedTools.web) !== Boolean(activeTools.web)); send({ type: "conversation.update_tools_reply", reqId: msg.reqId, ok: true, needsRecycle }); }, ${opts.updateToolsDelayMs}); return; }` : ""}
	if (msg.type === "command") {
		${opts.onCommandBody ?? `send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { pid: process.pid } });`}
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		${opts.hibernateDelayMs ? `setTimeout(() => send({ type: "hibernating" }, () => process.exit(0)), ${opts.hibernateDelayMs});` : `send({ type: "hibernating" }, () => process.exit(0));`}
	}
});
`;
    writeFileSync(file, body, "utf8");
    return file;
}
