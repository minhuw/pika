import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { CursorVisualStyle, VtModes } from "@gkoreli/ghostty-vt-js";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
    buildApprovalResolutionEntryData,
    buildFormattingPromptSection,
    createAskUserExtension,
    createFormattingPromptExtension,
    isConversationToolAllowed,
    normalizeAskUserPayload,
    summarizeAskUserAnswers,
} from "../src/agent-host.ts";
import { Daemon, type Peer } from "../src/daemon.ts";
import { GhosttyHeadless } from "../src/ghostty.ts";
import { ensureDirs } from "../src/paths.ts";
import { LIMITS, utf8Length, type NodeMessage, type Snapshot, type TerminalInfo } from "@pika/protocol/protocol";
import { checkInternals, formatScreenVt, restoreSuffix, serializeScreen } from "../src/snapshot.ts";
import { spawnCommand, spawnEnv } from "../src/spawn.ts";
import { addPending, allowPending, readClients, readPending, removeClient, saveConfig } from "../src/store.ts";
import { chunks } from "../src/terminal.ts";
import { UNICODE_VERSION, applyWidths } from "../src/widths.ts";
import { tempHome, until } from "./support.ts";

const createdScreens: GhosttyHeadless[] = [];
afterEach(() => {
    while (createdScreens.length > 0) createdScreens.pop()!.dispose();
});

function screen(cols = 80, rows = 24, widths = true) {
    const terminal = new GhosttyHeadless({
        cols,
        rows,
        scrollback: 1_000,
        graphemeWidthMethod: widths ? "unicode" : "legacy",
    });
    createdScreens.push(terminal);
    if (widths) applyWidths(terminal);
    checkInternals(terminal);
    const write = (data: string) => terminal.write(data);
    return { terminal, write };
}

/** Visible row text with trailing spaces trimmed. */
function visibleRow(terminal: GhosttyHeadless, y: number): string {
    terminal.vt.update();
    const row = terminal.vt.renderState.getRow(y) ?? [];
    const graphemes = terminal.vt.renderState.getRowGraphemes(y);
    let out = "";
    for (let x = 0; x < row.length; x++) {
        const cell = row[x]!;
        if (cell.width === 0) continue;
        if (cell.graphemeLen > 0) out += graphemes[x] ?? String.fromCodePoint(cell.codepoint);
        else out += cell.codepoint ? String.fromCodePoint(cell.codepoint) : " ";
    }
    return out.trimEnd();
}

/** The state that decides what keys send and how output lands. */
function state(terminal: GhosttyHeadless) {
    terminal.vt.update();
    const cursor = terminal.vt.renderState.cursor;
    return {
        modes: {
            cursorKeys: terminal.getMode(1, false),
            insert: terminal.getMode(4, true),
            origin: terminal.getMode(6, false),
            wraparound: terminal.getMode(7, false),
            cursorBlink: terminal.getMode(12, false),
            cursorVisible: terminal.getMode(25, false),
            reverseWrap: terminal.getMode(45, false),
            applicationKeypad: terminal.getMode(66, false),
            mouseX10: terminal.getMode(9, false),
            mouseNormal: terminal.getMode(1000, false),
            mouseButton: terminal.getMode(1002, false),
            mouseAny: terminal.getMode(1003, false),
            focusEvents: terminal.getMode(1004, false),
            mouseSgr: terminal.getMode(1006, false),
            mouseSgrPixels: terminal.getMode(1016, false),
            bracketedPaste: terminal.getMode(2004, false),
            graphemeCluster: terminal.getMode(VtModes.GRAPHEME_CLUSTER, false),
        },
        kittyKeyboardFlags: terminal.getKittyKeyboardFlags(),
        cursor: {
            x: cursor.x,
            y: cursor.y,
            visible: cursor.visible,
            blinking: cursor.blinking,
            visualStyle: cursor.visualStyle,
            pendingWrap: terminal.isCursorPendingWrap(),
        },
        alternate: terminal.isAlternateScreen(),
        scrollbackRows: terminal.scrollbackRows(),
    };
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

    it("needs the suffix for DECSCUSR cursor shape while the formatter restores modes and scroll regions", () => {
        const source = screen();
        source.write("x\x1b[?1006h\x1b[?25l\x1b[3;20r\x1b[5 q");
        const withoutSuffix = screen();
        withoutSuffix.write(formatScreenVt(source.terminal));
        const before = state(withoutSuffix.terminal);
        expect(before.modes.mouseSgr).toBe(true);
        expect(before.cursor.visible).toBe(false);
        expect(before.cursor.visualStyle).toBe(CursorVisualStyle.BLOCK);
        expect(restoreSuffix(source.terminal)).toBe("\x1b[5 q");

        const withSuffix = screen();
        withSuffix.write(serializeScreen(source.terminal));
        expect(state(withSuffix.terminal)).toEqual(state(source.terminal));
        expect(state(withSuffix.terminal).cursor.visualStyle).toBe(CursorVisualStyle.BAR);
        expect(state(withSuffix.terminal).cursor.blinking).toBe(true);

        // Verify DECSCUSR mapping for default and every explicit shape/blink pair.
        const shapeCases: [string, string][] = [
            ["", ""],
            ["\x1b[0 q", ""],
            ["\x1b[1 q", "\x1b[1 q"],
            ["\x1b[2 q", ""],
            ["\x1b[3 q", "\x1b[3 q"],
            ["\x1b[4 q", "\x1b[4 q"],
            ["\x1b[5 q", "\x1b[5 q"],
            ["\x1b[6 q", "\x1b[6 q"],
        ];
        for (const [input, expected] of shapeCases) {
            const s = screen();
            s.write(input);
            expect(restoreSuffix(s.terminal)).toBe(expected);
        }
    });

    it("round-trips kitty keyboard flags in snapshots and answers CSI ? u", () => {
        const source = screen();
        const replies: string[] = [];
        source.terminal.onData(data => replies.push(data));
        source.write("\x1b[>5u\x1b[?u\x1b[c");
        expect(replies).toEqual(["\x1b[?5u", "\x1b[?62;22c"]);
        expect(source.terminal.getKittyKeyboardFlags()).toBe(5);

        const target = screen();
        const targetReplies: string[] = [];
        target.terminal.onData(data => targetReplies.push(data));
        target.write(serializeScreen(source.terminal));
        expect(target.terminal.getKittyKeyboardFlags()).toBe(5);
        expect(targetReplies).toEqual([]);
        target.write("\x1b[?u");
        expect(targetReplies).toEqual(["\x1b[?5u"]);
    });

    it("answers DA1, CPR, DECRQM, and CSI 18 t queries after write() returns, tracks OSC titles, and refuses CSI 21 t", () => {
        const source = screen(80, 24);
        const events: string[] = [];
        source.terminal.onData(data => events.push(`reply:${data}`));
        source.terminal.onTitle(title => events.push(`title:${title}`));
        source.terminal.write("\x1b]0;my-title\x07\x1b[c\x1b[6n\x1b[?2027$p\x1b[18t\x1b[21t", () => {
            events.push("applied");
        });
        expect(events).toEqual([
            "applied",
            "reply:\x1b[?62;22c",
            "reply:\x1b[1;1R",
            "reply:\x1b[?2027;1$y",
            "reply:\x1b[8;24;80t",
            "title:my-title",
        ]);
        expect(source.terminal.getTitle()).toBe("my-title");
    });

    it("drops scrollback until the snapshot fits 512 KiB and one record", () => {
        const source = screen(200, 50);
        // Alternating RGB runs force per-cell SGR transitions so full scrollback exceeds 512 KiB.
        const pair = "\x1b[38;2;1;2;3m█\x1b[38;2;4;5;6m█";
        const line = `${pair.repeat(95)}\x1b[0m\r\n`;
        for (let i = 0; i < 600; i++) source.write(line);
        source.write("BOTTOM-MARKER\r\n");
        const full = formatScreenVt(source.terminal);
        expect(utf8Length(full)).toBeGreaterThan(LIMITS.maxSnapshotBytes);
        const data = serializeScreen(source.terminal);
        expect(utf8Length(data)).toBeLessThanOrEqual(LIMITS.maxSnapshotBytes);
        expect(utf8Length(JSON.stringify(data))).toBeLessThan(LIMITS.maxRecordBytes);
        const target = screen(200, 50);
        target.write(data);
        expect(visibleRow(target.terminal, 48)).toBe("BOTTOM-MARKER");
    });
});

/** Every cell of the buffer (scrollback + visible rows, characters and width) and the cursor. */
function cells(terminal: GhosttyHeadless): string {
    const rows: string[] = [];
    const sbRows = terminal.scrollbackRows();
    for (let y = 0; y < sbRows; y++) {
        const line = terminal.vt.getScrollbackLine(y) ?? [];
        const row: string[] = [];
        for (let x = 0; x < terminal.cols; x++) {
            const cell = line[x];
            if (!cell) {
                row.push("/1");
                continue;
            }
            const chars =
                cell.width === 0
                    ? ""
                    : cell.grapheme_len > 0
                        ? terminal.vt.getScrollbackGraphemeString(y, x)
                        : cell.codepoint
                            ? String.fromCodePoint(cell.codepoint)
                            : "";
            row.push(`${chars}/${cell.width}`);
        }
        rows.push(row.join(" "));
    }
    terminal.vt.update();
    for (let y = 0; y < terminal.rows; y++) {
        const line = terminal.vt.renderState.getRow(y) ?? [];
        const graphemes = terminal.vt.renderState.getRowGraphemes(y);
        const row: string[] = [];
        for (let x = 0; x < terminal.cols; x++) {
            const cell = line[x];
            if (!cell) {
                row.push("/1");
                continue;
            }
            const chars =
                cell.width === 0
                    ? ""
                    : cell.graphemeLen > 0
                        ? (graphemes[x] ?? String.fromCodePoint(cell.codepoint))
                        : cell.codepoint
                            ? String.fromCodePoint(cell.codepoint)
                            : "";
            row.push(`${chars}/${cell.width}`);
        }
        rows.push(row.join(" "));
    }
    const cursor = terminal.vt.renderState.cursor;
    return `${rows.join("\n")}\ncursor ${cursor.x},${cursor.y}${terminal.isCursorPendingWrap() ? "*" : ""}`;
}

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
            source.terminal.vt.update();
            actual.push([text, source.terminal.vt.renderState.cursor.x]);
        }
        expect(actual).toEqual(PI_WIDTHS);
        expect(UNICODE_VERSION).toBe("unicode");
        expect(screen().terminal.getMode(VtModes.GRAPHEME_CLUSTER)).toBe(true);
    });

    it("are not pi's in legacy mode (mode 2027 off): grapheme clusters split across extra cells", () => {
        const source = screen(40, 3, false);
        expect(source.terminal.getMode(VtModes.GRAPHEME_CLUSTER)).toBe(false);
        source.write("👨\u200D👩\u200D👧");
        source.terminal.vt.update();
        expect(source.terminal.vt.renderState.cursor.x).toBe(6);

        // applyWidths enables mode 2027 as both current and reset default (survives RIS).
        applyWidths(source.terminal);
        source.write("\x1bc👨\u200D👩\u200D👧");
        source.terminal.vt.update();
        expect(source.terminal.getMode(VtModes.GRAPHEME_CLUSTER)).toBe(true);
        expect(source.terminal.vt.renderState.cursor.x).toBe(2);
    });

    it("right-align pi's footer: the line ends at the right edge", () => {
        // pi pads the footer by its own widths: the left part is 14 cells (🐝 2, the icon 1), the right 10.
        const line = `🐝 swarm  \u{F0615} 0×${" ".repeat(40 - 14 - 10)}▉▉▉▉  0.0%`;
        const source = screen(40, 3);
        source.write(line);
        source.terminal.vt.update();
        expect(source.terminal.vt.renderState.cursor.x).toBe(39);
        expect(source.terminal.vt.renderState.cursor.y).toBe(0);
        expect(source.terminal.isCursorPendingWrap()).toBe(true);
        expect(visibleRow(source.terminal, 0)).toBe(line);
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
        live.terminal.vt.update();
        expect(live.terminal.vt.renderState.cursor.x).toBe(5);
    });

    it("resolves ghostty-vt.wasm relative to import.meta.url regardless of process.cwd()", () => {
        const ghosttyUrl = pathToFileURL(new URL("../src/ghostty.ts", import.meta.url).pathname).href;
        const widthsUrl = pathToFileURL(new URL("../src/widths.ts", import.meta.url).pathname).href;
        const out = execFileSync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `const { GhosttyHeadless } = await import(${JSON.stringify(ghosttyUrl)}); const { UNICODE_VERSION, applyWidths } = await import(${JSON.stringify(widthsUrl)}); const s = new GhosttyHeadless({ cols: 40, rows: 3 }); applyWidths(s); s.write("🐝"); s.vt.update(); process.stdout.write(UNICODE_VERSION + ":" + s.vt.renderState.cursor.x); s.dispose();`,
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
        expect(isConversationToolAllowed("ask_user", { browser: false, mcp: false, memory: false, web: false })).toBe(true);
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
});
