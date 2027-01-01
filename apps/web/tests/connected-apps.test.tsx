import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ConnectedApp } from "../src/lib/types";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse } from "./support/workspace";

const APPS: ConnectedApp[] = [
	{
		id: "tok_phone",
		name: "Pika for iPhone",
		createdAt: "2026-12-01T10:00:00Z",
		lastSeenAt: "2026-12-01T12:30:00Z",
		scope: "phone",
	},
	{
		id: "tok_desktop",
		name: "Desktop",
		createdAt: "2026-11-01T09:00:00Z",
		lastSeenAt: "2026-12-01T11:00:00Z",
	},
];

function withConnectedApps(initial: ConnectedApp[], opts: { forbidden?: boolean } = {}) {
	let apps = [...initial];
	let failGets = false;
	const server = createFakeServer({ password: "hunter2", authenticated: true, nodes: [], browserSessions: [] });
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const path = new URL(url, "http://localhost").pathname;
		const method = (init?.method ?? "GET").toUpperCase();
		if (path === "/api/v1/auth/clients" || path.startsWith("/api/v1/auth/clients/")) {
			if (opts.forbidden) return jsonResponse({ error: "forbidden" }, 403);
			if (path === "/api/v1/auth/clients" && method === "GET") {
				if (failGets) return jsonResponse({ error: "internal_error", message: "Could not list apps" }, 500);
				return jsonResponse({ items: apps }, 200);
			}
			if (path.startsWith("/api/v1/auth/clients/") && method === "DELETE") {
				const id = decodeURIComponent(path.slice("/api/v1/auth/clients/".length));
				apps = apps.filter((app) => app.id !== id);
				return new Response(null, { status: 204 });
			}
			return jsonResponse({ error: "not_found" }, 404);
		}
		return server.fetch(input, init);
	};
	return {
		fetch: fetchImpl,
		apps: () => apps,
		setApps: (next: ConnectedApp[]) => {
			apps = [...next];
		},
		setFailGets: (fail: boolean) => {
			failGets = fail;
		},
	};
}

describe("Connected apps in Settings › Account & Sessions", () => {
	it("lists connected apps with name, created, last seen and the phone mark", async () => {
		const { fetch } = withConnectedApps(APPS);
		renderApp("/settings/sessions", fetch);
		await waitFor(() => expect(document.querySelectorAll("[data-connected-app]")).toHaveLength(2), firstRender);
		const phone = document.querySelector('[data-connected-app="tok_phone"]') as HTMLElement;
		expect(within(phone).getByText("Pika for iPhone")).toBeTruthy();
		expect(within(phone).getByText("Phone")).toBeTruthy();
		expect(within(phone).getByText(/Created/)).toBeTruthy();
		expect(within(phone).getByText(/Last seen/)).toBeTruthy();
		const desktop = document.querySelector('[data-connected-app="tok_desktop"]') as HTMLElement;
		expect(within(desktop).getByText("Desktop")).toBeTruthy();
		expect(within(desktop).queryByText("Phone")).toBeNull();
	});

	it("revokes a connected app only after confirmation", async () => {
		const server = withConnectedApps(APPS);
		renderApp("/settings/sessions", server.fetch);
		await waitFor(() => expect(document.querySelectorAll("[data-connected-app]")).toHaveLength(2), firstRender);

		fireEvent.click(screen.getByRole("button", { name: "Revoke Pika for iPhone" }));
		const dialog = await screen.findByRole("dialog", { name: "Revoke Pika for iPhone?" });
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(document.querySelector('[data-connected-app="tok_phone"]')).toBeTruthy();
		expect(server.apps()).toHaveLength(2);

		fireEvent.click(screen.getByRole("button", { name: "Revoke Pika for iPhone" }));
		const confirm = await screen.findByRole("dialog", { name: "Revoke Pika for iPhone?" });
		fireEvent.click(within(confirm).getByRole("button", { name: "Revoke" }));
		await waitFor(() => expect(document.querySelector('[data-connected-app="tok_phone"]')).toBeNull());
		expect(server.apps().map((app) => app.id)).toEqual(["tok_desktop"]);
		const section = document.querySelector("[data-connected-apps-section]") as HTMLElement;
		expect(within(section).getByText("Revoked Pika for iPhone.")).toBeTruthy();
	});

	it("shows a notice instead of an error when a desktop token gets 403", async () => {
		const { fetch } = withConnectedApps(APPS, { forbidden: true });
		renderApp("/settings/sessions", fetch);
		await waitFor(() => expect(document.querySelector("[data-connected-apps-token-notice]")).toBeTruthy(), firstRender);
		expect(screen.queryByText("Something went wrong")).toBeNull();
	});

	it("refreshes the open list when a phone signs in", async () => {
		const server = withConnectedApps(APPS.slice(1));
		renderApp("/settings/sessions", server.fetch);
		await waitFor(() => expect(document.querySelectorAll("[data-connected-app]")).toHaveLength(1), firstRender);
		server.setApps(APPS);
		fireEvent.click(screen.getByRole("button", { name: "Refresh connected apps" }));
		await waitFor(() => expect(document.querySelectorAll("[data-connected-app]")).toHaveLength(2));
		expect(document.querySelector('[data-connected-app="tok_phone"]')).toBeTruthy();
	});

	it("keeps the rows and shows a failed refresh", async () => {
		const server = withConnectedApps(APPS);
		renderApp("/settings/sessions", server.fetch);
		await waitFor(() => expect(document.querySelectorAll("[data-connected-app]")).toHaveLength(2), firstRender);
		server.setFailGets(true);
		fireEvent.click(screen.getByRole("button", { name: "Refresh connected apps" }));
		const failure = await waitFor(() => {
			const el = document.querySelector("[data-connected-apps-refresh-error]");
			if (!el) throw new Error("missing refresh error");
			return el as HTMLElement;
		});
		expect(within(failure).getByText(/Could not refresh/)).toBeTruthy();
		expect(document.querySelectorAll("[data-connected-app]")).toHaveLength(2);
		server.setFailGets(false);
		fireEvent.click(screen.getByRole("button", { name: "Refresh connected apps" }));
		await waitFor(() => expect(document.querySelector("[data-connected-apps-refresh-error]")).toBeNull());
		expect(document.querySelectorAll("[data-connected-app]")).toHaveLength(2);
	});
});
