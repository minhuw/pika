import { readFileSync } from "node:fs";
import path from "node:path";
import { webModule } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ModeShell } from "../src/documents/mode";
import webMode from "../src/documents/modes/web";
import { useWeb } from "../src/documents/modes/web/controller";
import { PageFrame } from "../src/documents/modes/web/frame";
import { Preview } from "../src/documents/modes/web/Preview";

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const frameEl = () => q<HTMLIFrameElement>("iframe")!;
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

let docIds = 0;

function mountWebPreview(source = "<h1>Hello</h1><script>window.x = 1</script>") {
	const doc = new Y.Doc();
	webModule.initialize(doc, { title: "Web test", source });
	const session = { id: `web-still-${++docIds}`, doc, localOrigin: {}, assets: {} } as unknown as DocumentSession;
	const shell = {
		readOnly: false,
		threads: [],
		changes: [],
		bind: () => () => {},
		setSelection() {},
		layoutChanged() {},
		notify() {},
		askAgent() {},
	} as unknown as ModeShell;
	const { Toolbar } = webMode;
	function Harness() {
		const controller = useWeb(session);
		return (
			<>
				{Toolbar && <Toolbar session={session} shell={shell} />}
				<Preview
					controller={controller}
					session={session}
					shell={shell}
					marks={[]}
					selected={null}
					onPickElement={() => {}}
					onPickRange={() => {}}
					onWriting={() => {}}
					onWritten={() => {}}
				/>
			</>
		);
	}
	render(<Harness />);
	const posted: Record<string, unknown>[] = [];
	const win = frameEl().contentWindow!;
	vi.spyOn(win, "postMessage").mockImplementation((msg: unknown) => {
		if (msg && typeof msg === "object") posted.push(msg as Record<string, unknown>);
	});
	const say = (data: unknown) =>
		act(async () => {
			window.dispatchEvent(new MessageEvent("message", { source: win, origin: "null", data }));
		});
	return { posted, say };
}

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
			unobserve() {}
		},
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("web preview still-first rendering", () => {
	it("announces frame readiness immediately in doc-frame.html without weakening the isEnclosed guard", () => {
		const html = readFileSync(path.resolve(process.cwd(), "public/doc-frame.html"), "utf8");
		expect(html).toContain('type: "ready"');
		expect(html).toContain('if (!isEnclosed && !message.still) throw new Error("Scripts may not run here")');
		expect(html).toContain('setAttribute("sandbox", message.still ? "allow-scripts" : "allow-scripts allow-forms")');
	});

	it("resolves PageFrame.ready on ready while keeping enclosed pending until shell arrives", async () => {
		const element = document.body.appendChild(document.createElement("iframe"));
		const pf = new PageFrame(element, () => {});
		expect(pf.started).toBe(false);

		window.dispatchEvent(
			new MessageEvent("message", { source: element.contentWindow, origin: "null", data: { pika: "doc-frame", type: "ready" } }),
		);
		expect(pf.started).toBe(true);
		await expect(Promise.race([pf.ready.then(() => "ready"), Promise.resolve().then(() => "pending")])).resolves.toBe("ready");
		await expect(Promise.race([pf.enclosed, Promise.resolve().then(() => "pending")])).resolves.toBe("pending");
		expect(pf.enclosedState).toBeUndefined();

		window.dispatchEvent(
			new MessageEvent("message", {
				source: element.contentWindow,
				origin: "null",
				data: { pika: "doc-frame", type: "shell", enclosed: false },
			}),
		);
		await expect(pf.enclosed).resolves.toBe(false);
		expect(pf.enclosedState).toBe(false);

		pf.dispose();
		element.remove();
	});

	it("draws still at once on ready, hides Use the page until enclosed=true, and never runs scripts when enclosed=false", async () => {
		const { posted, say } = mountWebPreview();
		expect(q("[aria-label='Use the page']")).toBeNull();

		await say({ pika: "doc-frame", type: "ready" });
		await pass(10);

		const renders = () => posted.filter((m) => m.pika === "doc-frame" && m.type === "render");
		expect(renders()).toHaveLength(1);
		expect(renders()[0]?.still).toBe(true);
		expect(String(renders()[0]?.html)).toContain("script-src 'nonce-");
		expect(q("[aria-label='Use the page']")).toBeNull();
		expect(q("[data-web-still]")).toBeNull();

		// Network check concludes false (e.g. WebKit/Firefox after 5 s): stays still, no scripts ever run.
		await say({ pika: "doc-frame", type: "shell", enclosed: false });
		await pass(300);
		expect(q("[aria-label='Use the page']")).toBeNull();
		expect(q("[data-web-still]")?.textContent).toContain("Scripts are off");
		expect(renders().every((r) => r.still === true)).toBe(true);
	});

	it("upgrades from still to live and shows Use the page only after enclosed resolves true", async () => {
		const { posted, say } = mountWebPreview();
		await say({ pika: "doc-frame", type: "ready" });
		await pass(10);

		const renders = () => posted.filter((m) => m.pika === "doc-frame" && m.type === "render");
		expect(renders()).toHaveLength(1);
		expect(renders()[0]?.still).toBe(true);
		expect(q("[aria-label='Use the page']")).toBeNull();

		await say({ pika: "doc-frame", type: "shell", enclosed: true });
		await pass(300);
		expect(renders().length).toBeGreaterThanOrEqual(2);
		expect(renders().at(-1)?.still).toBe(false);
		expect(String(renders().at(-1)?.html)).not.toContain("script-src 'nonce-");
		expect(q("[aria-label='Use the page']")).not.toBeNull();
	});
});
