import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import type { HeadlessTerminal } from "@gkoreli/ghostty-vt-js/headless";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
    buildApprovalResolutionEntryData,
    buildFormattingPromptSection,
    createAskUserExtension,
    createFormattingPromptExtension,
    normalizeAskUserPayload,
    summarizeAskUserAnswers,
} from "../src/agent-host.ts";
import { Daemon, type Peer } from "../src/daemon.ts";
import { createScreen, PtyScreen } from "../src/ghostty.ts";
import { ensureDirs } from "../src/paths.ts";
import { LIMITS, utf8Length, type NodeMessage, type Snapshot, type TerminalInfo } from "@pika/protocol/protocol";
import { fitsSnapshotLimits, serializeScreen } from "../src/snapshot.ts";
import { spawnCommand, spawnEnv } from "../src/spawn.ts";
import { addPending, allowPending, readClients, readPending, removeClient, saveConfig } from "../src/store.ts";
import { chunks } from "../src/terminal.ts";
import { UNICODE_VERSION } from "../src/widths.ts";
import { tempHome, until } from "./support.ts";

const createdScreens: { dispose(): void }[] = [];
afterEach(() => {
    while (createdScreens.length > 0) createdScreens.pop()!.dispose();
});

function screen(cols = 80, rows = 24, widths = true) {
    const terminal = createScreen(cols, rows, widths ? "unicode" : "legacy");
    createdScreens.push(terminal);
    return { terminal, write: (data: string) => terminal.write(data) };
}

function visibleRow(terminal: HeadlessTerminal, y: number): string {
    return terminal.screen().lines[y]!.text.trimEnd();
}

/** Ask the terminal exactly as a PTY would. Each of the modes must return an explicit answer. */
function query(terminal: HeadlessTerminal, data: string): string[] {
    const replies: string[] = [];
    const sub = terminal.onReply(bytes => replies.push(Buffer.from(bytes).toString()));
    try {
        terminal.write(data);
        return replies;
    } finally {
        sub.dispose();
    }
}

function state(terminal: HeadlessTerminal) {
    const { cursor, buffer, history } = terminal.screen();
    const modes = [1, 4, 6, 7, 12, 25, 45, 66, 9, 1000, 1002, 1003, 1004, 1006, 1016, 2004, 2027];
    const names = modes.map(mode => mode === 4 ? "4" : "?" + mode);
    const reports = query(terminal, names.map(name => "\x1b[" + name + "$p").join("") + "\x1b[?u");
    expect(reports).toHaveLength(names.length + 1);
    names.forEach((name, i) => expect(["\x1b[" + name + ";1$y", "\x1b[" + name + ";2$y"]).toContain(reports[i]));
    expect(reports.at(-1)).toMatch(/^\x1b\[\?\d+u$/);
    return { cursor, buffer, history, reports };
}

function cells(terminal: HeadlessTerminal) {
    return terminal.screen({ scrollback: Infinity }).lines;
}

describe("snapshots", () => {
    const cases = {
        "normal buffer with a scroll region and origin mode": "hello\r\n\x1b[?1h\x1b=\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[?25l\x1b[3;20r\x1b[?6h\x1b[5;7H\x1b[6 q\x1b[?1004h",
        "alternate buffer with SGR-pixel mouse": "main\r\n\x1b[?1049h\x1b[2;3Halt screen\x1b[?1003h\x1b[?1016h\x1b[4 q\x1b[?2004h",
        "defaults": "plain text\r\nsecond line",
    };
    for (const [name, input] of Object.entries(cases)) {
        it(`restores ${name}`, () => {
            const source = screen();
            source.write(input);
            const target = screen();
            target.write(serializeScreen(source.terminal));
            expect(state(target.terminal)).toEqual(state(source.terminal));
            expect(cells(target.terminal)).toEqual(cells(source.terminal));
        });
    }

    it("restores the active DECSTBM scroll region behavior identically", () => {
        const source = screen();
        source.write("top\r\n\x1b[3;20r\x1b[?6h\x1b[18;1HBOTTOM");
        const target = screen();
        target.write(serializeScreen(source.terminal));
        // Scrolling at the bottom of the [3;20] region must keep row 0 ("top") and row 20+ untouched.
        for (const side of [source, target]) side.write("\r\nSCROLLED");
        expect(cells(target.terminal)).toEqual(cells(source.terminal));
        expect(visibleRow(target.terminal, 0)).toBe("top");
        expect(visibleRow(target.terminal, 19)).toBe("SCROLLED");
        expect(visibleRow(target.terminal, 20)).toBe("");
    });

    it("restores cursor shape and blink alongside modes and scroll regions", () => {
        for (const [suffix, shape, blinking] of [
            ["", "block", false], ["\x1b[0 q", "block", false],
            ["\x1b[1 q", "block", true], ["\x1b[2 q", "block", false],
            ["\x1b[3 q", "underline", true], ["\x1b[4 q", "underline", false],
            ["\x1b[5 q", "bar", true], ["\x1b[6 q", "bar", false],
        ] as const) {
            const source = screen(), target = screen();
            source.write("x\x1b[?1006h\x1b[?25l\x1b[3;20r" + suffix);
            target.write(serializeScreen(source.terminal));
            expect(state(target.terminal)).toEqual(state(source.terminal));
            expect(target.terminal.screen().cursor).toMatchObject({ visible: false, shape, blinking });
            expect(query(target.terminal, "\x1b[?1006$p")).toEqual(["\x1b[?1006;1$y"]);
        }
    });

    it("round-trips kitty keyboard flags in snapshots and answers CSI ? u", () => {
        const source = screen(), target = screen();
        expect(query(source.terminal, "\x1b[>5u\x1b[?u\x1b[c")).toEqual(["\x1b[?5u", "\x1b[?62;22c"]);
        expect(query(target.terminal, serializeScreen(source.terminal))).toEqual([]);
        expect(query(target.terminal, "\x1b[?u")).toEqual(["\x1b[?5u"]);
    });

    it("publishes the parsed sequence before replies and titles and refuses CSI 21 t", () => {
        const events: string[] = [];
        const source = new PtyScreen(80, 24, {
            reply: bytes => {
                if (!events.length) {
                    const snapshot = source.snapshot();
                    const receiver = screen();
                    receiver.write(snapshot.data);
                    expect(receiver.terminal.screen().title).toBe("my-title");
                    events.push("applied:" + snapshot.outputSequence);
                }
                events.push("reply:" + Buffer.from(bytes).toString());
            },
            title: title => events.push("title:" + title),
        });
        createdScreens.push(source);
        source.write(1, "\x1b]0;my-title\x07\x1b[c\x1b[6n\x1b[?2027$p\x1b[18t\x1b[21t");
        expect(events).toEqual([
            "applied:1",
            "reply:\x1b[?62;22c",
            "reply:\x1b[1;1R",
            "reply:\x1b[?2027;1$y",
            "reply:\x1b[8;24;80t",
            "title:my-title",
        ]);
        source.write(2, "\x1b[?2048h");
        source.resize(90, 30);
        expect(events.at(-1)).toBe("reply:\x1b[48;30;90;0;0t");
    });

    it("stops replies and titles on disposal during delivery", () => {
        const events: string[] = [];
        const source = new PtyScreen(20, 4, {
            reply: () => { events.push("reply"); source.dispose(); },
            title: () => events.push("title"),
        });
        source.write(1, "\x1b[c\x1b[c\x1b]0;title\x07");
        source.write(2, "\x1b[c");
        expect(events).toEqual(["reply"]);
        expect(source.applied).toBe(1);
        expect(() => source.snapshot()).toThrow("disposed");
        source.dispose();
    });

    it("continues a split SGR without printing its tail as text", () => {
        const live = screen(), target = screen();
        live.write("X\x1b[3");
        target.write(serializeScreen(live.terminal));
        for (const side of [live, target]) side.write("1mY");
        expect(visibleRow(target.terminal, 0)).toBe("XY");
        expect(target.terminal.screen().lines[0]!.spans[1]).toMatchObject({ text: "Y", style: { foreground: 1 } });
        expect(cells(target.terminal)).toEqual(cells(live.terminal));
        expect(query(target.terminal, "\x1b[6n")).toEqual(["\x1b[1;3R"]);
    });

    it("keeps soft wraps through reattach and the next resize", () => {
        const live = screen(10, 3), target = screen(10, 3);
        live.write("1234567890ABC");
        target.write(serializeScreen(live.terminal));
        for (const side of [live, target]) side.terminal.resize(20, 3);
        expect(visibleRow(target.terminal, 0)).toBe("1234567890ABC");
        expect(cells(target.terminal)).toEqual(cells(live.terminal));
        expect(query(target.terminal, "\x1b[6n")).toEqual(["\x1b[1;14R"]);
    });

    it("reserves the JSON envelope even when the visible screen fits the raw limit", () => {
        const source = screen(20, 3);
        source.write("full\r\nscreen\r\nwith quotes \"\\");
        const data = serializeScreen(source.terminal);
        const bytes = utf8Length(JSON.stringify(data));
        expect(fitsSnapshotLimits(data, { maxJsonBytes: bytes + 16, envelopeBytes: 16 })).toBe(true);
        expect(() => serializeScreen(source.terminal, { maxJsonBytes: bytes + 15, envelopeBytes: 16 })).toThrow("visible screen");
    });

    it("matches the exact UTF-8 and JSON costs at both sides of each limit", () => {
        const terminalInfo = { argv: ["🐚", "\"\n"] };
        const overhead = utf8Length(JSON.stringify(terminalInfo)) + 1_024;
        for (const data of ["", "\x00", "\"\\\n", "\x1b".repeat(2_000), "文📁\ud800", "é".repeat(LIMITS.maxSnapshotBytes / 2)]) {
            const cost = utf8Length(JSON.stringify(data)) + overhead;
            expect(fitsSnapshotLimits(data, { terminalInfo, maxJsonBytes: cost })).toBe(true);
            expect(fitsSnapshotLimits(data, { terminalInfo, maxJsonBytes: cost - 1 })).toBe(false);
        }
        expect(fitsSnapshotLimits("é".repeat(LIMITS.maxSnapshotBytes / 2) + "X")).toBe(false);
    });

    it("rejects an oversized visible screen without retrying smaller histories", () => {
        let calls = 0;
        const source = { replay: () => { calls++; return "x".repeat(LIMITS.maxSnapshotBytes + 1); } };
        expect(() => serializeScreen(source)).toThrow("visible screen");
        expect(calls).toBe(1);
    });

    it("drops scrollback until the snapshot fits 512 KiB and one record", () => {
        const source = screen(200, 50);
        // Alternating RGB runs force per-cell SGR transitions so full scrollback exceeds 512 KiB.
        const pair = "\x1b[38;2;1;2;3m█\x1b[38;2;4;5;6m█";
        const line = `${pair.repeat(95)}\x1b[0m\r\n`;
        for (let i = 0; i < 600; i++) source.write(line);
        source.write("BOTTOM-MARKER\r\n");
        const full = source.terminal.replay();
        expect(utf8Length(full)).toBeGreaterThan(LIMITS.maxSnapshotBytes);
        const bounded = source.terminal.replay({ scrollback: 1_000, maxBytes: LIMITS.maxSnapshotBytes });
        expect(utf8Length(bounded)).toBeLessThanOrEqual(LIMITS.maxSnapshotBytes);
        expect(fitsSnapshotLimits(bounded)).toBe(false);
        const data = serializeScreen(source.terminal);
        expect(fitsSnapshotLimits(data)).toBe(true);
        expect(data).toBe(source.terminal.replay({ scrollback: 50 }));
        expect(utf8Length(data)).toBeLessThanOrEqual(LIMITS.maxSnapshotBytes);
        expect(utf8Length(JSON.stringify(data))).toBeLessThan(LIMITS.maxRecordBytes);
        const target = screen(200, 50);
        target.write(data);
        expect(visibleRow(target.terminal, 48)).toBe("BOTTOM-MARKER");
    });
});

describe("widths", () => {
    // pi-tui 1.5.2's `visibleWidth` for each string (RGI emoji 2, VS16 and ZWJ sequences one emoji, East Asian Wide 2).
    const PI_WIDTHS: [string, number][] = [
        ["🐝", 2], ["⚡", 2], ["✅", 2], ["🟢", 2], ["⭐", 2], ["⌚", 2],
        ["❤", 1], ["❤\uFE0F", 2], ["✔\uFE0F", 2], ["🖥\uFE0F", 2], ["©", 1], ["#\uFE0F\u20E3", 2],
        ["👍🏽", 2], ["👨\u200D👩\u200D👧", 2], ["🏳\uFE0F\u200D🌈", 2], ["🧑\u200D💻", 2], ["🇨🇭", 2],
        ["中文", 4], ["한", 2], ["ｱ", 1], ["Ａ", 2], ["\uE0B0", 1], ["\u{F0615}", 1], ["▉", 1], ["…", 1], ["e\u0301", 1],
    ];

    it("are pi's for emoji, sequences, CJK and Private Use Area icons", () => {
        const actual: [string, number][] = [];
        for (const [text] of PI_WIDTHS) {
            const source = screen(40, 3);
            source.write(text);
            actual.push([text, source.terminal.screen().cursor!.x]);
        }
        expect(actual).toEqual(PI_WIDTHS);
        expect(UNICODE_VERSION).toBe("unicode");
        expect(query(screen().terminal, "\x1b[?2027$p")).toEqual(["\x1b[?2027;1$y"]);
    });

    it("are not pi's in legacy mode (mode 2027 off): grapheme clusters split across extra cells", () => {
        const source = screen(40, 3, false);
        expect(query(source.terminal, "\x1b[?2027$p")).toEqual(["\x1b[?2027;2$y"]);
        source.write("👨\u200D👩\u200D👧");
        expect(source.terminal.screen().cursor!.x).toBe(6);

        // A protocol reset must preserve the configured width method.
        const unicode = screen(40, 3);
        unicode.write("\x1b[?2027l\x1bc👨\u200D👩\u200D👧");
        expect(query(unicode.terminal, "\x1b[?2027$p")).toEqual(["\x1b[?2027;1$y"]);
        expect(unicode.terminal.screen().cursor!.x).toBe(2);
    });

    it("right-align pi's footer: the line ends at the right edge", () => {
        // pi pads the footer by its own widths: the left part is 14 cells (🐝 2, the icon 1), the right 10.
        const line = `🐝 swarm  \u{F0615} 0×${" ".repeat(40 - 14 - 10)}▉▉▉▉  0.0%`;
        const source = screen(40, 3);
        source.write(line);
        expect(source.terminal.screen().cursor!.x).toBe(39);
        expect(source.terminal.screen().cursor!.y).toBe(0);
        expect(visibleRow(source.terminal, 0)).toBe(line);
        const target = screen(40, 3);
        target.write(serializeScreen(source.terminal));
        for (const side of [source, target]) {
            side.write("!");
            expect(side.terminal.screen().cursor).toMatchObject({ x: 1, y: 1 });
            expect(visibleRow(side.terminal, 1)).toBe("!");
        }
    });

    it("survive a snapshot: emoji, sequences and CJK restore cell for cell", () => {
        const source = screen(30, 4);
        source.write("🐝 swarm ❤\uFE0F 👨\u200D👩\u200D👧 🇨🇭 中文 e\u0301|\r\n\x1b[1m🧑\u200D💻\x1b[0m ✔\uFE0F #\uFE0F\u20E3 👍🏽 end");
        const target = screen(30, 4);
        target.write(serializeScreen(source.terminal));
        expect(cells(target.terminal)).toEqual(cells(source.terminal));
        expect(state(target.terminal)).toEqual(state(source.terminal));
    });

    it("join a sequence a snapshot cut in two, as the live screen does", () => {
        const live = screen(30, 3);
        live.write("x👨");
        const target = screen(30, 3);
        target.write(serializeScreen(live.terminal));
        for (const side of [live, target]) side.write("\u200D👩 y");
        expect(cells(target.terminal)).toEqual(cells(live.terminal));
        expect(live.terminal.screen().cursor!.x).toBe(5);
    });

    it("resolves ghostty-vt.wasm relative to import.meta.url regardless of process.cwd()", () => {
        const ghosttyUrl = pathToFileURL(new URL("../src/ghostty.ts", import.meta.url).pathname).href;
        const widthsUrl = pathToFileURL(new URL("../src/widths.ts", import.meta.url).pathname).href;
        const out = execFileSync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `const { createScreen } = await import(${JSON.stringify(ghosttyUrl)}); const { UNICODE_VERSION } = await import(${JSON.stringify(widthsUrl)}); const s = createScreen(40, 3); s.write("🐝"); process.stdout.write(UNICODE_VERSION + ":" + s.screen().cursor.x); s.dispose();`,
            ],
            { cwd: tmpdir(), encoding: "utf8" },
        );
        expect(out).toBe(`${UNICODE_VERSION}:2`);
    });
});

describe("output chunks", () => {
    it("cut at the byte limit without splitting characters", () => {
        const text = `${"a".repeat(5)}😀é${"b".repeat(3)}`;
        const pieces = chunks(text, 6);
        expect(pieces.join("")).toBe(text);
        for (const piece of pieces) expect(utf8Length(piece)).toBeLessThanOrEqual(6);
        expect(pieces.some(piece => piece.includes("😀"))).toBe(true);
        expect(chunks("x".repeat(100), 64)).toHaveLength(2);
    });
});

describe("spawning", () => {
    const account = { home: "/home/u", user: "u", shell: "/bin/bash" };
    it("builds a clean environment and refuses reserved names", () => {
        const env = spawnEnv({ account, env: { EDITOR: "vi" }, lang: undefined });
        expect(env).toEqual({
            HOME: "/home/u", USER: "u", LOGNAME: "u", SHELL: "/bin/bash", PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C.UTF-8",
            TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "pika-node", EDITOR: "vi",
        });
        for (const name of ["PIKA_NODE_X", "__ETC_PROFILE_NIX_SOURCED"]) {
            expect(() => spawnEnv({ account, env: { [name]: "1" } })).toThrow(name);
        }
    });

    it("runs argv through the login shell", () => {
        expect(spawnCommand("/bin/zsh")).toEqual({ file: "/bin/zsh", args: ["-l"] });
        expect(spawnCommand("/bin/bash", ["pi", "--resume"])).toEqual({ file: "/bin/bash", args: ["-l", "-c", 'exec "$@"', "pika-node", "pi", "--resume"] });
        expect(spawnCommand("/usr/bin/fish", ["pi"])).toEqual({ file: "/usr/bin/fish", args: ["-l", "-c", "exec $argv[2..]", "pika-node", "pi"] });
        expect(spawnCommand("/usr/bin/nu", ["pi"]).file).toBe("/bin/sh");
    });
});

describe("enrolment files", () => {
    const home = tempHome();
    afterAll(() => home.cleanup());
    it("allows exactly one matching pending client, keeps 16, and expires entries", () => {
        ensureDirs(home);
        const now = Date.now();
        const fp = (i: number) => (i % 16).toString(16).repeat(30) + String(i).padStart(34, "0");
        for (let i = 0; i < 18; i++) addPending(home, { fingerprint: fp(i), publicKey: "k", label: `c${i}`, at: now + i });
        // The oldest two went first.
        expect(readPending(home, now + 20).map(row => row.label)).toEqual([...Array(16).keys()].map(i => `c${i + 2}`));
        addPending(home, { fingerprint: "f".repeat(30) + "1".repeat(34), publicKey: "k", label: "twin", at: now + 19 });
        expect(() => allowPending(home, "f".repeat(30), now + 20)).toThrow(/more than one/);
        expect(() => allowPending(home, "f".repeat(19), now + 20)).toThrow(/at least 20/);
        expect(() => allowPending(home, "e".repeat(29) + "1", now + 20)).toThrow(/no pending/);
        const key = allowPending(home, `${"f".repeat(30)}1`, now + 20);
        expect(key.label).toBe("twin");
        expect(readClients(home).clients.map(row => row.fingerprint)).toEqual([key.fingerprint]);
        expect(readPending(home, now + 20)).toHaveLength(15);
        expect(readPending(home, now + 10 * 60_000 + 100)).toHaveLength(0);
        expect(removeClient(home, "f".repeat(24)).fingerprint).toBe(key.fingerprint);
        expect(readClients(home).clients).toEqual([]);
    });
});

describe("backpressure", () => {
    const home = tempHome();
    ensureDirs(home);
    // A root of its own, so the daemon's checkout scan stays out of the real home.
    saveConfig(home, { version: 1, roots: [home.home] });
    const daemon = new Daemon({ paths: home });
    afterAll(async () => {
        await daemon.shutdown();
        home.cleanup();
    });

    class FakePeer implements Peer {
        messages: NodeMessage[] = [];
        stuck = 0;
        closed = false;
        readonly name: string;
        constructor(name: string) { this.name = name; }
        send(message: NodeMessage): void { this.messages.push(message); }
        buffered(): number { return this.stuck; }
        reply<T>(id: string): T | undefined {
            const reply = this.messages.find(m => m.type === "reply" && m.id === id) as { result?: T } | undefined;
            return reply?.result;
        }
        outputs(terminalId: string) { return this.messages.filter(m => m.type === "term.output" && m.terminalId === terminalId) as { seq: number; data: string }[]; }
    }

    it("resyncs a stuck client with a snapshot while a fast one gets every chunk, without pausing the PTY", async () => {
        const fast = new FakePeer("fast");
        const slow = new FakePeer("slow");
        daemon.addPeer(fast);
        daemon.addPeer(slow);
        // 4 MiB of output after a moment, then a marker.
        const script = "setTimeout(() => { const line = 'x'.repeat(1023) + '\\n'; for (let i = 0; i < 4096; i++) process.stdout.write(line); process.stdout.write('END-OF-FLOOD\\n'); setTimeout(() => {}, 60000); }, 500)";
        daemon.handle(fast, { type: "term.create", id: "c", cols: 120, rows: 30, argv: [process.execPath, "-e", script] });
        await until(() => fast.reply<{ terminal: TerminalInfo }>("c") !== undefined, 10_000, "created");
        const id = fast.reply<{ terminal: TerminalInfo }>("c")!.terminal.terminalId;
        daemon.handle(fast, { type: "term.attach", id: "a1", terminalId: id });
        daemon.handle(slow, { type: "term.attach", id: "a2", terminalId: id });
        await until(() => slow.reply("a2") !== undefined && fast.reply("a1") !== undefined, 10_000, "attached");
        slow.stuck = 8 * 1024 * 1024;

        await until(() => fast.outputs(id).some(m => m.data.includes("END-OF-FLOOD")), 30_000, "flood at the fast client");
        const fastSeqs = fast.outputs(id).map(m => m.seq);
        const start = fast.reply<{ snapshot: Snapshot }>("a1")!.snapshot.outputSequence;
        expect(fastSeqs).toEqual(fastSeqs.map((_, i) => start + 1 + i));
        // The stuck client got nothing past its transport limit and no snapshot yet.
        expect(slow.outputs(id).length).toBe(0);
        expect(slow.messages.some(m => m.type === "term.snapshot")).toBe(false);

        slow.stuck = 0;
        await until(() => slow.messages.some(m => m.type === "term.snapshot"), 10_000, "resync snapshot");
        const resync = slow.messages.find(m => m.type === "term.snapshot") as { snapshot: Snapshot };
        expect(resync.snapshot.data).toContain("END-OF-FLOOD");
        expect(resync.snapshot.outputSequence).toBeGreaterThan(start);
        // Streaming resumes right after the snapshot.
        daemon.handle(fast, { type: "term.input", terminalId: id, data: "after\r" });
        await until(() => slow.outputs(id).length > 0, 10_000, "output after resync");
        expect(slow.outputs(id)[0]!.seq).toBe(resync.snapshot.outputSequence + 1);
        daemon.handle(fast, { type: "term.kill", id: "k", terminalId: id, signal: "SIGKILL" });
    }, 60_000);
});

describe("formatting prompt section", () => {
    it("pins static inline-code and file:// link formatting rules on before_agent_start", () => {
        const handlers: Record<string, (event: { systemPromptOptions?: { sections?: Record<string, string> } }) => void> = {};
        const fakePi = {
            on: (name: string, fn: (event: { systemPromptOptions?: { sections?: Record<string, string> } }) => void) => {
                handlers[name] = fn;
            },
        };
        createFormattingPromptExtension({ includeFileLinks: true })(fakePi as never);
        const first: { systemPromptOptions: { sections: Record<string, string> } } = { systemPromptOptions: { sections: {} } };
        const second: { systemPromptOptions: { sections: Record<string, string> } } = { systemPromptOptions: { sections: {} } };
        handlers.before_agent_start!(first);
        handlers.before_agent_start!(second);
        expect(first.systemPromptOptions.sections.formatting).toBe(buildFormattingPromptSection({ includeFileLinks: true }));
        expect(second.systemPromptOptions.sections.formatting).toBe(first.systemPromptOptions.sections.formatting);
        expect(first.systemPromptOptions.sections.formatting).toContain("inline backticks");
        expect(first.systemPromptOptions.sections.formatting).toContain("file://");

        const convSection = buildFormattingPromptSection({ includeFileLinks: false });
        expect(convSection).toContain("inline backticks");
        expect(convSection).not.toContain("file://");
    });
});

describe("ask_user interactive UI tool", () => {
    it("normalizes payloads with auto-IDs, inferred kinds, and bounds while allowing conversations", () => {
        const normalized = normalizeAskUserPayload({
            title: "Architecture choices",
            questions: [
                {
                    header: "Storage",
                    prompt: "Which storage backend should we use?",
                    options: [
                        { label: "SQLite", recommended: true, badge: "Zero deps" },
                        { label: "Postgres", description: "Hosted cluster" },
                    ],
                },
                { prompt: "Any extra constraints?" },
            ],
        });
        expect(normalized).not.toBeNull();
        expect(normalized?.questions).toHaveLength(2);
        expect(normalized?.questions[0]).toMatchObject({
            id: "q1",
            kind: "single",
            allowOther: true,
            options: [
                { id: "opt1", label: "SQLite", recommended: true, badge: "Zero deps" },
                { id: "opt2", label: "Postgres", description: "Hosted cluster" },
            ],
        });
        expect(normalized?.questions[1]).toMatchObject({ id: "q2", kind: "text" });
    });

    it("executes via structuredUi bridge, summarizes answers for persisted resolutions, and degrades cleanly without UI", async () => {
        const calls: Array<{ kind: string; payload: unknown }> = [];
        let registered: { execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown> }> } | undefined;
        const fakePi = {
            registerTool: (def: typeof registered) => {
                registered = def;
            },
        };
        const fakeHost = {
            structuredUi: {
                request: async (kind: string, payload: unknown) => {
                    calls.push({ kind, payload });
                    return {
                        answers: [
                            { questionId: "storage", selected: ["sqlite"] },
                            { questionId: "notes", otherText: "Keep WAL mode" },
                        ],
                        note: "Proceed immediately",
                    };
                },
            },
        };
        createAskUserExtension(fakeHost as never)(fakePi as never);
        expect(registered).toBeDefined();

        const result = await registered!.execute("tc-ask-1", {
            title: "Design decisions",
            questions: [
                {
                    id: "storage",
                    header: "Storage",
                    prompt: "Choose backend",
                    options: [{ id: "sqlite", label: "SQLite", recommended: true }, { id: "pg", label: "Postgres" }],
                },
                { id: "notes", header: "Notes", prompt: "Any notes?", kind: "text" },
            ],
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]?.kind).toBe("ask_user");
        expect(result.content[0]?.text).toContain("SQLite [sqlite]");
        expect(result.content[0]?.text).toContain("Custom: Keep WAL mode");
        expect(result.content[0]?.text).toContain("Note: Proceed immediately");
        expect(result.details?.status).toBe("answered");

        const payload = normalizeAskUserPayload(calls[0]!.payload)!;
        expect(summarizeAskUserAnswers(payload, [
            { questionId: "storage", selected: ["sqlite"] },
            { questionId: "notes", otherText: "Keep WAL mode" },
        ])).toBe("Storage: SQLite · Notes: Keep WAL mode");

        const persisted = buildApprovalResolutionEntryData(
            { id: "ui-1", method: "ask_user", title: "Design decisions", payload, createdAt: 1000 },
            {
                answers: [
                    { questionId: "storage", selected: ["sqlite"] },
                    { questionId: "notes", otherText: "Keep WAL mode" },
                ],
                note: "Proceed immediately",
            },
            2000,
        );
        expect(persisted.outcome).toMatchObject({
            tone: "positive",
            decisionLabel: "Answered",
            summary: "Storage: SQLite · Notes: Keep WAL mode",
            note: "Proceed immediately",
        });

        // Graceful fallback when structuredUi is unavailable (non-interactive / headless).
        let headlessTool: typeof registered;
        createAskUserExtension({} as never)({ registerTool: (def: typeof registered) => { headlessTool = def; } } as never);
        const fallback = await headlessTool!.execute("tc-ask-2", { questions: [{ prompt: "Which branch?" }] });
        expect(fallback.content[0]?.text).toContain("unavailable");
        expect(fallback.details?.status).toBe("unavailable");
    });

    it("gives a Bot-controlled Agent the bot_ask-shaped schema and limits, maps to single questions, and refuses old human-shaped args", async () => {
        const calls: Array<{ kind: string; payload: unknown }> = [];
        let registered:
            | {
                  description?: string;
                  parameters?: { properties?: Record<string, unknown>; required?: string[] };
                  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown>; isError?: boolean }>;
              }
            | undefined;
        const fakePi = { registerTool: (def: typeof registered) => { registered = def; } };
        const fakeHost = {
            structuredUi: {
                request: async (kind: string, payload: unknown) => {
                    calls.push({ kind, payload });
                    return { answers: [{ questionId: "q1", selected: ["opt1"] }] };
                },
            },
        };
        createAskUserExtension(fakeHost as never, { botControlled: true })(fakePi as never);
        expect(registered?.description).toContain(
            "The call waits for the answer, from the Bot or the owner. Ask only if you cannot go on.",
        );
        expect(registered?.parameters?.required).toEqual(["questions"]);
        const questionSchema = (registered?.parameters?.properties?.questions ?? {}) as {
            minItems?: number;
            maxItems?: number;
            items?: { properties?: Record<string, unknown>; required?: string[] };
        };
        expect(questionSchema.minItems).toBe(1);
        expect(questionSchema.maxItems).toBe(3);
        expect(questionSchema.items?.required).toEqual(["question", "options"]);
        expect(questionSchema.items?.properties).toHaveProperty("question");
        expect(questionSchema.items?.properties).not.toHaveProperty("prompt");
        const questionProps = questionSchema.items?.properties as {
            question?: { maxLength?: number; description?: string };
            options?: {
                minItems?: number;
                maxItems?: number;
                items?: {
                    properties?: Record<string, { maxLength?: number; description?: string }>;
                };
            };
        };
        expect(questionProps.question?.maxLength).toBe(1_000);
        expect(questionProps.options?.minItems).toBe(2);
        expect(questionProps.options?.maxItems).toBe(4);
        expect(questionProps.options?.items?.properties?.label?.maxLength).toBe(80);
        expect(questionProps.options?.items?.properties?.detail?.maxLength).toBe(160);
        expect(registered?.description).toContain("1000 characters");
        expect(registered?.description).toContain("80 characters");
        expect(registered?.description).toContain("160 characters");

        const valid = await registered!.execute("tc-bot-1", {
            questions: [
                {
                    question: "Which branch?",
                    options: [{ label: "main", detail: "only main" }, { label: "feature" }],
                },
            ],
        });
        expect(valid.isError).not.toBe(true);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.kind).toBe("ask_user");
        expect(calls[0]?.payload).toEqual({
            questions: [
                {
                    id: "q1",
                    prompt: "Which branch?",
                    kind: "single",
                    allowOther: true,
                    required: true,
                    options: [
                        { id: "opt1", label: "main", description: "only main" },
                        { id: "opt2", label: "feature" },
                    ],
                },
            ],
        });

        const invalidPayloads: Array<[unknown, string]> = [
            // Old human-shaped args: `prompt` instead of `question`.
            [
                { questions: [{ prompt: "Which branch?", options: [{ label: "main" }, { label: "feature" }] }] },
                "questions[0].question is required.",
            ],
            // Over the bot_ask limits.
            [
                { questions: [{ question: "q".repeat(1_001), options: [{ label: "a" }, { label: "b" }] }] },
                "questions[0].question is 1001 characters; the limit is 1000.",
            ],
            [
                { questions: [{ question: "Which?", options: [{ label: "l".repeat(81) }, { label: "b" }] }] },
                "questions[0].options[0].label is 81 characters; the limit is 80.",
            ],
            [
                { questions: [{ question: "Which?", options: [{ label: "a", detail: "d".repeat(161) }, { label: "b" }] }] },
                "questions[0].options[0].detail is 161 characters; the limit is 160.",
            ],
            [
                {
                    questions: [
                        {
                            question: "Which?",
                            options: [{ label: "a" }, { label: "b" }, { label: "c", detail: "d".repeat(212) }],
                        },
                    ],
                },
                "questions[0].options[2].detail is 212 characters; the limit is 160.",
            ],
            // Duplicate label within one question.
            [
                { questions: [{ question: "Which?", options: [{ label: "main" }, { label: "main" }] }] },
                "questions[0].options[1].label is the same as questions[0].options[0].label; labels must differ.",
            ],
            // Wrong number of questions or options.
            [
                {
                    questions: Array.from({ length: 4 }, () => ({
                        question: "Which?",
                        options: [{ label: "a" }, { label: "b" }],
                    })),
                },
                "questions is 4 entries; the limit is 3.",
            ],
            [{ questions: [] }, "questions is 0 entries; the minimum is 1."],
            [
                { questions: [{ question: "Which?", options: [{ label: "a" }] }] },
                "questions[0].options is 1 entries; the minimum is 2.",
            ],
            [
                {
                    questions: [
                        {
                            question: "Which?",
                            options: [{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }, { label: "e" }],
                        },
                    ],
                },
                "questions[0].options is 5 entries; the limit is 4.",
            ],
        ];
        for (const [payload, message] of invalidPayloads) {
            const res = await registered!.execute("tc-bot-bad", payload);
            expect(res.isError).toBe(true);
            expect(res.content[0]?.text).toBe(`Invalid ask_user parameters: ${message}`);
        }
        expect(calls).toHaveLength(1);
    });
});
