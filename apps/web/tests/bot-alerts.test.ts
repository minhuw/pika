import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AttentionAlerts,
	attentionAlertKey,
	attentionWorkspaceUrl,
	BotAlerts,
	useAttentionAlerts,
	useBotAlerts,
} from "../src/nodes/bot-alerts";
import type { NodesClient, NodesSnapshot, NodeView } from "../src/nodes/client";
import type { AttentionItem, BotNeedRecord } from "../src/nodes/contract";

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

const need = (id: string, count = 1, over: Partial<BotNeedRecord> = {}): BotNeedRecord => ({
	id,
	botId: "b1",
	kind: "suggestion",
	title: count === 1 ? "Nightly sweep failed" : `Nightly sweep failed ${count} times`,
	body: "The model provider could not be reached.",
	metadata: { failure: { kind: "failed", task: "a1", triggerKind: "cron", automationId: "a1", count, lastAt: 1_000 * count } },
	status: "open",
	createdAt: 1_000,
	...over,
});
const nodes = (...needs: BotNeedRecord[]) =>
	[
		{
			info: { id: "n1", name: "studio", online: true },
			bots: [{ id: "b1", name: "Release Shepherd" }],
			botNeeds: new Map([["b1", needs]]),
		},
	] as unknown as NodeView[];

describe("BotAlerts", () => {
	it("tells of an entry once: not for a further count, not after a reload", () => {
		const page = new BotAlerts();
		expect(page.update(nodes())).toEqual([]);
		expect(page.update(nodes(need("x")))).toEqual([
			{ needId: "x", botId: "b1", title: "Release Shepherd", body: "Nightly sweep failed. The model provider could not be reached." },
		]);
		expect(page.update(nodes(need("x", 2)))).toEqual([]);
		expect(new BotAlerts().update(nodes(need("x", 3)))).toEqual([]);
		// The owner dismissed it and the task fails again: a new entry, and one more alert.
		expect(page.update(nodes(need("x", 3, { status: "dismissed" }), need("y")))).toHaveLength(1);
	});

	it("tells of a webhook's run that was cut off", () => {
		const failure = { kind: "failed", task: "webhook:wh_1", triggerKind: "webhook", count: 1, lastAt: 1_000 };
		expect(new BotAlerts().update(nodes(need("w", 1, { title: "Webhook failed", metadata: { failure } }))).map((a) => a.body)).toEqual([
			"Webhook failed. The model provider could not be reached.",
		]);
	});

	it("tells of an entry from before the page was opened, and not of closed ones or of what an older node has", () => {
		const old = need("old", 1, { metadata: { workerBranch: "bot/x" } });
		expect(new BotAlerts().update(nodes(need("x"), need("z", 1, { status: "resolved" }), old)).map((a) => a.needId)).toEqual(["x"]);
	});
});

describe("useBotAlerts", () => {
	const snapshot = (epoch: number, ...needs: BotNeedRecord[]) =>
		({ status: "open", nodes: nodes(...needs).map((view) => ({ ...view, link: { kind: "ready" }, epoch })) }) as unknown as NodesSnapshot;
	const fakeClient = () => ({ capabilities: () => new Set<string>() }) as unknown as NodesClient;

	it("shows a notification once per open failure need and opens the bot on a click", () => {
		const shown: { title: string; body?: string; onclick?: () => void }[] = [];
		class FakeNotification {
			static permission = "granted";
			onclick?: () => void;
			body?: string;
			constructor(
				readonly title: string,
				options?: NotificationOptions,
			) {
				this.body = options?.body;
				shown.push(this);
			}
			close() {}
		}
		vi.stubGlobal("Notification", FakeNotification);
		const open = vi.fn();
		const client = fakeClient();
		const view = renderHook(({ snap }) => useBotAlerts(snap, client, open), { initialProps: { snap: snapshot(1) } });
		view.rerender({ snap: snapshot(1, need("x")) });
		view.rerender({ snap: snapshot(1, need("x", 2)) });
		expect(shown.map((n) => [n.title, n.body])).toEqual([
			["Release Shepherd", "Nightly sweep failed. The model provider could not be reached."],
		]);
		shown[0]!.onclick!();
		expect(open).toHaveBeenCalledWith("/workspace?bot=b1");
	});

	it("keeps an alert until the browser may show it", () => {
		const shown: string[] = [];
		class Fake {
			static permission = "default";
			constructor(readonly title: string) {
				shown.push(title);
			}
		}
		vi.stubGlobal("Notification", Fake);
		const client = fakeClient();
		const view = renderHook(({ snap }) => useBotAlerts(snap, client, vi.fn()), { initialProps: { snap: snapshot(1, need("x")) } });
		expect(shown).toEqual([]);
		Fake.permission = "granted";
		view.rerender({ snap: snapshot(1, need("x")) });
		expect(shown).toEqual(["Release Shepherd"]);
	});
});

describe("AttentionAlerts & useAttentionAlerts", () => {
	const attentionItem = (itemId: string, attentionSeq: number, over: Partial<AttentionItem> = {}): AttentionItem => ({
		id: itemId,
		itemId,
		kind: "bot_failure",
		source: "pika",
		state: "open",
		priority: "normal",
		attentionSeq,
		projRev: 1,
		botId: "b1",
		title: "Nightly sweep failed",
		body: "The model provider could not be reached.",
		createdAt: 1_000,
		updatedAt: 1_000,
		...over,
	});

	it("deduplicates across tabs by itemId + attentionSeq and resolves target routes cleanly", () => {
		const tab1 = new AttentionAlerts();
		const tab2 = new AttentionAlerts();
		const item = attentionItem("att_1", 7);

		expect(attentionAlertKey(item)).toBe("att_1@7");
		expect(attentionWorkspaceUrl({ docId: "d1", convId: "c1", botId: "b1", nodeId: "n1" })).toBe("/workspace/documents/d1");
		expect(attentionWorkspaceUrl({ convId: "c1", botId: "b1" })).toBe("/workspace/cloud/c1");
		expect(attentionWorkspaceUrl({ botId: "b1" })).toBe("/workspace?bot=b1");
		expect(attentionWorkspaceUrl({ nodeId: "n1" })).toBe("/workspace/n1");
		expect(attentionWorkspaceUrl({})).toBe("/workspace");

		expect(tab1.update([item])).toEqual([
			{
				key: "att_1@7",
				itemId: "att_1",
				attentionSeq: 7,
				kind: "bot_failure",
				title: "Nightly sweep failed",
				body: "The model provider could not be reached.",
				route: "/workspace?bot=b1",
			},
		]);
		// Same tab, second tab, and reloaded tab all deduplicate
		expect(tab1.update([item])).toEqual([]);
		expect(tab2.update([item])).toEqual([]);
		expect(new AttentionAlerts().update([item])).toEqual([]);

		// Closed items are ignored; bumped attentionSeq notifies once
		expect(tab2.update([attentionItem("att_1", 8, { state: "resolved" })])).toEqual([]);
		expect(tab2.update([attentionItem("att_1", 9)])).toHaveLength(1);
		expect(tab1.update([attentionItem("att_1", 9)])).toEqual([]);
	});

	it("shows a notification once per open AttentionItem and opens its route on click", () => {
		const shown: { title: string; body?: string; tag?: string; onclick?: () => void }[] = [];
		class FakeNotification {
			static permission = "granted";
			onclick?: () => void;
			body?: string;
			tag?: string;
			constructor(
				readonly title: string,
				options?: NotificationOptions,
			) {
				this.body = options?.body;
				this.tag = options?.tag;
				shown.push(this);
			}
			close() {}
		}
		vi.stubGlobal("Notification", FakeNotification);
		const open = vi.fn();
		const first = attentionItem("att_q", 4, { kind: "bot_question", convId: "conv_7", title: "Need your input" });
		const view = renderHook(({ items }) => useAttentionAlerts(items, open), {
			initialProps: { items: [] as AttentionItem[] },
		});
		view.rerender({ items: [first] });
		view.rerender({ items: [first] });
		expect(shown.map((n) => [n.title, n.tag])).toEqual([["Need your input", "pika-attention:att_q@4"]]);
		shown[0]!.onclick!();
		expect(open).toHaveBeenCalledWith("/workspace/cloud/conv_7");
	});
});
