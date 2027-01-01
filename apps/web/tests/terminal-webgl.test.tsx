import { Terminal } from "@gkoreli/ghostty-vt-js";
import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeChannel } from "../src/nodes/channel";
import { searchGround, selectionGround, WORKSPACE_TOKENS } from "../src/nodes/chrome/tokens";
import type { Renderer } from "../src/nodes/renderer";
import { resetWebgl2AvailableCacheForTest, TerminalView, webgl2Available } from "../src/nodes/TerminalView";
import { createCanvas2dStub } from "./setup";
import { DEFAULT_HOME, makeTerminal } from "./support/workspace";

const fakeChannel = () =>
	({
		request: vi.fn((type: string, p: { terminalId: string }) =>
			Promise.resolve(
				type === "term.attach"
					? { terminal: makeTerminal(p.terminalId), snapshot: { data: "", cols: 80, rows: 24, outputSequence: 0 } }
					: {},
			),
		),
		notify: vi.fn(() => Promise.resolve()),
		onEvent: () => () => {},
	}) as unknown as NodeChannel;

function mockWebgl2() {
	const loseContext = vi.fn(),
		getExtension = vi.fn(() => ({ loseContext }));
	let probedCanvas: HTMLCanvasElement | undefined;
	const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
		this: HTMLCanvasElement,
		kind: string,
	) {
		if (kind === "2d") return createCanvas2dStub();
		if (kind !== "webgl2") return null;
		probedCanvas = this;
		return { getExtension } as unknown as WebGL2RenderingContext;
	} as HTMLCanvasElement["getContext"]);
	return { getContext, getExtension, loseContext, getProbedCanvas: () => probedCanvas };
}

beforeEach(() => resetWebgl2AvailableCacheForTest());
afterEach(() => {
	resetWebgl2AvailableCacheForTest();
	vi.restoreAllMocks();
});

describe("webgl2Available", () => {
	it("immediately releases the probe context via WEBGL_lose_context and resets the canvas", () => {
		const { getContext, getExtension, loseContext, getProbedCanvas } = mockWebgl2();
		expect(webgl2Available()).toBe(true);
		expect(getContext).toHaveBeenCalledWith("webgl2");
		expect(getExtension).toHaveBeenCalledWith("WEBGL_lose_context");
		expect([getContext.mock.calls.length, getExtension.mock.calls.length, loseContext.mock.calls.length]).toEqual([1, 1, 1]);
		expect([getProbedCanvas()?.width, getProbedCanvas()?.height]).toEqual([0, 0]);
	});

	it("caches repeated probe calls so getContext('webgl2') is invoked only once", () => {
		const { getContext, loseContext } = mockWebgl2();
		expect([webgl2Available(), webgl2Available(), webgl2Available()]).toEqual([true, true, true]);
		expect([getContext.mock.calls.length, loseContext.mock.calls.length]).toEqual([1, 1]);
	});

	it.each([
		["returns null", () => null],
		[
			"throws",
			() => {
				throw new Error("WebGL disabled");
			},
		],
	])("returns and caches false safely when getContext('webgl2') %s", (_label, impl) => {
		const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(impl);
		expect([webgl2Available(), webgl2Available()]).toEqual([false, false]);
		expect(getContext).toHaveBeenCalledTimes(1);
	});

	it("handles missing or throwing getExtension without failing the probe", () => {
		const getContext = vi
			.spyOn(HTMLCanvasElement.prototype, "getContext")
			.mockReturnValueOnce({} as unknown as WebGL2RenderingContext)
			.mockReturnValueOnce({
				getExtension: () => {
					throw new Error("extension blocked");
				},
			} as unknown as WebGL2RenderingContext);
		expect([webgl2Available(), getContext.mock.calls.length]).toEqual([true, 1]);
		resetWebgl2AvailableCacheForTest();
		expect([webgl2Available(), getContext.mock.calls.length]).toEqual([true, 2]);
	});
});

describe("TerminalView WebGL2 probing", () => {
	it("probes WebGL2 only once across multiple TerminalView mounts and disposes terminals on unmount", async () => {
		const { getContext, getExtension, loseContext } = mockWebgl2();
		const open = vi.spyOn(Terminal.prototype, "open");
		const dispose = vi.spyOn(Terminal.prototype, "dispose");
		const renderersA: Renderer[] = [],
			renderersB: Renderer[] = [];
		const mount = (id: string, out: Renderer[]) =>
			render(
				<TerminalView
					channel={fakeChannel()}
					terminal={makeTerminal(id)}
					theme="dark"
					home={DEFAULT_HOME}
					onKill={() => {}}
					onOpenFile={() => {}}
					onRenderer={(r) => out.push(r)}
				/>,
			);
		const views = [mount("t1", renderersA), mount("t2", renderersB)];
		await waitFor(() => {
			expect(open).toHaveBeenCalledTimes(2);
			expect(renderersA.length).toBeGreaterThan(0);
			expect(renderersB.length).toBeGreaterThan(0);
		});
		expect(getContext.mock.calls.filter(([kind]) => kind === "webgl2")).toHaveLength(1);
		expect(getExtension).toHaveBeenCalledWith("WEBGL_lose_context");
		expect(loseContext).toHaveBeenCalledTimes(1);
		for (const ctx of open.mock.contexts as Terminal[]) expect(ctx.options.renderer).toBe("auto");
		for (const v of views) v.unmount();
		expect(dispose).toHaveBeenCalledTimes(2);
	});

	it("selects canvas renderer and reports no-webgl without re-probing when WebGL2 is unavailable", async () => {
		const open = vi.spyOn(Terminal.prototype, "open");
		const renderers: Renderer[] = [];
		const view = render(
			<TerminalView
				channel={fakeChannel()}
				terminal={makeTerminal("t1")}
				theme="dark"
				home={DEFAULT_HOME}
				onKill={() => {}}
				onOpenFile={() => {}}
				onRenderer={(r) => renderers.push(r)}
			/>,
		);
		await waitFor(() => expect(renderers).toContain("no-webgl"));
		expect((open.mock.contexts[0] as Terminal).options.renderer).toBe("canvas");
		view.unmount();
	});

	it("switches theme dynamically without logging unsupported-theme warnings", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const open = vi.spyOn(Terminal.prototype, "open");
		const channel = fakeChannel();
		const info = makeTerminal("t1");
		const view = render(
			<TerminalView channel={channel} terminal={info} theme="dark" home={DEFAULT_HOME} onKill={() => {}} onOpenFile={() => {}} />,
		);
		await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
		const term = open.mock.contexts[0] as Terminal;
		view.rerender(
			<TerminalView channel={channel} terminal={info} theme="light" home={DEFAULT_HOME} onKill={() => {}} onOpenFile={() => {}} />,
		);
		expect(term.options.theme.background).toBe(WORKSPACE_TOKENS.light.ground);
		expect(term.options.theme).toMatchObject({
			searchBackground: searchGround("light"),
			searchSelectedBackground: selectionGround("light"),
		});
		view.rerender(
			<TerminalView channel={channel} terminal={info} theme="dark" home={DEFAULT_HOME} onKill={() => {}} onOpenFile={() => {}} />,
		);
		expect(term.options.theme.background).toBe(WORKSPACE_TOKENS.dark.ground);
		expect(term.options.theme).toMatchObject({ searchBackground: searchGround("dark"), searchSelectedBackground: selectionGround("dark") });
		expect(open).toHaveBeenCalledTimes(1);
		expect(warn).not.toHaveBeenCalled();
		view.unmount();
	});
});
