import { readFileSync } from "node:fs";
import { Terminal, VtModes } from "@gkoreli/ghostty-vt-js";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeChannel } from "../src/nodes/channel";
import { ensureGhostty } from "../src/nodes/ghostty";
import { TERMINAL_OPTIONS, TerminalView } from "../src/nodes/TerminalView";
import { GRAPHEME_WIDTH_METHOD, UNICODE_VERSION } from "../src/nodes/widths";
import { DEFAULT_HOME, makeTerminal } from "./support/workspace";

const cleanupList: { term: Terminal; host: HTMLElement }[] = [];
afterEach(() => {
	while (cleanupList.length) {
		const item = cleanupList.pop()!;
		item.term.dispose();
		item.host.remove();
	}
});

async function cursorAfter(text: string, graphemeWidthMethod: "unicode" | "legacy" = GRAPHEME_WIDTH_METHOD, cols = 40): Promise<number> {
	const ghostty = await ensureGhostty();
	const term = new Terminal({ ...TERMINAL_OPTIONS, ghostty, cols, rows: 3, graphemeWidthMethod, renderer: "canvas" });
	const host = document.createElement("div");
	document.body.append(host);
	cleanupList.push({ term, host });
	term.open(host);
	await new Promise<void>((resolve) => term.write(text, resolve));
	term.wasmTerm?.update();
	return term.buffer.active.cursorX;
}

describe("terminal widths", () => {
	const PI_WIDTHS: [string, number][] = [
		["🐝", 2],
		["⚡", 2],
		["✅", 2],
		["🟢", 2],
		["⭐", 2],
		["⌚", 2],
		["❤", 1],
		["❤\uFE0F", 2],
		["✔\uFE0F", 2],
		["🖥\uFE0F", 2],
		["©", 1],
		["#\uFE0F\u20E3", 2],
		["👍🏽", 2],
		["👨\u200D👩\u200D👧", 2],
		["🏳\uFE0F\u200D🌈", 2],
		["🧑\u200D💻", 2],
		["🇨🇭", 2],
		["中文", 4],
		["한", 2],
		["ｱ", 1],
		["Ａ", 2],
		["\uE0B0", 1],
		["\u{F0615}", 1],
		["▉", 1],
		["…", 1],
		["e\u0301", 1],
	];
	it("are pi's for emoji, sequences, CJK and Private Use Area icons", async () => {
		expect(await Promise.all(PI_WIDTHS.map(async ([t]) => [t, await cursorAfter(t)]))).toEqual(PI_WIDTHS);
	});
	it("differ under legacy codepoint widths for ZWJ and skin-tone emoji (the control)", async () => {
		expect(await cursorAfter("👨\u200D👩\u200D👧", "legacy")).toBeGreaterThan(2);
		expect(await cursorAfter("👍🏽", "legacy")).toBeGreaterThan(2);
	});
	it("right-align pi's footer: the line ends at the right edge", async () => {
		const ghostty = await ensureGhostty();
		const term = new Terminal({ ...TERMINAL_OPTIONS, ghostty, cols: 40, rows: 3, renderer: "canvas" });
		const host = document.createElement("div");
		document.body.append(host);
		cleanupList.push({ term, host });
		term.open(host);
		await new Promise<void>((resolve) => term.write(`🐝 swarm  \u{F0615} 0×${" ".repeat(40 - 14 - 10)}▉▉▉▉  0.0%`, resolve));
		term.wasmTerm?.update();
		// VT pending-wrap: a full 40-cell row leaves the cursor at column 39 (row 0) with '%' in the rightmost cell,
		// and the very next character wraps onto row 1.
		expect([term.buffer.active.cursorX, term.buffer.active.cursorY, term.buffer.active.getLine(0)?.getCell(39)?.getChars()]).toEqual([
			39,
			0,
			"%",
		]);
		await new Promise<void>((resolve) => term.write("!", resolve));
		term.wasmTerm?.update();
		expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([1, 1]);
	});
	it("pin the daemon's @gkoreli/ghostty-vt-js version across web, node, and workspace catalog", () => {
		const deps = (p: string) => JSON.parse(readFileSync(p, "utf8")).dependencies as Record<string, string>;
		const web = deps("package.json"),
			node = deps("../../packages/pika-node/package.json"),
			yaml = readFileSync("../../pnpm-workspace.yaml", "utf8");
		const ver = (pkg: string, spec: string) =>
			spec !== "catalog:"
				? spec
				: (yaml.match(new RegExp(`^\\s*["']?${pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?:\\s*["']?([^"'\\s]+)["']?`, "m"))?.[1] ??
					spec);
		const webGhostty = ver("@gkoreli/ghostty-vt-js", web["@gkoreli/ghostty-vt-js"]!);
		const nodeGhostty = ver("@gkoreli/ghostty-vt-js", node["@gkoreli/ghostty-vt-js"]!);
		expect(webGhostty).toBe(nodeGhostty);
		expect(webGhostty).toMatch(/^\d+\.\d+\.\d+$/);
		expect(UNICODE_VERSION).toBe("unicode");
	});
});

describe("TerminalView widths", () => {
	const channel = {
		request: () => new Promise(() => {}),
		notify: () => Promise.resolve(),
		onEvent: () => () => {},
	} as unknown as NodeChannel;
	it("configures Ghostty unicode grapheme widths (mode 2027) on its terminal", () => {
		const open = vi.spyOn(Terminal.prototype, "open");
		const view = render(
			<TerminalView
				channel={channel}
				terminal={makeTerminal("t1", { title: "", cwd: "/p", pid: 1, createdAt: 1, argv: ["pi"] })}
				theme="dark"
				home={DEFAULT_HOME}
				onKill={() => {}}
				onOpenFile={() => {}}
			/>,
		);
		expect(open).toHaveBeenCalledTimes(1);
		const instance = open.mock.contexts[0] as Terminal;
		expect(instance.options.graphemeWidthMethod).toBe(GRAPHEME_WIDTH_METHOD);
		expect(instance.getMode(VtModes.GRAPHEME_CLUSTER)).toBe(true);
		view.unmount();
	});
});
