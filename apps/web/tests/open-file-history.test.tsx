// @vitest-environment jsdom
/** Local file history: post-HEAD drafts, read-only Git commits, preview/restore, stale drafts, and capability gating. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import OpenFile from "../src/documents/OpenFile";
import { LocalHistoryPanel } from "../src/documents/files/LocalHistoryPanel";
import { DraftSnapshotManager, LocalHistoryController } from "../src/documents/files/localHistory";
import { loadMode, MODE_LOADERS } from "../src/documents/registry";
import { NodeRequestError } from "../src/nodes/channel";
import type { DraftEntry, GitLogEntry, Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import { Disk } from "./support/disk";
import "./support/text-document";

const PATH = "/repo/notes.md";
const KEY = `file:${PATH}`;
const CURRENT = "# Plan\n\nSeats 96\n";
const COMMIT_NEW = `a1b2c3d${"0".repeat(33)}`;
const COMMIT_OLD = `d4e5f6a${"0".repeat(33)}`;

afterEach(cleanup);
beforeAll(async () => void (await loadMode(MODE_LOADERS, "text")), 60_000);
Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10);

function todayNoon(): number {
	const date = new Date();
	date.setHours(12, 0, 0, 0);
	return date.getTime();
}

function draft(id: string, content: string, summary?: string): DraftEntry {
	return {
		id,
		timestamp: todayNoon() - 60_000,
		size: new TextEncoder().encode(content).length,
		sha256: "c".repeat(64),
		...(summary ? { summary } : {}),
	};
}

interface HistoryOptions {
	fileHistory?: boolean;
	inRepo?: boolean;
	initialContent?: string;
	commits?: GitLogEntry[];
	drafts?: DraftEntry[];
	draftContents?: Map<string, string>;
	commitContents?: Map<string, string>;
	binaryCommits?: readonly string[];
	logPageSize?: number;
	gitLog?: (
		request: Requests["git.log"],
		calls: readonly Requests["git.log"][],
	) => Promise<Results["git.log"]> | Results["git.log"] | undefined;
	gitShow?: (
		request: Requests["fs.gitShow"],
		calls: readonly Requests["fs.gitShow"][],
	) => Promise<Results["fs.gitShow"]> | Results["fs.gitShow"] | undefined;
	beforeWrite?: (request: Requests["fs.write"]) => Promise<void> | undefined;
}

function View({ store, path = PATH }: { store: EditorStore; path?: string }) {
	const { tabs, offline } = useSyncExternalStore(store.subscribe, store.getSnapshot);
	return (
		<OpenFile
			store={store}
			tab={tabs.find((item) => item.kind === "file" && item.path === path) as FileTab}
			nodeName="Studio"
			connected={!offline}
			root="/repo"
			branch="main"
			comparison={null}
			onOpenCode={() => {}}
		/>
	);
}

async function open(options: HistoryOptions = {}) {
	const disk = new Disk();
	disk.put(options.initialContent ?? CURRENT);
	const base = disk.connect();
	const commits = options.commits ?? [
		{ commit: COMMIT_NEW, timestamp: todayNoon() - 3600_000, author: "Ada", subject: "Fix caption", path: "notes.md" },
		{ commit: COMMIT_OLD, timestamp: todayNoon() - 24 * 3600_000, author: "You", subject: "Initial plan", path: "notes.md" },
	];
	const drafts = options.drafts ?? [draft("0123456789abcdef", "# Plan\n\nSeats 110\n", "Before agent edit")];
	const draftContents = options.draftContents ?? new Map([["0123456789abcdef", "# Plan\n\nSeats 110\n"]]);
	const commitContents =
		options.commitContents ??
		new Map([
			[COMMIT_NEW, "# Plan\n\nSeats 120\n"],
			[COMMIT_OLD, "# Plan\n\nSeats 80\n"],
		]);
	const calls: { type: string; params: unknown }[] = [];
	const draftSnapshotCalls: Requests["fs.draftSnapshot"][] = [];
	const gitShowCalls: Requests["fs.gitShow"][] = [];
	const gitLogCalls: Requests["git.log"][] = [];
	const draftListCalls: Requests["fs.draftList"][] = [];
	const draftReadCalls: Requests["fs.draftRead"][] = [];
	const fileHistory = options.fileHistory !== false;
	const inRepo = options.inRepo !== false;
	let headCommit = `${"e".repeat(40)}`;
	const historyTypes = new Set(["git.log", "fs.draftList", "fs.draftSnapshot", "fs.draftRead"]);
	const files = new NodeFiles(
		{
			request: async <K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> => {
				calls.push({ type, params });
				if (historyTypes.has(type) && !fileHistory) {
					throw new NodeRequestError({ code: "unsupported", message: "This node does not support file history." });
				}
				switch (type) {
					case "review.list": {
						const path = (params as { path?: string }).path;
						return (path ? { path, mode: "direct", proposals: [] } : { documents: [] }) as unknown as Results[K];
					}
					case "review.set":
						return { path: (params as { path: string }).path, mode: "direct", proposals: [] } as unknown as Results[K];
					case "git.log": {
						const request = params as Requests["git.log"];
						gitLogCalls.push(request);
						const custom = options.gitLog?.(request, gitLogCalls);
						if (custom !== undefined) return (await custom) as Results[K];
						if (!inRepo) return { ok: true, inRepo: false, headCommit: null, entries: [] } as unknown as Results[K];
						const offset = request.cursor ? Number(request.cursor.split(":")[1]) : 0;
						const limit = Math.min(request.limit ?? 50, options.logPageSize ?? 100);
						const entries = commits.slice(offset, offset + limit);
						const nextOffset = offset + entries.length;
						return {
							ok: true,
							inRepo: true,
							headCommit,
							entries,
							...(nextOffset < commits.length ? { nextCursor: `${headCommit}:${nextOffset}` } : {}),
						} as Results[K];
					}
					case "fs.draftList": {
						const request = params as Requests["fs.draftList"];
						draftListCalls.push(request);
						return { headCommit, drafts: structuredClone(drafts) } as Results[K];
					}
					case "fs.draftSnapshot": {
						const request = params as Requests["fs.draftSnapshot"];
						draftSnapshotCalls.push(request);
						const content = request.content ?? "";
						const entry: DraftEntry = {
							id: `${"f".repeat(15)}${(drafts.length % 10).toString()}`,
							timestamp: Date.now(),
							size: new TextEncoder().encode(content).length,
							sha256: "d".repeat(64),
							...(request.summary ? { summary: request.summary } : {}),
						};
						drafts.unshift(entry);
						draftContents.set(entry.id, content);
						return { recorded: true, headCommit, draft: entry } as Results[K];
					}
					case "fs.draftRead": {
						const request = params as Requests["fs.draftRead"];
						draftReadCalls.push(request);
						const content = draftContents.get(request.draftId);
						if (content === undefined) throw new NodeRequestError({ code: "not_found", message: "no draft" });
						const entry = drafts.find((item) => item.id === request.draftId);
						return {
							content,
							timestamp: entry?.timestamp ?? Date.now(),
							sha256: entry?.sha256 ?? "c".repeat(64),
							...(entry?.summary ? { summary: entry.summary } : {}),
							...(entry?.actor ? { actor: entry.actor } : {}),
						} as Results[K];
					}
					case "fs.gitShow": {
						const request = params as Requests["fs.gitShow"];
						gitShowCalls.push(request);
						const custom = options.gitShow?.(request, gitShowCalls);
						if (custom !== undefined) return (await custom) as Results[K];
						if (request.commit !== undefined) {
							if (options.binaryCommits?.includes(request.commit)) {
								return { encoding: "base64", data: "AAEC" } as Results[K];
							}
							const content = commitContents.get(request.commit);
							if (content === undefined) throw new NodeRequestError({ code: "not_found", message: "not in commit" });
							return { encoding: "utf8", data: content } as Results[K];
						}
						return base.channel.request(type, params);
					}
					case "fs.write": {
						const request = params as Requests["fs.write"];
						const gate = options.beforeWrite?.(request);
						if (gate) await gate;
						return base.channel.request(type, params);
					}
					default:
						return base.channel.request(type, params);
				}
			},
			onEvent: (listener) => base.channel.onEvent(listener),
		},
		{ fileReview: true, fileHistory, safeWrite: true },
	);
	const store = new EditorStore();
	await store.setFiles(files);
	await store.open(PATH);
	render(<View store={store} />);
	await waitFor(() => expect(document.querySelector(".doc-prose")).toBeTruthy());
	return {
		disk,
		store,
		files,
		base,
		calls,
		commits,
		drafts,
		draftContents,
		draftSnapshotCalls,
		gitShowCalls,
		gitLogCalls,
		draftListCalls,
		draftReadCalls,
		fileHistory,
		setHeadCommit(next: string) {
			headCommit = next;
		},
	};
}

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string): Promise<T> =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (target: Element | null) => {
	expect(target).not.toBeNull();
	await act(async () => {
		fireEvent.click(target!);
	});
};
const openHistory = async () => {
	await click(q("[data-file-history-trigger]"));
	await el("[data-local-history-popover]");
};

describe("local file history", () => {
	it("shows post-HEAD drafts and Git commits, opens the diff and preview, and restores as an ordinary edit without touching Git", async () => {
		const context = await open();
		await openHistory();
		await el("[data-history-drafts]");
		await el("[data-history-commits]");
		expect(context.draftListCalls).toEqual([{ path: PATH }]);
		expect(context.gitLogCalls[0]).toEqual({ path: PATH, limit: 100 });
		expect(q("[data-history-drafts]")!.textContent).toContain("Since last commit");
		expect(q("[data-history-drafts]")!.textContent).toContain("Before agent edit");
		const commitsText = q("[data-history-commits]")!.textContent!;
		expect(commitsText).toContain("Git commits");
		expect(commitsText).toContain("Fix caption");
		expect(commitsText).toContain("a1b2c3d");
		expect(commitsText).toContain("Today");
		expect(commitsText).not.toMatch(/\d{1,2}:\d{2}:\d{2}/);
		expect(q("[data-history-retention]")).toBeNull();

		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		await el("[data-history-diff]");
		expect(context.gitShowCalls.at(-1)).toEqual({ path: PATH, commit: COMMIT_NEW, pathAtCommit: "notes.md" });
		expect(q("[data-version-preview]")!.textContent).toContain("Fix caption");
		const rows = [...document.querySelectorAll("[data-diff-row]")].map((row) => `${row.getAttribute("data-diff-row")}:${row.textContent}`);
		expect(rows.some((row) => row.startsWith("removed:") && row.includes("Seats 120"))).toBe(true);
		expect(rows.some((row) => row.startsWith("added:") && row.includes("Seats 96"))).toBe(true);

		await click(q("[data-history-view='preview']"));
		await el("[data-restore-version]");
		await waitFor(() => expect(document.querySelector(".doc-prose")?.textContent).toContain("Seats 120"));
		await click(q("[data-restore-version]"));
		await waitFor(() => expect(q("[data-local-version-preview]")).toBeNull());
		await waitFor(() => expect(context.disk.text()).toBe("# Plan\n\nSeats 120\n"));
		expect(context.disk.writes.length).toBeGreaterThan(0);
		expect(context.store.getSnapshot().tabs.find((item) => item.kind === "file")?.body).toMatchObject({ text: expect.stringContaining("Seats 120") });
		// Only reads and ordinary file saves were requested: no Git mutation of any kind.
		const allowed = new Set([
			"fs.read",
			"fs.write",
			"fs.watch",
			"fs.unwatch",
			"git.status",
			"fs.gitShow",
			"git.log",
			"fs.draftList",
			"fs.draftSnapshot",
			"fs.draftRead",
			"review.list",
			"review.set",
		]);
		expect(context.calls.filter((call) => !allowed.has(call.type))).toEqual([]);

		// Draft read and restore from the diff view.
		await openHistory();
		await el("[data-history-drafts]");
		await click(q("[data-history-draft='0123456789abcdef'] [data-show-version]"));
		await el("[data-local-version-preview]");
		expect(context.draftReadCalls.at(-1)).toEqual({ path: PATH, draftId: "0123456789abcdef" });
		await waitFor(() => expect(q("[data-history-diff]")!.textContent).toContain("Seats 110"));
		await click(q("[data-restore-this-version]"));
		await waitFor(() => expect(q("[data-local-version-preview]")).toBeNull());
		await waitFor(() => expect(context.disk.text()).toBe("# Plan\n\nSeats 110\n"));
	});

	it("steps through drafts and commits with the version bar stepper", async () => {
		const context = await open({
			drafts: [draft("0123456789abcdef", "# Plan\n\nSeats 110\n", "Draft before edit")],
			commits: [
				{ commit: COMMIT_NEW, timestamp: todayNoon() - 3600_000, author: "Ada", subject: "Fix caption", path: "notes.md" },
				{ commit: COMMIT_OLD, timestamp: todayNoon() - 7200_000, author: "You", subject: "Initial plan", path: "notes.md" },
			],
		});
		await openHistory();
		await el("[data-history-drafts]");
		await click(q("[data-history-draft='0123456789abcdef'] [data-show-version]"));
		await el("[data-local-version-preview]");
		expect(q("[data-version-preview]")!.textContent).toContain("Draft before edit");
		await click(q("[data-version-older]"));
		await waitFor(() => expect(q("[data-version-preview]")!.textContent).toContain("Fix caption"));
		await click(q("[data-version-older]"));
		await waitFor(() => expect(q("[data-version-preview]")!.textContent).toContain("Initial plan"));
		expect(q<HTMLButtonElement>("[data-version-older]")!.disabled).toBe(true);
		await click(q("[data-version-newer]"));
		await waitFor(() => expect(q("[data-version-preview]")!.textContent).toContain("Fix caption"));
		await click(q("[data-version-newer]"));
		await waitFor(() => expect(q("[data-version-preview]")!.textContent).toContain("Draft before edit"));
		expect(q<HTMLButtonElement>("[data-version-newer]")!.disabled).toBe(true);
		expect(context.gitShowCalls.every((call) => call.path === PATH && call.pathAtCommit === "notes.md")).toBe(true);
		// The version picker reopens History with the shown draft checked.
		await click(q("[data-version-picker]"));
		await el("[data-local-history-popover]");
		await waitFor(() => expect(q("[data-history-draft='0123456789abcdef'] [data-show-version]")?.getAttribute("aria-current")).toBe("true"));
	});

	it("pages Git commits, searches by short SHA, and refreshes when a draft is gone", async () => {
		const many: GitLogEntry[] = Array.from({ length: 105 }, (_, index) => ({
			commit: `${(index + 1).toString(16).padStart(7, "0")}${"a".repeat(33)}`,
			timestamp: todayNoon() - index * 60_000,
			author: "Ada",
			subject: `Commit ${index}`,
			path: "notes.md",
		}));
		const context = await open({
			commits: many,
			drafts: [draft("0123456789abcdef", "# Plan\n\nSeats 110\n", "Draft before edit")],
			draftContents: new Map([["0123456789abcdef", "# Plan\n\nSeats 110\n"]]),
		});
		await openHistory();
		await el("[data-history-commits]");
		expect(q("[data-search-toggle]")).not.toBeNull();
		expect(q("[data-show-older-versions]")).not.toBeNull();
		await click(q("[data-show-older-versions]"));
		await waitFor(() => expect(context.gitLogCalls).toHaveLength(2));
		expect(context.gitLogCalls[1]!.cursor).toBe(`${"e".repeat(40)}:100`);
		await waitFor(() => expect(q("[data-show-older-versions]")).toBeNull());
		expect(q("[data-history-retention]")!.textContent).toBe("Unsaved drafts clear on commit");

		await click(q("[data-search-toggle]"));
		const input = await el<HTMLInputElement>("[data-history-search-input]");
		await act(async () => {
			fireEvent.change(input, { target: { value: many[0]!.commit.slice(0, 7) } });
		});
		await waitFor(() => expect(q("[data-history-drafts]")).toBeNull());
		expect(q(`[data-history-commit='${many[0]!.commit}']`)).not.toBeNull();
		expect(q(`[data-history-commit='${many[1]!.commit}']`)).toBeNull();
		await click(q("[data-search-close]"));
		await el("[data-history-drafts]");

		// A commit purges the draft on the node: clicking the stale row refreshes cleanly with a notice.
		context.drafts.splice(0, context.drafts.length);
		context.draftContents.clear();
		const draftListBefore = context.draftListCalls.length;
		await click(q("[data-history-draft='0123456789abcdef'] [data-show-version]"));
		await waitFor(() => expect(q("[data-document-notice]")?.textContent).toContain("That draft is gone"));
		await waitFor(() => expect(context.draftListCalls.length).toBeGreaterThan(draftListBefore));
		await waitFor(() => expect(q("[data-history-drafts]")).toBeNull());
		expect(q("[data-local-history-popover]")).not.toBeNull();
		expect(q("[data-local-version-preview]")).toBeNull();
	});

	it("labels post-HEAD drafts as Local drafts when the file is outside Git", async () => {
		const context = await open({
			inRepo: false,
			commits: [],
			drafts: [draft("0123456789abcdef", "# Plan\n\nSeats 110\n", "Before agent edit")],
		});
		await openHistory();
		await el("[data-history-drafts]");
		expect(q("[data-history-drafts]")!.textContent).toContain("Local drafts");
		expect(q("[data-history-commits]")).toBeNull();
		expect(q("[data-history-retention]")).toBeNull();
		expect(context.gitLogCalls).toHaveLength(1);
	});

	it("records one debounced post-HEAD draft snapshot on save", async () => {
		const context = await open({ drafts: [], draftContents: new Map() });
		await act(async () => {
			context.store.edit(KEY, "# Plan\n\nSeats 90\n");
			await context.store.save(KEY);
			context.store.edit(KEY, "# Plan\n\nSeats 88\n");
			await context.store.save(KEY);
		});
		await waitFor(() => expect(context.draftSnapshotCalls.length).toBe(1), { timeout: 2_000 });
		expect(context.draftSnapshotCalls[0]).toMatchObject({ path: PATH, content: "# Plan\n\nSeats 88\n" });
	});

	it("degrades to Recent decisions without history RPCs on a node without file-history", async () => {
		const context = await open({ fileHistory: false, commits: [], drafts: [], draftContents: new Map() });
		await openHistory();
		await el("[data-document-history]");
		expect(context.gitLogCalls).toHaveLength(0);
		expect(context.draftListCalls).toHaveLength(0);
		expect(context.draftSnapshotCalls).toHaveLength(0);
		expect(context.draftReadCalls).toHaveLength(0);
		expect(q("[data-history-controls]")).toBeNull();
		expect(q("[data-history-loading-more]")).toBeNull();
		// The panel itself renders the local decisions when history is unavailable.
		const controller = new LocalHistoryController(undefined, PATH, {} as never, {} as never);
		cleanup();
		render(
			<LocalHistoryPanel
				controller={controller}
				state={controller.getSnapshot()}
				capability={false}
				recent={<div data-test-recent="">Recent decision</div>}
				onShow={() => {}}
			/>,
		);
		expect(screen.getByText("Recent decision")).toBeTruthy();
		expect(q("[data-history-controls]")).toBeNull();
	});

	it("switches from A to B while A's Older pagination is pending without showing A on B or writing A into B", async () => {
		let releasePage: (() => void) | undefined;
		const head = "e".repeat(40);
		const context = await open({
			commits: [],
			drafts: [],
			draftContents: new Map(),
			gitLog: (request) => {
				if (request.cursor === undefined) {
					return {
						ok: true,
						inRepo: true,
						headCommit: head,
						entries: [{ commit: COMMIT_NEW, timestamp: todayNoon() - 3600_000, author: "Ada", subject: "Fix caption", path: "notes.md" }],
						nextCursor: `${head}:1`,
					};
				}
				return new Promise((resolve) => {
					releasePage = () =>
						resolve({
							ok: true,
							inRepo: true,
							headCommit: head,
							entries: [{ commit: COMMIT_OLD, timestamp: todayNoon() - 7200_000, author: "You", subject: "Initial plan", path: "notes.md" }],
						});
				});
			},
		});
		await openHistory();
		await el(`[data-history-commit='${COMMIT_NEW}']`);
		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		await click(q("[data-version-older]"));
		await waitFor(() => expect(releasePage).toBeDefined());

		cleanup();
		context.disk.put("# Other\n", "/repo/other.md");
		await context.store.open("/repo/other.md");
		render(<View store={context.store} path="/repo/other.md" />);
		await waitFor(() => expect(document.querySelector(".doc-prose")).toBeTruthy());
		await act(async () => {
			releasePage!();
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(q("[data-local-version-preview]")).toBeNull();
		expect(q("[data-version-preview]")).toBeNull();
		expect(context.disk.text("/repo/other.md")).toBe("# Other\n");
		expect(context.disk.writes).toEqual([]);
	});

	it("switches from A to B while A's Older read is pending without showing A on B", async () => {
		let releaseRead: (() => void) | undefined;
		const context = await open({
			commits: [
				{ commit: COMMIT_NEW, timestamp: todayNoon() - 3600_000, author: "Ada", subject: "Fix caption", path: "notes.md" },
				{ commit: COMMIT_OLD, timestamp: todayNoon() - 7200_000, author: "You", subject: "Initial plan", path: "notes.md" },
			],
			drafts: [],
			draftContents: new Map(),
			gitShow: (request) => {
				if (request.commit === COMMIT_OLD) {
					return new Promise((resolve) => {
						releaseRead = () => resolve({ encoding: "utf8", data: "# Plan\n\nSeats 80\n" });
					});
				}
				return undefined;
			},
		});
		await openHistory();
		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		await click(q("[data-version-older]"));
		await waitFor(() => expect(releaseRead).toBeDefined());

		cleanup();
		context.disk.put("# Other\n", "/repo/other.md");
		await context.store.open("/repo/other.md");
		render(<View store={context.store} path="/repo/other.md" />);
		await waitFor(() => expect(document.querySelector(".doc-prose")).toBeTruthy());
		await act(async () => {
			releaseRead!();
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(q("[data-local-version-preview]")).toBeNull();
		expect(q("[data-version-preview]")).toBeNull();
		expect(context.disk.text("/repo/other.md")).toBe("# Other\n");
		expect(context.disk.writes).toEqual([]);
	});

	it("does not let a pending Older read overwrite Back", async () => {
		let releaseRead: (() => void) | undefined;
		await open({
			commits: [
				{ commit: COMMIT_NEW, timestamp: todayNoon() - 3600_000, author: "Ada", subject: "Fix caption", path: "notes.md" },
				{ commit: COMMIT_OLD, timestamp: todayNoon() - 7200_000, author: "You", subject: "Initial plan", path: "notes.md" },
			],
			drafts: [],
			draftContents: new Map(),
			gitShow: (request) => {
				if (request.commit === COMMIT_OLD) {
					return new Promise((resolve) => {
						releaseRead = () => resolve({ encoding: "utf8", data: "# Plan\n\nSeats 80\n" });
					});
				}
				return undefined;
			},
		});
		await openHistory();
		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		await click(q("[data-version-older]"));
		await waitFor(() => expect(releaseRead).toBeDefined());
		await click(q("[data-close-version]"));
		await waitFor(() => expect(q("[data-local-version-preview]")).toBeNull());
		await act(async () => {
			releaseRead!();
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(q("[data-local-version-preview]")).toBeNull();
	});

	it("refuses binary Git blobs as text and disables Restore", async () => {
		const context = await open({ binaryCommits: [COMMIT_NEW] });
		await openHistory();
		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		expect(q("[data-history-binary]")!.textContent).toBe("Binary version — preview and text restore unavailable");
		expect(q<HTMLButtonElement>("[data-restore-this-version]")!.disabled).toBe(true);
		await click(q("[data-history-view='preview']"));
		await el("[data-restore-version]");
		expect(q("[data-history-binary]")!.textContent).toBe("Binary version — preview and text restore unavailable");
		expect(q<HTMLButtonElement>("[data-restore-version]")!.disabled).toBe(true);
		expect(context.disk.text()).toBe(CURRENT);
		expect(context.disk.writes).toEqual([]);
	});

	it("restores a BOM-prefixed historical file without doubling the UTF-8 BOM", async () => {
		const historical = "\uFEFF# Plan\n\nSeats 120\n";
		const first = await open({
			initialContent: "\uFEFF# Plan\n\nSeats 96\n",
			commitContents: new Map([[COMMIT_NEW, historical]]),
		});
		await openHistory();
		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		await click(q("[data-restore-this-version]"));
		await waitFor(() => expect(q("[data-local-version-preview]")).toBeNull());
		await waitFor(() => expect(first.disk.text()).toBe(historical));
		expect(first.disk.text()!.startsWith("\uFEFF\uFEFF")).toBe(false);
		const tab = first.store.getSnapshot().tabs.find((item) => item.kind === "file" && item.path === PATH) as FileTab;
		expect(tab.body.kind).toBe("text");
		if (tab.body.kind === "text") {
			expect(tab.body.text).toBe("# Plan\n\nSeats 120\n");
			expect(tab.body.hasLeadingBom).toBe(true);
		}

		cleanup();
		const second = await open({
			initialContent: CURRENT,
			commitContents: new Map([[COMMIT_NEW, historical]]),
		});
		await openHistory();
		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		await click(q("[data-restore-this-version]"));
		await waitFor(() => expect(q("[data-local-version-preview]")).toBeNull());
		await waitFor(() => expect(second.disk.text()).toBe(historical));
		expect(second.disk.text()!.startsWith("\uFEFF\uFEFF")).toBe(false);
	});

	it("keeps history preview open and does not announce Restored when the restore save conflicts", async () => {
		const context = await open();
		await openHistory();
		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		context.disk.broken = "conflict";
		await click(q("[data-restore-this-version]"));
		await waitFor(() => expect(q("[data-document-notice]")?.textContent).toContain("The version was not restored"));
		expect(q("[data-local-version-preview]")).not.toBeNull();
		expect(q("[data-document-notice]")!.textContent).not.toContain("Restored ");
		expect(context.disk.text()).toBe(CURRENT);
	});

	it("revalidates drafts and commits on reopen, replacing pages and clearing drafts when HEAD changed", async () => {
		const context = await open({ commits: [{ commit: COMMIT_OLD, timestamp: todayNoon() - 60_000, author: "You", subject: "Old commit", path: "notes.md" }] });
		await openHistory();
		await el("[data-history-drafts]");
		await el(`[data-history-commit='${COMMIT_OLD}']`);
		await click(q("[data-file-history-trigger]"));
		await waitFor(() => expect(q("[data-local-history-popover]")).toBeNull());

		context.setHeadCommit("b".repeat(40));
		context.drafts.splice(0, context.drafts.length);
		context.draftContents.clear();
		context.commits.splice(0, context.commits.length, {
			commit: COMMIT_NEW,
			timestamp: todayNoon(),
			author: "Ada",
			subject: "New commit",
			path: "notes.md",
		});
		const draftListsBefore = context.draftListCalls.length;
		const gitLogsBefore = context.gitLogCalls.length;
		await openHistory();
		await el(`[data-history-commit='${COMMIT_NEW}']`);
		expect(context.draftListCalls.length).toBeGreaterThan(draftListsBefore);
		expect(context.gitLogCalls.length).toBeGreaterThan(gitLogsBefore);
		expect(q("[data-history-drafts]")).toBeNull();
		expect(q("[data-history-commits]")!.textContent).toContain("New commit");
		expect(q("[data-history-commits]")!.textContent).not.toContain("Old commit");
	});

	it("revalidates on reopen without losing loaded older pages and open days while HEAD is unchanged", async () => {
		const many: GitLogEntry[] = Array.from({ length: 105 }, (_, index) => ({
			commit: `${(index + 1).toString(16).padStart(7, "0")}${"a".repeat(33)}`,
			timestamp: todayNoon() - (index < 100 ? index * 60_000 : 24 * 3600_000 + (index - 100) * 60_000),
			author: "Ada",
			subject: `Commit ${index}`,
			path: "notes.md",
		}));
		const context = await open({ commits: many, drafts: [], draftContents: new Map(), logPageSize: 100 });
		await openHistory();
		await el("[data-history-commits]");
		await click(q("[data-show-older-versions]"));
		await waitFor(() => expect(context.gitLogCalls).toHaveLength(2));
		const yesterdayToggle = () =>
			[...document.querySelectorAll<HTMLElement>("[data-history-day]")]
				.find((section) => section.querySelector("[data-day-toggle]")?.getAttribute("data-day-label") === "Yesterday")
				?.querySelector<HTMLElement>("[data-day-toggle]");
		await click(yesterdayToggle()!);
		expect(q(`[data-history-commit='${many[100]!.commit}']`)).not.toBeNull();
		await click(q("[data-file-history-trigger]"));
		await waitFor(() => expect(q("[data-local-history-popover]")).toBeNull());
		await openHistory();
		await el("[data-history-commits]");
		await waitFor(() => expect(context.gitLogCalls.length).toBeGreaterThan(2));
		expect(q(`[data-history-commit='${many[100]!.commit}']`)).not.toBeNull();
		expect(yesterdayToggle()!.getAttribute("aria-expanded")).toBe("true");
	});

	it("stops auto-paging on a failed or stalled local page and recovers once through Retry", async () => {
		const head = "e".repeat(40);
		let mode: "reject" | "stall" | "ok" = "reject";
		const context = await open({
			commits: [],
			drafts: [],
			draftContents: new Map(),
			gitLog: (request) => {
				if (request.cursor === undefined) {
					return {
						ok: true,
						inRepo: true,
						headCommit: head,
						entries: [{ commit: COMMIT_NEW, timestamp: todayNoon(), author: "Ada", subject: "Commit 0", path: "notes.md" }],
						nextCursor: `${head}:1`,
					};
				}
				if (mode === "reject") throw new Error("boom");
				if (mode === "stall") return { ok: true, inRepo: true, headCommit: head, entries: [], nextCursor: `${head}:1` };
				return {
					ok: true,
					inRepo: true,
					headCommit: head,
					entries: [{ commit: COMMIT_OLD, timestamp: todayNoon() - 60_000, author: "Ada", subject: "Commit 1", path: "notes.md" }],
				};
			},
		});
		await openHistory();
		await el(`[data-history-commit='${COMMIT_NEW}']`);
		const scroll = q("[data-history-scroll]")!;
		Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
		Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 200 });
		Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 150 });
		await act(async () => {
			fireEvent.scroll(scroll);
		});
		await el("[data-history-load-more-error]");
		expect(context.gitLogCalls).toHaveLength(2);
		await act(async () => {
			fireEvent.scroll(scroll);
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(context.gitLogCalls).toHaveLength(2);

		mode = "stall";
		await click(q("[data-history-retry-more]"));
		await waitFor(() => expect(context.gitLogCalls).toHaveLength(3));
		await el("[data-history-load-more-error]");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(context.gitLogCalls).toHaveLength(3);

		mode = "ok";
		await click(q("[data-history-retry-more]"));
		await el(`[data-history-commit='${COMMIT_OLD}']`);
		expect(context.gitLogCalls).toHaveLength(4);
		expect(q("[data-history-load-more-error]")).toBeNull();
	});

	it("enforces the 20-page local auto cap for short-list fill and Search", async () => {
		const head = "e".repeat(40);
		const pageFor = (cursor: string | undefined) => {
			const index = cursor === undefined ? 0 : Number(cursor.split(":")[1]);
			return {
				ok: true as const,
				inRepo: true,
				headCommit: head,
				entries: [
					{
						commit: `${(index + 1).toString(16).padStart(7, "0")}${"a".repeat(33)}`,
						timestamp: todayNoon() - index * 60_000,
						author: "Ada",
						subject: `Commit ${index}`,
						path: "notes.md",
					},
				],
				...(index + 1 < 26 ? { nextCursor: `${head}:${index + 1}` } : {}),
			};
		};
		const clientHeight = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
		const scrollHeight = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(200);
		try {
			const fill = await open({ commits: [], drafts: [], draftContents: new Map(), gitLog: (request) => pageFor(request.cursor) });
			await openHistory();
			await el("[data-history-commits]");
			await waitFor(() => expect(fill.gitLogCalls.length).toBe(20), { timeout: 3_000 });
			expect(fill.gitLogCalls.every((call) => call.limit === 100)).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(fill.gitLogCalls.length).toBe(20);
			cleanup();
		} finally {
			clientHeight.mockRestore();
			scrollHeight.mockRestore();
		}

		const search = await open({ commits: [], drafts: [], draftContents: new Map(), gitLog: (request) => pageFor(request.cursor) });
		await openHistory();
		await el("[data-history-commits]");
		await click(q("[data-search-toggle]"));
		await waitFor(() => expect(search.gitLogCalls.length).toBe(20), { timeout: 3_000 });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(search.gitLogCalls.length).toBe(20);
	});

	it("flushes file A's pending draft snapshot when switching to file B", async () => {
		const context = await open({ drafts: [], draftContents: new Map() });
		await act(async () => {
			context.store.edit(KEY, "# Plan\n\nSeats 90\n");
			await context.store.save(KEY);
		});
		cleanup();
		context.disk.put("# Other\n", "/repo/other.md");
		await context.store.open("/repo/other.md");
		render(<View store={context.store} path="/repo/other.md" />);
		await waitFor(() => expect(document.querySelector(".doc-prose")).toBeTruthy());
		await waitFor(() => expect(context.draftSnapshotCalls.length).toBe(1), { timeout: 2_000 });
		expect(context.draftSnapshotCalls[0]).toMatchObject({ path: PATH, content: "# Plan\n\nSeats 90\n" });
		expect(context.draftSnapshotCalls.some((call) => call.path === "/repo/other.md")).toBe(false);
	});

	it("records a late save for file A after switching to file B", async () => {
		let releaseWrite: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseWrite = resolve;
		});
		const context = await open({ drafts: [], draftContents: new Map(), beforeWrite: () => gate });
		act(() => {
			context.store.edit(KEY, "# Plan\n\nSeats 91\n");
		});
		const saving = context.store.save(KEY);
		cleanup();
		context.disk.put("# Other\n", "/repo/other.md");
		await context.store.open("/repo/other.md");
		render(<View store={context.store} path="/repo/other.md" />);
		await waitFor(() => expect(document.querySelector(".doc-prose")).toBeTruthy());
		releaseWrite!();
		await saving;
		await waitFor(() => expect(context.draftSnapshotCalls.length).toBeGreaterThanOrEqual(1), { timeout: 2_000 });
		expect(context.draftSnapshotCalls.some((call) => call.path === PATH && call.content === "# Plan\n\nSeats 91\n")).toBe(true);
	});

	it("rebinds per-path draft snapshotters to a reconnected files client", async () => {
		const makeClient = () => {
			const calls: Requests["fs.draftSnapshot"][] = [];
			const files = new NodeFiles(
				{
					request: async <K extends RequestType>(type: K, params: Requests[K]) => {
						if (type === "fs.draftSnapshot") {
							calls.push(params as Requests["fs.draftSnapshot"]);
							return {
								recorded: true,
								headCommit: "e".repeat(40),
								draft: {
									id: "0123456789abcdef",
									timestamp: Date.now(),
									size: 1,
									sha256: "a".repeat(64),
								},
							} as unknown as Results[K];
						}
						throw new NodeRequestError({ code: "unsupported", message: "unused" });
					},
					onEvent: () => () => {},
				},
				{ fileHistory: true },
			);
			return { files, calls };
		};
		const first = makeClient();
		const second = makeClient();
		const store = new EditorStore();
		const manager = new DraftSnapshotManager(store);
		manager.setFiles(first.files);
		manager.schedule(PATH, "# Plan\n\nSeats 90\n");
		await manager.flush();
		expect(first.calls).toHaveLength(1);
		manager.setFiles(second.files);
		manager.schedule(PATH, "# Plan\n\nSeats 91\n");
		await manager.flush();
		expect(first.calls).toHaveLength(1);
		expect(second.calls).toHaveLength(1);
		expect(second.calls[0]).toMatchObject({ path: PATH, content: "# Plan\n\nSeats 91\n" });
		manager.dispose();
		store.dispose();
	});

	it("preserves the current file BOM when restoring a draft, while Git commits set or clear it", async () => {
		const historicalBom = "\uFEFF# Plan\n\nSeats 120\n";
		const historicalNoBom = "# Plan\n\nSeats 80\n";
		const bomDraft = await open({
			initialContent: "\uFEFF# Plan\n\nSeats 96\n",
			drafts: [draft("0123456789abcdef", "\uFEFF# Plan\n\nSeats 110\n", "Draft with accidental BOM")],
			draftContents: new Map([["0123456789abcdef", "\uFEFF# Plan\n\nSeats 110\n"]]),
		});
		await openHistory();
		await click(q("[data-history-draft='0123456789abcdef'] [data-show-version]"));
		await el("[data-local-version-preview]");
		await click(q("[data-restore-this-version]"));
		await waitFor(() => expect(q("[data-local-version-preview]")).toBeNull());
		await waitFor(() => expect(bomDraft.disk.text()).toBe("\uFEFF# Plan\n\nSeats 110\n"));
		expect(bomDraft.disk.text()!.startsWith("\uFEFF\uFEFF")).toBe(false);

		cleanup();
		const clearBom = await open({
			initialContent: "\uFEFF# Plan\n\nSeats 96\n",
			commits: [{ commit: COMMIT_NEW, timestamp: todayNoon() - 3600_000, author: "Ada", subject: "No BOM commit", path: "notes.md" }],
			commitContents: new Map([[COMMIT_NEW, historicalNoBom]]),
			drafts: [],
			draftContents: new Map(),
		});
		await openHistory();
		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		await click(q("[data-restore-this-version]"));
		await waitFor(() => expect(q("[data-local-version-preview]")).toBeNull());
		await waitFor(() => expect(clearBom.disk.text()).toBe(historicalNoBom));

		cleanup();
		const setBom = await open({
			initialContent: CURRENT,
			commits: [{ commit: COMMIT_NEW, timestamp: todayNoon() - 3600_000, author: "Ada", subject: "BOM commit", path: "notes.md" }],
			commitContents: new Map([[COMMIT_NEW, historicalBom]]),
			drafts: [],
			draftContents: new Map(),
		});
		await openHistory();
		await click(q(`[data-history-commit='${COMMIT_NEW}'] [data-show-version]`));
		await el("[data-local-version-preview]");
		await click(q("[data-restore-this-version]"));
		await waitFor(() => expect(q("[data-local-version-preview]")).toBeNull());
		await waitFor(() => expect(setBom.disk.text()).toBe(historicalBom));
		expect(setBom.disk.text()!.startsWith("\uFEFF\uFEFF")).toBe(false);
	});

	it("drops a pending loadMore response when revalidation sees a new Git HEAD", async () => {
		const head1 = "1".repeat(40);
		const head2 = "2".repeat(40);
		const entry1 = { commit: `a1${"0".repeat(38)}`, timestamp: todayNoon(), author: "Ada", subject: "HEAD1 first", path: "notes.md" };
		const entry2 = { commit: `b2${"0".repeat(38)}`, timestamp: todayNoon(), author: "Ada", subject: "HEAD2 first", path: "notes.md" };
		const oldMore = { commit: `c3${"0".repeat(38)}`, timestamp: todayNoon() - 60_000, author: "Ada", subject: "HEAD1 older", path: "notes.md" };
		let currentHead = head1;
		let releaseOld: ((entries: GitLogEntry[]) => void) | undefined;
		const files = new NodeFiles(
			{
				request: async <K extends RequestType>(type: K, params: Requests[K]) => {
					if (type === "fs.draftList") {
						return { headCommit: currentHead, drafts: [] } as unknown as Results[K];
					}
					if (type === "git.log") {
						const request = params as Requests["git.log"];
						if (request.cursor === undefined) {
							return {
								ok: true,
								inRepo: true,
								headCommit: currentHead,
								entries: currentHead === head1 ? [entry1] : [entry2],
								...(currentHead === head1 ? { nextCursor: `${head1}:1` } : {}),
							} as unknown as Results[K];
						}
						return new Promise<Results[K]>((resolve) => {
							releaseOld = (entries) =>
								resolve({ ok: true, inRepo: true, headCommit: head1, entries } as unknown as Results[K]);
						});
					}
					throw new NodeRequestError({ code: "unsupported", message: "unused" });
				},
				onEvent: () => () => {},
			},
			{ fileHistory: true },
		);
		const store = new EditorStore();
		const controller = new LocalHistoryController(files, PATH, {} as never, store);
		await controller.loadFirst();
		expect(controller.getSnapshot().commits.map((entry) => entry.commit)).toEqual([entry1.commit]);
		const more = controller.loadMore();
		await waitFor(() => expect(releaseOld).toBeDefined());
		currentHead = head2;
		await controller.revalidate();
		expect(controller.getSnapshot().commits.map((entry) => entry.commit)).toEqual([entry2.commit]);
		releaseOld!([oldMore]);
		expect(await more).toBe(false);
		expect(controller.getSnapshot().commits.map((entry) => entry.commit)).toEqual([entry2.commit]);
		expect(controller.getSnapshot().loadingMore).toBe(false);
		store.dispose();
	});
});
