import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortalContainer } from "../src/components/ui/portal";
import {
	ARC_HOLD_THRESHOLD_MS,
	ARC_MODE_ORDER,
	CTRL_HOLD_THRESHOLD_MS,
	type ModeActivityMap,
	ModeArcSwitcher,
} from "../src/nodes/chrome/ModeArcSwitcher";
import { SidebarFrameProvider } from "../src/nodes/chrome/SidebarColumn";
import { LIMITS } from "../src/nodes/contract";
import { CompanionAgentPane, type CompanionSessionOption, DEFAULT_COMPANION_WIDTH } from "../src/nodes/workspace/CompanionAgentPane";
import { computeDiffHunks, formatReviewCommentsPrompt, type ReviewComment, revertSingleHunk } from "../src/nodes/workspace/reviewComments";
import {
	contextPictures,
	formatSurfaceContextPrefix,
	prependSurfaceContext,
	type SurfaceContextChip,
} from "../src/nodes/workspace/surfaceContext";
import { installMatchMedia } from "./support/media";

const FORBIDDEN_GLYPHS = /[⚡🛡💬⚠⊕⊞◔✦🌐🖥✎]/u;
const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const triggerEl = () => q<HTMLButtonElement>("[data-mode-switcher-trigger]")!;
const overlayEl = (root: ParentNode = document) => q("[data-mode-arc-overlay]", root);
const isFocused = (mode: string, root: ParentNode = document) => q(`[data-major-mode="${mode}"]`, root)?.getAttribute("data-arc-focused");
const advance = (ms: number) =>
	act(() => {
		vi.advanceTimersByTime(ms);
	});
const key = (k: string) => fireEvent.keyDown(window, { key: k });

function mockArcRowRect(width = 500, left = 100) {
	const row = q("[data-mode-arc-row]")!;
	expect(row).not.toBeNull();
	vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
		x: left,
		y: 120,
		left,
		top: 120,
		right: left + width,
		bottom: 252,
		width,
		height: 132,
		toJSON: () => ({}),
	});
	return row;
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("ModeArcSwitcher", () => {
	it("renders a compact resting trigger pill with 1-word label, vector icon, and ambient other-mode dot only", () => {
		const onSelectMode = vi.fn();
		const activity: ModeActivityMap = { agent: { active: true, tone: "accent" } };
		const { rerender } = render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} activity={activity} />);

		const trigger = triggerEl();
		expect(trigger).not.toBeNull();
		expect([
			trigger.dataset.currentMode,
			trigger.dataset.majorModeTrigger,
			trigger.getAttribute("aria-haspopup"),
			trigger.getAttribute("aria-expanded"),
			trigger.textContent,
		]).toEqual(["agent", "agent", "dialog", "false", "Agent"]);
		expect(q("svg", trigger)).not.toBeNull();
		expect(q('[data-mode-activity-dot="other"]', trigger)).toBeNull();

		rerender(
			<ModeArcSwitcher
				mode="agent"
				onSelectMode={onSelectMode}
				activity={{ code: { active: true, tone: "warn" }, desktop: { active: true, tone: "ok" } }}
			/>,
		);
		const otherDot = q('[data-mode-activity-dot="other"]', trigger);
		expect(otherDot).not.toBeNull();
		expect(otherDot?.className).toContain("bg-yellow-glyph");
	});

	it("opens via quick click as a compact centered arc fan (no full-screen blur) with 1–5 keycap badges", () => {
		const onSelectMode = vi.fn();
		render(
			<ModeArcSwitcher
				mode="agent"
				onSelectMode={onSelectMode}
				activity={{ browser: { active: true, tone: "accent" }, desktop: { active: true, tone: "ok" } }}
			/>,
		);

		const trigger = triggerEl();
		fireEvent.pointerDown(trigger, { button: 0 });
		fireEvent.pointerUp(window);
		fireEvent.click(trigger);

		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		const overlay = overlayEl()!;
		expect(overlay).not.toBeNull();
		expect(overlay.style.backdropFilter).toBe("");
		expect(overlay.getAttribute("aria-modal")).toBeNull();
		expect(onSelectMode).not.toHaveBeenCalled();

		const cards = Array.from(overlay.querySelectorAll<HTMLButtonElement>("[data-major-mode]"));
		expect(cards.map((c) => c.dataset.majorMode)).toEqual([...ARC_MODE_ORDER]);
		expect(cards.map((c) => c.dataset.modeHotkey)).toEqual(["1", "2", "3", "4", "5"]);
		expect(cards.map((c) => c.textContent)).toEqual(["1Browser", "2Code", "3Agent", "4Write", "5Desktop"]);
		expect(overlay.textContent).not.toMatch(/idle|ctx|enter|release|active|mode/i);
		expect(overlay.textContent).not.toMatch(FORBIDDEN_GLYPHS);

		expect([cards[2]?.dataset.arcFocused, cards[2]?.dataset.arcCurrent]).toEqual(["true", "true"]);
		expect(cards[2]?.style.transform).toContain("scale(1.08)");
		expect(cards[2]?.style.transform).toContain("translateY(-10px)");

		expect(q('[data-mode-activity-dot="browser"]', cards[0]!)).not.toBeNull();
		expect(q("[data-mode-activity-dot]", cards[1]!)).toBeNull();
		expect(q('[data-mode-activity-dot="desktop"]', cards[4]!)).not.toBeNull();

		fireEvent.click(cards[3]!);
		expect(onSelectMode).toHaveBeenCalledTimes(1);
		expect(onSelectMode).toHaveBeenCalledWith("writing");
		expect(overlayEl()).toBeNull();
	});

	it("ignores passive background mouse movement, updates focus on direct card hover, and cancels on outside click", () => {
		const onSelectMode = vi.fn();
		render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} />);
		fireEvent.click(triggerEl());
		mockArcRowRect(500, 100);
		const overlay = overlayEl()!;

		// Passive pointermove on window while not dragging must not hijack focus away from Agent.
		for (const clientX of [140, 250, 560]) {
			fireEvent.pointerMove(window, { clientX });
			expect(isFocused("agent", overlay)).toBe("true");
		}
		// Hovering a specific card updates focus cleanly.
		fireEvent.pointerEnter(q('[data-major-mode="code"]', overlay)!);
		expect(isFocused("code", overlay)).toBe("true");

		fireEvent.click(overlay);
		expect(onSelectMode).not.toHaveBeenCalled();
		expect(overlayEl()).toBeNull();
	});

	it("commits immediately on press-hold (>180ms) + pointer sweep + pointerup release, while <=180ms stays open", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-03T18:00:00Z"));
		const onSelectMode = vi.fn();
		render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} />);
		const trigger = triggerEl();

		fireEvent.pointerDown(trigger, { button: 0 });
		expect(overlayEl()).not.toBeNull();
		advance(100);
		fireEvent.pointerUp(window);
		expect(onSelectMode).not.toHaveBeenCalled();
		expect(overlayEl()).not.toBeNull();

		key("Escape");
		expect(overlayEl()).toBeNull();

		fireEvent.pointerDown(trigger, { button: 0 });
		expect(overlayEl()).not.toBeNull();
		mockArcRowRect(500, 100);
		fireEvent.pointerMove(window, { clientX: 440 });
		advance(ARC_HOLD_THRESHOLD_MS + 40);
		fireEvent.pointerUp(window);
		expect(onSelectMode).toHaveBeenCalledTimes(1);
		expect(onSelectMode).toHaveBeenCalledWith("writing");
		expect(overlayEl()).toBeNull();
	});

	it("keeps overlay open on slow click without dragging and sweeps smoothly left from a right-aligned trigger", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-03T18:00:00Z"));
		const onSelectMode = vi.fn();
		render(<ModeArcSwitcher mode="code" onSelectMode={onSelectMode} />);
		const trigger = triggerEl();

		fireEvent.pointerDown(trigger, { button: 0, clientX: 1120 });
		expect(overlayEl()).not.toBeNull();
		mockArcRowRect(500, 340);
		advance(ARC_HOLD_THRESHOLD_MS + 80);
		fireEvent.pointerUp(window);
		expect(onSelectMode).not.toHaveBeenCalled();
		expect(overlayEl()).not.toBeNull();

		fireEvent.click(q('[data-major-mode="agent"]')!);
		expect(onSelectMode).toHaveBeenCalledWith("agent");
		expect(overlayEl()).toBeNull();

		onSelectMode.mockClear();
		fireEvent.pointerDown(trigger, { button: 0, clientX: 1120 });
		mockArcRowRect(500, 340);
		fireEvent.pointerMove(window, { clientX: 1190 });
		expect(isFocused("agent")).toBe("true");
		advance(ARC_HOLD_THRESHOLD_MS + 40);
		fireEvent.pointerUp(window);
		expect(onSelectMode).toHaveBeenCalledWith("agent");
	});

	it("supports full keyboard navigation (ArrowLeft, ArrowRight, Enter, Space, 1-5, Escape)", () => {
		const onSelectMode = vi.fn();
		render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} />);
		const trigger = triggerEl();

		fireEvent.click(trigger);
		key("ArrowLeft");
		expect(isFocused("code")).toBe("true");
		key("ArrowLeft");
		expect(isFocused("browser")).toBe("true");
		key("Enter");
		expect(onSelectMode).toHaveBeenLastCalledWith("browser");
		expect(overlayEl()).toBeNull();

		fireEvent.click(trigger);
		key("Home");
		key("ArrowLeft");
		expect(isFocused("desktop")).toBe("true");
		key(" ");
		expect(onSelectMode).toHaveBeenLastCalledWith("desktop");

		fireEvent.click(trigger);
		key("2");
		expect(onSelectMode).toHaveBeenLastCalledWith("code");
		expect(overlayEl()).toBeNull();

		onSelectMode.mockClear();
		fireEvent.click(trigger);
		key("ArrowRight");
		key("Escape");
		expect(onSelectMode).not.toHaveBeenCalled();
		expect(overlayEl()).toBeNull();
	});

	it("supports controlled open/onOpenChange, Workspace PortalContainer, and prefers-reduced-motion", () => {
		installMatchMedia((query) => query.includes("prefers-reduced-motion"));
		const onSelectMode = vi.fn();
		const onOpenChange = vi.fn();
		const portalRoot = document.createElement("div");
		portalRoot.setAttribute("data-workspace", "");
		document.body.appendChild(portalRoot);

		try {
			const wrap = (open: boolean) => (
				<PortalContainer.Provider value={portalRoot}>
					<ModeArcSwitcher mode="writing" open={open} onOpenChange={onOpenChange} onSelectMode={onSelectMode} />
				</PortalContainer.Provider>
			);
			const { rerender } = render(wrap(false));
			expect(overlayEl(portalRoot)).toBeNull();
			fireEvent.click(triggerEl());
			expect(onOpenChange).toHaveBeenCalledWith(true);

			rerender(wrap(true));
			const overlay = overlayEl(portalRoot)!;
			expect(overlay).not.toBeNull();
			const writeCard = q<HTMLButtonElement>('[data-major-mode="writing"]', overlay)!;
			expect([writeCard.dataset.arcFocused, writeCard.dataset.modeHotkey, writeCard.style.transition]).toEqual(["true", "4", "none"]);
		} finally {
			portalRoot.remove();
		}
	});

	it("opens on solo Ctrl hold (>=250ms), switches on 1–5 or arrow+release, and never hijacks Ctrl+C or modal dialogs", () => {
		vi.useFakeTimers();
		const onSelectMode = vi.fn();
		render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} />);

		// Quick Ctrl+C (<250ms) cancels the hold timer and never opens the switcher.
		fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
		advance(100);
		fireEvent.keyDown(window, { key: "c", code: "KeyC", ctrlKey: true });
		advance(CTRL_HOLD_THRESHOLD_MS + 50);
		expect(overlayEl()).toBeNull();
		fireEvent.keyUp(window, { key: "Control", ctrlKey: false });

		// Solo Ctrl hold >=250ms opens the compact bar; pressing 2 while holding Ctrl commits Code immediately.
		fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
		advance(CTRL_HOLD_THRESHOLD_MS - 10);
		expect(overlayEl()).toBeNull();
		advance(20);
		expect(overlayEl()).not.toBeNull();
		fireEvent.keyDown(window, { key: "2", code: "Digit2", ctrlKey: true });
		expect(onSelectMode).toHaveBeenCalledTimes(1);
		expect(onSelectMode).toHaveBeenCalledWith("code");
		expect(overlayEl()).toBeNull();
		fireEvent.keyUp(window, { key: "Control", ctrlKey: false });

		// Solo Ctrl hold -> release without choosing dismisses without switching.
		onSelectMode.mockClear();
		fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
		advance(CTRL_HOLD_THRESHOLD_MS + 10);
		expect(overlayEl()).not.toBeNull();
		fireEvent.keyUp(window, { key: "Control", ctrlKey: false });
		expect(onSelectMode).not.toHaveBeenCalled();
		expect(overlayEl()).toBeNull();

		// Solo Ctrl hold -> ArrowRight -> release commits the focused mode (writing).
		fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
		advance(CTRL_HOLD_THRESHOLD_MS + 10);
		expect(overlayEl()).not.toBeNull();
		fireEvent.keyDown(window, { key: "ArrowRight", ctrlKey: true });
		expect(isFocused("writing")).toBe("true");
		fireEvent.keyUp(window, { key: "Control", ctrlKey: false });
		expect(onSelectMode).toHaveBeenCalledWith("writing");
		expect(overlayEl()).toBeNull();

		// Slow Ctrl+C after 250ms closes the bar without preventing the keystroke from reaching terminals/editors.
		onSelectMode.mockClear();
		fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
		advance(CTRL_HOLD_THRESHOLD_MS + 10);
		expect(overlayEl()).not.toBeNull();
		const ctrlC = new KeyboardEvent("keydown", { key: "c", code: "KeyC", ctrlKey: true, cancelable: true });
		act(() => {
			window.dispatchEvent(ctrlC);
		});
		expect(ctrlC.defaultPrevented).toBe(false);
		expect(overlayEl()).toBeNull();
		expect(onSelectMode).not.toHaveBeenCalled();
		fireEvent.keyUp(window, { key: "Control", ctrlKey: false });

		// Does not open when an aria-modal dialog is active.
		const modal = document.createElement("div");
		modal.setAttribute("aria-modal", "true");
		document.body.appendChild(modal);
		try {
			fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
			advance(CTRL_HOLD_THRESHOLD_MS + 50);
			expect(overlayEl()).toBeNull();
			fireEvent.keyUp(window, { key: "Control", ctrlKey: false });
		} finally {
			modal.remove();
		}
	});
});

describe("surfaceContext", () => {
	it("returns empty string for empty chips and preserves message verbatim in prependSurfaceContext", () => {
		expect(formatSurfaceContextPrefix([])).toBe("");
		expect(prependSurfaceContext("Fix the race condition.", [])).toBe("Fix the race condition.");
		expect(contextPictures([]).size).toBe(0);
	});

	it("formats all 7 chip kinds cleanly without leaking raw base64 into text prefix", () => {
		const chips: SurfaceContextChip[] = [
			{
				id: "c1",
				kind: "code-selection",
				label: "api.ts:42-68",
				dismissible: true,
				file: "apps/web/src/api.ts",
				startLine: 42,
				endLine: 68,
				snippet: "export async function fetchToken() {\n  return refresh();\n}",
			},
			{
				id: "c2",
				kind: "writing-range",
				label: "sec2.tex:18-24",
				file: "paper/sec2.tex",
				startLine: 18,
				endLine: 24,
				snippet: "\\section{Method}\nWe introduce a </context> guard.",
			},
			{
				id: "c3",
				kind: "compile-error",
				label: "Undefined control sequence",
				file: "paper/sec2.tex",
				startLine: 21,
				snippet: "l.21 \\badcmd",
			},
			{ id: "c4", kind: "browser-url", label: "localhost:5173/login", url: "http://localhost:5173/login?next=%2Fapp" },
			{
				id: "c5",
				kind: "browser-pin",
				label: 'button.submit "Sign in"',
				url: "http://localhost:5173/login",
				selector: "form > button.submit",
				box: { x: 0.42, y: 0.18, width: 0.25, height: 0.08 },
				image: { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==", name: "pin.png" },
			},
			{ id: "c6", kind: "desktop-display", label: "mac-studio · Display 1" },
			{
				id: "c7",
				kind: "desktop-frame",
				label: "Desktop crop",
				box: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
				image: { mimeType: "image/jpeg", data: "data:image/jpeg;base64,/9j/4AAQSkZJRg==" },
			},
		];

		const prefix = formatSurfaceContextPrefix(chips);
		expect(prefix.startsWith("<workspace_context>\n")).toBe(true);
		expect(prefix.endsWith("\n</workspace_context>")).toBe(true);
		for (const part of [
			'kind="code-selection" label="api.ts:42-68" file="apps/web/src/api.ts" lines="42-68"',
			'kind="compile-error" label="Undefined control sequence" file="paper/sec2.tex" lines="21"',
			'kind="browser-url" label="localhost:5173/login" url="http://localhost:5173/login?next=%2Fapp" />',
			'selector="form &gt; button.submit"',
			'label="button.submit &quot;Sign in&quot;"',
			'box="x=0.42,y=0.18,w=0.25,h=0.08"',
			'image="pin.png (image/png)"',
			'image="image/jpeg"',
			"We introduce a <\\/context> guard.",
		])
			expect(prefix).toContain(part);
		expect(prefix).not.toContain("iVBORw0KGgoAAAANSUhEUg==");
		expect(prefix).not.toContain("/9j/4AAQSkZJRg==");
		expect(prependSurfaceContext("Please inspect this button.", chips)).toBe(`${prefix}\n\nPlease inspect this button.`);
	});

	it("extracts and normalizes attached images by chip, and drops none silently", () => {
		const chips: SurfaceContextChip[] = [
			{ id: "pin-1", kind: "browser-pin", label: "Pin 1", image: { mimeType: "image/png", data: "AAA111" } },
			{ id: "pin-dup", kind: "browser-pin", label: "Duplicate", image: { mimeType: "image/png", data: "data:image/png;base64,AAA111" } },
			{
				id: "frame-data-url",
				kind: "desktop-frame",
				label: "Frame",
				image: { mimeType: "IMAGE/WEBP", data: "data:image/webp;base64,BBB222" },
			},
			{ id: "invalid-mime", kind: "desktop-frame", label: "Not an image", image: { mimeType: "text/plain", data: "CCC333" } },
			{ id: "empty-data", kind: "desktop-frame", label: "Empty", image: { mimeType: "image/png", data: "   " } },
		];
		expect([...contextPictures(chips)]).toEqual([
			["pin-1", { type: "image", mimeType: "image/png", data: "AAA111" }],
			["pin-dup", { type: "image", mimeType: "image/png", data: "AAA111" }],
			["frame-data-url", { type: "image", mimeType: "image/webp", data: "BBB222" }],
		]);

		const manyChips: SurfaceContextChip[] = Array.from({ length: LIMITS.maxAgentImages + 5 }, (_, i) => ({
			id: `f-${i}`,
			kind: "desktop-frame",
			label: `Frame ${i}`,
			image: { mimeType: "image/png", data: `BASE64_${i}` },
		}));
		expect(contextPictures(manyChips).size).toBe(LIMITS.maxAgentImages + 5);
	});
});

describe("reviewComments", () => {
	it("computes deterministic multi-hunk diffs for replacements, insertions, and deletions", () => {
		expect(computeDiffHunks("same\nfile\n", "same\nfile\n")).toEqual([]);
		const hunks = computeDiffHunks(
			"line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\n",
			"line 1\nline 2 edited\nline 3\ninserted A\ninserted B\nline 4\nline 5\nline 7\n",
		);
		expect(hunks).toHaveLength(3);
		expect(hunks[0]).toMatchObject({
			index: 0,
			oldStart: 2,
			oldCount: 1,
			newStart: 2,
			newCount: 1,
			oldLines: ["line 2"],
			newLines: ["line 2 edited"],
		});
		expect(hunks[1]).toMatchObject({
			index: 1,
			oldStart: 4,
			oldCount: 0,
			newStart: 4,
			newCount: 2,
			oldLines: [],
			newLines: ["inserted A", "inserted B"],
		});
		expect(hunks[2]).toMatchObject({ index: 2, oldStart: 6, oldCount: 1, newStart: 8, newCount: 0, oldLines: ["line 6"], newLines: [] });
	});

	it("reverts a single hunk cleanly while preserving all sibling hunks, and restores exact original when all are reverted", () => {
		const [original, modified] = ["a\nb\nc\nd\ne\nf\n", "a\nB1\nB2\nc\nd\nF\n"];
		const hunks = computeDiffHunks(original, modified);
		expect(hunks).toHaveLength(2);

		const afterRevert0 = revertSingleHunk(original, modified, hunks[0]!);
		expect(afterRevert0).toBe("a\nb\nc\nd\nF\n");
		expect(revertSingleHunk(original, modified, hunks[1]!)).toBe("a\nB1\nB2\nc\nd\ne\nf\n");

		const remaining = computeDiffHunks(original, afterRevert0);
		expect(remaining).toHaveLength(1);
		expect(revertSingleHunk(original, afterRevert0, remaining[0]!)).toBe(original);
		expect(revertSingleHunk(original, afterRevert0, hunks[1]!)).toBe(original);
	});

	it("handles empty-file insertions, full-file deletions, pure insertion/deletion pairs, and CRLF preservation on revert", () => {
		const insertHunks = computeDiffHunks("", "first\nsecond\n");
		expect(insertHunks).toHaveLength(1);
		expect(revertSingleHunk("", "first\nsecond\n", insertHunks[0]!)).toBe("");

		const origCrlf = "one\r\ntwo\r\nthree\r\n";
		const deleteHunks = computeDiffHunks(origCrlf, "");
		expect(deleteHunks).toHaveLength(1);
		expect(revertSingleHunk(origCrlf, "", deleteHunks[0]!)).toBe(origCrlf);

		const modCrlf = "one\r\nTWO\r\nthree\r\nFOUR\r\n";
		const crlfHunks = computeDiffHunks(origCrlf, modCrlf);
		expect(crlfHunks).toHaveLength(2);
		expect(revertSingleHunk(origCrlf, modCrlf, crlfHunks[1]!)).toBe("one\r\nTWO\r\nthree\r\n");

		const pairHunks = computeDiffHunks("a\nb\nc\nd", "a\nx\ny\nb\nd");
		expect(pairHunks).toHaveLength(2);
		expect(revertSingleHunk("a\nb\nc\nd", "a\nx\ny\nb\nd", pairHunks[0]!)).toBe("a\nb\nd");
		expect(revertSingleHunk("a\nb\nc\nd", "a\nx\ny\nb\nd", pairHunks[1]!)).toBe("a\nx\ny\nb\nc\nd");
	});

	it("formats batched inline review comments across multiple files sorted by line with safe code fences", () => {
		expect(formatReviewCommentsPrompt([])).toBe("");
		expect(formatReviewCommentsPrompt([{ id: "blank", file: "a.ts", startLine: 1, endLine: 1, text: "   ", createdAt: 1 }])).toBe("");

		const singlePrompt = formatReviewCommentsPrompt([
			{ id: "r1", file: "src/auth.ts", startLine: 14, endLine: 14, text: "Guard against expired tokens here.", createdAt: 100 },
		]);
		for (const part of [
			"Please address this inline review comment:",
			"### `src/auth.ts`",
			"1. **Line 14 (`src/auth.ts:14`)**",
			"Guard against expired tokens here.",
		]) {
			expect(singlePrompt).toContain(part);
		}

		const batched: ReviewComment[] = [
			{
				id: "c2",
				file: "src/auth.ts",
				startLine: 42,
				endLine: 48,
				snippet: "const token = await refresh();",
				text: "Deduplicate concurrent refresh calls.",
				createdAt: 200,
			},
			{ id: "c1", file: "src/auth.ts", startLine: 10, endLine: 10, text: "Narrow this return type.", createdAt: 300 },
			{
				id: "c3",
				file: "docs/README.md",
				startLine: 5,
				endLine: 9,
				snippet: "```ts\nconsole.log('hi');\n```",
				text: "Update the example to match the new signature.",
				createdAt: 150,
			},
		];
		const prompt = formatReviewCommentsPrompt(batched);
		expect(prompt).toContain("Please address these 3 inline review comments across 2 files:");
		const idxLine10 = prompt.indexOf("Line 10 (`src/auth.ts:10`)");
		expect(idxLine10).toBeGreaterThan(-1);
		expect(prompt.indexOf("Lines 42–48 (`src/auth.ts:42-48`)")).toBeGreaterThan(idxLine10);
		expect(prompt).toContain("````\n```ts\nconsole.log('hi');\n```\n````");
	});
});

describe("CompanionAgentPane", () => {
	const SESSIONS: CompanionSessionOption[] = [
		{ id: "s1", label: "Fix auth token refresh race", detail: "main · pika", mark: "working" },
		{ id: "s2", label: "Draft section 2 proofs", detail: "paper", mark: "idle" },
		{ id: "s3", label: "Investigate browser CDP leak", detail: "feat/cdp", mark: "waiting" },
	];

	const openMenu = async () => {
		fireEvent.click(q<HTMLButtonElement>("[data-companion-session-picker]")!);
		return waitFor(() => {
			const el = q("[data-companion-session-menu]");
			expect(el).not.toBeNull();
			return el!;
		});
	};

	it("renders 340px docked panel with 44px top strip on the ground of the page, hosts children, and collapses cleanly", () => {
		const onCollapse = vi.fn();
		const paneEl = (open = true) => (
			<CompanionAgentPane open={open} sessions={SESSIONS} activeSessionId="s1" onSelectSession={vi.fn()} onCollapse={onCollapse}>
				<div data-testid="embedded-thread">Embedded AgentThreadView</div>
			</CompanionAgentPane>
		);
		const { rerender } = render(paneEl());

		const pane = q("[data-companion-agent]")!;
		expect(pane).not.toBeNull();
		expect(pane.style.width).toBe(`${DEFAULT_COMPANION_WIDTH}px`);
		for (const cls of ["border-l", "border-line", "bg-page"]) expect(pane.className).toContain(cls);
		expect(pane.textContent).not.toMatch(FORBIDDEN_GLYPHS);
		expect(q("[data-companion-header]", pane)?.className).toContain("h-11");
		expect(screen.getByTestId("embedded-thread")).toBeTruthy();
		expect(q("[data-companion-session-picker]", pane)?.textContent).toContain("Fix auth token refresh race");

		fireEvent.click(q<HTMLButtonElement>("[data-toggle-companion]", pane)!);
		expect(onCollapse).toHaveBeenCalledTimes(1);
		rerender(paneEl(false));
		expect(q("[data-companion-agent]")).toBeNull();
	});

	it("at the top of the window is a drag region of the desktop app, and leaves its button to the bar beside it", () => {
		const frame = (darwinDesktop: boolean) => (
			<SidebarFrameProvider
				column={{ open: false, onOpenChange: vi.fn(), width: null, onWidthChange: vi.fn() }}
				darwinDesktop={darwinDesktop}
				root={null}
			>
				<CompanionAgentPane
					atWindowTop
					sessions={SESSIONS}
					activeSessionId="s1"
					width={340}
					onWidthChange={vi.fn()}
					onSelectSession={vi.fn()}
					onNewSession={vi.fn()}
				/>
			</SidebarFrameProvider>
		);
		const { rerender } = render(frame(true));
		const header = q("[data-companion-header]")!;
		expect([
			header.hasAttribute("data-electron-drag"),
			header.hasAttribute("data-shell-titlebar"),
			header.className.includes("h-11"),
		]).toEqual([true, false, true]);
		expect(q("[data-toggle-companion]")).toBeNull();
		// The rule for drag regions frees only buttons and fields in them, in the order of the page.
		for (const button of [q("[data-companion-session-picker]")!, q("[data-companion-new]")!])
			expect([button.tagName, header.contains(button)]).toEqual(["BUTTON", true]);
		const handle = q("[data-companion-resize]")!;
		expect(header.compareDocumentPosition(handle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(handle.className).toContain("[-webkit-app-region:no-drag]");
		rerender(frame(false));
		expect(q("[data-companion-header]")!.hasAttribute("data-electron-drag")).toBe(false);
	});

	it("switches bound sessions and creates a new session via the Base UI dropdown menu", async () => {
		const [onSelectSession, onNewSession] = [vi.fn(), vi.fn()];
		render(
			<CompanionAgentPane
				sessions={SESSIONS}
				activeSessionId="s1"
				onSelectSession={onSelectSession}
				onNewSession={onNewSession}
				onCollapse={vi.fn()}
			>
				<div>Thread body</div>
			</CompanionAgentPane>,
		);

		const menu = await openMenu();
		for (const s of SESSIONS) expect(within(menu).getByText(s.label)).toBeTruthy();
		expect(menu.textContent).not.toMatch(FORBIDDEN_GLYPHS);

		fireEvent.click(q('[data-companion-session-option="s2"]', menu)!);
		expect(onSelectSession).toHaveBeenCalledTimes(1);
		expect(onSelectSession).toHaveBeenCalledWith("s2");

		fireEvent.click(q("[data-companion-new-session]", await openMenu())!);
		expect(onNewSession).toHaveBeenCalledTimes(1);
	});

	it("has the dot of a working agent only while its session works", () => {
		const paneEl = (activeSessionId: string) => (
			<CompanionAgentPane sessions={SESSIONS} activeSessionId={activeSessionId} onSelectSession={vi.fn()} onCollapse={vi.fn()} />
		);
		const { rerender } = render(paneEl("s1"));
		expect(q("[data-avatar-working]")).not.toBeNull();
		expect(q("[data-companion-session-picker]")!.getAttribute("aria-label")).toContain("working");
		rerender(paneEl("s3"));
		expect(q("[data-avatar-working]")).toBeNull();
		expect(q("[data-pane-mark='waiting']")).not.toBeNull();
	});

	it("supports optional drag resizing clamped within minWidth and maxWidth", () => {
		const onWidthChange = vi.fn();
		render(
			<CompanionAgentPane
				sessions={SESSIONS}
				activeSessionId="s1"
				width={340}
				minWidth={280}
				maxWidth={500}
				onWidthChange={onWidthChange}
				onSelectSession={vi.fn()}
				onCollapse={vi.fn()}
			>
				<div>Thread body</div>
			</CompanionAgentPane>,
		);

		fireEvent.pointerDown(q("[data-companion-resize]")!, { button: 0, clientX: 800 });
		for (const [clientX, expected] of [
			[740, 400],
			[100, 500],
			[1200, 280],
		] as const) {
			fireEvent.pointerMove(window, { clientX });
			expect(onWidthChange).toHaveBeenLastCalledWith(expected);
		}
		fireEvent.pointerUp(window);
	});

	it("resizes with the keys of the focused divider, keeps the width, and stops at the limits", () => {
		const Frame = () => {
			const [width, setWidth] = useState(340);
			const [open, setOpen] = useState(true);
			return (
				<>
					<button type="button" data-testid="toggle" onClick={() => setOpen(!open)} />
					<CompanionAgentPane
						open={open}
						sessions={SESSIONS}
						activeSessionId="s1"
						width={width}
						minWidth={280}
						maxWidth={500}
						onWidthChange={setWidth}
						onSelectSession={vi.fn()}
					>
						<button type="button">Thread body</button>
					</CompanionAgentPane>
				</>
			);
		};
		render(<Frame />);
		const divider = screen.getByRole("separator", { name: "Resize companion agent" });
		expect(["aria-orientation", "aria-valuemin", "aria-valuemax"].map((name) => divider.getAttribute(name))).toEqual([
			"vertical",
			"280",
			"500",
		]);
		expect(divider.compareDocumentPosition(screen.getByText("Thread body")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		divider.focus();
		expect(document.activeElement).toBe(divider);

		// The pane is right of its divider: left makes it wider.
		for (const [key, shiftKey, expected] of [
			["ArrowLeft", false, 356],
			["ArrowRight", false, 340],
			["ArrowLeft", true, 404],
			["ArrowRight", true, 340],
			["End", false, 500],
			["ArrowLeft", false, 500],
			["Home", false, 280],
			["ArrowRight", true, 280],
			["ArrowLeft", false, 296],
		] as const) {
			expect(fireEvent.keyDown(divider, { key, shiftKey })).toBe(false);
			expect([q("[data-companion-agent]")!.style.width, divider.getAttribute("aria-valuenow")]).toEqual([`${expected}px`, `${expected}`]);
		}
		expect(fireEvent.keyDown(divider, { key: "ArrowUp" })).toBe(true);

		fireEvent.click(screen.getByTestId("toggle"));
		expect(q("[data-companion-agent]")).toBeNull();
		fireEvent.click(screen.getByTestId("toggle"));
		expect(q("[data-companion-agent]")!.style.width).toBe("296px");
	});
});
