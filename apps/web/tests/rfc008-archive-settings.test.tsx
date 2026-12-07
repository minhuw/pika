import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PikaApi, type PublishingSettings } from "../src/lib/api";
import type { AdoptLocalCandidate } from "../src/lib/types";
import { summary } from "./support/fixtures";
import { mockLayout, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse } from "./support/workspace";

let restore: () => void;
beforeEach(() => { restore = mockLayout({ viewport: 20_000, rowHeight: 80 }); });
afterEach(() => restore());

const waitEl = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
	waitFor(() => { const el = root.querySelector<T>(sel); expect(el).not.toBeNull(); return el!; });

function renderPublishing(
	getSettings: () => PublishingSettings,
	extra: { getCandidates?: () => AdoptLocalCandidate[]; onRequest?: (url: string, init?: RequestInit) => Response | undefined } = {},
) {
	const source = createFakeServer({});
	renderApp("/settings/publishing", async (input, init) => {
		const url = String(input);
		return (
			extra.onRequest?.(url, init) ??
			(url === "/api/v1/settings/publishing" ? jsonResponse(getSettings()) : undefined) ??
			(url === "/api/v1/projects/adopt-candidates" ? jsonResponse({ candidates: extra.getCandidates?.() ?? [] }) : undefined) ??
			source.fetch(input, init)
		);
	});
}

describe("RFC-008 PikaApi client methods", () => {
	it("calls all Phase 3 REST endpoints with exact HTTP verbs, query parameters, and payloads", async () => {
		const calls: Array<{ url: string; method: string; body?: unknown }> = [];
		const api = new PikaApi("", async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			calls.push({ url, method, ...(body !== undefined ? { body } : {}) });
			return method === "DELETE" && url.includes("/api/v1/workspaces/") ? new Response(null, { status: 204 }) : jsonResponse({ items: [], projects: [], conflicts: [], candidates: [] });
		});
		const repoKey = "repo:https://github.com/acme/api";
		const encKey = encodeURIComponent(repoKey);
		const cases: Array<[() => Promise<unknown>, { url: string; method: string; body?: unknown }]> = [
			[() => api.workspaces(), { url: "/api/v1/workspaces", method: "GET" }],
			[() => api.createWorkspace({ name: "Auth Migration" }), { url: "/api/v1/workspaces", method: "POST", body: { name: "Auth Migration" } }],
			[() => api.renameWorkspace("ws-1", { name: "Auth v2" }), { url: "/api/v1/workspaces/ws-1", method: "PATCH", body: { name: "Auth v2" } }],
			[() => api.deleteWorkspace("ws-1"), { url: "/api/v1/workspaces/ws-1", method: "DELETE" }],
			[() => api.assignAgentWorkspace("mac", "ag-1", "ws-1"), { url: "/api/v1/workspaces/agents/mac/ag-1", method: "PUT", body: { workspaceId: "ws-1" } }],
			[() => api.agents({ kind: "conversation", workspaceId: "ws-1" }), { url: "/api/v1/agents?kind=conversation&workspaceId=ws-1", method: "GET" }],
			[() => api.sessions({ kind: "conversation", projectKey: repoKey }), { url: `/api/v1/sessions?kind=conversation&projectKey=${encKey}`, method: "GET" }],
			[() => api.projectAdoptCandidates(), { url: "/api/v1/projects/adopt-candidates", method: "GET" }],
			[() => api.adoptLocalProject({ fromKey: "local:mac:abc", toKey: repoKey }), { url: "/api/v1/projects/adopt-local", method: "POST", body: { fromKey: "local:mac:abc", toKey: repoKey } }],
			[() => api.projectDeletionByKey(repoKey), { url: `/api/v1/projects/deletion?projectKey=${encKey}`, method: "GET" }],
			[() => api.deleteProjectByKey(repoKey), { url: `/api/v1/projects?projectKey=${encKey}`, method: "DELETE" }],
			[() => api.publishingConflicts(), { url: "/api/v1/settings/publishing/conflicts", method: "GET" }],
			[() => api.resolvePublishingConflict("api", [repoKey]), { url: "/api/v1/settings/publishing/conflicts/api/resolve", method: "POST", body: { projectKeys: [repoKey] } }],
			[() => api.dismissPublishingConflict("api"), { url: "/api/v1/settings/publishing/conflicts/api", method: "DELETE" }],
			[() => api.relayRooms({ includeArchived: true }), { url: "/api/v1/relay/rooms?includeArchived=true", method: "GET" }],
		];
		for (const [invoke] of cases) await invoke();
		expect(calls).toEqual(cases.map(([, expected]) => expected));
	});
});

describe("RFC-008 Pika Archive Sessions kind filter (Coding vs Conversations)", () => {
	it("filters sessions by kind and renders Conversation badge without polluting coding Project filters", async () => {
		const coding = { ...summary("coding-1", { title: "Refactor router", project: "pika" }), kind: "agent" as const, projectKey: "repo:https://github.com/acme/pika" };
		const conv = { ...summary("conv-1", { title: "Brainstorm naming", project: "" }), kind: "conversation" as const };
		const base = createFakeServer({});
		const seenUrls: string[] = [];

		renderApp("/", async (input, init) => {
			const url = String(input);
			seenUrls.push(url);
			const parsed = new URL(url, "http://localhost");
			if (parsed.pathname === "/api/v1/sessions") {
				const kind = parsed.searchParams.get("kind");
				return jsonResponse({ items: kind === "agent" ? [coding] : kind === "conversation" ? [conv] : [coding, conv], nextCursor: null });
			}
			return base.fetch(input, init);
		});

		expect(await screen.findByText("Refactor router")).toBeTruthy();
		expect(await screen.findByText("Brainstorm naming")).toBeTruthy();
		expect(document.querySelector("[data-session-kind='conversation']")?.textContent).toContain("Conversation");

		fireEvent.click(document.querySelector("[data-session-kind-option='conversation']")!);
		await waitFor(() => expect(seenUrls.some((u) => u.includes("kind=conversation"))).toBe(true));
		await waitFor(() => expect(screen.queryByText("Refactor router")).toBeNull());
		expect(screen.getByText("Brainstorm naming")).toBeTruthy();

		fireEvent.click(document.querySelector("[data-session-kind-option='agent']")!);
		await waitFor(() => expect(seenUrls.some((u) => u.includes("kind=agent"))).toBe(true));
		await waitFor(() => expect(screen.getByText("Refactor router")).toBeTruthy());
		expect(screen.queryByText("Brainstorm naming")).toBeNull();
	});
});

describe("RFC-008 Settings: publishing conflicts, Adopt Local, & crossProjectChildren delete preview", () => {
	it("renders published_project_conflicts banner and resolves/dismisses via conflict endpoints", async () => {
		let settings: PublishingSettings = {
			projects: [
				{ project: "api", projectKey: "repo:https://github.com/org-a/api", sessionCount: 4, published: false },
				{ project: "api", projectKey: "repo:https://github.com/org-b/api", sessionCount: 2, published: false },
			],
			conflicts: [{ legacyName: "api", candidates: ["repo:https://github.com/org-a/api", "repo:https://github.com/org-b/api"], detectedAt: "2026-01-01T00:00:00Z" }],
		};
		const resolvedPayloads: unknown[] = [];
		renderPublishing(() => settings, {
			onRequest: (url, init) => {
				if (url === "/api/v1/settings/publishing/conflicts/api/resolve" && init?.method === "POST") {
					const body = JSON.parse(String(init.body));
					resolvedPayloads.push(body);
					settings = { projects: settings.projects.map((p) => ({ ...p, published: body.projectKeys.includes(p.projectKey) })), conflicts: [] };
					return jsonResponse(settings);
				}
			},
		});
		const card = await waitEl("[data-publishing-conflict='api']");
		fireEvent.click(card.querySelector<HTMLInputElement>("[data-conflict-candidate='repo:https://github.com/org-a/api']")!);
		fireEvent.click(card.querySelector<HTMLButtonElement>("[data-conflict-resolve='api']")!);
		await waitFor(() => expect(resolvedPayloads).toEqual([{ projectKeys: ["repo:https://github.com/org-a/api"] }]));
		await waitFor(() => expect(document.querySelector("[data-publishing-conflict='api']")).toBeNull());
	});

	it("dismisses a publishing conflict via DELETE /api/v1/settings/publishing/conflicts/:legacyName", async () => {
		let settings: PublishingSettings = {
			projects: [{ project: "shared", projectKey: "repo:https://github.com/org-a/shared", sessionCount: 1, published: false }],
			conflicts: [{ legacyName: "shared", candidates: ["repo:https://github.com/org-a/shared", "repo:https://github.com/org-b/shared"], detectedAt: "2026-01-01T00:00:00Z" }],
		};
		const dismissed: string[] = [];
		renderPublishing(() => settings, {
			onRequest: (url, init) => {
				if (url === "/api/v1/settings/publishing/conflicts/shared" && init?.method === "DELETE") {
					dismissed.push(url);
					settings = { ...settings, conflicts: [] };
					return jsonResponse(settings);
				}
			},
		});
		fireEvent.click(await waitEl<HTMLButtonElement>("[data-conflict-dismiss='shared']"));
		await waitFor(() => expect(dismissed).toEqual(["/api/v1/settings/publishing/conflicts/shared"]));
		await waitFor(() => expect(document.querySelector("[data-publishing-conflict='shared']")).toBeNull());
	});

	it("renders Adopt Local Project candidates and adopts into canonical repo key", async () => {
		let candidates: AdoptLocalCandidate[] = [{ fromKey: "local:mac:abc123", toKey: "repo:https://github.com/acme/api", nodeId: "mac", projectRoot: "/Users/me/api", projectName: "api", sessionCount: 5, herderRunCount: 1, hasMemory: true }];
		const adoptCalls: unknown[] = [];
		renderPublishing(() => ({ projects: [], conflicts: [] }), {
			getCandidates: () => candidates,
			onRequest: (url, init) => {
				if (url === "/api/v1/projects/adopt-local" && init?.method === "POST") {
					adoptCalls.push(JSON.parse(String(init.body)));
					candidates = [];
					return jsonResponse({ fromKey: "local:mac:abc123", toKey: "repo:https://github.com/acme/api", reboundSessions: 5, reboundHerderRuns: 1, reboundMemoryScopes: 1 });
				}
			},
		});
		fireEvent.click(await waitEl<HTMLButtonElement>("[data-adopt-local-btn='local:mac:abc123']"));
		await waitFor(() => expect(adoptCalls).toEqual([{ fromKey: "local:mac:abc123", toKey: "repo:https://github.com/acme/api" }]));
		expect(await screen.findByText(/rebound 5 sessions, 1 memory scope, and 1 Herder run/i)).toBeTruthy();
	});

	it("shows crossProjectChildren in DeleteProjectDialog, deletes strictly by projectKey, and handles 409 ambiguous_project", async () => {
		const deletedUrls: string[] = [];
		const apiEnc = encodeURIComponent("repo:https://github.com/org-a/api");
		const dupBEnc = encodeURIComponent("repo:https://github.com/org-b/legacy-dup");
		const settings: PublishingSettings = {
			projects: [{ project: "api", projectKey: "repo:https://github.com/org-a/api", sessionCount: 3, published: false }, { project: "legacy-dup", sessionCount: 2, published: false }],
			conflicts: [],
		};
		renderPublishing(() => settings, {
			onRequest: (url, init) => {
				if (url === `/api/v1/projects/deletion?projectKey=${apiEnc}`) return jsonResponse({ deletedSessions: 4, deletedHerderRuns: 1, crossProjectChildren: [{ sessionId: "child-cross-99", projectKey: "repo:https://github.com/org-a/shared-lib", projectName: "shared-lib", agentType: "explore" }] });
				if (url === `/api/v1/projects?projectKey=${apiEnc}` && init?.method === "DELETE") { deletedUrls.push(url); return jsonResponse({ deletedSessions: 4, deletedHerderRuns: 1 }); }
				if (url === "/api/v1/projects/legacy-dup/deletion") return jsonResponse({ error: "ambiguous_project", candidates: ["repo:https://github.com/org-a/legacy-dup", "repo:https://github.com/org-b/legacy-dup"] }, 409);
				if (url === `/api/v1/projects/deletion?projectKey=${dupBEnc}`) return jsonResponse({ deletedSessions: 2, deletedHerderRuns: 0, crossProjectChildren: [] });
				if (url === `/api/v1/projects?projectKey=${dupBEnc}` && init?.method === "DELETE") { deletedUrls.push(url); return jsonResponse({ deletedSessions: 2, deletedHerderRuns: 0 }); }
			},
		});

		const confirmDelete = (dialog: HTMLElement, text: string) => {
			fireEvent.change(within(dialog).getByLabelText(/to confirm/), { target: { value: text } });
			fireEvent.click(within(dialog).getByRole("button", { name: "Delete project" }));
		};
		fireEvent.click(await screen.findByRole("button", { name: "Delete project api" }));
		const dialog = await screen.findByRole("dialog");
		await waitEl("[data-cross-project-children]", dialog);
		expect(dialog.querySelector("[data-cross-project-child='child-cross-99']")?.textContent).toContain("shared-lib");
		confirmDelete(dialog, "api");
		await waitFor(() => expect(deletedUrls).toContain(`/api/v1/projects?projectKey=${apiEnc}`));

		fireEvent.click(await screen.findByRole("button", { name: "Delete project legacy-dup" }));
		const dupDialog = await screen.findByRole("dialog");
		fireEvent.click(await waitEl<HTMLButtonElement>("[data-ambiguous-candidate='repo:https://github.com/org-b/legacy-dup']", dupDialog));
		await waitFor(() => expect(dupDialog.querySelector("[data-deletion-count]")?.textContent).toContain("2 sessions"));
		confirmDelete(dupDialog, "legacy-dup");
		await waitFor(() => expect(deletedUrls).toContain(`/api/v1/projects?projectKey=${dupBEnc}`));
	});
});
