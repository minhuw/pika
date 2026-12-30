import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	captureElementRegionDataUrl,
	FULL_FRAME_RECT,
	normalizeClientPoint,
	normalizeDragRect,
	VisualPinOverlay,
} from "../src/nodes/panes/VisualPinOverlay";
import { type BrowserConsoleError, BrowserModeSidebar, type BrowserPinnedElement } from "../src/nodes/workspace/BrowserModeSidebar";
import {
	DesktopModeSidebar,
	type DesktopSidebarDisplay,
	type DesktopSidebarNode,
	type DesktopSidebarSnapshot,
} from "../src/nodes/workspace/DesktopModeSidebar";

const FORBIDDEN_GLYPHS = /[⚡🛡💬⚠⊕⊞◔×✦🌐🖥🖼📄✎]/u;
const BOUNDS = { left: 100, top: 50, width: 400, height: 200 };
const q = <T extends Element = HTMLElement>(root: ParentNode, sel: string) => root.querySelector<T>(sel)!;
const has = (actual: string | null | undefined, ...parts: string[]) => {
	for (const p of parts) expect(actual).toContain(p);
};
const ptr = (el: Element, type: "pointerDown" | "pointerMove" | "pointerUp", pointerId: number, clientX: number, clientY: number) =>
	fireEvent[type](el, { pointerId, ...(type !== "pointerMove" ? { button: 0 } : {}), clientX, clientY });
const mockRect = (el: Element, rect: typeof BOUNDS) =>
	vi
		.spyOn(el, "getBoundingClientRect")
		.mockReturnValue({
			x: rect.left,
			y: rect.top,
			...rect,
			right: rect.left + rect.width,
			bottom: rect.top + rect.height,
			toJSON: () => rect,
		} as DOMRect);

/** The frame draws the drag region and the button that hides the sidebar, so a view's list only names itself. */
function assertHeader(root: ParentNode, heading: string) {
	const header = q(root, "[data-rail-header]");
	has(header.className, "h-7");
	expect([
		header.querySelector("[data-sidebar-heading]")?.textContent,
		root.querySelector("[data-toggle-rail]"),
		root.querySelector("[data-electron-drag]"),
	]).toEqual([heading, null, null]);
}

function assertCleanHeadings(root: ParentNode, expected: string[]) {
	const headings = [...root.querySelectorAll("h3")];
	expect(headings.map((h) => h.textContent)).toEqual(expected);
	for (const h of headings) expect(h.className).not.toContain("uppercase");
	expect(root.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);
}

function assertSelectAndRemove(
	row: Element,
	removeBtn: Element,
	onSelect: ReturnType<typeof vi.fn>,
	selectArg: unknown,
	onRemove: ReturnType<typeof vi.fn>,
	removeArg: string,
) {
	fireEvent.click(row);
	expect(onSelect).toHaveBeenCalledTimes(1);
	expect(onSelect).toHaveBeenCalledWith(selectArg);
	fireEvent.click(removeBtn);
	expect(onRemove).toHaveBeenCalledWith(removeArg);
	expect(onSelect).toHaveBeenCalledTimes(1);
}

function mountRegion(rect: typeof BOUNDS) {
	const [onSelectRegion, onCancel] = [vi.fn(), vi.fn()];
	const view = render(<VisualPinOverlay active mode="region" onSelectRegion={onSelectRegion} onCancel={onCancel} />);
	const overlay = q(view.container, '[data-visual-pin-overlay="region"]');
	mockRect(overlay, rect);
	return { ...view, overlay, onSelectRegion, onCancel };
}

afterEach(() => cleanup());

describe("BrowserModeSidebar", () => {
	it("names itself and leaves the drag region and the hide button to the frame", () => {
		const { container } = render(<BrowserModeSidebar />);
		const sidebar = q(container, "[data-browser-sidebar]");
		expect(sidebar).not.toBeNull();
		assertHeader(sidebar, "Browser");
		expect([sidebar.querySelector("[data-browser-pages-empty]"), sidebar.querySelector("[data-browser-pins-empty]")]).not.toContain(null);
		expect(sidebar.querySelector("[data-browser-console-section]")).toBeNull();
		expect(sidebar.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);
	});

	it("renders Pages, Pinned elements, and Console errors with flat .ws-nav-row styling and full interactions", () => {
		const [onNavigate, onSelectPin, onRemovePin, onAskError] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
		const pins: BrowserPinnedElement[] = [
			{ id: "pin-1", selector: "button.submit-btn", text: "Sign in" },
			{ id: "pin-2", selector: "#email-input" },
		];
		const errors: BrowserConsoleError[] = [
			{ id: "err-1", message: "TypeError: Cannot read properties of undefined", source: "login.tsx", line: 42 },
			{ id: "err-2", message: "Failed to load resource: 500", source: "/api/session" },
		];
		const { container } = render(
			<BrowserModeSidebar
				activeUrl="http://localhost:5173/login"
				activeTitle="Login"
				pinnedElements={pins}
				consoleErrors={errors}
				recentPages={[
					"http://localhost:5173/login",
					{ url: "http://localhost:5173/dashboard", title: "Dashboard" },
					"https://docs.example.com/",
				]}
				{...{ onNavigate, onSelectPin, onRemovePin, onAskError }}
			/>,
		);
		const sidebar = q(container, "[data-browser-sidebar]");
		assertCleanHeadings(sidebar, ["Pages", "Pinned elements", "Console"]);

		const pageRows = sidebar.querySelectorAll<HTMLButtonElement>("[data-browser-page-row]");
		expect([pageRows.length, pageRows[0]!.dataset.active, pageRows[0]!.getAttribute("aria-current"), pageRows[2]!.textContent]).toEqual([
			3,
			"true",
			"page",
			"docs.example.com",
		]);
		has(pageRows[0]!.className, "ws-nav-row");
		has(pageRows[0]!.textContent, "Login", "localhost:5173/login");
		fireEvent.click(pageRows[1]!);
		expect(onNavigate).toHaveBeenCalledWith("http://localhost:5173/dashboard");

		const pinRow = q<HTMLButtonElement>(sidebar, '[data-browser-pin-row="pin-1"]');
		has(pinRow.className, "ws-nav-row");
		has(pinRow.textContent, "button.submit-btn", "Sign in");
		assertSelectAndRemove(pinRow, q(sidebar, '[data-browser-pin-remove="pin-1"]'), onSelectPin, pins[0], onRemovePin, "pin-1");

		expect(sidebar.querySelector("[data-browser-console-section]")).not.toBeNull();
		const errRow = q<HTMLButtonElement>(sidebar, '[data-browser-console-row="err-1"]');
		has(errRow.textContent, "TypeError: Cannot read properties of undefined", "login.tsx:42");
		fireEvent.click(errRow);
		expect(onAskError).toHaveBeenCalledWith(errors[0]);
	});

	it("prepends standalone activeUrl when it is not yet present in recentPages", () => {
		const { container } = render(<BrowserModeSidebar activeUrl="https://pika.local/settings" recentPages={["https://pika.local/home"]} />);
		expect(
			[...container.querySelectorAll<HTMLButtonElement>("[data-browser-page-row]")].map((r) => [
				r.dataset.browserPageRow,
				r.dataset.active,
			]),
		).toEqual([
			["https://pika.local/settings", "true"],
			["https://pika.local/home", undefined],
		]);
	});
});

describe("DesktopModeSidebar", () => {
	const baseNow = 1_700_000_000_000;
	const nodes: DesktopSidebarNode[] = [
		{ id: "n-mini", name: "mac-mini", online: true, rtcCapable: true },
		{ id: "n-linux", name: "build-box", online: true, rtcCapable: false },
		{ id: "n-offline", name: "lab-imac", online: false, rtcCapable: true },
	];
	const displays: DesktopSidebarDisplay[] = [
		{ id: "disp-1", label: "Display 1", resolution: "2560x1440", active: true },
		{ id: "disp-2", label: "Display 2", resolution: "1920x1080", active: false },
	];
	const snapshots: DesktopSidebarSnapshot[] = [
		{ id: "snap-1", label: "Desktop crop (0.42, 0.18)", timestamp: baseNow - 20_000 },
		{ id: "snap-2", label: "Full frame", timestamp: baseNow - 5 * 60_000 },
	];

	it("renders its heading, Nodes, Displays + Lease indicator, and Snapshots with Anti-Slop craft", () => {
		const [onSelectNode, onSelectDisplay, onSelectSnapshot, onRemoveSnapshot] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
		const { container, rerender } = render(
			<DesktopModeSidebar
				activeNodeId="n-mini"
				leaseMode="view_only"
				now={baseNow}
				{...{ nodes, displays, snapshots, onSelectNode, onSelectDisplay, onSelectSnapshot, onRemoveSnapshot }}
			/>,
		);
		const sidebar = q(container, "[data-desktop-sidebar]");
		expect(sidebar).not.toBeNull();
		assertHeader(sidebar, "Displays");
		assertCleanHeadings(sidebar, ["Nodes", "Displays", "Snapshots"]);

		const miniRow = q<HTMLButtonElement>(sidebar, '[data-desktop-node-row="n-mini"]');
		expect([miniRow.dataset.active, miniRow.getAttribute("aria-current")]).toEqual(["true", "page"]);
		has(miniRow.className, "ws-nav-row");
		has(q(miniRow, '[data-node-status-dot="online"]').className, "size-[6px]", "bg-green-glyph");

		const linuxRow = q<HTMLButtonElement>(sidebar, '[data-desktop-node-row="n-linux"]');
		has(linuxRow.textContent, "No RTC");
		fireEvent.click(linuxRow);
		expect(onSelectNode).toHaveBeenCalledWith("n-linux");

		const offlineRow = q<HTMLButtonElement>(sidebar, '[data-desktop-node-row="n-offline"]');
		has(offlineRow.textContent, "Offline");
		has(offlineRow.querySelector('[data-node-status-dot="offline"]')?.className, "size-[6px]");

		has(q(sidebar, '[data-desktop-lease-indicator="view_only"]').textContent, "View-only");
		const [disp1, disp2] = [
			q<HTMLButtonElement>(sidebar, '[data-desktop-display-row="disp-1"]'),
			q<HTMLButtonElement>(sidebar, '[data-desktop-display-row="disp-2"]'),
		];
		expect([disp1.dataset.active, disp2.dataset.active]).toEqual(["true", undefined]);
		has(disp1.textContent, "2560x1440");
		fireEvent.click(disp2);
		expect(onSelectDisplay).toHaveBeenCalledWith("disp-2");

		const snap1 = q<HTMLButtonElement>(sidebar, '[data-desktop-snapshot-row="snap-1"]');
		expect([
			snap1.querySelector("[data-snapshot-age]")?.textContent,
			q(sidebar, '[data-desktop-snapshot-row="snap-2"] [data-snapshot-age]').textContent,
		]).toEqual(["now", "5m"]);
		assertSelectAndRemove(
			snap1,
			q(sidebar, '[data-desktop-snapshot-remove="snap-1"]'),
			onSelectSnapshot,
			snapshots[0],
			onRemoveSnapshot,
			"snap-1",
		);

		rerender(
			<DesktopModeSidebar
				nodes={nodes}
				activeNodeId="n-mini"
				displays={displays}
				activeDisplayId="disp-2"
				leaseMode="interactive"
				leaseHolder="you"
				snapshots={[]}
			/>,
		);
		expect([
			q<HTMLButtonElement>(container, '[data-desktop-display-row="disp-1"]').dataset.active,
			q<HTMLButtonElement>(container, '[data-desktop-display-row="disp-2"]').dataset.active,
			Boolean(container.querySelector("[data-desktop-snapshots-empty]")),
		]).toEqual([undefined, "true", true]);
		has(q(container, '[data-desktop-lease-indicator="interactive"]').textContent, "Interactive");
	});

	it("renders quiet empty hints for Nodes, Displays, and Snapshots and formats hour/day snapshot ages", () => {
		const { container, rerender } = render(<DesktopModeSidebar />);
		for (const sel of ["[data-desktop-nodes-empty]", "[data-desktop-displays-empty]", "[data-desktop-snapshots-empty]"])
			expect(container.querySelector(sel)).not.toBeNull();
		expect(container.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);
		rerender(
			<DesktopModeSidebar
				now={baseNow}
				snapshots={[
					{ id: "snap-h", label: "Hour snap", timestamp: baseNow - 2 * 3600_000 },
					{ id: "snap-d", label: "Day snap", timestamp: baseNow - 3 * 86_400_000 },
				]}
			/>,
		);
		expect([
			q(container, '[data-desktop-snapshot-row="snap-h"] [data-snapshot-age]').textContent,
			q(container, '[data-desktop-snapshot-row="snap-d"] [data-snapshot-age]').textContent,
		]).toEqual(["2h", "3d"]);
	});
});

describe("VisualPinOverlay helpers", () => {
	it("normalizes client points and clamps out-of-bounds and degenerate values strictly to [0, 1]", () => {
		const cases: Array<[number, number, typeof BOUNDS, { x: number; y: number }]> = [
			[100, 50, BOUNDS, { x: 0, y: 0 }],
			[300, 150, BOUNDS, { x: 0.5, y: 0.5 }],
			[500, 250, BOUNDS, { x: 1, y: 1 }],
			[-999, -50, BOUNDS, { x: 0, y: 0 }],
			[9999, 5000, BOUNDS, { x: 1, y: 1 }],
			[Number.NaN, Number.POSITIVE_INFINITY, BOUNDS, { x: 0, y: 0 }],
			[200, 100, { left: 0, top: 0, width: 0, height: 0 }, { x: 0, y: 0 }],
		];
		for (const [x, y, b, expected] of cases) expect(normalizeClientPoint(x, y, b)).toEqual(expected);
	});

	it("computes normalized drag rects in any drag direction and clamps strictly within [0, 1]", () => {
		expect(normalizeDragRect({ x: 200, y: 100 }, { x: 400, y: 200 }, BOUNDS)).toEqual({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 });
		const rev = normalizeDragRect({ x: 650, y: 400 }, { x: 20, y: 10 }, BOUNDS);
		expect(rev).toEqual({ x: 0, y: 0, width: 1, height: 1 });
		expect(rev.x + rev.width).toBeLessThanOrEqual(1);
		expect(rev.y + rev.height).toBeLessThanOrEqual(1);
		const dir = normalizeDragRect({ x: 0.8, y: 1.5 }, { x: -0.2, y: 0.25 });
		expect(dir.x).toBe(0);
		expect(dir.y).toBeCloseTo(0.25, 6);
		expect(dir.width).toBeCloseTo(0.8, 6);
		expect(dir.height).toBeCloseTo(0.75, 6);
	});

	it("safely guards captureElementRegionDataUrl in jsdom and crops accurately when 2D canvas is available", () => {
		expect([captureElementRegionDataUrl(null), captureElementRegionDataUrl(undefined)]).toEqual([null, null]);
		const sized = <K extends "img" | "video">(tag: K, wk: string, w: number, hk: string, h: number) =>
			Object.defineProperties(document.createElement(tag), {
				[wk]: { value: w, configurable: true },
				[hk]: { value: h, configurable: true },
			});
		const img = sized("img", "naturalWidth", 1000, "naturalHeight", 500);
		expect(captureElementRegionDataUrl(img, { x: 0.2, y: 0.2, width: 0, height: 0.4 })).toBeNull();
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
		expect(captureElementRegionDataUrl(img)).toBeNull();

		const drawImage = vi.fn();
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
		const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,QUJD");
		expect(captureElementRegionDataUrl(img, { x: 0.2, y: 0.1, width: 0.5, height: 0.4 }, { mimeType: "image/jpeg", quality: 0.85 })).toBe(
			"data:image/png;base64,QUJD",
		);
		expect(drawImage).toHaveBeenCalledWith(img, 200, 50, 500, 200, 0, 0, 500, 200);
		expect(toDataURL).toHaveBeenCalledWith("image/jpeg", 0.85);

		drawImage.mockClear();
		const video = sized("video", "videoWidth", 2000, "videoHeight", 1000);
		expect(captureElementRegionDataUrl(video, undefined, { maxDimension: 1000 })).toBe("data:image/png;base64,QUJD");
		expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 2000, 1000, 0, 0, 1000, 500);

		toDataURL.mockImplementation(() => {
			throw new Error("SecurityError: tainted canvas");
		});
		expect(captureElementRegionDataUrl(img)).toBeNull();
	});
});

describe("VisualPinOverlay component", () => {
	it("renders nothing when inactive and pins normalized (x, y) in point mode without leaking clicks to viewport", () => {
		const [onPinPoint, onViewportClick] = [vi.fn(), vi.fn()];
		const wrap = (active: boolean) => (
			<div onClick={onViewportClick} onMouseDown={onViewportClick}>
				<VisualPinOverlay active={active} mode="point" onPinPoint={onPinPoint} />
			</div>
		);
		const { container, rerender } = render(wrap(false));
		expect(container.querySelector("[data-visual-pin-overlay]")).toBeNull();
		rerender(wrap(true));
		const overlay = q(container, '[data-visual-pin-overlay="point"]');
		expect(overlay).not.toBeNull();
		has(overlay.className, "cursor-crosshair");
		expect(overlay.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);
		mockRect(overlay, BOUNDS);

		ptr(overlay, "pointerDown", 1, 300, 150);
		ptr(overlay, "pointerUp", 1, 300, 150);
		fireEvent.click(overlay, { clientX: 300, clientY: 150 });
		expect(onPinPoint).toHaveBeenCalledTimes(1);
		expect(onPinPoint).toHaveBeenCalledWith({ x: 0.5, y: 0.5 });
		expect(onViewportClick).not.toHaveBeenCalled();

		fireEvent.click(overlay, { clientX: 900, clientY: -20 });
		expect(onPinPoint).toHaveBeenCalledTimes(2);
		expect(onPinPoint).toHaveBeenLastCalledWith({ x: 1, y: 0 });
	});

	it.each([
		{
			label: "renders 1.5px dashed selection marquee while dragging in region mode and commits cropped rect",
			rect: BOUNDS,
			id: 2,
			from: [200, 100] as const,
			to: [400, 200] as const,
			checkMarquee: true,
			expected: [{ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, "crop"] as const,
		},
		{
			label: "captures full frame on single click (below drag threshold) in region mode",
			rect: { left: 0, top: 0, width: 400, height: 200 },
			id: 3,
			from: [120, 80] as const,
			to: [123, 82] as const,
			checkMarquee: false,
			expected: [FULL_FRAME_RECT, "full"] as const,
		},
		{
			label: "clamps reversed out-of-bounds drag in region mode strictly to [0, 1]",
			rect: { left: 100, top: 50, width: 200, height: 100 },
			id: 5,
			from: [250, 125] as const,
			to: [20, 10] as const,
			checkMarquee: null,
			expected: [{ x: 0, y: 0, width: 0.75, height: 0.75 }, "crop"] as const,
		},
	])("$label", ({ rect, id, from, to, checkMarquee, expected }) => {
		const { container, overlay, onSelectRegion } = mountRegion(rect);
		ptr(overlay, "pointerDown", id, from[0], from[1]);
		if (checkMarquee === true) expect(container.querySelector("[data-visual-pin-marquee]")).toBeNull();
		ptr(overlay, "pointerMove", id, to[0], to[1]);
		if (checkMarquee === true) {
			const m = q(container, "[data-visual-pin-marquee]");
			expect(m).not.toBeNull();
			has(m.className, "border-[1.5px]", "border-dashed");
			expect([m.style.left, m.style.top, m.style.width, m.style.height, overlay.dataset.pinDragging]).toEqual([
				"25%",
				"25%",
				"50%",
				"50%",
				"true",
			]);
		} else if (checkMarquee === false) expect(container.querySelector("[data-visual-pin-marquee]")).toBeNull();
		ptr(overlay, "pointerUp", id, to[0], to[1]);
		expect(container.querySelector("[data-visual-pin-marquee]")).toBeNull();
		expect(onSelectRegion).toHaveBeenCalledTimes(1);
		expect(onSelectRegion).toHaveBeenCalledWith(...expected);
	});

	it("cancels picking and clears active marquee on Escape without firing selection on subsequent pointerUp", () => {
		const { container, overlay, onSelectRegion, onCancel } = mountRegion({ left: 0, top: 0, width: 400, height: 200 });
		ptr(overlay, "pointerDown", 4, 40, 40);
		ptr(overlay, "pointerMove", 4, 240, 140);
		expect(container.querySelector("[data-visual-pin-marquee]")).not.toBeNull();
		fireEvent.keyDown(window, { key: "Escape" });
		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-visual-pin-marquee]")).toBeNull();
		ptr(overlay, "pointerUp", 4, 240, 140);
		expect(onSelectRegion).not.toHaveBeenCalled();
	});
});
