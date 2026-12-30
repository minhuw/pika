/** Message and answer drafts on `@pika/outbox`: durable across reloads, single-window ownership with claim on close (`decisions.md` #11). */
import { createMemoryDocuments } from "@pika/documents/memory";
import { createMemoryDevice, type Device, isValidEntry, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { sampleMode, sampleModule } from "../src/documents/dev/sampleMode";
import type { DocumentAgents } from "../src/documents/host";
import type { AgentImage, PendingAgentUIRequest } from "../src/nodes/contract";
import { type DraftPlace, MessageDrafts, MessageDraftsContext, projectPlace } from "../src/nodes/message-drafts";
import { AskUserCard } from "../src/nodes/workspace/AskUserCard";
import { ComposerDock, type ComposerSent } from "../src/nodes/workspace/ComposerDock";
import type { SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { gitCheckout } from "./support/checkouts";
import { renderWithApi } from "./support/render";

const SERVER = "https://pika.test/u/ada/api/v1/";
const ATLAS: DraftPlace = { node: "n1", conversation: "ag-a" };
const BOREALIS: DraftPlace = { node: "n1", conversation: "ag-b" };
const PNG = "iVBORw0KGgo";
const picture = (data: string): AgentImage => ({ type: "image", data, mimeType: "image/png" });
const chip = (id: string, data?: string): SurfaceContextChip => ({
	id,
	kind: "code-selection",
	label: id,
	file: "src/a.ts",
	...(data ? { image: { mimeType: "image/png", data } } : {}),
});
const NONE = new Set<string>();

let devices: Map<string, ReturnType<typeof createMemoryDevice>>;
const later = setTimeout;
const settled = () => act(async () => void (await new Promise((resolve) => later(resolve, 0))));
const opened: { drafts: MessageDrafts; stop: () => void }[] = [];

const deviceFor = (scope = SERVER) => {
	let dev = devices.get(scope);
	if (!dev) {
		dev = createMemoryDevice(scope);
		devices.set(scope, dev);
	}
	return dev;
};

const openWindow = (scope = SERVER, overrideDevice?: (base: Device) => Device) => {
	const base = deviceFor(scope);
	const dev = overrideDevice ? overrideDevice(base) : base;
	const drafts = new MessageDrafts(new Outbox(dev, { openThrottleMs: 0, beforeUnload: false }));
	const stop = drafts.connect();
	const entry = { drafts, stop };
	opened.push(entry);
	return {
		drafts,
		close: async () => {
			stop();
			await settled();
		},
	};
};

const shown = async (drafts: MessageDrafts, place = ATLAS) => {
	drafts.field(place).read();
	await drafts.ready(place);
	await settled();
	const { text, images, chips } = drafts.field(place).read();
	return [text, images.map((image) => image.data), chips.map((item) => item.id)];
};

const liveEntries = async (scope = SERVER) => {
	const listed = await deviceFor(scope).listAll();
	return listed.rows.filter((r) => isValidEntry(r) && (r.kind === "message" || r.kind === "answer"));
};

beforeEach(() => {
	devices = new Map();
});
afterEach(() => {
	cleanup();
	for (const { stop } of opened.splice(0)) stop();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("Drafts of messages on this device", () => {
	it("keeps text, pictures and chips of each conversation over a reload", async () => {
		const win = openWindow();
		win.drafts.field(ATLAS).write("One", [picture(PNG)]);
		win.drafts.pinChip(ATLAS, chip("a.ts:L1", "data:image/png;base64,AAAA"), 24);
		win.drafts.field(BOREALIS).write("Two", []);
		await win.close();

		const next = openWindow().drafts;
		expect(await shown(next)).toEqual(["One", [PNG], ["a.ts:L1"]]);
		expect(next.chips(ATLAS)[0]?.image).toEqual({ mimeType: "image/png", data: "data:image/png;base64,AAAA" });
		expect(await shown(next, BOREALIS)).toEqual(["Two", [], []]);
	});

	it("leaves nothing behind when the owner empties the field", async () => {
		const { drafts } = openWindow();
		const field = drafts.field(ATLAS);
		field.write("One", [picture(PNG)]);
		await settled();
		expect([drafts.has(ATLAS), (await liveEntries()).length]).toEqual([true, 1]);
		field.write(" ", []);
		await settled();
		expect([drafts.has(ATLAS), await liveEntries()]).toEqual([false, []]);
	});

	it("shows an account nothing of another one, which finds its draft when it comes back", async () => {
		const ada = openWindow();
		ada.drafts.field(ATLAS).write("Of Ada", []);
		await ada.close();
		const bob = openWindow("https://pika.test/u/bob/api/v1/");
		await bob.drafts.ready(ATLAS);
		expect(bob.drafts.has(ATLAS)).toBe(false);
		bob.drafts.field(ATLAS).write("Of Bob", []);
		await bob.close();
		expect((await shown(openWindow().drafts))[0]).toBe("Of Ada");
	});

	it("goes when the node took the message, with its pictures and the chips that were sent", async () => {
		const win = openWindow();
		win.drafts.pinChip(ATLAS, chip("sent"), 24);
		win.drafts.pinChip(ATLAS, chip("not shown here"), 24);
		const sending = win.drafts.field(ATLAS).send("One", [picture(PNG)], new Set(["sent"]));
		expect(await shown(win.drafts)).toEqual(["", [], ["not shown here"]]);
		sending.taken();
		await win.close();
		expect(await shown(openWindow().drafts)).toEqual(["", [], ["not shown here"]]);
		expect(await liveEntries()).toHaveLength(1);
	});

	it("is there after a reload that came before the answer of the node, keeping its entry id on unchanged retry", async () => {
		const win = openWindow();
		const first = win.drafts.field(ATLAS).send("One", [picture(PNG)], NONE);
		expect(win.drafts.has(ATLAS)).toBe(false);
		await win.close();

		const next = openWindow().drafts;
		expect(await shown(next)).toEqual(["One", [PNG], []]);
		const retry = next.field(ATLAS).send("One", [picture(PNG)], NONE);
		expect(retry.id).toBe(first.id);
	});

	it("comes back when the send failed, above what was typed since", async () => {
		const win = openWindow();
		const field = win.drafts.field(ATLAS);
		const sending = field.send("One", [picture(PNG)], NONE);
		field.write("Two", []);
		sending.failed();
		// Typed on, before the field showed the first message.
		field.write("Two and more", []);
		expect(field.changed()).toBe(true);
		expect([field.read().text, field.read().images.length]).toEqual(["One\n\nTwo and more", 1]);
		field.write("One\n\nTwo", [picture(PNG)]);
		await win.close();
		expect(await shown(openWindow().drafts)).toEqual(["One\n\nTwo", [PNG], []]);
	});

	it("goes to the agent that was started without its message, and back to the project when none was", async () => {
		const win = openWindow();
		const project: DraftPlace = { node: "n1", conversation: "project:a" };
		win.drafts
			.field(project)
			.send("One", [picture(PNG)], NONE)
			.failed(ATLAS);
		expect([await shown(win.drafts), win.drafts.has(project)]).toEqual([["One", [PNG], []], false]);
		win.drafts.move(ATLAS, project);
		await win.close();
		const next = openWindow().drafts;
		expect([await shown(next, project), next.has(ATLAS)]).toEqual([["One", [PNG], []], false]);
	});

	it("is one for a project, whichever worktree an agent is begun in", () => {
		const repo = gitCheckout("a", "/home/me/repo");
		const place = projectPlace("n1", [repo], "/home/me/repo");
		expect(place.conversation).toBe(`project:${repo.id}`);
		const other = { ...repo, worktrees: [...repo.worktrees, { ...repo.worktrees[0]!, path: "/home/me/repo.two" }] };
		expect(projectPlace("n1", [other], "/home/me/repo.two")).toEqual(place);
		expect(projectPlace("n1", [repo], "/tmp/x").conversation).toBe("folder:/tmp/x");
	});

	it("belongs to one window while open and is claimed when that window closes (decisions.md #11)", async () => {
		const one = openWindow();
		const two = openWindow();
		const first = one.drafts.field(ATLAS);
		const second = two.drafts.field(ATLAS);
		await one.drafts.ready(ATLAS);
		await two.drafts.ready(ATLAS);
		first.write("From one", []);
		await settled();
		// Window 2 does NOT overwrite or live-share Window 1's open draft while Window 1 holds the lock.
		expect(second.read().text).toBe("");
		// Once Window 1 closes, Window 2 claims its draft cleanly.
		await one.close();
		await waitFor(() => expect(second.read().text).toBe("From one"));
		second.send("From one", [], NONE).taken();
		await settled();
		expect([second.read().text, two.drafts.has(ATLAS)]).toEqual(["", false]);
	});

	it("still has the text in this page when the storage is closed or full", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const win = openWindow(SERVER, (base) => ({
			...base,
			casWrite: async () => {
				throw new DOMException("QuotaExceededError", "QuotaExceededError");
			},
		}));
		await win.drafts.ready(ATLAS);
		win.drafts.field(ATLAS).write("One", [picture(PNG)]);
		await settled();
		expect((await shown(win.drafts))[0]).toBe("One");
		expect(win.drafts.isUnkept(picture(PNG))).toBe(true);
	});
});

const PROVIDERS: ComponentProps<typeof ComposerDock>["providers"] = [];
const composer = (drafts: MessageDrafts, props: Partial<ComponentProps<typeof ComposerDock>> = {}) => (
	<MessageDraftsContext.Provider value={drafts}>
		<ComposerDock draftPlace={ATLAS} providers={PROVIDERS} onSubmit={() => {}} {...props} />
		<button type="button" data-elsewhere="" />
	</MessageDraftsContext.Provider>
);
const area = () => document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
const elsewhere = () => act(async () => document.querySelector<HTMLElement>("[data-elsewhere]")!.focus());
const type = (text: string, into: Element = area()) => act(async () => void fireEvent.change(into, { target: { value: text } }));
const compose = async (text: string) => {
	fireEvent.compositionStart(area(), { data: "" });
	await type(text);
};

const AGENTS: DocumentAgents = {
	targets: [],
	missingAccess: () => undefined,
	activeId: "n1:ag-a",
	openAgents: () => {},
	select: () => {},
	track: () => {},
	ask: () => {},
};
const KEYS = { current: {} };
const LOADERS = { text: async () => ({ default: sampleMode }) };
function Documents({
	go,
	...props
}: Pick<ComponentProps<typeof DocumentsWorkspace>, "client" | "dock"> & { go: { open?: (id: string) => void } }) {
	const [id, setId] = useState("one");
	const column = useSidebarColumn();
	go.open = setId;
	return (
		<DocumentsWorkspace
			{...props}
			loaders={LOADERS}
			darwinDesktop={false}
			column={column}
			activityRail={null}
			documentId={id}
			onOpenDocument={(next) => next !== undefined && setId(next)}
			keysRef={KEYS}
			agents={AGENTS}
		/>
	);
}

describe("The composer with a draft", () => {
	it("never changes under the hands of somebody who writes, and claims a closed window's draft when idle", async () => {
		const here = openWindow();
		const there = openWindow();
		render(composer(here.drafts));
		await settled();
		act(() => area().focus());
		await type("Mine");
		there.drafts.field(ATLAS).write("Theirs", []);
		await there.close();
		// Still focused and typing: never overwrites under the owner's hands.
		expect(area().value).toBe("Mine");
		await elsewhere();
		await waitFor(() => expect(area().value).toContain("Mine"));
	});

	it("writes a composition when it ends", async () => {
		const win = openWindow();
		render(composer(win.drafts));
		await settled();
		await compose("nihao");
		expect(win.drafts.has(ATLAS)).toBe(false);
		await type("你好");
		await act(async () => void fireEvent.compositionEnd(area(), { data: "你好" }));
		await win.close();
		expect((await shown(openWindow().drafts))[0]).toBe("你好");
	});

	it("keeps what stands on the screen when a composition does not end", async () => {
		vi.useFakeTimers();
		const win = openWindow();
		const view = render(composer(win.drafts));
		await act(async () => void vi.advanceTimersByTime(10));
		await compose("ni");
		await act(async () => void vi.advanceTimersByTime(300));
		expect(win.drafts.field(ATLAS).read().text).toBe("ni");
		await type("nihao");
		view.unmount();
		await win.close();
		expect((await shown(openWindow().drafts))[0]).toBe("nihao");
	});

	it("keeps the message until the node has it, and gives a failed one back only when nobody writes", async () => {
		const win = openWindow();
		let answer!: { ok: () => void; no: (error: Error) => void };
		const onSubmit = (): ComposerSent => ({ taken: new Promise<void>((ok, no) => (answer = { ok, no })) });
		render(composer(win.drafts, { onSubmit }));
		await settled();
		act(() => area().focus());
		await type("One");
		await act(async () => void fireEvent.keyDown(area(), { key: "Enter" }));
		expect(area().value).toBe("");
		expect(await liveEntries()).toHaveLength(1);
		await type("Two");
		await act(async () => answer.no(new Error("offline")));
		expect(area().value).toBe("Two");
		await elsewhere();
		expect(area().value).toBe("One\n\nTwo");
		await act(async () => void fireEvent.keyDown(area(), { key: "Enter" }));
		await act(async () => answer.ok());
		await settled();
		expect([area().value, await liveEntries()]).toEqual(["", []]);
	});

	it("shows a kept picture again, and says when storage cannot keep it", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		let failWrite = true;
		const win = openWindow(SERVER, (base) => ({
			...base,
			casWrite: async (...args) => {
				if (failWrite) throw new DOMException("QuotaExceededError", "QuotaExceededError");
				return base.casWrite(...args);
			},
		}));
		await win.drafts.ready(ATLAS);
		win.drafts.field(ATLAS).write("Look", [picture(PNG)]);
		const view = render(composer(win.drafts));
		await settled();
		const chips = () => [...document.querySelectorAll("[data-composer-image-chip]")].map((item) => item.textContent);
		expect(chips()).toEqual(["PNGWill not be kept if you leave"]);
		failWrite = false;
		win.drafts.field(ATLAS).write("Look!", [picture(PNG)]);
		await waitFor(() => expect(chips()).toEqual(["PNG"]), { timeout: 2_000 });
		view.unmount();
		await win.close();
		const second = openWindow();
		render(composer(second.drafts));
		await waitFor(() => expect(chips()).toEqual(["PNG"]));
		await act(async () => void fireEvent.click(document.querySelector("[data-remove-image='0']")!));
		await second.close();
		expect(await shown(openWindow().drafts)).toEqual(["Look!", [], []]);
	});

	it.each([
		["loses the text without a place for it", undefined, ""],
		["has the text again with a draft", ATLAS, "Half a thought"],
	])("beside another document %s", async (_name, draftPlace, expected) => {
		const { drafts } = openWindow();
		const memory = createMemoryDocuments({
			modules: [sampleModule],
			seed: ["one", "two"].map((id) => ({ id, type: "text" as const, title: id, source: "A line." })),
		});
		const go: { open?: (id: string) => void } = {};
		renderWithApi(
			<WorkspaceShellProvider store={new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false })}>
				<Documents client={memory.client} go={go} dock={() => composer(drafts, { draftPlace })} />
			</WorkspaceShellProvider>,
			(async () => new Response("{}")) as typeof fetch,
		);
		await waitFor(() => expect(area()).not.toBeNull());
		await type("Half a thought");
		const before = area();
		await act(async () => go.open!("two"));
		await waitFor(() => expect(area() !== null && area() !== before).toBe(true));
		expect(area().value).toBe(expected);
	});
});

describe("Answers to a question", () => {
	const request: Extract<PendingAgentUIRequest, { method: "ask_user" }> = {
		id: "ask-1",
		method: "ask_user",
		title: "Why?",
		createdAt: 1,
		payload: { questions: [{ id: "why", prompt: "Why?", kind: "text" }] },
	};
	const card = (drafts: MessageDrafts) => (
		<MessageDraftsContext.Provider value={drafts}>
			<AskUserCard agentId="ag-a" requestId="ask-1" payload={request.payload} onSubmit={() => {}} onDismiss={() => {}} />
			<button type="button" data-elsewhere="" />
		</MessageDraftsContext.Provider>
	);
	const input = () => document.querySelector<HTMLTextAreaElement>("[data-ask-user-text-input]")!;

	it("go when the question is gone, and not before its node said so", async () => {
		const win = openWindow();
		render(card(win.drafts));
		await settled();
		await type("Because", input());
		win.drafts.answers.settle([], () => false);
		win.drafts.answers.settle([{ agentId: "ag-a", pendingRequests: [request] }], () => false);
		win.drafts.answers.settle([{ agentId: "ag-a", pendingRequests: [] }], () => true);
		expect(win.drafts.answers.read("ag-a", "ask-1")?.answers["why"]?.otherText).toBe("Because");
		win.drafts.answers.settle([{ agentId: "ag-a", pendingRequests: [] }], () => false);
		await settled();
		expect([win.drafts.answers.read("ag-a", "ask-1"), await liveEntries()]).toEqual([undefined, []]);
	});

	it("claim a closed window's answer when nobody answers here", async () => {
		const there = openWindow();
		there.drafts.answers.write("ag-a", "ask-1", {
			answers: { why: { selected: [], otherActive: true, otherText: "Theirs" } },
			note: "",
			noteOpen: false,
		});
		await there.close();
		const here = openWindow();
		render(card(here.drafts));
		await waitFor(() => expect(input().value).toBe("Theirs"));
	});
});
