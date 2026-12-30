// @vitest-environment jsdom

import { sourceOf } from "@pika/docs-text";
import { holds } from "@pika/docs-text/merge";
import { afterEach, expect, it } from "vitest";
import { type Decision, decideFiles, undoFileDecision } from "../src/documents/files/decisions";
import { describeCopy, makeCopy, plan, readProposals, reviewHunks } from "../src/documents/files/proposals";
import { createFileSession } from "../src/documents/files/session";
import { undoOf } from "../src/documents/modes/text/state";
import type { FileProposal, FileReview, Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import { fileChip, liveFileChip, reviewMessage } from "../src/nodes/workspace/fileReview";
import { Disk } from "./support/disk";

const path = "/repo/notes.md";
const raw = "\ufeff# Café\r\n\r\n中文 原稿\r\n\r\nSeats 120\r\n";
const copy = raw.replace("原稿", "改稿").replace("120", "96");
const info: FileProposal = {
	id: "copy",
	agentId: "writer",
	name: "Atlas",
	state: "open",
	createdAt: 1,
	updatedAt: 1,
	tree: "/work/tree",
	copyPath: "/work/tree/notes.md",
	basePath: "/work/base",
};
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const f of cleanups.splice(0)) f();
});

async function open(base = raw, proposed = copy) {
	const fault = { late: false };
	const disk = new Disk();
	disk.put(base);
	disk.put(base, info.basePath);
	disk.put(proposed, info.copyPath);
	const channel = disk.connect().channel;
	const list: FileReview = { path, mode: "review", proposals: [{ ...info }] };
	const sent: Requests["review.set"]["change"][] = [];
	const files = new NodeFiles(
		{
			...channel,
			request: async <K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> => {
				if (type === "review.list") return list as Results[K];
				if (type === "review.set") {
					const { change } = params as Requests["review.set"];
					if (change.kind === "preparePictures") expect(change.ownerHash).toBe(disk.stat(path)?.hash);
					if (change.kind === "accept" || change.kind === "reject") {
						if (fault.late) throw new Error("lost answer");
						expect(change.copyHash).toBe(disk.stat(info.copyPath)?.hash);
						expect(change.baseHash).toBe(disk.stat(info.basePath)?.hash);
						if (change.kind === "accept") expect(change.savedHash).toBe(disk.stat(path)?.hash);
						disk.put(Buffer.from(change.data, "base64url"), change.kind === "accept" ? info.basePath : info.copyPath);
					}
					sent.push(change);
					return list as Results[K];
				}
				return channel.request(type, params);
			},
		},
		{ fileReview: true },
	);
	const store = new EditorStore();
	await store.setFiles(files);
	await store.open(path);
	const key = "file:" + path;
	store.openDocument(key);
	const tab = store.tab(key) as FileTab;
	const session = createFileSession(store, tab);
	const target = { files, store, tab, session };
	cleanups.push(() => {
		session.close();
		void store.setFiles(undefined);
		files.dispose();
	});
	const snapshot = await readProposals(files, path);
	const proposal = snapshot.copies[0]!;
	const edits = () => describeCopy(proposal, session, "node").edits;
	const history: Decision[] = [];
	const decide = (action: "accept" | "reject", items = edits()) =>
		decideFiles(target, snapshot, action, items, (e) => {
			const index = history.findIndex((entry) => entry.id === e.id);
			if (index >= 0) history[index] = e;
			else history.push(e);
		});
	return { disk, store, key, edits, decide, sent, target, history, proposal, list, fault };
}

it("saves unsaved words first, keeps BOM and CRLF byte for byte, then acknowledges only the selected hunk", async () => {
	const { disk, store, key, decide, edits, history, target } = await open();
	store.editDocument(key, sourceOf(target.session.doc).toString().replace("Café", "Owner"));
	const changed = raw.replace("Café", "Owner");
	await decide("accept", [edits().at(-1)!]);
	expect(disk.writes.map((w) => w.data)).toEqual([changed, changed.replace("120", "96")]);
	expect(disk.text(info.basePath)).toBe(raw.replace("120", "96"));
	expect(disk.text(info.copyPath)).toBe(copy);
	store.editDocument(key, sourceOf(target.session.doc).toString().replace("Owner", "Later"));
	await undoFileDecision(target, history[0]!);
	expect(disk.text()).toBe(raw.replace("Café", "Later"));
});

it("keeps stale edits open in a bulk decision and never overwrites an owner edit during undo", async () => {
	const { disk, store, key, decide, edits, history, target } = await open();
	store.editDocument(key, sourceOf(target.session.doc).toString().replace("120", "140"));
	expect(edits().at(-1)).toMatchObject({ state: "outdated", current: { text: "140" } });
	const { result } = await decide("accept");
	expect(result.left).toHaveLength(1);
	expect(disk.text()).toBe(copy.replace("96", "140"));
	store.editDocument(key, sourceOf(target.session.doc).toString().replace("改稿", "新稿"));
	await expect(undoFileDecision(target, history[0]!)).rejects.toThrow(/changed/);
	expect(disk.text()).toContain("新稿");
});

it("rejects only one edit on the copy, with no writes to the file or base", async () => {
	const { disk, decide, edits } = await open();
	await decide("reject", [edits().at(-1)!]);
	expect(disk.text()).toBe(raw);
	expect(disk.text(info.basePath)).toBe(raw);
	expect(disk.text(info.copyPath)).toBe(copy.replace("96", "120"));
});

it("refuses an old press after the agent edited its copy, or the branch changed", async () => {
	const { disk, decide, list, sent } = await open();
	disk.put(copy + "again", info.copyPath);
	await expect(decide("accept")).rejects.toThrow(/proposal changed/);
	list.proposals[0]!.issue = "Different branch";
	await expect(decide("accept")).rejects.toThrow(/branch/);
	expect(disk.text()).toBe(raw);
	expect(sent).toEqual([]);
});

it("waits for composition, refuses while offline and does not acknowledge a racing write", async () => {
	const { disk, store, key, decide, sent } = await open();
	store.holdDocument(key, true);
	await expect(decide("accept")).rejects.toThrow(/typing/);
	store.holdDocument(key, false);
	disk.beforeWrite = () => disk.put(raw.replace("120", "140"));
	await expect(decide("accept")).rejects.toThrow();
	expect(disk.text()).toContain("140");
	await store.setFiles(undefined);
	await expect(decide("accept")).rejects.toThrow();
	expect(sent).toEqual([]);
});

it("never previews a stale proposal or changes what was typed elsewhere", async () => {
	const { proposal, edits } = await open();
	const owner = "added\n" + proposal.base.text.replace("120", "140");
	expect(plan(proposal, owner, new Set(edits().map((e) => e.id)), "accept").text).toBe(owner.replace("原稿", "改稿"));
});

it("prepares the copy of the selected agent and waits for the id of a new thread before preparing its own", async () => {
	const { target, list, sent } = await open();
	const selection = { path, startLine: 3, endLine: 3, snippet: "中文 原稿" };
	const current = await fileChip(target.files, selection, { agentId: "writer", sessionId: "session" });
	expect(current.file).toBe(info.copyPath);
	expect(current.label).toContain("Review copy");
	const draft = await fileChip(target.files, selection);
	expect(sent).toEqual([{ kind: "prepare", agentId: "writer", sessionId: "session" }]);
	list.proposals[0] = { ...info, agentId: "next", copyPath: "/next/tree/notes.md" };
	const { message, cwd } = await reviewMessage(target.files, { chips: [draft], text: "请修改" }, "next");
	expect(cwd).toBe(info.tree);
	expect(message).toContain('file="/next/tree/notes.md"');
	expect(message).not.toContain(path);
	expect(message).toContain("中文 原稿");
	expect(message).toContain("请修改");
	expect(sent.at(-1)).toEqual({ kind: "prepare", agentId: "next" });
	list.mode = "direct";
	expect((await fileChip(target.files, selection, { agentId: "next" })).file).toBe(path);
});

it("never silently pins the original if preparation fails", async () => {
	const { target, list } = await open();
	list.proposals[0]!.issue = "Branch changed";
	await expect(fileChip(target.files, { path }, { agentId: "writer" })).rejects.toThrow(/Branch changed/);
	await expect(reviewMessage(undefined, { chips: [], text: "Question" }, "agent")).rejects.toThrow(/Reconnect/);
});

it("does not let a press that began on the previous revision accept different words", async () => {
	const { target, edits, disk, sent } = await open();
	const old = edits();
	disk.put(copy.replace("96", "92"), info.copyPath);
	const newer = await readProposals(target.files, path);
	const { result } = await decideFiles(target, newer, "accept", old, () => {
		throw new Error("No history entry expected");
	});
	expect(result.decided).toEqual([]);
	expect(result.left).toHaveLength(old.length);
	expect(sent).toEqual([]);
	expect(disk.text()).toBe(raw);
});

it("does not offer the same old words twice on one side of a stale change", async () => {
	const { store, key, edits, proposal } = await open();
	store.editDocument(key, proposal.base.text.replace("Seats 120", "桌 104"));
	expect(edits().at(-1)).toMatchObject({ state: "outdated", current: { text: "桌 104" } });
});

it("keeps the two halves of one time and a Chinese phrase together, on separate lines", () => {
	const before = "还在服务台\n17:30";
	const changes = reviewHunks(before, "交给前台保管\n18:00");
	expect(changes.map((c) => [before.slice(c.from, c.to), c.insert])).toEqual([
		["还在服务台", "交给前台保管"],
		["17:30", "18:00"],
	]);
});

it("a live editor selection prepares nothing until Send and follows a switch in the other window", async () => {
	const { target, list, sent } = await open();
	const selection = { path, startLine: 3, endLine: 3, snippet: "中文 原稿" };
	const chip = liveFileChip(target.files, selection, { agentId: "writer", sessionId: "session" }, () => {});
	expect(chip.id).toBe("code-selection");
	expect(sent).toEqual([]);
	list.mode = "direct";
	expect((await chip.resolveForSend!()).file).toBe(path);
	expect(sent).toEqual([]);
	list.mode = "review";
	expect((await chip.resolveForSend!()).file).toBe(info.copyPath);
	expect(sent).toEqual([{ kind: "prepare", agentId: "writer", sessionId: "session" }]);
});

const planText = "# Plan\n\nSeats 120\n\nThanks\n";
const withWater = planText.replace("Thanks", "Bring water\n\nThanks");

it("retrying the inserted paragraph after a lost acknowledgement cannot insert it again", async () => {
	const f = await open(planText, withWater);
	f.store.editDocument(f.key, planText.replace("Plan", "Owner"));
	f.fault.late = true;
	await expect(f.decide("accept")).rejects.toThrow("lost answer");
	const saved = withWater.replace("Plan", "Owner");
	expect(f.disk.text()).toBe(saved);
	f.fault.late = false;
	expect((await f.decide("accept")).result.decided).toHaveLength(1);
	expect(f.disk.text()).toBe(saved);
	expect(f.disk.writes).toHaveLength(2);
});

it("keeps an Undo from before the save even if the acknowledgement never arrives", async () => {
	const f = await open();
	f.fault.late = true;
	let recorded = false;
	f.disk.beforeWrite = () => {
		recorded = !!f.history[0]?.inverse;
	};
	await expect(f.decide("accept")).rejects.toThrow("lost answer");
	expect(f.disk.text()).toBe(copy);
	expect(recorded).toBe(true);
	await undoFileDecision(f.target, f.history[0]!);
	expect(f.disk.text()).toBe(raw);
});

it("a late refusal cannot be followed by a false Reject", async () => {
	const f = await open();
	f.fault.late = true;
	await expect(f.decide("accept")).rejects.toThrow("lost answer");
	f.fault.late = false;
	await expect(f.decide("reject")).rejects.toThrow(/already.*file.*undo/i);
	expect(f.disk.text(info.copyPath)).toBe(copy);
});

it("saves again and acknowledges the right snapshot if the owner types on during Accept", async () => {
	const f = await open();
	f.disk.beforeWrite = () => {
		f.store.editDocument(f.key, sourceOf(f.target.session.doc).toString() + "\nNext line\n");
	};
	expect((await f.decide("accept")).result.decided).toHaveLength(2);
	expect(f.disk.text()).toBe(copy + "\r\nNext line\r\n");
	await undoFileDecision(f.target, f.history[0]!);
	expect(f.disk.text()).toBe(raw + "\r\nNext line\r\n");
});

it("retains each pair of rejected words for Copy in History", async () => {
	const f = await open();
	await f.decide("reject");
	expect(f.history[0]).toMatchObject({
		rejected: [
			{ before: "原", after: "改" },
			{ before: "120", after: "96" },
		],
	});
});

it("keeps one edit across arbitrary retries, independent owner changes and repeated lines", () => {
	let seed = 0xd7f856;
	const draw = (n: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return (seed >>> 8) % n;
	};
	for (let i = 0; i < 450; i++) {
		const kind = i % 3;
		const action = Math.floor(i / 3) % 3;
		const row = (s: string) => [s + "\n\n", "- " + s + "\n", "| " + s + " | 42 |\n"][kind]!;
		const repeated = row("Same").repeat(1 + draw(4));
		const head = "# Plan\n\n" + (kind === 2 ? "| Item | Count |\n| --- | --- |\n" : "");
		const prefix = head + repeated + row("Seats 120");
		const suffix = row("Thanks") + repeated + "\nEnd\n";
		const original = action === 0 ? "" : row("Old " + i);
		const insert = action === 1 ? "" : row("New " + i);
		const base = prefix + original + suffix;
		const proposed = prefix + insert + suffix;
		const where = draw(4);
		const mine = (s: string) => {
			if (where === 0) return s.replace("Plan", "Owner " + i);
			if (where === 1) return s.replace("End", "Owner " + i);
			if (where === 2) return s.replace("120", "126").replace("End", "Later");
			return s.replace("Plan", "Owner").replace("Thanks", "Thanks again");
		};
		const version = (s: string) => ({ text: s, raw: i % 2 ? "\ufeff" + s.replaceAll("\n", "\r\n") : s, hash: s });
		const p = makeCopy(info, version(base), version(proposed));
		const ids = new Set(p.changes.map((c) => c.id));
		let words = mine(base);
		const expected = mine(proposed);
		const presses = 2 + draw(5);
		for (let j = 0; j < presses; j++) {
			const r = plan(p, words, ids, "accept");
			expect(r.text, JSON.stringify({ i, where, j, base, words, proposed })).toBe(expected);
			expect(r.data).toBe(version(proposed).raw);
			expect(r.selected).toHaveLength(ids.size);
			expect(holds(r.text, base, proposed)).toBe(true);
			expect(holds(mine(base), base, proposed)).toBe(false);
			words = r.text;
		}
	}
});

it.each(["Cmd-Z", "lost answer"])("History cannot restore a paragraph twice after %s", async (how) => {
	const f = await open(withWater, planText);
	await f.decide("accept");
	const entry = f.history[0]!;
	if (how === "Cmd-Z") undoOf(f.target.session).undo();
	else await undoFileDecision(f.target, entry); // save landed, but History still offers Undo
	expect(sourceOf(f.target.session.doc).toString()).toBe(withWater);
	const now = withWater.replace("Plan", "Our plan");
	f.store.editDocument(f.key, now);
	await undoFileDecision(f.target, entry);
	expect(f.disk.text()).toBe(now);
});

it("Undo never reinserts the original beside a paragraph edited after restoring it", async () => {
	const f = await open(withWater, planText);
	await f.decide("accept");
	await undoFileDecision(f.target, f.history[0]!);
	const now = withWater.replace("Plan", "Our plan").replace("Bring water", "Bring cold water");
	f.store.editDocument(f.key, now);
	await expect(undoFileDecision(f.target, f.history[0]!)).rejects.toThrow(/changed/);
	expect(f.disk.text()).toBe(now);
});

it("keeps edits inside an inserted or restored row across retries and repeated History Undo", async () => {
	let seed = 9643;
	const draw = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
	for (let i = 0; i < 36; i++) {
		const row = (words: string) => [words + "\n\n", "- " + words + "\n", "| " + words + " | 42 |\n"][i % 3]!;
		const repeat = row("Same").repeat(1 + draw(4));
		const header = "# Plan\n\n" + (i % 3 === 2 ? "| What | How many |\n| --- | --- |\n" : "") + repeat + row("Seats 120");
		const tail = row("Thanks") + repeat;
		const base = header + tail;
		const withRow = header + row("Bring water " + i) + tail;
		const mine = withRow.replace("Plan", "My plan " + i).replace("Bring water", "Bring " + ["cold", "hot", "fresh"][draw(3)] + " water");
		const encode = (v: string) => (i % 2 ? "\ufeff" + v.replaceAll("\n", "\r\n") : v);
		const f = await open(encode(withRow), encode(base));
		await f.decide("accept");
		const entry = f.history[0]!;
		if (draw(2)) undoOf(f.target.session).undo();
		else await undoFileDecision(f.target, entry);
		f.store.editDocument(f.key, mine);
		const version = (text: string) => ({ text, raw: encode(text), hash: text });
		const p = makeCopy(info, version(base), version(withRow));
		const ids = new Set(p.changes.map((c) => c.id));
		const tries = 2 + draw(4);
		for (let j = 0; j < tries; j++) {
			expect(plan(p, mine, ids, "accept").text).toBe(mine);
			await expect(undoFileDecision(f.target, entry)).rejects.toThrow(/changed/);
			expect(f.disk.text()).toBe(encode(mine));
		}
	}
});

it.each([true, false])("records picture intent before saving only when the node offers it (%s)", async (supported) => {
	const base = "# Plan\n";
	const proposed = base + "\n![Design](design.png)\n";
	const f = await open(base, proposed);
	const live = f.list.proposals[0]!;
	live.pictures = [{ path: "design.png" }];
	if (supported) live.pictureReceipts = true;
	await f.decide("accept");
	expect(f.sent.map((change) => change.kind)).toEqual(supported ? ["preparePictures", "accept"] : ["accept"]);
	expect(f.disk.text()).toBe(proposed);
});

it("does not acknowledge a deletion while the inserted paragraph remains", async () => {
	const before = "# T\n\n\n\n| 1 | 42 |\n";
	const after = "# T\n\nBring water\n\n\n\n| 1 | 42 |\n";
	const mine = after.replace("# T", "# Title");
	const version = (text: string) => ({ text, raw: text, hash: text });
	const p = makeCopy(info, version(after), version(before));
	const deletion = plan(p, mine, new Set(p.changes.map((c) => c.id)), "accept");
	if (deletion.selected.length === p.changes.length) expect(deletion.text).toBe(before.replace("# T", "# Title"));
	else expect(deletion.text).toBe(mine);
});

it("History reports a refusal or actually removes the paragraph after a title edit", async () => {
	const before = "# T\n\n\n\n| 1 | 42 |\n";
	const after = "# T\n\nBring water\n\n\n\n| 1 | 42 |\n";
	const mine = after.replace("# T", "# Title");
	const f = await open(before, after);
	await f.decide("accept");
	f.store.editDocument(f.key, mine);
	const refused = await undoFileDecision(f.target, f.history[0]!).then(
		() => false,
		(e) => {
			expect(e.message).toMatch(/changed/);
			return true;
		},
	);
	expect(f.disk.text()).toBe(refused ? mine : before.replace("# T", "# Title"));
});

it("checks uneven gaps and repeated neighbours against a line-by-line model, in both directions", () => {
	let seed = 0x4d91b;
	const draw = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
	const gap = () => ["\n", "\n\n", "\n\n\n\n", "\n \n", "\n \n  \n \n"][draw(5)]!;
	const version = (text: string) => ({ text, raw: text, hash: text });
	let decided = 0;
	for (let i = 0; i < 900; i++) {
		const row = (text: string) => [text, "- " + text, "| " + text + " | 42 |"][Math.floor(i / 3) % 3]!;
		const before = i % 3 === 0 ? "" : row("Before " + i);
		const after = i % 3 === 1 ? "" : row("After " + i);
		const same = row("Same");
		const left = ["# T", same, same].map((s) => s + gap());
		const right = [same + gap(), same + gap(), "End\n"];
		const separator = gap();
		// Reference by construction: concatenate the actual rows, never diff them.
		const render = (middle: string, at: number) => {
			const rows = [...left, middle ? middle + separator : "", ...right];
			if (at >= 0) rows[at] = rows[at]!.replace(/Before|After|Same|End|# T/, "Owner" + i);
			return rows.join("");
		};
		for (const [old, next] of [
			[before, after],
			[after, before],
		] as const) {
			const base = render(old, -1);
			const sent = render(next, -1);
			const copy = makeCopy(info, version(base), version(sent));
			const ids = new Set(copy.changes.map((c) => c.id));
			const where = [0, 2, 3, 4, 6][draw(5)]!;
			for (const saved of [false, true]) {
				const current = saved ? next : old;
				if (!current && where === 3) continue;
				const mine = render(current, where);
				const result = plan(copy, mine, ids, "accept");
				const inside = where === 3;
				const note = JSON.stringify({ base, sent, mine, saved, where });
				expect(holds(mine, base, sent) && (!saved || inside), note).toBe(false);
				if (!result.selected.length) {
					expect(result.text, note).toBe(mine);
					continue;
				}
				expect(inside, note).toBe(false);
				expect(result.selected.length, note).toBe(ids.size);
				expect(result.text, note).toBe(render(next, where));
				decided++;
			}
		}
	}
	expect(decided).toBeGreaterThan(1800);
}, 30_000);
