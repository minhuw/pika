// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudMessageEntry } from "../src/lib/cloud";
import { BotTranscript } from "../src/nodes/workspace/bots/BotTranscript";
import { clearScrollOffsetCache, useStickyScroll } from "../src/nodes/workspace/useStickyScroll";
import { installMatchMedia } from "./support/media";
import { installManualRaf } from "./support/workspace";

interface Geometry {
	scrollHeight: number;
	clientHeight: number;
}
interface Api {
	mutate: (options?: { forcePin?: boolean }) => void;
	scrollToBottom: (options?: { instant?: boolean }) => void;
}

function FoldHarness({ geometry, threadKey, api }: { geometry: Geometry; threadKey: string; api: Api }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	const [showMore, setShowMore] = useState(false);
	const [wrap, setWrap] = useState(false);
	const [menu, setMenu] = useState(false);
	const [replaced, setReplaced] = useState(false);
	const [approved, setApproved] = useState(false);
	const sticky = useStickyScroll({ scrollRef, contentRef, threadKey });
	api.mutate = sticky.onContentMutate;
	api.scrollToBottom = sticky.scrollToBottom;
	return (
		<div
			ref={(el) => {
				scrollRef.current = el;
				if (!el) return;
				Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => geometry.scrollHeight });
				Object.defineProperty(el, "clientHeight", { configurable: true, get: () => geometry.clientHeight });
			}}
			data-scroll=""
			data-sticky-state={`${sticky.isDetached ? "detached" : "visible"}:${sticky.hasUnread ? "unread" : "none"}`}
		>
			<div ref={contentRef}>
				<button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
					Thought
				</button>
				<div data-row="">
					{!replaced && (
						<button type="button" aria-expanded={false} data-replace="" onClick={() => setReplaced(true)}>
							Show all lines
						</button>
					)}
					{!approved && (
						<button type="button" data-approve="" onClick={() => setApproved(true)}>
							Approve
						</button>
					)}
					{replaced && <span>Expanded lines</span>}
				</div>
				<button type="button" data-copy="">
					Copy
				</button>
				<button type="button" aria-pressed={wrap} onClick={() => setWrap((value) => !value)}>
					Wrap
				</button>
				<button type="button" aria-haspopup="menu" aria-expanded={menu} data-menu="" onClick={() => setMenu((value) => !value)}>
					Menu
				</button>
				<button type="button" aria-expanded="true" data-unchanged="">
					Unchanged
				</button>
				<button type="button" data-more="" aria-expanded={showMore} onClick={() => setShowMore((value) => !value)}>
					{showMore ? "Show less" : "Show more"}
				</button>
				<div
					data-shadow-host=""
					ref={(el) => {
						if (!el || el.shadowRoot) return;
						const root = el.attachShadow({ mode: "open" });
						const button = document.createElement("button");
						button.setAttribute("data-expand-button", "");
						button.textContent = "Expand";
						root.appendChild(button);
					}}
				/>
			</div>
		</div>
	);
}

function harness(initial: Partial<Geometry> = {}) {
	const geometry: Geometry = { scrollHeight: 1200, clientHeight: 400, ...initial };
	const api: Api = { mutate: () => {}, scrollToBottom: () => {} };
	const callbacks: Array<() => void> = [];
	const OrigRO = globalThis.ResizeObserver;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(cb: ResizeObserverCallback) {
				callbacks.push(() => cb([], this as unknown as ResizeObserver));
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	const raf = installManualRaf();
	const view = render(<FoldHarness geometry={geometry} threadKey="t1" api={api} />);
	const scrollEl = view.container.querySelector<HTMLDivElement>("[data-scroll]")!;
	const state = () => scrollEl.dataset.stickyState ?? "";
	const resize = () =>
		act(() => {
			for (const cb of [...callbacks]) cb();
		});
	const frame = () =>
		act(() => {
			raf.flushFrame();
		});
	const scroll = (top: number) =>
		act(() => {
			scrollEl.scrollTop = top;
			fireEvent.scroll(scrollEl);
		});
	const mutate = (options?: { forcePin?: boolean }) =>
		act(() => {
			api.mutate(options);
		});
	const scrollToBottom = (options?: { instant?: boolean }) =>
		act(() => {
			api.scrollToBottom(options);
		});
	const setThread = (threadKey: string) => view.rerender(<FoldHarness geometry={geometry} threadKey={threadKey} api={api} />);
	const restore = () => {
		view.unmount();
		raf.restore();
		vi.stubGlobal("ResizeObserver", OrigRO);
	};
	return { view, geometry, api, scrollEl, state, resize, frame, scroll, mutate, scrollToBottom, setThread, restore };
}

describe("useStickyScroll opening rule", () => {
	beforeEach(() => {
		clearScrollOffsetCache();
		installMatchMedia((query) => query === "(prefers-reduced-motion: reduce)");
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("opening a fold stops following in the next frame, detaches without unread and keeps scrollTop", () => {
		const h = harness();
		try {
			expect(h.scrollEl.scrollTop).toBe(800);
			h.geometry.scrollHeight = 1400;
			fireEvent.click(h.view.container.querySelector("[aria-expanded='false']")!);
			h.frame();
			expect([h.scrollEl.scrollTop, h.state()]).toEqual([800, "detached:none"]);
			h.geometry.scrollHeight = 1500;
			h.resize();
			expect([h.scrollEl.scrollTop, h.state()]).toEqual([800, "detached:none"]);
		} finally {
			h.restore();
		}
	});

	it("keeps isDetached false for a short fold that leaves the end in view, but stops following", () => {
		const h = harness();
		try {
			h.geometry.scrollHeight = 1212;
			fireEvent.click(h.view.container.querySelector("[aria-expanded='false']")!);
			h.frame();
			expect([h.scrollEl.scrollTop, h.state()]).toEqual([800, "visible:none"]);
			h.geometry.scrollHeight = 1220;
			h.resize();
			expect([h.scrollEl.scrollTop, h.state()]).toEqual([800, "visible:none"]);
			h.mutate();
			expect(h.state()).toBe("visible:unread");
			h.geometry.scrollHeight = 1300;
			h.resize();
			expect([h.scrollEl.scrollTop, h.state()]).toEqual([800, "detached:unread"]);
		} finally {
			h.restore();
		}
	});

	it("does not stop or cancel a glide for Copy, Wrap, a menu or an unchanged control", () => {
		for (const selector of ["[data-copy]", "button[aria-pressed]", "[data-menu]", "[data-unchanged]"]) {
			const h = harness({ scrollHeight: 1300 });
			try {
				h.mutate();
				fireEvent.click(h.view.container.querySelector(selector)!);
				for (let i = 0; i < 20; i += 1) h.frame();
				expect([h.scrollEl.scrollTop, h.state()]).toEqual([900, "visible:none"]);
			} finally {
				h.restore();
			}
		}
	});

	it("recognises a shadow-root expander and a replaced control as opening", () => {
		const shadow = harness();
		try {
			const host = shadow.view.container.querySelector<HTMLElement>("[data-shadow-host]")!;
			const button = host.shadowRoot!.querySelector("button")!;
			shadow.geometry.scrollHeight = 1400;
			act(() => {
				button.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
			});
			shadow.frame();
			expect(shadow.state()).toBe("detached:none");
		} finally {
			shadow.restore();
		}
		const replaced = harness();
		try {
			replaced.geometry.scrollHeight = 1400;
			fireEvent.click(replaced.view.container.querySelector("[data-replace]")!);
			replaced.frame();
			expect(replaced.state()).toBe("detached:none");
		} finally {
			replaced.restore();
		}
	});

	it("resumes only on reader scroll to the end, jump/send, or shrink back into view; growth never re-pins", () => {
		const h = harness();
		try {
			h.geometry.scrollHeight = 1400;
			fireEvent.click(h.view.container.querySelector("[aria-expanded='false']")!);
			h.frame();
			h.scroll(1000);
			expect(h.state()).toBe("visible:none");
			h.geometry.scrollHeight = 1600;
			fireEvent.click(h.view.container.querySelector("[aria-expanded='true']")!);
			h.frame();
			h.scroll(900);
			h.scrollToBottom({ instant: true });
			expect(h.state()).toBe("visible:none");
			h.scroll(300);
			h.mutate({ forcePin: true });
			expect(h.state()).toBe("visible:none");
			h.scroll(300);
			h.geometry.scrollHeight = 1400;
			fireEvent.click(h.view.container.querySelector("[aria-expanded='false']")!);
			h.frame();
			expect(h.state()).toBe("detached:none");
			h.scroll(800);
			h.geometry.scrollHeight = 1200;
			fireEvent.click(h.view.container.querySelector("[aria-expanded='true']")!);
			h.frame();
			h.resize();
			expect(h.state()).toBe("visible:none");
		} finally {
			h.restore();
		}
	});

	it("marks unread only from an output notification while detached, not from growth", () => {
		const h = harness();
		try {
			h.geometry.scrollHeight = 1400;
			fireEvent.click(h.view.container.querySelector("[aria-expanded='false']")!);
			h.frame();
			h.geometry.scrollHeight = 1500;
			h.resize();
			expect(h.state()).toBe("detached:none");
			h.mutate();
			expect(h.state()).toBe("detached:unread");
		} finally {
			h.restore();
		}
	});

	it("drains the follow loop at integer-rounded scroll positions", () => {
		installMatchMedia(false);
		const h = harness({ scrollHeight: 1412 });
		try {
			let top = 1000;
			Object.defineProperty(h.scrollEl, "scrollTop", {
				configurable: true,
				get: () => top,
				set: (value: number) => {
					top = Math.round(value);
				},
			});
			h.api.scrollToBottom();
			for (let i = 0; i < 80; i += 1) h.frame();
			expect(top).toBe(1012);
			h.frame();
			expect(top).toBe(1012);
		} finally {
			h.restore();
		}
	});

	it("keeps following when an approval button vanishes and output grows", () => {
		const h = harness();
		try {
			fireEvent.click(h.view.container.querySelector("[data-approve]")!);
			h.frame();
			expect(h.state()).toBe("visible:none");
			h.mutate();
			h.geometry.scrollHeight = 1300;
			h.resize();
			expect([h.scrollEl.scrollTop, h.state()]).toEqual([900, "visible:none"]);
		} finally {
			h.restore();
		}
	});

	it("keeps the scroll offset saved by scroll events across a thread change even when the outgoing DOM is replaced", () => {
		const h = harness({ scrollHeight: 1000 });
		try {
			h.scroll(300);
			h.geometry.scrollHeight = 400;
			h.scrollEl.scrollTop = 0;
			h.setThread("t2");
			h.geometry.scrollHeight = 1000;
			h.setThread("t1");
			expect(h.scrollEl.scrollTop).toBe(300);
		} finally {
			h.restore();
		}
	});

	it("keeps a Worked fold in place in BotTranscript and offers the jump control", () => {
		const callbacks: Array<() => void> = [];
		const OrigRO = globalThis.ResizeObserver;
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(cb: ResizeObserverCallback) {
					callbacks.push(() => cb([], this as unknown as ResizeObserver));
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		const raf = installManualRaf();
		let mockScrollHeight = 1200;
		vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => mockScrollHeight);
		vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
		const entries = [
			{ id: 1, type: "message", timestamp: 1_700_000_000_000, message: { role: "user", content: "Check the release" } },
			{
				id: 2,
				type: "message",
				timestamp: 1_700_000_001_000,
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Checking the release checklist." },
						{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "README.md" } },
					],
				},
			},
			{
				id: 3,
				type: "message",
				timestamp: 1_700_000_002_000,
				message: {
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "# Carrel" }],
				},
			},
		] as unknown as CloudMessageEntry[];
		const view = render(
			<BotTranscript
				conversationId="fold-bot"
				botName="Pika Dev"
				entries={entries}
				loaded
				loading={false}
				streamingText=""
				active={false}
			/>,
		);
		try {
			const scroller = view.container.querySelector<HTMLDivElement>("[data-bot-chat-transcript]")!;
			mockScrollHeight = 1400;
			fireEvent.click(view.container.querySelector("[data-bot-worked]")!);
			act(() => raf.flushFrame());
			expect(scroller.scrollTop).toBe(800);
			const chip = view.container.querySelector<HTMLButtonElement>("[data-jump-to-bottom]")!;
			expect(chip).not.toBeNull();
			fireEvent.click(chip);
			expect(scroller.scrollTop).toBe(1000);
		} finally {
			view.unmount();
			raf.restore();
			vi.stubGlobal("ResizeObserver", OrigRO);
		}
	});
});
