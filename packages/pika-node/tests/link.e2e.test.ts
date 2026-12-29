/**
 * End to end through a fake pika server: an in-process WebSocket server that authenticates the node, assigns
 * channels, and forwards bodies verbatim, as NODE.md §1–2 describe. The daemon runs in this process; the test is
 * the browser: it does the handshake with src/crypto.ts, enrols, and speaks inner messages in records.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { createMagpieProvider } from "@pika/agent-modules/magpie-provider";
import { finishClientHandshake, generateIdentity, startHandshake, type Identity, type Session } from "@pika/protocol/crypto";
import {
    fromBase64Url, parseNodeMessage, parseNodeToServer, timing, toBase64Url,
    type AgentInfo, type Body, type Hs2, type Rec, type Snapshot, type TerminalInfo,
} from "@pika/protocol/protocol";
import { VERSION } from "../src/paths.ts";
import { runDaemon, type Running } from "../src/run.ts";
import { allowPending, loadIdentity, readPending, removeClient } from "../src/store.ts";
import { Inbox, innerClient, outputAfter, ROOT, settle, tempHome, tempWorkspace, until, type InnerClient } from "./support.ts";

const CREDENTIAL = `pkn_${randomBytes(32).toString("base64url")}`;
const NODE_ID = "11111111-2222-3333-4444-555555555555";
const TENANT_ID = "tenant-e2e";

/** The routing half of the pika server, for one node. */
class FakeServer {
    httpServer: HttpServer;
    wss: WebSocketServer;
    node: WebSocket | undefined;
    connectUrl: string | undefined;
    hello: Record<string, unknown> | undefined;
    clientPings = 0;
    rejected = 0;
    providersPayload: Record<string, unknown> = {
        tenantId: TENANT_ID,
        pairingGen: 1,
        snapshotRev: 0,
        snapshotLoaded: true,
        providers: [],
    };
    providerAcks: Record<string, unknown>[] = [];
    #channels = new Map<string, (frame: Record<string, unknown>) => void>();
    #helloWaiters: (() => void)[] = [];
    #ready: Promise<void>;

    constructor() {
        this.httpServer = createServer((req, res) => {
            if (req.headers.authorization !== `Bearer ${CREDENTIAL}`) {
                res.writeHead(401, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "unauthorized" }));
                return;
            }
            if (req.method === "GET" && req.url === "/api/node/sync/providers") {
                res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
                res.end(JSON.stringify(this.providersPayload));
                return;
            }
            if (req.method === "POST" && req.url === "/api/node/sync/providers/ack") {
                const chunks: Buffer[] = [];
                req.on("data", (chunk: Buffer) => chunks.push(chunk));
                req.on("end", () => {
                    try {
                        this.providerAcks.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
                    } catch {}
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: true }));
                });
                return;
            }
            res.writeHead(404);
            res.end();
        });
        this.#ready = new Promise(resolve => this.httpServer.listen(0, "127.0.0.1", () => resolve()));
        this.wss = new WebSocketServer({
            server: this.httpServer,
            path: "/api/node/ws",
            verifyClient: (info, done) => {
                if (info.req.headers.authorization === `Bearer ${CREDENTIAL}`) return done(true);
                this.rejected++;
                done(false, 401, "unauthorized");
            },
        });
        this.wss.on("connection", (ws, req) => {
            this.node = ws;
            this.connectUrl = req.url;
            ws.on("message", data => {
                const rawText = data.toString();
                if (rawText === '{"type":"ping"}') {
                    this.clientPings++;
                    ws.send('{"type":"pong"}');
                    return;
                }
                const parsed = parseNodeToServer(JSON.parse(rawText));
                if (!parsed.ok) throw new Error(`node sent a bad frame: ${data}`);
                const frame = parsed.message;
                if (frame.type === "hello") {
                    this.hello = frame as unknown as Record<string, unknown>;
                    ws.send(JSON.stringify({
                        type: "welcome",
                        node: NODE_ID,
                        nodeName: "test-node",
                        serverVersion: "test",
                        transportVersion: 2,
                        limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 64 },
                        connGen: 1,
                        tenantId: TENANT_ID,
                        pairingGen: 1,
                        snapshotRev: 0,
                        botMinEpochs: {},
                    }));
                    for (const waiter of this.#helloWaiters.splice(0)) waiter();
                } else if (frame.type === "frame" || frame.type === "close") {
                    this.#channels.get(frame.channel)?.(frame as unknown as Record<string, unknown>);
                }
            });
        });
    }

    ready(): Promise<void> { return this.#ready; }

    get url(): string { return `http://127.0.0.1:${(this.httpServer.address() as AddressInfo).port}`; }

    online(): Promise<void> {
        if (this.hello) return Promise.resolve();
        return new Promise(resolve => this.#helloWaiters.push(resolve));
    }

    /** Opens a channel; frames and closes from the node go to `onFrame`. */
    open(onFrame: (frame: Record<string, unknown>) => void): { channel: string; send: (body: Body) => void } {
        const channel = randomBytes(16).toString("base64url");
        this.#channels.set(channel, onFrame);
        this.node!.send(JSON.stringify({ type: "open", channel, client: { session: "abcdef012345" } }));
        return { channel, send: body => this.node!.send(JSON.stringify({ type: "frame", channel, body })) };
    }

    close(): Promise<void> {
        return new Promise(resolve => this.wss.close(() => this.httpServer.close(() => resolve())));
    }
}

interface BrowserChannel {
    channel: string;
    closed: Promise<{ code: string }>;
    hsError: Promise<{ code: string; fingerprint?: string }>;
    nodeFingerprint: Promise<string>;
    session: Promise<Session>;
    /** The first client-side failure (e.g. `node_key_changed`). */
    failure: Promise<Error>;
    client: InnerClient;
    sendRaw: (body: Body) => void;
}

/** A browser tab's channel: handshake, then records both ways. */
function browserChannel(server: FakeServer, identity: Identity, pinned?: string): BrowserChannel {
    const inbox = new Inbox();
    let resolveClosed!: (value: { code: string }) => void;
    let resolveHsError!: (value: { code: string; fingerprint?: string }) => void;
    let resolveSession!: (session: Session) => void;
    let resolveFingerprint!: (fingerprint: string) => void;
    let resolveFailure!: (error: Error) => void;
    const failure = new Promise<Error>(resolve => { resolveFailure = resolve; });
    const closed = new Promise<{ code: string }>(resolve => { resolveClosed = resolve; });
    const hsError = new Promise<{ code: string; fingerprint?: string }>(resolve => { resolveHsError = resolve; });
    const session = new Promise<Session>(resolve => { resolveSession = resolve; });
    const nodeFingerprint = new Promise<string>(resolve => { resolveFingerprint = resolve; });
    let tail = Promise.resolve();
    let pending: Awaited<ReturnType<typeof startHandshake>>;
    let live: Session | undefined;
    const { channel, send } = server.open(frame => {
        if (frame.type === "close") return resolveClosed({ code: frame.code as string });
        const body = frame.body as Record<string, unknown>;
        tail = tail.then(async () => {
            if (body.t === "hs2") {
                const finished = await finishClientHandshake(pending, body as unknown as Hs2, pinned);
                live = finished.session;
                resolveFingerprint(finished.nodeFingerprint);
                send(finished.hs3 as unknown as Body);
                resolveSession(finished.session);
            } else if (body.t === "hs_error") {
                resolveHsError(body as { code: string; fingerprint?: string });
            } else if (body.t === "rec") {
                const text = await live!.open(body as unknown as Rec);
                const message = JSON.parse(text);
                // Everything the node sends must pass the shared validator.
                const parsed = parseNodeMessage(message);
                if (!parsed.ok) throw new Error(`node sent an invalid ${message.type}: ${text.slice(0, 300)}`);
                inbox.push(message);
            }
        }).catch((error: Error) => resolveFailure(error));
    });
    void startHandshake(identity, { channel, node: NODE_ID }, "vitest browser").then(started => {
        pending = started;
        send(started.hs1 as unknown as Body);
    });
    let sendTail = Promise.resolve();
    const client = innerClient(inbox, message => {
        sendTail = sendTail.then(async () => send((await (await session).seal(JSON.stringify(message))) as unknown as Body));
    }, () => {});
    return { channel, closed, hsError, nodeFingerprint, session, failure, client, sendRaw: send };
}

const home = tempHome();
const workspace = tempWorkspace();
const server = new FakeServer();
let running: Running;

beforeAll(async () => {
    await server.ready();
    writeFileSync(home.config, JSON.stringify({
        version: 1,
        server: { url: server.url, credential: CREDENTIAL },
        roots: [workspace.dir],
    }));
    running = (await runDaemon(home, {
        daemonOptions: {
            agentOptions: {
                workerPath: join(ROOT, "tests", "fixtures", "mock-agent-host.mjs"),
            },
        },
    }))!;
    await server.online();
});

afterAll(async () => {
    await running?.stop("test done");
    await server.close();
    home.cleanup();
    workspace.cleanup();
});

describe("node link through a forwarding server", () => {
    it("connects to /api/node/ws and says hello with its key", async () => {
        expect(server.connectUrl).toBe("/api/node/ws");
        expect(server.hello).toMatchObject({ type: "hello", version: VERSION, protocolVersions: [1] });
        const identity = await loadIdentity(home, false);
        expect(server.hello!.publicKey).toBe(toBase64Url(identity.spki));
        expect(running.link.state).toMatchObject({ state: "online", node: NODE_ID, nodeName: "test-node" });
    });

    it("enrols a client, then carries terminals end to end, and closes it when its key is removed", async () => {
        const browser = await generateIdentity();
        // 1. Not allowed yet: hs_error with the fingerprint, a pending entry, and the channel closes.
        const first = browserChannel(server, browser);
        const nodeFingerprint = await first.nodeFingerprint;
        expect(await first.hsError).toEqual({ t: "hs_error", code: "client_not_allowed", fingerprint: browser.fingerprint });
        expect((await first.closed).code).toBe("client_not_allowed");
        expect(readPending(home).map(row => row.fingerprint)).toEqual([browser.fingerprint]);
        expect(readPending(home)[0]!.label).toBe("vitest browser");

        // 2. `pika-node clients add <prefix>` moves it into the allowlist; a fresh channel with the pin works.
        expect(() => allowPending(home, browser.fingerprint.slice(0, 19))).toThrow(/at least 20/);
        expect(allowPending(home, browser.fingerprint.slice(0, 32)).fingerprint).toBe(browser.fingerprint);
        const second = browserChannel(server, browser, nodeFingerprint);
        const welcome = await second.client.inbox.waitFor(m => m.type === "welcome");
        expect(welcome).toMatchObject({ node: NODE_ID, name: "test-node", protocolVersion: 1 });

        const { terminal } = await second.client.request<{ terminal: TerminalInfo }>("term.create", { cols: 80, rows: 24, argv: ["bash", "--noprofile", "--norc"] });
        const id = terminal.terminalId;
        const attached = await second.client.request<{ snapshot: Snapshot }>("term.attach", { terminalId: id });
        expect(attached.snapshot.outputSequence).toBeGreaterThanOrEqual(0);
        await settle(second.client.inbox, id);
        second.client.send({ type: "term.input", terminalId: id, data: "echo e2e-$((6*7))\r" });
        await until(() => outputAfter(second.client.inbox, id).includes("e2e-42"), 10_000, "terminal output through the channel");

        // 3. Removing the key closes its channel at once (within the 1 s allowlist poll).
        removeClient(home, browser.fingerprint.slice(0, 24));
        expect((await second.closed).code).toBe("client_removed");
        await running.daemon.handle({ name: "test", closed: false, send: () => {}, buffered: () => 0 }, { type: "term.kill", id: "k", terminalId: id, signal: "SIGKILL" });
    }, 30_000);

    it("closes a channel on a pinned key mismatch, a tampered record, a replay, and a handshake timeout", async () => {
        const browser = await generateIdentity();
        const probe = browserChannel(server, browser);
        await probe.closed;
        allowPending(home, browser.fingerprint);

        // The client refuses a node whose key is not the pinned one (client side check, nothing is sent).
        const wrongPin = browserChannel(server, browser, "0".repeat(64));
        expect(await wrongPin.failure).toMatchObject({ code: "node_key_changed" });

        // A record whose ciphertext was flipped.
        const tampered = browserChannel(server, browser);
        const session = await tampered.session;
        await tampered.client.inbox.waitFor(m => m.type === "welcome");
        const rec = await session.seal(JSON.stringify({ type: "term.list", id: "x" }));
        const bytes = fromBase64Url(rec.ct)!;
        bytes[0]! ^= 1;
        tampered.sendRaw({ ...rec, ct: toBase64Url(bytes) } as unknown as Body);
        expect((await tampered.closed).code).toBe("decrypt_failed");

        // A replayed record.
        const replayed = browserChannel(server, browser);
        const replaySession = await replayed.session;
        await replayed.client.inbox.waitFor(m => m.type === "welcome");
        const once = await replaySession.seal(JSON.stringify({ type: "term.list", id: "y" }));
        replayed.sendRaw(once as unknown as Body);
        await replayed.client.inbox.waitFor(m => m.type === "reply" && m.id === "y");
        replayed.sendRaw(once as unknown as Body);
        expect((await replayed.closed).code).toBe("replay");

        // A client that never finishes the handshake.
        const saved = timing.handshakeTimeoutMs;
        timing.handshakeTimeoutMs = 300;
        try {
            const silent: Record<string, unknown>[] = [];
            const { channel } = server.open(frame => silent.push(frame));
            await until(() => silent.some(frame => frame.type === "close"), 5_000, "handshake timeout");
            expect(silent.find(frame => frame.type === "close")).toMatchObject({ channel, code: "handshake_timeout" });
        } finally { timing.handshakeTimeoutMs = saved; }
        removeClient(home, browser.fingerprint);
    }, 30_000);

    it("drives managed agent.* sessions end to end over the encrypted channel", async () => {
        const browser = await generateIdentity();
        const probe = browserChannel(server, browser);
        const nodeFingerprint = await probe.nodeFingerprint;
        await probe.closed;
        allowPending(home, browser.fingerprint, Date.now(), { role: "admin" });

        const ch = browserChannel(server, browser, nodeFingerprint);
        const welcome = await ch.client.inbox.waitFor(m => m.type === "welcome");
        expect(welcome.capabilities).toContain("agent");
        expect(welcome.role).toBe("admin");

        const { agent } = await ch.client.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: workspace.dir }, name: "E2E Agent" });
        await ch.client.request("agent.attach", { agentId: agent.agentId });
        await ch.client.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "TRIGGER_CONFIRM e2e-req" } });
        await ch.client.inbox.waitFor(
            m => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId && (m.agent as AgentInfo).runState === "waiting_approval",
        );
        await ch.client.request("agent.respond", { agentId: agent.agentId, requestId: "e2e-req", response: { confirmed: true } });
        await ch.client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === agent.agentId && (m.event as Record<string, unknown>).type === "turn_end",
        );
        await ch.client.request("agent.delete", { sessionId: agent.sessionId });
        await ch.client.inbox.waitFor(m => m.type === "agent.removed" && m.agentId === agent.agentId);
        removeClient(home, browser.fingerprint);
    }, 30_000);

    it("auto-pulls provider snapshot, writes 0600 auth.json + models.json (without providers.magpie), exposes direct providers in catalog, and acks on settings_sync scope providers", async () => {
        await until(() => running.daemon.cloudControlState().controlReady, 10_000, "control-ready before provider settings_sync");

        server.providersPayload = {
            tenantId: TENANT_ID,
            pairingGen: 1,
            snapshotRev: 7,
            snapshotLoaded: true,
            providers: [
                {
                    providerId: "magpie",
                    name: "Magpie",
                    api: "openai-completions",
                    baseUrl: "http://127.0.0.1:19999/v1/",
                    apiKey: "mgp_e2e_secret_1234",
                    enabled: true,
                    models: [],
                },
                {
                    providerId: "acme-direct",
                    name: "Acme Direct",
                    api: "openai-completions",
                    baseUrl: "https://llm.acme.example/v1",
                    apiKey: "sk-acme-direct-secret",
                    enabled: true,
                    models: [{ id: "acme-1", name: "Acme One" }],
                },
                {
                    providerId: "disabled-direct",
                    api: "openai-completions",
                    baseUrl: "https://disabled.example/v1",
                    apiKey: "sk-disabled-secret",
                    enabled: false,
                    disabled: true,
                    models: [{ id: "nope" }],
                },
            ],
        };
        server.node!.send(JSON.stringify({ type: "settings_sync", scope: "providers", revision: 7 }));
        await until(() => server.providerAcks.some(a => a.snapshotRev === 7), 10_000, "provider sync ack");

        expect(statSync(home.agentAuth).mode & 0o777).toBe(0o600);
        const authJson = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, { type?: string; key?: string; env?: Record<string, string> }>;
        expect(authJson.magpie).toEqual({
            type: "api_key",
            key: "mgp_e2e_secret_1234",
            env: { MAGPIE_BASE_URL: "http://127.0.0.1:19999" },
        });
        expect(authJson["acme-direct"]?.key).toBe("sk-acme-direct-secret");
        expect(authJson["disabled-direct"]).toBeUndefined();

        const modelsJsonPath = join(home.agentDir, "models.json");
        expect(statSync(modelsJsonPath).mode & 0o777).toBe(0o600);
        const modelsJson = JSON.parse(readFileSync(modelsJsonPath, "utf8")) as { providers: Record<string, unknown> };
        expect(modelsJson.providers.magpie).toBeUndefined();
        expect(modelsJson.providers["disabled-direct"]).toBeUndefined();
        expect(modelsJson.providers["acme-direct"]).toMatchObject({
            name: "Acme Direct",
            api: "openai-completions",
            baseUrl: "https://llm.acme.example/v1",
            models: [{ id: "acme-1", name: "Acme One" }],
        });

        // `magpie-provider`'s `assertNativeCatalog()` guard succeeds when `models.json` lacks `providers.magpie`.
        process.env.PI_CODING_AGENT_DIR = home.agentDir;
        const magpieProvider = createMagpieProvider({ MAGPIE_BASE_URL: "http://127.0.0.1:19999" });
        const resolved = await magpieProvider.auth.apiKey!.resolve({
            credential: { type: "api_key", key: "mgp_e2e_secret_1234", env: { MAGPIE_BASE_URL: "http://127.0.0.1:19999" } },
            ctx: { env: async () => undefined, fileExists: async () => false },
            signal: new AbortController().signal,
        });
        expect(resolved?.auth.baseUrl).toBe("http://127.0.0.1:19999/v1");

        // `models.catalog()` reads `models.json` and surfaces direct providers + models.
        const catalog = await running.daemon.models.catalog();
        const acme = catalog.providers.find(p => p.providerId === "acme-direct");
        expect(acme).toMatchObject({
            providerId: "acme-direct",
            name: "Acme Direct",
            configured: true,
        });
        expect(acme?.models.some(m => m.id === "acme-1")).toBe(true);
        expect(running.daemon.cloudControlState().snapshotRev).toBe(7);

        const ack = server.providerAcks.find(a => a.snapshotRev === 7)!;
        expect(ack).toMatchObject({
            tenantId: TENANT_ID,
            pairingGen: 1,
            snapshotRev: 7,
            providerCount: 2,
            modelCount: 1,
        });
        expect(JSON.stringify(ack)).not.toContain("mgp_e2e_secret_1234");
        expect(JSON.stringify(ack)).not.toContain("sk-acme-direct-secret");
    }, 20_000);
});
