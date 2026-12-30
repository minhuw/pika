import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from "../src/components/ui/alert-dialog";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../src/components/ui/collapsible";
import { DIALOG_BACKDROP, DIALOG_SHEET, Dialog, DialogContent, DialogTitle } from "../src/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "../src/components/ui/dropdown-menu";
import { Popover, PopoverContent } from "../src/components/ui/popover";
import { Toast, ToastProvider, ToastTitle, ToastViewport } from "../src/components/ui/toast";
import { Tooltip, TooltipContent } from "../src/components/ui/tooltip";
import { NodeGlyph } from "../src/nodes/workspace/AgentRail";
import { StatusGlyph, WORKING_RING_ANIMATION, WorkingRing } from "../src/nodes/workspace/status";
import {
	DEFAULT_MIN_HOLD_MS,
	DEFAULT_SHOW_DELAY_MS,
	type DelayedPendingOptions,
	useDelayedPending,
} from "../src/nodes/workspace/useDelayedPending";

const PendingProbe = ({ active, options }: { active: boolean; options?: DelayedPendingOptions }) => (
	<output data-testid="pending">{String(useDelayedPending(active, options))}</output>
);
const expectAll = (value: string | null | undefined, tokens: readonly string[]) => {
	for (const t of tokens) expect(value, t).toContain(t);
};

type PendingStep = [ms: number, expected?: string] | { active: boolean; options?: DelayedPendingOptions; expected?: string };

function runPending(initial: boolean, steps: PendingStep[], options?: DelayedPendingOptions) {
	vi.useFakeTimers();
	const view = render(<PendingProbe active={initial} options={options} />);
	const shown = () => view.getByTestId("pending").textContent;
	for (const s of steps) {
		if (Array.isArray(s)) {
			if (s[0] > 0)
				act(() => {
					vi.advanceTimersByTime(s[0]);
				});
			if (s[1] !== undefined) expect(shown()).toBe(s[1]);
		} else {
			view.rerender(<PendingProbe active={s.active} options={"options" in s ? s.options : options} />);
			if (s.expected !== undefined) expect(shown()).toBe(s.expected);
		}
	}
	return view;
}

function dispatchAnimationStart(el: Element, animationName: string) {
	const event = new Event("AnimationEvent" in window ? "animationstart" : "webkitAnimationStart", { bubbles: true });
	Object.defineProperty(event, "animationName", { value: animationName });
	fireEvent(el, event);
}

afterEach(() => vi.useRealTimers());

describe("useDelayedPending", () => {
	it.each<{ name: string; opts?: DelayedPendingOptions; steps: PendingStep[]; checkDefaults?: boolean; unmount?: boolean }>([
		{
			name: "suppresses fast operations that settle before the 200ms show delay",
			checkDefaults: true,
			steps: [[0, "false"], [150, "false"], { active: false }, [500, "false"]],
		},
		{
			name: "reveals after showDelayMs and enforces minHoldMs once visible",
			steps: [[199, "false"], [1, "true"], [60], { active: false, expected: "true" }, [239, "true"], [1, "false"]],
		},
		{
			name: "clears immediately when active ran longer than showDelayMs + minHoldMs",
			steps: [[200, "true"], [350], { active: false, expected: "false" }],
		},
		{
			name: "cancels a pending hide timer if active turns back on during the hold window",
			steps: [[200, "true"], [50], { active: false }, [100, "true"], { active: true }, [400, "true"]],
		},
		{
			name: "supports custom showDelayMs/minHoldMs options and instant dismissal when minHoldMs drops to 0",
			opts: { showDelayMs: 350, minHoldMs: 300 },
			unmount: true,
			steps: [
				[349, "false"],
				[1, "true"],
				{ active: false, options: { showDelayMs: 350, minHoldMs: 0 }, expected: "false" },
				{ active: true, options: { showDelayMs: 0, minHoldMs: 250 }, expected: "true" },
			],
		},
	])("$name", ({ opts, steps, checkDefaults, unmount }) => {
		if (checkDefaults) expect([DEFAULT_SHOW_DELAY_MS, DEFAULT_MIN_HOLD_MS]).toEqual([200, 300]);
		const view = runPending(true, steps, opts);
		if (unmount) view.unmount();
	});
});

describe("WorkingRing & StatusGlyph phase-sync", () => {
	it("renders a smooth SVG ring with reduced-motion fallback and phase-locks ws-working-turn animations to startTime = 0", () => {
		expect(WORKING_RING_ANIMATION).toBe("ws-working-turn");
		const { container } = render(<StatusGlyph mark="working" size={11} />);
		const host = container.querySelector<HTMLElement>('[data-pane-mark="working"]')!;
		const svg = host.querySelector<SVGSVGElement>("svg[data-working-ring]")!;
		expect([host, svg]).not.toContain(null);
		expect([host.getAttribute("role"), host.getAttribute("aria-label"), svg.getAttribute("width"), svg.getAttribute("height")]).toEqual([
			"img",
			"Working",
			"11",
			"11",
		]);
		expectAll(svg.getAttribute("class"), ["ws-working-ring", "motion-reduce:animate-none"]);
		const circles = svg.querySelectorAll("circle");
		expect([circles.length, circles[1]?.getAttribute("stroke-dasharray")]).toEqual([2, "19 28"]);

		const [matchingAnim, otherAnim] = [
			{ animationName: "ws-working-turn", startTime: 412 },
			{ animationName: "pika-fade-in", startTime: 128 },
		];
		Object.defineProperty(svg, "getAnimations", { configurable: true, value: () => [matchingAnim, otherAnim] });
		dispatchAnimationStart(svg, "blue-glyph-turn");
		expect([matchingAnim.startTime, otherAnim.startTime]).toEqual([412, 128]);
		dispatchAnimationStart(svg, "ws-working-turn");
		expect([matchingAnim.startTime, otherAnim.startTime]).toEqual([0, 128]);
	});

	it("renders WorkingRing in AgentRail NodeGlyph connecting state with subtle tone", () => {
		const { container } = render(<NodeGlyph state="connecting" />);
		const host = container.querySelector<HTMLElement>('[data-node-glyph="connecting"]')!;
		const svg = host.querySelector<SVGSVGElement>("svg[data-working-ring]")!;
		expect([host, svg]).not.toContain(null);
		expectAll(svg.getAttribute("class"), ["ws-working-ring", "text-subtle"]);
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
		expectAll(readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8"), [
			"--dur-instant:",
			"--dur-fast:",
			"--dur-normal:",
			"--dur-deliberate:",
			"--ease-out-quint:",
			"--ease-standard:",
			"--ease-exit:",
			"@keyframes pika-bubble-morph",
			"@keyframes pika-approval-check",
			"@keyframes pika-rollback-nudge",
			"@keyframes pika-hairline-sweep",
			"@keyframes pika-working-turn",
			"@media (prefers-reduced-motion: reduce)",
			"--dur-instant: 0ms;",
			"--dur-deliberate: 0ms;",
		]);
		const workspaceCss = readFileSync(resolve(process.cwd(), "src/nodes/chrome/workspace.css"), "utf8");
		expectAll(workspaceCss, ["transform: rotate(360deg);", "linear infinite"]);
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
		expectAll(container.querySelector<HTMLElement>('[data-slot="collapsible-panel"]')!.className, [
			"h-(--collapsible-panel-height)",
			"overflow-hidden",
			"data-starting-style:h-0",
			"data-ending-style:h-0",
		]);
		for (const slot of ["popover-content", "dropdown-menu-content", "tooltip-content", "toast"]) {
			expectAll(document.querySelector<HTMLElement>(`[data-slot="${slot}"]`)!.className, [
				"transition-[opacity,scale,translate]",
				"data-starting-style:opacity-0",
				"data-ending-style:opacity-0",
			]);
		}
		expectAll(DIALOG_SHEET, [
			"-translate-x-1/2 -translate-y-1/2",
			"transition-[opacity,scale,transform]",
			"data-starting-style:scale-[0.975]",
			"data-starting-style:[transform:translateY(4px)]",
		]);
		expect(DIALOG_BACKDROP).toContain("transition-[opacity]");
		for (const slot of ["dialog-content", "alert-dialog-content"]) {
			expect(document.querySelector<HTMLElement>(`[data-slot="${slot}"]`)!.className).toContain("transition-[opacity,scale,transform]");
		}
	});
});
