import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortalContainer } from "../src/components/ui-shadcn/portal";
import { ARC_HOLD_THRESHOLD_MS, ARC_MODE_ORDER, type ModeActivityMap, ModeArcSwitcher } from "../src/nodes/chrome/ModeArcSwitcher";
import { LIMITS } from "../src/nodes/contract";
import { CompanionAgentPane, type CompanionSessionOption, DEFAULT_COMPANION_WIDTH } from "../src/nodes/workspace/CompanionAgentPane";
import { computeDiffHunks, formatReviewCommentsPrompt, type ReviewComment, revertSingleHunk } from "../src/nodes/workspace/reviewComments";
import {
	extractContextImages,
	formatSurfaceContextPrefix,
	prependSurfaceContext,
	type SurfaceContextChip,
} from "../src/nodes/workspace/surfaceContext";
import { installMatchMedia } from "./support/media";

const FORBIDDEN_GLYPHS = /[⚡🛡💬⚠⊕⊞◔✦🌐🖥✎]/u;

function mockArcRowRect(width = 500, left = 100) {
	const row = document.querySelector<HTMLElement>("[data-mode-arc-row]");
	expect(row).not.toBeNull();
	vi.spyOn(row!, "getBoundingClientRect").mockReturnValue({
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
	return row!;
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("ModeArcSwitcher", () => {
	it("renders a compact resting trigger pill with 1-word label, vector icon, and ambient other-mode dot only", () => {
		const onSelectMode = vi.fn();
		const activity: ModeActivityMap = {
			agent: { active: true, tone: "accent" },
		};
		const { rerender } = render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} activity={activity} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-mode-switcher-trigger]");
		expect(trigger).not.toBeNull();
		expect(trigger?.dataset.currentMode).toBe("agent");
		expect(trigger?.dataset.majorModeTrigger).toBe("agent");
		expect(trigger?.getAttribute("aria-haspopup")).toBe("dialog");
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		expect(trigger?.textContent).toBe("Agent");
		expect(trigger?.querySelector("svg")).not.toBeNull();
		// Activity on the *current* mode alone should not render the ambient "other" dot.
		expect(trigger?.querySelector('[data-mode-activity-dot="other"]')).toBeNull();

		// When another mode has live activity, the subtle 5px ambient dot appears.
		rerender(
			<ModeArcSwitcher
				mode="agent"
				onSelectMode={onSelectMode}
				activity={{ code: { active: true, tone: "warn" }, desktop: { active: true, tone: "ok" } }}
			/>,
		);
		const otherDot = trigger?.querySelector<HTMLElement>('[data-mode-activity-dot="other"]');
		expect(otherDot).not.toBeNull();
		expect(otherDot?.className).toContain("bg-yellow-glyph");
	});

	it("opens via quick click, renders 5 pure iconic cards in left-to-right arc order with zero subtitle/emoji clutter", () => {
		const onSelectMode = vi.fn();
		const activity: ModeActivityMap = {
			browser: { active: true, tone: "accent" },
			desktop: { active: true, tone: "ok" },
		};
		render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} activity={activity} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-mode-switcher-trigger]")!;
		fireEvent.pointerDown(trigger, { button: 0 });
		fireEvent.pointerUp(window);
		fireEvent.click(trigger);

		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		const overlay = document.querySelector<HTMLElement>("[data-mode-arc-overlay]");
		expect(overlay).not.toBeNull();
		expect(onSelectMode).not.toHaveBeenCalled();

		const cards = Array.from(overlay!.querySelectorAll<HTMLButtonElement>("[data-major-mode]"));
		expect(cards.map((c) => c.dataset.majorMode)).toEqual([...ARC_MODE_ORDER]);
		expect(cards.map((c) => c.textContent)).toEqual(["Browser", "Code", "Agent", "Write", "Desktop"]);

		// Zero subtitle, zero instruction hint, zero "active" micro-badge, zero forbidden glyphs!
		expect(overlay!.textContent).toBe("BrowserCodeAgentWriteDesktop");
		expect(overlay!.textContent).not.toMatch(/idle|ctx|enter|release|active|mode/i);
		expect(overlay!.textContent).not.toMatch(FORBIDDEN_GLYPHS);

		// Center card (`agent`) starts focused and elevated.
		expect(cards[2]?.dataset.arcFocused).toBe("true");
		expect(cards[2]?.dataset.arcCurrent).toBe("true");
		expect(cards[2]?.style.transform).toContain("scale(1.14)");
		expect(cards[2]?.style.transform).toContain("translateY(-16px)");

		// Subtle 6px activity dots render only on active modes.
		expect(cards[0]?.querySelector('[data-mode-activity-dot="browser"]')).not.toBeNull();
		expect(cards[1]?.querySelector("[data-mode-activity-dot]")).toBeNull();
		expect(cards[4]?.querySelector('[data-mode-activity-dot="desktop"]')).not.toBeNull();

		// Clicking a card commits and closes.
		fireEvent.click(cards[3]!);
		expect(onSelectMode).toHaveBeenCalledTimes(1);
		expect(onSelectMode).toHaveBeenCalledWith("writing");
		expect(document.querySelector("[data-mode-arc-overlay]")).toBeNull();
	});

	it("tracks left/right pointer sweep magnetically and cancels on backdrop click", () => {
		const onSelectMode = vi.fn();
		render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-mode-switcher-trigger]")!;
		fireEvent.click(trigger);
		mockArcRowRect(500, 100);

		const overlay = document.querySelector<HTMLElement>("[data-mode-arc-overlay]")!;
		// Sweep far left -> browser (index 0: x in [100, 200))
		fireEvent.pointerMove(window, { clientX: 140 });
		expect(overlay.querySelector('[data-major-mode="browser"]')?.getAttribute("data-arc-focused")).toBe("true");

		// Sweep slightly left -> code (index 1: x in [200, 300))
		fireEvent.pointerMove(window, { clientX: 250 });
		expect(overlay.querySelector('[data-major-mode="code"]')?.getAttribute("data-arc-focused")).toBe("true");

		// Sweep far right -> desktop (index 4: x in [500, 600))
		fireEvent.pointerMove(window, { clientX: 560 });
		expect(overlay.querySelector('[data-major-mode="desktop"]')?.getAttribute("data-arc-focused")).toBe("true");

		// Clicking the backdrop cancels without committing.
		fireEvent.click(overlay);
		expect(onSelectMode).not.toHaveBeenCalled();
		expect(document.querySelector("[data-mode-arc-overlay]")).toBeNull();
	});

	it("commits immediately on press-hold (>180ms) + pointer sweep + pointerup release, while <=180ms stays open", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-03T18:00:00Z"));
		const onSelectMode = vi.fn();
		render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-mode-switcher-trigger]")!;

		// Short press (<= 180ms) leaves overlay open so the user can still glide and click.
		fireEvent.pointerDown(trigger, { button: 0 });
		expect(document.querySelector("[data-mode-arc-overlay]")).not.toBeNull();
		act(() => {
			vi.advanceTimersByTime(100);
		});
		fireEvent.pointerUp(window);
		expect(onSelectMode).not.toHaveBeenCalled();
		expect(document.querySelector("[data-mode-arc-overlay]")).not.toBeNull();

		// Close via Escape, then perform a >180ms press-hold-sweep-release.
		fireEvent.keyDown(window, { key: "Escape" });
		expect(document.querySelector("[data-mode-arc-overlay]")).toBeNull();

		fireEvent.pointerDown(trigger, { button: 0 });
		expect(document.querySelector("[data-mode-arc-overlay]")).not.toBeNull();
		mockArcRowRect(500, 100);

		// Sweep right toward "writing" (index 3: x in [400, 500)) and hold past 180ms.
		fireEvent.pointerMove(window, { clientX: 440 });
		act(() => {
			vi.advanceTimersByTime(ARC_HOLD_THRESHOLD_MS + 40);
		});
		fireEvent.pointerUp(window);

		expect(onSelectMode).toHaveBeenCalledTimes(1);
		expect(onSelectMode).toHaveBeenCalledWith("writing");
		expect(document.querySelector("[data-mode-arc-overlay]")).toBeNull();
	});

	it("keeps overlay open on slow click without dragging and sweeps smoothly left from a right-aligned trigger", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-03T18:00:00Z"));
		const onSelectMode = vi.fn();
		render(<ModeArcSwitcher mode="code" onSelectMode={onSelectMode} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-mode-switcher-trigger]")!;

		// Deliberate >180ms click without pointer movement keeps the arc fan open instead of immediately re-committing "code".
		fireEvent.pointerDown(trigger, { button: 0, clientX: 1120 });
		expect(document.querySelector("[data-mode-arc-overlay]")).not.toBeNull();
		mockArcRowRect(500, 340);
		act(() => {
			vi.advanceTimersByTime(ARC_HOLD_THRESHOLD_MS + 80);
		});
		fireEvent.pointerUp(window);
		expect(onSelectMode).not.toHaveBeenCalled();
		expect(document.querySelector("[data-mode-arc-overlay]")).not.toBeNull();

		// Clicking the Agent card commits "agent".
		fireEvent.click(document.querySelector('[data-major-mode="agent"]')!);
		expect(onSelectMode).toHaveBeenCalledWith("agent");
		expect(document.querySelector("[data-mode-arc-overlay]")).toBeNull();

		// Sweeping slightly right while holding from a right-aligned trigger (clientX > rect.right) moves relative to start.
		onSelectMode.mockClear();
		fireEvent.pointerDown(trigger, { button: 0, clientX: 1120 });
		mockArcRowRect(500, 340);
		fireEvent.pointerMove(window, { clientX: 1190 }); // +70px -> +1 step from "code" -> "agent"
		expect(document.querySelector('[data-major-mode="agent"]')?.getAttribute("data-arc-focused")).toBe("true");
		act(() => {
			vi.advanceTimersByTime(ARC_HOLD_THRESHOLD_MS + 40);
		});
		fireEvent.pointerUp(window);
		expect(onSelectMode).toHaveBeenCalledWith("agent");
	});

	it("supports full keyboard navigation (ArrowLeft, ArrowRight, Enter, Space, 1-5, Escape)", () => {
		const onSelectMode = vi.fn();
		render(<ModeArcSwitcher mode="agent" onSelectMode={onSelectMode} />);
		const trigger = document.querySelector<HTMLButtonElement>("[data-mode-switcher-trigger]")!;

		// Open and move left twice: agent -> code -> browser, commit with Enter.
		fireEvent.click(trigger);
		fireEvent.keyDown(window, { key: "ArrowLeft" });
		expect(document.querySelector('[data-major-mode="code"]')?.getAttribute("data-arc-focused")).toBe("true");
		fireEvent.keyDown(window, { key: "ArrowLeft" });
		expect(document.querySelector('[data-major-mode="browser"]')?.getAttribute("data-arc-focused")).toBe("true");
		fireEvent.keyDown(window, { key: "Enter" });
		expect(onSelectMode).toHaveBeenLastCalledWith("browser");
		expect(document.querySelector("[data-mode-arc-overlay]")).toBeNull();

		// Open, wrap left past start -> desktop, commit with Space.
		fireEvent.click(trigger);
		fireEvent.keyDown(window, { key: "Home" });
		fireEvent.keyDown(window, { key: "ArrowLeft" });
		expect(document.querySelector('[data-major-mode="desktop"]')?.getAttribute("data-arc-focused")).toBe("true");
		fireEvent.keyDown(window, { key: " " });
		expect(onSelectMode).toHaveBeenLastCalledWith("desktop");

		// Open and select directly via digits 1..5 (left-to-right arc order).
		fireEvent.click(trigger);
		fireEvent.keyDown(window, { key: "2" });
		expect(onSelectMode).toHaveBeenLastCalledWith("code");
		expect(document.querySelector("[data-mode-arc-overlay]")).toBeNull();

		// Open and cancel with Escape.
		onSelectMode.mockClear();
		fireEvent.click(trigger);
		fireEvent.keyDown(window, { key: "ArrowRight" });
		fireEvent.keyDown(window, { key: "Escape" });
		expect(onSelectMode).not.toHaveBeenCalled();
		expect(document.querySelector("[data-mode-arc-overlay]")).toBeNull();
	});

	it("supports controlled open/onOpenChange, Workspace PortalContainer, and prefers-reduced-motion", () => {
		installMatchMedia((query) => query.includes("prefers-reduced-motion"));
		const onSelectMode = vi.fn();
		const onOpenChange = vi.fn();
		const portalRoot = document.createElement("div");
		portalRoot.setAttribute("data-workspace", "");
		document.body.appendChild(portalRoot);

		try {
			const { rerender } = render(
				<PortalContainer.Provider value={portalRoot}>
					<ModeArcSwitcher mode="writing" open={false} onOpenChange={onOpenChange} onSelectMode={onSelectMode} />
				</PortalContainer.Provider>,
			);

			expect(portalRoot.querySelector("[data-mode-arc-overlay]")).toBeNull();

			// Controlled trigger click requests open via onOpenChange.
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-mode-switcher-trigger]")!);
			expect(onOpenChange).toHaveBeenCalledWith(true);

			// External shortcut sets open={true}.
			rerender(
				<PortalContainer.Provider value={portalRoot}>
					<ModeArcSwitcher mode="writing" open={true} onOpenChange={onOpenChange} onSelectMode={onSelectMode} />
				</PortalContainer.Provider>,
			);
			const overlay = portalRoot.querySelector<HTMLElement>("[data-mode-arc-overlay]");
			expect(overlay).not.toBeNull();
			const writeCard = overlay!.querySelector<HTMLButtonElement>('[data-major-mode="writing"]')!;
			expect(writeCard.dataset.arcFocused).toBe("true");
			expect(writeCard.style.transition).toBe("none");
		} finally {
			portalRoot.remove();
		}
	});
});

describe("surfaceContext", () => {
	it("returns empty string for empty chips and preserves message verbatim in prependSurfaceContext", () => {
		expect(formatSurfaceContextPrefix([])).toBe("");
		expect(prependSurfaceContext("Fix the race condition.", [])).toBe("Fix the race condition.");
		expect(extractContextImages([])).toEqual([]);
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
			{
				id: "c4",
				kind: "browser-url",
				label: "localhost:5173/login",
				url: "http://localhost:5173/login?next=%2Fapp",
			},
			{
				id: "c5",
				kind: "browser-pin",
				label: 'button.submit "Sign in"',
				url: "http://localhost:5173/login",
				selector: "form > button.submit",
				box: { x: 0.42, y: 0.18, width: 0.25, height: 0.08 },
				image: { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==", name: "pin.png" },
			},
			{
				id: "c6",
				kind: "desktop-display",
				label: "mac-studio · Display 1",
			},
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
		expect(prefix).toContain('kind="code-selection" label="api.ts:42-68" file="apps/web/src/api.ts" lines="42-68"');
		expect(prefix).toContain('kind="compile-error" label="Undefined control sequence" file="paper/sec2.tex" lines="21"');
		expect(prefix).toContain('kind="browser-url" label="localhost:5173/login" url="http://localhost:5173/login?next=%2Fapp" />');
		expect(prefix).toContain('selector="form &gt; button.submit"');
		expect(prefix).toContain('label="button.submit &quot;Sign in&quot;"');
		expect(prefix).toContain('box="x=0.42,y=0.18,w=0.25,h=0.08"');
		expect(prefix).toContain('image="pin.png (image/png)"');
		expect(prefix).toContain('image="image/jpeg"');
		// Embedded closing tag inside snippet is neutralized.
		expect(prefix).toContain("We introduce a <\\/context> guard.");
		// Base64 payloads must never leak into the text prompt!
		expect(prefix).not.toContain("iVBORw0KGgoAAAANSUhEUg==");
		expect(prefix).not.toContain("/9j/4AAQSkZJRg==");

		const combined = prependSurfaceContext("Please inspect this button.", chips);
		expect(combined).toBe(`${prefix}\n\nPlease inspect this button.`);
	});

	it("extracts, normalizes, deduplicates, and caps attached images via extractContextImages", () => {
		const chips: SurfaceContextChip[] = [
			{
				id: "pin-1",
				kind: "browser-pin",
				label: "Pin 1",
				image: { mimeType: "image/png", data: "AAA111" },
			},
			{
				id: "pin-dup",
				kind: "browser-pin",
				label: "Duplicate",
				image: { mimeType: "image/png", data: "data:image/png;base64,AAA111" },
			},
			{
				id: "frame-data-url",
				kind: "desktop-frame",
				label: "Frame",
				image: { mimeType: "IMAGE/WEBP", data: "data:image/webp;base64,BBB222" },
			},
			{
				id: "invalid-mime",
				kind: "desktop-frame",
				label: "Not an image",
				image: { mimeType: "text/plain", data: "CCC333" },
			},
			{
				id: "empty-data",
				kind: "desktop-frame",
				label: "Empty",
				image: { mimeType: "image/png", data: "   " },
			},
		];

		expect(extractContextImages(chips)).toEqual([
			{ type: "image", mimeType: "image/png", data: "AAA111" },
			{ type: "image", mimeType: "image/webp", data: "BBB222" },
		]);

		// Enforces LIMITS.maxAgentImages cap.
		const manyChips: SurfaceContextChip[] = Array.from({ length: LIMITS.maxAgentImages + 5 }, (_, i) => ({
			id: `f-${i}`,
			kind: "desktop-frame",
			label: `Frame ${i}`,
			image: { mimeType: "image/png", data: `BASE64_${i}` },
		}));
		const extracted = extractContextImages(manyChips);
		expect(extracted).toHaveLength(LIMITS.maxAgentImages);
		expect(extracted[0]?.data).toBe("BASE64_0");
		expect(extracted[LIMITS.maxAgentImages - 1]?.data).toBe(`BASE64_${LIMITS.maxAgentImages - 1}`);
	});
});

describe("reviewComments", () => {
	it("computes deterministic multi-hunk diffs for replacements, insertions, and deletions", () => {
		expect(computeDiffHunks("same\nfile\n", "same\nfile\n")).toEqual([]);

		const original = `${["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7"].join("\n")}\n`;
		const modified = `${[
			"line 1",
			"line 2 edited",
			"line 3",
			"inserted A",
			"inserted B",
			"line 4",
			"line 5",
			// line 6 deleted
			"line 7",
		].join("\n")}\n`;

		const hunks = computeDiffHunks(original, modified);
		expect(hunks).toHaveLength(3);

		// Hunk 0: replacement on line 2
		expect(hunks[0]).toMatchObject({
			index: 0,
			oldStart: 2,
			oldCount: 1,
			newStart: 2,
			newCount: 1,
			oldLines: ["line 2"],
			newLines: ["line 2 edited"],
		});

		// Hunk 1: pure insertion between line 3 and line 4
		expect(hunks[1]).toMatchObject({
			index: 1,
			oldStart: 4,
			oldCount: 0,
			newStart: 4,
			newCount: 2,
			oldLines: [],
			newLines: ["inserted A", "inserted B"],
		});

		// Hunk 2: pure deletion of line 6 (anchored at line 8 in modified, before line 7)
		expect(hunks[2]).toMatchObject({
			index: 2,
			oldStart: 6,
			oldCount: 1,
			newStart: 8,
			newCount: 0,
			oldLines: ["line 6"],
			newLines: [],
		});
	});

	it("reverts a single hunk cleanly while preserving all sibling hunks, and restores exact original when all are reverted", () => {
		const original = `${["a", "b", "c", "d", "e", "f"].join("\n")}\n`;
		const modified = `${["a", "B1", "B2", "c", "d", "F"].join("\n")}\n`; // replaces b->B1,B2; deletes e; replaces f->F
		const hunks = computeDiffHunks(original, modified);
		expect(hunks).toHaveLength(2);

		// Revert ONLY hunk 0 (b -> B1,B2) while keeping hunk 1 (e,f -> F).
		const afterRevert0 = revertSingleHunk(original, modified, hunks[0]!);
		expect(afterRevert0).toBe(`${["a", "b", "c", "d", "F"].join("\n")}\n`);

		// Revert ONLY hunk 1 (e,f -> F) while keeping hunk 0 (b -> B1,B2).
		const afterRevert1 = revertSingleHunk(original, modified, hunks[1]!);
		expect(afterRevert1).toBe(`${["a", "B1", "B2", "c", "d", "e", "f"].join("\n")}\n`);

		// Recompute remaining hunk after reverting hunk 0, then revert it -> exact original.
		const remaining = computeDiffHunks(original, afterRevert0);
		expect(remaining).toHaveLength(1);
		expect(revertSingleHunk(original, afterRevert0, remaining[0]!)).toBe(original);

		// Even passing the stale un-recomputed hunk 1 after hunk 0 shifted lines still reverts cleanly!
		expect(revertSingleHunk(original, afterRevert0, hunks[1]!)).toBe(original);
	});

	it("handles empty-file insertions, full-file deletions, pure insertion/deletion pairs, and CRLF preservation on revert", () => {
		const inserted = "first\nsecond\n";
		const insertHunks = computeDiffHunks("", inserted);
		expect(insertHunks).toHaveLength(1);
		expect(revertSingleHunk("", inserted, insertHunks[0]!)).toBe("");

		const origCrlf = "one\r\ntwo\r\nthree\r\n";
		const deleteHunks = computeDiffHunks(origCrlf, "");
		expect(deleteHunks).toHaveLength(1);
		expect(revertSingleHunk(origCrlf, "", deleteHunks[0]!)).toBe(origCrlf);

		const modCrlf = "one\r\nTWO\r\nthree\r\nFOUR\r\n";
		const crlfHunks = computeDiffHunks(origCrlf, modCrlf);
		expect(crlfHunks).toHaveLength(2);
		expect(revertSingleHunk(origCrlf, modCrlf, crlfHunks[1]!)).toBe("one\r\nTWO\r\nthree\r\n");

		// Pure insertion + pure deletion in the same file without trailing newline.
		const origNoEol = "a\nb\nc\nd";
		const modNoEol = "a\nx\ny\nb\nd";
		const pairHunks = computeDiffHunks(origNoEol, modNoEol);
		expect(pairHunks).toHaveLength(2);
		// Revert only insertion (x, y) -> deletion of c preserved.
		expect(revertSingleHunk(origNoEol, modNoEol, pairHunks[0]!)).toBe("a\nb\nd");
		// Revert only deletion (c) -> insertion of x, y preserved.
		expect(revertSingleHunk(origNoEol, modNoEol, pairHunks[1]!)).toBe("a\nx\ny\nb\nc\nd");
	});

	it("formats batched inline review comments across multiple files sorted by line with safe code fences", () => {
		expect(formatReviewCommentsPrompt([])).toBe("");
		expect(formatReviewCommentsPrompt([{ id: "blank", file: "a.ts", startLine: 1, endLine: 1, text: "   ", createdAt: 1 }])).toBe("");

		const single: ReviewComment[] = [
			{
				id: "r1",
				file: "src/auth.ts",
				startLine: 14,
				endLine: 14,
				text: "Guard against expired tokens here.",
				createdAt: 100,
			},
		];
		const singlePrompt = formatReviewCommentsPrompt(single);
		expect(singlePrompt).toContain("Please address this inline review comment:");
		expect(singlePrompt).toContain("### `src/auth.ts`");
		expect(singlePrompt).toContain("1. **Line 14 (`src/auth.ts:14`)**");
		expect(singlePrompt).toContain("Guard against expired tokens here.");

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
			{
				id: "c1",
				file: "src/auth.ts",
				startLine: 10,
				endLine: 10,
				text: "Narrow this return type.",
				createdAt: 300,
			},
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
		// Within src/auth.ts, line 10 sorts before lines 42-48.
		const idxLine10 = prompt.indexOf("Line 10 (`src/auth.ts:10`)");
		const idxLine42 = prompt.indexOf("Lines 42–48 (`src/auth.ts:42-48`)");
		expect(idxLine10).toBeGreaterThan(-1);
		expect(idxLine42).toBeGreaterThan(idxLine10);
		// Snippet containing triple backticks gets wrapped in a 4-backtick fence.
		expect(prompt).toContain("````\n```ts\nconsole.log('hi');\n```\n````");
	});
});

describe("CompanionAgentPane", () => {
	const SESSIONS: CompanionSessionOption[] = [
		{ id: "s1", label: "Fix auth token refresh race", detail: "main · pika", mark: "working" },
		{ id: "s2", label: "Draft section 2 proofs", detail: "paper", mark: "idle" },
		{ id: "s3", label: "Investigate browser CDP leak", detail: "feat/cdp", mark: "waiting" },
	];

	it("renders 340px docked panel with 36px top strip, hosts children, and collapses cleanly", () => {
		const onSelectSession = vi.fn();
		const onCollapse = vi.fn();

		const { rerender } = render(
			<CompanionAgentPane sessions={SESSIONS} activeSessionId="s1" onSelectSession={onSelectSession} onCollapse={onCollapse}>
				<div data-testid="embedded-thread">Embedded AgentThreadView</div>
			</CompanionAgentPane>,
		);

		const pane = document.querySelector<HTMLElement>("[data-companion-agent]");
		expect(pane).not.toBeNull();
		expect(pane?.style.width).toBe(`${DEFAULT_COMPANION_WIDTH}px`);
		expect(pane?.className).toContain("border-l");
		expect(pane?.className).toContain("border-line");
		expect(pane?.className).toContain("bg-page");
		expect(pane?.textContent).not.toMatch(FORBIDDEN_GLYPHS);

		const header = pane?.querySelector<HTMLElement>("[data-companion-header]");
		expect(header?.className).toContain("h-9");
		expect(screen.getByTestId("embedded-thread")).toBeTruthy();

		const picker = pane?.querySelector<HTMLButtonElement>("[data-companion-session-picker]");
		expect(picker?.textContent).toContain("Fix auth token refresh race");

		const collapseBtn = pane!.querySelector<HTMLButtonElement>("[data-toggle-companion]")!;
		fireEvent.click(collapseBtn);
		expect(onCollapse).toHaveBeenCalledTimes(1);

		rerender(
			<CompanionAgentPane open={false} sessions={SESSIONS} activeSessionId="s1" onSelectSession={onSelectSession} onCollapse={onCollapse}>
				<div data-testid="embedded-thread">Embedded AgentThreadView</div>
			</CompanionAgentPane>,
		);
		expect(document.querySelector("[data-companion-agent]")).toBeNull();
	});

	it("switches bound sessions and creates a new session via the Base UI dropdown menu", async () => {
		const onSelectSession = vi.fn();
		const onNewSession = vi.fn();
		const onCollapse = vi.fn();

		render(
			<CompanionAgentPane
				sessions={SESSIONS}
				activeSessionId="s1"
				onSelectSession={onSelectSession}
				onNewSession={onNewSession}
				onCollapse={onCollapse}
			>
				<div>Thread body</div>
			</CompanionAgentPane>,
		);

		const picker = document.querySelector<HTMLButtonElement>("[data-companion-session-picker]")!;
		fireEvent.click(picker);

		const menu = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-companion-session-menu]");
			expect(el).not.toBeNull();
			return el!;
		});

		expect(within(menu).getByText("Fix auth token refresh race")).toBeTruthy();
		expect(within(menu).getByText("Draft section 2 proofs")).toBeTruthy();
		expect(within(menu).getByText("Investigate browser CDP leak")).toBeTruthy();
		expect(menu.textContent).not.toMatch(FORBIDDEN_GLYPHS);

		const option2 = menu.querySelector<HTMLElement>('[data-companion-session-option="s2"]')!;
		fireEvent.click(option2);
		expect(onSelectSession).toHaveBeenCalledTimes(1);
		expect(onSelectSession).toHaveBeenCalledWith("s2");

		// Re-open menu and trigger "New thread".
		fireEvent.click(picker);
		const reopened = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-companion-session-menu]");
			expect(el).not.toBeNull();
			return el!;
		});
		const newBtn = reopened.querySelector<HTMLElement>("[data-companion-new-session]")!;
		fireEvent.click(newBtn);
		expect(onNewSession).toHaveBeenCalledTimes(1);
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

		const handle = document.querySelector<HTMLElement>("[data-companion-resize]")!;
		fireEvent.pointerDown(handle, { button: 0, clientX: 800 });
		// Drag left by 60px -> wider by 60px -> 400px
		fireEvent.pointerMove(window, { clientX: 740 });
		expect(onWidthChange).toHaveBeenLastCalledWith(400);
		// Drag far left -> clamps at maxWidth 500
		fireEvent.pointerMove(window, { clientX: 100 });
		expect(onWidthChange).toHaveBeenLastCalledWith(500);
		// Drag far right -> clamps at minWidth 280
		fireEvent.pointerMove(window, { clientX: 1200 });
		expect(onWidthChange).toHaveBeenLastCalledWith(280);
		fireEvent.pointerUp(window);
	});
});
