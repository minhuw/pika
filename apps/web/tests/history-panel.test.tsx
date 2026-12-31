// @vitest-environment jsdom
/** Cloud version history: day folds, Named/Search, bounded paging, place preservation, and the version stepper. */
import type { Author, DocumentSession, DocumentVersion, FallenText } from "@pika/documents";
import { createMemoryDocuments, type MemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { type ReactNode, type RefObject, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { sampleMode, sampleModule } from "../src/documents/dev/sampleMode";
import { CloudHistoryController, HistoryPanel } from "../src/documents/HistoryPanel";
import { DecisionList } from "../src/documents/ReviewControls";
import type { DocumentAgents, DocumentAgentTarget, DocumentKeys } from "../src/documents/host";
import type { ModeLoaders } from "../src/documents/registry";
import { formatDateTime } from "../src/lib/format";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { renderWithApi } from "./support/render";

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

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

function author(name: string): Author {
	return name === "You" ? { kind: "owner" } : { kind: "agent", agent: { sessionId: `s-${name}`, name } };
}

function version(id: string, createdAt: number, extra: Partial<DocumentVersion> = {}): DocumentVersion {
	return { id, createdAt, authors: [author("You")], kind: "auto", bytes: 10, ...extra };
}

function todayNoon(): number {
	const date = new Date();
	date.setHours(12, 0, 0, 0);
	return date.getTime();
}

interface Page {
	items: DocumentVersion[];
	next?: string;
	fallen?: FallenText[];
}

function fakeSession(options: {
	pages?: Page[];
	byCursor?: (cursor: string | undefined, limit: number | undefined) => Page | Promise<Page>;
	createVersion?: (name: string) => Promise<DocumentVersion> | DocumentVersion;
	nameVersion?: (id: string, name: string | null) => Promise<DocumentVersion> | DocumentVersion;
}) {
	const calls: { cursor?: string; limit?: number }[] = [];
	const listVersions = vi.fn(async (cursor?: string, limit?: number) => {
		calls.push({ ...(cursor !== undefined ? { cursor } : {}), ...(limit !== undefined ? { limit } : {}) });
		if (options.byCursor) return options.byCursor(cursor, limit);
		const index = cursor === undefined ? 0 : Number(cursor);
		const page = options.pages?.[index];
		if (!page) throw new Error(`no page for cursor ${cursor}`);
		return page;
	});
	const createVersion = vi.fn(async (name: string) =>
		options.createVersion ? options.createVersion(name) : version(`created_${name}`, Date.now(), { name, kind: "named" }),
	);
	const nameVersion = vi.fn(async (id: string, name: string | null) =>
		options.nameVersion ? options.nameVersion(id, name) : version(id, Date.now(), { ...(name ? { name } : {}), kind: name ? "named" : "auto" }),
	);
	const session = { id: "doc", listVersions, createVersion, nameVersion } as unknown as DocumentSession;
	return { session, calls, listVersions, createVersion, nameVersion };
}

function panel(
	session: DocumentSession,
	extra: Partial<Parameters<typeof HistoryPanel>[0]> = {},
) {
	return (
		<HistoryPanel
			session={session}
			revision={0}
			shownId={undefined}
			readOnly={false}
			onShow={() => {}}
			notify={() => {}}
			{...extra}
		/>
	);
}

function daySection(label: string): HTMLElement | undefined {
	return [...document.querySelectorAll<HTMLElement>("[data-history-day]")].find(
		(section) => section.querySelector("[data-day-toggle]")?.getAttribute("data-day-label") === label,
	);
}

describe("HistoryPanel day folds", () => {
	it("keeps today open at ten rows, folds older days, and never hides named versions under a folded day", async () => {
		const noon = todayNoon();
		const today = Array.from({ length: 14 }, (_, i) =>
			version(`today_${i}`, noon - i * 60_000, {
				authors: [author(i % 2 === 0 ? "You" : "Claude")],
				...(i === 2 ? { name: "Camera ready", kind: "named" as const } : {}),
			}),
		);
		const yesterday = [
			version("y_0", noon - 24 * 3600_000 - 60_000, { authors: [author("You")] }),
			version("y_1", noon - 24 * 3600_000 - 120_000, { name: "Sent to co-authors", kind: "named", authors: [author("Claude")] }),
			version("y_2", noon - 24 * 3600_000 - 180_000, { authors: [author("Claude")] }),
		];
		const older = [version("o_0", noon - 3 * 24 * 3600_000, { authors: [author("Ada")] })];
		const { session, calls } = fakeSession({ pages: [{ items: [...today, ...yesterday, ...older] }] });
		render(panel(session));
		await el("[data-document-version]");
		expect(calls[0]).toEqual({ limit: 200 });

		const todaySection = daySection("Today")!;
		expect(todaySection.querySelectorAll("[data-document-version]")).toHaveLength(10);
		const showMore = todaySection.querySelector<HTMLButtonElement>("[data-show-more-today]")!;
		expect(showMore.textContent).toBe("Show 4 more from today");
		expect(todaySection.textContent).toContain("Camera ready");
		await click(showMore);
		expect(daySection("Today")!.querySelectorAll("[data-document-version]")).toHaveLength(14);
		expect(q("[data-show-more-today]")).toBeNull();

		const yesterdaySection = daySection("Yesterday")!;
		const toggle = yesterdaySection.querySelector<HTMLElement>("[data-day-toggle]")!;
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.textContent).toContain("You, Claude");
		expect(toggle.textContent).toContain("3");
		const rowsUnderYesterday = yesterdaySection.querySelectorAll("[data-document-version]");
		expect(rowsUnderYesterday).toHaveLength(1);
		expect(rowsUnderYesterday[0]!.textContent).toContain("Sent to co-authors");
		await click(toggle);
		expect(daySection("Yesterday")!.querySelectorAll("[data-document-version]")).toHaveLength(3);

		const olderSection = [...document.querySelectorAll<HTMLElement>("[data-history-day]")].find(
			(section) => section !== todaySection && section !== yesterdaySection,
		)!;
		expect(olderSection.querySelectorAll("[data-document-version]")).toHaveLength(0);
		expect(q("[data-history-retention]")!.textContent).toBe("Kept: all 48h · hourly 30d · daily after · named stay");
		// Unnamed rows are one crisp 28 px line with hour-and-minute time only.
		const unnamed = [...document.querySelectorAll<HTMLElement>("[data-document-version]")].find((row) => !row.textContent?.includes("Camera ready"));
		expect(unnamed?.querySelector("[data-show-version]")?.className).toContain("h-7");
		expect(unnamed?.textContent).toMatch(/\b\d{1,2}:\d{2}\s?[AP]M/);
		expect(unnamed?.textContent).not.toMatch(/\d{1,2}:\d{2}:\d{2}/);
	});

	it("computes Before a restore before filtering", async () => {
		const noon = todayNoon();
		const versions = [
			version("restore", noon, { kind: "restore" }),
			version("before", noon - 60_000, { summary: "Changed intro" }),
			version("other", noon - 120_000, { summary: "Other edit" }),
			...Array.from({ length: 8 }, (_, i) => version(`fill_${i}`, noon - (i + 3) * 60_000, { summary: "Filler" })),
		];
		const { session } = fakeSession({ pages: [{ items: versions }] });
		render(panel(session));
		await el("[data-document-version='before']");
		expect(q("[data-document-version='before']")!.textContent).toContain("Before a restore");
		await click(q("[data-search-toggle]"));
		const input = await el<HTMLInputElement>("[data-history-search-input]");
		await act(async () => {
			fireEvent.change(input, { target: { value: "Changed intro" } });
		});
		await waitFor(() => expect(document.querySelectorAll("[data-document-version]")).toHaveLength(1));
		expect(q("[data-document-version='before']")!.textContent).toContain("Before a restore");
	});
});

describe("Recent decisions", () => {
	it("shows the newest three with Show N more and scrolls with the list instead of a nested scroller", async () => {
		const items = Array.from({ length: 5 }, (_, index) => ({
			id: `decision_${index}`,
			label: `Decision ${index}`,
			undo: () => {},
		}));
		const list = render(<DecisionList items={items} disabled={false} />);
		expect(list.container.querySelectorAll('[data-recent-decisions] [role="group"]')).toHaveLength(3);
		const more = list.container.querySelector<HTMLButtonElement>("[data-show-more-decisions]")!;
		expect(more.textContent).toBe("Show 2 more");
		await click(more);
		expect(list.container.querySelectorAll('[data-recent-decisions] [role="group"]')).toHaveLength(5);
		list.unmount();

		const noon = todayNoon();
		const { session } = fakeSession({ pages: [{ items: [version("a", noon)] }] });
		render(panel(session, { children: <div data-test-recent="">recent</div> }));
		await el("[data-document-version]");
		const recent = q("[data-history-recent]")!;
		expect(recent.parentElement?.hasAttribute("data-history-scroll")).toBe(true);
		expect(recent.className).not.toContain("max-h-32");
		expect(recent.className).not.toContain("overflow-y-auto");
	});
});

describe("HistoryPanel long-history controls", () => {
	it("hides Named and Search on a short history and shows them once there is more than one page", async () => {
		const short = fakeSession({ pages: [{ items: [version("a", todayNoon()), version("b", todayNoon() - 60_000)] }] });
		const first = render(panel(short.session));
		await el("[data-document-version]");
		expect(q("[data-named-filter]")).toBeNull();
		expect(q("[data-search-toggle]")).toBeNull();
		expect(q("[data-history-retention]")).toBeNull();
		first.unmount();

		const paged = fakeSession({
			pages: [{ items: [version("a", todayNoon())], next: "1" }, { items: [version("b", todayNoon() - 60_000)] }],
		});
		render(panel(paged.session));
		await el("[data-document-version]");
		expect(q("[data-named-filter]")).not.toBeNull();
		expect(q("[data-search-toggle]")).not.toBeNull();
	});

	it("hides Recent decisions while Named or Search is active, and search matches name, author, date and summary", async () => {
		const noon = todayNoon();
		const namedAt = noon - 60_000;
		const claudeAt = noon - 120_000;
		const adaAt = noon - 2 * 24 * 3600_000;
		const versions = [
			version("named", namedAt, { name: "Camera ready", kind: "named", summary: "Polished" }),
			version("claude", claudeAt, { authors: [author("Claude")], summary: "Fixed citations" }),
			version("ada", adaAt, { authors: [author("Ada")], summary: "Old work" }),
			...Array.from({ length: 8 }, (_, i) => version(`fill_${i}`, noon - (i + 3) * 60_000)),
		];
		const { session } = fakeSession({ pages: [{ items: versions }] });
		const { rerender } = render(
			panel(session, { children: <div data-test-recent="">recent</div> }),
		);
		await el("[data-document-version]");
		expect(q("[data-test-recent]")).not.toBeNull();

		await click(q("[data-named-filter]"));
		expect(q("[data-named-filter]")!.getAttribute("aria-pressed")).toBe("true");
		expect(q("[data-test-recent]")).toBeNull();
		expect([...document.querySelectorAll("[data-document-version]")].map((row) => row.getAttribute("data-document-version"))).toEqual(["named"]);
		await click(q("[data-named-filter]"));
		expect(q("[data-test-recent]")).not.toBeNull();

		await click(q("[data-search-toggle]"));
		const input = await el<HTMLInputElement>("[data-history-search-input]");
		const search = async (query: string) => {
			await act(async () => {
				fireEvent.change(input, { target: { value: query } });
			});
			await waitFor(() => expect(q("[data-history-search-input]")).not.toBeNull());
		};
		await search("camera");
		expect([...document.querySelectorAll("[data-document-version]")].map((row) => row.getAttribute("data-document-version"))).toEqual(["named"]);
		expect(q("[data-test-recent]")).toBeNull();
		await search("claude");
		expect([...document.querySelectorAll("[data-document-version]")].map((row) => row.getAttribute("data-document-version"))).toEqual(["claude"]);
		await search("citations");
		expect([...document.querySelectorAll("[data-document-version]")].map((row) => row.getAttribute("data-document-version"))).toEqual(["claude"]);
		await search(formatDateTime(adaAt));
		expect([...document.querySelectorAll("[data-document-version]")].map((row) => row.getAttribute("data-document-version"))).toEqual(["ada"]);
		await click(q("[data-search-close]"));
		await waitFor(() => expect(q("[data-test-recent]")).not.toBeNull());
		rerender(panel(session, { children: <div data-test-recent="">recent</div> }));
	});

	it("auto-loads remaining pages while Search is active up to the safe cap and cancels on close", async () => {
		const totalPages = 30;
		const { session, calls } = fakeSession({
			byCursor: (cursor) => {
				const index = cursor === undefined ? 0 : Number(cursor);
				return {
					items: [version(`v_${index}`, todayNoon() - index * 60_000, { summary: `Change ${index}` })],
					...(index + 1 < totalPages ? { next: String(index + 1) } : {}),
				};
			},
		});
		const controller = new CloudHistoryController(session);
		const view = render(
			<HistoryPanel
				session={session}
				controller={controller}
				revision={0}
				shownId={undefined}
				readOnly={false}
				onShow={() => {}}
				notify={() => {}}
			/>,
		);
		await el("[data-document-version]");
		await click(q("[data-search-toggle]"));
		await waitFor(() => expect(calls.length).toBe(20), { timeout: 3_000 });
		expect(calls.every((call) => call.limit === 200)).toBe(true);
		expect(calls.slice(1).every((call, index) => call.cursor === String(index + 1))).toBe(true);
		// The cap is safe: the remaining pages wait behind the fallback button.
		expect(q("[data-show-older-versions]")).not.toBeNull();
		await waitFor(() => expect(calls.length).toBe(20));
		view.unmount();
	});

	it("cancels auto-paging when the popover closes", async () => {
		let release: ((page: Page) => void) | undefined;
		let loads = 0;
		const { session } = fakeSession({
			byCursor: (cursor) => {
				loads += 1;
				const index = cursor === undefined ? 0 : Number(cursor);
				if (index === 0) return { items: [version("v0", todayNoon())], next: "1" };
				if (index === 1) {
					return new Promise<Page>((resolve) => {
						release = resolve;
					});
				}
				return { items: [version(`v${index}`, todayNoon() - index * 60_000)] };
			},
		});
		const controller = new CloudHistoryController(session);
		const view = render(
			<HistoryPanel
				session={session}
				controller={controller}
				revision={0}
				shownId={undefined}
				readOnly={false}
				onShow={() => {}}
				notify={() => {}}
			/>,
		);
		await el("[data-document-version]");
		await click(q("[data-search-toggle]"));
		await waitFor(() => expect(release).toBeDefined());
		view.unmount();
		await act(async () => {
			release!({ items: [version("v1", todayNoon() - 60_000)], next: "2" });
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(loads).toBe(2);
	});

	it("keeps loaded pages, open days, filter and the selected version across closing and reopening, and names in place", async () => {
		const noon = todayNoon();
		const pageOne = [
			version("target", noon, { name: "Target", kind: "named" }),
			...Array.from({ length: 4 }, (_, i) => version(`p1_${i}`, noon - (i + 1) * 60_000)),
		];
		const pageTwo = [
			version("old_named", noon - 24 * 3600_000, { name: "Old named", kind: "named", authors: [author("Claude")] }),
			version("old_auto", noon - 24 * 3600_000 - 60_000, { authors: [author("Claude")] }),
		];
		const { session, calls, listVersions, createVersion } = fakeSession({
			pages: [{ items: pageOne, next: "1" }, { items: pageTwo }],
			nameVersion: (id, name) => {
				const all = [...pageOne, ...pageTwo];
				const existing = all.find((item) => item.id === id)!;
				return { ...existing, ...(name ? { name, kind: "named" as const } : { name: undefined }) };
			},
			createVersion: (name) => version("created", noon + 60_000, { name, kind: "named" }),
		});
		const controller = new CloudHistoryController(session);
		const scrollIntoView = vi.fn();
		const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
		HTMLElement.prototype.scrollIntoView = scrollIntoView;
		const renderControlled = (shownId?: string) => (
			<HistoryPanel
				session={session}
				controller={controller}
				revision={0}
				shownId={shownId}
				readOnly={false}
				onShow={() => {}}
				notify={() => {}}
			/>
		);
		const first = render(renderControlled());
		await el("[data-document-version]");
		await click(q("[data-show-older-versions]"));
		await waitFor(() => expect(calls).toHaveLength(2));
		// Open Yesterday so the open-day choice is non-default, and collapse Today.
		await click(daySection("Yesterday")!.querySelector("[data-day-toggle]"));
		expect(daySection("Yesterday")!.querySelector("[data-day-toggle]")!.getAttribute("aria-expanded")).toBe("true");
		expect(q("[data-document-version='old_auto']")).not.toBeNull();
		await click(daySection("Today")!.querySelector("[data-day-toggle]"));
		expect(daySection("Today")!.querySelector("[data-day-toggle]")!.getAttribute("aria-expanded")).toBe("false");
		first.unmount();
		expect(calls).toHaveLength(2);

		// Reopen with the older unnamed version selected: its day expands and it scrolls into view without reloading.
		const second = render(renderControlled("old_auto"));
		await el("[data-document-version='old_auto']");
		expect(calls).toHaveLength(3);
		expect(calls[2]).toEqual({ limit: 200 });
		const active = q("[data-document-version='old_auto']")!;
		expect(active.querySelector("[data-show-version]")!.getAttribute("aria-current")).toBe("true");
		expect(active.querySelector("[data-version-shown]")).not.toBeNull();
		expect(scrollIntoView).toHaveBeenCalled();

		// Naming an existing version updates it in place and keeps page 2 loaded.
		await click(q("[data-document-version='old_named'] [data-name-version]"));
		const input = await el<HTMLInputElement>("[data-inline-rename]");
		await act(async () => {
			fireEvent.change(input, { target: { value: "Renamed" } });
			fireEvent.keyDown(input, { key: "Enter" });
		});
		await waitFor(() => expect(q("[data-document-version='old_named']")!.textContent).toContain("Renamed"));
		expect(listVersions).toHaveBeenCalledTimes(3);
		expect(q("[data-document-version='old_auto']")).not.toBeNull();

		// Naming the current version prepends the returned version without a reload.
		await click(q("[data-name-current-version]"));
		const newName = await el<HTMLInputElement>("[data-inline-rename]");
		await act(async () => {
			fireEvent.change(newName, { target: { value: "Camera ready" } });
			fireEvent.keyDown(newName, { key: "Enter" });
		});
		await waitFor(() => expect(document.querySelector("[data-document-version='created']")?.textContent).toContain("Camera ready"));
		expect(createVersion).toHaveBeenCalledWith("Camera ready");
		expect(listVersions).toHaveBeenCalledTimes(3);
		second.unmount();
		HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
	});

	it("keeps the Named filter across reopening", async () => {
		const noon = todayNoon();
		const pageOne = [
			version("named", noon, { name: "Camera ready", kind: "named" }),
			...Array.from({ length: 10 }, (_, i) => version(`fill_${i}`, noon - (i + 1) * 60_000)),
		];
		const { session, listVersions } = fakeSession({ pages: [{ items: pageOne }] });
		const controller = new CloudHistoryController(session);
		const renderControlled = () => (
			<HistoryPanel
				session={session}
				controller={controller}
				revision={0}
				shownId={undefined}
				readOnly={false}
				onShow={() => {}}
				notify={() => {}}
			/>
		);
		const first = render(renderControlled());
		await el("[data-document-version]");
		await click(q("[data-named-filter]"));
		expect(q("[data-document-version='named']")).not.toBeNull();
		expect(q("[data-document-version='fill_0']")).toBeNull();
		first.unmount();

		render(renderControlled());
		await el("[data-document-version='named']");
		expect(q("[data-named-filter]")!.getAttribute("aria-pressed")).toBe("true");
		expect(q("[data-document-version='fill_0']")).toBeNull();
		expect(listVersions).toHaveBeenCalledTimes(2);
	});
});


	it("revalidates the newest page on reopen, merging new versions while keeping older pages, open days and scroll place", async () => {
		const noon = todayNoon();
		const v1 = version("v1", noon);
		const v2 = version("v2", noon - 60_000);
		const v3 = version("v3", noon - 24 * 3600_000, { authors: [author("Claude")] });
		const fresh = version("fresh", noon + 10_000);
		let newest = [v1, v2];
		const { session, calls } = fakeSession({
			byCursor: (cursor) => {
				if (cursor === undefined) return { items: newest, next: "older" };
				return { items: [v3] };
			},
		});
		const controller = new CloudHistoryController(session);
		const renderControlled = () => (
			<HistoryPanel
				session={session}
				controller={controller}
				revision={0}
				shownId={undefined}
				readOnly={false}
				onShow={() => {}}
				notify={() => {}}
			/>
		);
		const first = render(renderControlled());
		await el("[data-document-version]");
		await click(q("[data-show-older-versions]"));
		await waitFor(() => expect(calls).toHaveLength(2));
		const yesterday = () =>
			[...document.querySelectorAll<HTMLElement>("[data-history-day]")].find(
				(section) => section.querySelector("[data-day-toggle]")?.getAttribute("data-day-label") === "Yesterday",
			)!;
		await click(yesterday().querySelector("[data-day-toggle]"));
		expect(q("[data-document-version='v3']")).not.toBeNull();
		const scroll = q("[data-history-scroll]")!;
		scroll.scrollTop = 77;
		fireEvent.scroll(scroll);
		first.unmount();

		newest = [fresh, v1, v2];
		render(renderControlled());
		await el("[data-document-version='fresh']");
		expect(calls).toHaveLength(3);
		expect(q("[data-document-version='v3']")).not.toBeNull();
		expect(yesterday().querySelector("[data-day-toggle]")!.getAttribute("aria-expanded")).toBe("true");
		await waitFor(() => expect(q("[data-history-scroll]")!.scrollTop).toBe(77));
	});

	it("stops auto-paging on a failed or stalled page and recovers once through Retry", async () => {
		const noon = todayNoon();
		let mode: "reject" | "stall" | "ok" = "reject";
		const { session, calls } = fakeSession({
			byCursor: (cursor) => {
				if (cursor === undefined) return { items: [version("v0", noon)], next: "1" };
				if (cursor === "1") {
					if (mode === "reject") throw new Error("boom");
					if (mode === "stall") return { items: [], next: "1" };
					return { items: [version("v1", noon - 60_000)] };
				}
				return { items: [] };
			},
		});
		render(panel(session));
		await el("[data-document-version='v0']");
		const scroll = q("[data-history-scroll]")!;
		Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 100 });
		Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 200 });
		Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 150 });
		await act(async () => {
			fireEvent.scroll(scroll);
		});
		await el("[data-history-load-more-error]");
		expect(calls).toHaveLength(2);
		await act(async () => {
			fireEvent.scroll(scroll);
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(calls).toHaveLength(2);

		mode = "stall";
		await click(q("[data-history-retry-more]"));
		await waitFor(() => expect(calls).toHaveLength(3));
		await el("[data-history-load-more-error]");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(calls).toHaveLength(3);

		mode = "ok";
		await click(q("[data-history-retry-more]"));
		await el("[data-document-version='v1']");
		expect(calls).toHaveLength(4);
		expect(q("[data-history-load-more-error]")).toBeNull();
	});

	it("enforces the 20-page auto cap for short-list fill and Named filtering", async () => {
		const clientHeight = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
		const scrollHeight = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(200);
		try {
			const { session, calls } = fakeSession({
				byCursor: (cursor) => {
					const index = cursor === undefined ? 0 : Number(cursor);
					return {
						items: [version(`fill_${index}`, todayNoon() - index * 60_000, { name: `Named ${index}`, kind: "named" })],
						...(index + 1 < 26 ? { next: String(index + 1) } : {}),
					};
				},
			});
			const view = render(panel(session));
			await el("[data-document-version]");
			await waitFor(() => expect(calls.length).toBe(20), { timeout: 3_000 });
			expect(calls.every((call) => call.limit === 200)).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(calls.length).toBe(20);
			expect(q("[data-show-older-versions]")).not.toBeNull();
			view.unmount();
		} finally {
			clientHeight.mockRestore();
			scrollHeight.mockRestore();
		}

		const named = fakeSession({
			byCursor: (cursor) => {
				const index = cursor === undefined ? 0 : Number(cursor);
				return {
					items: [version(`n_${index}`, todayNoon() - index * 60_000, { name: `Named ${index}`, kind: "named" })],
					...(index + 1 < 26 ? { next: String(index + 1) } : {}),
				};
			},
		});
		render(panel(named.session));
		await el("[data-document-version]");
		await click(q("[data-named-filter]"));
		await waitFor(() => expect(named.calls.length).toBe(20), { timeout: 3_000 });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(named.calls.length).toBe(20);
	});

/** The stepper follows the current filtered list. */
const ATLAS: DocumentAgentTarget = { id: "n1:atlas", label: "Atlas", ref: { sessionId: "s-atlas", name: "Atlas", nodeId: "n1", agentId: "atlas" } };
const textLoaders: ModeLoaders = { text: async () => ({ default: sampleMode }) };

function WithColumn({ children }: { children: (column: ReturnType<typeof useSidebarColumn>) => ReactNode }) {
	return children(useSidebarColumn());
}

function Harness({ backend, start }: { backend: Pick<MemoryDocuments, "client">; start?: string }) {
	const keysRef: RefObject<DocumentKeys> = { current: {} };
	const [id, setId] = useState(start);
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	const agents: DocumentAgents = {
		targets: [ATLAS],
		missingAccess: () => undefined,
		activeId: ATLAS.id,
		openAgents: () => setId(undefined),
		select: () => {},
		track: () => {},
		ask: () => {},
	};
	return (
		<WorkspaceShellProvider store={store}>
			<WithColumn>
				{(column) => (
					<DocumentsWorkspace
						client={backend.client}
						loaders={textLoaders}
						darwinDesktop={false}
						column={column}
						activityRail={<span data-leave="" />}
						{...(id ? { documentId: id } : {})}
						onOpenDocument={setId}
						keysRef={keysRef}
						agents={agents}
					/>
				)}
			</WithColumn>
		</WorkspaceShellProvider>
	);
}

beforeEach(() => {
	vi.stubGlobal("innerWidth", 1_512);
	vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_200);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(private cb: IntersectionObserverCallback) {}
			observe(element: Element) {
				this.cb(
					[{ target: element, intersectionRatio: 1, boundingClientRect: element.getBoundingClientRect() } as IntersectionObserverEntry],
					this as unknown as IntersectionObserver,
				);
			}
			unobserve() {}
			disconnect() {}
		},
	);
});

describe("Version bar Older / Newer stepper", () => {
	it("steps through adjacent versions following the Named filter and disables cleanly at the ends", async () => {
		const SOURCE = "The first line stays.\nThe second line will change.\nThe third line is long.";
		const backend = createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });
		renderWithApi(<Harness backend={backend} start="doc" />, (async () => new Response("{}")) as typeof fetch);
		await el<HTMLTextAreaElement>("[data-document-canvas] textarea");
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		for (let i = 1; i <= 8; i++) await act(async () => void (await other.createVersion(`Fill ${i}`)));
		await act(async () => void (await other.createVersion("One")));
		await act(async () => void (await other.createVersion("Two")));
		await act(async () => void (await other.createVersion("Three")));
		other.close();
		// An agent edit adds an automatic version that the Named filter leaves out.
		await act(async () => {
			backend.agent(ATLAS.ref).edit("doc", [{ op: "replace", expected: "first line", text: "opening line" }]);
		});
		await waitFor(async () => expect((await el<HTMLTextAreaElement>("[data-document-canvas] textarea")).value).toContain("opening line"));
		await click(q("[data-document-menu]"));
		await click(await el("[data-document-panel-toggle='history']"));
		await click(await el("[data-named-filter]"));
		const twoRow = [...document.querySelectorAll<HTMLElement>("[data-document-version]")].find((row) => row.textContent?.includes("Two"))!;
		expect(twoRow).toBeDefined();
		await click(twoRow.querySelector("[data-show-version]"));
		await el("[data-version-preview]");
		// The popover closed; read the version name from the bar.
		expect(q("[data-version-preview]")!.textContent).toContain("Two");
		// Newer: Three, then disabled at the newest filtered version (the newer auto version is not Named).
		await click(q("[data-version-newer]"));
		await waitFor(() => expect(q("[data-version-preview]")!.textContent).toContain("Three"));
		expect(q<HTMLButtonElement>("[data-version-newer]")!.disabled).toBe(true);
		// Older: Two, One (adjacent in the filtered list).
		await click(q("[data-version-older]"));
		await waitFor(() => expect(q("[data-version-preview]")!.textContent).toContain("Two"));
		await click(q("[data-version-older]"));
		await waitFor(() => expect(q("[data-version-preview]")!.textContent).toContain("One"));
		// Reopen the list and choose the oldest named version: Older is disabled there.
		await click(q("[data-version-picker]"));
		const oldestRow = [...document.querySelectorAll<HTMLElement>("[data-document-version]")].find((row) => row.textContent?.includes("Fill 1"))!;
		expect(oldestRow).toBeDefined();
		await click(oldestRow.querySelector("[data-show-version]"));
		await waitFor(() => expect(q("[data-version-preview]")!.textContent).toContain("Fill 1"));
		expect(q<HTMLButtonElement>("[data-version-older]")!.disabled).toBe(true);
		expect(q<HTMLButtonElement>("[data-version-newer]")!.disabled).toBe(false);
	});

	it("does not let a pending Older page overwrite Newer", async () => {
		const SOURCE = "The first line stays.\nThe second line will change.\nThe third line is long.";
		const backend = createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		const one = await other.createVersion("One");
		const two = await other.createVersion("Two");
		const three = await other.createVersion("Three");
		other.close();
		let releaseOlder: (() => void) | undefined;
		const realOpen = backend.client.open.bind(backend.client);
		backend.client.open = (id) => {
			const session = realOpen(id);
			session.listVersions = async (cursor) => {
				if (cursor === undefined) return { items: [three, two], next: "older" };
				if (cursor === "older") {
					return new Promise((resolve) => {
						releaseOlder = () => resolve({ items: [one] });
					});
				}
				return { items: [] };
			};
			return session;
		};
		renderWithApi(<Harness backend={backend} start="doc" />, (async () => new Response("{}")) as typeof fetch);
		await el<HTMLTextAreaElement>("[data-document-canvas] textarea");
		await click(q("[data-document-menu]"));
		await click(await el("[data-document-panel-toggle='history']"));
		const twoRow = [...document.querySelectorAll<HTMLElement>("[data-document-version]")].find((row) => row.textContent?.includes("Two"))!;
		await click(twoRow.querySelector("[data-show-version]"));
		await el("[data-version-preview]");
		expect(q("[data-version-preview]")!.textContent).toContain("Two");
		await click(q("[data-version-older]"));
		await waitFor(() => expect(releaseOlder).toBeDefined());
		await click(q("[data-version-newer]"));
		await waitFor(() => expect(q("[data-version-preview]")!.textContent).toContain("Three"));
		await act(async () => {
			releaseOlder!();
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(q("[data-version-preview]")!.textContent).toContain("Three");
	});

	it("does not let a pending Older read overwrite Back", async () => {
		const SOURCE = "The first line stays.\nThe second line will change.\nThe third line is long.";
		const backend = createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		const two = await other.createVersion("Two");
		const three = await other.createVersion("Three");
		other.close();
		let releaseOpen: (() => void) | undefined;
		const realOpen = backend.client.open.bind(backend.client);
		backend.client.open = (id) => {
			const session = realOpen(id);
			const realOpenVersion = session.openVersion.bind(session);
			session.listVersions = async (cursor) => (cursor === undefined ? { items: [three, two] } : { items: [] });
			session.openVersion = (versionId) => {
				if (versionId === two.id) {
					return new Promise((resolve) => {
						releaseOpen = () => resolve(realOpenVersion(versionId));
					});
				}
				return realOpenVersion(versionId);
			};
			return session;
		};
		renderWithApi(<Harness backend={backend} start="doc" />, (async () => new Response("{}")) as typeof fetch);
		await el<HTMLTextAreaElement>("[data-document-canvas] textarea");
		await click(q("[data-document-menu]"));
		await click(await el("[data-document-panel-toggle='history']"));
		const threeRow = [...document.querySelectorAll<HTMLElement>("[data-document-version]")].find((row) => row.textContent?.includes("Three"))!;
		await click(threeRow.querySelector("[data-show-version]"));
		await el("[data-version-preview]");
		await click(q("[data-version-older]"));
		await waitFor(() => expect(releaseOpen).toBeDefined());
		await click(q("[data-close-version]"));
		await waitFor(() => expect(q("[data-version-preview]")).toBeNull());
		await act(async () => {
			releaseOpen!();
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(q("[data-version-preview]")).toBeNull();
	});
});
