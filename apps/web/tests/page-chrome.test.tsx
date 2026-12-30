import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import SOURCE from "../../../assets/pika-icon.svg?raw";
import INDEX_HTML from "../index.html?raw";
import BOOT_JS from "../public/boot.js?raw";
import FAVICON from "../public/favicon.svg?raw";
import { PikaLogo } from "../src/components/icons";
import { PAGE_COLUMN } from "../src/components/ui";
import type { RunDetail, SessionDetail } from "../src/lib/types";
import { TRAJECTORY_COLUMN, TRANSCRIPT_COLUMN } from "../src/pages/SessionView";
import { onlineSession, summary } from "./support/fixtures";
import { installMatchMedia } from "./support/media";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const logoShapes = (svg: string) =>
	[...svg.matchAll(/<(path|circle)\b[^>]*>/g)].map((m) => {
		const a = (n: string) => new RegExp(`\\b${n}=["']([^"']*)["']`).exec(m[0])?.[1] ?? "";
		return m[1] === "path" ? `${a("fill")} ${a("d")}` : `${a("fill")} circle ${a("cx")} ${a("cy")} ${a("r")}`;
	});
const run = (): RunDetail => ({
	run: {
		runId: "r-1",
		device: "mini",
		repo: "pi-extensions",
		title: "Add pika search",
		status: "running",
		startedAt: "2026-10-20T09:00:00.000Z",
		lastAt: "2026-10-20T09:00:00.000Z",
		stepCount: 0,
	},
	events: [],
	steps: [],
});
const sessionOf = (title: string, extra: Partial<SessionDetail> = {}) => ({
	detail: summary("s1", { title, ...extra }),
	turns: [],
	entries: [],
});
const hasClasses = (el: Element, classes: string) => {
	for (const name of classes.split(" ")) expect(el.classList).toContain(name);
};
const findH1 = (name: string, opts?: Parameters<typeof screen.findByRole>[2]) => screen.findByRole("heading", { name, level: 1 }, opts);

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("logo", () => {
	it("draws the same four shapes as assets/pika-icon.svg", () => {
		const svg = render(<PikaLogo size={22} />).container.querySelector("svg")!;
		expect([
			svg.getAttribute("viewBox"),
			svg.getAttribute("width"),
			svg.getAttribute("aria-hidden"),
			logoShapes(svg.outerHTML),
			logoShapes(SOURCE).length,
		]).toEqual(["0 0 1254 1254", "22", "true", logoShapes(SOURCE), 4]);
	});
	it("leads the sign band's home link, which is still named pika", async () => {
		renderApp("/", createFakeServer({}).fetch);
		const band = await screen.findByRole("banner", {}, firstRender);
		const home = within(band).getByRole("link", { name: "pika" });
		expect([
			band.hasAttribute("data-sign-band"),
			home.getAttribute("href"),
			home.querySelector("svg[data-pika-logo]")?.getAttribute("width"),
			Boolean(home.compareDocumentPosition(within(band).getByRole("navigation", { name: "Main" })) & Node.DOCUMENT_POSITION_FOLLOWING),
		]).toEqual([true, "/", "22", true]);
	});
	it("keeps a section's tab current on the pages inside it, and its own page the only current page", async () => {
		const server = createFakeServer({ sessions: [sessionOf("Fix the parser")], runs: [run()] });
		const current = (name: string) =>
			within(screen.getByRole("navigation", { name: "Main" }))
				.getByRole("link", { name })
				.getAttribute("aria-current");
		const { unmount } = renderApp("/", server.fetch);
		await screen.findByRole("navigation", { name: "Main" });
		expect(current("Sessions")).toBe("page");
		unmount();
		renderApp("/s/s1", server.fetch);
		await findH1("Fix the parser", firstRender);
		expect([current("Sessions"), current("Herder runs")]).toEqual(["true", null]);
	});
	it("wires the favicon to /favicon.svg matching assets/pika-icon.svg", () => {
		expect([/<link rel="icon"[^>]*href="([^"]*)"/.exec(INDEX_HTML)?.[1] ?? "", logoShapes(FAVICON)]).toEqual([
			"/favicon.svg",
			logoShapes(SOURCE),
		]);
	});
});

describe("the page shell under the nodes Content-Security-Policy", () => {
	it("has no inline script and no <base>: only same-origin script files run", () => {
		const scripts = [...INDEX_HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
		expect(scripts.length).toBeGreaterThan(0);
		for (const [, attrs, body] of scripts) expect([/\ssrc="\.\/[^"]+"/.test(attrs), body.trim()]).toEqual([true, ""]);
		expect([
			/<base\b|createElement\(["']base/.test(INDEX_HTML),
			INDEX_HTML.includes('<script vite-ignore src="./boot.js"></script>'),
		]).toEqual([false, true]);
	});
	it.each([
		["dark", false, "dark"],
		["light", true, "light"],
		[null, true, "dark"],
		[null, false, "light"],
		["bogus", true, "dark"],
	] as const)("boot.js sets the theme from storage %s (system dark: %s) to %s", (stored, systemDark, theme) => {
		if (stored) localStorage.setItem("pika-theme", stored);
		installMatchMedia(systemDark);
		new Function(BOOT_JS)();
		expect(document.documentElement.dataset.theme).toBe(theme);
	});
});

describe("page width", () => {
	it.each(["/settings", "/settings/nodes"] as const)(
		"renders %s in the full-viewport Settings shell without the Dashboard masthead",
		async (path) => {
			renderApp(path, createFakeServer({}).fetch);
			await waitFor(
				() => expect(document.querySelector(`[data-client-settings='${path === "/settings" ? "general" : "nodes"}']`)).not.toBeNull(),
				firstRender,
			);
			expect(document.querySelector("[data-sign-band]")).toBeNull();
		},
	);
	it.each([
		["/", "Sessions"],
		["/runs", "Herder runs"],
		["/runs/r-1", "Add pika search"],
		["/search", "Search"],
		["/active", "Active sessions"],
		["/nowhere", "This page doesn’t exist"],
	] as const)("puts %s in the shared page column", async (path, title) => {
		renderApp(path, createFakeServer({ sessions: [sessionOf("Fix the parser")], runs: [run()] }).fetch);
		const heading = await findH1(title, firstRender);
		const page = document.querySelector<HTMLElement>("[data-scroll-root] > div")!;
		hasClasses(page, PAGE_COLUMN);
		expect([page.contains(heading), page.className.match(/max-w-\[[^\]]+\]/g)]).toEqual([true, [/max-w-\[[^\]]+\]/.exec(PAGE_COLUMN)![0]]]);
	});
	it("gives the session header the full width, and the transcript body a reading column", async () => {
		const server = createFakeServer({ sessions: [sessionOf("Fix the parser")] });
		const checkHeader = async (path: string) => {
			const view = renderApp(path, server.fetch);
			const heading = await findH1("Fix the parser", firstRender);
			const header = heading.closest<HTMLElement>("[data-session-header]")!;
			hasClasses(header, TRAJECTORY_COLUMN);
			expect([/max-w-/.test(header.className), header.querySelector("[data-kpi-strip]")?.parentElement]).toEqual([false, header]);
			return { view, heading };
		};
		(await checkHeader("/s/s1")).view.unmount();
		const { heading } = await checkHeader("/s/s1?view=transcript");
		const body = document.querySelector("[data-transcript-body]")!;
		hasClasses(body, TRANSCRIPT_COLUMN);
		expect([body.contains(heading), TRANSCRIPT_COLUMN.includes("max-w-[1100px]")]).toEqual([false, true]);
	});
});

describe("title badges", () => {
	it("follow the session title, which is clamped to two lines", async () => {
		renderApp(
			"/s/s1",
			createFakeServer({
				sessions: [sessionOf("Refactor the parser", { lastAt: new Date(Date.now() - 10_000).toISOString() })],
				online: [onlineSession("s1")],
			}).fetch,
		);
		const heading = await findH1("Refactor the parser", firstRender);
		await waitFor(() => expect(document.querySelector("[data-online]")).not.toBeNull());
		const badges = heading.nextElementSibling as HTMLElement;
		expect([
			heading.classList.contains("line-clamp-2"),
			heading.getAttribute("title"),
			badges.hasAttribute("data-title-badges"),
			badges.classList.contains("shrink-0"),
			badges.querySelector("[data-live]")?.textContent,
			badges.querySelector("[data-online]")?.textContent,
		]).toEqual([true, "Refactor the parser", true, true, "live", "Online"]);
	});
	it("leave a title without badges a plain heading", async () => {
		renderApp("/s/s1", createFakeServer({ sessions: [sessionOf("Old session")] }).fetch);
		expect([
			(await findH1("Old session", firstRender)).classList.contains("inline"),
			document.querySelector("[data-title-badges]"),
		]).toEqual([false, null]);
	});
});

describe("empty states", () => {
	const emptyBox = async (text: string) => (await screen.findByText(text, {}, firstRender)).closest<HTMLElement>("[data-state=empty]")!;
	it("shows the logo when there are no Herder runs yet", async () => {
		renderApp("/runs", createFakeServer({}).fetch);
		const empty = await emptyBox("No Herder runs");
		expect([
			empty.textContent?.includes("Runs appear here once a device uploads a Herder journal."),
			empty.querySelector("svg[data-pika-logo]")?.getAttribute("width"),
		]).toEqual([true, "40"]);
	});
	it("keeps an empty search plain", async () => {
		renderApp("/search?q=nothing", createFakeServer({}).fetch);
		expect((await emptyBox("No results")).querySelector("svg")).toBeNull();
	});
});
