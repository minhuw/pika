import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from "../src/components/ui-shadcn/alert-dialog";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../src/components/ui-shadcn/collapsible";
import { DIALOG_BACKDROP, DIALOG_SHEET, Dialog, DialogContent, DialogTitle } from "../src/components/ui-shadcn/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "../src/components/ui-shadcn/dropdown-menu";
import { Popover, PopoverContent } from "../src/components/ui-shadcn/popover";
import { Toast, ToastProvider, ToastTitle, ToastViewport } from "../src/components/ui-shadcn/toast";
import { Tooltip, TooltipContent } from "../src/components/ui-shadcn/tooltip";
import { NodeGlyph } from "../src/nodes/workspace/AgentRail";
import { StatusGlyph, WORKING_RING_ANIMATION, WorkingRing } from "../src/nodes/workspace/status";
import {
	DEFAULT_MIN_HOLD_MS,
	DEFAULT_SHOW_DELAY_MS,
	type DelayedPendingOptions,
	useDelayedPending,
} from "../src/nodes/workspace/useDelayedPending";

function PendingProbe({ active, options }: { active: boolean; options?: DelayedPendingOptions }) {
	const visible = useDelayedPending(active, options);
	return <output data-testid="pending">{String(visible)}</output>;
}

function dispatchAnimationStart(el: Element, animationName: string) {
	// React 19 listens on `webkitAnimationStart` in jsdom where `window.AnimationEvent` is absent.
	const eventType = "AnimationEvent" in window ? "animationstart" : "webkitAnimationStart";
	const event = new Event(eventType, { bubbles: true });
	Object.defineProperty(event, "animationName", { value: animationName });
	fireEvent(el, event);
}

afterEach(() => {
	vi.useRealTimers();
});

describe("useDelayedPending", () => {
	it("suppresses fast operations that settle before the 200ms show delay", () => {
		vi.useFakeTimers();
		expect(DEFAULT_SHOW_DELAY_MS).toBe(200);
		expect(DEFAULT_MIN_HOLD_MS).toBe(300);

		const { getByTestId, rerender } = render(<PendingProbe active={true} />);
		expect(getByTestId("pending").textContent).toBe("false");

		act(() => {
			vi.advanceTimersByTime(150);
		});
		expect(getByTestId("pending").textContent).toBe("false");

		// Resolves before 200ms: never flashes true even as time keeps advancing.
		rerender(<PendingProbe active={false} />);
		act(() => {
			vi.advanceTimersByTime(500);
		});
		expect(getByTestId("pending").textContent).toBe("false");
	});

	it("reveals after showDelayMs and enforces minHoldMs once visible", () => {
		vi.useFakeTimers();
		const { getByTestId, rerender } = render(<PendingProbe active={true} />);

		act(() => {
			vi.advanceTimersByTime(199);
		});
		expect(getByTestId("pending").textContent).toBe("false");

		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(getByTestId("pending").textContent).toBe("true");

		// Active finishes 60ms after becoming visible -> must hold for remaining 240ms.
		act(() => {
			vi.advanceTimersByTime(60);
		});
		rerender(<PendingProbe active={false} />);
		expect(getByTestId("pending").textContent).toBe("true");

		act(() => {
			vi.advanceTimersByTime(239);
		});
		expect(getByTestId("pending").textContent).toBe("true");

		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(getByTestId("pending").textContent).toBe("false");
	});

	it("clears immediately when active ran longer than showDelayMs + minHoldMs", () => {
		vi.useFakeTimers();
		const { getByTestId, rerender } = render(<PendingProbe active={true} />);

		act(() => {
			vi.advanceTimersByTime(200);
		});
		expect(getByTestId("pending").textContent).toBe("true");

		act(() => {
			vi.advanceTimersByTime(350);
		});
		rerender(<PendingProbe active={false} />);
		expect(getByTestId("pending").textContent).toBe("false");
	});

	it("cancels a pending hide timer if active turns back on during the hold window", () => {
		vi.useFakeTimers();
		const { getByTestId, rerender } = render(<PendingProbe active={true} />);

		act(() => {
			vi.advanceTimersByTime(200);
		});
		expect(getByTestId("pending").textContent).toBe("true");

		// Drops briefly, then re-activates before the 300ms hold completes.
		act(() => {
			vi.advanceTimersByTime(50);
		});
		rerender(<PendingProbe active={false} />);
		act(() => {
			vi.advanceTimersByTime(100);
		});
		expect(getByTestId("pending").textContent).toBe("true");

		rerender(<PendingProbe active={true} />);
		act(() => {
			vi.advanceTimersByTime(400);
		});
		expect(getByTestId("pending").textContent).toBe("true");
	});

	it("supports custom showDelayMs/minHoldMs options and instant dismissal when minHoldMs drops to 0", () => {
		vi.useFakeTimers();
		const { getByTestId, rerender, unmount } = render(<PendingProbe active={true} options={{ showDelayMs: 350, minHoldMs: 300 }} />);

		act(() => {
			vi.advanceTimersByTime(349);
		});
		expect(getByTestId("pending").textContent).toBe("false");

		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(getByTestId("pending").textContent).toBe("true");

		// Live tokens/content arrived: caller bypasses hold by dropping minHoldMs to 0.
		rerender(<PendingProbe active={false} options={{ showDelayMs: 350, minHoldMs: 0 }} />);
		expect(getByTestId("pending").textContent).toBe("false");

		// showDelayMs: 0 surfaces immediately.
		rerender(<PendingProbe active={true} options={{ showDelayMs: 0, minHoldMs: 250 }} />);
		expect(getByTestId("pending").textContent).toBe("true");
		unmount();
	});
});

describe("WorkingRing & StatusGlyph phase-sync", () => {
	it("renders a smooth SVG ring with reduced-motion fallback and phase-locks ws-working-turn animations to startTime = 0", () => {
		expect(WORKING_RING_ANIMATION).toBe("ws-working-turn");

		const { container } = render(<StatusGlyph mark="working" size={11} />);
		const host = container.querySelector<HTMLElement>('[data-pane-mark="working"]')!;
		expect(host).not.toBeNull();
		expect(host.getAttribute("role")).toBe("img");
		expect(host.getAttribute("aria-label")).toBe("Working");

		const svg = host.querySelector<SVGSVGElement>("svg[data-working-ring]")!;
		expect(svg).not.toBeNull();
		expect(svg.getAttribute("width")).toBe("11");
		expect(svg.getAttribute("height")).toBe("11");
		expect(svg.getAttribute("class")).toContain("ws-working-ring");
		expect(svg.getAttribute("class")).toContain("motion-reduce:animate-none");

		const circles = svg.querySelectorAll("circle");
		expect(circles).toHaveLength(2);
		expect(circles[1]?.getAttribute("stroke-dasharray")).toBe("19 28");

		const matchingAnim = { animationName: "ws-working-turn", startTime: 412 };
		const otherAnim = { animationName: "pika-fade-in", startTime: 128 };
		Object.defineProperty(svg, "getAnimations", {
			configurable: true,
			value: () => [matchingAnim, otherAnim],
		});

		// Legacy dead animation name must NOT reset startTime.
		dispatchAnimationStart(svg, "blue-glyph-turn");
		expect(matchingAnim.startTime).toBe(412);
		expect(otherAnim.startTime).toBe(128);

		// Matching ws-working-turn locks phase to 0 without touching unrelated animations.
		dispatchAnimationStart(svg, "ws-working-turn");
		expect(matchingAnim.startTime).toBe(0);
		expect(otherAnim.startTime).toBe(128);
	});

	it("renders WorkingRing in AgentRail NodeGlyph connecting state with subtle tone", () => {
		const { container } = render(<NodeGlyph state="connecting" />);
		const host = container.querySelector<HTMLElement>('[data-node-glyph="connecting"]')!;
		expect(host).not.toBeNull();
		const svg = host.querySelector<SVGSVGElement>("svg[data-working-ring]")!;
		expect(svg).not.toBeNull();
		expect(svg.getAttribute("class")).toContain("ws-working-ring");
		expect(svg.getAttribute("class")).toContain("text-subtle");
	});

	it("supports custom size and class overrides directly on WorkingRing", () => {
		const { container } = render(<WorkingRing size={14} className="text-muted" />);
		const svg = container.querySelector<SVGSVGElement>("svg[data-working-ring]")!;
		expect(svg.getAttribute("width")).toBe("14");
		expect(svg.getAttribute("class")).toContain("text-muted");
		expect(svg.getAttribute("class")).not.toContain("text-blue-glyph");
	});
});

describe("Motion CSS tokens & Base UI Tailwind v4 transition contracts", () => {
	it("declares motion tokens, GPU keyframes, and reduced-motion zeroing in styles.css and workspace.css", () => {
		const stylesCss = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
		for (const token of [
			"--dur-instant:",
			"--dur-fast:",
			"--dur-normal:",
			"--dur-deliberate:",
			"--ease-out-quint:",
			"--ease-standard:",
			"--ease-exit:",
		]) {
			expect(stylesCss, token).toContain(token);
		}
		for (const keyframe of [
			"@keyframes pika-bubble-morph",
			"@keyframes pika-approval-check",
			"@keyframes pika-rollback-nudge",
			"@keyframes pika-hairline-sweep",
			"@keyframes pika-working-turn",
		]) {
			expect(stylesCss, keyframe).toContain(keyframe);
		}
		expect(stylesCss).toContain("@media (prefers-reduced-motion: reduce)");
		expect(stylesCss).toContain("--dur-instant: 0ms;");
		expect(stylesCss).toContain("--dur-deliberate: 0ms;");

		const workspaceCss = readFileSync(resolve(process.cwd(), "src/nodes/chrome/workspace.css"), "utf8");
		expect(workspaceCss).toContain("transform: rotate(360deg);");
		expect(workspaceCss).toContain("linear infinite");
		expect(workspaceCss).not.toContain("steps(1036800");
	});

	it("applies verified Tailwind v4 transitions across Collapsible, Popover, DropdownMenu, Dialog, AlertDialog, Tooltip, and Toast", () => {
		const { container } = render(
			<>
				<Collapsible defaultOpen>
					<CollapsibleTrigger>Toggle</CollapsibleTrigger>
					<CollapsiblePanel>Body</CollapsiblePanel>
				</Collapsible>
				<Popover open>
					<PopoverContent>Pop</PopoverContent>
				</Popover>
				<DropdownMenu open>
					<DropdownMenuContent>
						<DropdownMenuItem>Item</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				<Dialog open>
					<DialogContent>
						<DialogTitle>Title</DialogTitle>
					</DialogContent>
				</Dialog>
				<AlertDialog open>
					<AlertDialogContent>
						<AlertDialogTitle>Confirm</AlertDialogTitle>
					</AlertDialogContent>
				</AlertDialog>
				<Tooltip open>
					<TooltipContent>Tip</TooltipContent>
				</Tooltip>
				<ToastProvider>
					<ToastViewport>
						<Toast toast={{ id: "t1", title: "Saved" } as never}>
							<ToastTitle>Saved</ToastTitle>
						</Toast>
					</ToastViewport>
				</ToastProvider>
			</>,
		);

		const panel = container.querySelector<HTMLElement>('[data-slot="collapsible-panel"]')!;
		expect(panel.className).toContain("h-(--collapsible-panel-height)");
		expect(panel.className).toContain("overflow-hidden");
		expect(panel.className).toContain("data-starting-style:h-0");
		expect(panel.className).toContain("data-ending-style:h-0");

		const popover = document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
		expect(popover.className).toContain("transition-[opacity,scale,translate]");
		expect(popover.className).toContain("data-starting-style:opacity-0");
		expect(popover.className).toContain("data-ending-style:opacity-0");

		const menu = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]')!;
		expect(menu.className).toContain("transition-[opacity,scale,translate]");
		expect(menu.className).toContain("data-starting-style:opacity-0");
		expect(menu.className).toContain("data-ending-style:opacity-0");

		const tooltip = document.querySelector<HTMLElement>('[data-slot="tooltip-content"]')!;
		expect(tooltip.className).toContain("transition-[opacity,scale,translate]");
		expect(tooltip.className).toContain("data-starting-style:opacity-0");
		expect(tooltip.className).toContain("data-ending-style:opacity-0");

		const toast = document.querySelector<HTMLElement>('[data-slot="toast"]')!;
		expect(toast.className).toContain("transition-[opacity,scale,translate]");
		expect(toast.className).toContain("data-starting-style:opacity-0");
		expect(toast.className).toContain("data-ending-style:opacity-0");

		// Dialog and AlertDialog preserve -translate-x-1/2 -translate-y-1/2 centering by animating transform instead of translate.
		expect(DIALOG_SHEET).toContain("-translate-x-1/2 -translate-y-1/2");
		expect(DIALOG_SHEET).toContain("transition-[opacity,scale,transform]");
		expect(DIALOG_SHEET).toContain("data-starting-style:scale-[0.975]");
		expect(DIALOG_SHEET).toContain("data-starting-style:[transform:translateY(4px)]");
		expect(DIALOG_BACKDROP).toContain("transition-[opacity]");

		const dialog = document.querySelector<HTMLElement>('[data-slot="dialog-content"]')!;
		expect(dialog.className).toContain("transition-[opacity,scale,transform]");
		const alertDialog = document.querySelector<HTMLElement>('[data-slot="alert-dialog-content"]')!;
		expect(alertDialog.className).toContain("transition-[opacity,scale,transform]");
	});
});
