import { type ITerminalOptions, Terminal } from "@gkoreli/ghostty-vt-js";
import { afterEach, describe, expect, it } from "vitest";
import { ensureGhostty } from "../src/nodes/ghostty";
import { DEFERRED_QUERY_OPTIONS, withDeferredQueries } from "../src/nodes/queries";
import { TERMINAL_OPTIONS } from "../src/nodes/TerminalView";

const ST = "\x1b\\";
const ANSWERED: [string, string][] = [
	["DA1 (CSI c)", "\x1b[c"],
	["DA1 (CSI 0 c)", "\x1b[0c"],
	["DA2 (CSI > c)", "\x1b[>c"],
	["DA2 (CSI > 0 c)", "\x1b[>0c"],
	["DA3 (CSI = c)", "\x1b[=c"],
	["DSR status (CSI 5 n)", "\x1b[5n"],
	["CPR (CSI 6 n)", "\x1b[6n"],
	["DEC CPR (CSI ? 6 n)", "\x1b[?6n"],
	["color scheme (CSI ? 996 n)", "\x1b[?996n"],
	["DECRQM ANSI insert (CSI 4 $ p)", "\x1b[4$p"],
	["DECRQM ANSI newline (CSI 20 $ p)", "\x1b[20$p"],
	["DECRQM DEC cursor keys (CSI ? 1 $ p)", "\x1b[?1$p"],
	["DECRQM DEC cursor (CSI ? 25 $ p)", "\x1b[?25$p"],
	["DECRQM DEC bracketed paste (CSI ? 2004 $ p)", "\x1b[?2004$p"],
	["DECRQM DEC alt screen (CSI ? 1049 $ p)", "\x1b[?1049$p"],
	["DECRQM DEC unknown mode (CSI ? 9999 $ p)", "\x1b[?9999$p"],
	["keyboard flags (CSI ? u)", "\x1b[?u"],
	["XTVERSION (CSI > q)", "\x1b[>q"],
	["XTVERSION (CSI > 0 q)", "\x1b[>0q"],
	["window pixels (CSI 14 t)", "\x1b[14t"],
	["cell pixels (CSI 16 t)", "\x1b[16t"],
	["window chars (CSI 18 t)", "\x1b[18t"],
	["DECRQSS SGR (DCS $ q m ST)", `\x1bP$qm${ST}`],
	["DECRQSS margins (DCS $ q r ST)", `\x1bP$qr${ST}`],
	["DECRQSS cursor style (DCS $ q SP q ST)", `\x1bP$q q${ST}`],
	["palette (OSC 4 ; 1 ; ? ST)", `\x1b]4;1;?${ST}`],
	["palette, BEL (OSC 4 ; 255 ; ? BEL)", "\x1b]4;255;?\x07"],
	["foreground (OSC 10 ; ? ST)", `\x1b]10;?${ST}`],
	["background (OSC 11 ; ? ST)", `\x1b]11;?${ST}`],
	["background, BEL (OSC 11 ; ? BEL)", "\x1b]11;?\x07"],
	["cursor colour (OSC 12 ; ? ST)", `\x1b]12;?${ST}`],
	["chained foreground and background (OSC 10 ; ? ; ? ST)", `\x1b]10;?;?${ST}`],
];
const EXTRA_QUERIES: [string, string][] = [
	['DECRQSS conformance (DCS $ q " p ST)', `\x1bP$q"p${ST}`],
	['DECRQSS protection (DCS $ q " q ST)', `\x1bP$q"q${ST}`],
	["DECRQSS unknown (DCS $ q x ST)", `\x1bP$qx${ST}`],
	["window state (CSI 11 t)", "\x1b[11t"],
	["window position (CSI 13 t)", "\x1b[13t"],
	["screen pixels (CSI 15 t)", "\x1b[15t"],
	["screen chars (CSI 19 t)", "\x1b[19t"],
	["icon label (CSI 20 t)", "\x1b[20t"],
	["window title (CSI 21 t)", "\x1b[21t"],
	["XTGETTCAP (DCS + q 544e ST)", `\x1bP+q544e${ST}`],
	["DEC DSR printer (CSI ? 15 n)", "\x1b[?15n"],
];
const ALL = [...ANSWERED, ...EXTRA_QUERIES];
const join = (list: [string, string][], sep = "") => list.map(([, q]) => q).join(sep);

const cleanupList: { term: Terminal; host: HTMLElement }[] = [];
afterEach(() => {
	while (cleanupList.length) {
		const item = cleanupList.pop()!;
		item.term.dispose();
		item.host.remove();
	}
});

async function terminal(defer: boolean, options: ITerminalOptions = {}) {
	const ghostty = await ensureGhostty();
	const base: ITerminalOptions = { ghostty, cols: 80, rows: 24, renderer: "canvas", ...options };
	const term = new Terminal(defer ? withDeferredQueries(base) : { ...base, deferQueries: false, titleReport: true });
	const host = document.createElement("div");
	const sent: string[] = [];
	cleanupList.push({ term, host });
	document.body.append(host);
	term.open(host);
	term.onData((d) => sent.push(d));
	return { term, sent, write: (d: string) => new Promise<void>((r) => term.write(d, r)) };
}

const probe = async (defer: boolean, data: string, opts?: ITerminalOptions) => {
	const t = await terminal(defer, opts);
	await t.write(data);
	return t;
};

describe("browser terminal queries", () => {
	it.each(ANSWERED)("the control answers %s when deferQueries is false", async (_, q) => {
		expect((await probe(false, q)).sent.join("")).not.toBe("");
	});
	it.each(ALL)("silences %s with DEFERRED_QUERY_OPTIONS", async (_, q) => {
		expect((await probe(true, q)).sent).toEqual([]);
	});
	it("answers nothing to every query in one burst, as pi's startup sends them", async () => {
		expect((await probe(true, `before${join(ALL, "text")}after`)).sent).toEqual([]);
		expect((await probe(false, join(ANSWERED))).sent.length).toBeGreaterThanOrEqual(ANSWERED.length);
	});
	it("keeps silencing after a reset, as every attach does before writing the snapshot", async () => {
		const { term, sent, write } = await terminal(true);
		term.reset();
		await write(join(ALL));
		expect(sent).toEqual([]);
	});
	it("also silences all queries with the page's TERMINAL_OPTIONS", async () => {
		const ghostty = await ensureGhostty();
		const term = new Terminal({ ...TERMINAL_OPTIONS, ghostty, cols: 80, rows: 24, renderer: "canvas" });
		const host = document.createElement("div");
		const sent: string[] = [];
		cleanupList.push({ term, host });
		document.body.append(host);
		term.open(host);
		term.onData((d) => sent.push(d));
		await new Promise<void>((r) => term.write(join(ALL), r));
		expect(sent).toEqual([]);
		expect(TERMINAL_OPTIONS).toMatchObject(DEFERRED_QUERY_OPTIONS);
	});
});

describe("state-setting sequences still apply", () => {
	it("keeps modes set through the output stream", async () => {
		const { term } = await probe(true, "\x1b[?2004h\x1b[?1h\x1b[?1000h\x1b[?1006h");
		expect({
			bracketedPaste: term.hasBracketedPaste(),
			applicationCursorKeys: term.getMode(1),
			mouseTracking: term.hasMouseTracking(),
			sgrMouse: term.getMode(1006),
		}).toEqual({ bracketedPaste: true, applicationCursorKeys: true, mouseTracking: true, sgrMouse: true });
	});
	it("keeps title and working-directory sequences (OSC 2, OSC 7) under DEFERRED_QUERY_OPTIONS", async () => {
		const { term, write } = await terminal(true);
		const titles: string[] = [];
		const pwds: string[] = [];
		term.onTitleChange((t) => titles.push(t));
		term.onPwdChange((p) => pwds.push(p));
		await write(`\x1b]2;one${ST}\x1b]7;file://host/srv/app${ST}\x1b]2;two${ST}`);
		expect([titles, pwds]).toEqual([["one", "two"], ["file://host/srv/app"]]);
	});
	it("keeps colour sets, also those next to a query in one OSC", async () => {
		const { term, sent, write } = await probe(true, `\x1b]11;#102030${ST}\x1b]4;2;#405060;3;?${ST}\x1b]10;#708090;?${ST}`);
		await write("");
		expect(sent).toEqual([]);
		term.options.deferQueries = false;
		await write(`\x1b]11;?${ST}\x1b]4;2;?${ST}\x1b]10;?${ST}`);
		expect(sent).toEqual([`\x1b]11;rgb:1010/2020/3030${ST}`, `\x1b]4;2;rgb:4040/5050/6060${ST}`, `\x1b]10;rgb:7070/8080/9090${ST}`]);
	});
});
