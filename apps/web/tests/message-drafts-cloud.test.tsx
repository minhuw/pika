/** A message to a cloud conversation that was typed and not sent outlives its composer and its page. */
import { createMemoryDevice, type Device, isValidEntry, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudConversationCanvas } from "../src/cloud/CloudConversationCanvas";
import type { DownscaledCloudImage } from "../src/cloud/imageDownscaler";
import type { CloudConversationsController } from "../src/cloud/useCloudConversations";
import type { CloudConversationDetail } from "../src/lib/cloud";
import { MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import { makeController, makeConversation } from "./support/cloud";
import { firstRender, preloadWorkspace, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const field = () => q<HTMLTextAreaElement>("[data-cloud-composer-input]")!;
const type = (text: string) => act(async () => void fireEvent.change(field(), { target: { value: text } }));
const send = () => act(async () => void fireEvent.click(q("[data-cloud-send]")!));
const settled = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
const draftEntries = () =>
	Object.keys(localStorage)
		.filter((key) => key.startsWith("pika-outbox-row:"))
		.map((key) => {
			try {
				return JSON.parse(localStorage.getItem(key)!) as Record<string, unknown>;
			} catch {
				return undefined;
			}
		})
		.filter((row): row is Record<string, unknown> => Boolean(row && isValidEntry(row) && row.kind === "message"));

beforeEach(() => localStorage.clear());
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("a cloud message that was typed and not sent, in the app", () => {
	beforeAll(preloadWorkspace, 60_000);

	const reply = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
	const [A, B, CREATED] = [
		makeConversation({ id: "cc_a", name: "Alpha" }),
		makeConversation({ id: "cc_b", name: "Beta" }),
		makeConversation({ id: "cc_new", name: "Gamma" }),
	];
	/** `message` answers when a message is sent. */
	const open = async (path: string, message: () => Response | Promise<Response> = () => reply(202, "sub-1")) => {
		const fake = createFakeServer({ features: ["cloud_conversations"] });
		const all = new Map<string, CloudConversationDetail>([A, B].map((item) => [item.id, item]));
		const view = renderApp(path, async (input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://localhost");
			const method = init?.method ?? "GET";
			if (url.pathname.endsWith("/health"))
				return reply(200, { ok: true, version: "0.4.1", features: ["cloud_conversations"], cloudCapabilities: ["messages", "images"] });
			if (url.pathname.endsWith("/cloud/models")) return reply(200, makeController().models);
			const [, id, part] = /\/cloud\/conversations(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(url.pathname) ?? [];
			if (!url.pathname.includes("/cloud/conversations")) return fake.fetch(input, init);
			if (!id) {
				if (method === "GET") return reply(200, { items: [...all.values()], nextCursor: null });
				all.set(CREATED.id, CREATED);
				return reply(201, CREATED);
			}
			if (part === "messages") return method === "POST" ? message() : reply(200, { items: [], hasMoreBefore: false });
			if (method === "DELETE") return (all.delete(id), new Response(null, { status: 204 }));
			return all.has(id) ? reply(200, all.get(id)) : reply(404, { error: "not found" });
		});
		await waitFor(() => expect(field()).not.toBeNull(), firstRender);
		await waitFor(() => expect(field().disabled).toBe(false), firstRender);
		await waitFor(() => expect(q("[data-cloud-conversation-row=cc_a]")).not.toBeNull());
		return view;
	};
	const select = async (id: string) => {
		fireEvent.click(q(`[data-cloud-conversation-row=${id}]`)!);
		await waitFor(() => expect(q(`[data-cloud-conversation-canvas][data-cloud-conversation-id=${id}]`)).not.toBeNull());
	};
	const word = (id: string) => q(`[data-cloud-conversation-row=${id}] [data-agent-draft]`)?.textContent;
	const AT_A = "/workspace/cloud/cc_a";

	it("is there after another one was opened, and after a reload", async () => {
		const view = await open(AT_A);
		await type("Half a thought");
		await select("cc_b");
		expect([field().value, word("cc_a"), word("cc_b")]).toEqual(["", "Draft", undefined]);
		view.unmount();
		await open(AT_A);
		expect(field().value).toBe("Half a thought");
	});

	it("goes when the server took it", async () => {
		await open(AT_A);
		await type("Half a thought");
		await waitFor(() => expect(draftEntries()).toHaveLength(1));
		await send();
		await waitFor(() => expect(draftEntries()).toEqual([]));
		expect([field().value, word("cc_a")]).toEqual(["", undefined]);
	});

	it("stays when the send failed, also when the page goes before the answer", async () => {
		let answer!: (response: Response) => void;
		const view = await open(AT_A, () => new Promise((resolve) => (answer = resolve)));
		await type("Half a thought");
		await send();
		await waitFor(() => expect([field().value, draftEntries().length]).toEqual(["", 1]));
		view.unmount();
		const next = await open(AT_A, () => new Promise((resolve) => (answer = resolve)));
		await waitFor(() => expect(field().value).toBe("Half a thought"));
		await send();
		await act(async () => answer(reply(400, { error: "no" })));
		await waitFor(() => expect(field().value).toBe("Half a thought"));
		next.unmount();
		await open(AT_A);
		await waitFor(() => expect(field().value).toBe("Half a thought"));
	});

	it("is kept for a conversation that is not started, which has no row, and goes with its first message", async () => {
		const view = await open("/workspace/cloud");
		await type("Start with this");
		expect(q("[data-agent-draft]")).toBeNull();
		view.unmount();
		await open("/workspace/cloud");
		await waitFor(() => expect(field().value).toBe("Start with this"));
		await send();
		await waitFor(() => expect(q("[data-cloud-conversation-canvas][data-cloud-conversation-id=cc_new]")).not.toBeNull());
		await waitFor(() => expect(draftEntries()).toEqual([]));
		expect([field().value, word("cc_new")]).toEqual(["", undefined]);
	});

	it("goes to the conversation that was started without it", async () => {
		await open("/workspace/cloud", () => reply(400, { error: "no" }));
		await type("Start with this");
		await send();
		await waitFor(() => expect(q("[data-cloud-conversation-canvas][data-cloud-conversation-id=cc_new]")).not.toBeNull());
		await waitFor(() => expect(field().value).toBe("Start with this"));
		expect([word("cc_new"), draftEntries().length]).toEqual(["Draft", 1]);
	});

	it("goes with its conversation", async () => {
		await open(AT_A);
		await type("Half a thought");
		await select("cc_b");
		fireEvent.contextMenu(q("[data-cloud-conversation-item=cc_a]")!);
		const item = await waitFor(
			() => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((each) => each.textContent?.startsWith("Delete"))!,
		);
		fireEvent.click(item);
		const confirm = await waitFor(
			() =>
				[...document.querySelectorAll("[role=alertdialog] button, [role=dialog] button")].find((each) =>
					each.textContent?.startsWith("Delete"),
				)!,
		);
		await act(async () => void fireEvent.click(confirm));
		await waitFor(() => expect(draftEntries()).toEqual([]));
	});
});

describe("the pictures of a cloud message", () => {
	const picture: DownscaledCloudImage = {
		type: "image",
		name: "a.png",
		data: "AAAA",
		mimeType: "image/png",
		originalBytes: 9_000,
		encodedBase64Bytes: 4,
		downscaled: true,
	};
	const setup = (overrideDevice?: (base: Device) => Device) => {
		const base = createMemoryDevice("s");
		const device = overrideDevice ? overrideDevice(base) : base;
		const pages: MessageDrafts[] = [];
		const page = () => {
			const drafts = new MessageDrafts(new Outbox(device, { openThrottleMs: 0, beforeUnload: false }));
			pages.push(drafts);
			return drafts;
		};
		return { device, page, closeAll: () => pages.forEach((p) => p.closeHolders()) };
	};
	const canvas = (drafts: MessageDrafts, over: Partial<CloudConversationsController> = {}) => (
		<MessageDraftsContext.Provider value={drafts}>
			<CloudConversationCanvas ctrl={makeController(over)} downscaleImage={async () => picture} />
		</MessageDraftsContext.Provider>
	);
	const chips = () => [...document.querySelectorAll("[data-cloud-image-chip]")].map((item) => item.textContent);
	const attach = async () => {
		fireEvent.change(q("[data-cloud-image-input]")!, { target: { files: [new File(["x"], "a.png", { type: "image/png" })] } });
		await waitFor(() => expect(chips()).toHaveLength(1));
		await settled();
	};

	it("are there after a reload with their names, are sent, and go then", async () => {
		const { device, page, closeAll } = setup();
		const first = page();
		const view = render(canvas(first));
		await settled();
		await type("Look");
		await attach();
		const before = chips();
		view.unmount();
		first.closeHolders();
		await settled();
		const sendMessage = vi.fn(async () => {});
		const second = page();
		render(canvas(second, { sendMessage }));
		// Not without them: Send stays disabled while the holder loads its persisted draft + images.
		expect(q<HTMLButtonElement>("[data-cloud-send]")!.disabled).toBe(true);
		await waitFor(() => expect([field().value, chips()]).toEqual(["Look", before]));
		await send();
		expect(sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ message: "Look", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }),
		);
		await settled();
		const listed = await device.listAll();
		expect([chips(), listed.rows.filter((r) => isValidEntry(r) && r.kind === "message").length]).toEqual([[], 0]);
		closeAll();
	});

	it("say when they are not kept", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const { page, closeAll } = setup((base) => ({
			...base,
			casWrite: async () => {
				throw new DOMException("", "QuotaExceededError");
			},
		}));
		const drafts = page();
		render(canvas(drafts));
		await settled();
		await attach();
		await waitFor(() => expect(chips()[0]).toContain("Will not be kept if you leave"));
		closeAll();
	});
});
