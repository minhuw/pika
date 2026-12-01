import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { finishClientHandshake, finishNodeHandshake, generateIdentity, startHandshake, answerHandshake } from "@pika/protocol/crypto";
import { Daemon, type Peer } from "../src/daemon.ts";
import { ensureDirs } from "../src/paths.ts";
import {
    LIMITS, parseNodeMessage, timing, utf8Length,
    type AgentInfo, type NodeMessage,
} from "@pika/protocol/protocol";
import { agentSpawnEnv, reservedEnv, resolvePiPath } from "../src/spawn.ts";
import { loadConfig, saveConfig } from "../src/store.ts";
import { Inbox, innerClient, ROOT, tempHome, until, type InnerClient } from "./support.ts";

const FAKE_PI = join(ROOT, "tests", "fixtures", "fake-pi-rpc.mjs");

class FakePeer implements Peer {
    readonly name: string;
    closed = false;
    inbox = new Inbox();
    #daemon: Daemon;
    #client: InnerClient;

    constructor(daemon: Daemon, name = "peer") {
        this.#daemon = daemon;
        this.name = name;
        this.#client = innerClient(
            this.inbox,
            message => { daemon.handle(this, message); },
            () => { this.close(); },
        );
    }

    send(message: NodeMessage): void {
        if (this.closed) return;
        const parsed = parseNodeMessage(message);
        if (!parsed.ok) throw new Error(`daemon sent invalid ${message.type}: ${JSON.stringify(message).slice(0, 300)}`);
        if (utf8Length(JSON.stringify(message)) > LIMITS.maxRecordBytes) {
            throw new Error(`daemon sent oversized ${message.type} > maxRecordBytes`);
        }
        this.inbox.push(message as NodeMessage & Record<string, unknown>);
    }

    buffered(): number { return 0; }

    request<T = Record<string, unknown>>(type: string, params?: object): Promise<T> {
        return this.#client.request<T>(type, params);
    }

    requestError(type: string, params?: object): Promise<{ code: string; message: string }> {
        return this.#client.requestError(type, params);
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.#daemon.removePeer(this);
    }
}

function makeDaemon(piPath: string | undefined = FAKE_PI) {
    const home = tempHome();
    ensureDirs(home);
    const work = join(home.home, "work");
    mkdirSync(work, { recursive: true });
    const daemon = new Daemon({
        paths: home,
        account: { home: home.home, user: "tester", shell: "/bin/sh" },
        piPath,
    });
    const connect = (name = "client"): FakePeer => {
        const peer = new FakePeer(daemon, name);
        daemon.addPeer(peer);
        return peer;
    };
    const cleanup = async () => {
        await daemon.shutdown();
        home.cleanup();
    };
    return { home, work, daemon, connect, cleanup };
}

describe("agent spawn environment & binary resolution", () => {
    it("exports reservedEnv and strips terminal/bridge/host-disable vars in agentSpawnEnv", () => {
        expect(reservedEnv("PIKA_NODE_SOCKET")).toBe(true);
        expect(reservedEnv("PIKA_NODE_PANE_ID")).toBe(true);
        expect(reservedEnv("PI_PROGRAM_STATUS")).toBe(true);
        expect(reservedEnv("ORCA_PANE")).toBe(true);
        expect(reservedEnv("__ETC_PROFILE_NIX_SOURCED")).toBe(true);
        expect(reservedEnv("PIKA_URL")).toBe(false);

        const env = agentSpawnEnv({
            account: { home: "/home/u", user: "u", shell: "/bin/zsh" },
            baseEnv: {
                PATH: "/custom/bin:/usr/bin",
                LANG: "en_US.UTF-8",
                PIKA_NODE_SOCKET: "/tmp/s",
                PIKA_NODE_PANE_ID: "p1",
                PIKA_NODE_HOME: "/tmp/h",
                PIKA_NODE_NODE: "/usr/bin/node",
                PI_PROGRAM_STATUS: "1",
                ORCA_WORKSPACE: "ws1",
                __CF_USER_TEXT_ENCODING: "0x1F5:0:0",
                __ETC_PROFILE_NIX_SOURCED: "1",
                PIKA_DISABLED: "1",
                PI_RELAY_DISABLED: "1",
                TERM: "xterm-256color",
                COLORTERM: "truecolor",
                TERM_PROGRAM: "ghostty",
                ELECTRON_RUN_AS_NODE: "1",
                PI_CODING_AGENT_DIR: "/home/u/.pi/agent",
                PIKA_URL: "https://pika.example",
                PIKA_TOKEN: "pika_secret",
                ANTHROPIC_API_KEY: "sk-ant-test",
                HTTPS_PROXY: "http://proxy:8080",
                NODE_EXTRA_CA_CERTS: "/etc/ssl/custom.pem",
            },
        });

        for (const forbidden of [
            "PIKA_NODE_SOCKET", "PIKA_NODE_PANE_ID", "PIKA_NODE_HOME", "PIKA_NODE_NODE",
            "PI_PROGRAM_STATUS", "ORCA_WORKSPACE", "__CF_USER_TEXT_ENCODING", "__ETC_PROFILE_NIX_SOURCED",
            "PIKA_DISABLED", "PI_RELAY_DISABLED", "TERM", "COLORTERM", "TERM_PROGRAM", "ELECTRON_RUN_AS_NODE",
        ]) {
            expect(env[forbidden], forbidden).toBeUndefined();
        }
        expect(env.HOME).toBe("/home/u");
        expect(env.USER).toBe("u");
        expect(env.LOGNAME).toBe("u");
        expect(env.SHELL).toBe("/bin/zsh");
        expect(env.LANG).toBe("en_US.UTF-8");
        expect(env.PI_CODING_AGENT_DIR).toBe("/home/u/.pi/agent");
        expect(env.PIKA_URL).toBe("https://pika.example");
        expect(env.PIKA_TOKEN).toBe("pika_secret");
        expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-test");
        expect(env.HTTPS_PROXY).toBe("http://proxy:8080");
        expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/custom.pem");
        const parts = env.PATH!.split(":");
        expect(parts).toContain(dirname(process.execPath));
        expect(parts).toContain("/custom/bin");
        expect(parts).toContain("/usr/bin");
        expect(parts).toContain("/bin");
    });

    it("resolves piPath from config, PATH, and rejects non-executable/relative config piPath", () => {
        const home = tempHome();
        try {
            ensureDirs(home);
            const binDir = join(home.home, "bin");
            mkdirSync(binDir, { recursive: true });
            const fakeBin = join(binDir, "pi");
            writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
            chmodSync(fakeBin, 0o755);

            expect(resolvePiPath(fakeBin)).toBe(fakeBin);
            expect(resolvePiPath(join(home.home, "missing-pi"))).toBeUndefined();
            expect(resolvePiPath(undefined, `${binDir}:/usr/bin`)).toBe(fakeBin);

            saveConfig(home, { version: 1, piPath: fakeBin });
            expect(loadConfig(home).piPath).toBe(fakeBin);

            writeFileSync(home.config, JSON.stringify({ version: 1, piPath: "relative/pi" }));
            expect(() => loadConfig(home)).toThrow(/piPath must be an absolute path/);
        } finally {
            home.cleanup();
        }
    });
});

describe("managed agent.* supervisor", () => {
    const cleanups: (() => Promise<void>)[] = [];
    afterEach(async () => {
        while (cleanups.length > 0) await cleanups.pop()!();
    });

    it("validates cwd, piPath, shell:false metacharacters, clean env, and startup crashes", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);
        const a = env.connect("a");
        const b = env.connect("b");

        const welcome = await a.inbox.waitFor(m => m.type === "welcome");
        expect(welcome.capabilities).toContain("agent");

        // cwd validation
        expect((await a.requestError("agent.spawn", { cwd: join(env.home.home, "missing") })).code).toBe("not_found");
        const filePath = join(env.work, "file.txt");
        writeFileSync(filePath, "hi");
        expect((await a.requestError("agent.spawn", { cwd: filePath })).code).toBe("not_a_directory");
        expect((await a.requestError("agent.spawn", { cwd: env.work, provider: "anthropic" })).code).toBe("invalid");
        expect((await a.requestError("agent.spawn", { cwd: env.work, model: "-evil" })).code).toBe("invalid");

        // shell: false metacharacter safety + env hygiene
        const marker = join(env.work, "should-not-exist");
        const unsafeName = `agent $(touch ${marker}) ; echo hi`;
        const savedEnv = {
            PIKA_NODE_SOCKET: process.env.PIKA_NODE_SOCKET,
            PIKA_DISABLED: process.env.PIKA_DISABLED,
            ORCA_TEST: process.env.ORCA_TEST,
            __PIKA_GUARD: process.env.__PIKA_GUARD,
            PIKA_URL: process.env.PIKA_URL,
        };
        process.env.PIKA_NODE_SOCKET = "/tmp/host.sock";
        process.env.PIKA_DISABLED = "1";
        process.env.ORCA_TEST = "1";
        process.env.__PIKA_GUARD = "1";
        process.env.PIKA_URL = "https://pika.local";
        let spawnedId = "";
        try {
            const { agent } = await a.request<{ agent: AgentInfo }>("agent.spawn", {
                cwd: env.work,
                name: unsafeName,
                provider: "anthropic",
                model: "claude-sonnet-4-5",
                thinking: "high",
            });
            spawnedId = agent.agentId;
            expect(agent.status).toBe("waiting_input");
            expect(agent.name).toBe(unsafeName);
            expect(existsSync(marker)).toBe(false);

            // Creator receives agent.created after reply; peer b also receives it.
            await b.inbox.waitFor(m => m.type === "agent.created" && (m.agent as AgentInfo).agentId === spawnedId);
            await a.inbox.waitFor(m => m.type === "agent.created" && (m.agent as AgentInfo).agentId === spawnedId);

            await a.request("agent.attach", { agentId: spawnedId });
            await a.request("agent.command", { agentId: spawnedId, command: { type: "prompt", message: "ENV_REPORT" } });
            const msgEnd = await a.inbox.waitFor(
                m => m.type === "agent.event" && m.agentId === spawnedId && (m.event as Record<string, unknown>).type === "message_end",
            );
            const message = (msgEnd.event as { message: { argv: string[]; env: Record<string, string> } }).message;
            expect(message.argv).toEqual([
                "--mode", "rpc", "--name", unsafeName, "--provider", "anthropic", "--model", "claude-sonnet-4-5", "--thinking", "high",
            ]);
            expect(message.env.PIKA_NODE_SOCKET).toBeUndefined();
            expect(message.env.PIKA_DISABLED).toBeUndefined();
            expect(message.env.ORCA_TEST).toBeUndefined();
            expect(message.env.__PIKA_GUARD).toBeUndefined();
            expect(message.env.PIKA_URL).toBe("https://pika.local");
        } finally {
            for (const [k, v] of Object.entries(savedEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }

        // Startup crash probe fails cleanly and leaves list unchanged
        process.env.FAKE_PI_FAIL_STARTUP = "1";
        try {
            const err = await a.requestError("agent.spawn", { cwd: env.work });
            expect(err.code).toBe("io");
            expect(err.message).toContain("simulated startup failure");
        } finally {
            delete process.env.FAKE_PI_FAIL_STARTUP;
        }
        const { agents } = await a.request<{ agents: AgentInfo[] }>("agent.list");
        expect(agents.map(x => x.agentId)).toEqual([spawnedId]);

        // Missing piPath fails cleanly with not_found
        const noPi = makeDaemon("/nonexistent/pi");
        cleanups.push(noPi.cleanup);
        const c = noPi.connect("c");
        expect((await c.requestError("agent.spawn", { cwd: noPi.work })).code).toBe("not_found");
    });

    it("streams prompt/steer/follow_up/abort, preserves U+2028/U+2029, and waits for agent_settled", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);
        const client = env.connect();
        const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "Runner" });
        const id = agent.agentId;
        await client.request("agent.attach", { agentId: id });

        // U+2028/U+2029 inside JSON strings must not be split
        await client.request("agent.command", { agentId: id, command: { type: "prompt", message: "U2028_TEXT" } });
        const u2028Ev = await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === id && (m.event as Record<string, unknown>).type === "message_update",
        );
        expect((u2028Ev.event as { assistantMessageEvent: { delta: string } }).assistantMessageEvent.delta).toBe("before\u2028middle\u2029after");
        await client.inbox.waitFor(m => m.type === "agent.event" && m.agentId === id && (m.event as Record<string, unknown>).type === "agent_settled");

        // agent_end with willRetry: true keeps status "running" until agent_settled
        await client.request("agent.command", { agentId: id, command: { type: "steer", message: "RETRY_THEN_SETTLE" } });
        await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === id && (m.event as { type: string; willRetry?: boolean }).willRetry === true,
        );
        const midList = await client.request<{ agents: AgentInfo[] }>("agent.list");
        expect(midList.agents[0]!.status).toBe("running");
        await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === id && (m.event as Record<string, unknown>).type === "agent_settled" && (m.seq as number) > (u2028Ev.seq as number) + 2,
        );
        const doneList = await client.request<{ agents: AgentInfo[] }>("agent.list");
        expect(doneList.agents[0]!.status).toBe("waiting_input");

        // SLEEP + abort
        await client.request("agent.command", { agentId: id, command: { type: "follow_up", message: "SLEEP" } });
        await until(async () => (await client.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]!.status === "running");
        await client.request("agent.command", { agentId: id, command: { type: "abort" } });
        await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === id && (m.event as { type: string; aborted?: boolean }).aborted === true,
        );
        expect((await client.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]!.status).toBe("waiting_input");

        // Oversized command returns too_large
        const huge = await client.requestError("agent.command", {
            agentId: id,
            command: { type: "prompt", message: "x".repeat(LIMITS.maxAgentCommandBytes + 100) },
        });
        expect(huge.code).toBe("too_large");

        // Unallowlisted command rejected
        const badCmd = await client.requestError("agent.command", {
            agentId: id,
            command: { type: "bash", command: "ls" },
        });
        expect(badCmd.code).toBe("invalid");
    });

    it("enforces zero auto-approval, (agentId, requestId) binding, non-blocking notify, and multi-client broadcast", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);
        const a = env.connect("a");
        const b = env.connect("b");
        const { agent: agent1 } = await a.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "One" });
        const { agent: agent2 } = await a.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "Two" });
        await a.request("agent.attach", { agentId: agent1.agentId });
        await b.request("agent.attach", { agentId: agent1.agentId });
        await a.request("agent.attach", { agentId: agent2.agentId });

        // Fire-and-forget UI requests must NOT enter pendingRequests or waiting_approval
        await a.request("agent.command", { agentId: agent1.agentId, command: { type: "prompt", message: "TRIGGER_NOTIFY" } });
        await a.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === agent1.agentId && (m.event as { type: string; method?: string }).method === "set_editor_text",
        );
        await a.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === agent1.agentId && (m.event as Record<string, unknown>).type === "agent_settled",
        );
        const afterNotify = (await a.request<{ agents: AgentInfo[] }>("agent.list")).agents.find(x => x.agentId === agent1.agentId)!;
        expect(afterNotify.pendingRequests).toEqual([]);
        expect(afterNotify.status).toBe("waiting_input");

        // Blocking select on agent1 and confirm on agent2
        await a.request("agent.command", { agentId: agent1.agentId, command: { type: "prompt", message: "TRIGGER_SELECT sel-1" } });
        await a.request("agent.command", { agentId: agent2.agentId, command: { type: "prompt", message: "TRIGGER_CONFIRM conf-2" } });
        await until(async () => {
            const list = (await a.request<{ agents: AgentInfo[] }>("agent.list")).agents;
            return list.every(x => x.status === "waiting_approval" && x.pendingRequests.length === 1);
        });

        // Cross-agent binding & payload validation
        expect((await a.requestError("agent.respond", { agentId: agent2.agentId, requestId: "sel-1", response: { value: "allow" } })).code).toBe("not_found");
        expect((await a.requestError("agent.respond", { agentId: agent1.agentId, requestId: "sel-1", response: { confirmed: true } })).code).toBe("invalid");
        expect((await a.requestError("agent.respond", { agentId: agent1.agentId, requestId: "sel-1", response: { value: "not-an-option" } })).code).toBe("invalid");
        expect((await a.requestError("agent.respond", { agentId: agent2.agentId, requestId: "conf-2", response: { value: "yes" } })).code).toBe("invalid");

        // Valid response from A clears pending and broadcasts extension_ui_resolved to B
        const resolved = await a.request<{ agent: AgentInfo }>("agent.respond", {
            agentId: agent1.agentId, requestId: "sel-1", response: { value: "allow" },
        });
        expect(resolved.agent.pendingRequests).toEqual([]);
        await b.inbox.waitFor(
            m => m.type === "agent.event"
                && m.agentId === agent1.agentId
                && (m.event as { type: string; requestId?: string }).type === "extension_ui_resolved"
                && (m.event as { requestId?: string }).requestId === "sel-1",
        );
        await b.inbox.waitFor(
            m => m.type === "agent.status"
                && (m.agent as AgentInfo).agentId === agent1.agentId
                && (m.agent as AgentInfo).pendingRequests.length === 0,
        );

        // Double respond returns conflict
        expect((await b.requestError("agent.respond", { agentId: agent1.agentId, requestId: "sel-1", response: { value: "allow" } })).code).toBe("conflict");

        // Disconnect all peers while agent2 is waiting_approval -> child survives; new peer attaches & resolves
        a.close();
        b.close();
        await new Promise(resolve => setTimeout(resolve, 40));
        const c = env.connect("c");
        const listed = await c.request<{ agents: AgentInfo[] }>("agent.list");
        const alive2 = listed.agents.find(x => x.agentId === agent2.agentId)!;
        expect(alive2.status).toBe("waiting_approval");
        expect(alive2.pendingRequests[0]!.id).toBe("conf-2");

        const attached2 = await c.request<{ agent: AgentInfo }>("agent.attach", { agentId: agent2.agentId });
        expect(attached2.agent.pendingRequests[0]!.id).toBe("conf-2");
        await c.request("agent.respond", { agentId: agent2.agentId, requestId: "conf-2", response: { confirmed: true } });
        await c.inbox.waitFor(
            m => m.type === "agent.event"
                && m.agentId === agent2.agentId
                && (m.event as Record<string, unknown>).type === "agent_settled",
        );
        expect((await c.request<{ agents: AgentInfo[] }>("agent.list")).agents.find(x => x.agentId === agent2.agentId)!.status).toBe("waiting_input");

        // Detach stops event delivery without killing the agent; editor request + cancel works
        await c.request("agent.detach", { agentId: agent2.agentId });
        const beforeDetachCount = c.inbox.messages.filter(m => m.type === "agent.event" && m.agentId === agent2.agentId).length;
        await c.request("agent.command", { agentId: agent2.agentId, command: { type: "prompt", message: "TRIGGER_EDITOR ed-1" } });
        await until(async () => (await c.request<{ agents: AgentInfo[] }>("agent.list")).agents.find(x => x.agentId === agent2.agentId)!.status === "waiting_approval");
        expect(c.inbox.messages.filter(m => m.type === "agent.event" && m.agentId === agent2.agentId)).toHaveLength(beforeDetachCount);
        await c.request("agent.respond", { agentId: agent2.agentId, requestId: "ed-1", response: { cancelled: true } });
        await until(async () => (await c.request<{ agents: AgentInfo[] }>("agent.list")).agents.find(x => x.agentId === agent2.agentId)!.status === "waiting_input");
    });

    it("enforces ring-buffer 500-event & 4-MiB eviction, truncated flag, pinned metadata/pendingRequests, and <1 MiB event compaction", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);
        const a = env.connect("a");
        const { agent } = await a.request<{ agent: AgentInfo }>("agent.spawn", {
            cwd: env.work, name: "PinnedHeader", provider: "anthropic", model: "claude-sonnet-4-5",
        });
        const id = agent.agentId;
        await a.request("agent.attach", { agentId: id });

        // First trigger a blocking UI request, then flood >500 events while approval stays unresolved
        await a.request("agent.command", { agentId: id, command: { type: "prompt", message: "TRIGGER_CONFIRM req-pin" } });
        await until(async () => (await a.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]!.status === "waiting_approval");

        await a.request("agent.command", { agentId: id, command: { type: "steer", message: "FLOOD_EVENTS 550 32" } });
        await until(async () => (await a.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]!.latestSeq >= 550);

        // Reattach from afterSeq=0 -> truncated=true, <=500 replayed events, pinned header + pendingRequests preserved!
        const b = env.connect("b");
        const attach0 = await b.request<{ agent: AgentInfo; truncated: boolean; latestSeq: number }>("agent.attach", { agentId: id, afterSeq: 0 });
        expect(attach0.truncated).toBe(true);
        expect(attach0.latestSeq).toBeGreaterThanOrEqual(550);
        expect(attach0.agent.name).toBe("PinnedHeader");
        expect(attach0.agent.provider).toBe("anthropic");
        expect(attach0.agent.model).toBe("claude-sonnet-4-5");
        expect(attach0.agent.pendingRequests.map(r => r.id)).toEqual(["req-pin"]);

        await new Promise(resolve => setTimeout(resolve, 40));
        const replayed = b.inbox.messages.filter(m => m.type === "agent.event" && m.agentId === id);
        expect(replayed).toHaveLength(LIMITS.maxAgentRingEvents);
        // Unresolved extension_ui_request remains pinned in the ring buffer even after >500 events
        expect(replayed.some(m => (m.event as { type?: string; id?: string }).type === "extension_ui_request"
            && (m.event as { id?: string }).id === "req-pin")).toBe(true);
        const oldestUnpinnedSeq = replayed[1]!.seq as number;
        expect(oldestUnpinnedSeq).toBeGreaterThan(50);

        // Exact boundary afterSeq = oldestUnpinnedSeq - 1 is NOT truncated
        const c = env.connect("c");
        const attachExact = await c.request<{ truncated: boolean }>("agent.attach", { agentId: id, afterSeq: oldestUnpinnedSeq - 1 });
        expect(attachExact.truncated).toBe(false);
        const attachTooOld = await c.request<{ truncated: boolean }>("agent.attach", { agentId: id, afterSeq: oldestUnpinnedSeq - 2 });
        expect(attachTooOld.truncated).toBe(true);

        // Resolve pinned request, then test 4 MiB byte eviction + >1 MiB single event compaction
        await b.request("agent.respond", { agentId: id, requestId: "req-pin", response: { confirmed: true } });
        await b.inbox.waitFor(m => m.type === "agent.event" && m.agentId === id && (m.event as Record<string, unknown>).type === "agent_settled");

        // 20 events * ~300 KB = ~6 MB (> 4 MiB byte cap, though < 500 event count cap)
        const beforeByteFlood = (await b.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]!.latestSeq;
        await b.request("agent.command", { agentId: id, command: { type: "prompt", message: "FLOOD_EVENTS 20 300000" } });
        await until(async () => (await b.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]!.latestSeq >= beforeByteFlood + 20);
        const d = env.connect("d");
        const attachBytes = await d.request<{ truncated: boolean }>("agent.attach", { agentId: id, afterSeq: beforeByteFlood });
        expect(attachBytes.truncated).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 40));
        const replayedBytes = d.inbox.messages.filter(m => m.type === "agent.event" && m.agentId === id);
        expect(replayedBytes.length).toBeLessThan(20);

        // Oversized 1.5 MiB stdout event is compacted <= maxAgentEventBytes (< 1 MiB maxRecordBytes)
        await b.request("agent.command", { agentId: id, command: { type: "prompt", message: "BIG_EVENT" } });
        const bigTool = await b.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === id && (m.event as Record<string, unknown>).type === "tool_execution_end",
        );
        expect(utf8Length(JSON.stringify(bigTool))).toBeLessThanOrEqual(LIMITS.maxAgentEventBytes);
        expect((bigTool.event as Record<string, unknown>).truncated).toBe(true);
        const bigEnd = await b.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === id && (m.event as Record<string, unknown>).type === "agent_end",
        );
        expect(utf8Length(JSON.stringify(bigEnd))).toBeLessThanOrEqual(LIMITS.maxAgentEventBytes);
        expect((bigEnd.event as Record<string, unknown>).truncated).toBe(true);
    });

    it("enforces MAX_AGENTS=16, 32-tombstone LRU & TTL, agent.stop SIGTERM->SIGKILL, and daemon shutdown", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);
        const client = env.connect();

        // Spawn 16 agents; 17th hits limit
        const ids: string[] = [];
        for (let i = 0; i < LIMITS.maxAgents; i++) {
            const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: `a${i}` });
            ids.push(agent.agentId);
        }
        expect((await client.requestError("agent.spawn", { cwd: env.work })).code).toBe("limit");

        // Stop one with SIGTERM -> removed once reaped, freeing a slot
        await client.request("agent.stop", { agentId: ids[0]! });
        await client.inbox.waitFor(m => m.type === "agent.removed" && m.agentId === ids[0]);
        const { agent: replacement } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "replacement" });
        expect(replacement.agentId).toBeTruthy();

        // SIGTERM -> SIGKILL escalation when child ignores SIGTERM
        const savedGrace = timing.agentStopGraceMs;
        timing.agentStopGraceMs = 150;
        try {
            await client.request("agent.attach", { agentId: replacement.agentId });
            await client.request("agent.command", { agentId: replacement.agentId, command: { type: "prompt", message: "IGNORE_SIGTERM" } });
            await client.inbox.waitFor(
                m => m.type === "agent.event" && m.agentId === replacement.agentId && (m.event as Record<string, unknown>).type === "agent_settled",
            );
            await client.request("agent.stop", { agentId: replacement.agentId });
            const exitEv = await client.inbox.waitFor(
                m => m.type === "agent.event" && m.agentId === replacement.agentId && (m.event as Record<string, unknown>).type === "process_exit",
            );
            expect((exitEv.event as { signal: string | null }).signal).toBe("SIGKILL");
            await client.inbox.waitFor(m => m.type === "agent.removed" && m.agentId === replacement.agentId);
        } finally {
            timing.agentStopGraceMs = savedGrace;
        }

        // Clean remaining live agents before tombstone test
        for (const id of ids.slice(1)) {
            await client.request("agent.stop", { agentId: id, signal: "SIGKILL" });
            await client.inbox.waitFor(m => m.type === "agent.removed" && m.agentId === id);
        }

        // Natural crash creates exited tombstone (max 32 LRU); 33rd evicts oldest
        const exitedIds: string[] = [];
        for (let i = 0; i < LIMITS.maxExitedAgents + 1; i++) {
            const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: `tomb-${i}` });
            exitedIds.push(agent.agentId);
            await client.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "CRASH_NOW" } });
            await client.inbox.waitFor(
                m => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId && (m.agent as AgentInfo).status === "exited",
            );
        }
        await client.inbox.waitFor(m => m.type === "agent.removed" && m.agentId === exitedIds[0]);
        const listAfterCap = await client.request<{ agents: AgentInfo[] }>("agent.list");
        expect(listAfterCap.agents).toHaveLength(LIMITS.maxExitedAgents);
        expect(listAfterCap.agents.some(x => x.agentId === exitedIds[0])).toBe(false);

        // Exited tombstone rejects command/respond with `exited` and is removed by agent.stop
        const sampleTomb = exitedIds[1]!;
        expect((await client.requestError("agent.command", { agentId: sampleTomb, command: { type: "abort" } })).code).toBe("exited");
        expect((await client.requestError("agent.respond", { agentId: sampleTomb, requestId: "r1", response: { cancelled: true } })).code).toBe("exited");
        await client.request("agent.stop", { agentId: sampleTomb });
        await client.inbox.waitFor(m => m.type === "agent.removed" && m.agentId === sampleTomb);

        // Tombstone TTL expiry
        const savedTtl = timing.agentExitedTtlMs;
        timing.agentExitedTtlMs = 80;
        try {
            const { agent: ttlAgent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "ttl" });
            await client.request("agent.command", { agentId: ttlAgent.agentId, command: { type: "prompt", message: "CRASH_NOW" } });
            await client.inbox.waitFor(m => m.type === "agent.removed" && m.agentId === ttlAgent.agentId);
        } finally {
            timing.agentExitedTtlMs = savedTtl;
        }

        // Daemon.shutdown() forwards SIGTERM to live managed children and cleans up
        const { agent: liveAtStop } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "shutdown-victim" });
        const victimPid = liveAtStop.pid;
        expect(victimPid).toBeGreaterThan(0);
        await env.daemon.shutdown();
        await until(() => {
            try { process.kill(victimPid, 0); return false; }
            catch { return true; }
        }, 5_000, "child terminated by daemon.shutdown()");
    }, 30_000);

    it("carries agent.* end-to-end through AES-256-GCM Session seal/open without exceeding maxRecordBytes", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);
        const nodeIdentity = await generateIdentity();
        const clientIdentity = await generateIdentity();
        const ids = { channel: randomBytes(16).toString("base64url"), node: "node-1" };

        const started = await startHandshake(clientIdentity, ids, "test-client");
        const { hs2, pending } = await answerHandshake(nodeIdentity, ids, started.hs1);
        const clientFin = await finishClientHandshake(started, hs2, nodeIdentity.fingerprint);
        const nodeFin = await finishNodeHandshake(pending, clientFin.hs3);

        const clientInbox = new Inbox();
        let toNode = Promise.resolve();
        let toClient = Promise.resolve();

        let peerClosed = false;
        const peer: Peer = {
            name: "encrypted-peer",
            get closed() { return peerClosed; },
            buffered: () => 0,
            send(message) {
                toClient = toClient.then(async () => {
                    const rec = await nodeFin.session.seal(JSON.stringify(message));
                    const plaintext = await clientFin.session.open(rec);
                    const decoded = JSON.parse(plaintext) as NodeMessage & Record<string, unknown>;
                    expect(parseNodeMessage(decoded).ok).toBe(true);
                    clientInbox.push(decoded);
                });
            },
        };
        env.daemon.addPeer(peer);
        const client = innerClient(
            clientInbox,
            message => {
                toNode = toNode.then(async () => {
                    const rec = await clientFin.session.seal(JSON.stringify(message));
                    const plaintext = await nodeFin.session.open(rec);
                    env.daemon.handle(peer, JSON.parse(plaintext));
                });
            },
            () => { peerClosed = true; env.daemon.removePeer(peer); },
        );

        await client.inbox.waitFor(m => m.type === "welcome");
        const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "Encrypted" });
        await client.request("agent.attach", { agentId: agent.agentId });
        await client.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "BIG_EVENT" } });
        await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === agent.agentId && (m.event as Record<string, unknown>).type === "agent_settled",
        );
        await client.request("agent.stop", { agentId: agent.agentId });
        await client.inbox.waitFor(m => m.type === "agent.removed" && m.agentId === agent.agentId);
    });

    it("bounds AgentInfo.pendingRequests under maxRecordBytes across 5x256KiB editors, 130 confirms, 300x4KiB select, and 16 live + 32 tombstones", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);

        // Wire an encrypted AES-256-GCM peer to prove Session.seal/open never hits `too_large`.
        const nodeIdentity = await generateIdentity();
        const clientIdentity = await generateIdentity();
        const ids = { channel: randomBytes(16).toString("base64url"), node: "node-1" };
        const started = await startHandshake(clientIdentity, ids, "test-client");
        const { hs2, pending } = await answerHandshake(nodeIdentity, ids, started.hs1);
        const clientFin = await finishClientHandshake(started, hs2, nodeIdentity.fingerprint);
        const nodeFin = await finishNodeHandshake(pending, clientFin.hs3);

        const clientInbox = new Inbox();
        let toNode = Promise.resolve();
        let toClient = Promise.resolve();
        let peerClosed = false;
        const peer: Peer = {
            name: "encrypted-peer",
            get closed() { return peerClosed; },
            buffered: () => 0,
            send(message) {
                toClient = toClient.then(async () => {
                    const serialized = JSON.stringify(message);
                    expect(utf8Length(serialized)).toBeLessThanOrEqual(LIMITS.maxRecordBytes);
                    const rec = await nodeFin.session.seal(serialized);
                    const plaintext = await clientFin.session.open(rec);
                    const decoded = JSON.parse(plaintext) as NodeMessage & Record<string, unknown>;
                    expect(parseNodeMessage(decoded).ok).toBe(true);
                    clientInbox.push(decoded);
                });
            },
        };
        env.daemon.addPeer(peer);
        const client = innerClient(
            clientInbox,
            message => {
                toNode = toNode.then(async () => {
                    const rec = await clientFin.session.seal(JSON.stringify(message));
                    const plaintext = await nodeFin.session.open(rec);
                    env.daemon.handle(peer, JSON.parse(plaintext));
                });
            },
            () => { peerClosed = true; env.daemon.removePeer(peer); },
        );
        await client.inbox.waitFor(m => m.type === "welcome");

        // 1) 130 confirm requests on one agent: summary bounded <= 128, all 130 remain resolvable via agent.respond
        const { agent: aConfirm } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "Confirm130" });
        await client.request("agent.attach", { agentId: aConfirm.agentId });
        await client.request("agent.command", { agentId: aConfirm.agentId, command: { type: "prompt", message: "MANY_CONFIRM 130" } });
        await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === aConfirm.agentId && (m.event as { id?: string }).id === "mc-129",
        );
        const listConfirm = await client.request<{ agents: AgentInfo[] }>("agent.list");
        const listedConfirm = listConfirm.agents.find(x => x.agentId === aConfirm.agentId)!;
        expect(listedConfirm.pendingRequests.length).toBeLessThanOrEqual(128);
        expect(listedConfirm.pendingRequests.length).toBeGreaterThan(0);
        // Respond to request #129 even though it isn't in the truncated summary slice
        await client.request("agent.respond", { agentId: aConfirm.agentId, requestId: "mc-129", response: { confirmed: true } });
        for (let i = 0; i < 129; i++) {
            await client.request("agent.respond", { agentId: aConfirm.agentId, requestId: `mc-${i}`, response: { confirmed: true } });
        }
        await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === aConfirm.agentId && (m.event as Record<string, unknown>).type === "agent_settled",
        );

        // 2) 300 x 4 KiB select options (~1.2 MiB raw): summary bounded, option #299 still accepted by agent.respond
        await client.request("agent.command", { agentId: aConfirm.agentId, command: { type: "prompt", message: "HUGE_SELECT 300 4096" } });
        await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === aConfirm.agentId && (m.event as { id?: string }).id === "hs-1",
        );
        const attachSelect = await client.request<{ agent: AgentInfo }>("agent.attach", { agentId: aConfirm.agentId });
        expect(utf8Length(JSON.stringify(attachSelect))).toBeLessThan(LIMITS.maxRecordBytes);
        const opt299 = `opt-299-${"S".repeat(4096 - 16)}`;
        await client.request("agent.respond", { agentId: aConfirm.agentId, requestId: "hs-1", response: { value: opt299 } });
        await client.inbox.waitFor(
            m => m.type === "agent.status" && (m.agent as AgentInfo).agentId === aConfirm.agentId && (m.agent as AgentInfo).status === "waiting_input",
        );

        // 3) 32 exited tombstones + 16 live agents each holding 5 x 256 KiB editor requests
        for (let i = 0; i < LIMITS.maxExitedAgents; i++) {
            const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: `tomb-${i}` });
            await client.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "CRASH_NOW" } });
            await client.inbox.waitFor(
                m => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId && (m.agent as AgentInfo).status === "exited",
            );
        }

        const liveAgents: AgentInfo[] = [aConfirm];
        for (let i = 1; i < LIMITS.maxAgents; i++) {
            const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: `live-${i}` });
            liveAgents.push(agent);
        }
        for (const agent of liveAgents) {
            await client.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "HUGE_EDITORS 5 262144" } });
        }
        await until(async () => {
            const { agents } = await client.request<{ agents: AgentInfo[] }>("agent.list");
            const waiting = agents.filter(a => a.status === "waiting_approval" && a.pendingRequests.length === 5);
            return waiting.length === LIMITS.maxAgents;
        }, 15_000, "all 16 agents waiting_approval with 5 editor requests");

        const fullList = await client.request<{ agents: AgentInfo[] }>("agent.list");
        expect(fullList.agents).toHaveLength(LIMITS.maxAgents + LIMITS.maxExitedAgents);
        expect(utf8Length(JSON.stringify(fullList))).toBeLessThan(LIMITS.maxRecordBytes);
        await toClient;
        expect(nodeFin.session.failed).toBeUndefined();
        expect(clientFin.session.failed).toBeUndefined();
    }, 30_000);

    it("terminates slow in-flight agent.spawn() children on Daemon.shutdown() with zero orphan PIDs and rejects post-shutdown spawns", async () => {
        for (const ignoreSigterm of [false, true]) {
            const env = makeDaemon(FAKE_PI);
            cleanups.push(env.cleanup);
            const client = env.connect();
            const pidFile = join(env.work, `inflight-${ignoreSigterm ? "sigkill" : "sigterm"}.pid`);
            const savedGrace = timing.agentStopGraceMs;
            timing.agentStopGraceMs = 150;
            process.env.FAKE_PI_PID_FILE = pidFile;
            process.env.FAKE_PI_SLOW_STARTUP_MS = "2000";
            if (ignoreSigterm) process.env.FAKE_PI_IGNORE_SIGTERM = "1";

            let spawnPromise: Promise<{ code: string; message: string }>;
            try {
                spawnPromise = client.requestError("agent.spawn", { cwd: env.work, name: "SlowSpawn" });
                await until(() => existsSync(pidFile), 3_000, "in-flight child wrote pid file");
            } finally {
                delete process.env.FAKE_PI_PID_FILE;
                delete process.env.FAKE_PI_SLOW_STARTUP_MS;
                delete process.env.FAKE_PI_IGNORE_SIGTERM;
            }

            const pid = Number(readFileSync(pidFile, "utf8").trim());
            expect(pid).toBeGreaterThan(0);
            expect(() => process.kill(pid, 0)).not.toThrow();

            try {
                await env.daemon.shutdown();
                const spawnErr = await spawnPromise;
                expect(spawnErr.code).toBe("exited");
                // Zero orphan processes immediately after shutdown resolves
                expect(() => process.kill(pid, 0)).toThrow();
                // Subsequent spawn after shutdown begins is rejected cleanly
                await expect(env.daemon.agents.spawn(undefined, { cwd: env.work })).rejects.toMatchObject({ code: "exited" });
            } finally {
                timing.agentStopGraceMs = savedGrace;
            }
        }
    });

    it("preserves trailing events in the same startup chunk after __init_1 and emits agent.created before agent.status", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);
        const a = env.connect("a");
        const b = env.connect("b");
        await a.inbox.waitFor(m => m.type === "welcome");
        await b.inbox.waitFor(m => m.type === "welcome");

        process.env.FAKE_PI_STARTUP_SAME_CHUNK = "1";
        let spawnedId = "";
        try {
            const { agent } = await a.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "EarlyChunk" });
            spawnedId = agent.agentId;
        } finally {
            delete process.env.FAKE_PI_STARTUP_SAME_CHUNK;
        }

        await b.inbox.waitFor(m => m.type === "agent.status" && (m.agent as AgentInfo).agentId === spawnedId);
        await a.inbox.waitFor(m => m.type === "agent.status" && (m.agent as AgentInfo).agentId === spawnedId);

        const bCreatedIdx = b.inbox.messages.findIndex(m => m.type === "agent.created" && (m.agent as AgentInfo).agentId === spawnedId);
        const bStatusIdx = b.inbox.messages.findIndex(m => m.type === "agent.status" && (m.agent as AgentInfo).agentId === spawnedId);
        expect(bCreatedIdx).toBeGreaterThanOrEqual(0);
        expect(bStatusIdx).toBeGreaterThan(bCreatedIdx);

        const aCreatedIdx = a.inbox.messages.findIndex(m => m.type === "agent.created" && (m.agent as AgentInfo).agentId === spawnedId);
        const aStatusIdx = a.inbox.messages.findIndex(m => m.type === "agent.status" && (m.agent as AgentInfo).agentId === spawnedId);
        expect(aCreatedIdx).toBeGreaterThanOrEqual(0);
        expect(aStatusIdx).toBeGreaterThan(aCreatedIdx);

        const listed = (await a.request<{ agents: AgentInfo[] }>("agent.list")).agents.find(x => x.agentId === spawnedId)!;
        expect(listed.status).toBe("waiting_approval");
        expect(listed.pendingRequests.map(r => r.id)).toEqual(["early-req-1"]);
        expect(listed.latestSeq).toBe(2);

        const attached = await a.request<{ agent: AgentInfo; latestSeq: number }>("agent.attach", { agentId: spawnedId, afterSeq: 0 });
        expect(attached.latestSeq).toBe(2);
        await a.inbox.waitFor(m => m.type === "agent.event" && m.agentId === spawnedId && (m.event as Record<string, unknown>).type === "extension_ui_request");
        await a.request("agent.respond", { agentId: spawnedId, requestId: "early-req-1", response: { confirmed: true } });
        await a.inbox.waitFor(m => m.type === "agent.event" && m.agentId === spawnedId && (m.event as Record<string, unknown>).type === "agent_settled");
    });

    it("sanitizes child metadata and event.type so parseNodeMessage never rejects emitted frames", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);
        const a = env.connect("a");
        const b = env.connect("b");
        await a.inbox.waitFor(m => m.type === "welcome");
        await b.inbox.waitFor(m => m.type === "welcome");

        process.env.FAKE_PI_DIRTY_METADATA = "1";
        let spawnedId = "";
        try {
            const { agent } = await a.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work });
            spawnedId = agent.agentId;
            expect(agent.provider).toBe("prov[31mider");
            expect(agent.model?.length).toBeLessThanOrEqual(256);
            expect(agent.thinking).toBe("high");
            expect(agent.sessionId?.length).toBeLessThanOrEqual(256);
            expect(agent.name?.length).toBeLessThanOrEqual(LIMITS.maxAgentName);
        } finally {
            delete process.env.FAKE_PI_DIRTY_METADATA;
        }

        await a.request("agent.attach", { agentId: spawnedId });
        await a.request("agent.command", { agentId: spawnedId, command: { type: "prompt", message: "DIRTY_EVENTS" } });
        await a.inbox.waitFor(m => m.type === "agent.event" && m.agentId === spawnedId && (m.event as Record<string, unknown>).type === "agent_settled");

        const events = a.inbox.messages.filter(m => m.type === "agent.event" && m.agentId === spawnedId);
        const types = events.map(m => (m.event as { type: string }).type);
        expect(types.filter(t => t === "unknown_event").length).toBe(2);
        expect(types.every(t => t.length > 0 && t.length <= 128)).toBe(true);

        const finalAgent = (await a.request<{ agents: AgentInfo[] }>("agent.list")).agents.find(x => x.agentId === spawnedId)!;
        expect(finalAgent.name?.length).toBeLessThanOrEqual(LIMITS.maxAgentName);
        expect(finalAgent.model?.length).toBeLessThanOrEqual(256);
        expect(finalAgent.thinking).toBe("xhigh[31m");
    });

    it("recovers from LineTooLong in the same chunk and across chunk boundaries without dropping trailing agent_settled", async () => {
        const env = makeDaemon(FAKE_PI);
        cleanups.push(env.cleanup);
        const client = env.connect();
        const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.work, name: "LineTooLong" });
        await client.request("agent.attach", { agentId: agent.agentId });

        // Same chunk: 33 MiB oversized line + "\n" + agent_settled
        await client.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "OVERSIZED_LINE_SAME_CHUNK" } });
        await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === agent.agentId && (m.event as Record<string, unknown>).type === "extension_error",
        );
        await client.inbox.waitFor(
            m => m.type === "agent.event" && m.agentId === agent.agentId && (m.event as Record<string, unknown>).type === "agent_settled",
        );
        expect((await client.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]!.status).toBe("waiting_input");

        // Multi-chunk: 33 MiB without "\n", followed by more tail chunks, then "\n" + agent_settled
        const prevErrors = client.inbox.messages.filter(
            m => m.type === "agent.event" && m.agentId === agent.agentId && (m.event as Record<string, unknown>).type === "extension_error",
        ).length;
        const prevSettled = client.inbox.messages.filter(
            m => m.type === "agent.event" && m.agentId === agent.agentId && (m.event as Record<string, unknown>).type === "agent_settled",
        ).length;
        await client.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "OVERSIZED_LINE_MULTI_CHUNK" } });
        await until(() => {
            const settledCount = client.inbox.messages.filter(
                m => m.type === "agent.event" && m.agentId === agent.agentId && (m.event as Record<string, unknown>).type === "agent_settled",
            ).length;
            return settledCount > prevSettled;
        }, 5_000, "multi-chunk LineTooLong recovery emitted trailing agent_settled");
        const newErrors = client.inbox.messages.filter(
            m => m.type === "agent.event" && m.agentId === agent.agentId && (m.event as Record<string, unknown>).type === "extension_error",
        ).length;
        expect(newErrors).toBe(prevErrors + 1);
        expect((await client.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]!.status).toBe("waiting_input");
    }, 30_000);
});
