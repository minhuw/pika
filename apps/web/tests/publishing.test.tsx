import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PikaApi, type PublishingSettings } from "../src/lib/api";
import { inGuestView } from "../src/lib/guestView";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { row, session } from "./support/trajectory";
import { jsonResponse } from "./support/workspace";

const hrefOf = (name: string | RegExp, root?: HTMLElement) =>
	(root ? within(root) : screen).getByRole("link", { name }).getAttribute("href");
const findHref = async (name: string | RegExp, opts?: Parameters<typeof screen.findByRole>[2]) =>
	(await screen.findByRole("link", { name }, opts)).getAttribute("href");
const findHeading = (name: string | RegExp, opts?: Parameters<typeof screen.findByRole>[2]) => screen.findByRole("heading", { name }, opts);
const findMain = (opts?: Parameters<typeof screen.findByRole>[2]) => screen.findByRole("navigation", { name: "Main" }, opts);
const qRole = (role: string, name: string | RegExp) => screen.queryByRole(role, { name });
const pubRoute = (src: ReturnType<typeof createFakeServer>, input: RequestInfo | URL, init?: RequestInit) =>
	src.fetch(String(input).replace(/^\/api\/public\//, "/api/v1/"), init);

function publicServer(sessions = [session()]) {
	const source = createFakeServer({ sessions });
	const calls: string[] = [];
	const fetchFn: typeof fetch = async (input, init) => {
		const url = String(input);
		calls.push(url);
		return url.startsWith("/api/public/")
			? pubRoute(source, input, init)
			: url === "/api/health"
				? source.fetch(input, init)
				: jsonResponse({ error: "unauthorized" }, 401);
	};
	return { fetch: fetchFn, calls };
}
function guestServer(published = [session()], { signedIn = false } = {}) {
	const owner = createFakeServer({ sessions: [session()], password: "hunter2", authenticated: signedIn });
	const gallery = createFakeServer({ sessions: published });
	const fetchFn: typeof fetch = (input, init) =>
		String(input).startsWith("/api/public/") ? pubRoute(gallery, input, init) : owner.fetch(input, init);
	return { fetch: fetchFn, owner, gallery };
}
function settingsFetch(failPatch = false) {
	const source = createFakeServer({ password: "password", authenticated: true });
	const pikaKey = "repo:https://github.com/org/pika";
	let settings: PublishingSettings = { projects: [{ project: "pika", projectKey: pikaKey, sessionCount: 2, published: false }] };
	const mutations: unknown[] = [];
	const fetchFn: typeof fetch = async (input, init) => {
		if (String(input) !== "/api/v1/settings/publishing") return source.fetch(input, init);
		if (init?.method === "PATCH") {
			if (failPatch) return jsonResponse({ error: "failed_to_save" }, 500);
			const body = JSON.parse(String(init.body));
			mutations.push(body);
			settings = { projects: [{ ...settings.projects[0]!, published: body.published }] };
		}
		return jsonResponse(settings);
	};
	return { fetch: fetchFn, mutations, pikaKey };
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("project publishing", () => {
	it("publishes and unpublishes a project from Settings and links to its public gallery", async () => {
		const { fetch, mutations, pikaKey } = settingsFetch();
		renderApp("/settings/publishing", fetch);
		expect(await screen.findByRole("heading", { name: "Publishing & Data", level: 1 }, firstRender)).toBeTruthy();
		const toggle = await screen.findByRole("switch", { name: "Publish pika" });
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		fireEvent.click(toggle);
		await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
		expect(hrefOf(/View public project/)).toBe(`/public?projectKey=${encodeURIComponent(pikaKey)}`);
		fireEvent.click(toggle);
		await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
		expect([mutations, Boolean(screen.getByText(/Publishing includes existing and future trajectories/))]).toEqual([
			[
				{ projectKey: pikaKey, published: true },
				{ projectKey: pikaKey, published: false },
			],
			true,
		]);
	});
	it("shows a failed publication without marking the project public", async () => {
		renderApp("/settings/publishing", settingsFetch(true).fetch);
		fireEvent.click(await screen.findByRole("switch", { name: "Publish pika" }, firstRender));
		expect([
			Boolean(await screen.findByText("failed_to_save")),
			screen.getByRole("switch", { name: "Publish pika" }).getAttribute("aria-checked"),
		]).toEqual([true, "false"]);
	});
	it("browses and opens public trajectories without login or relay requests", async () => {
		const server = publicServer();
		renderApp("/public?project=pika", server.fetch);
		expect(await findHeading("Published trajectories", firstRender)).toBeTruthy();
		const link = await screen.findByRole("link", { name: /Fix the flaky test/ });
		expect(link.getAttribute("href")).toBe("/public/s/t1");
		fireEvent.click(link);
		expect(await findHeading("Fix the flaky test", firstRender)).toBeTruthy();
		await waitFor(() => expect(document.querySelector("[data-trajectory]")).toBeTruthy(), firstRender);
		expect(screen.getByRole("button", { name: "Replay the session" })).toBeTruthy();
		fireEvent.click(row("[data-kind='llm']"));
		await screen.findByRole("tab", { name: "Rendered" });
		expect([
			qRole("tab", "Context"),
			qRole("link", "Export JSONL"),
			qRole("navigation", "Main"),
			server.calls.some((c) => c.startsWith("/api/v1/")),
			server.calls.includes("/api/public/sessions/t1/trace"),
		]).toEqual([null, null, null, false, true]);
	});
	it("serves the public transcript and keeps project navigation public", async () => {
		const server = publicServer();
		renderApp("/public/s/t1?view=transcript", server.fetch);
		await waitFor(() => expect(document.querySelector("[data-session-page='transcript']")).toBeTruthy(), firstRender);
		fireEvent.click(await screen.findByRole("button", { name: /4 model calls/ }));
		expect([
			Boolean(await screen.findByText("Fixed the retry count.")),
			hrefOf("pika", screen.getByRole("navigation", { name: "Breadcrumb" })),
			server.calls.some((c) => c.startsWith("/api/v1/")),
		]).toEqual([true, "/public/?project=pika", false]);
	});
	it("links a published session to its repository", async () => {
		const published = session();
		published.detail = { ...published.detail, repository: "https://github.com/minhuw/pi-extensions" };
		renderApp("/public/s/t1", publicServer([published]).fetch);
		expect(await findHref("Open minhuw/pi-extensions on GitHub", firstRender)).toBe("https://github.com/minhuw/pi-extensions");
	});
	it("shows an unavailable session publicly without sending the visitor to login", async () => {
		const server = publicServer();
		renderApp("/public/s/private", server.fetch);
		expect([
			Boolean(await findHeading("This session doesn’t exist", firstRender)),
			hrefOf("Back to sessions"),
			document.querySelector("[data-guest-note]"),
			server.calls.includes("/api/v1/me"),
		]).toEqual([true, "/public/", null, false]);
	});
	it("uses anonymous uncached requests under the configured base path", async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		const api = new PikaApi("/pika", async (input, init) => {
			calls.push({ url: String(input), init });
			return jsonResponse({ items: [], nextCursor: null });
		}).forPublic();
		await act(async () => {
			await api.sessions({ project: "repo name" });
		});
		expect([calls[0]?.url, calls[0]?.init?.credentials, calls[0]?.init?.cache, api.rawEntryUrl("a/b", 2)]).toEqual([
			"/pika/api/public/sessions?project=repo+name",
			"omit",
			"no-store",
			"/pika/api/public/sessions/a%2Fb/entries/2/raw",
		]);
	});
});

describe("signed-out visitors", () => {
	it("open the gallery at home when a project is published", async () => {
		renderApp("/?project=pika", guestServer().fetch);
		expect([
			Boolean(await findHeading("Published trajectories", firstRender)),
			Boolean(await screen.findByRole("link", { name: /Fix the flaky test/ })),
			qRole("navigation", "Main"),
			hrefOf("Sign in"),
		]).toEqual([true, true, null, "/login?next=%2F%3Fproject%3Dpika"]);
	});
	it("open a published session's link publicly, and signing in returns to the owner's page", async () => {
		const server = guestServer();
		renderApp("/s/t1", server.fetch);
		expect([Boolean(await findHeading("Fix the flaky test", firstRender)), qRole("navigation", "Main"), hrefOf("Sign in")]).toEqual([
			true,
			null,
			"/login?next=%2Fs%2Ft1",
		]);
		fireEvent.click(screen.getByRole("link", { name: "Sign in" }));
		fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "hunter2" } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect([Boolean(await findMain()), Boolean(await findHeading("Fix the flaky test")), server.owner.state.authenticated]).toEqual([
			true,
			true,
			true,
		]);
	});
	it.each([
		["at a private session's link, with the gallery offered", "/s/private", [session()], "/public"],
		["at home when nothing is published", "/", [], null],
	])("are asked for the password %s", async (_label, path, published, galleryHref) => {
		renderApp(path, guestServer(published).fetch);
		expect(await findHeading("Sign in to pika", firstRender)).toBeTruthy();
		if (galleryHref) expect(await findHref("Browse public trajectories")).toBe(galleryHref);
		else expect(qRole("link", "Browse public trajectories")).toBeNull();
	});
	it("go straight on from a sign-in link when the browser is already signed in", async () => {
		const server = createFakeServer({ sessions: [session()], password: "hunter2", authenticated: true });
		const first = renderApp("/login?next=%2Fs%2Ft1", server.fetch);
		expect([Boolean(await findMain(firstRender)), screen.queryByLabelText("Password")]).toEqual([true, null]);
		first.unmount();
		renderApp("/login", server.fetch);
		await waitFor(() => expect(server.calls).toContain("/api/v1/me"));
		expect(screen.getByRole("heading", { name: "Sign in to pika" })).toBeTruthy();
	});
});

describe("the owner's guest view", () => {
	it("opens a session as a guest sees it, without the owner's API, and returns to the owner's page", async () => {
		const server = guestServer([session()], { signedIn: true });
		renderApp("/s/t1?view=transcript", server.fetch);
		const viewAsGuest = await screen.findByRole("link", { name: "View as guest" }, firstRender);
		expect(viewAsGuest.getAttribute("href")).toBe("/public/s/t1?view=transcript");
		const before = server.owner.calls.length;
		fireEvent.click(viewAsGuest);
		await waitFor(() => expect(document.querySelector("[data-session-page='transcript']")).toBeTruthy());
		expect([
			qRole("navigation", "Main"),
			qRole("link", "Sign in"),
			server.owner.calls.slice(before).filter((c) => c.startsWith("/api/v1/")),
			server.gallery.calls.some((c) => c.startsWith("/api/v1/sessions/t1")),
			hrefOf("Exit guest view"),
		]).toEqual([null, null, [], true, "/login?next=%2Fs%2Ft1%3Fview%3Dtranscript"]);
		fireEvent.click(screen.getByRole("link", { name: "Exit guest view" }));
		expect([Boolean(await findMain()), screen.queryByLabelText("Password"), inGuestView()]).toEqual([true, null, false]);
	});
	it("tells only the owner why a guest misses a private session", async () => {
		renderApp("/s/t1", guestServer([], { signedIn: true }).fetch);
		fireEvent.click(await screen.findByRole("link", { name: "View as guest" }, firstRender));
		expect(await findHeading("This session doesn’t exist")).toBeTruthy();
		const note = document.querySelector<HTMLElement>("[data-guest-note]")!;
		expect([note.textContent, hrefOf("Settings", note)]).toEqual([
			expect.stringContaining("this session’s project isn’t published"),
			"/settings",
		]);
	});
	it("opens the gallery from the session list with its filters, and from any other page", async () => {
		const server = guestServer([session()], { signedIn: true });
		for (const [path, expected] of [
			["/?project=pika", "/public?project=pika"],
			["/memory", "/public"],
		]) {
			const view = renderApp(path, server.fetch);
			expect(await findHref("View as guest", firstRender)).toBe(expected);
			view.unmount();
		}
	});
});
