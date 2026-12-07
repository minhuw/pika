import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PikaApi, type PublishingSettings } from "../src/lib/api";
import type { AdoptLocalCandidate } from "../src/lib/types";
import { summary } from "./support/fixtures";
import { mockLayout, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("RFC-008 PikaApi client methods", () => {
	it("calls all Phase 3 REST endpoints with exact HTTP verbs, query parameters, and payloads", async () => {
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			calls.push({ url, method, ...(body !== undefined ? { body } : {}) });
			if (method === "DELETE" && url.includes("/api/v1/workspaces/")) {
				return new Response(null, { status: 204 });
			}
			return json({ items: [], projects: [], conflicts: [], candidates: [] });
		};
		const api = new PikaApi("", fetchImpl);

		await api.workspaces();
		await api.createWorkspace({ name: "Auth Migration" });
		await api.renameWorkspace("ws-1", { name: "Auth v2" });
		await api.deleteWorkspace("ws-1");
		await api.assignAgentWorkspace("mac", "ag-1", "ws-1");
		await api.agents({ kind: "conversation", workspaceId: "ws-1" });
		await api.sessions({ kind: "conversation", projectKey: "repo:https://github.com/acme/api" });
		await api.projectAdoptCandidates();
		await api.adoptLocalProject({ fromKey: "local:mac:abc", toKey: "repo:https://github.com/acme/api" });
		await api.projectDeletionByKey("repo:https://github.com/acme/api");
		await api.deleteProjectByKey("repo:https://github.com/acme/api");
		await api.publishingConflicts();
		await api.resolvePublishingConflict("api", ["repo:https://github.com/acme/api"]);
		await api.dismissPublishingConflict("api");
		await api.relayRooms({ includeArchived: true });

		expect(calls).toEqual([
			{ url: "/api/v1/workspaces", method: "GET" },
			{ url: "/api/v1/workspaces", method: "POST", body: { name: "Auth Migration" } },
			{ url: "/api/v1/workspaces/ws-1", method: "PATCH", body: { name: "Auth v2" } },
			{ url: "/api/v1/workspaces/ws-1", method: "DELETE" },
			{ url: "/api/v1/workspaces/agents/mac/ag-1", method: "PUT", body: { workspaceId: "ws-1" } },
			{ url: "/api/v1/agents?kind=conversation&workspaceId=ws-1", method: "GET" },
			{ url: "/api/v1/sessions?kind=conversation&projectKey=repo%3Ahttps%3A%2F%2Fgithub.com%2Facme%2Fapi", method: "GET" },
			{ url: "/api/v1/projects/adopt-candidates", method: "GET" },
			{
				url: "/api/v1/projects/adopt-local",
				method: "POST",
				body: { fromKey: "local:mac:abc", toKey: "repo:https://github.com/acme/api" },
			},
			{ url: "/api/v1/projects/deletion?projectKey=repo%3Ahttps%3A%2F%2Fgithub.com%2Facme%2Fapi", method: "GET" },
			{ url: "/api/v1/projects?projectKey=repo%3Ahttps%3A%2F%2Fgithub.com%2Facme%2Fapi", method: "DELETE" },
			{ url: "/api/v1/settings/publishing/conflicts", method: "GET" },
			{
				url: "/api/v1/settings/publishing/conflicts/api/resolve",
				method: "POST",
				body: { projectKeys: ["repo:https://github.com/acme/api"] },
			},
			{ url: "/api/v1/settings/publishing/conflicts/api", method: "DELETE" },
			{ url: "/api/v1/relay/rooms?includeArchived=true", method: "GET" },
		]);
	});
});

describe("RFC-008 Pika Archive Sessions kind filter (Coding vs Conversations)", () => {
	it("filters sessions by kind and renders Conversation badge without polluting coding Project filters", async () => {
		const codingSummary = {
			...summary("coding-1", { title: "Refactor router", project: "pika" }),
			kind: "agent" as const,
			projectKey: "repo:https://github.com/acme/pika",
		};
		const convSummary = {
			...summary("conv-1", { title: "Brainstorm naming", project: "" }),
			kind: "conversation" as const,
		};

		const base = createFakeServer({});
		const seenUrls: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			seenUrls.push(url);
			const parsed = new URL(url, "http://localhost");
			if (parsed.pathname === "/api/v1/sessions") {
				const kind = parsed.searchParams.get("kind");
				const all = [codingSummary, convSummary];
				const items = kind === "agent" ? [codingSummary] : kind === "conversation" ? [convSummary] : all;
				return json({ items, nextCursor: null });
			}
			return base.fetch(input, init);
		};

		renderApp("/", fetchImpl);
		expect(await screen.findByText("Refactor router")).toBeTruthy();
		expect(await screen.findByText("Brainstorm naming")).toBeTruthy();
		expect(document.querySelector("[data-session-kind='conversation']")?.textContent).toContain("Conversation");

		// Switch to Conversations filter -> queries ?kind=conversation and hides Project filter chip.
		fireEvent.click(document.querySelector("[data-session-kind-option='conversation']")!);
		await waitFor(() => expect(seenUrls.some((u) => u.includes("kind=conversation"))).toBe(true));
		await waitFor(() => expect(screen.queryByText("Refactor router")).toBeNull());
		expect(screen.getByText("Brainstorm naming")).toBeTruthy();

		// Switch to Coding filter -> queries ?kind=agent.
		fireEvent.click(document.querySelector("[data-session-kind-option='agent']")!);
		await waitFor(() => expect(seenUrls.some((u) => u.includes("kind=agent"))).toBe(true));
		await waitFor(() => expect(screen.getByText("Refactor router")).toBeTruthy());
		expect(screen.queryByText("Brainstorm naming")).toBeNull();
	});
});

describe("RFC-008 Settings: publishing conflicts, Adopt Local, & crossProjectChildren delete preview", () => {
	it("renders published_project_conflicts banner and resolves/dismisses via conflict endpoints", async () => {
		const source = createFakeServer({});
		let settings: PublishingSettings = {
			projects: [
				{ project: "api", projectKey: "repo:https://github.com/org-a/api", sessionCount: 4, published: false },
				{ project: "api", projectKey: "repo:https://github.com/org-b/api", sessionCount: 2, published: false },
			],
			conflicts: [
				{
					legacyName: "api",
					candidates: ["repo:https://github.com/org-a/api", "repo:https://github.com/org-b/api"],
					detectedAt: "2026-01-01T00:00:00Z",
				},
			],
		};
		const resolvedPayloads: unknown[] = [];

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/v1/settings/publishing") return json(settings);
			if (url === "/api/v1/projects/adopt-candidates") return json({ candidates: [] });
			if (url === "/api/v1/settings/publishing/conflicts/api/resolve" && init?.method === "POST") {
				const body = JSON.parse(String(init.body));
				resolvedPayloads.push(body);
				settings = {
					projects: settings.projects.map((p) => ({
						...p,
						published: body.projectKeys.includes(p.projectKey),
					})),
					conflicts: [],
				};
				return json(settings);
			}
			return source.fetch(input, init);
		};

		renderApp("/settings/publishing", fetchImpl);
		const conflictCard = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-publishing-conflict='api']");
			expect(el).not.toBeNull();
			return el!;
		});
		const checkboxA = conflictCard.querySelector<HTMLInputElement>(
			"[data-conflict-candidate='repo:https://github.com/org-a/api']",
		)!;
		fireEvent.click(checkboxA);
		fireEvent.click(conflictCard.querySelector<HTMLButtonElement>("[data-conflict-resolve='api']")!);

		await waitFor(() => expect(resolvedPayloads).toEqual([{ projectKeys: ["repo:https://github.com/org-a/api"] }]));
		await waitFor(() => expect(document.querySelector("[data-publishing-conflict='api']")).toBeNull());
	});

	it("dismisses a publishing conflict via DELETE /api/v1/settings/publishing/conflicts/:legacyName", async () => {
		const source = createFakeServer({});
		let settings: PublishingSettings = {
			projects: [{ project: "shared", projectKey: "repo:https://github.com/org-a/shared", sessionCount: 1, published: false }],
			conflicts: [
				{
					legacyName: "shared",
					candidates: ["repo:https://github.com/org-a/shared", "repo:https://github.com/org-b/shared"],
					detectedAt: "2026-01-01T00:00:00Z",
				},
			],
		};
		const dismissed: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/v1/settings/publishing") return json(settings);
			if (url === "/api/v1/projects/adopt-candidates") return json({ candidates: [] });
			if (url === "/api/v1/settings/publishing/conflicts/shared" && init?.method === "DELETE") {
				dismissed.push(url);
				settings = { ...settings, conflicts: [] };
				return json(settings);
			}
			return source.fetch(input, init);
		};

		renderApp("/settings/publishing", fetchImpl);
		const dismissBtn = await waitFor(() => {
			const el = document.querySelector<HTMLButtonElement>("[data-conflict-dismiss='shared']");
			expect(el).not.toBeNull();
			return el!;
		});
		fireEvent.click(dismissBtn);
		await waitFor(() => expect(dismissed).toEqual(["/api/v1/settings/publishing/conflicts/shared"]));
		await waitFor(() => expect(document.querySelector("[data-publishing-conflict='shared']")).toBeNull());
	});

	it("renders Adopt Local Project candidates and adopts into canonical repo key", async () => {
		const source = createFakeServer({});
		let candidates: AdoptLocalCandidate[] = [
			{
				fromKey: "local:mac:abc123",
				toKey: "repo:https://github.com/acme/api",
				nodeId: "mac",
				projectRoot: "/Users/me/api",
				projectName: "api",
				sessionCount: 5,
				herderRunCount: 1,
				hasMemory: true,
			},
		];
		const adoptCalls: unknown[] = [];

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/v1/settings/publishing") return json({ projects: [], conflicts: [] });
			if (url === "/api/v1/projects/adopt-candidates") return json({ candidates });
			if (url === "/api/v1/projects/adopt-local" && init?.method === "POST") {
				adoptCalls.push(JSON.parse(String(init.body)));
				candidates = [];
				return json({
					fromKey: "local:mac:abc123",
					toKey: "repo:https://github.com/acme/api",
					reboundSessions: 5,
					reboundHerderRuns: 1,
					reboundMemoryScopes: 1,
				});
			}
			return source.fetch(input, init);
		};

		renderApp("/settings/publishing", fetchImpl);
		const btn = await waitFor(() => {
			const el = document.querySelector<HTMLButtonElement>("[data-adopt-local-btn='local:mac:abc123']");
			expect(el).not.toBeNull();
			return el!;
		});
		fireEvent.click(btn);
		await waitFor(() =>
			expect(adoptCalls).toEqual([{ fromKey: "local:mac:abc123", toKey: "repo:https://github.com/acme/api" }]),
		);
		expect(await screen.findByText(/rebound 5 sessions, 1 memory scope, and 1 Herder run/i)).toBeTruthy();
	});

	it("shows crossProjectChildren in DeleteProjectDialog, deletes strictly by projectKey, and handles 409 ambiguous_project", async () => {
		const source = createFakeServer({});
		const deletedUrls: string[] = [];
		const settings: PublishingSettings = {
			projects: [
				{ project: "api", projectKey: "repo:https://github.com/org-a/api", sessionCount: 3, published: false },
				{ project: "legacy-dup", sessionCount: 2, published: false },
			],
			conflicts: [],
		};

		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/v1/settings/publishing") return json(settings);
			if (url === "/api/v1/projects/adopt-candidates") return json({ candidates: [] });
			if (url === "/api/v1/projects/deletion?projectKey=repo%3Ahttps%3A%2F%2Fgithub.com%2Forg-a%2Fapi") {
				return json({
					deletedSessions: 4,
					deletedHerderRuns: 1,
					crossProjectChildren: [
						{
							sessionId: "child-cross-99",
							projectKey: "repo:https://github.com/org-a/shared-lib",
							projectName: "shared-lib",
							agentType: "explore",
						},
					],
				});
			}
			if (
				url === "/api/v1/projects?projectKey=repo%3Ahttps%3A%2F%2Fgithub.com%2Forg-a%2Fapi" &&
				init?.method === "DELETE"
			) {
				deletedUrls.push(url);
				return json({ deletedSessions: 4, deletedHerderRuns: 1 });
			}
			if (url === "/api/v1/projects/legacy-dup/deletion") {
				return json(
					{
						error: "ambiguous_project",
						candidates: ["repo:https://github.com/org-a/legacy-dup", "repo:https://github.com/org-b/legacy-dup"],
					},
					409,
				);
			}
			if (url === "/api/v1/projects/deletion?projectKey=repo%3Ahttps%3A%2F%2Fgithub.com%2Forg-b%2Flegacy-dup") {
				return json({ deletedSessions: 2, deletedHerderRuns: 0, crossProjectChildren: [] });
			}
			if (
				url === "/api/v1/projects?projectKey=repo%3Ahttps%3A%2F%2Fgithub.com%2Forg-b%2Flegacy-dup" &&
				init?.method === "DELETE"
			) {
				deletedUrls.push(url);
				return json({ deletedSessions: 2, deletedHerderRuns: 0 });
			}
			return source.fetch(input, init);
		};

		renderApp("/settings/publishing", fetchImpl);
		// 1. Canonical projectKey delete preview shows crossProjectChildren explicitly and deletes by projectKey.
		fireEvent.click(await screen.findByRole("button", { name: "Delete project api" }));
		const dialog = await screen.findByRole("dialog");
		await waitFor(() => expect(dialog.querySelector("[data-cross-project-children]")).not.toBeNull());
		expect(dialog.querySelector("[data-cross-project-child='child-cross-99']")?.textContent).toContain("shared-lib");
		fireEvent.change(within(dialog).getByLabelText(/to confirm/), { target: { value: "api" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "Delete project" }));
		await waitFor(() =>
			expect(deletedUrls).toContain("/api/v1/projects?projectKey=repo%3Ahttps%3A%2F%2Fgithub.com%2Forg-a%2Fapi"),
		);

		// 2. Legacy ambiguous project name gets 409 ambiguous_project -> renders clickable candidates -> retries by projectKey.
		fireEvent.click(await screen.findByRole("button", { name: "Delete project legacy-dup" }));
		const dupDialog = await screen.findByRole("dialog");
		const pickB = await waitFor(() => {
			const el = dupDialog.querySelector<HTMLButtonElement>(
				"[data-ambiguous-candidate='repo:https://github.com/org-b/legacy-dup']",
			);
			expect(el).not.toBeNull();
			return el!;
		});
		fireEvent.click(pickB);
		await waitFor(() => expect(dupDialog.querySelector("[data-deletion-count]")?.textContent).toContain("2 sessions"));
		fireEvent.change(within(dupDialog).getByLabelText(/to confirm/), { target: { value: "legacy-dup" } });
		fireEvent.click(within(dupDialog).getByRole("button", { name: "Delete project" }));
		await waitFor(() =>
			expect(deletedUrls).toContain("/api/v1/projects?projectKey=repo%3Ahttps%3A%2F%2Fgithub.com%2Forg-b%2Flegacy-dup"),
		);
	});
});
