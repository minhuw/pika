import { act, render } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeChannel } from "../src/nodes/channel";
import type { TerminalInfo } from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import { type Renderer, RendererTracker } from "../src/nodes/renderer";
import { addTab, createWorkspace, moveTab, splitTab, terminalTab, type Workspace } from "../src/nodes/workspace/model";
import { setupOutcome } from "../src/nodes/workspace/SetupFooter";
import { SlotRegistry } from "../src/nodes/workspace/slots";
import { paneMark, strongestMark } from "../src/nodes/workspace/status";
import { type LayerTerminal, TerminalLayer } from "../src/nodes/workspace/TerminalLayer";
import { type WorkspaceActions, WorkspaceView } from "../src/nodes/workspace/WorkspaceView";
import { DEFAULT_HOME, makeTerminal } from "./support/workspace";

const built = new Map<string, number>(),
	shown = new Map<string, boolean>();
const noop = () => {},
	noopAsync = async () => {},
	stubActions = () => new Proxy({} as WorkspaceActions, { get: () => noop });

vi.mock("../src/nodes/TerminalView", () => ({
	TerminalView: ({ terminal, visible }: { terminal: TerminalInfo; visible?: boolean }) => {
		useEffect(() => {
			built.set(terminal.terminalId, (built.get(terminal.terminalId) ?? 0) + 1);
		}, [terminal.terminalId]);
		shown.set(terminal.terminalId, visible !== false);
		return <div data-stub-terminal={terminal.terminalId} />;
	},
}));

function Page({ ws, registry, terminals }: { ws: Workspace | undefined; registry: SlotRegistry; terminals: string[] }) {
	const infos = terminals.map((id) => makeTerminal(id, { title: "", cwd: "/p", pid: 1, createdAt: 1, argv: ["bash"] }));
	const entries: LayerTerminal[] = infos.map((terminal) => ({
		node: "n1",
		epoch: 1,
		channel: {} as NodeChannel,
		terminal,
		home: DEFAULT_HOME,
	}));
	return (
		<div>
			{ws && (
				<WorkspaceView
					node="n1"
					nodeName="node01"
					home={DEFAULT_HOME}
					ws={ws}
					theme="light"
					diffInline={false}
					terminals={new Map(infos.map((t) => [t.terminalId, t]))}
					editors={new EditorStore()}
					editorSnapshot={{ tabs: [] }}
					editorKeys={[]}
					slots={registry.forNode("n1")}
					actions={stubActions()}
					onDiffInline={noop}
					onLayout={() => registry.layoutChanged()}
				/>
			)}
			<TerminalLayer
				registry={registry}
				terminals={entries}
				theme="light"
				onFocus={noop}
				onKill={noop}
				onOpenFile={noop}
				onSetupAction={noopAsync}
			/>
		</div>
	);
}

beforeEach(() => {
	built.clear();
	shown.clear();
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		const s = this.hasAttribute("data-pane-slot") && this.isConnected ? { width: 400, height: 300 } : { width: 0, height: 0 };
		return { left: 0, top: 0, x: 0, y: 0, right: s.width, bottom: s.height, ...s, toJSON: () => ({}) } as DOMRect;
	});
});

describe("the terminal layer", () => {
	it("builds each terminal once across moves, splits, tab switches, and project switches", async () => {
		const registry = new SlotRegistry();
		let ws = addTab(addTab(createWorkspace("g1"), terminalTab("a", "term:a")), terminalTab("b", "term:b"));
		const view = render(<Page ws={ws} registry={registry} terminals={["a", "b"]} />);
		await act(async () => {});
		expect([built, shown.get("a"), shown.get("b")]).toEqual([
			new Map([
				["a", 1],
				["b", 1],
			]),
			false,
			true,
		]);
		for (const [next, visA, visB] of [
			[(ws = splitTab(ws, "term:b", "g1", "right", "g2")), true, true],
			[(ws = moveTab(ws, "term:a", "g2")), true, false],
			[(ws = moveTab(ws, "term:b", "g2", 0)), undefined, true],
			[createWorkspace("other"), false, false],
			[ws, undefined, true],
		] as [Workspace, boolean | undefined, boolean][]) {
			view.rerender(<Page ws={next} registry={registry} terminals={["a", "b"]} />);
			await act(async () => {});
			if (visA !== undefined) expect(shown.get("a")).toBe(visA);
			expect(shown.get("b")).toBe(visB);
		}
		expect([
			built,
			view.container.querySelectorAll("[data-stub-terminal]").length,
			view.container.querySelector("[data-workspace] [data-stub-terminal]"),
		]).toEqual([
			new Map([
				["a", 1],
				["b", 1],
			]),
			2,
			null,
		]);
	});
});

describe("the renderer tracker", () => {
	it("tracks webgl, hidden suspend/resume, and context-loss fallback to canvas", () => {
		const states: Renderer[] = [];
		const r = new RendererTracker((s) => states.push(s), true);
		expect(r.state).toBe("hidden");
		r.sync(true, "webgl2");
		r.sync(true, "webgl2");
		expect(r.state).toBe("webgl");
		r.sync(false, undefined);
		expect(r.state).toBe("hidden");
		r.sync(true, "webgl2");
		expect(r.state).toBe("webgl");
		// Browser drops WebGL2 context -> Ghostty falls back to Canvas2D under renderer: "auto".
		r.sync(true, "canvas");
		expect(r.state).toBe("context-lost");
		// Hide & re-show while still forced to Canvas2D.
		r.sync(false, undefined);
		r.sync(true, "canvas");
		expect(r.state).toBe("context-lost");
		expect(states).toEqual(["hidden", "webgl", "hidden", "webgl", "context-lost", "hidden", "context-lost"]);
	});
	it("reports no-webgl when WebGL2 is unavailable, webgl-failed when initial mount falls back to canvas, and context-lost on failure event", () => {
		const none = new RendererTracker(noop, false);
		none.sync(true, "canvas");
		const failing = new RendererTracker(noop, true);
		failing.sync(true, "canvas");
		const lost = new RendererTracker(noop, true);
		lost.sync(true, "webgl2");
		lost.failContext();
		expect([none.state, failing.state, lost.state]).toEqual(["no-webgl", "webgl-failed", "context-lost"]);
	});
});

describe("pane marks & setup footer", () => {
	it("pane marks say idle, an error exit, or a plain exit; a tab shows its loudest pane", () => {
		for (const [more, want] of [
			[{}, "idle"],
			[{ exited: { code: 2, signal: null } }, "error"],
			[{ exited: { code: null, signal: "SIGHUP" } }, "exited"],
			[{ exited: { code: 0, signal: null } }, "exited"],
		] as [Partial<TerminalInfo>, string][])
			expect(paneMark(makeTerminal("t", more))).toBe(want);
		expect([strongestMark(["idle", "done", "waiting", "working"]), strongestMark(["idle", "working"])]).toEqual(["waiting", "working"]);
	});
	it("setup footer says a script finished, failed with its code, or was stopped by a signal", () => {
		expect([
			setupOutcome({ code: 0, signal: null }),
			setupOutcome({ code: 127, signal: null }),
			setupOutcome({ code: null, signal: "SIGHUP" }),
		]).toEqual([
			{ mark: "done", text: "Setup finished" },
			{ mark: "error", text: "Setup failed (exit 127)" },
			{ mark: "exited", text: "Setup stopped (SIGHUP)" },
		]);
	});
});
