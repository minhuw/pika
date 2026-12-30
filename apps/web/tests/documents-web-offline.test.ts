import { webModule } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ModeShell } from "../src/documents/mode";
import { WebController } from "../src/documents/modes/web/controller";
import { Preview } from "../src/documents/modes/web/Preview";

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const frame = () => q<HTMLIFrameElement>("iframe")!;
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** The first word of `doc-frame.html`. */
const speak = () =>
	act(
		async () =>
			void window.dispatchEvent(
				new MessageEvent("message", {
					source: frame().contentWindow,
					origin: "null",
					data: { pika: "doc-frame", type: "shell", enclosed: true },
				}),
			),
	);

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	const doc = new Y.Doc();
	webModule.initialize(doc, { title: "T" });
	const session = { doc, localOrigin: {} } as unknown as DocumentSession;
	const shell = { readOnly: false, layoutChanged() {}, notify() {} } as unknown as ModeShell;
	render(
		createElement(Preview, {
			controller: new WebController(session),
			session,
			shell,
			marks: [],
			selected: null,
			onPickElement() {},
			onPickRange() {},
			onWriting() {},
			onWritten() {},
		}),
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("says that it needs a connection, and loads by itself when that is back", async () => {
	vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
	// The browser reports its error page as loaded, and nothing in it speaks.
	fireEvent.load(frame());
	await pass(600);
	expect(q("[data-web-unreachable]")?.textContent).toContain("needs a connection");
	const failed = frame();
	await pass(4_000);
	expect(q("[data-web-hung]")).toBeNull();
	act(() => void window.dispatchEvent(new Event("online")));
	expect(frame()).not.toBe(failed);
	await speak();
	expect(q("[data-web-unreachable]")).toBeNull();
});

it("keeps trying when only the server is away, and never calls that a page that hangs", async () => {
	fireEvent.load(frame());
	await pass(7_900);
	expect(q("[data-web-unreachable]")).toBeNull();
	await pass(200);
	expect(q("[data-web-unreachable]")).not.toBeNull();
	for (let i = 0; i < 3; i++) {
		const failed = frame();
		await pass(5_100);
		expect(frame()).not.toBe(failed);
		fireEvent.load(frame());
		await pass(8_100);
		expect(q("[data-web-unreachable]")).not.toBeNull();
		expect(q("[data-web-hung]")).toBeNull();
	}
});

it("shows nothing when the frame speaks late", async () => {
	fireEvent.load(frame());
	await pass(5_000);
	await speak();
	const first = frame();
	await pass(6_000);
	expect(q("[data-web-unreachable]")).toBeNull();
	expect(frame()).toBe(first);
});
