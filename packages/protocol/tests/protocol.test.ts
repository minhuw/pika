import { describe, expect, it } from "vitest";
import {
    AGENT_KINDS, becameDone, CAPABILITIES, DEFAULT_CONVERSATION_TOOLS, displayFingerprint, ERROR_CODES, isAgentAttachResult, isAgentChatroomSummary, isAgentContextUsage, isAgentInfo, isAgentKind, isAgentModelOption, isAgentModelProviderCatalog, isAgentModelsResult, isAgentPrewarmResult, isAgentSlashCommand, isAgentStopTaskResult, isAgentTelemetrySnapshot, isAgentToolHotspot, isAgentToolStatEntry, isAgentTurnTelemetry, isBrowserInspectBox, isBrowserInspectResult, isCheckout, isCloneUrl, isConversationTools, isOversizedSessionEntryStub, isServiceTier, isStopTaskTarget, isWorktree,
    encodeLine, fromBase64Url, LIMITS, LineDecoder, LineTooLong, matchFingerprint, mergeState, PROTOCOL_VERSION, PROTOCOL_VERSIONS, SERVICE_TIERS, SETUP_ROLE, STOP_TASK_KINDS,
    parseBridgeMessage, parseChannelBody, parseClientMessage, parseClientToServer, parseDaemonToBridge, parseNodeMessage,
    parseNodeToServer, parseProgramStatus, parseServerToClient, parseServerToNode, toBase64Url, utf8Length, verifySdpSingleFingerprint,
    type AgentChatroomSummary, type AgentCommand, type AgentInfo, type AgentInitialPrompt, type AgentKind, type AgentPrewarmStatus, type AgentSlashCommand, type AgentStopTaskResult, type AgentTelemetrySnapshot, type AgentToolHotspot, type AgentToolStatEntry, type AgentTurnTelemetry, type BridgeStatus, type ClientKey, type ConversationTools, type NodeEvent, type ProgramStatus, type Request, type Results, type ServiceTier, type StopTaskTarget,
} from "../src/index.ts";

const b64 = (length: number, fill = 7) => toBase64Url(new Uint8Array(length).fill(fill));
const SPKI = b64(91);
const now = 1_700_000_000_000;
const CID = "0123456789abcdef0123456789abcdef";

describe("routing frames", () => {
    it("parses node and server frames, dropping unknown fields", () => {
        const hello = parseNodeToServer({ type: "hello", host: "node01", version: "0.1.0", protocolVersions: [1], publicKey: SPKI, extra: 1 });
        expect(hello).toEqual({ ok: true, message: { type: "hello", host: "node01", version: "0.1.0", protocolVersions: [1], publicKey: SPKI } });
        expect(parseServerToNode({ type: "open", channel: "c1", client: { session: "abcdef012345" } }).ok).toBe(true);
        expect(parseServerToNode({ type: "frame", channel: "c1", body: { t: "rec" } }).ok).toBe(true);
        expect(parseServerToClient({ type: "nodes", items: [{ id: "n1", name: "node01", online: true }] }).ok).toBe(true);
        expect(parseServerToClient({ type: "refused", ref: "r1", code: "node_offline" }).ok).toBe(true);
        expect(parseServerToClient({ type: "close", channel: "c1", code: "node_offline" }).ok).toBe(true);
        expect(parseServerToNode({ type: "close", channel: "c1", code: "client_gone" }).ok).toBe(true);
        expect(parseServerToClient({ type: "close", channel: "c1", code: 1001 })).toMatchObject({ ok: false, reason: "invalid", type: "close" });
        expect(parseClientToServer({ type: "open", ref: "r1", node: "n1" }).ok).toBe(true);
    });

    it("tells unknown types from invalid known ones", () => {
        expect(parseServerToNode({ type: "later", channel: "c1" })).toEqual({ ok: false, reason: "unknown", type: "later" });
        expect(parseServerToNode({ type: "frame", channel: "c1", body: "text" })).toMatchObject({ ok: false, reason: "invalid" });
        expect(parseServerToNode({ type: "frame", channel: "bad id!", body: {} })).toMatchObject({ ok: false, reason: "invalid" });
        expect(parseServerToNode("nope")).toEqual({ ok: false, reason: "unknown" });
        expect(parseClientToServer({ type: "refused", ref: "r", code: "x" })).toMatchObject({ reason: "unknown" });
    });

    it("never invokes accessors", () => {
        const frame = { type: "pong" } as Record<string, unknown>;
        Object.defineProperty(frame, "type", { get: () => { throw new Error("accessor ran"); }, enumerable: true });
        expect(parseNodeToServer(frame)).toEqual({ ok: false, reason: "unknown" });
    });
});

describe("channel bodies", () => {
    it("checks key, ephemeral, and signature sizes", () => {
        expect(parseChannelBody({ t: "hs1", v: 1, clientKey: SPKI, eph: b64(65), label: "Firefox on mbp" }).ok).toBe(true);
        expect(parseChannelBody({ t: "hs1", v: 1, clientKey: SPKI, eph: b64(64) }).ok).toBe(false);
        expect(parseChannelBody({ t: "hs2", v: 1, nodeKey: SPKI, eph: b64(65), sig: b64(64) }).ok).toBe(true);
        expect(parseChannelBody({ t: "hs3", sig: b64(63) }).ok).toBe(false);
        expect(parseChannelBody({ t: "hs1", v: 1, clientKey: SPKI, eph: b64(65), label: "a\nb" }).ok).toBe(false);
        expect(parseChannelBody({ t: "rec", n: 0, ct: b64(17) }).ok).toBe(true);
        expect(parseChannelBody({ t: "rec", n: -1, ct: b64(17) }).ok).toBe(false);
        expect(parseChannelBody({ t: "rec", n: 2 ** 32, ct: b64(17) }).ok).toBe(false);
        expect(parseChannelBody({ t: "rec", n: 0, ct: "a+b/" }).ok).toBe(false);
    });
});

describe("inner messages", () => {
    it("parses client requests and notices", () => {
        expect(parseClientMessage({ type: "term.create", id: "1", cols: 80, rows: 24, argv: ["pi"], env: { FOO: "bar" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "term.input", terminalId: "t1", data: "ls\r" }).ok).toBe(true);
        expect(parseClientMessage({ type: "pane.seen", terminalId: "t1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "fs.write", id: "2", path: "/a", encoding: "utf8", data: "x", expected: { absent: true } }).ok).toBe(true);
        expect(parseClientMessage({ type: "fs.write", id: "2", path: "/a", encoding: "utf8", data: "x", expected: { mtimeMs: 1, size: 1 } }).ok).toBe(true);
        expect(parseClientMessage({ type: "fs.uploadChunk", id: "3", upload: "u1", offset: 0, data: b64(10) }).ok).toBe(true);
    });

    it("rejects bad params and reports the request id", () => {
        expect(parseClientMessage({ type: "term.create", id: "1", cols: 0, rows: 24 })).toEqual({ ok: false, reason: "invalid", type: "term.create", id: "1" });
        expect(parseClientMessage({ type: "fs.read", id: "1", path: "relative/path" }).ok).toBe(false);
        expect(parseClientMessage({ type: "fs.read", id: "1", path: "/a\0b" }).ok).toBe(false);
        expect(parseClientMessage({ type: "fs.write", id: "2", path: "/a", encoding: "utf8", data: "x", expected: {} }).ok).toBe(false);
        expect(parseClientMessage({ type: "fs.write", id: "2", path: "/a", encoding: "base64", data: "not base64!", expected: { absent: true } }).ok).toBe(false);
        expect(parseClientMessage({ type: "fs.write", id: "2", path: "/a", encoding: "utf8", data: "x".repeat(LIMITS.maxReadBytes + 1), expected: { absent: true } }).ok).toBe(false);
        expect(parseClientMessage({ type: "fs.uploadStart", id: "4", name: "../x", size: 1 }).ok).toBe(false);
        expect(parseClientMessage({ type: "fs.gitShow", id: "5", path: "/a", ref: "HEAD" }).ok).toBe(true);
        expect(parseClientMessage({ type: "fs.gitShow", id: "5", path: "/a", ref: "index" }).ok).toBe(true);
        expect(parseClientMessage({ type: "fs.gitShow", id: "5", path: "/a", ref: "main" }).ok).toBe(false);
        expect(parseClientMessage({ type: "fs.list", id: "6", root: "/a" }).ok).toBe(true);
        expect(parseClientMessage({ type: "term.cwd", id: "7", terminalId: "t1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "term.cwd", id: "7" }).ok).toBe(false);
        expect(parseClientMessage({ type: "fs.list", id: "6", root: "/a", limit: LIMITS.maxListEntries }).ok).toBe(true);
        expect(parseClientMessage({ type: "fs.list", id: "6", root: "/a", limit: LIMITS.maxListEntries + 1 }).ok).toBe(false);
        expect(parseClientMessage({ type: "fs.list", id: "6", root: "a" }).ok).toBe(false);
        expect(parseClientMessage({ type: "git.status", id: "8", root: "/a" }).ok).toBe(true);
        expect(parseClientMessage({ type: "git.status", id: "8", root: "a" }).ok).toBe(false);
        expect(parseClientMessage({ type: "git.status", id: "8" }).ok).toBe(false);
        expect(parseClientMessage({ type: "term.input", terminalId: "t1", data: "é".repeat(LIMITS.maxInputBytes / 2 + 1) }).ok).toBe(false);
        expect(parseClientMessage({ type: "term.create", id: "1", cols: 80, rows: 24, env: { "BAD-NAME": "x" } }).ok).toBe(false);
    });

    it("parses the rail's requests and notices: checkouts, worktrees, names, unread", () => {
        expect(parseClientMessage({ type: "checkouts.list", id: "1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "checkout.add", id: "1", path: "/a" }).ok).toBe(true);
        expect(parseClientMessage({ type: "checkout.add", id: "1", path: "a" }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.hide", id: "1", checkoutId: CID }).ok).toBe(true);
        expect(parseClientMessage({ type: "checkout.hide", id: "1", checkoutId: CID.toUpperCase() }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.hide", id: "1", checkoutId: CID.slice(1) }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.unhide", id: "1", checkoutId: CID }).ok).toBe(true);
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID }).ok).toBe(true);
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, name: "Mine" }).ok).toBe(true);
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, name: null }).ok).toBe(true);
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, name: " " }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, name: "x".repeat(121) }).ok).toBe(false);
        const settings = { worktreeLocation: "/w", worktreeBase: "origin/main", setupScript: "npm ci\nnpm run build" };
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, settings })).toMatchObject({ ok: true, message: { settings } });
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, settings: {} }).ok).toBe(true);
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, settings: { worktreeLocation: "w" } }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, settings: { setupScript: " \n " } }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, settings: { setupScript: "a\u001bb" } }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, settings: { setupScript: "x".repeat(4_097) } }).ok).toBe(false);
        // Settings are stored as given, so an unknown field is refused rather than dropped.
        expect(parseClientMessage({ type: "checkout.update", id: "1", checkoutId: CID, settings: { other: 1 } }).ok).toBe(false);
        expect(parseClientMessage({ type: "worktree.create", id: "1", checkoutId: CID, name: "feat/x" }).ok).toBe(true);
        expect(parseClientMessage({ type: "worktree.create", id: "1", checkoutId: CID, name: "feat/x", base: "main", cols: 120, rows: 40 }).ok).toBe(true);
        expect(parseClientMessage({ type: "worktree.create", id: "1", checkoutId: CID, name: "a\nb" }).ok).toBe(false);
        expect(parseClientMessage({ type: "worktree.create", id: "1", checkoutId: CID, name: "x", cols: 0 }).ok).toBe(false);
        expect(parseClientMessage({ type: "worktree.remove", id: "1", checkoutId: CID, path: "/a" }).ok).toBe(true);
        expect(parseClientMessage({ type: "worktree.remove", id: "1", checkoutId: CID, path: "/a", deleteBranch: true, force: false }).ok).toBe(true);
        expect(parseClientMessage({ type: "worktree.remove", id: "1", checkoutId: CID, path: "/a", force: "yes" }).ok).toBe(false);
        for (const type of ["projects.list", "projects.add", "git.worktreeAdd", "git.worktreeRemove"]) {
            expect(parseClientMessage({ type, id: "1", path: "/a" })).toMatchObject({ ok: false, reason: "unknown" });
        }
        expect(parseClientMessage({ type: "term.rename", id: "1", terminalId: "t1", label: "Reviewer" }).ok).toBe(true);
        expect(parseClientMessage({ type: "term.rename", id: "1", terminalId: "t1", label: null }).ok).toBe(true);
        expect(parseClientMessage({ type: "term.rename", id: "1", terminalId: "t1", label: "a\u001bb" }).ok).toBe(false);
        expect(parseClientMessage({ type: "pane.unread", terminalId: "t1" }).ok).toBe(true);
        expect(parseNodeMessage({ type: "term.renamed", terminalId: "t1", label: "Reviewer" }).ok).toBe(true);
        expect(parseNodeMessage({ type: "term.renamed", terminalId: "t1", label: null }).ok).toBe(true);
        expect(parseNodeMessage({ type: "projects.changed" })).toMatchObject({ ok: false, reason: "unknown" });
        expect(parseNodeMessage({ type: "term.created", terminal: { terminalId: "t1", title: "", cwd: "/", cols: 1, rows: 1, pid: 1, createdAt: 1, argv: ["sh"], label: "Mine" } })).toMatchObject({ ok: true, message: { terminal: { label: "Mine" } } });
        expect(parseNodeMessage({ type: "term.created", terminal: { terminalId: "t1", title: "", cwd: "/", cols: 1, rows: 1, pid: 1, createdAt: 1, argv: ["sh"], label: "" } }).ok).toBe(false);
    });

    it("answers unknown requests by id", () => {
        expect(parseClientMessage({ type: "term.teleport", id: "9" })).toEqual({ ok: false, reason: "unknown", type: "term.teleport", id: "9" });
    });

    it("parses node messages; a reply has exactly one of result and error", () => {
        expect(parseNodeMessage({ type: "reply", id: "1", result: {} }).ok).toBe(true);
        expect(parseNodeMessage({ type: "reply", id: "1", error: { code: "conflict", message: "changed", current: { size: 1, mtimeMs: 2 } } }).ok).toBe(true);
        expect(parseNodeMessage({ type: "reply", id: "1" }).ok).toBe(false);
        expect(parseNodeMessage({ type: "reply", id: "1", result: {}, error: { code: "io", message: "" } }).ok).toBe(false);
        expect(parseNodeMessage({ type: "term.output", terminalId: "t1", seq: 1, data: "hi" }).ok).toBe(true);
        expect(parseNodeMessage({ type: "term.output", terminalId: "t1", seq: 0, data: "hi" }).ok).toBe(false);
        expect(parseNodeMessage({ type: "term.exit", terminalId: "t1", code: null, signal: "SIGHUP" }).ok).toBe(true);
        expect(parseNodeMessage({ type: "pane.status", terminalId: "t1", status: null }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "pane.status", terminalId: "t1",
            status: { state: "waiting", program: { state: "blocked", app: "pi", kind: "question", at: now }, bridgeConnected: false, unread: false },
        }).ok).toBe(true);
    });
});

const bridge = (overrides: Partial<BridgeStatus> = {}): BridgeStatus => ({ state: "idle", activities: [], activityCount: 0, updatedAt: now, ...overrides });

describe("bridge socket", () => {
    it("requires a pane and pid from a bridge but not from attach", () => {
        expect(parseBridgeMessage({ type: "hello", role: "bridge", paneId: "t1", pid: 42, version: "0.1.0", protocolVersion: 1 }).ok).toBe(true);
        expect(parseBridgeMessage({ type: "hello", role: "bridge", version: "0.1.0", protocolVersion: 1 }).ok).toBe(false);
        expect(parseBridgeMessage({ type: "hello", role: "client", version: "0.1.0", protocolVersion: 1 }).ok).toBe(true);
    });

    it("validates statuses like the Orca activity protocol", () => {
        const activity = { source: "subagents", id: "a1", label: "Reviewing", state: "running", progress: { completed: 1, total: 3 } };
        expect(parseBridgeMessage({ type: "status", status: bridge({ activities: [activity as never], activityCount: 1, session: { id: "s1", cwd: "/home/u" } }) }).ok).toBe(true);
        expect(parseBridgeMessage({ type: "status", status: bridge({ activities: [activity, activity] as never, activityCount: 2 }) }).ok).toBe(false);
        expect(parseBridgeMessage({ type: "status", status: bridge({ activities: [activity as never], activityCount: 0 }) }).ok).toBe(false);
        expect(parseBridgeMessage({ type: "status", status: bridge({ activities: [{ ...activity, progress: { completed: 4, total: 3 } }] as never, activityCount: 1 }) }).ok).toBe(false);
        // An older bridge's `title` is an unknown field now, not a reason to drop its status.
        expect(parseBridgeMessage({ type: "status", status: { ...bridge(), title: "old" } }).ok).toBe(true);
        expect(parseBridgeMessage({ type: "open", id: "o1", path: "/home/u/a.ts", line: 3 }).ok).toBe(true);
        expect(parseBridgeMessage({ type: "diff", id: "d1", path: "a.ts" }).ok).toBe(false);
        expect(parseDaemonToBridge({ type: "reply", id: "o1", result: { delivered: 2 } }).ok).toBe(true);
    });
});

describe("pane status", () => {
    const msg = toBase64Url(new TextEncoder().encode("Allow\x1b[31m rm -rf?\nyes"));
    it("parses OSC 7501 payloads", () => {
        expect(parseProgramStatus(`state=blocked:app=pi:kind=permission:msg=${msg}`, now))
            .toEqual({ state: "blocked", app: "pi", kind: "permission", message: "Allow rm -rf? yes", at: now });
        expect(parseProgramStatus("state=working:app=pi", now)).toEqual({ state: "working", app: "pi", at: now });
        expect(parseProgramStatus("state=clear:app=pi", now)).toBe("clear");
        expect(parseProgramStatus("?", now)).toBeUndefined();
        expect(parseProgramStatus("state=dancing:app=pi", now)).toBeUndefined();
        expect(parseProgramStatus("state=idle", now)).toBeUndefined();
        expect(parseProgramStatus("state=idle:state=busy:app=pi", now)).toBeUndefined();
        // Standard padded base64 is accepted too; an unknown kind is dropped.
        expect(parseProgramStatus(`state=blocked:app=pi:kind=other:msg=${btoa("ok?")}`, now)).toEqual({ state: "blocked", app: "pi", message: "ok?", at: now });
    });

    const program = (state: ProgramStatus["state"]): ProgramStatus => ({ state, app: "pi", at: now });
    it("merges program and bridge status", () => {
        expect(mergeState(undefined, undefined)).toBe("idle");
        expect(mergeState(program("working"), undefined)).toBe("busy");
        expect(mergeState(program("blocked"), bridge({ state: "busy" }))).toBe("waiting");
        // The program status is authoritative for the root agent...
        expect(mergeState(program("done"), bridge({ state: "busy" }))).toBe("idle");
        // ...but background activities keep the pane busy, and a bridge dialog still makes it wait.
        expect(mergeState(program("done"), bridge({ activities: [{ source: "s", id: "1", label: "x" }], activityCount: 1 }))).toBe("busy");
        expect(mergeState(program("working"), bridge({ state: "waiting" }))).toBe("waiting");
        expect(mergeState(program("idle"), bridge({ activities: [{ source: "s", id: "1", label: "x", state: "waiting" }], activityCount: 1 }))).toBe("waiting");
        expect(mergeState(undefined, bridge({ state: "busy" }))).toBe("busy");
        expect(becameDone("busy", "idle")).toBe(true);
        expect(becameDone("waiting", "idle")).toBe(true);
        expect(becameDone("idle", "idle")).toBe(false);
        expect(becameDone("busy", "waiting")).toBe(false);
    });
});

describe("helpers", () => {
    it("round-trips base64url and rejects non-canonical input", () => {
        for (let length = 0; length < 70; length++) {
            const bytes = new Uint8Array(length).map((_, i) => (i * 37 + length) & 0xff);
            const text = toBase64Url(bytes);
            expect(text).toBe(Buffer.from(bytes).toString("base64url"));
            expect(fromBase64Url(text)).toEqual(bytes);
        }
        expect(fromBase64Url("AB")).toBeUndefined(); // non-zero trailing bits
        expect(fromBase64Url("A")).toBeUndefined();
        expect(fromBase64Url("AA==")).toBeUndefined();
        expect(fromBase64Url("a+b/")).toBeUndefined();
    });

    it("counts UTF-8 bytes", () => {
        for (const text of ["", "abc", "é", "日本", "😀", "a\ud800b"]) expect(utf8Length(text)).toBe(Buffer.byteLength(text, "utf8"));
    });

    it("matches fingerprints by long prefixes only", () => {
        const a = "ab".repeat(32), b = "ab".repeat(10) + "cd".repeat(22);
        expect(displayFingerprint(a)).toBe("abab abab abab abab abab abab abab abab");
        expect(matchFingerprint("ABAB abab abab abab abab", [a, b])).toEqual([a, b]);
        expect(matchFingerprint("ab".repeat(11), [a, b])).toEqual([a]);
        expect(matchFingerprint("ab".repeat(9), [a, b])).toEqual([]);
        expect(matchFingerprint("zz".repeat(12), [a])).toEqual([]);
    });

    it("splits NDJSON and bounds line length in O(N) time", () => {
        const decoder = new LineDecoder(16);
        expect(decoder.push('{"a":1}\n{"b"')).toEqual(['{"a":1}']);
        expect(decoder.push(':2}\n\n')).toEqual(['{"b":2}']);
        expect(() => decoder.push("x".repeat(17))).toThrow(LineTooLong);
        expect(encodeLine({ text: "a\nb" })).toBe('{"text":"a\\nb"}\n');

        // Split surrogate pair across chunk boundary: "\ud83d\ude00" is 4 UTF-8 bytes
        const tightOk = new LineDecoder(4);
        expect(tightOk.push("\ud83d")).toEqual([]);
        expect(tightOk.push("\ude00\n")).toEqual(["\ud83d\ude00"]);
        const tightBad = new LineDecoder(3);
        expect(tightBad.push("\ud83d")).toEqual([]);
        expect(() => tightBad.push("\ude00\n")).toThrow(LineTooLong);

        // LineTooLong carries validLines, remainder, and hasNewline for clean stream recovery
        const recover = new LineDecoder(16);
        let caught: LineTooLong | undefined;
        try {
            recover.push('{"ok":1}\n' + "z".repeat(20) + '\n{"ok":2}\n');
        } catch (err) {
            caught = err as LineTooLong;
        }
        expect(caught).toBeInstanceOf(LineTooLong);
        expect(caught?.validLines).toEqual(['{"ok":1}']);
        expect(caught?.hasNewline).toBe(true);
        expect(caught?.remainder).toBe('{"ok":2}\n');

        // 10 MiB streamed in 64 KiB chunks completes well under 1 s (O(N), not O(N^2))
        const chunk64k = "a".repeat(64 * 1024);
        const fast = new LineDecoder(32 * 1024 * 1024);
        const t0 = performance.now();
        for (let i = 0; i < 160; i++) expect(fast.push(chunk64k)).toEqual([]);
        const completed = fast.push("\n");
        const elapsed10 = performance.now() - t0;
        expect(completed).toHaveLength(1);
        expect(completed[0]!.length).toBe(10 * 1024 * 1024);
        expect(elapsed10).toBeLessThan(1_000);

        // 33 MiB in 64 KiB chunks hits LineTooLong well under 1 s
        const overflow = new LineDecoder(32 * 1024 * 1024);
        const t1 = performance.now();
        let threw = false;
        try {
            for (let i = 0; i < 530; i++) overflow.push(chunk64k);
        } catch (err) {
            threw = err instanceof LineTooLong;
        }
        const elapsed33 = performance.now() - t1;
        expect(threw).toBe(true);
        expect(elapsed33).toBeLessThan(1_000);
    });
});

describe("checkouts", () => {
    const main = { path: "/w/repo", branch: "main", head: "a".repeat(40), isMain: true, prunable: false, locked: false, detached: false };
    const linked = { path: "/w/repo-fix", head: "b".repeat(64), isMain: false, prunable: true, locked: true, detached: true };
    const git = {
        id: CID, kind: "git", path: "/w/repo", commonDir: "/w/repo/.git", repository: "https://github.com/me/repo", project: "repo",
        name: "Repo", named: true, source: "configured", settings: { worktreeBase: "origin/main" }, worktrees: [main, linked],
    };
    const folder = { id: "f".repeat(32), kind: "folder", path: "/w/notes", project: "notes", name: "notes", source: "discovered", settings: {}, worktrees: [] };
    const changed = (checkouts: unknown[]) => parseNodeMessage({ type: "checkouts.changed", checkouts, truncated: false });

    it("parses a checkouts snapshot with git and folder checkouts", () => {
        expect(changed([git, folder])).toEqual({ ok: true, message: { type: "checkouts.changed", checkouts: [git, folder], truncated: false } });
        expect(changed([])).toMatchObject({ ok: true });
        expect(parseNodeMessage({ type: "checkouts.changed", checkouts: [] }).ok).toBe(false);
        expect(changed([{ ...git, truncated: true }]).ok).toBe(true);
        expect(changed([{ ...git, source: "terminal" }]).ok).toBe(true);
    });

    it("refuses malformed checkouts", () => {
        expect(changed([{ ...git, id: "xyz" }]).ok).toBe(false);
        expect(changed([{ ...git, commonDir: undefined }]).ok).toBe(false);
        expect(changed([{ ...folder, commonDir: "/w/notes/.git" }]).ok).toBe(false);
        expect(changed([{ ...folder, repository: "https://github.com/me/notes" }]).ok).toBe(false);
        expect(changed([{ ...folder, worktrees: [main] }]).ok).toBe(false);
        expect(changed([{ ...git, repository: "git@github.com:me/repo.git" }]).ok).toBe(false);
        expect(changed([{ ...git, project: "" }]).ok).toBe(false);
        expect(changed([{ ...git, source: "found" }]).ok).toBe(false);
        expect(changed([{ ...git, named: false }]).ok).toBe(false);
        expect(changed([{ ...git, settings: { worktreeLocation: "rel" } }]).ok).toBe(false);
        expect(changed([{ ...git, worktrees: [{ ...main, head: "abc" }] }]).ok).toBe(false);
        expect(changed([{ ...git, worktrees: [{ ...main, isMain: undefined }] }]).ok).toBe(false);
        expect(changed([{ ...git, worktrees: Array.from({ length: LIMITS.maxWorktrees + 1 }, () => linked) }]).ok).toBe(false);
        expect(changed(Array.from({ length: LIMITS.maxCheckouts + 1 }, () => folder)).ok).toBe(false);
    });

    it("places terminals in a checkout's worktree", () => {
        const terminal = { terminalId: "t1", title: "", cwd: "/w/repo-fix/src", cols: 1, rows: 1, pid: 1, createdAt: 1, argv: ["sh"], checkoutId: CID, worktreePath: "/w/repo-fix" };
        expect(parseNodeMessage({ type: "term.created", terminal })).toMatchObject({ ok: true, message: { terminal: { checkoutId: CID, worktreePath: "/w/repo-fix" } } });
        expect(parseNodeMessage({ type: "term.created", terminal: { ...terminal, worktreePath: "rel" } }).ok).toBe(false);
        expect(parseNodeMessage({ type: "term.placed", terminalId: "t1", checkoutId: CID, worktreePath: "/w/repo" }).ok).toBe(true);
        expect(parseNodeMessage({ type: "term.placed", terminalId: "t1", checkoutId: null, worktreePath: null }).ok).toBe(true);
        expect(parseNodeMessage({ type: "term.placed", terminalId: "t1", checkoutId: CID }).ok).toBe(false);
    });

    it("validates checkout results with isCheckout and isWorktree", () => {
        expect(isCheckout(git)).toBe(true);
        expect(isCheckout(folder)).toBe(true);
        expect(isCheckout({ ...folder, kind: "dir" })).toBe(false);
        expect(isWorktree(main)).toBe(true);
        expect(isWorktree({ ...main, path: "w" })).toBe(false);
    });

    it("lists v2 capabilities, error codes, and RFC-004/005/006 limits", () => {
        expect(PROTOCOL_VERSION).toBe(1);
        expect(PROTOCOL_VERSIONS).toEqual([1]);
        expect(LIMITS.maxRecordBytes).toBe(1024 * 1024);
        expect(LIMITS.maxListBytes).toBe(512 * 1024);
        // Worst-case base64url encrypted WS frame for a max-sized `fs.list` reply stays comfortably below the 1 MiB server cap (`NODE_MAX_FRAME_BYTES`).
        const maxListPlainBytes = LIMITS.maxListBytes + 256;
        const maxListEnvelopeBytes = Math.ceil((maxListPlainBytes + 16) * 4 / 3) + 256;
        expect(maxListEnvelopeBytes).toBeLessThan(1_048_576);
        expect(LIMITS.maxHostWorkers).toBe(32);
        expect(LIMITS.maxAgents).toBe(32);
        expect(LIMITS.maxCatalogAgents).toBe(512);
        expect(LIMITS.maxEntryReadBytes).toBe(512 * 1024);
        expect(LIMITS.oversizedEntryThreshold).toBe(256 * 1024);
        expect(LIMITS.maxBrowserFrameBytes).toBe(256 * 1024);
        expect(LIMITS.maxDiagnosticsLogBytes).toBe(64 * 1024);
        expect(CAPABILITIES).toEqual([
            "terminal", "files", "status", "checkouts", "term.rename", "pane.unread", "term.restart",
            "agent", "models", "browser", "rtc", "diagnostics", "upgrade", "conversation",
            "agent.telemetry", "agent.service_tier",
            "agent.fast_spawn", "agent.prewarm", "agent.atomic_config",
        ]);
        expect(ERROR_CODES).toContain("busy");
        expect(ERROR_CODES).toContain("forbidden");
        expect(ERROR_CODES).toContain("origin_unavailable");
        expect(ERROR_CODES).toContain("busy_queued");
    });

    it("supports outer WS v2 client-initiated ping, server pong, and welcome transportVersion", () => {
        const wsLimits = { heartbeatSeconds: 20, maxFrameBytes: 2_097_152, maxChannels: 64 };
        expect(parseClientToServer({ type: "ping" })).toEqual({ ok: true, message: { type: "ping" } });
        expect(parseNodeToServer({ type: "ping" })).toEqual({ ok: true, message: { type: "ping" } });
        expect(parseServerToClient({ type: "pong" })).toEqual({ ok: true, message: { type: "pong" } });
        expect(parseServerToNode({ type: "pong" })).toEqual({ ok: true, message: { type: "pong" } });
        expect(parseServerToClient({ type: "ping", at: now }).ok).toBe(true);
        expect(parseServerToClient({ type: "ping" }).ok).toBe(false);
        expect(parseServerToNode({ type: "ping", at: now }).ok).toBe(true);
        expect(parseServerToNode({ type: "ping" }).ok).toBe(false);
        expect(parseServerToClient({ type: "welcome", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 2 })).toEqual({
            ok: true,
            message: { type: "welcome", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 2 },
        });
        expect(parseServerToClient({ type: "welcome", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 1 }).ok).toBe(true);
        expect(parseServerToClient({ type: "welcome", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 3 }).ok).toBe(false);
        expect(parseServerToNode({ type: "welcome", node: "n1", nodeName: "mac", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 2 }).ok).toBe(true);
        expect(parseServerToNode({ type: "welcome", node: "n1", nodeName: "mac", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 0 }).ok).toBe(false);
    });

    it("validates clients.* admin messages and ClientKey roles", () => {
        const fp = "ab".repeat(32);
        const key: ClientKey = { fingerprint: fp, publicKey: SPKI, label: "Desktop", addedAt: now, role: "admin" };
        expect(key.role).toBe("admin");
        expect(parseClientMessage({ type: "clients.list", id: "c1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "clients.allow", id: "c2", fingerprint: fp, role: "admin", label: "MacBook" }).ok).toBe(true);
        expect(parseClientMessage({ type: "clients.allow", id: "c2", fingerprint: fp, role: "member" }).ok).toBe(true);
        expect(parseClientMessage({ type: "clients.allow", id: "c2", fingerprint: fp }).ok).toBe(true);
        expect(parseClientMessage({ type: "clients.allow", id: "c2", fingerprint: "short" }).ok).toBe(false);
        expect(parseClientMessage({ type: "clients.allow", id: "c2", fingerprint: fp.toUpperCase() }).ok).toBe(false);
        expect(parseClientMessage({ type: "clients.allow", id: "c2", fingerprint: fp, role: "owner" }).ok).toBe(false);
        expect(parseClientMessage({ type: "clients.allow", id: "c2", fingerprint: fp, label: "a\nb" }).ok).toBe(false);
        expect(parseClientMessage({ type: "clients.remove", id: "c3", fingerprint: fp }).ok).toBe(true);
        expect(parseClientMessage({ type: "clients.remove", id: "c3", fingerprint: "bad" }).ok).toBe(false);
        expect(parseNodeMessage({
            type: "welcome", node: "n1", name: "mac", host: "mac.local", home: "/Users/u", version: "0.2.0", protocolVersion: 1,
            role: "admin", capabilities: [...CAPABILITIES],
            limits: { maxRecordBytes: LIMITS.maxRecordBytes, maxSnapshotBytes: LIMITS.maxSnapshotBytes, maxReadBytes: LIMITS.maxReadBytes, maxUploadBytes: LIMITS.maxUploadBytes, maxUploadChunkBytes: LIMITS.maxUploadChunkBytes },
        }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "welcome", node: "n1", name: "mac", host: "mac.local", home: "/Users/u", version: "0.2.0", protocolVersion: 1,
            role: "superuser", capabilities: [...CAPABILITIES],
            limits: { maxRecordBytes: LIMITS.maxRecordBytes, maxSnapshotBytes: LIMITS.maxSnapshotBytes, maxReadBytes: LIMITS.maxReadBytes, maxUploadBytes: LIMITS.maxUploadBytes, maxUploadChunkBytes: LIMITS.maxUploadChunkBytes },
        }).ok).toBe(false);
    });

    it("validates RFC-004 agent.* client requests, oversized stubs, and daemon events", () => {
        expect(parseClientMessage({ type: "agent.list", id: "1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.list", id: "1", includeArchived: true }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.list", id: "1", includeArchived: "yes" }).ok).toBe(false);
        expect(parseClientMessage({
            type: "agent.spawn",
            id: "2",
            cwd: "/w/repo",
            name: "Reviewer",
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            thinking: "high",
        }).ok).toBe(true);
        for (const [provider, model] of [
            ["magpie", "~claude-opus-latest"],
            ["openrouter", "~anthropic/claude-opus-latest"],
            ["magpie", "claude-opus-5@us"],
            ["google-vertex", "claude-sonnet-4@20250514"],
            ["cloudflare-workers-ai", "@cf/cloudflare/clef"],
            ["cloudflare-ai-gateway", "workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast"],
            ["custom", "model+fast"],
            ["custom", "m".repeat(256)],
        ] as const) {
            expect(parseClientMessage({ type: "agent.spawn", id: "2", cwd: "/w/repo", provider, model }).ok, `${provider}/${model}`).toBe(true);
        }
        // provider without model is rejected.
        expect(parseClientMessage({ type: "agent.spawn", id: "2", cwd: "/w/repo", provider: "anthropic" })).toEqual({
            ok: false, reason: "invalid", type: "agent.spawn", id: "2",
        });
        for (const bad of ["-evil", "--model", "../escape", "bad space", "a;rm", "a\0b", "", "m".repeat(257)]) {
            expect(parseClientMessage({ type: "agent.spawn", id: "2", cwd: "/w/repo", model: bad }).ok, bad).toBe(false);
            expect(parseClientMessage({ type: "agent.spawn", id: "2", cwd: "/w/repo", provider: bad, model: "m" }).ok, bad).toBe(false);
            expect(parseClientMessage({ type: "agent.spawn", id: "2", cwd: "/w/repo", thinking: bad }).ok, bad).toBe(false);
        }
        expect(parseClientMessage({ type: "agent.spawn", id: "2", cwd: "/w/repo", model: "foo..bar" }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.spawn", id: "2", cwd: "relative/dir" }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.spawn", id: "2", cwd: "/w/repo", name: "   " }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.spawn", id: "2", cwd: "/w/repo", name: "a\nb" }).ok).toBe(false);

        // Paged/ranged attach, entries, and entry_read.
        expect(parseClientMessage({ type: "agent.attach", id: "3", agentId: "a1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.attach", id: "3", agentId: "a1", afterEntryId: "entry-1", limit: 200 }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.attach", id: "3", agentId: "a1", afterEntryId: "../bad" }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.attach", id: "3", agentId: "a1", limit: 0 }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.attach", id: "3", agentId: "a1", limit: LIMITS.maxAgentPageLimit + 1 }).ok).toBe(false);

        expect(parseClientMessage({ type: "agent.entries", id: "3b", agentId: "a1", beforeEntryId: "entry-9", limit: 100 }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.entries", id: "3b", agentId: "a1", limit: 100 }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.entries", id: "3b", agentId: "a1", beforeEntryId: "entry-9", limit: 0 }).ok).toBe(false);

        expect(parseClientMessage({ type: "agent.entry_read", id: "3c", agentId: "a1", entryId: "entry-9", offset: 0, length: 524_288 }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.entry_read", id: "3c", agentId: "a1", entryId: "entry-9", offset: -1, length: 100 }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.entry_read", id: "3c", agentId: "a1", entryId: "entry-9", offset: 0, length: 0 }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.entry_read", id: "3c", agentId: "a1", entryId: "entry-9", offset: 0, length: 524_289 }).ok).toBe(false);

        expect(parseClientMessage({ type: "agent.detach", id: "4", agentId: "a1" }).ok).toBe(true);

        // Oversized entry stub validation.
        expect(isOversizedSessionEntryStub({
            id: "entry-big", type: "toolResult", parentId: "entry-prev", oversized: true, byteLength: 300_000, preview: "stdout...",
        })).toBe(true);
        expect(isOversizedSessionEntryStub({
            id: "entry-big", type: "toolResult", parentId: null, oversized: true, byteLength: 300_000, preview: "",
        })).toBe(true);
        expect(isOversizedSessionEntryStub({
            id: "entry-big", type: "toolResult", parentId: null, oversized: false, byteLength: 300_000, preview: "",
        })).toBe(false);

        // All 10 allowlisted agent.command types.
        const validCommands = [
            { type: "prompt", message: "hello", streamingBehavior: "steer", images: [{ type: "image", data: "YWJj", mimeType: "image/png" }] },
            { type: "steer", message: "wait" },
            { type: "follow_up", message: "next" },
            { type: "abort" },
            { type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" },
            { type: "set_model", provider: "magpie", modelId: "~claude-opus-latest" },
            { type: "set_model", provider: "openrouter", modelId: "~anthropic/claude-opus-latest" },
            { type: "set_model", provider: "magpie", modelId: "claude-opus-5@us" },
            { type: "set_model", provider: "google-vertex", modelId: "claude-sonnet-4@20250514" },
            { type: "set_model", provider: "cloudflare-workers-ai", modelId: "@cf/cloudflare/clef" },
            { type: "set_model", provider: "cloudflare-ai-gateway", modelId: "workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
            { type: "set_model", provider: "custom", modelId: "m".repeat(256) },
            { type: "set_thinking_level", level: "high" },
            { type: "set_thinking_level", level: "max" },
            { type: "compact" },
            { type: "compact", customInstructions: "Keep API decisions" },
            { type: "new_session" },
            { type: "new_session", parentSession: "sess-1" },
            { type: "fork", entryId: "entry-4" },
            { type: "navigate_tree", targetId: "entry-2", summarize: true, customInstructions: "summary", replaceInstructions: false, label: "branch-a" },
        ];
        for (const cmd of validCommands) {
            expect(parseClientMessage({ type: "agent.command", id: "5", agentId: "a1", command: cmd }).ok, JSON.stringify(cmd)).toBe(true);
        }
        for (const cmd of [
            { type: "bash", command: "rm -rf /" },
            { type: "switch_session", sessionPath: "/etc/passwd" },
            { type: "export_html" },
            { type: "prompt", message: "" },
            { type: "set_model", provider: "-evil", modelId: "m1" },
            { type: "set_model", provider: "~magpie", modelId: "m1" },
            { type: "set_model", provider: "magpie", modelId: "-evil" },
            { type: "set_model", provider: "magpie", modelId: "../escape" },
            { type: "set_model", provider: "magpie", modelId: "foo..bar" },
            { type: "set_model", provider: "magpie", modelId: "bad space" },
            { type: "set_model", provider: "magpie", modelId: "a\0b" },
            { type: "set_model", provider: "magpie", modelId: "m".repeat(257) },
            { type: "set_thinking_level", level: "extreme" },
            { type: "fork", entryId: "../escape" },
            { type: "navigate_tree" },
        ]) {
            expect(parseClientMessage({ type: "agent.command", id: "5", agentId: "a1", command: cmd }).ok, JSON.stringify(cmd)).toBe(false);
        }

        // agent.respond payloads (standard + structured diff_review / findings_picker / herder_review).
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { confirmed: true } }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { value: "opt" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { cancelled: true } }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { choice: "apply" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { choice: "approve" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { choice: "reject", note: "needs tests" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { selected: ["1", "3"], note: "skip #2" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { confirmed: true, value: "x" } }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { cancelled: false } }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response: { choice: "maybe" } }).ok).toBe(false);

        // archive, resume, delete, stop.
        expect(parseClientMessage({ type: "agent.archive", id: "7a", agentId: "a1", archived: true }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.archive", id: "7a", agentId: "a1", archived: false, pinned: true }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.archive", id: "7a", agentId: "a1" }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.resume", id: "7b", sessionId: "sess-123" }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.resume", id: "7b", sessionId: "../sess" }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.delete", id: "7c", sessionId: "sess-123" }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.delete", id: "7c", sessionId: "" }).ok).toBe(false);
        expect(parseClientMessage({ type: "agent.stop", id: "7d", agentId: "a1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.stop", id: "7d", agentId: "a1", signal: "SIGKILL" }).ok).toBe(true);
        expect(parseClientMessage({ type: "agent.stop", id: "7d", agentId: "a1", signal: "SIGHUP" }).ok).toBe(false);

        // NodeEvent AgentInfo across all 7 runStates + structured pendingRequests.
        const baseAgent = {
            agentId: "a1",
            sessionId: "sess-1",
            rootSessionId: "sess-1",
            cwd: "/w/repo",
            name: "Reviewer",
            runState: "waiting_approval",
            archived: false,
            pinned: false,
            generation: 2,
            leafId: "entry-42",
            pendingRequests: [
                { id: "req-1", method: "confirm", title: "Run?", message: "Allow?", createdAt: now },
                { id: "req-2", method: "diff_review", title: "Review AGENTS.md", payload: { path: "AGENTS.md", before: "a", after: "b", tool: "edit", existed: true }, createdAt: now },
                { id: "req-3", method: "findings_picker", title: "Simplify", payload: { findings: [{ id: "1", title: "Remove dead code", summary: "Unused parser", recommended: true }] }, createdAt: now },
                { id: "req-4", method: "herder_review", title: "Goal", payload: { kind: "goal", markdown: "# Goal", allowNote: true }, createdAt: now },
            ],
            pid: 123,
        };
        expect(isAgentInfo(baseAgent)).toBe(true);
        expect(parseNodeMessage({ type: "agent.created", agent: baseAgent }).ok).toBe(true);
        for (const runState of ["idle", "running", "waiting_input", "waiting_approval", "interrupted", "hibernated", "queued"] as const) {
            expect(parseNodeMessage({
                type: "agent.status",
                agent: { ...baseAgent, runState, pid: runState === "hibernated" ? undefined : 123, leafId: null, pendingRequests: [] },
            }).ok, runState).toBe(true);
        }
        expect(parseNodeMessage({ type: "agent.status", agent: { ...baseAgent, runState: "exited" } }).ok).toBe(false);
        expect(parseNodeMessage({ type: "agent.removed", agentId: "a1" }).ok).toBe(true);

        // RFC-004 agent.event payloads (delta-only message_update, bash_execution_update, host_exit, subagents_telemetry, herder_run, processes_state, extension_ui_request).
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1", generation: 2,
            event: { type: "message_update", agentId: "a1", messageId: "msg-1", contentIndex: 0, kind: "text", delta: "hi" },
        }).ok).toBe(true);
        // Full message echo on message_update MUST be rejected (delta-only invariant).
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1", generation: 2,
            event: { type: "message_update", agentId: "a1", messageId: "msg-1", contentIndex: 0, kind: "text", delta: "hi", message: { role: "assistant" } },
        }).ok).toBe(false);
        // Mismatched event.agentId MUST be rejected.
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1",
            event: { type: "message_update", agentId: "a2", messageId: "msg-1", contentIndex: 0, kind: "text", delta: "hi" },
        }).ok).toBe(false);
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1",
            event: { type: "bash_execution_update", agentId: "a1", toolCallId: "tc-1", delta: "ok\n", stream: "stdout" },
        }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1",
            event: { type: "host_exit", agentId: "a1", code: null, signal: "SIGKILL", lostRun: true },
        }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1",
            event: { type: "host_exit", agentId: "a1", code: 137, signal: null },
        }).ok).toBe(false);
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1",
            event: { type: "subagents_telemetry", agentId: "a1", payload: { status: "running", id: "w1" } },
        }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1",
            event: { type: "herder_run", agentId: "a1", runId: "run-1", payload: { repo: "pika", title: "Refactor" } },
        }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1",
            event: { type: "processes_state", agentId: "a1", processes: [{ id: "p1", kind: "service", state: "running" }] },
        }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "agent.event", agentId: "a1",
            event: {
                type: "extension_ui_request",
                agentId: "a1",
                request: { id: "req-9", method: "diff_review", title: "AGENTS.md", payload: { path: "AGENTS.md", before: "", after: "# hi" }, createdAt: now },
            },
        }).ok).toBe(true);
        expect(parseNodeMessage({ type: "agent.event", agentId: "a1", seq: 0, event: { type: "turn_end" } }).ok).toBe(false);
    });

    it("validates models.*, checkout.clone/create, and node.upgrade/diagnostics", () => {
        // models.*
        expect(parseClientMessage({ type: "models.status", id: "m1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "models.login_start", id: "m2", providerId: "anthropic", authType: "oauth" }).ok).toBe(true);
        expect(parseClientMessage({ type: "models.login_start", id: "m2", providerId: "anthropic", authType: "cookie" }).ok).toBe(false);
        expect(parseClientMessage({ type: "models.login_respond", id: "m3", loginId: "l1", promptId: "p1", value: "sk-123" }).ok).toBe(true);
        expect(parseClientMessage({ type: "models.login_respond", id: "m3", loginId: "l1", promptId: "p1", cancelled: true }).ok).toBe(true);
        expect(parseClientMessage({ type: "models.login_respond", id: "m3", loginId: "l1", promptId: "p1" }).ok).toBe(false);
        expect(parseClientMessage({ type: "models.login_respond", id: "m3", loginId: "l1", promptId: "p1", value: "x", cancelled: true }).ok).toBe(false);
        expect(parseClientMessage({ type: "models.login_cancel", id: "m4", loginId: "l1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "models.logout", id: "m5", providerId: "openai" }).ok).toBe(true);
        expect(parseClientMessage({ type: "models.sync_magpie", id: "m6", apiKey: "secret-key", baseUrl: "https://magpie.example/v1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "models.sync_magpie", id: "m6", apiKey: "   " }).ok).toBe(false);
        expect(parseClientMessage({ type: "models.sync_magpie", id: "m6", apiKey: "k", baseUrl: "file:///etc/passwd" }).ok).toBe(false);

        expect(parseNodeMessage({ type: "models.login_event", loginId: "l1", event: { type: "auth_url", url: "https://auth.example/login", instructions: "Open" } }).ok).toBe(true);
        expect(parseNodeMessage({ type: "models.login_event", loginId: "l1", event: { type: "device_code", userCode: "ABCD-1234", verificationUri: "https://auth.example/device" } }).ok).toBe(true);
        expect(parseNodeMessage({ type: "models.login_event", loginId: "l1", event: { type: "complete", providerId: "anthropic", authType: "oauth" } }).ok).toBe(true);
        expect(parseNodeMessage({ type: "models.login_event", loginId: "l1", event: { type: "cancelled", reason: "user" } }).ok).toBe(true);
        expect(parseNodeMessage({ type: "models.login_event", loginId: "l1", event: { type: "auth_url", url: "javascript:alert(1)" } }).ok).toBe(false);
        expect(parseNodeMessage({ type: "models.login_prompt", loginId: "l1", promptId: "p1", prompt: { type: "secret", message: "API Key" }, timeoutMs: 60_000 }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "models.login_prompt", loginId: "l1", promptId: "p2",
            prompt: { type: "select", message: "Choose account", options: [{ id: "o1", label: "Personal" }] },
        }).ok).toBe(true);
        expect(parseNodeMessage({ type: "models.login_prompt", loginId: "l1", promptId: "p2", prompt: { type: "select", message: "Empty", options: [] } }).ok).toBe(false);
        expect(parseNodeMessage({ type: "models.login_prompt_cancel", loginId: "l1", promptId: "p1", reason: "callback_received" }).ok).toBe(true);

        // checkout.clone & checkout.create
        for (const goodUrl of ["https://github.com/org/repo.git", "ssh://git@github.com/org/repo.git", "git@github.com:org/repo.git"]) {
            expect(isCloneUrl(goodUrl), goodUrl).toBe(true);
            expect(parseClientMessage({ type: "checkout.clone", id: "cl1", url: goodUrl, targetPath: "/w/repo", branch: "main" }).ok, goodUrl).toBe(true);
        }
        for (const badUrl of [
            "https://user:pass@github.com/org/repo.git",
            "https://token@github.com/org/repo.git",
            "ssh://user:pass@github.com/org/repo.git",
            "user:pass@github.com:org/repo.git",
            "-u./evil",
            "--upload-pack=evil",
            "ext::sh -c id",
            "file:///etc/passwd",
            "file:/etc/passwd",
            "javascript:alert(1)",
            "http://example.com/repo.git",
            "git://github.com/org/repo.git",
        ]) {
            expect(isCloneUrl(badUrl), badUrl).toBe(false);
            expect(parseClientMessage({ type: "checkout.clone", id: "cl1", url: badUrl, targetPath: "/w/repo" }).ok, badUrl).toBe(false);
        }
        expect(parseClientMessage({ type: "checkout.clone", id: "cl1", url: "https://github.com/org/repo.git", targetPath: "/w/repo", branch: "-evil" }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.clone", id: "cl1", url: "https://github.com/org/repo.git", targetPath: "rel/repo" }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.create", id: "cc1", targetPath: "/w/new-proj", name: "New Proj", initGit: true }).ok).toBe(true);
        expect(parseClientMessage({ type: "checkout.create", id: "cc1", targetPath: "rel/new-proj" }).ok).toBe(false);
        expect(parseClientMessage({ type: "checkout.create", id: "cc1", targetPath: "/w/new-proj", name: "   " }).ok).toBe(false);

        // node.upgrade & node.diagnostics
        expect(parseClientMessage({ type: "node.upgrade", id: "u1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "node.upgrade", id: "u1", version: "0.2.1", force: false, drainTimeoutSec: 300 }).ok).toBe(true);
        expect(parseClientMessage({ type: "node.upgrade", id: "u1", version: "-evil" }).ok).toBe(false);
        expect(parseClientMessage({ type: "node.upgrade", id: "u1", drainTimeoutSec: -1 }).ok).toBe(false);
        expect(parseClientMessage({ type: "node.upgrade", id: "u1", drainTimeoutSec: 3_601 }).ok).toBe(false);
        expect(parseClientMessage({ type: "node.diagnostics", id: "d1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "node.diagnostics", id: "d1", includeLogs: true }).ok).toBe(true);
        expect(parseClientMessage({ type: "node.diagnostics", id: "d1", includeLogs: "all" }).ok).toBe(false);
    });

    it("validates RFC-005 browser.*, rtc.*, DTLS single-fingerprint SDP, and term.input dedup", () => {
        // browser.*
        expect(parseClientMessage({ type: "browser.attach", id: "b1", agentId: "a1", maxWidth: 1280, maxHeight: 800, quality: 75 }).ok).toBe(true);
        expect(parseClientMessage({ type: "browser.attach", id: "b1", agentId: "a1", quality: 101 }).ok).toBe(false);
        expect(parseClientMessage({ type: "browser.detach", id: "b2", agentId: "a1" }).ok).toBe(true);
        expect(parseClientMessage({ type: "browser.ack", agentId: "a1", frameSeq: 1 }).ok).toBe(true);
        expect(parseClientMessage({ type: "browser.ack", agentId: "a1", frameSeq: 0 }).ok).toBe(false);
        expect(parseClientMessage({ type: "browser.control", id: "b3", agentId: "a1", mode: "interactive", pauseRun: true }).ok).toBe(true);
        expect(parseClientMessage({ type: "browser.control", id: "b3", agentId: "a1", mode: "admin" }).ok).toBe(false);
        expect(parseClientMessage({ type: "browser.inspect", id: "b4", agentId: "a1", x: 0, y: 0 })).toEqual({
            ok: true,
            message: { type: "browser.inspect", id: "b4", agentId: "a1", x: 0, y: 0 },
        });
        expect(parseClientMessage({ type: "browser.inspect", id: "b4", agentId: "a1", x: 0.42, y: 0.78, extra: "dropped" })).toEqual({
            ok: true,
            message: { type: "browser.inspect", id: "b4", agentId: "a1", x: 0.42, y: 0.78 },
        });
        expect(parseClientMessage({ type: "browser.inspect", id: "b4", agentId: "a1", x: 1, y: 1 }).ok).toBe(true);
        for (const badInspect of [
            { type: "browser.inspect", agentId: "a1", x: 0.5, y: 0.5 },
            { type: "browser.inspect", id: "b4", agentId: "bad id", x: 0.5, y: 0.5 },
            { type: "browser.inspect", id: "b4", agentId: "a1", x: -0.001, y: 0.5 },
            { type: "browser.inspect", id: "b4", agentId: "a1", x: 1.001, y: 0.5 },
            { type: "browser.inspect", id: "b4", agentId: "a1", x: 0.5, y: -1 },
            { type: "browser.inspect", id: "b4", agentId: "a1", x: 0.5, y: 1.5 },
            { type: "browser.inspect", id: "b4", agentId: "a1", x: Number.NaN, y: 0.5 },
            { type: "browser.inspect", id: "b4", agentId: "a1", x: Number.POSITIVE_INFINITY, y: 0.5 },
            { type: "browser.inspect", id: "b4", agentId: "a1", x: 0.5, y: Number.NEGATIVE_INFINITY },
            { type: "browser.inspect", id: "b4", agentId: "a1", x: "0.5", y: 0.5 },
            { type: "browser.inspect", id: "b4", agentId: "a1", x: 0.5 },
        ]) {
            expect(parseClientMessage(badInspect).ok, JSON.stringify(badInspect)).toBe(false);
        }

        // BrowserInspectResult & BrowserInspectBox validators
        expect(isBrowserInspectBox({ x: 0, y: 0, width: 1, height: 1 })).toBe(true);
        expect(isBrowserInspectBox({ x: 0.125, y: 0.25, width: 0.5, height: 0.1 })).toBe(true);
        expect(isBrowserInspectBox({ x: -0.1, y: 0, width: 0.2, height: 0.2 })).toBe(false);
        expect(isBrowserInspectBox({ x: 0, y: 0, width: 1.1, height: 0.2 })).toBe(false);
        expect(isBrowserInspectBox({ x: 0, y: Number.NaN, width: 0.2, height: 0.2 })).toBe(false);

        expect(isBrowserInspectResult({ found: false })).toBe(true);
        expect(isBrowserInspectResult({ found: true })).toBe(true);
        expect(isBrowserInspectResult({
            found: true,
            selector: "button.save-btn",
            tagName: "button",
            id: "submit",
            classes: ["save-btn", "hover:bg-black/5", "w-[120px]"],
            text: "Save changes",
            ariaLabel: "Save profile",
            box: { x: 0.1, y: 0.2, width: 0.15, height: 0.05 },
        })).toBe(true);
        for (const badResult of [
            { found: "yes" },
            { found: false, selector: "#submit" },
            { found: true, selector: "x".repeat(257) },
            { found: true, selector: "   " },
            { found: true, selector: "div\nspan" },
            { found: true, tagName: "BUTTON" },
            { found: true, tagName: "a".repeat(65) },
            { found: true, tagName: "bad tag" },
            { found: true, id: "i".repeat(129) },
            { found: true, id: "" },
            { found: true, classes: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] },
            { found: true, classes: ["has space"] },
            { found: true, classes: [""] },
            { found: true, text: "t".repeat(201) },
            { found: true, text: "line1\nline2" },
            { found: true, ariaLabel: "a".repeat(161) },
            { found: true, ariaLabel: "bad\tlabel" },
            { found: true, box: { x: 0.1, y: 0.2, width: -0.1, height: 0.2 } },
        ]) {
            expect(isBrowserInspectResult(badResult), JSON.stringify(badResult)).toBe(false);
        }
        expect(parseClientMessage({ type: "browser.input", agentId: "a1", event: { kind: "mouse", action: "click", x: 100, y: 200, button: "left" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "browser.input", agentId: "a1", event: { kind: "wheel", x: 10, y: 20, deltaX: 0, deltaY: -120 } }).ok).toBe(true);
        expect(parseClientMessage({ type: "browser.input", agentId: "a1", event: { kind: "key", action: "down", key: "Enter" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "browser.input", agentId: "a1", event: { kind: "navigate", action: "goto", url: "https://example.com" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "browser.input", agentId: "a1", event: { kind: "navigate", action: "reload" } }).ok).toBe(true);
        expect(parseClientMessage({ type: "browser.input", agentId: "a1", event: { kind: "navigate", action: "goto" } }).ok).toBe(false);
        expect(parseClientMessage({ type: "browser.input", agentId: "a1", event: { kind: "mouse", action: "click", x: Number.NaN, y: 0 } }).ok).toBe(false);

        const maxFrameB64 = Buffer.from(new Uint8Array(LIMITS.maxBrowserFrameBytes)).toString("base64");
        const overFrameB64 = Buffer.from(new Uint8Array(LIMITS.maxBrowserFrameBytes + 1)).toString("base64");
        expect(parseNodeMessage({
            type: "browser.frame", agentId: "a1", frameSeq: 1, mimeType: "image/jpeg",
            data: maxFrameB64, width: 1280, height: 800, timestamp: now, url: "https://example.com",
        }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "browser.frame", agentId: "a1", frameSeq: 2, mimeType: "image/jpeg",
            data: overFrameB64, width: 1280, height: 800, timestamp: now,
        }).ok).toBe(false);
        expect(parseNodeMessage({
            type: "browser.lease_state", agentId: "a1", mode: "interactive", active: true,
            holderFingerprint: "ab".repeat(32), holderLabel: "Desktop", expiresAt: now + 300_000,
        }).ok).toBe(true);

        // rtc.*
        const colonFp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0").toUpperCase()).join(":");
        const hexFp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join("");
        const sdp = `v=0\r\na=fingerprint:sha-256 ${colonFp}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ${colonFp}\r\n`;
        expect(verifySdpSingleFingerprint(sdp, colonFp)).toBe(true);
        expect(verifySdpSingleFingerprint(sdp, hexFp)).toBe(true);
        expect(verifySdpSingleFingerprint("v=0\r\nm=application 9\r\n", colonFp)).toBe(false);
        expect(verifySdpSingleFingerprint(`v=0\r\na=fingerprint:sha-1 ${colonFp}\r\n`, colonFp)).toBe(false);
        expect(verifySdpSingleFingerprint(`${sdp}a=fingerprint:sha-256 ${"FF:".repeat(31)}FF\r\n`, colonFp)).toBe(false);

        expect(parseClientMessage({
            type: "rtc.open", id: "r1",
            iceServers: [{ urls: ["stun:stun.cloudflare.com:3478", "turns:turn.cloudflare.com:5349?transport=tcp"], username: "u", credential: "c" }],
            targets: [{ kind: "terminal", id: "t1" }, { kind: "desktop" }],
            desktopMode: "view_only",
        }).ok).toBe(true);
        expect(parseClientMessage({ type: "rtc.open", id: "r1", targets: [] }).ok).toBe(false);
        expect(parseClientMessage({ type: "rtc.open", id: "r1", iceServers: [{ urls: "http://bad" }], targets: [{ kind: "desktop" }] }).ok).toBe(false);
        expect(parseClientMessage({ type: "rtc.offer", rtcId: "rtc1", sdp, dtlsSha256: colonFp }).ok).toBe(true);
        expect(parseClientMessage({ type: "rtc.answer", rtcId: "rtc1", sdp, dtlsSha256: hexFp }).ok).toBe(true);
        expect(parseClientMessage({ type: "rtc.offer", rtcId: "rtc1", sdp, dtlsSha256: "not-a-fp" }).ok).toBe(false);
        expect(parseClientMessage({ type: "rtc.ice", rtcId: "rtc1", candidate: "candidate:1 1 UDP 2122252543 192.168.1.2 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 }).ok).toBe(true);
        expect(parseClientMessage({ type: "rtc.close", id: "r2", rtcId: "rtc1", reason: "done" }).ok).toBe(true);
        expect(parseClientMessage({ type: "rtc.control", id: "r3", rtcId: "rtc1", mode: "interactive", pauseRun: true }).ok).toBe(true);
        expect(parseClientMessage({ type: "rtc.clipboard", id: "r4", rtcId: "rtc1", text: "pasted text" }).ok).toBe(true);
        expect(parseClientMessage({ type: "rtc.clipboard", id: "r4", rtcId: "rtc1", text: "x".repeat(LIMITS.maxInputBytes + 1) }).ok).toBe(false);

        expect(parseNodeMessage({ type: "rtc.offer", rtcId: "rtc1", sdp, dtlsSha256: colonFp }).ok).toBe(true);
        expect(parseNodeMessage({ type: "rtc.answer", rtcId: "rtc1", sdp, dtlsSha256: colonFp }).ok).toBe(true);
        expect(parseNodeMessage({ type: "rtc.ice", rtcId: "rtc1", candidate: "", sdpMid: null, sdpMLineIndex: null }).ok).toBe(true);
        expect(parseNodeMessage({ type: "rtc.close", rtcId: "rtc1", reason: "revoked" }).ok).toBe(true);
        expect(parseNodeMessage({
            type: "rtc.state", rtcId: "rtc1", state: "connected", transport: "p2p",
            desktopMode: "view_only", leaseActive: false, p2pBytes: 1024, turnBytes: 0,
        }).ok).toBe(true);
        expect(parseNodeMessage({ type: "rtc.state", rtcId: "rtc1", state: "bogus" }).ok).toBe(false);

        // term.input (writerEpoch, inSeq) + term.input_ack
        expect(parseClientMessage({ type: "term.input", terminalId: "t1", data: "ls\r", writerEpoch: 1, inSeq: 42 }).ok).toBe(true);
        expect(parseClientMessage({ type: "term.input", terminalId: "t1", data: "ls\r", writerEpoch: 1 }).ok).toBe(false);
        expect(parseClientMessage({ type: "term.input", terminalId: "t1", data: "ls\r", inSeq: 1 }).ok).toBe(false);
        expect(parseClientMessage({ type: "term.input", terminalId: "t1", data: "ls\r", writerEpoch: -1, inSeq: 1 }).ok).toBe(false);
        expect(parseNodeMessage({ type: "term.input_ack", terminalId: "t1", writerEpoch: 1, upToInSeq: 42 }).ok).toBe(true);
        expect(parseNodeMessage({ type: "term.input_ack", terminalId: "t1", writerEpoch: 1, upToInSeq: -1 }).ok).toBe(false);
    });

    it("parses setup roles and restarts", () => {
        const terminal = { terminalId: "t1", title: "", cwd: "/w/repo-fix", cols: 1, rows: 1, pid: 1, createdAt: 1, argv: ["sh", "-c", "npm ci"], role: SETUP_ROLE };
        expect(SETUP_ROLE).toBe("setup");
        expect(parseNodeMessage({ type: "term.created", terminal })).toMatchObject({ ok: true, message: { terminal: { role: "setup" } } });
        // A role a later daemon adds still parses; clients treat it as none.
        expect(parseNodeMessage({ type: "term.created", terminal: { ...terminal, role: "later" } }).ok).toBe(true);
        expect(parseNodeMessage({ type: "term.created", terminal: { ...terminal, role: "" } }).ok).toBe(false);
        expect(parseNodeMessage({ type: "term.created", terminal: { ...terminal, role: 1 } }).ok).toBe(false);
        expect(parseClientMessage({ type: "term.restart", id: "1", terminalId: "t1" })).toEqual({ ok: true, message: { type: "term.restart", id: "1", terminalId: "t1" } });
        expect(parseClientMessage({ type: "term.restart", id: "1" })).toMatchObject({ ok: false, reason: "invalid", id: "1" });
        // A client cannot give a terminal a role: `term.create` drops the field.
        expect(parseClientMessage({ type: "term.create", id: "1", cols: 80, rows: 24, role: "setup" })).toEqual({ ok: true, message: { type: "term.create", id: "1", cols: 80, rows: 24 } });
        expect(parseNodeMessage({ type: "term.removed", terminalId: "t1", replacedBy: "t2" })).toEqual({ ok: true, message: { type: "term.removed", terminalId: "t1", replacedBy: "t2" } });
        expect(parseNodeMessage({ type: "term.removed", terminalId: "t1" }).ok).toBe(true);
        expect(parseNodeMessage({ type: "term.removed", terminalId: "t1", replacedBy: "a b" }).ok).toBe(false);
    });

    it("validates agent.models, AgentInfo contextUsage/sessionModes, and agent.attach availableCommands", () => {
        // agent.models request
        expect(parseClientMessage({ type: "agent.models", id: "am1" })).toEqual({ ok: true, message: { type: "agent.models", id: "am1" } });
        expect(parseClientMessage({ type: "agent.models" }).ok).toBe(false);

        // AgentModelOption & AgentModelProviderCatalog (must reject credentials/tokens/authTypes)
        expect(isAgentModelOption({ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 })).toBe(true);
        expect(isAgentModelOption({
            id: "kimi-k3",
            name: "Kimi K3",
            reasoning: true,
            contextWindow: 256_000,
            cost: { input: 1.2, output: 4.8, cacheRead: 0.15, cacheWrite: 1.5 },
        })).toBe(true);
        expect(isAgentModelOption({ id: "gpt-4o", cost: { input: 2.5, output: 10 } })).toBe(true);
        expect(isAgentModelOption({ id: "bad-cost", cost: { input: -1, output: 10 } })).toBe(false);
        expect(isAgentModelOption({ id: "bad-cost-missing", cost: { input: 1 } })).toBe(false);
        expect(isAgentModelOption({ id: "gpt-4o" })).toBe(true);
        expect(isAgentModelOption({ id: "", contextWindow: 1000 })).toBe(false);
        expect(isAgentModelOption({ id: "bad-window", contextWindow: 0 })).toBe(false);
        expect(isAgentModelOption({ id: "bad-float", contextWindow: 100.5 })).toBe(false);

        const validCatalog = {
            providerId: "anthropic",
            name: "Anthropic",
            configured: true,
            models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 }],
        };
        expect(isAgentModelProviderCatalog(validCatalog)).toBe(true);
        expect(isAgentModelsResult({ providers: [validCatalog] })).toBe(true);
        for (const forbidden of [
            { authTypes: ["api_key"] },
            { activeType: "api_key" },
            { source: "stored" },
            { expiresAt: 12345 },
            { apiKey: "sk-secret" },
            { token: "tok-secret" },
            { key: "k-secret" },
            { secret: "s" },
            { credentials: {} },
            { env: { KEY: "v" } },
        ]) {
            expect(isAgentModelProviderCatalog({ ...validCatalog, ...forbidden }), JSON.stringify(forbidden)).toBe(false);
        }

        // AgentContextUsage & AgentInfo live metadata
        expect(isAgentContextUsage({ tokens: 0, contextWindow: 200_000, percent: 0 })).toBe(true);
        expect(isAgentContextUsage({ tokens: 84_000, contextWindow: 200_000, percent: 42 })).toBe(true);
        expect(isAgentContextUsage({ tokens: -1, contextWindow: 200_000, percent: 0 })).toBe(false);
        expect(isAgentContextUsage({ tokens: 10, contextWindow: 0, percent: 0 })).toBe(false);
        expect(isAgentContextUsage({ tokens: 10, contextWindow: 100, percent: 101 })).toBe(false);

        const baseAgent = {
            agentId: "a1",
            sessionId: "sess-1",
            rootSessionId: "sess-1",
            cwd: "/work/repo",
            runState: "idle",
            archived: false,
            pinned: false,
            generation: 1,
            leafId: "e1",
            pendingRequests: [],
        };
        expect(isAgentInfo(baseAgent)).toBe(true);
        expect(isAgentInfo({ ...baseAgent, contextUsage: { tokens: 12_000, contextWindow: 200_000, percent: 6 }, sessionModes: ["selfdrive", "swarm"] })).toBe(true);
        expect(isAgentInfo({ ...baseAgent, sessionModes: [] })).toBe(true);
        expect(isAgentInfo({ ...baseAgent, contextUsage: { tokens: 12_000, contextWindow: 200_000, percent: 105 } })).toBe(false);
        expect(isAgentInfo({ ...baseAgent, sessionModes: [""] })).toBe(false);
        expect(isAgentInfo({ ...baseAgent, sessionModes: ["bad\nmode"] })).toBe(false);
        expect(parseNodeMessage({
            type: "agent.status",
            agent: { ...baseAgent, contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 }, sessionModes: ["swarm"] },
        }).ok).toBe(true);

        // AgentSlashCommand & agent.attach availableCommands
        expect(isAgentSlashCommand({ name: "compact", description: "Compact context", source: "builtin" })).toBe(true);
        expect(isAgentSlashCommand({ name: "selfdrive", source: "extension" })).toBe(true);
        expect(isAgentSlashCommand({ name: "skill:find-skills", description: "Discover skills", source: "skill" })).toBe(true);
        expect(isAgentSlashCommand({ name: "review", source: "prompt" })).toBe(true);
        expect(isAgentSlashCommand({ name: "/compact", source: "builtin" })).toBe(false);
        expect(isAgentSlashCommand({ name: "bad name", source: "extension" })).toBe(false);
        expect(isAgentSlashCommand({ name: "compact", source: "unknown" })).toBe(false);

        const attachResult = {
            generation: 1,
            sessionId: "sess-1",
            leafId: "e1",
            entries: [{ id: "e1", type: "message", parentId: null }],
            hasMoreBefore: false,
            resync: false,
            runState: "idle",
            pendingRequests: [],
            agent: baseAgent,
            availableCommands: [
                { name: "compact", description: "Manually compact the session context", source: "builtin" },
                { name: "selfdrive", description: "Self-driving mode", source: "extension" },
            ],
        };
        expect(isAgentAttachResult(attachResult)).toBe(true);
        expect(isAgentAttachResult({ ...attachResult, availableCommands: [{ name: "/leading-slash" }] })).toBe(false);
        expect(isAgentAttachResult({
            ...attachResult,
            availableCommands: Array.from({ length: LIMITS.maxAvailableCommands + 1 }, (_, i) => ({ name: `cmd-${i}` })),
        })).toBe(false);
    });
});

describe("RFC-008 conversation, stopTask, and AgentInfo domain model", () => {
    const roundTrip = <T,>(value: T): unknown => JSON.parse(JSON.stringify(value));
    const welcomeLimits = {
        maxRecordBytes: LIMITS.maxRecordBytes,
        maxSnapshotBytes: LIMITS.maxSnapshotBytes,
        maxReadBytes: LIMITS.maxReadBytes,
        maxUploadBytes: LIMITS.maxUploadBytes,
        maxUploadChunkBytes: LIMITS.maxUploadChunkBytes,
    };
    const legacyAgent: AgentInfo = {
        agentId: "a1",
        sessionId: "sess-1",
        rootSessionId: "sess-1",
        cwd: "/work/repo",
        runState: "idle",
        archived: false,
        pinned: false,
        generation: 1,
        leafId: "e1",
        pendingRequests: [],
    };
    const defaultTools: ConversationTools = { ...DEFAULT_CONVERSATION_TOOLS };

    it("validates AgentKind, ConversationTools, StopTaskTarget, and AgentStopTaskResult", () => {
        expect(AGENT_KINDS).toEqual(["agent", "conversation"]);
        const kindAgent: AgentKind = "agent";
        const kindConv: AgentKind = "conversation";
        expect(isAgentKind(kindAgent)).toBe(true);
        expect(isAgentKind(kindConv)).toBe(true);
        for (const bad of ["subagent", "workspace", "", null, undefined, 1]) {
            expect(isAgentKind(bad), String(bad)).toBe(false);
        }

        expect(DEFAULT_CONVERSATION_TOOLS).toEqual({ browser: false, mcp: false, memory: true, web: false });
        expect(isConversationTools(defaultTools)).toBe(true);
        expect(isConversationTools({ browser: true, mcp: true, memory: false, web: true })).toBe(true);
        for (const bad of [
            null,
            undefined,
            [],
            {},
            { browser: false, mcp: false, memory: true },
            { browser: false, mcp: false, memory: "yes", web: false },
            { browser: false, mcp: false, memory: true, web: false, bash: true },
            { browser: false, mcp: false, memory: true, web: false, extra: false },
        ]) {
            expect(isConversationTools(bad), JSON.stringify(bad)).toBe(false);
        }
        // Must never invoke accessors on ConversationTools.
        const getterTools: Record<string, unknown> = { browser: false, mcp: false, memory: true };
        Object.defineProperty(getterTools, "web", { get: () => { throw new Error("accessor ran"); }, enumerable: true });
        expect(isConversationTools(getterTools)).toBe(false);

        expect(STOP_TASK_KINDS).toEqual(["subagent", "herder_launch", "herder_run", "council"]);
        const validTargets: StopTaskTarget[] = [
            { kind: "subagent", subagentId: "subagent_1" },
            { kind: "herder_launch", runId: "20261204-075225-ab12" },
            { kind: "herder_run", runId: "20261204-075225-ab12" },
            { kind: "council", councilId: "council-1234abcd" },
        ];
        for (const target of validTargets) {
            expect(isStopTaskTarget(roundTrip(target)), JSON.stringify(target)).toBe(true);
        }
        for (const bad of [
            null,
            undefined,
            {},
            { kind: "herder_step", runId: "20261204-075225-ab12" },
            { kind: "agent", agentId: "a1" },
            { kind: "subagent" },
            { kind: "subagent", runId: "r1" },
            { kind: "subagent", subagentId: "../escape" },
            { kind: "subagent", subagentId: "-evil" },
            { kind: "subagent", subagentId: "bad id" },
            { kind: "subagent", subagentId: "" },
            { kind: "subagent", subagentId: "sa1", message: "direct prompt forbidden" },
            { kind: "herder_launch", councilId: "c1" },
            { kind: "herder_run", runId: "r1", stepId: "step-1" },
            { kind: "council", runId: "r1" },
            { kind: "council", councilId: "bad/id" },
        ]) {
            expect(isStopTaskTarget(bad), JSON.stringify(bad)).toBe(false);
        }
        // Must never invoke accessors on StopTaskTarget.
        const getterTarget: Record<string, unknown> = {};
        Object.defineProperty(getterTarget, "kind", { get: () => { throw new Error("accessor ran"); }, enumerable: true });
        expect(isStopTaskTarget(getterTarget)).toBe(false);

        const stopResults: AgentStopTaskResult[] = [
            { stopped: true, scope: "subagent", abortedIds: ["sa-1", "grandchild-1"] },
            { stopped: false, scope: "subagent", abortedIds: [] },
            { stopped: true, scope: "herder_launch" },
            { stopped: true, scope: "herder_run", abortedIds: ["20261204-075225-ab12"] },
            { stopped: true, scope: "council", abortedIds: ["council-1234abcd"] },
        ];
        for (const result of stopResults) {
            expect(isAgentStopTaskResult(roundTrip(result)), JSON.stringify(result)).toBe(true);
        }
        for (const bad of [
            null,
            { stopped: "yes", scope: "subagent" },
            { stopped: true, scope: "herder_step" },
            { stopped: true, scope: "subagent", abortedIds: ["../bad"] },
            { stopped: true, scope: "subagent", abortedIds: [""] },
            { stopped: true, scope: "subagent", abortedIds: Array.from({ length: 1_025 }, (_, i) => `sa-${i}`) },
        ]) {
            expect(isAgentStopTaskResult(bad), JSON.stringify(bad)).toBe(false);
        }
    });

    it("validates and round-trips conversation.spawn, conversation.updateTools, and agent.stopTask", () => {
        const minimalSpawn: Request<"conversation.spawn"> = { type: "conversation.spawn", id: "cs1" };
        expect(parseClientMessage(roundTrip(minimalSpawn))).toEqual({ ok: true, message: minimalSpawn });

        const fullSpawn: Request<"conversation.spawn"> = {
            type: "conversation.spawn",
            id: "cs2",
            name: "Design brainstorming",
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            thinking: "high",
            conversationTools: { browser: true, mcp: false, memory: true, web: true },
        };
        expect(parseClientMessage(roundTrip(fullSpawn))).toEqual({ ok: true, message: fullSpawn });
        // conversation.spawn never accepts cwd or kind; unknown fields are stripped.
        expect(parseClientMessage({ ...fullSpawn, cwd: "/work/repo", kind: "agent" })).toEqual({ ok: true, message: fullSpawn });

        expect(parseClientMessage({
            type: "conversation.spawn",
            id: "cs2b",
            provider: "magpie",
            model: "~claude-opus-latest",
        }).ok).toBe(true);
        expect(parseClientMessage({
            type: "conversation.spawn",
            id: "cs2c",
            provider: "magpie",
            model: "claude-opus-5@us",
        }).ok).toBe(true);
        // Rejects provider without model and malformed parameters on conversation.spawn.
        expect(parseClientMessage({ type: "conversation.spawn", id: "cs3", provider: "anthropic" })).toEqual({
            ok: false, reason: "invalid", type: "conversation.spawn", id: "cs3",
        });
        for (const bad of [
            { type: "conversation.spawn" },
            { type: "conversation.spawn", id: "cs3", name: "   " },
            { type: "conversation.spawn", id: "cs3", name: "a\nb" },
            { type: "conversation.spawn", id: "cs3", name: "x".repeat(LIMITS.maxAgentName + 1) },
            { type: "conversation.spawn", id: "cs3", model: "-evil" },
            { type: "conversation.spawn", id: "cs3", model: "../escape" },
            { type: "conversation.spawn", id: "cs3", model: "foo..bar" },
            { type: "conversation.spawn", id: "cs3", model: "m".repeat(257) },
            { type: "conversation.spawn", id: "cs3", provider: "-evil", model: "m" },
            { type: "conversation.spawn", id: "cs3", thinking: "bad space" },
            { type: "conversation.spawn", id: "cs3", conversationTools: { memory: true } },
            { type: "conversation.spawn", id: "cs3", conversationTools: { ...defaultTools, bash: true } },
        ]) {
            expect(parseClientMessage(bad).ok, JSON.stringify(bad)).toBe(false);
        }

        const updateTools: Request<"conversation.updateTools"> = {
            type: "conversation.updateTools",
            id: "cu1",
            agentId: "conv1",
            conversationTools: { browser: false, mcp: true, memory: true, web: false },
        };
        expect(parseClientMessage(roundTrip(updateTools))).toEqual({ ok: true, message: updateTools });
        for (const bad of [
            { type: "conversation.updateTools", id: "cu2", conversationTools: defaultTools },
            { type: "conversation.updateTools", id: "cu2", agentId: "bad id", conversationTools: defaultTools },
            { type: "conversation.updateTools", id: "cu2", agentId: "conv1" },
            { type: "conversation.updateTools", id: "cu2", agentId: "conv1", conversationTools: { browser: false, mcp: false, memory: true } },
            { type: "conversation.updateTools", id: "cu2", agentId: "conv1", conversationTools: { ...defaultTools, bash: true } },
        ]) {
            expect(parseClientMessage(bad).ok, JSON.stringify(bad)).toBe(false);
        }

        const stopRequests: Request<"agent.stopTask">[] = [
            { type: "agent.stopTask", id: "st1", agentId: "a1", target: { kind: "subagent", subagentId: "sub-1" } },
            { type: "agent.stopTask", id: "st2", agentId: "a1", target: { kind: "herder_launch", runId: "20261204-075225-ab12" } },
            { type: "agent.stopTask", id: "st3", agentId: "a1", target: { kind: "herder_run", runId: "20261204-075225-ab12" } },
            { type: "agent.stopTask", id: "st4", agentId: "a1", target: { kind: "council", councilId: "council-1234abcd" } },
        ];
        for (const req of stopRequests) {
            expect(parseClientMessage(roundTrip(req))).toEqual({ ok: true, message: req });
        }
        for (const bad of [
            { type: "agent.stopTask", id: "st5", target: { kind: "subagent", subagentId: "sub-1" } },
            { type: "agent.stopTask", id: "st5", agentId: "a1" },
            { type: "agent.stopTask", id: "st5", agentId: "bad id", target: { kind: "subagent", subagentId: "sub-1" } },
            { type: "agent.stopTask", id: "st5", agentId: "a1", target: { kind: "herder_step", runId: "r1" } },
            { type: "agent.stopTask", id: "st5", agentId: "a1", target: { kind: "subagent", subagentId: "../escape" } },
            { type: "agent.stopTask", id: "st5", agentId: "a1", target: { kind: "herder_run", runId: "r1", stepId: "s1" } },
        ]) {
            expect(parseClientMessage(bad).ok, JSON.stringify(bad)).toBe(false);
        }

        // Replies for conversation.spawn, conversation.updateTools, and agent.stopTask round-trip cleanly.
        const conversationAgent: AgentInfo = {
            ...legacyAgent,
            agentId: "conv1",
            sessionId: "conv-sess-1",
            rootSessionId: "conv-sess-1",
            cwd: "/home/u/.pika-node/conversations/conv-sess-1",
            kind: "conversation",
            conversationTools: { browser: false, mcp: false, memory: true, web: true },
            activeDescendants: 0,
        };
        const spawnResult: Results["conversation.spawn"] = { agent: conversationAgent };
        const updateResult: Results["conversation.updateTools"] = { agent: { ...conversationAgent, conversationTools: updateTools.conversationTools } };
        const stopResult: Results["agent.stopTask"] = { stopped: true, scope: "subagent", abortedIds: ["sub-1", "sub-1-child"] };

        const spawnReply = parseNodeMessage(roundTrip({ type: "reply", id: "cs2", result: spawnResult }));
        expect(spawnReply.ok).toBe(true);
        if (spawnReply.ok && spawnReply.message.type === "reply" && spawnReply.message.result) {
            expect("agent" in spawnReply.message.result && isAgentInfo(spawnReply.message.result.agent)).toBe(true);
        }
        const updateReply = parseNodeMessage(roundTrip({ type: "reply", id: "cu1", result: updateResult }));
        expect(updateReply.ok).toBe(true);
        if (updateReply.ok && updateReply.message.type === "reply" && updateReply.message.result) {
            expect("agent" in updateReply.message.result && isAgentInfo(updateReply.message.result.agent)).toBe(true);
        }
        const stopReply = parseNodeMessage(roundTrip({ type: "reply", id: "st1", result: stopResult }));
        expect(stopReply.ok).toBe(true);
        if (stopReply.ok && stopReply.message.type === "reply" && stopReply.message.result) {
            expect(isAgentStopTaskResult(stopReply.message.result)).toBe(true);
        }

        // By design, no direct prompt/steer/message RPC exists for subagents.
        for (const forbiddenType of [
            "subagent.prompt",
            "subagent.steer",
            "subagent.message",
            "subagent.send",
            "subagent.command",
            "agent.promptSubagent",
            "agent.commandSubagent",
        ]) {
            expect(parseClientMessage({ type: forbiddenType, id: "no-1", agentId: "a1", subagentId: "sub-1", message: "hi" })).toEqual({
                ok: false, reason: "unknown", type: forbiddenType, id: "no-1",
            });
        }
        // agent.command strips any subagentId field and only targets the top-level agentId.
        expect(parseClientMessage({
            type: "agent.command", id: "cmd-1", agentId: "a1", subagentId: "sub-1", command: { type: "prompt", message: "hello" },
        })).toEqual({
            ok: true,
            message: { type: "agent.command", id: "cmd-1", agentId: "a1", command: { type: "prompt", message: "hello" } },
        });
    });

    it("validates additive AgentInfo fields and preserves backward compatibility", () => {
        // Legacy AgentInfo without `kind` or any RFC-008 fields still parses cleanly.
        expect(isAgentInfo(roundTrip(legacyAgent))).toBe(true);
        expect(parseNodeMessage(roundTrip({ type: "agent.created", agent: legacyAgent }))).toEqual({
            ok: true, message: { type: "agent.created", agent: legacyAgent },
        });
        expect(parseNodeMessage(roundTrip({ type: "agent.status", agent: legacyAgent }))).toEqual({
            ok: true, message: { type: "agent.status", agent: legacyAgent },
        });

        // Coding AgentInfo with remote and local collision-free projectKey, workspaceId, and activeDescendants.
        const remoteCodingAgent: AgentInfo = {
            ...legacyAgent,
            kind: "agent",
            workspaceId: "ws_01JABCDEF1234567890",
            projectKey: "repo:https://github.com/org/pika",
            projectName: "pika",
            projectRoot: "/work/pika",
            activeDescendants: 2,
        };
        const localCodingAgent: AgentInfo = {
            ...legacyAgent,
            agentId: "a2",
            kind: "agent",
            projectKey: "local:node-1:0123456789abcdef",
            projectName: "client-a/api",
            projectRoot: "/work/client-a/api",
            activeDescendants: 0,
        };
        const conversationAgent: AgentInfo = {
            ...legacyAgent,
            agentId: "c1",
            cwd: "/home/u/.pika-node/conversations/sess-1",
            kind: "conversation",
            conversationTools: { browser: false, mcp: false, memory: true, web: true },
            activeDescendants: 0,
        };
        const minimalConversationAgent: AgentInfo = {
            ...legacyAgent,
            agentId: "c2",
            cwd: "/home/u/.pika-node/conversations/sess-2",
            kind: "conversation",
        };
        for (const valid of [remoteCodingAgent, localCodingAgent, conversationAgent, minimalConversationAgent]) {
            expect(isAgentInfo(roundTrip(valid)), valid.agentId).toBe(true);
            expect(parseNodeMessage(roundTrip({ type: "agent.status", agent: valid }))).toEqual({
                ok: true, message: { type: "agent.status", agent: valid },
            });
        }

        // Cross-domain boundaries & invalid field values are rejected.
        for (const bad of [
            { ...legacyAgent, kind: "subagent" },
            { ...legacyAgent, kind: "agent", conversationTools: defaultTools },
            { ...legacyAgent, conversationTools: defaultTools },
            { ...conversationAgent, workspaceId: "ws_01JABCDEF" },
            { ...conversationAgent, projectKey: "repo:https://github.com/org/pika" },
            { ...conversationAgent, projectName: "pika" },
            { ...conversationAgent, projectRoot: "/work/pika" },
            { ...remoteCodingAgent, workspaceId: "../escape" },
            { ...remoteCodingAgent, workspaceId: "" },
            { ...remoteCodingAgent, projectKey: "" },
            { ...remoteCodingAgent, projectKey: "   " },
            { ...remoteCodingAgent, projectKey: "repo:has space" },
            { ...remoteCodingAgent, projectKey: "repo:bad\nkey" },
            { ...remoteCodingAgent, projectName: "   " },
            { ...remoteCodingAgent, projectName: "bad\nname" },
            { ...remoteCodingAgent, projectRoot: "relative/root" },
            { ...remoteCodingAgent, activeDescendants: -1 },
            { ...remoteCodingAgent, activeDescendants: 1.5 },
            { ...remoteCodingAgent, activeDescendants: Number.NaN },
            { ...conversationAgent, conversationTools: { browser: false, mcp: false, memory: true } },
            { ...conversationAgent, conversationTools: { ...defaultTools, bash: true } },
        ]) {
            expect(isAgentInfo(bad), JSON.stringify(bad)).toBe(false);
            expect(parseNodeMessage({ type: "agent.status", agent: bad }).ok, JSON.stringify(bad)).toBe(false);
        }

        // agent.spawn remains strictly for coding Agents: unchanged for old clients, drops kind/conversationTools, requires cwd.
        expect(parseClientMessage({
            type: "agent.spawn",
            id: "sp-1",
            cwd: "/work/empty-dir",
            name: "Coder",
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            thinking: "medium",
        })).toEqual({
            ok: true,
            message: {
                type: "agent.spawn",
                id: "sp-1",
                cwd: "/work/empty-dir",
                name: "Coder",
                provider: "anthropic",
                model: "claude-sonnet-4-5",
                thinking: "medium",
            },
        });
        expect(parseClientMessage({
            type: "agent.spawn",
            id: "sp-2",
            cwd: "/work/repo",
            kind: "conversation",
            conversationTools: defaultTools,
        })).toEqual({
            ok: true,
            message: { type: "agent.spawn", id: "sp-2", cwd: "/work/repo" },
        });
        expect(parseClientMessage({
            type: "agent.spawn",
            id: "sp-3",
            kind: "conversation",
            conversationTools: defaultTools,
        })).toEqual({
            ok: false, reason: "invalid", type: "agent.spawn", id: "sp-3",
        });
    });

    it("enforces the new-client -> old-node wire compatibility contract", () => {
        // 1. welcome.capabilities advertises "conversation" on RFC-008 nodes and omits it on pre-RFC-008 nodes.
        expect(CAPABILITIES).toContain("conversation");
        const rfc008Welcome = parseNodeMessage({
            type: "welcome", node: "n1", name: "mac", host: "mac.local", home: "/Users/u", version: "0.3.0",
            protocolVersion: 1, capabilities: [...CAPABILITIES], limits: welcomeLimits,
        });
        expect(rfc008Welcome.ok).toBe(true);
        if (rfc008Welcome.ok && rfc008Welcome.message.type === "welcome") {
            expect(rfc008Welcome.message.capabilities).toContain("conversation");
        }

        const preRfc008Capabilities = CAPABILITIES.filter(cap => cap !== "conversation");
        const oldNodeWelcome = parseNodeMessage({
            type: "welcome", node: "n1", name: "mac", host: "mac.local", home: "/Users/u", version: "0.2.0",
            protocolVersion: 1, capabilities: preRfc008Capabilities, limits: welcomeLimits,
        });
        expect(oldNodeWelcome.ok).toBe(true);
        if (oldNodeWelcome.ok && oldNodeWelcome.message.type === "welcome") {
            expect(oldNodeWelcome.message.capabilities).not.toContain("conversation");
        }

        // 2. Pre-RFC-008 old-node decoder contract: conversation.spawn and conversation.updateTools are
        //    dedicated request types (never overloaded onto agent.spawn), so an old daemon whose request table
        //    only contains pre-RFC-008 types rejects them as `unknown` (preserving `id`) and replies `unsupported`.
        const preRfc008RequestTypes = new Set([
            "agent.list", "agent.spawn", "agent.attach", "agent.entries", "agent.entry_read", "agent.detach",
            "agent.command", "agent.respond", "agent.archive", "agent.resume", "agent.delete", "agent.stop",
            "agent.models",
        ]);
        const oldNodeDecode = (frame: unknown) => {
            if (!frame || typeof frame !== "object") return { ok: false as const, reason: "unknown" as const };
            const record = frame as Record<string, unknown>;
            const type = typeof record.type === "string" ? record.type : undefined;
            const reqId = typeof record.id === "string" ? record.id : undefined;
            if (!type || !preRfc008RequestTypes.has(type)) {
                return { ok: false as const, reason: "unknown" as const, ...(type ? { type } : {}), ...(reqId ? { id: reqId } : {}) };
            }
            return parseClientMessage(frame);
        };

        const newClientRequests: Request<"conversation.spawn" | "conversation.updateTools" | "agent.stopTask">[] = [
            { type: "conversation.spawn", id: "conv-req-1", name: "Chat", conversationTools: defaultTools },
            { type: "conversation.updateTools", id: "conv-req-2", agentId: "conv1", conversationTools: { ...defaultTools, web: true } },
            { type: "agent.stopTask", id: "stop-req-3", agentId: "a1", target: { kind: "subagent", subagentId: "sub-1" } },
        ];
        for (const req of newClientRequests) {
            // Valid on an RFC-008 node...
            expect(parseClientMessage(roundTrip(req)).ok, req.type).toBe(true);
            // ...never shares `type: "agent.spawn"` and is cleanly rejected as `unknown` -> `unsupported` on an old node.
            expect(req.type).not.toBe("agent.spawn");
            const oldParsed = oldNodeDecode(roundTrip(req));
            expect(oldParsed).toEqual({ ok: false, reason: "unknown", type: req.type, id: req.id });
            if (!oldParsed.ok) {
                const unsupportedReply = {
                    type: "reply",
                    id: oldParsed.id,
                    error: { code: "unsupported", message: `unknown request ${oldParsed.type}` },
                };
                expect(parseNodeMessage(roundTrip(unsupportedReply))).toEqual({
                    ok: true,
                    message: unsupportedReply,
                });
            }
        }

        // 3. Unknown future request types also fail cleanly with reason="unknown" and preserved id on current parseClientMessage.
        expect(parseClientMessage({ type: "conversation.futureAction", id: "fut-1", agentId: "conv1" })).toEqual({
            ok: false, reason: "unknown", type: "conversation.futureAction", id: "fut-1",
        });

        // 4. Old-client -> new-node backward compatibility: RFC-008 AgentInfo retains every legacy required field.
        const rfc008ConversationInfo: AgentInfo = {
            ...legacyAgent,
            agentId: "conv1",
            cwd: "/home/u/.pika-node/conversations/sess-1",
            kind: "conversation",
            conversationTools: defaultTools,
            activeDescendants: 0,
        };
        const legacyRequiredKeys = [
            "agentId", "sessionId", "rootSessionId", "cwd", "runState",
            "archived", "pinned", "generation", "leafId", "pendingRequests",
        ] as const;
        for (const key of legacyRequiredKeys) {
            expect(rfc008ConversationInfo[key]).not.toBeUndefined();
        }
    });
});

describe("Agent HUD telemetry & Service Tier additive wire contract", () => {
    const roundTrip = <T,>(value: T): unknown => JSON.parse(JSON.stringify(value));

    const baseAgent: AgentInfo = {
        agentId: "a-hud-1",
        sessionId: "sess-hud-1",
        rootSessionId: "sess-hud-1",
        cwd: "/work/repo",
        runState: "running",
        archived: false,
        pinned: false,
        generation: 1,
        leafId: "e1",
        pendingRequests: [],
    };

    const fullTurn: AgentTurnTelemetry = {
        id: "turn-1",
        turnIndex: 1,
        ttftMs: 420,
        thinkingMs: 1400,
        outputMs: 1100,
        toolMs: 650,
        tokensPerSec: 84,
        thinkingTokens: 600,
        outputTokens: 320,
        toolCount: 2,
        costUsd: 0.048,
        detail: "Turn #1  TTFT 0.42s  Thinking 1.4s (600)  Output 1.1s (84 tok/s)  Tools 0.65s (read + bash)  $0.05",
    };

    const fullToolEntry: AgentToolStatEntry = {
        name: "bash",
        calls: 3,
        errors: 1,
        totalMs: 2450,
    };

    const fullHotspot: AgentToolHotspot = {
        callId: "tc-slow-1",
        name: "bash",
        summary: "pnpm test",
        durationMs: 2150,
        isError: true,
    };

    const fullChatroom: AgentChatroomSummary = {
        room: "backend-sync",
        unread: 2,
        peerCount: 4,
        lastSender: "alice",
        lastPreview: "Shipped the protocol update",
        lastAt: now,
        isRep: true,
    };

    const fullTelemetry: AgentTelemetrySnapshot = {
        tokensPerSec: 84,
        sparkline: [42, 65, 88, 76, 84],
        ttftMs: 420,
        usage: {
            input: 2400,
            output: 920,
            thinking: 1400,
            cacheRead: 42000,
            cacheWrite: 1200,
            totalTokens: 47920,
            costUsd: 0.19,
            cacheSavedUsd: 0.11,
        },
        contextBreakdown: {
            system: 6000,
            cacheRead: 36000,
            input: 2400,
            thinking: 1400,
            output: 920,
            window: 200000,
            systemPrompt: 3200,
            toolDefinitions: 2800,
            userMessages: 4500,
            assistantText: 5200,
            toolCalls: 3100,
            toolResults: 26520,
        },
        turns: [fullTurn],
        toolStats: {
            totalCalls: 3,
            errorCount: 1,
            totalDurationMs: 2450,
            byTool: [fullToolEntry],
            hotspots: [fullHotspot],
        },
        chatrooms: [fullChatroom],
    };

    it("keeps PROTOCOL_VERSION = 1 and exposes telemetry & ServiceTier capabilities and validators", () => {
        expect(PROTOCOL_VERSION).toBe(1);
        expect(PROTOCOL_VERSIONS).toEqual([1]);
        expect(SERVICE_TIERS).toEqual(["standard", "fast", "flex"]);
        expect(CAPABILITIES).toContain("agent.telemetry");
        expect(CAPABILITIES).toContain("agent.service_tier");
    });

    it("validates ServiceTier, telemetry sub-structures, and rejects malformed values & accessor traps", () => {
        for (const tier of ["standard", "fast", "flex"] satisfies ServiceTier[]) {
            expect(isServiceTier(tier)).toBe(true);
        }
        for (const bad of [null, undefined, "", "priority", "default", "turbo", "FAST", 1, {}]) {
            expect(isServiceTier(bad), JSON.stringify(bad)).toBe(false);
        }

        expect(isAgentTurnTelemetry(roundTrip(fullTurn))).toBe(true);
        expect(isAgentToolStatEntry(roundTrip(fullToolEntry))).toBe(true);
        expect(isAgentToolHotspot(roundTrip(fullHotspot))).toBe(true);
        expect(isAgentChatroomSummary(roundTrip(fullChatroom))).toBe(true);
        expect(isAgentTelemetrySnapshot(roundTrip(fullTelemetry))).toBe(true);
        // Legacy 6-field contextBreakdown (from older N-1 pika-node peers) remains valid.
        expect(
            isAgentTelemetrySnapshot({
                contextBreakdown: { system: 6000, cacheRead: 36000, input: 2400, thinking: 1400, output: 920, window: 200000 },
            }),
        ).toBe(true);
        expect(isAgentTelemetrySnapshot({})).toBe(true);

        for (const badTurn of [
            { ...fullTurn, id: "" },
            { ...fullTurn, turnIndex: -1 },
            { ...fullTurn, ttftMs: -5 },
            { ...fullTurn, thinkingMs: Number.NaN },
            { ...fullTurn, tokensPerSec: Number.POSITIVE_INFINITY },
            { ...fullTurn, toolCount: 1.5 },
            { ...fullTurn, costUsd: -0.01 },
        ]) {
            expect(isAgentTurnTelemetry(badTurn), JSON.stringify(badTurn)).toBe(false);
        }

        for (const badStat of [
            { ...fullToolEntry, name: "" },
            { ...fullToolEntry, calls: -1 },
            { ...fullToolEntry, errors: -1 },
            { ...fullToolEntry, totalMs: -10 },
        ]) {
            expect(isAgentToolStatEntry(badStat), JSON.stringify(badStat)).toBe(false);
        }

        for (const badHotspot of [
            { ...fullHotspot, callId: "" },
            { ...fullHotspot, name: "" },
            { ...fullHotspot, durationMs: -1 },
            { ...fullHotspot, isError: "yes" },
        ]) {
            expect(isAgentToolHotspot(badHotspot), JSON.stringify(badHotspot)).toBe(false);
        }

        for (const badRoom of [
            { ...fullChatroom, room: "" },
            { ...fullChatroom, unread: -1 },
            { ...fullChatroom, peerCount: -1 },
            { ...fullChatroom, lastAt: -100 },
            { ...fullChatroom, isRep: "true" },
        ]) {
            expect(isAgentChatroomSummary(badRoom), JSON.stringify(badRoom)).toBe(false);
        }

        for (const badSnap of [
            null,
            "telemetry",
            { tokensPerSec: -1 },
            { sparkline: [10, -5] },
            { sparkline: Array.from({ length: 65 }, () => 50) },
            { ttftMs: Number.NaN },
            { usage: { input: -1, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } },
            { contextBreakdown: { system: 0, cacheRead: 0, input: 0, thinking: 0, output: -1, window: 1000 } },
            { contextBreakdown: { system: 0, cacheRead: 0, input: 0, thinking: 0, output: 0, window: 1000, toolDefinitions: -5 } },
            { contextBreakdown: { system: 0, cacheRead: 0, input: 0, thinking: 0, output: 0, window: 1000, toolResults: 1.5 } },
            { toolStats: { totalCalls: 1, errorCount: 0, totalDurationMs: -1, byTool: [], hotspots: [] } },
        ]) {
            expect(isAgentTelemetrySnapshot(badSnap), JSON.stringify(badSnap)).toBe(false);
        }

        // Accessor traps must never run during validation.
        const getterTrap: Record<string, unknown> = {};
        Object.defineProperty(getterTrap, "tokensPerSec", { get: () => { throw new Error("getter ran"); }, enumerable: true });
        expect(isAgentTelemetrySnapshot(getterTrap)).toBe(true);
    });

    it("preserves tolerant readers and full backward compatibility on AgentInfo & node events", () => {
        // Legacy AgentInfo without telemetry or serviceTier still passes cleanly.
        expect(isAgentInfo(roundTrip(baseAgent))).toBe(true);
        expect(parseNodeMessage(roundTrip({ type: "agent.status", agent: baseAgent }))).toEqual({
            ok: true,
            message: { type: "agent.status", agent: baseAgent },
        });

        // Enriched AgentInfo with serviceTier + telemetry passes cleanly.
        const enrichedAgent: AgentInfo = {
            ...baseAgent,
            serviceTier: "fast",
            telemetry: fullTelemetry,
        };
        expect(isAgentInfo(roundTrip(enrichedAgent))).toBe(true);
        expect(parseNodeMessage(roundTrip({ type: "agent.status", agent: enrichedAgent }))).toEqual({
            ok: true,
            message: { type: "agent.status", agent: enrichedAgent },
        });

        // Tolerant reader: unknown future fields inside AgentInfo and nested telemetry are accepted without failure.
        const futureAgent = {
            ...enrichedAgent,
            futureAgentField: "vNext",
            telemetry: {
                ...fullTelemetry,
                futureMetric: 99,
                turns: [{ ...fullTurn, futureTurnField: "ok" }],
                toolStats: {
                    ...fullTelemetry.toolStats!,
                    futureToolField: true,
                    byTool: [{ ...fullToolEntry, p95Ms: 1200 }],
                    hotspots: [{ ...fullHotspot, parentCallId: "p-1" }],
                },
                chatrooms: [{ ...fullChatroom, topic: "release" }],
            },
        };
        expect(isAgentInfo(roundTrip(futureAgent))).toBe(true);
        expect(parseNodeMessage(roundTrip({ type: "agent.status", agent: futureAgent })).ok).toBe(true);

        // Invalid serviceTier or telemetry on AgentInfo is rejected.
        expect(isAgentInfo({ ...baseAgent, serviceTier: "turbo" })).toBe(false);
        expect(isAgentInfo({ ...baseAgent, telemetry: { ttftMs: -1 } })).toBe(false);

        // tool_execution_end event with additive durationMs parses cleanly.
        const toolEndEvent: NodeEvent = {
            type: "agent.event",
            agentId: baseAgent.agentId,
            generation: 1,
            seq: 5,
            event: {
                type: "tool_execution_end",
                agentId: baseAgent.agentId,
                toolCallId: "tc-1",
                toolName: "bash",
                isError: false,
                durationMs: 184,
            },
        };
        expect(parseNodeMessage(roundTrip(toolEndEvent))).toEqual({ ok: true, message: toolEndEvent });
    });

    it("validates additive serviceTier on agent.set_service_tier, spawn, and agent.command RPCs", () => {
        // Dedicated agent.set_service_tier RPC.
        const setTierReq: Request<"agent.set_service_tier"> = {
            type: "agent.set_service_tier",
            id: "tier-1",
            agentId: "a1",
            serviceTier: "flex",
        };
        expect(parseClientMessage(roundTrip(setTierReq))).toEqual({ ok: true, message: setTierReq });
        for (const bad of [
            { type: "agent.set_service_tier", id: "tier-2", agentId: "a1" },
            { type: "agent.set_service_tier", id: "tier-2", agentId: "a1", serviceTier: "priority" },
            { type: "agent.set_service_tier", id: "tier-2", serviceTier: "fast" },
            { type: "agent.set_service_tier", id: "tier-2", agentId: "bad id", serviceTier: "fast" },
        ]) {
            expect(parseClientMessage(bad).ok, JSON.stringify(bad)).toBe(false);
        }

        const setTierResult: Results["agent.set_service_tier"] = {
            agent: { ...baseAgent, serviceTier: "flex" },
        };
        const setTierReply = parseNodeMessage(roundTrip({ type: "reply", id: "tier-1", result: setTierResult }));
        expect(setTierReply.ok).toBe(true);

        // Optional serviceTier on agent.spawn & conversation.spawn (omitted remains valid).
        const spawnWithTier: Request<"agent.spawn"> = {
            type: "agent.spawn",
            id: "sp-tier-1",
            cwd: "/work/repo",
            provider: "openai",
            model: "gpt-5",
            serviceTier: "fast",
        };
        expect(parseClientMessage(roundTrip(spawnWithTier))).toEqual({ ok: true, message: spawnWithTier });
        expect(parseClientMessage({ ...spawnWithTier, serviceTier: "turbo" }).ok).toBe(false);

        const convSpawnWithTier: Request<"conversation.spawn"> = {
            type: "conversation.spawn",
            id: "cs-tier-1",
            serviceTier: "flex",
        };
        expect(parseClientMessage(roundTrip(convSpawnWithTier))).toEqual({ ok: true, message: convSpawnWithTier });
        expect(parseClientMessage({ ...convSpawnWithTier, serviceTier: "turbo" }).ok).toBe(false);

        // Optional serviceTier on set_model & new set_service_tier AgentCommand.
        const setModelWithTier: AgentCommand = {
            type: "set_model",
            provider: "openai",
            modelId: "gpt-5",
            serviceTier: "fast",
        };
        expect(parseClientMessage(roundTrip({ type: "agent.command", id: "cmd-m1", agentId: "a1", command: setModelWithTier })).ok).toBe(true);
        expect(parseClientMessage({
            type: "agent.command",
            id: "cmd-m2",
            agentId: "a1",
            command: { type: "set_model", provider: "openai", modelId: "gpt-5", serviceTier: "turbo" },
        }).ok).toBe(false);

        const setTierCmd: AgentCommand = { type: "set_service_tier", serviceTier: "standard" };
        expect(parseClientMessage(roundTrip({ type: "agent.command", id: "cmd-t1", agentId: "a1", command: setTierCmd })).ok).toBe(true);
        expect(parseClientMessage({
            type: "agent.command",
            id: "cmd-t2",
            agentId: "a1",
            command: { type: "set_service_tier", serviceTier: "invalid" },
        }).ok).toBe(false);
    });
});

describe("Phase 4 additive protocol bundle (agent.fast_spawn, agent.prewarm, agent.atomic_config)", () => {
    const roundTrip = <T,>(value: T): unknown => JSON.parse(JSON.stringify(value));

    const baseAgent: AgentInfo = {
        agentId: "a-p4-1",
        sessionId: "sess-p4-1",
        rootSessionId: "sess-p4-1",
        cwd: "/work/repo",
        runState: "idle",
        archived: false,
        pinned: false,
        generation: 1,
        leafId: null,
        pendingRequests: [],
    };

    it("keeps PROTOCOL_VERSION = 1 and advertises agent.fast_spawn, agent.prewarm, and agent.atomic_config", () => {
        expect(PROTOCOL_VERSION).toBe(1);
        expect(PROTOCOL_VERSIONS).toEqual([1]);
        expect(CAPABILITIES).toContain("agent.fast_spawn");
        expect(CAPABILITIES).toContain("agent.prewarm");
        expect(CAPABILITIES).toContain("agent.atomic_config");
    });

    it("validates additive agent.fast_spawn fields on agent.spawn, conversation.spawn, agent.created, and agent.status", () => {
        const initialPrompt: AgentInitialPrompt = {
            message: "Summarize recent changes",
            images: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
        };

        const fastAgentSpawn: Request<"agent.spawn"> = {
            type: "agent.spawn",
            id: "fs-1",
            cwd: "/work/repo",
            name: "Fast Thread",
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            thinking: "high",
            serviceTier: "fast",
            clientNonce: "nonce-1234",
            autoAttach: true,
            selfdrive: true,
            initialPrompt,
            deferHydration: true,
        };
        expect(parseClientMessage(roundTrip(fastAgentSpawn))).toEqual({ ok: true, message: fastAgentSpawn });

        const fastConvSpawn: Request<"conversation.spawn"> = {
            type: "conversation.spawn",
            id: "fs-2",
            name: "Fast Conv",
            conversationTools: { browser: false, mcp: false, memory: true, web: true },
            clientNonce: "conv-nonce-1",
            autoAttach: true,
            initialPrompt: { message: "Hello conversation" },
            deferHydration: true,
        };
        expect(parseClientMessage(roundTrip(fastConvSpawn))).toEqual({ ok: true, message: fastConvSpawn });

        // Unknown selfdrive on conversation.spawn is cleanly stripped (coding agent only).
        const convWithSelfdrive = parseClientMessage({ ...fastConvSpawn, selfdrive: true });
        expect(convWithSelfdrive).toEqual({ ok: true, message: fastConvSpawn });

        // Invalid additive fields are rejected with preserved request id.
        for (const bad of [
            { ...fastAgentSpawn, clientNonce: "../escape" },
            { ...fastAgentSpawn, clientNonce: "" },
            { ...fastAgentSpawn, autoAttach: "yes" },
            { ...fastAgentSpawn, selfdrive: "yes" },
            { ...fastAgentSpawn, deferHydration: 1 },
            { ...fastAgentSpawn, initialPrompt: { message: "" } },
            { ...fastAgentSpawn, initialPrompt: { message: "x".repeat(LIMITS.maxAgentCommandBytes + 1) } },
            {
                ...fastAgentSpawn,
                initialPrompt: {
                    message: "too many images",
                    images: Array.from({ length: LIMITS.maxAgentImages + 1 }, () => ({ type: "image", data: "YQ", mimeType: "image/png" })),
                },
            },
            { ...fastAgentSpawn, initialPrompt: { message: "bad image", images: [{ type: "image", data: "", mimeType: "image/png" }] } },
            { ...fastConvSpawn, clientNonce: "bad space" },
            { ...fastConvSpawn, initialPrompt: { message: "" } },
            { ...fastConvSpawn, deferHydration: "true" },
        ]) {
            expect(parseClientMessage(bad), JSON.stringify(bad)).toMatchObject({ ok: false, reason: "invalid" });
        }

        // Legacy N-1 spawn without additive fields remains valid.
        expect(parseClientMessage({ type: "agent.spawn", id: "leg-1", cwd: "/work/repo" })).toEqual({
            ok: true,
            message: { type: "agent.spawn", id: "leg-1", cwd: "/work/repo" },
        });
        expect(parseClientMessage({ type: "conversation.spawn", id: "leg-2" })).toEqual({
            ok: true,
            message: { type: "conversation.spawn", id: "leg-2" },
        });

        // Results typing & wire reply round-trip.
        const commands: AgentSlashCommand[] = [
            { name: "compact", description: "Compact context", source: "builtin" },
            { name: "selfdrive", description: "Autonomous mode", source: "extension" },
        ];
        const spawnResult: Results["agent.spawn"] = {
            agent: baseAgent,
            clientNonce: "nonce-1234",
            attached: true,
            promptAccepted: true,
            availableCommands: commands,
        };
        const convSpawnResult: Results["conversation.spawn"] = {
            agent: { ...baseAgent, kind: "conversation", conversationTools: { ...DEFAULT_CONVERSATION_TOOLS } },
            clientNonce: "conv-nonce-1",
            attached: true,
            promptAccepted: true,
        };
        expect(parseNodeMessage(roundTrip({ type: "reply", id: "fs-1", result: spawnResult })).ok).toBe(true);
        expect(parseNodeMessage(roundTrip({ type: "reply", id: "fs-2", result: convSpawnResult })).ok).toBe(true);

        // agent.created with optional clientNonce.
        const createdEvt: NodeEvent = { type: "agent.created", agent: baseAgent, clientNonce: "nonce-1234" };
        expect(parseNodeMessage(roundTrip(createdEvt))).toEqual({ ok: true, message: createdEvt });
        expect(parseNodeMessage({ type: "agent.created", agent: baseAgent, clientNonce: "../bad" }).ok).toBe(false);
        expect(parseNodeMessage({ type: "agent.created", agent: baseAgent })).toEqual({
            ok: true,
            message: { type: "agent.created", agent: baseAgent },
        });

        // agent.status with optional availableCommands.
        const statusEvt: NodeEvent = { type: "agent.status", agent: baseAgent, availableCommands: commands };
        expect(parseNodeMessage(roundTrip(statusEvt))).toEqual({ ok: true, message: statusEvt });
        expect(parseNodeMessage({ type: "agent.status", agent: baseAgent, availableCommands: [{ name: "bad name" }] }).ok).toBe(false);
        expect(parseNodeMessage({ type: "agent.status", agent: baseAgent })).toEqual({
            ok: true,
            message: { type: "agent.status", agent: baseAgent },
        });
    });

    it("validates agent.prewarm requests and results", () => {
        const prewarmReq: Request<"agent.prewarm"> = {
            type: "agent.prewarm",
            id: "pw-1",
            agentId: "a-p4-1",
        };
        expect(parseClientMessage(roundTrip(prewarmReq))).toEqual({ ok: true, message: prewarmReq });

        for (const bad of [
            { type: "agent.prewarm", id: "pw-2" },
            { type: "agent.prewarm", id: "pw-2", agentId: "" },
            { type: "agent.prewarm", id: "pw-2", agentId: "../bad" },
            { type: "agent.prewarm", id: "pw-2", agentId: "bad id" },
        ]) {
            expect(parseClientMessage(bad), JSON.stringify(bad)).toMatchObject({ ok: false, reason: "invalid", type: "agent.prewarm", id: "pw-2" });
        }

        const statuses: AgentPrewarmStatus[] = ["already_warm", "hydrating", "skipped_headroom", "skipped_state"];
        for (const status of statuses) {
            const res: Results["agent.prewarm"] = { status, agentId: "a-p4-1" };
            expect(isAgentPrewarmResult(roundTrip(res))).toBe(true);
            expect(parseNodeMessage(roundTrip({ type: "reply", id: "pw-1", result: res })).ok).toBe(true);
        }
        expect(isAgentPrewarmResult({ status: "evicted", agentId: "a-p4-1" })).toBe(false);
        expect(isAgentPrewarmResult({ status: "hydrating", agentId: "bad id" })).toBe(false);
    });

    it("validates agent.atomic_config optional thinking on AgentCommand set_model", () => {
        for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
            const cmd: AgentCommand = {
                type: "set_model",
                provider: "anthropic",
                modelId: "claude-opus-4-6",
                thinking,
                serviceTier: "fast",
            };
            expect(parseClientMessage(roundTrip({ type: "agent.command", id: "ac-1", agentId: "a1", command: cmd }))).toEqual({
                ok: true,
                message: { type: "agent.command", id: "ac-1", agentId: "a1", command: cmd },
            });
        }
        // thinking alone without serviceTier is valid.
        const thinkingOnly: AgentCommand = { type: "set_model", provider: "openai", modelId: "gpt-5", thinking: "high" };
        expect(parseClientMessage(roundTrip({ type: "agent.command", id: "ac-2", agentId: "a1", command: thinkingOnly })).ok).toBe(true);
        // Invalid thinking level is rejected.
        expect(parseClientMessage({
            type: "agent.command",
            id: "ac-3",
            agentId: "a1",
            command: { type: "set_model", provider: "openai", modelId: "gpt-5", thinking: "turbo" },
        })).toEqual({ ok: false, reason: "invalid", type: "agent.command", id: "ac-3" });
    });
});
