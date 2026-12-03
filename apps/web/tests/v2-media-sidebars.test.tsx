import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	captureElementRegionDataUrl,
	FULL_FRAME_RECT,
	normalizeClientPoint,
	normalizeDragRect,
	VisualPinOverlay,
} from "../src/nodes/panes/VisualPinOverlay";
import {
	BrowserModeSidebar,
	type BrowserConsoleError,
	type BrowserPinnedElement,
} from "../src/nodes/workspace/BrowserModeSidebar";
import {
	DesktopModeSidebar,
	type DesktopSidebarDisplay,
	type DesktopSidebarNode,
	type DesktopSidebarSnapshot,
} from "../src/nodes/workspace/DesktopModeSidebar";

const FORBIDDEN_GLYPHS = /[⚡🛡💬⚠⊕⊞◔×✦🌐🖥🖼📄✎]/u;

function mockElementRect(element: Element, rect: { left: number; top: number; width: number; height: number }) {
	vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
		x: rect.left,
		y: rect.top,
		left: rect.left,
		top: rect.top,
		width: rect.width,
		height: rect.height,
		right: rect.left + rect.width,
		bottom: rect.top + rect.height,
		toJSON: () => rect,
	} as DOMRect);
}

afterEach(() => {
	cleanup();
});

describe("BrowserModeSidebar", () => {
	it("matches AgentRail/CodeSidebar 40px macOS drag header craft and collapses cleanly", () => {
		const onCollapse = vi.fn();
		const { container, rerender } = render(<BrowserModeSidebar darwinDesktop onCollapse={onCollapse} />);

		const sidebar = container.querySelector<HTMLElement>("[data-browser-sidebar]")!;
		expect(sidebar).not.toBeNull();
		const header = sidebar.querySelector<HTMLElement>("[data-rail-header]")!;
		expect(header.className).toContain("h-10");
		expect(header.className).toContain("pl-7");
		expect(header.hasAttribute("data-electron-drag")).toBe(true);
		expect(header.querySelector("[data-sidebar-heading]")?.textContent).toBe("Browser");

		const collapseBtn = sidebar.querySelector<HTMLButtonElement>("[data-toggle-rail]")!;
		expect(collapseBtn).not.toBeNull();
		fireEvent.click(collapseBtn);
		expect(onCollapse).toHaveBeenCalledTimes(1);

		// Empty hints for Pages and Pinned elements; Console section omitted when empty.
		expect(sidebar.querySelector("[data-browser-pages-empty]")).not.toBeNull();
		expect(sidebar.querySelector("[data-browser-pins-empty]")).not.toBeNull();
		expect(sidebar.querySelector("[data-browser-console-section]")).toBeNull();
		expect(sidebar.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);

		rerender(<BrowserModeSidebar darwinDesktop={false} onCollapse={onCollapse} />);
		const webHeader = container.querySelector<HTMLElement>("[data-rail-header]")!;
		expect(webHeader.className).toContain("pl-2.5");
		expect(webHeader.hasAttribute("data-electron-drag")).toBe(false);
	});

	it("renders Pages, Pinned elements, and Console errors with flat .ws-nav-row styling and full interactions", () => {
		const onNavigate = vi.fn();
		const onSelectPin = vi.fn();
		const onRemovePin = vi.fn();
		const onAskError = vi.fn();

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
				recentPages={[
					"http://localhost:5173/login",
					{ url: "http://localhost:5173/dashboard", title: "Dashboard" },
					"https://docs.example.com/",
				]}
				pinnedElements={pins}
				consoleErrors={errors}
				onNavigate={onNavigate}
				onSelectPin={onSelectPin}
				onRemovePin={onRemovePin}
				onAskError={onAskError}
			/>,
		);

		const sidebar = container.querySelector<HTMLElement>("[data-browser-sidebar]")!;

		// No ALL-CAPS section headings and zero forbidden glyphs.
		const headings = [...sidebar.querySelectorAll("h3")];
		expect(headings.map((h) => h.textContent)).toEqual(["Pages", "Pinned elements", "Console"]);
		for (const heading of headings) {
			expect(heading.className).not.toContain("uppercase");
		}
		expect(sidebar.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);

		// Pages deduplicated, active highlighted, and clickable to navigate.
		const pageRows = sidebar.querySelectorAll<HTMLButtonElement>("[data-browser-page-row]");
		expect(pageRows).toHaveLength(3);
		expect(pageRows[0]!.dataset.active).toBe("true");
		expect(pageRows[0]!.getAttribute("aria-current")).toBe("page");
		expect(pageRows[0]!.className).toContain("ws-nav-row");
		expect(pageRows[0]!.textContent).toContain("Login");
		expect(pageRows[0]!.textContent).toContain("localhost:5173/login");
		expect(pageRows[2]!.textContent).toBe("docs.example.com");

		fireEvent.click(pageRows[1]!);
		expect(onNavigate).toHaveBeenCalledWith("http://localhost:5173/dashboard");

		// Pinned elements select and remove cleanly without bubbling.
		const pinRow = sidebar.querySelector<HTMLButtonElement>('[data-browser-pin-row="pin-1"]')!;
		expect(pinRow.className).toContain("ws-nav-row");
		expect(pinRow.textContent).toContain("button.submit-btn");
		expect(pinRow.textContent).toContain("Sign in");
		fireEvent.click(pinRow);
		expect(onSelectPin).toHaveBeenCalledTimes(1);
		expect(onSelectPin).toHaveBeenCalledWith(pins[0]);

		const removePinBtn = sidebar.querySelector<HTMLButtonElement>('[data-browser-pin-remove="pin-1"]')!;
		fireEvent.click(removePinBtn);
		expect(onRemovePin).toHaveBeenCalledWith("pin-1");
		expect(onSelectPin).toHaveBeenCalledTimes(1);

		// Console errors rendered and clickable to ask Companion Agent.
		const consoleSection = sidebar.querySelector("[data-browser-console-section]");
		expect(consoleSection).not.toBeNull();
		const errRow = sidebar.querySelector<HTMLButtonElement>('[data-browser-console-row="err-1"]')!;
		expect(errRow.textContent).toContain("TypeError: Cannot read properties of undefined");
		expect(errRow.textContent).toContain("login.tsx:42");
		fireEvent.click(errRow);
		expect(onAskError).toHaveBeenCalledWith(errors[0]);
	});

	it("prepends standalone activeUrl when it is not yet present in recentPages", () => {
		const { container } = render(
			<BrowserModeSidebar activeUrl="https://pika.local/settings" recentPages={["https://pika.local/home"]} />,
		);
		const rows = [...container.querySelectorAll<HTMLButtonElement>("[data-browser-page-row]")];
		expect(rows.map((r) => r.dataset.browserPageRow)).toEqual(["https://pika.local/settings", "https://pika.local/home"]);
		expect(rows[0]!.dataset.active).toBe("true");
		expect(rows[1]!.dataset.active).toBeUndefined();
	});
});

describe("DesktopModeSidebar", () => {
	const nodes: DesktopSidebarNode[] = [
		{ id: "n-mini", name: "mac-mini", online: true, rtcCapable: true },
		{ id: "n-linux", name: "build-box", online: true, rtcCapable: false },
		{ id: "n-offline", name: "lab-imac", online: false, rtcCapable: true },
	];
	const displays: DesktopSidebarDisplay[] = [
		{ id: "disp-1", label: "Display 1", resolution: "2560x1440", active: true },
		{ id: "disp-2", label: "Display 2", resolution: "1920x1080", active: false },
	];
	const baseNow = 1_700_000_000_000;
	const snapshots: DesktopSidebarSnapshot[] = [
		{ id: "snap-1", label: "Desktop crop (0.42, 0.18)", timestamp: baseNow - 20_000 },
		{ id: "snap-2", label: "Full frame", timestamp: baseNow - 5 * 60_000 },
	];

	it("renders 40px macOS drag header, Nodes, Displays + Lease indicator, and Snapshots with Anti-Slop craft", () => {
		const onCollapse = vi.fn();
		const onSelectNode = vi.fn();
		const onSelectDisplay = vi.fn();
		const onSelectSnapshot = vi.fn();
		const onRemoveSnapshot = vi.fn();

		const { container, rerender } = render(
			<DesktopModeSidebar
				darwinDesktop
				nodes={nodes}
				activeNodeId="n-mini"
				onSelectNode={onSelectNode}
				displays={displays}
				onSelectDisplay={onSelectDisplay}
				leaseMode="view_only"
				snapshots={snapshots}
				onSelectSnapshot={onSelectSnapshot}
				onRemoveSnapshot={onRemoveSnapshot}
				onCollapse={onCollapse}
				now={baseNow}
			/>,
		);

		const sidebar = container.querySelector<HTMLElement>("[data-desktop-sidebar]")!;
		expect(sidebar).not.toBeNull();
		const header = sidebar.querySelector<HTMLElement>("[data-rail-header]")!;
		expect(header.className).toContain("h-10");
		expect(header.className).toContain("pl-7");
		expect(header.hasAttribute("data-electron-drag")).toBe(true);
		expect(header.querySelector("[data-sidebar-heading]")?.textContent).toBe("Displays");

		fireEvent.click(sidebar.querySelector<HTMLButtonElement>("[data-toggle-rail]")!);
		expect(onCollapse).toHaveBeenCalledTimes(1);

		// Quiet title-case headings and zero forbidden glyphs.
		const headings = [...sidebar.querySelectorAll("h3")];
		expect(headings.map((h) => h.textContent)).toEqual(["Nodes", "Displays", "Snapshots"]);
		for (const heading of headings) {
			expect(heading.className).not.toContain("uppercase");
		}
		expect(sidebar.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);

		// Nodes section: 6px online dot, active node highlight, No RTC & Offline hints, click handler.
		const miniRow = sidebar.querySelector<HTMLButtonElement>('[data-desktop-node-row="n-mini"]')!;
		expect(miniRow.dataset.active).toBe("true");
		expect(miniRow.getAttribute("aria-current")).toBe("page");
		expect(miniRow.className).toContain("ws-nav-row");
		const onlineDot = miniRow.querySelector<HTMLElement>('[data-node-status-dot="online"]')!;
		expect(onlineDot.className).toContain("size-[6px]");
		expect(onlineDot.className).toContain("bg-green-glyph");

		const linuxRow = sidebar.querySelector<HTMLButtonElement>('[data-desktop-node-row="n-linux"]')!;
		expect(linuxRow.textContent).toContain("No RTC");
		fireEvent.click(linuxRow);
		expect(onSelectNode).toHaveBeenCalledWith("n-linux");

		const offlineRow = sidebar.querySelector<HTMLButtonElement>('[data-desktop-node-row="n-offline"]')!;
		expect(offlineRow.textContent).toContain("Offline");
		expect(offlineRow.querySelector('[data-node-status-dot="offline"]')?.className).toContain("size-[6px]");

		// Displays section + View-only lease indicator.
		const leaseEl = sidebar.querySelector<HTMLElement>('[data-desktop-lease-indicator="view_only"]')!;
		expect(leaseEl.textContent).toContain("View-only");

		const disp1 = sidebar.querySelector<HTMLButtonElement>('[data-desktop-display-row="disp-1"]')!;
		const disp2 = sidebar.querySelector<HTMLButtonElement>('[data-desktop-display-row="disp-2"]')!;
		expect(disp1.dataset.active).toBe("true");
		expect(disp1.textContent).toContain("2560x1440");
		expect(disp2.dataset.active).toBeUndefined();
		fireEvent.click(disp2);
		expect(onSelectDisplay).toHaveBeenCalledWith("disp-2");

		// Snapshots section: attach & remove without bubbling, deterministic relative timestamps.
		const snap1 = sidebar.querySelector<HTMLButtonElement>('[data-desktop-snapshot-row="snap-1"]')!;
		const snap2 = sidebar.querySelector<HTMLButtonElement>('[data-desktop-snapshot-row="snap-2"]')!;
		expect(snap1.querySelector("[data-snapshot-age]")?.textContent).toBe("now");
		expect(snap2.querySelector("[data-snapshot-age]")?.textContent).toBe("5m");

		fireEvent.click(snap1);
		expect(onSelectSnapshot).toHaveBeenCalledTimes(1);
		expect(onSelectSnapshot).toHaveBeenCalledWith(snapshots[0]);

		fireEvent.click(sidebar.querySelector<HTMLButtonElement>('[data-desktop-snapshot-remove="snap-1"]')!);
		expect(onRemoveSnapshot).toHaveBeenCalledWith("snap-1");
		expect(onSelectSnapshot).toHaveBeenCalledTimes(1);

		// Interactive lease + activeDisplayId override + empty snapshots hint.
		rerender(
			<DesktopModeSidebar
				darwinDesktop={false}
				nodes={nodes}
				activeNodeId="n-mini"
				displays={displays}
				activeDisplayId="disp-2"
				leaseMode="interactive"
				leaseHolder="you"
				snapshots={[]}
			/>,
		);
		expect(container.querySelector<HTMLElement>("[data-rail-header]")?.hasAttribute("data-electron-drag")).toBe(false);
		expect(container.querySelector<HTMLElement>('[data-desktop-lease-indicator="interactive"]')?.textContent).toContain("Interactive");
		expect(container.querySelector<HTMLButtonElement>('[data-desktop-display-row="disp-1"]')?.dataset.active).toBeUndefined();
		expect(container.querySelector<HTMLButtonElement>('[data-desktop-display-row="disp-2"]')?.dataset.active).toBe("true");
		expect(container.querySelector("[data-desktop-snapshots-empty]")).not.toBeNull();
	});

	it("renders quiet empty hints for Nodes, Displays, and Snapshots and formats hour/day snapshot ages", () => {
		const { container, rerender } = render(<DesktopModeSidebar />);
		expect(container.querySelector("[data-desktop-nodes-empty]")).not.toBeNull();
		expect(container.querySelector("[data-desktop-displays-empty]")).not.toBeNull();
		expect(container.querySelector("[data-desktop-snapshots-empty]")).not.toBeNull();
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
		expect(container.querySelector('[data-desktop-snapshot-row="snap-h"] [data-snapshot-age]')?.textContent).toBe("2h");
		expect(container.querySelector('[data-desktop-snapshot-row="snap-d"] [data-snapshot-age]')?.textContent).toBe("3d");
	});
});

describe("VisualPinOverlay helpers", () => {
	const bounds = { left: 100, top: 50, width: 400, height: 200 };

	it("normalizes client points and clamps out-of-bounds and degenerate values strictly to [0, 1]", () => {
		expect(normalizeClientPoint(100, 50, bounds)).toEqual({ x: 0, y: 0 });
		expect(normalizeClientPoint(300, 150, bounds)).toEqual({ x: 0.5, y: 0.5 });
		expect(normalizeClientPoint(500, 250, bounds)).toEqual({ x: 1, y: 1 });
		expect(normalizeClientPoint(-999, -50, bounds)).toEqual({ x: 0, y: 0 });
		expect(normalizeClientPoint(9999, 5000, bounds)).toEqual({ x: 1, y: 1 });
		expect(normalizeClientPoint(Number.NaN, Number.POSITIVE_INFINITY, bounds)).toEqual({ x: 0, y: 0 });
		expect(normalizeClientPoint(200, 100, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 0, y: 0 });
	});

	it("computes normalized drag rects in any drag direction and clamps strictly within [0, 1]", () => {
		// Top-left to bottom-right with client bounds.
		expect(normalizeDragRect({ x: 200, y: 100 }, { x: 400, y: 200 }, bounds)).toEqual({
			x: 0.25,
			y: 0.25,
			width: 0.5,
			height: 0.5,
		});

		// Reversed drag (bottom-right to top-left) with out-of-bounds endpoints.
		const reversed = normalizeDragRect({ x: 650, y: 400 }, { x: 20, y: 10 }, bounds);
		expect(reversed).toEqual({ x: 0, y: 0, width: 1, height: 1 });
		expect(reversed.x + reversed.width).toBeLessThanOrEqual(1);
		expect(reversed.y + reversed.height).toBeLessThanOrEqual(1);

		// Already-normalized points (no bounds argument).
		const direct = normalizeDragRect({ x: 0.8, y: 1.5 }, { x: -0.2, y: 0.25 });
		expect(direct.x).toBe(0);
		expect(direct.y).toBeCloseTo(0.25, 6);
		expect(direct.width).toBeCloseTo(0.8, 6);
		expect(direct.height).toBeCloseTo(0.75, 6);
	});

	it("safely guards captureElementRegionDataUrl in jsdom and crops accurately when 2D canvas is available", () => {
		expect(captureElementRegionDataUrl(null)).toBeNull();
		expect(captureElementRegionDataUrl(undefined)).toBeNull();

		const img = document.createElement("img");
		Object.defineProperty(img, "naturalWidth", { value: 1000, configurable: true });
		Object.defineProperty(img, "naturalHeight", { value: 500, configurable: true });

		// Zero-area rect returns null immediately.
		expect(captureElementRegionDataUrl(img, { x: 0.2, y: 0.2, width: 0, height: 0.4 })).toBeNull();

		// Guarded when jsdom canvas getContext returns null.
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
		expect(captureElementRegionDataUrl(img)).toBeNull();

		// Accurate cropped pixel math when canvas 2D context is present.
		const drawImage = vi.fn();
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
			drawImage,
		} as unknown as CanvasRenderingContext2D);
		const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,QUJD");

		const cropped = captureElementRegionDataUrl(
			img,
			{ x: 0.2, y: 0.1, width: 0.5, height: 0.4 },
			{ mimeType: "image/jpeg", quality: 0.85 },
		);
		expect(cropped).toBe("data:image/png;base64,QUJD");
		expect(drawImage).toHaveBeenCalledWith(img, 200, 50, 500, 200, 0, 0, 500, 200);
		expect(toDataURL).toHaveBeenCalledWith("image/jpeg", 0.85);

		// Video element full-frame capture with maxDimension downscaling.
		drawImage.mockClear();
		const video = document.createElement("video");
		Object.defineProperty(video, "videoWidth", { value: 2000, configurable: true });
		Object.defineProperty(video, "videoHeight", { value: 1000, configurable: true });

		const fullVideo = captureElementRegionDataUrl(video, undefined, { maxDimension: 1000 });
		expect(fullVideo).toBe("data:image/png;base64,QUJD");
		expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 2000, 1000, 0, 0, 1000, 500);

		// Throws inside toDataURL (e.g. tainted cross-origin canvas) are caught safely.
		toDataURL.mockImplementation(() => {
			throw new Error("SecurityError: tainted canvas");
		});
		expect(captureElementRegionDataUrl(img)).toBeNull();
	});
});

describe("VisualPinOverlay component", () => {
	it("renders nothing when inactive and pins normalized (x, y) in point mode without leaking clicks to viewport", () => {
		const onPinPoint = vi.fn();
		const onViewportClick = vi.fn();

		const { container, rerender } = render(
			<div onClick={onViewportClick} onMouseDown={onViewportClick}>
				<VisualPinOverlay active={false} mode="point" onPinPoint={onPinPoint} />
			</div>,
		);
		expect(container.querySelector("[data-visual-pin-overlay]")).toBeNull();

		rerender(
			<div onClick={onViewportClick} onMouseDown={onViewportClick}>
				<VisualPinOverlay active mode="point" onPinPoint={onPinPoint} />
			</div>,
		);

		const overlay = container.querySelector<HTMLElement>('[data-visual-pin-overlay="point"]')!;
		expect(overlay).not.toBeNull();
		expect(overlay.className).toContain("cursor-crosshair");
		expect(overlay.textContent ?? "").not.toMatch(FORBIDDEN_GLYPHS);
		mockElementRect(overlay, { left: 100, top: 50, width: 400, height: 200 });

		// Pointer down + up + trailing browser click fires onPinPoint exactly once.
		fireEvent.pointerDown(overlay, { pointerId: 1, button: 0, clientX: 300, clientY: 150 });
		fireEvent.pointerUp(overlay, { pointerId: 1, button: 0, clientX: 300, clientY: 150 });
		fireEvent.click(overlay, { clientX: 300, clientY: 150 });

		expect(onPinPoint).toHaveBeenCalledTimes(1);
		expect(onPinPoint).toHaveBeenCalledWith({ x: 0.5, y: 0.5 });
		expect(onViewportClick).not.toHaveBeenCalled();

		// Standalone synthetic click outside bounds clamps strictly to [0, 1].
		fireEvent.click(overlay, { clientX: 900, clientY: -20 });
		expect(onPinPoint).toHaveBeenCalledTimes(2);
		expect(onPinPoint).toHaveBeenLastCalledWith({ x: 1, y: 0 });
	});

	it("renders 1.5px dashed selection marquee while dragging in region mode and commits cropped rect", () => {
		const onSelectRegion = vi.fn();
		const { container } = render(<VisualPinOverlay active mode="region" onSelectRegion={onSelectRegion} />);

		const overlay = container.querySelector<HTMLElement>('[data-visual-pin-overlay="region"]')!;
		mockElementRect(overlay, { left: 100, top: 50, width: 400, height: 200 });

		fireEvent.pointerDown(overlay, { pointerId: 2, button: 0, clientX: 200, clientY: 100 });
		expect(container.querySelector("[data-visual-pin-marquee]")).toBeNull();

		fireEvent.pointerMove(overlay, { pointerId: 2, clientX: 400, clientY: 200 });
		const marquee = container.querySelector<HTMLElement>("[data-visual-pin-marquee]")!;
		expect(marquee).not.toBeNull();
		expect(marquee.className).toContain("border-[1.5px]");
		expect(marquee.className).toContain("border-dashed");
		expect(marquee.style.left).toBe("25%");
		expect(marquee.style.top).toBe("25%");
		expect(marquee.style.width).toBe("50%");
		expect(marquee.style.height).toBe("50%");
		expect(overlay.dataset.pinDragging).toBe("true");

		fireEvent.pointerUp(overlay, { pointerId: 2, button: 0, clientX: 400, clientY: 200 });
		expect(container.querySelector("[data-visual-pin-marquee]")).toBeNull();
		expect(onSelectRegion).toHaveBeenCalledTimes(1);
		expect(onSelectRegion).toHaveBeenCalledWith({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, "crop");
	});

	it("captures full frame on single click (below drag threshold) in region mode", () => {
		const onSelectRegion = vi.fn();
		const { container } = render(<VisualPinOverlay active mode="region" onSelectRegion={onSelectRegion} />);

		const overlay = container.querySelector<HTMLElement>('[data-visual-pin-overlay="region"]')!;
		mockElementRect(overlay, { left: 0, top: 0, width: 400, height: 200 });

		// Small pointer jitter under default 8px threshold -> full frame.
		fireEvent.pointerDown(overlay, { pointerId: 3, button: 0, clientX: 120, clientY: 80 });
		fireEvent.pointerMove(overlay, { pointerId: 3, clientX: 123, clientY: 82 });
		expect(container.querySelector("[data-visual-pin-marquee]")).toBeNull();
		fireEvent.pointerUp(overlay, { pointerId: 3, button: 0, clientX: 123, clientY: 82 });

		expect(onSelectRegion).toHaveBeenCalledTimes(1);
		expect(onSelectRegion).toHaveBeenCalledWith(FULL_FRAME_RECT, "full");
	});

	it("cancels picking and clears active marquee on Escape without firing selection on subsequent pointerUp", () => {
		const onSelectRegion = vi.fn();
		const onCancel = vi.fn();
		const { container } = render(<VisualPinOverlay active mode="region" onSelectRegion={onSelectRegion} onCancel={onCancel} />);

		const overlay = container.querySelector<HTMLElement>('[data-visual-pin-overlay="region"]')!;
		mockElementRect(overlay, { left: 0, top: 0, width: 400, height: 200 });

		fireEvent.pointerDown(overlay, { pointerId: 4, button: 0, clientX: 40, clientY: 40 });
		fireEvent.pointerMove(overlay, { pointerId: 4, clientX: 240, clientY: 140 });
		expect(container.querySelector("[data-visual-pin-marquee]")).not.toBeNull();

		fireEvent.keyDown(window, { key: "Escape" });
		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-visual-pin-marquee]")).toBeNull();

		// Releasing mouse after Escape must not commit a crop.
		fireEvent.pointerUp(overlay, { pointerId: 4, button: 0, clientX: 240, clientY: 140 });
		expect(onSelectRegion).not.toHaveBeenCalled();
	});

	it("clamps reversed out-of-bounds drag in region mode strictly to [0, 1]", () => {
		const onSelectRegion = vi.fn();
		const { container } = render(<VisualPinOverlay active mode="region" onSelectRegion={onSelectRegion} />);

		const overlay = container.querySelector<HTMLElement>('[data-visual-pin-overlay="region"]')!;
		mockElementRect(overlay, { left: 100, top: 50, width: 200, height: 100 });

		// Drag bottom-right -> past top-left outside overlay bounds.
		fireEvent.pointerDown(overlay, { pointerId: 5, button: 0, clientX: 250, clientY: 125 });
		fireEvent.pointerMove(overlay, { pointerId: 5, clientX: 20, clientY: 10 });
		fireEvent.pointerUp(overlay, { pointerId: 5, button: 0, clientX: 20, clientY: 10 });

		expect(onSelectRegion).toHaveBeenCalledTimes(1);
		expect(onSelectRegion).toHaveBeenCalledWith({ x: 0, y: 0, width: 0.75, height: 0.75 }, "crop");
	});
});
