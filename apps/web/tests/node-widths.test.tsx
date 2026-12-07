import { render } from "@testing-library/react";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { Terminal } from "@xterm/xterm";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeChannel } from "../src/nodes/channel";
import { TERMINAL_OPTIONS, TerminalView } from "../src/nodes/TerminalView";
import { applyWidths, UNICODE_VERSION } from "../src/nodes/widths";
import { DEFAULT_HOME, makeTerminal } from "./support/workspace";

const terminals: Terminal[] = [];
afterEach(() => { while (terminals.length) terminals.pop()!.dispose(); });

async function cursorAfter(text: string, widths = true, cols = 40): Promise<number> {
	const term = new Terminal({ ...TERMINAL_OPTIONS, cols, rows: 3 });
	terminals.push(term);
	if (widths) applyWidths(term);
	await new Promise<void>((resolve) => term.write(text, resolve));
	return term.buffer.active.cursorX;
}

describe("terminal widths", () => {
	const PI_WIDTHS: [string, number][] = [
		["🐝", 2], ["⚡", 2], ["✅", 2], ["🟢", 2], ["⭐", 2], ["⌚", 2],
		["❤", 1], ["❤\uFE0F", 2], ["✔\uFE0F", 2], ["🖥\uFE0F", 2], ["©", 1], ["#\uFE0F\u20E3", 2],
		["👍🏽", 2], ["👨\u200D👩\u200D👧", 2], ["🏳\uFE0F\u200D🌈", 2], ["🧑\u200D💻", 2], ["🇨🇭", 2],
		["中文", 4], ["한", 2], ["ｱ", 1], ["Ａ", 2], ["\uE0B0", 1], ["\u{F0615}", 1], ["▉", 1], ["…", 1], ["e\u0301", 1],
	];
	it("are pi's for emoji, sequences, CJK and Private Use Area icons", async () => expect(await Promise.all(PI_WIDTHS.map(async ([t]) => [t, await cursorAfter(t)]))).toEqual(PI_WIDTHS));
	it("are not pi's without the addon: xterm 6 gives emoji one cell (the control)", async () => expect(await cursorAfter("🐝⚡✅", false)).toBe(3));
	it("right-align pi's footer: the line ends at the right edge", async () => expect(await cursorAfter(`🐝 swarm  \u{F0615} 0×${" ".repeat(40 - 14 - 10)}▉▉▉▉  0.0%`)).toBe(40));
	it("pin the daemon's addon and xterm versions", () => {
		const deps = (p: string) => JSON.parse(readFileSync(p, "utf8")).dependencies as Record<string, string>;
		const web = deps("package.json"), node = deps("../../packages/pika-node/package.json"), yaml = readFileSync("../../pnpm-workspace.yaml", "utf8");
		const ver = (pkg: string, spec: string) => spec !== "catalog:" ? spec : (yaml.match(new RegExp(`^\\s*["']?${pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?:\\s*["']?([^"'\\s]+)["']?`, "m"))?.[1] ?? spec);
		const webAddon = ver("@xterm/addon-unicode-graphemes", web["@xterm/addon-unicode-graphemes"]!);
		expect(webAddon).toBe(ver("@xterm/addon-unicode-graphemes", node["@xterm/addon-unicode-graphemes"]!));
		expect(webAddon).toMatch(/^\d+\.\d+\.\d+$/);
		expect(ver("@xterm/xterm", web["@xterm/xterm"]!)).toBe(ver("@xterm/headless", node["@xterm/headless"]!));
	});
});

describe("TerminalView widths", () => {
	beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); });
	const channel = { request: () => new Promise(() => {}), notify: () => Promise.resolve(), onEvent: () => () => {} } as unknown as NodeChannel;
	it("loads the grapheme widths into its terminal", () => {
		const load = vi.spyOn(Terminal.prototype, "loadAddon");
		const view = render(<TerminalView channel={channel} terminal={makeTerminal("t1", { title: "", cwd: "/p", pid: 1, createdAt: 1, argv: ["pi"] })} theme="dark" home={DEFAULT_HOME} onKill={() => {}} onOpenFile={() => {}} />);
		const idx = load.mock.calls.findIndex(([addon]) => addon instanceof UnicodeGraphemesAddon);
		expect(idx).toBeGreaterThanOrEqual(0);
		expect((load.mock.contexts[idx] as Terminal).unicode.activeVersion).toBe(UNICODE_VERSION);
		view.unmount();
	});
});
