import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserPage } from "../src/components/AuthGate";
import { ApiError } from "../src/lib/api";
import { formatWait } from "../src/lib/format";
import { browserLocation, loginErrorMessage, safeNext } from "../src/pages/Login";
import { assistantMessage, entry, header, summary, turn, userMessage } from "./support/fixtures";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer, type FakeSession } from "./support/server";
import { jsonResponse } from "./support/workspace";

const session = (): FakeSession => ({
	detail: summary("s1", { title: "Protected session" }),
	entries: [entry(0, header("s1")), entry(1, userMessage("hello")), entry(2, assistantMessage([{ type: "text", text: "hi" }]))],
	turns: [turn(0, 1, 2, { userText: "hello" })],
});
const submitPassword = (input: HTMLElement, value: string) => {
	fireEvent.change(input, { target: { value } });
	fireEvent.click(screen.getByRole("button", { name: "Continue" }));
};
const findHeading = (name: string, opts?: Parameters<typeof screen.findByRole>[2]) => screen.findByRole("heading", { name }, opts);

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("login", () => {
	it("sends the user to the login page and back after signing in", async () => {
		const server = createFakeServer({ sessions: [session()], password: "hunter2" });
		renderApp("/s/s1", server.fetch);
		expect([Boolean(await findHeading("Sign in to pika", firstRender)), screen.queryByRole("navigation", { name: "Main" })]).toEqual([
			true,
			null,
		]);
		const input = screen.getByLabelText("Password");
		submitPassword(input, "wrong");
		expect([Boolean(await screen.findByText("Wrong password")), server.state.authenticated]).toEqual([true, false]);
		submitPassword(input, "hunter2");
		expect([
			Boolean(await findHeading("Protected session", firstRender)),
			server.state.authenticated,
			Boolean(await screen.findByRole("button", { name: "Sign out" })),
		]).toEqual([true, true, true]);
	});
	it("queries nothing of the owner's read API but `me` before a signed-out browser reaches the login page", async () => {
		const server = createFakeServer({ sessions: [session()], password: "hunter2" });
		renderApp("/", server.fetch);
		expect([
			Boolean(await findHeading("Sign in to pika")),
			server.calls.includes("/api/public/sessions?limit=1"),
			server.calls.filter((c) => c.startsWith("/api/v1/")),
			screen.queryByRole("link", { name: "Browse public trajectories" }),
		]).toEqual([true, true, ["/api/v1/me"], null]);
	});
	it("signs in on a card with the logo and the server's version", async () => {
		renderApp("/login", createFakeServer({ password: "hunter2", revision: "56b7f44" }).fetch);
		const form = await screen.findByRole("form", { name: "Sign in" });
		const f = within(form);
		expect([
			form.querySelector("svg[data-pika-logo]")?.getAttribute("aria-hidden"),
			Boolean(f.getByRole("heading", { name: "Sign in to pika" })),
			f.queryByText("This server is password protected.") === null,
			document.activeElement,
			(f.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled,
		]).toEqual(["true", true, true, f.getByLabelText("Password"), true]);
		await waitFor(() => expect(document.querySelector("[data-server-version]")?.textContent).toBe("pika 0.4.0 (56b7f44)"));
		expect(form.contains(document.querySelector("[data-server-version]"))).toBe(false);
	});
	it("shows no version line on the login page while health is failing", async () => {
		const server = createFakeServer({ password: "hunter2" });
		server.state.healthFailures = 100;
		renderApp("/login", server.fetch);
		await screen.findByRole("form", { name: "Sign in" });
		await waitFor(() => expect(server.calls.includes("/api/health")).toBe(true));
		expect(document.querySelector("[data-server-version]")).toBeNull();
	});
	it("sends any 401 to the login page in password mode", async () => {
		const base = createFakeServer({ sessions: [session()], password: "hunter2" });
		renderApp("/s/s1", (input, init) =>
			String(input).endsWith("/api/v1/me")
				? Promise.resolve(jsonResponse({ authenticated: true, passwordRequired: true, authMode: "password" }))
				: base.fetch(input, init),
		);
		expect(await findHeading("Sign in to pika", firstRender)).toBeTruthy();
	});
	it.each(["proxy", "none"] as const)("reloads instead of showing the password form on a 401 in %s mode", async (authMode) => {
		sessionStorage.clear();
		const reload = vi.spyOn(browserPage, "reload").mockImplementation(() => {});
		const base = createFakeServer({ sessions: [session()], authMode });
		let sawPassword = false;
		const observer = new MutationObserver(() => {
			sawPassword ||= document.querySelector("input[type=password]") !== null;
		});
		observer.observe(document.body, { childList: true, subtree: true });
		try {
			renderApp("/s/s1", (input, init) =>
				String(input).includes("/api/v1/sessions") ? Promise.resolve(new Response("", { status: 401 })) : base.fetch(input, init),
			);
			await waitFor(() => expect(reload).toHaveBeenCalled(), firstRender);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect([reload.mock.calls.length, sawPassword, screen.queryByRole("heading", { name: "Sign in to pika" })]).toEqual([1, false, null]);
		} finally {
			observer.disconnect();
			reload.mockRestore();
		}
	});
	it("stays open when no password is configured", async () => {
		renderApp("/s/s1", createFakeServer({ sessions: [session()] }).fetch);
		expect(await findHeading("Protected session", firstRender)).toBeTruthy();
		await waitFor(() => expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull());
	});
	it("shows the wait after too many failed attempts", async () => {
		const server = createFakeServer({ sessions: [session()], password: "hunter2", loginRetryAfter: 840 });
		renderApp("/", server.fetch);
		const input = await screen.findByLabelText("Password");
		for (let i = 0; i < 5; i++) {
			submitPassword(input, `wrong-${i}`);
			expect(await screen.findByText("Wrong password")).toBeTruthy();
		}
		submitPassword(input, "hunter2");
		expect([Boolean(await screen.findByText("Too many attempts. Try again in 14 minutes.")), server.state.authenticated]).toEqual([
			true,
			false,
		]);
	});
	it("words the rate-limit wait in minutes or seconds", () => {
		const lim = (retryAfter?: number) =>
			new ApiError(
				429,
				"too_many_attempts",
				{ error: "too_many_attempts", ...(retryAfter !== undefined ? { details: { retryAfter } } : {}) },
				retryAfter,
			);
		expect([
			loginErrorMessage(lim(45)),
			loginErrorMessage(lim(61)),
			loginErrorMessage(lim(undefined)),
			loginErrorMessage(new ApiError(401, "invalid_password")),
			formatWait(1),
			formatWait(60),
			formatWait(900),
		]).toEqual([
			"Too many attempts. Try again in 45 seconds.",
			"Too many attempts. Try again in 2 minutes.",
			"Too many attempts. Try again later.",
			"Wrong password",
			"1 second",
			"1 minute",
			"15 minutes",
		]);
	});
	it.each(["proxy", "none"] as const)("never shows the login page in %s mode", async (authMode) => {
		renderApp("/login?next=%2Fs%2Fs1", createFakeServer({ sessions: [session()], authMode }).fetch);
		expect([
			Boolean(await findHeading("Protected session", firstRender)),
			screen.queryByRole("heading", { name: "Sign in to pika" }),
			screen.queryByRole("button", { name: "Sign out" }),
		]).toEqual([true, null, null]);
	});
	it("only follows same-app paths after login and rejects control-char/whitespace smuggling", () => {
		for (const ok of ["/s/abc?seq=3", "/search?q=hello world"]) expect(safeNext(ok)).toBe(ok);
		for (const bad of [
			"//evil.example",
			"/\\evil.example",
			"/\t/evil.com",
			"/\n/evil.com",
			"/\r/evil.com",
			"/\0/evil.com",
			"/\x7f/evil.com",
			"/ /evil.com",
			"/./login?next=/x",
			"https://evil.example",
			"/login?next=/x",
			null,
		])
			expect(safeNext(bad)).toBe("/");
	});
	it.each([
		[
			"after password login",
			{ password: "hunter2" },
			"/login?next=%2Fauth%2Fclient%2Fauthorize%3Fport%3D9123",
			"/u/alice/auth/client/authorize?port=9123",
			true,
		],
		[
			"when already authenticated or in proxy/none mode",
			{ authMode: "proxy" as const },
			"/login?next=%2Fu%2Falice%2Fauth%2Fclient%2Fauthorize%3Fchallenge%3Dabc%23frag",
			"/u/alice/auth/client/authorize?challenge=abc#frag",
			false,
		],
	])("performs a full-page redirect for /auth/client/authorize %s", async (_label, opts, path, expected, needsLogin) => {
		const replace = vi.spyOn(browserLocation, "replace").mockImplementation(() => {});
		try {
			const server = createFakeServer({ sessions: [session()], ...opts });
			renderApp(path, (input, init) => server.fetch(String(input).replace(/^\/u\/alice/, ""), init), "/u/alice");
			if (needsLogin) submitPassword(await screen.findByLabelText("Password"), "hunter2");
			await waitFor(() => expect(replace).toHaveBeenCalledWith(expected));
		} finally {
			replace.mockRestore();
		}
	});
});
