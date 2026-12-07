import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { homePath, paneLabel, paneSession } from "../src/nodes/client";
import type { BridgeStatus, PaneView, TerminalInfo } from "../src/nodes/contract";
import { PaneHeading } from "../src/pages/Workspace";
import { DEFAULT_HOME as H, makeTerminal } from "./support/workspace";

const shell = makeTerminal("t1", { title: "", cwd: H, pid: 7, createdAt: 1, argv: [] });
const bridge = (overrides: Partial<BridgeStatus> = {}): BridgeStatus => ({
	state: "idle", activities: [], activityCount: 0, session: { id: "s1", name: "fix the parser", cwd: `${H}/code/pika` },
	model: "magpie/claude-opus-5-5", updatedAt: 1, ...overrides,
});
const pane = (status: Partial<PaneView> & { bridge?: BridgeStatus }, info: Partial<TerminalInfo> = {}): TerminalInfo => ({
	...shell, ...info, status: { state: "idle", bridgeConnected: true, unread: false, ...status },
});

describe("paneLabel", () => {
	it("prefers the pi session's name, then the terminal title, then argv[0], then Shell", () => {
		const titled = { title: "π - pika", argv: ["/bin/bash", "-l"] };
		for (const [term, want] of [
			[pane({ bridge: bridge() }, titled), "fix the parser"],
			[pane({ bridge: bridge({ session: { id: "s1", cwd: H } }) }, titled), "π - pika"],
			[{ ...shell, ...titled }, "π - pika"], [{ ...shell, argv: ["/bin/bash", "-l"] }, "/bin/bash"], [shell, "Shell"],
		] as [TerminalInfo, string][]) expect(paneLabel(term)).toBe(want);
	});
	it("keeps a closed bridge's session name, and cleans it", () => {
		expect(paneLabel(pane({ bridge: bridge(), bridgeConnected: false }, { title: "bash" }))).toBe("fix the parser");
		expect(paneLabel(pane({ bridge: bridge({ session: { id: "s1", name: "\x1b]0;evil\x07\x1b[31m", cwd: H } }) }, { title: "bash" }))).toBe("bash");
	});
});

describe("homePath", () => {
	it("writes the node's home as ~, only on a path boundary", () => {
		for (const [p, h, want] of [["/home/me", "/home/me", "~"], ["/home/me/code/pika", "/home/me", "~/code/pika"], ["/home/merge", "/home/me", "/home/merge"], ["/srv/data", "/home/me", "/srv/data"], ["/etc", "/", "/etc"], ["/home/me", undefined, "/home/me"]] as [string, string | undefined, string][]) expect(homePath(p, h)).toBe(want);
	});
});

describe("paneSession", () => {
	it.each([
		["shows the session's cwd and the model while the bridge is open", true, { name: "fix the parser", cwd: `${H}/code/pika`, model: "magpie/claude-opus-5-5", disconnected: false }],
		["keeps a closed bridge's session, marked disconnected, without its model", false, { name: "fix the parser", cwd: `${H}/code/pika`, disconnected: true }],
	])("%s", (_label, bridgeConnected, want) => expect(paneSession(pane({ bridge: bridge(), bridgeConnected }))).toEqual(want));
	it("falls back to the terminal's cwd, and marks nothing, without a bridge or once the terminal exited", () => {
		expect(paneSession(shell)).toEqual({ cwd: H, disconnected: false });
		expect(paneSession(pane({ program: { state: "idle", app: "pi", at: 1 }, bridgeConnected: false }))).toEqual({ cwd: H, disconnected: false });
		expect(paneSession(pane({ bridge: bridge(), bridgeConnected: false }, { exited: { code: 0, signal: null } })).disconnected).toBe(false);
	});
});

describe("PaneHeading", () => {
	const inspect = (terminal?: TerminalInfo) => {
		const c = render(<PaneHeading node="node01" terminal={terminal} home={H} />).container;
		const q = (a: string) => c.querySelector(`[data-${a}]`);
		return { c, name: q("session-name")?.textContent ?? null, cwd: q("pane-cwd")?.textContent ?? null, tip: q("pane-cwd")?.getAttribute("data-tip") ?? null, model: q("pane-model")?.textContent ?? null, disc: q("bridge-disconnected") !== null };
	};
	it.each([
		["shows the session name, cwd under ~, and the bare model", true, { name: "fix the parser", cwd: "~/code/pika", tip: `${H}/code/pika`, model: "claude-opus-5-5", disc: false }],
		["marks a closed bridge and keeps its session, but not its model", false, { name: "fix the parser", cwd: "~/code/pika", model: null, disc: true }],
	])("%s", (_label, bridgeConnected, want) => {
		expect(inspect(pane({ bridge: bridge(), bridgeConnected }))).toMatchObject(want);
		if (!bridgeConnected) expect(screen.getByText("Bridge disconnected")).toBeTruthy();
	});
	it("is the node and the terminal's cwd for a plain shell, and the node alone without a terminal", () => {
		expect(inspect(shell)).toMatchObject({ name: null, cwd: "~", disc: false });
		expect(inspect().c.textContent).toBe("node01");
	});
});
