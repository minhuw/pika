// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CloudConversationCanvas } from "../src/cloud/CloudConversationCanvas";
import type { CloudConversationsController } from "../src/cloud/useCloudConversations";
import { PortalContainer } from "../src/components/ui/portal";
import { ApiContext, ApiError, PikaApi } from "../src/lib/api";
import { sha256TextHex } from "../src/lib/sha256";
import type { LogicalProject, ProjectRepoLink } from "../src/lib/types";
import { cleanAgent, NodesClient, type NodesSnapshot } from "../src/nodes/client";
import type { AgentInfo, ClientMessage, Request } from "../src/nodes/contract";
import { NodesClientFactory, useWorkspaceRuntime, WorkspaceRuntimeProvider } from "../src/nodes/runtime";
import { CLOUD_AGENT_CAPABILITY } from "../src/nodes/workspace/cloudCollaboration";
import { type DraftThreadSubmitParams, DraftThreadView, type OpenSpawnDialogContext } from "../src/nodes/workspace/DraftThreadView";
import { ProjectContextSelector, UNSCOPED_PROJECT_VALUE } from "../src/nodes/workspace/ProjectContextSelector";
import { ProjectManagerDialog } from "../src/nodes/workspace/ProjectManagerDialog";
import {
	activeProjectRepos,
	computeLocalProjectKey,
	formatRepoKeyLabel,
	isCanonicalRepoKey,
	isLegacyDeckKey,
	loadAgentProjectBindings,
	normalizeCanonicalRepoKey,
	projectDisplayName,
	resolveAgentMemoryScope,
	resolveCheckoutRepoKey,
	resolveDefaultProjectContext,
	resolveProjectsForRepo,
} from "../src/nodes/workspace/projectContext";
import { OTHER, WorkspaceHub } from "../src/nodes/workspace/store";
import { ThreadTabShell } from "../src/nodes/workspace/ThreadTabShell";
import { collectKnownReposFromSnapshot, useWorkspaceProjects } from "../src/nodes/workspace/useWorkspaceProjects";
import { ProjectKeys } from "../src/nodes/workspace-projects";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { type LatestWorkspaceRefs, useAgentWorkspaceActions } from "../src/pages/workspace/useAgentWorkspaceActions";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { WorkspaceDialogsLayer } from "../src/pages/workspace/WorkspaceDialogsLayer";
import { gitCheckout } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { DEFAULT_HOME, jsonResponse, makeAgent, makeNodeView, makeThread, pinFakeNode, reply, SAMPLE_CATALOG } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
	if (typeof ResizeObserver === "undefined") {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	}
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);

function pickSelectOption(option: Element) {
	fireEvent.pointerDown(option);
	fireEvent.click(option);
}

async function openProjectMenu(projectName: string, label: string) {
	const openBtn = await screen.findByRole("button", { name: `${projectName} actions` });
	fireEvent.click(openBtn);
	return screen.findByRole("menuitem", { name: label });
}

const AT = "2026-12-30T00:00:00Z";
const REPO_SHARED = "repo:https://github.com/acme/shared-core";
const REPO_WEB = "repo:https://github.com/acme/web-app";
const REPO_LOCAL = "local:node-mac:0123456789abcdef";

function makeLink(projectId: string, repoKey: string, overrides: Partial<ProjectRepoLink> = {}): ProjectRepoLink {
	return {
		projectId,
		repoKey,
		isLegacyDefault: false,
		reboundTo: null,
		createdAt: AT,
		updatedAt: AT,
		...overrides,
	};
}

function makeProject(
	id: string,
	name: string | null,
	repos: ProjectRepoLink[] = [],
	overrides: Partial<LogicalProject> = {},
): LogicalProject {
	return {
		id,
		key: repos.find((r) => r.reboundTo == null && r.isLegacyDefault)?.repoKey ?? repos.find((r) => r.reboundTo == null)?.repoKey ?? id,
		name,
		collapsed: false,
		published: false,
		repos,
		createdAt: AT,
		updatedAt: AT,
		...overrides,
	};
}

function MultiSelectorHarness({
	portalRoot,
	projects,
	repoKey,
	onChange,
	onOpenProjectManager,
}: {
	portalRoot: HTMLElement;
	projects: readonly LogicalProject[];
	repoKey: string;
	onChange: (next: string | null) => void;
	onOpenProjectManager: () => void;
}) {
	const [val, setVal] = useState<string | null | undefined>(undefined);
	return (
		<PortalContainer.Provider value={portalRoot}>
			<ProjectContextSelector
				projects={projects}
				repoKey={repoKey}
				value={val}
				onChange={(next) => {
					setVal(next);
					onChange(next);
				}}
				onOpenProjectManager={onOpenProjectManager}
			/>
		</PortalContainer.Provider>
	);
}

function StatefulProjectManagerHarness({ portalRoot, calls }: { portalRoot: HTMLElement; calls: Array<{ op: string; args: unknown[] }> }) {
	const [seq, setSeq] = useState(1);
	const [projects, setProjects] = useState<LogicalProject[]>([
		makeProject("proj_a", "Core Alpha", [makeLink("proj_a", REPO_SHARED, { isLegacyDefault: true })]),
		makeProject("proj_b", "Core Beta", []),
	]);

	return (
		<PortalContainer.Provider value={portalRoot}>
			<ProjectManagerDialog
				open
				onOpenChange={() => {}}
				projects={projects}
				knownRepos={[
					{ repoKey: REPO_SHARED, label: "acme/shared-core" },
					{ repoKey: REPO_WEB, label: "acme/web-app" },
					// Legacy Deck key in knownRepos must be filtered out silently!
					{ repoKey: "local:legacy@node:n1", label: "Legacy Deck" },
				]}
				onCreateProject={async (input) => {
					calls.push({ op: "create", args: [input] });
					const id = `proj_new_${seq}`;
					setSeq((n) => n + 1);
					const created = makeProject(
						id,
						input.name,
						(input.repos ?? []).map((repoKey, i) => makeLink(id, repoKey, { isLegacyDefault: i === 0 })),
					);
					setProjects((cur) => [...cur, created]);
					return created;
				}}
				onUpdateProject={async (id, patch) => {
					calls.push({ op: "update", args: [id, patch] });
					setProjects((cur) => cur.map((p) => (p.id === id ? { ...p, name: patch.name ?? p.name } : p)));
				}}
				onDeleteProject={async (id) => {
					calls.push({ op: "delete", args: [id] });
					setProjects((cur) => cur.filter((p) => p.id !== id));
				}}
				onLinkRepo={async (projectId, repoKey) => {
					calls.push({ op: "link", args: [projectId, repoKey] });
					setProjects((cur) => cur.map((p) => (p.id === projectId ? { ...p, repos: [...p.repos, makeLink(projectId, repoKey)] } : p)));
				}}
				onUnlinkRepo={async (projectId, repoKey) => {
					calls.push({ op: "unlink", args: [projectId, repoKey] });
					setProjects((cur) => cur.map((p) => (p.id === projectId ? { ...p, repos: p.repos.filter((r) => r.repoKey !== repoKey) } : p)));
				}}
			/>
		</PortalContainer.Provider>
	);
}

function EnsureClient({ children }: { children: ReactNode }) {
	const runtime = useWorkspaceRuntime();
	useEffect(() => {
		runtime.ensureClient();
	}, [runtime]);
	return <>{children}</>;
}

describe("projectContext pure M:N logic & canonical key validation", () => {
	it("validates canonical repo: / local:<nodeId>:<16hex> keys and explicitly rejects legacy Deck keys", () => {
		expect(isCanonicalRepoKey(REPO_SHARED)).toBe(true);
		expect(isCanonicalRepoKey("repo:http://git.local:8080/team/service")).toBe(true);
		expect(isCanonicalRepoKey(REPO_LOCAL)).toBe(true);

		// Legacy Deck keys & malformed keys MUST be rejected.
		expect(isLegacyDeckKey("local:foo@node:n1")).toBe(true);
		expect(isCanonicalRepoKey("local:foo@node:n1")).toBe(false);
		expect(isCanonicalRepoKey("local:foo@node:0123456789abcdef")).toBe(false);
		expect(isCanonicalRepoKey("local:n1:/Users/me/repo")).toBe(false);
		expect(isCanonicalRepoKey("local:n1:0123456789ABCDEF")).toBe(false);
		expect(isCanonicalRepoKey("local:n1:short")).toBe(false);
		expect(isCanonicalRepoKey("repo:")).toBe(false);
		expect(isCanonicalRepoKey("repo:https://github.com/acme/repo.git")).toBe(false);
		expect(isCanonicalRepoKey("repo:https://github.com/acme/repo/")).toBe(false);
		expect(isCanonicalRepoKey("repo:https://user@github.com/acme/repo")).toBe(false);
		expect(isCanonicalRepoKey("repo:https://GitHub.com/acme/repo")).toBe(false);
		expect(isCanonicalRepoKey("")).toBe(false);

		// Normalization accepts convenient URL forms and still strictly rejects legacy Deck keys.
		expect(normalizeCanonicalRepoKey("https://GitHub.com/acme/shared-core.git")).toBe(REPO_SHARED);
		expect(normalizeCanonicalRepoKey("repo:github.com/acme/shared-core")).toBe(REPO_SHARED);
		expect(normalizeCanonicalRepoKey(REPO_LOCAL)).toBe(REPO_LOCAL);
		expect(normalizeCanonicalRepoKey("local:foo@node:n1")).toBeNull();
		expect(normalizeCanonicalRepoKey("local:n1:/tmp/dir")).toBeNull();
		expect(normalizeCanonicalRepoKey("not-a-repo")).toBeNull();
	});

	it("formats human-friendly labels for repo: and local: keys and projectDisplayName fallbacks", () => {
		expect(formatRepoKeyLabel("repo:github.com/org/repo")).toBe("org/repo");
		expect(formatRepoKeyLabel("repo:https://github.com/org/repo")).toBe("org/repo");
		expect(formatRepoKeyLabel("repo:https://gitlab.example.com/group/sub/repo")).toBe("group/sub/repo");
		expect(formatRepoKeyLabel(REPO_LOCAL)).toBe("Local · node-mac (01234567)");

		expect(projectDisplayName(makeProject("proj_1", "  Core Platform  "))).toBe("Core Platform");
		expect(projectDisplayName(makeProject("proj_2", null, [makeLink("proj_2", REPO_WEB)]))).toBe("acme/web-app");
		expect(projectDisplayName(makeProject("proj_docs", null, []))).toBe("proj_docs");
	});

	it("resolves Projects for a repo sorted by isLegacyDefault -> alphabetical -> id, ignoring reboundTo links", () => {
		const projBeta = makeProject("proj_beta", "Beta", [makeLink("proj_beta", REPO_SHARED, { isLegacyDefault: false })]);
		const projAlpha = makeProject("proj_alpha", "Alpha", [makeLink("proj_alpha", REPO_SHARED, { isLegacyDefault: false })]);
		const projLegacy = makeProject("proj_zeta", "Zeta Default", [makeLink("proj_zeta", REPO_SHARED, { isLegacyDefault: true })]);
		const projRebound = makeProject("proj_rebound", "Rebound Old", [
			makeLink("proj_rebound", REPO_SHARED, { isLegacyDefault: true, reboundTo: REPO_WEB }),
		]);
		const projOther = makeProject("proj_other", "Other", [makeLink("proj_other", REPO_WEB)]);

		expect(activeProjectRepos(projRebound)).toEqual([]);
		expect(resolveProjectsForRepo([projBeta, projAlpha, projLegacy, projRebound, projOther], REPO_SHARED).map((p) => p.id)).toEqual([
			"proj_zeta",
			"proj_alpha",
			"proj_beta",
		]);

		// Shorthand repo:github.com/acme/shared-core resolves cleanly too; legacy Deck keys resolve to nothing.
		expect(resolveProjectsForRepo([projAlpha, projBeta], "repo:github.com/acme/shared-core").map((p) => p.id)).toEqual([
			"proj_alpha",
			"proj_beta",
		]);
		expect(resolveProjectsForRepo([projAlpha], "local:foo@node:n1")).toEqual([]);
	});

	it("resolves default project context across 0-project, 1-project, and 2+-project repos", () => {
		const projA = makeProject("proj_a", "Alpha", [makeLink("proj_a", REPO_SHARED, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Beta", [makeLink("proj_b", REPO_SHARED, { isLegacyDefault: false })]);
		const projSingle = makeProject("proj_single", "Single", [makeLink("proj_single", REPO_WEB, { isLegacyDefault: true })]);
		const all = [projB, projA, projSingle];

		// 0-project repo -> unscoped by default, honors explicit selection when given.
		expect(resolveDefaultProjectContext({ projects: all, repoKey: REPO_LOCAL })).toEqual({
			mode: "none",
			projectId: null,
			candidates: [],
		});
		expect(resolveDefaultProjectContext({ projects: all, repoKey: REPO_LOCAL, explicitProjectId: "proj_b" })).toEqual({
			mode: "none",
			projectId: "proj_b",
			candidates: [],
		});

		// 1-project repo -> seamless automatic default without picker noise; honors explicit null.
		expect(resolveDefaultProjectContext({ projects: all, repoKey: REPO_WEB })).toEqual({
			mode: "single",
			projectId: "proj_single",
			candidates: [projSingle],
		});
		expect(resolveDefaultProjectContext({ projects: all, repoKey: REPO_WEB, explicitProjectId: null })).toEqual({
			mode: "single",
			projectId: null,
			candidates: [projSingle],
		});

		// 2+-project repo -> explicit > activeSidebarProjectId > isLegacyDefault first.
		expect(resolveDefaultProjectContext({ projects: all, repoKey: REPO_SHARED })).toEqual({
			mode: "multi",
			projectId: "proj_a",
			candidates: [projA, projB],
		});
		expect(resolveDefaultProjectContext({ projects: all, repoKey: REPO_SHARED, activeSidebarProjectId: "proj_b" })).toEqual({
			mode: "multi",
			projectId: "proj_b",
			candidates: [projA, projB],
		});
		// Explicit null overrides active sidebar Project for Unscoped.
		expect(
			resolveDefaultProjectContext({
				projects: all,
				repoKey: REPO_SHARED,
				activeSidebarProjectId: "proj_b",
				explicitProjectId: null,
			}),
		).toEqual({
			mode: "multi",
			projectId: null,
			candidates: [projA, projB],
		});
		// Stale explicitProjectId (not in candidates) falls back cleanly to activeSidebarProjectId or legacy default.
		expect(
			resolveDefaultProjectContext({
				projects: all,
				repoKey: REPO_SHARED,
				activeSidebarProjectId: "proj_b",
				explicitProjectId: "proj_single",
			}),
		).toEqual({
			mode: "multi",
			projectId: "proj_b",
			candidates: [projA, projB],
		});
	});
});

describe("ProjectContextSelector component", () => {
	it("renders a quiet chip with zero dropdown clutter for a 1-project repo", () => {
		const single = makeProject("proj_web", "Web Frontend", [makeLink("proj_web", REPO_WEB, { isLegacyDefault: true })]);
		const { container } = render(<ProjectContextSelector projects={[single]} repoKey={REPO_WEB} />);

		expect(q("[data-project-context-mode='single']", container)).not.toBeNull();
		expect(q("[data-project-context-chip]", container)?.textContent).toContain("Web Frontend");
		expect(q("[data-project-context-select]", container)).toBeNull();
		expect(screen.queryByRole("combobox")).toBeNull();
	});

	it("renders an explicit accessible Select for a 2+-project repo and switches between Project A, Project B, and Unscoped", async () => {
		const projA = makeProject("proj_a", "Project Alpha", [makeLink("proj_a", REPO_SHARED, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Project Beta", [makeLink("proj_b", REPO_SHARED)]);
		const changes: Array<string | null> = [];
		const onManage = vi.fn();

		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			render(
				<MultiSelectorHarness
					portalRoot={portalRoot}
					projects={[projA, projB]}
					repoKey={REPO_SHARED}
					onChange={(next) => changes.push(next)}
					onOpenProjectManager={onManage}
				/>,
			);
			expect(q("[data-project-context-mode='multi']")).not.toBeNull();
			const trigger = q<HTMLButtonElement>("[data-project-context-select]")!;
			expect(trigger.textContent).toContain("Project Alpha");

			// Switch to Project Beta.
			fireEvent.click(trigger);
			const optBeta = await waitFor(() => {
				const el = q("[data-project-context-option='proj_b']", portalRoot);
				if (!el) throw new Error("waiting for Beta option");
				return el;
			});
			pickSelectOption(optBeta);
			await waitFor(() => expect(changes).toEqual(["proj_b"]));
			expect(trigger.textContent).toContain("Project Beta");

			// Switch to Unscoped (null).
			fireEvent.click(trigger);
			const optUnscoped = await waitFor(() => {
				const el = q(`[data-project-context-option='${UNSCOPED_PROJECT_VALUE}']`, portalRoot);
				if (!el) throw new Error("waiting for Unscoped option");
				return el;
			});
			pickSelectOption(optUnscoped);
			await waitFor(() => expect(changes).toEqual(["proj_b", null]));
			expect(trigger.textContent).toContain("Unscoped");

			fireEvent.click(trigger);
			fireEvent.click(await waitFor(() => q("[data-project-context-manage]")!));
			expect(onManage).toHaveBeenCalledTimes(1);
		} finally {
			portalRoot.remove();
		}
	});

	it("hides when unlinked by default and lists all logical projects when allowAllWhenUnlinked is set", async () => {
		const projDocs = makeProject("proj_docs", "Architecture Docs", []);
		const onChange = vi.fn();

		const { rerender } = render(<ProjectContextSelector projects={[projDocs]} repoKey={null} onChange={onChange} />);
		expect(q("[data-project-context-mode]")).toBeNull();

		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);
		try {
			rerender(
				<PortalContainer.Provider value={portalRoot}>
					<ProjectContextSelector projects={[projDocs]} repoKey={null} allowAllWhenUnlinked onChange={onChange} />
				</PortalContainer.Provider>,
			);
			expect(q("[data-project-context-mode='none']")).not.toBeNull();
			const trigger = q("[data-project-context-select]")!;
			expect(trigger.textContent).toContain("Unscoped");
			fireEvent.click(trigger);
			const optDocs = await waitFor(() => {
				const el = q("[data-project-context-option='proj_docs']", portalRoot);
				if (!el) throw new Error("waiting for Docs option");
				return el;
			});
			pickSelectOption(optDocs);
			await waitFor(() => expect(onChange).toHaveBeenCalledWith("proj_docs"));
		} finally {
			portalRoot.remove();
		}
	});
});

describe("ProjectManagerDialog M:N CRUD & validation", () => {
	it("creates zero-repo and multi-repo projects, renames, deletes, links same repo M:N across 2 projects, unlinks, and rejects legacy Deck keys", async () => {
		const calls: Array<{ op: string; args: unknown[] }> = [];
		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			render(<StatefulProjectManagerHarness portalRoot={portalRoot} calls={calls} />);

			// 1. Existing zero-repo project displays docs/knowledge summary.
			expect(q("[data-project-repo-count='proj_b']")?.textContent).toBe("0 repos · Docs / knowledge");

			// 2. Reject invalid legacy Deck key inline via role="alert" without calling onCreateProject!
			fireEvent.change(q("[data-project-create-name]")!, { target: { value: "Bad Deck" } });
			fireEvent.change(q("[data-project-create-repo-input]")!, { target: { value: "local:foo@node:n1" } });
			fireEvent.click(q("[data-project-create-add-repo]")!);
			const deckAlert = await screen.findByRole("alert");
			expect(deckAlert.textContent).toMatch(/Legacy Deck keys/i);
			expect(calls).toHaveLength(0);

			// 3. Create a zero-repo pure docs/knowledge Project.
			fireEvent.change(q("[data-project-create-repo-input]")!, { target: { value: "" } });
			fireEvent.change(q("[data-project-create-name]")!, { target: { value: "Product Specs" } });
			fireEvent.click(q("[data-project-create-submit]")!);
			await waitFor(() => expect(q("[data-project-name='proj_new_1']")?.textContent).toBe("Product Specs"));
			expect(q("[data-project-repo-count='proj_new_1']")?.textContent).toBe("0 repos · Docs / knowledge");
			expect(calls[0]).toEqual({ op: "create", args: [{ name: "Product Specs" }] });

			// 4. Create a multi-repo Project (2 canonical repos: one via known checkout select, one via input).
			fireEvent.change(q("[data-project-create-name]")!, { target: { value: "Full Stack" } });
			fireEvent.click(q("[data-project-create-known-select]")!);
			const knownSharedOption = await screen.findByRole("option", { name: "acme/shared-core" });
			pickSelectOption(knownSharedOption);
			// Verify legacy Deck key was NOT included in the known repo dropdown.
			expect(screen.queryByRole("option", { name: "Legacy Deck" })).toBeNull();

			fireEvent.change(q("[data-project-create-repo-input]")!, { target: { value: REPO_WEB } });
			fireEvent.click(q("[data-project-create-add-repo]")!);
			fireEvent.click(q("[data-project-create-submit]")!);
			await waitFor(() => expect(q("[data-project-name='proj_new_2']")?.textContent).toBe("Full Stack"));
			expect(q("[data-project-repo-count='proj_new_2']")?.textContent).toBe("2 repos");
			expect(calls[1]).toEqual({ op: "create", args: [{ name: "Full Stack", repos: [REPO_SHARED, REPO_WEB] }] });

			// 5. Link the SAME repo (REPO_SHARED, already on Core Alpha & Full Stack) to Core Beta M:N!
			fireEvent.click(await openProjectMenu("Core Beta", "Link repo"));
			// Reject legacy Deck key in link form first.
			fireEvent.change(q("[data-project-link-input='proj_b']")!, { target: { value: "local:bar@node:n2" } });
			fireEvent.click(q("[data-project-link-submit='proj_b']")!);
			expect((await screen.findByRole("alert")).textContent).toMatch(/Legacy Deck keys/i);

			fireEvent.change(q("[data-project-link-input='proj_b']")!, { target: { value: REPO_SHARED } });
			fireEvent.click(q("[data-project-link-submit='proj_b']")!);
			await waitFor(() => expect(q("[data-project-repo-count='proj_b']")?.textContent).toBe("1 repo"));
			expect(calls).toContainEqual({ op: "link", args: ["proj_b", REPO_SHARED] });

			// 6. Unlink REPO_SHARED from Core Beta.
			const betaRow = q("[data-project-row='proj_b']")!;
			fireEvent.click(q(`[data-project-unlink-repo='${REPO_SHARED}']`, betaRow)!);
			await waitFor(() => expect(q("[data-project-repo-count='proj_b']")?.textContent).toBe("0 repos · Docs / knowledge"));
			expect(calls).toContainEqual({ op: "unlink", args: ["proj_b", REPO_SHARED] });

			// 7. Rename Core Alpha -> Core Alpha Renamed.
			fireEvent.click(await openProjectMenu("Core Alpha", "Rename"));
			fireEvent.change(q("[data-project-rename-input='proj_a']")!, { target: { value: "Core Alpha Renamed" } });
			fireEvent.click(q("[data-project-rename-submit='proj_a']")!);
			await waitFor(() => expect(q("[data-project-name='proj_a']")?.textContent).toBe("Core Alpha Renamed"));
			expect(calls).toContainEqual({ op: "update", args: ["proj_a", { name: "Core Alpha Renamed" }] });

			// 8. Delete Product Specs via inline confirmation (Cancel -> Delete).
			fireEvent.click(await openProjectMenu("Product Specs", "Delete"));
			expect(q("[data-project-delete-confirm-bar='proj_new_1']")?.textContent).toContain("stay on disk");
			fireEvent.click(q("[data-project-delete-confirm='proj_new_1']")!);
			await waitFor(() => expect(q("[data-project-row='proj_new_1']")).toBeNull());
			expect(calls).toContainEqual({ op: "delete", args: ["proj_new_1"] });
		} finally {
			portalRoot.remove();
		}
	});

	it("surfaces API errors inline via role='alert' instead of swallowing failures", async () => {
		render(
			<ProjectManagerDialog
				open
				onOpenChange={() => {}}
				projects={[makeProject("proj_a", "Alpha", [])]}
				onCreateProject={async () => {
					throw new ApiError(400, "too_many_repos", { error: "too_many_repos" }, undefined, undefined, "too_many_repos");
				}}
				onUpdateProject={async () => {}}
				onDeleteProject={async () => {}}
				onLinkRepo={async () => {}}
				onUnlinkRepo={async () => {}}
			/>,
		);
		fireEvent.change(q("[data-project-create-name]")!, { target: { value: "Overflow" } });
		fireEvent.click(q("[data-project-create-submit]")!);
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("at most 64 repositories");
	});
});

describe("useWorkspaceProjects M:N logical projects & legacy fallback", () => {
	it("loads logicalProjects via GET /api/v1/projects and performs M:N CRUD + canonical checkout collection", async () => {
		const requests: Array<{ method: string; url: string; body?: unknown }> = [];
		const projA = makeProject("proj_a", "Alpha", [makeLink("proj_a", REPO_SHARED, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Beta", []);

		const api = new PikaApi("", async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			requests.push({ method, url, ...(body !== undefined ? { body } : {}) });

			if (url.endsWith("/api/v1/projects") && method === "GET") {
				return jsonResponse({ projects: [projA, projB] });
			}
			if (url.endsWith("/api/v1/projects") && method === "POST") {
				const created = makeProject("proj_c", (body as { name?: string }).name ?? null, []);
				return jsonResponse(created);
			}
			if (url.endsWith("/api/v1/projects/proj_b/repos") && method === "POST") {
				const repoKey = (body as { repoKey: string }).repoKey;
				return jsonResponse({ projectId: "proj_b", repoKey, repos: [makeLink("proj_b", repoKey)] });
			}
			if (url.includes("/api/v1/projects/proj_b/repos/") && method === "DELETE") {
				return jsonResponse({ projectId: "proj_b", repoKey: REPO_SHARED, unlinked: true });
			}
			if (url.endsWith("/api/v1/projects/proj_c") && method === "PATCH") {
				return jsonResponse(makeProject("proj_c", (body as { name?: string }).name ?? null, []));
			}
			if (url.endsWith("/api/v1/projects/proj_c") && method === "DELETE") {
				return jsonResponse({ deleted: true });
			}
			if (url.endsWith("/api/v1/workspace/projects")) {
				return jsonResponse({ projects: [] });
			}
			if (url.endsWith("/api/v1/workspace/project-keys")) {
				return jsonResponse({ keys: [REPO_SHARED] });
			}
			return jsonResponse({}, 404);
		});

		const checkout = gitCheckout("a", `${DEFAULT_HOME}/shared-core`, { repository: "https://github.com/acme/shared-core" });
		const snapshot = { status: "open" as const, nodes: [makeNodeView("n1", [], { checkouts: [checkout] })] };
		const { result } = renderHook(() => useWorkspaceProjects(api, snapshot));

		await waitFor(() => expect(result.current.logicalProjectsLoaded).toBe(true));
		expect(result.current.logicalProjects.map((p) => p.id)).toEqual(["proj_a", "proj_b"]);

		// Known repo collection exposes canonical keys cleanly.
		expect(collectKnownReposFromSnapshot(snapshot, result.current.keys)).toEqual([{ repoKey: REPO_SHARED, label: "acme/shared-core" }]);

		// Reject legacy Deck key before hitting the wire.
		await expect(result.current.linkRepo("proj_b", "local:foo@node:n1")).rejects.toThrow(/canonical/i);

		// Link same repo to second project (M:N), then unlink, create, update, delete.
		await act(async () => {
			await result.current.linkRepo("proj_b", REPO_SHARED);
		});
		expect(result.current.logicalProjects.find((p) => p.id === "proj_b")?.repos.map((r) => r.repoKey)).toEqual([REPO_SHARED]);

		await act(async () => {
			await result.current.unlinkRepo("proj_b", REPO_SHARED);
		});
		expect(result.current.logicalProjects.find((p) => p.id === "proj_b")?.repos).toEqual([]);

		await act(async () => {
			await result.current.createLogicalProject({ name: "Gamma" });
			await result.current.updateLogicalProject("proj_c", { name: "Gamma v2" });
		});
		expect(result.current.logicalProjects.find((p) => p.id === "proj_c")?.name).toBe("Gamma v2");

		await act(async () => {
			await result.current.deleteLogicalProject("proj_c");
		});
		expect(result.current.logicalProjects.some((p) => p.id === "proj_c")).toBe(false);

		expect(requests).toContainEqual({
			method: "POST",
			url: "/api/v1/projects/proj_b/repos",
			body: { repoKey: REPO_SHARED },
		});
		expect(requests).toContainEqual({
			method: "DELETE",
			url: `/api/v1/projects/proj_b/repos/${encodeURIComponent(REPO_SHARED)}`,
		});
	});

	it("gracefully falls back to GET /api/v1/workspace/projects when /api/v1/projects returns 404 on older servers", async () => {
		const api = new PikaApi("", async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/v1/projects")) return jsonResponse({ error: "not_found" }, 404);
			if (url.endsWith("/api/v1/workspace/projects")) {
				return jsonResponse({
					projects: [{ key: REPO_WEB, name: "Legacy Web", collapsed: false, updatedAt: AT }],
				});
			}
			return jsonResponse({ keys: [] });
		});

		const { result } = renderHook(() => useWorkspaceProjects(api));
		await waitFor(() => expect(result.current.logicalProjectsLoaded).toBe(true));
		expect(result.current.logicalProjectsError).toBeUndefined();
		expect(result.current.logicalProjects).toHaveLength(1);
		expect(result.current.logicalProjects[0]!.name).toBe("Legacy Web");
		expect(result.current.logicalProjects[0]!.repos.map((r) => r.repoKey)).toEqual([REPO_WEB]);
	});
});

describe("DraftThreadView & ThreadTabShell M:N projectId wiring", () => {
	it("DraftThreadView keeps quiet bottom rail uncluttered for 1-project repo and submits logical projectId automatically", async () => {
		const submitted: DraftThreadSubmitParams[] = [];
		const repo = gitCheckout("a", `${DEFAULT_HOME}/web-app`, { repository: "https://github.com/acme/web-app" });
		const single = makeProject("proj_web", "Web App", [makeLink("proj_web", REPO_WEB, { isLegacyDefault: true })]);

		render(
			<DraftThreadView
				nodeId="n1"
				nodeName="Studio Mac"
				home={DEFAULT_HOME}
				checkouts={[repo]}
				logicalProjects={[single]}
				providers={SAMPLE_CATALOG}
				onSubmitDraft={async (params) => {
					submitted.push(params);
				}}
			/>,
		);

		expect(q("[data-project-context-mode]")).toBeNull();
		expect(q("[data-project-context-select]")).toBeNull();

		const textarea = screen.getByRole("textbox");
		fireEvent.change(textarea, { target: { value: "Fix nav spacing" } });
		fireEvent.keyDown(textarea, { key: "Enter" });

		await waitFor(() => expect(submitted).toHaveLength(1));
		expect(submitted[0]?.projectId).toBe("proj_web");
	});

	it("DraftThreadView renders explicit ProjectContextSelector for 2+-project repo and submits chosen projectId (including Unscoped null)", async () => {
		const submitted: DraftThreadSubmitParams[] = [];
		const repo = gitCheckout("a", `${DEFAULT_HOME}/shared-core`, { repository: "https://github.com/acme/shared-core" });
		const projA = makeProject("proj_a", "Platform Core", [makeLink("proj_a", REPO_SHARED, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Customer Portal", [makeLink("proj_b", REPO_SHARED)]);

		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			render(
				<PortalContainer.Provider value={portalRoot}>
					<DraftThreadView
						nodeId="n1"
						nodeName="Studio Mac"
						home={DEFAULT_HOME}
						checkouts={[repo]}
						logicalProjects={[projA, projB]}
						activeProjectId="proj_b"
						providers={SAMPLE_CATALOG}
						onSubmitDraft={async (params) => {
							submitted.push(params);
						}}
					/>
				</PortalContainer.Provider>,
			);

			expect(q("[data-project-context-mode='multi']")).not.toBeNull();
			const trigger = q("[data-project-context-select]")!;
			// Active sidebar project wins over legacy default.
			expect(trigger.textContent).toContain("Customer Portal");

			// Switch explicitly to Platform Core (proj_a) and submit.
			fireEvent.click(trigger);
			const optA = await waitFor(() => {
				const el = q("[data-project-context-option='proj_a']", portalRoot);
				if (!el) throw new Error("waiting for proj_a");
				return el;
			});
			pickSelectOption(optA);
			await waitFor(() => expect(trigger.textContent).toContain("Platform Core"));

			const textarea = screen.getByRole("textbox");
			fireEvent.change(textarea, { target: { value: "Refactor queue" } });
			fireEvent.keyDown(textarea, { key: "Enter" });
			await waitFor(() => expect(submitted).toHaveLength(1));
			expect(submitted[0]?.projectId).toBe("proj_a");

			// Switch to Unscoped (null) and submit again.
			fireEvent.click(trigger);
			const optUnscoped = await waitFor(() => {
				const el = q(`[data-project-context-option='${UNSCOPED_PROJECT_VALUE}']`, portalRoot);
				if (!el) throw new Error("waiting for unscoped");
				return el;
			});
			pickSelectOption(optUnscoped);
			await waitFor(() => expect(trigger.textContent).toContain("Unscoped"));

			fireEvent.change(textarea, { target: { value: "Quick scratch test" } });
			fireEvent.keyDown(textarea, { key: "Enter" });
			await waitFor(() => expect(submitted).toHaveLength(2));
			expect(submitted[1]?.projectId).toBeNull();
		} finally {
			portalRoot.remove();
		}
	});

	it("ThreadTabShell resolves single-project logical projectId seamlessly and renders explicit ProjectContextSelector beside Assign for 2+-project repos", async () => {
		const fake = await FakeNode.create("n1");
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({ ...baseWelcome(), capabilities: ["terminal", "files", "agent", CLOUD_AGENT_CAPABILITY] });
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg: ClientMessage, node) => {
			if ("id" in msg && msg.type === "node.cloud_control_status") {
				reply(node, msg.id, { mode: "full", source: "config" });
				return;
			}
			baseOnMessage(msg, node);
		};
		const { store } = await pinFakeNode(fake, "n1");
		const client = new NodesClient({ socketUrl: "ws://local", store, label: "admin", socket: { create: socketTo(fake) } });
		const assignBodies: unknown[] = [];
		const api = new PikaApi("", async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/assign")) {
				assignBodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
				return jsonResponse({ agentId: "ag-1", botId: "bot-1", conversationId: "cc-1" });
			}
			return jsonResponse({});
		});

		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		const projSingle = makeProject("proj_web", "Web App", [makeLink("proj_web", REPO_WEB, { isLegacyDefault: true })]);
		const projA = makeProject("proj_a", "Platform Core", [makeLink("proj_a", REPO_SHARED, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Customer Portal", [makeLink("proj_b", REPO_SHARED)]);
		const bots = [{ id: "bot-1", name: "Release Bot", slug: "release-bot", preset: "operator" as const, enabled: true, paused: false }];

		let createdClient: NodesClient | undefined;
		try {
			const factory = () => {
				createdClient = client;
				return client;
			};

			const renderShell = (agent: AgentInfo, logicalProjects: LogicalProject[], rememberedProjectId?: string | null) => (
				<PortalContainer.Provider value={portalRoot}>
					<ApiContext.Provider value={api}>
						<NodesClientFactory.Provider value={factory}>
							<WorkspaceRuntimeProvider>
								<EnsureClient>
									<ThreadTabShell
										mode="agent"
										mountKey="mk-assign"
										node="n1"
										nodeName="Studio Mac"
										home={DEFAULT_HOME}
										connected
										clientRole="admin"
										bots={bots}
										logicalProjects={logicalProjects}
										{...(rememberedProjectId !== undefined ? { rememberedProjectId } : {})}
										agent={agent}
										thread={makeThread({ agentId: agent.agentId, sessionId: agent.sessionId })}
									/>
								</EnsureClient>
							</WorkspaceRuntimeProvider>
						</NodesClientFactory.Provider>
					</ApiContext.Provider>
				</PortalContainer.Provider>
			);

			// 1. Single-project repo: NO extra selector clutter, automatically passes logical projectId "proj_web".
			const singleAgent = makeAgent({
				agentId: "ag-1",
				sessionId: "sess-1",
				projectKey: REPO_WEB,
				controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 1 },
			});
			const { rerender } = render(renderShell(singleAgent, [projSingle, projA, projB]));
			await waitFor(() => expect(createdClient?.channel("n1")).toBeDefined());
			await settle();

			const openOwnerMenuForAssign = async () => {
				if (!q("[data-agent-owner-content]")) fireEvent.click(q("[data-agent-owner-menu]")!);
				await waitFor(() => expect(q("[data-assign-bot='bot-1']")).not.toBeNull());
			};
			const chooseProject = async (optionId: string) => {
				fireEvent.click(q("[data-assign-project-context]")!);
				const option = await waitFor(() => {
					const el = q(`[data-project-context-option='${optionId}']`, portalRoot);
					if (!el) throw new Error(`waiting for ${optionId}`);
					return el;
				});
				fireEvent.click(option);
			};

			await openOwnerMenuForAssign();
			expect(q("[data-assign-project-context]")).toBeNull();
			fireEvent.click(q("[data-assign-bot='bot-1']")!);
			fireEvent.click(q("[data-assign-confirm-action]")!);
			await waitFor(() => expect(assignBodies).toHaveLength(1));
			expect(assignBodies[0]).toEqual({
				botId: "bot-1",
				sessionId: "sess-1",
				projectId: "proj_web",
				expectedControllerGeneration: 1,
			});

			// 2. Multi-project repo: renders ProjectContextSelector right beside Assign bar!
			const sharedAgent = makeAgent({
				agentId: "ag-2",
				sessionId: "sess-2",
				projectKey: REPO_SHARED,
				controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 2 },
			});
			rerender(renderShell(sharedAgent, [projSingle, projA, projB]));
			await openOwnerMenuForAssign();

			const contextTrigger = q("[data-assign-project-context]")!;
			expect(contextTrigger).not.toBeNull();
			expect(contextTrigger.textContent).toContain("Platform Core");

			// Owner selects Customer Portal (proj_b) and assigns.
			await chooseProject("proj_b");
			await waitFor(() => expect(q("[data-assign-project-context]")?.textContent).toContain("Customer Portal"));

			fireEvent.click(q("[data-assign-bot='bot-1']")!);
			fireEvent.click(q("[data-assign-confirm-action]")!);
			await waitFor(() => expect(assignBodies).toHaveLength(2));
			expect(assignBodies[1]).toEqual({
				botId: "bot-1",
				sessionId: "sess-2",
				projectId: "proj_b",
				expectedControllerGeneration: 2,
			});

			// Owner switches to Unscoped (null) -> omits projectId from Assign payload.
			await chooseProject(UNSCOPED_PROJECT_VALUE);
			await waitFor(() => expect(q("[data-assign-project-context]")?.textContent).toContain("Unscoped"));

			fireEvent.click(q("[data-assign-bot='bot-1']")!);
			fireEvent.click(q("[data-assign-confirm-action]")!);
			await waitFor(() => expect(assignBodies).toHaveLength(3));
			expect(assignBodies[2]).toEqual({
				botId: "bot-1",
				sessionId: "sess-2",
				expectedControllerGeneration: 2,
			});

			// 3. Remembered Project B (`proj_b`) AND remembered Unscoped (`null`) propagate into BOTH
			//    ThreadTabShell Assign payloads AND Inspector memory scopes without falling back to default Project A!
			const memScopeB = resolveAgentMemoryScope({
				agent: sharedAgent,
				nodeId: "n1",
				agentProjectByKey: { "n1:ag-2": "proj_b" },
				logicalProjects: [projSingle, projA, projB],
			});
			expect(memScopeB).toEqual({ projectKey: "project:proj_b", projectName: "Customer Portal" });

			const memScopeUnscoped = resolveAgentMemoryScope({
				agent: sharedAgent,
				nodeId: "n1",
				agentProjectByKey: { "n1:ag-2": null },
				logicalProjects: [projSingle, projA, projB],
			});
			expect(memScopeUnscoped).toEqual({ projectKey: null, projectName: null });

			const agRememberedB = makeAgent({
				agentId: "ag-rem-b",
				sessionId: "sess-rem-b",
				projectKey: REPO_SHARED,
				controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 3 },
			});
			rerender(renderShell(agRememberedB, [projSingle, projA, projB], "proj_b"));
			await openOwnerMenuForAssign();
			fireEvent.click(q("[data-assign-bot='bot-1']")!);
			fireEvent.click(q("[data-assign-confirm-action]")!);
			await waitFor(() => expect(assignBodies).toHaveLength(4));
			expect(assignBodies[3]).toEqual({
				botId: "bot-1",
				sessionId: "sess-rem-b",
				projectId: "proj_b",
				expectedControllerGeneration: 3,
			});

			const agRememberedNull = makeAgent({
				agentId: "ag-rem-null",
				sessionId: "sess-rem-null",
				projectKey: REPO_SHARED,
				controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 4 },
			});
			rerender(renderShell(agRememberedNull, [projSingle, projA, projB], null));
			await openOwnerMenuForAssign();
			fireEvent.click(q("[data-assign-bot='bot-1']")!);
			fireEvent.click(q("[data-assign-confirm-action]")!);
			await waitFor(() => expect(assignBodies).toHaveLength(5));
			expect(assignBodies[4]).toEqual({
				botId: "bot-1",
				sessionId: "sess-rem-null",
				expectedControllerGeneration: 4,
			});

			// 4. Reconnecting web client with EMPTY sessionStorage (no rememberedProjectId prop) honors
			//    daemon-authoritative AgentInfo.projectId ("proj_b" AND explicit null = Unscoped)!
			const cleanB = cleanAgent(makeAgent({ agentId: "ag-wire-b", projectId: "proj_b", projectKey: REPO_SHARED }));
			const cleanNull = cleanAgent(makeAgent({ agentId: "ag-wire-null", projectId: null, projectKey: REPO_SHARED }));
			const cleanLegacy = cleanAgent(makeAgent({ agentId: "ag-wire-leg", projectKey: REPO_SHARED }));
			expect(cleanB.projectId).toBe("proj_b");
			expect(cleanNull.projectId).toBeNull();
			expect("projectId" in cleanLegacy).toBe(false);

			expect(
				resolveAgentMemoryScope({
					agent: cleanB,
					nodeId: "n1",
					logicalProjects: [projSingle, projA, projB],
				}),
			).toEqual({ projectKey: "project:proj_b", projectName: "Customer Portal" });
			expect(
				resolveAgentMemoryScope({
					agent: cleanNull,
					nodeId: "n1",
					logicalProjects: [projSingle, projA, projB],
				}),
			).toEqual({ projectKey: null, projectName: null });

			const agAuthoritativeB = makeAgent({
				agentId: "ag-auth-b",
				sessionId: "sess-auth-b",
				projectId: "proj_b",
				projectKey: REPO_SHARED,
				controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 5 },
			});
			rerender(renderShell(agAuthoritativeB, [projSingle, projA, projB]));
			await openOwnerMenuForAssign();
			await waitFor(() => expect(q("[data-assign-project-context]")?.textContent).toContain("Customer Portal"));
			fireEvent.click(q("[data-assign-bot='bot-1']")!);
			fireEvent.click(q("[data-assign-confirm-action]")!);
			await waitFor(() => expect(assignBodies).toHaveLength(6));
			expect(assignBodies[5]).toEqual({
				botId: "bot-1",
				sessionId: "sess-auth-b",
				projectId: "proj_b",
				expectedControllerGeneration: 5,
			});

			const agAuthoritativeNull = makeAgent({
				agentId: "ag-auth-null",
				sessionId: "sess-auth-null",
				projectId: null,
				projectKey: REPO_SHARED,
				controller: { actor: "actor:human:owner", actorKind: "human", controllerGeneration: 6 },
			});
			rerender(renderShell(agAuthoritativeNull, [projSingle, projA, projB]));
			await openOwnerMenuForAssign();
			await waitFor(() => expect(q("[data-assign-project-context]")?.textContent).toContain("Unscoped"));
			fireEvent.click(q("[data-assign-bot='bot-1']")!);
			fireEvent.click(q("[data-assign-confirm-action]")!);
			await waitFor(() => expect(assignBodies).toHaveLength(7));
			expect(assignBodies[6]).toEqual({
				botId: "bot-1",
				sessionId: "sess-auth-null",
				expectedControllerGeneration: 6,
			});
		} finally {
			portalRoot.remove();
			client.dispose();
		}
	});

	it("passes explicit projectId ('proj_b' and null) through E2E agent.spawn from an M:N repo and omits projectId when unlinked", async () => {
		const fake = await FakeNode.create("n1");
		const spawnRequests: Array<Request<"agent.spawn">> = [];
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg: ClientMessage, node) => {
			if ("id" in msg && msg.type === "agent.spawn") {
				spawnRequests.push(msg);
				const agentId = msg.agentId ?? `ag-${spawnRequests.length}`;
				reply(node, msg.id, {
					agent: makeAgent({
						agentId,
						sessionId: `sess-${spawnRequests.length}`,
						cwd: msg.profile.kind === "coding" ? msg.profile.cwd : DEFAULT_HOME,
						projectKey: REPO_SHARED,
						...(msg.projectId !== undefined ? { projectId: msg.projectId } : {}),
					}),
					attached: true,
					promptAccepted: true,
				});
				return;
			}
			if ("id" in msg && msg.type === "agent.attach") {
				reply(node, msg.id, {
					generation: 1,
					sessionId: "sess-1",
					leafId: null,
					entries: [],
					hasMoreBefore: false,
					resync: false,
					runState: "idle",
					pendingRequests: [],
				});
				return;
			}
			baseOnMessage(msg, node);
		};
		const { store } = await pinFakeNode(fake, "n1");
		const client = new NodesClient({ socketUrl: "ws://local", store, label: "admin", socket: { create: socketTo(fake) } });
		const hub = new WorkspaceHub();
		const shell = new WorkspaceShellStore({ routeView: "workspace", hasNodeTarget: true, defaultDomain: "agents" });
		const remembered: Array<{ node: string; agentId: string; projectId: string | null }> = [];
		const repo = gitCheckout("a", `${DEFAULT_HOME}/shared-core`, { repository: "https://github.com/acme/shared-core" });
		const projA = makeProject("proj_a", "Platform Core", [makeLink("proj_a", REPO_SHARED, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Customer Portal", [makeLink("proj_b", REPO_SHARED)]);
		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			client.start();
			await waitFor(() => expect(client.channel("n1")).toBeDefined());

			const { result } = renderHook(() => {
				const latest = useRef<LatestWorkspaceRefs>({
					snapshot: client.getSnapshot(),
					railNodes: new Map(),
					nodeId: "n1",
					routeTerminal: undefined,
					domain: "agents",
				});
				const revealed = useRef<string | undefined>(undefined);
				return useAgentWorkspaceActions({
					client,
					hub,
					snapshot: client.getSnapshot(),
					shell,
					majorMode: "agent",
					ready: client.getSnapshot().nodes.find((n) => n.info.id === "n1"),
					place: OTHER,
					resumeSessionId: null,
					setSearchParams: vi.fn(),
					navigate: vi.fn(),
					latest,
					revealed,
					viewOf: (id) => client.getSnapshot().nodes.find((n) => n.info.id === id),
					agentOf: (id, agId) =>
						client
							.getSnapshot()
							.nodes.find((n) => n.info.id === id)
							?.agents?.find((a) => a.agentId === agId),
					placeFor: () => OTHER,
					placeShown: () => OTHER,
					newTerminal: vi.fn(),
					openBrowserTab: vi.fn(),
					onRememberAgentProject: (targetNodeId, agentId, projectId) => {
						remembered.push({ node: targetNodeId, agentId, projectId });
					},
				});
			});

			// 1. M:N repo -> select Project B -> submit via DraftThreadView -> wire agent.spawn carries projectId: "proj_b"!
			const { unmount } = render(
				<PortalContainer.Provider value={portalRoot}>
					<DraftThreadView
						nodeId="n1"
						nodeName="Studio Mac"
						home={DEFAULT_HOME}
						checkouts={[repo]}
						logicalProjects={[projA, projB]}
						providers={SAMPLE_CATALOG}
						onSubmitDraft={async (params) => {
							await result.current.submitDraftThread("n1", OTHER, "draft:1", params);
						}}
					/>
				</PortalContainer.Provider>,
			);

			const trigger = q("[data-project-context-select]")!;
			expect(trigger.textContent).toContain("Platform Core");
			fireEvent.click(trigger);
			const optB = await waitFor(() => {
				const el = q("[data-project-context-option='proj_b']", portalRoot);
				if (!el) throw new Error("waiting for proj_b");
				return el;
			});
			pickSelectOption(optB);
			await waitFor(() => expect(trigger.textContent).toContain("Customer Portal"));

			const textarea = screen.getByRole("textbox");
			fireEvent.change(textarea, { target: { value: "Work on Customer Portal" } });
			fireEvent.keyDown(textarea, { key: "Enter" });

			await waitFor(() => expect(spawnRequests).toHaveLength(1));
			expect(spawnRequests[0]).toMatchObject({
				type: "agent.spawn",
				profile: { kind: "coding", cwd: `${DEFAULT_HOME}/shared-core` },
				projectId: "proj_b",
			});
			expect(client.getSnapshot().nodes[0]?.agents?.find((a) => a.agentId === spawnRequests[0]!.agentId)?.projectId).toBe("proj_b");
			expect(remembered[0]?.projectId).toBe("proj_b");

			// 2. Switch to explicit Unscoped (null) -> wire agent.spawn carries projectId: null!
			fireEvent.click(trigger);
			const optUnscoped = await waitFor(() => {
				const el = q(`[data-project-context-option='${UNSCOPED_PROJECT_VALUE}']`, portalRoot);
				if (!el) throw new Error("waiting for unscoped");
				return el;
			});
			pickSelectOption(optUnscoped);
			await waitFor(() => expect(trigger.textContent).toContain("Unscoped"));

			fireEvent.change(textarea, { target: { value: "Work unscoped" } });
			fireEvent.keyDown(textarea, { key: "Enter" });

			await waitFor(() => expect(spawnRequests).toHaveLength(2));
			expect(spawnRequests[1]).toMatchObject({
				type: "agent.spawn",
				profile: { kind: "coding", cwd: `${DEFAULT_HOME}/shared-core` },
				projectId: null,
			});
			expect(client.getSnapshot().nodes[0]?.agents?.find((a) => a.agentId === spawnRequests[1]!.agentId)?.projectId).toBeNull();
			expect(remembered[1]?.projectId).toBeNull();
			unmount();

			// 3. Unlinked directory (no explicit choice) -> wire agent.spawn omits projectId!
			await act(async () => {
				await result.current.submitDraftThread("n1", OTHER, "draft:3", {
					cwd: `${DEFAULT_HOME}/scratch`,
					message: "Legacy unlinked spawn",
					images: [],
				});
			});
			await waitFor(() => expect(spawnRequests).toHaveLength(3));
			expect("projectId" in spawnRequests[2]!).toBe(false);
		} finally {
			portalRoot.remove();
			client.dispose();
		}
	});

	it("binds explicit logical Project B and Unscoped into Human Cloud Conversation creation (POST /api/v1/cloud/conversations)", async () => {
		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);
		const projA = makeProject("proj_a", "Platform Core", [makeLink("proj_a", REPO_SHARED, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Customer Portal", [makeLink("proj_b", REPO_SHARED, { isLegacyDefault: false })]);
		const createCalls: Array<Record<string, unknown>> = [];

		const mockCtrl = {
			enabled: true,
			capabilities: new Set(["memory"]),
			cloudMode: "normal",
			drainMode: false,
			pauseExec: false,
			acceptNew: true,
			canSeal: false,
			conversations: [],
			showArchived: false,
			setShowArchived: vi.fn(),
			hasMoreConversations: false,
			loadingMoreConversations: false,
			loadMoreConversations: vi.fn(),
			loadingList: false,
			listError: null,
			models: {
				providers: [
					{
						providerId: "anthropic",
						name: "Anthropic",
						configured: true,
						models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
					},
				],
				models: [{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
			},
			loadingModels: false,
			modelsError: null,
			modelsErrorCode: undefined,
			fetchQuota: vi.fn(),
			selectedId: undefined,
			draftMode: true,
			activeSummary: undefined,
			activeDetail: undefined,
			messages: [],
			hasMoreBefore: false,
			loadingDetail: false,
			loadingMore: false,
			streaming: { text: "", thinking: "", activeTools: [] },
			transportMode: "sse",
			sending: false,
			compacting: false,
			repairing: false,
			sealing: false,
			exporting: false,
			actionError: null,
			actionErrorCode: undefined,
			exportNotice: null,
			verifiedExports: {},
			pendingInboxBytes: 0,
			hasVerifiedExport: () => false,
			selectConversation: vi.fn(),
			startNewDraft: vi.fn(),
			createAndSend: vi.fn(async (input: Record<string, unknown>) => {
				createCalls.push(input);
				return {} as never;
			}),
			sendMessage: vi.fn(),
			patchConversation: vi.fn(),
			sendCommand: vi.fn(),
			repairArchive: vi.fn(),
			sealConversation: vi.fn(),
			exportConversation: vi.fn(),
			deleteConversation: vi.fn(),
			loadEarlierMessages: vi.fn(),
			retryLoadActive: vi.fn(),
			refreshList: vi.fn(),
			refreshModels: vi.fn(),
			clearError: vi.fn(),
			clearExportNotice: vi.fn(),
		} as unknown as CloudConversationsController;

		try {
			render(
				<PortalContainer.Provider value={portalRoot}>
					<CloudConversationCanvas ctrl={mockCtrl} logicalProjects={[projA, projB]} />
				</PortalContainer.Provider>,
			);

			// Select Project B and submit -> passes projectId: "proj_b"
			const trigger = q("[data-project-context-select]")!;
			fireEvent.click(trigger);
			const optB = await waitFor(() => {
				const el = q("[data-project-context-option='proj_b']", portalRoot);
				if (!el) throw new Error("waiting for proj_b");
				return el;
			});
			pickSelectOption(optB);

			const textarea = q<HTMLTextAreaElement>("textarea")!;
			fireEvent.change(textarea, { target: { value: "Review Customer Portal launch" } });
			fireEvent.keyDown(textarea, { key: "Enter" });
			await waitFor(() => expect(createCalls).toHaveLength(1));
			expect(createCalls[0]).toMatchObject({
				message: "Review Customer Portal launch",
				projectId: "proj_b",
			});

			// Switch back to Unscoped and submit -> omits projectId
			fireEvent.click(trigger);
			const optUnscoped = await waitFor(() => {
				const el = q(`[data-project-context-option='${UNSCOPED_PROJECT_VALUE}']`, portalRoot);
				if (!el) throw new Error("waiting for unscoped");
				return el;
			});
			pickSelectOption(optUnscoped);
			fireEvent.change(textarea, { target: { value: "General question" } });
			fireEvent.keyDown(textarea, { key: "Enter" });
			await waitFor(() => expect(createCalls).toHaveLength(2));
			expect(createCalls[1]!.projectId).toBeUndefined();
		} finally {
			portalRoot.remove();
		}
	});

	it("More options (AgentSpawnDialog) preserves and forwards BOTH explicit Project ID ('proj_b') AND explicit Unscoped (null) to agent.spawn", async () => {
		sessionStorage.clear();
		const fake = await FakeNode.create("n1");
		const spawnRequests: Array<Request<"agent.spawn">> = [];
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg: ClientMessage, node) => {
			if ("id" in msg && msg.type === "agent.spawn") {
				spawnRequests.push(msg);
				const agentId = msg.agentId ?? `ag-more-${spawnRequests.length}`;
				reply(node, msg.id, {
					agent: makeAgent({
						agentId,
						sessionId: `sess-more-${spawnRequests.length}`,
						cwd: msg.profile.kind === "coding" ? msg.profile.cwd : DEFAULT_HOME,
						projectKey: REPO_SHARED,
						...(msg.projectId !== undefined ? { projectId: msg.projectId } : {}),
					}),
					attached: false,
					promptAccepted: false,
				});
				return;
			}
			if ("id" in msg && msg.type === "agent.attach") {
				reply(node, msg.id, {
					generation: 1,
					sessionId: "sess-more",
					leafId: null,
					entries: [],
					hasMoreBefore: false,
					resync: false,
					runState: "idle",
					pendingRequests: [],
				});
				return;
			}
			baseOnMessage(msg, node);
		};
		const { store: keyStore } = await pinFakeNode(fake, "n1");
		const client = new NodesClient({ socketUrl: "ws://local", store: keyStore, label: "admin", socket: { create: socketTo(fake) } });
		const hub = new WorkspaceHub();
		const shell = new WorkspaceShellStore({ routeView: "workspace", hasNodeTarget: true, defaultDomain: "agents" });
		const repo = gitCheckout("a", `${DEFAULT_HOME}/shared-core`, { repository: "https://github.com/acme/shared-core" });
		const projA = makeProject("proj_a", "Platform Core", [makeLink("proj_a", REPO_SHARED, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Customer Portal", [makeLink("proj_b", REPO_SHARED)]);
		const remembered: Array<{ node: string; agentId: string; projectId: string | null }> = [];
		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			client.start();
			await waitFor(() => expect(client.channel("n1")).toBeDefined());
			const nodeView = makeNodeView("n1", [], { name: "Studio Mac", home: DEFAULT_HOME, checkouts: [repo] });
			const snapshot: NodesSnapshot = { status: "open", nodes: [nodeView] };
			const fakeFetch = createFakeServer({}).fetch;
			const api = new PikaApi("/", fakeFetch);
			const place = `${repo.id}:${repo.path}`;

			const openSpawnFromDraft = (ctx?: OpenSpawnDialogContext) => {
				shell.setSpawningAgent({
					node: "n1",
					place,
					...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
					...(ctx && ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
					...(ctx?.projectLabel ? { projectLabel: ctx.projectLabel } : {}),
					...(ctx?.repoKey !== undefined ? { repoKey: ctx.repoKey } : {}),
				});
			};

			renderWithApi(
				<PortalContainer.Provider value={portalRoot}>
					<WorkspaceShellProvider store={shell}>
						<DraftThreadView
							nodeId="n1"
							nodeName="Studio Mac"
							home={DEFAULT_HOME}
							checkouts={[repo]}
							logicalProjects={[projA, projB]}
							providers={SAMPLE_CATALOG}
							onOpenSpawnDialog={openSpawnFromDraft}
							onSubmitDraft={async () => {}}
						/>
						<WorkspaceDialogsLayer
							api={api}
							client={client}
							hub={hub}
							snapshot={snapshot}
							darwinDesktop={false}
							aggregatedModelProviders={SAMPLE_CATALOG}
							refreshAllModels={vi.fn()}
							permission="default"
							requestPermission={vi.fn()}
							rendererFallback={undefined}
							healthVersion="0.11.0"
							healthRevision="rev"
							navigate={vi.fn()}
							signOut={undefined}
							placeMenuNode={null}
							ready={nodeView}
							readyFiles={undefined}
							onScreenInfo={undefined}
							place={place}
							roots={[{ path: repo.path, label: "shared-core" }]}
							home={DEFAULT_HOME}
							railNodes={new Map()}
							agentMap={new Map()}
							modelCatalogs={new Map([["n1", SAMPLE_CATALOG]])}
							viewOf={(id) => (id === "n1" ? nodeView : undefined)}
							checkoutOf={() => repo}
							homeOf={() => DEFAULT_HOME}
							folderPickerProps={() => ({ nodeName: "Studio Mac", home: DEFAULT_HOME, quickRoots: [] })}
							nodeClient={() => client}
							openPlace={vi.fn()}
							openEditor={vi.fn(() => "tab-1")}
							onSelectThread={vi.fn()}
							onSelectConversation={vi.fn()}
							newTerminal={vi.fn()}
							refreshWorkspaces={vi.fn(async () => {})}
							workspaceSyncSeqRef={{ current: 0 }}
							setAgentWorkspaceOverrides={vi.fn()}
							onConfirmRemoveProject={vi.fn()}
							onRememberAgentProject={(node, agentId, projectId) => remembered.push({ node, agentId, projectId })}
							discardUnsaved={vi.fn()}
						/>
					</WorkspaceShellProvider>
				</PortalContainer.Provider>,
				fakeFetch,
			);

			// 1. Choose Project Beta in DraftThreadView -> click More options -> submit in AgentSpawnDialog!
			const trigger = q("[data-project-context-select]")!;
			fireEvent.click(trigger);
			const optB = await waitFor(() => {
				const el = q("[data-project-context-option='proj_b']", portalRoot);
				if (!el) throw new Error("waiting for proj_b");
				return el;
			});
			pickSelectOption(optB);
			await waitFor(() => expect(trigger.textContent).toContain("Customer Portal"));

			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			await waitFor(() => expect(q("[data-agent-spawn-dialog]", portalRoot)).not.toBeNull());
			expect(q("[data-spawn-project-value]", portalRoot)?.textContent).toBe("Customer Portal");
			fireEvent.change(q("[data-spawn-name]", portalRoot)!, { target: { value: "Beta More Options" } });
			fireEvent.click(q("[data-spawn-submit]", portalRoot)!);

			await waitFor(() => expect(spawnRequests).toHaveLength(1));
			const spawnedId1 = spawnRequests[0]!.agentId!;
			expect(spawnRequests[0]).toMatchObject({
				type: "agent.spawn",
				name: "Beta More Options",
				profile: { kind: "coding", cwd: `${DEFAULT_HOME}/shared-core` },
				projectId: "proj_b",
			});
			expect(remembered[0]).toEqual({ node: "n1", agentId: spawnedId1, projectId: "proj_b" });
			expect(loadAgentProjectBindings()[`n1:${spawnedId1}`]).toBe("proj_b");
			await waitFor(() => expect(q("[data-agent-spawn-dialog]", portalRoot)).toBeNull());

			// 2. Choose explicit Unscoped (null) in DraftThreadView -> click More options -> submit in AgentSpawnDialog!
			fireEvent.click(trigger);
			const optUnscoped = await waitFor(() => {
				const el = q(`[data-project-context-option='${UNSCOPED_PROJECT_VALUE}']`, portalRoot);
				if (!el) throw new Error("waiting for unscoped");
				return el;
			});
			pickSelectOption(optUnscoped);
			await waitFor(() => expect(trigger.textContent).toContain("Unscoped"));

			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			await waitFor(() => expect(q("[data-agent-spawn-dialog]", portalRoot)).not.toBeNull());
			expect(q("[data-spawn-project-value]", portalRoot)?.textContent).toBe("Unscoped");
			fireEvent.click(q("[data-spawn-submit]", portalRoot)!);

			await waitFor(() => expect(spawnRequests).toHaveLength(2));
			const spawnedId2 = spawnRequests[1]!.agentId!;
			expect("projectId" in spawnRequests[1]!).toBe(true);
			expect(spawnRequests[1]!.projectId).toBeNull();
			expect(remembered[1]).toEqual({ node: "n1", agentId: spawnedId2, projectId: null });
			expect(loadAgentProjectBindings()[`n1:${spawnedId2}`]).toBeNull();
		} finally {
			sessionStorage.clear();
			portalRoot.remove();
			client.dispose();
		}
	});

	it("discovers remote-less local Git checkouts in ProjectManagerDialog and enables M:N ProjectContextSelector in DraftThreadView", async () => {
		const localPath = `${DEFAULT_HOME}/sample-local-repo`;
		const expectedLocalKey = `local:node-mac:${sha256TextHex(localPath).slice(0, 16)}`;
		const localCheckout = gitCheckout("b", localPath, { name: "sample-local-repo", project: "sample-local-repo" });
		delete localCheckout.repository;

		// 1. Canonical local key parity + resolveCheckoutRepoKey fallback for missing / empty repository.
		expect(computeLocalProjectKey("node-mac", localPath)).toBe(expectedLocalKey);
		expect(computeLocalProjectKey("node-mac", `${localPath}/`)).toBe(expectedLocalKey);
		expect(resolveCheckoutRepoKey(localCheckout, null, "node-mac")).toBe(expectedLocalKey);
		expect(resolveCheckoutRepoKey({ ...localCheckout, repository: "" }, "local:sample-local-repo@node:node-mac", "node-mac")).toBe(
			expectedLocalKey,
		);

		// 2. collectKnownReposFromSnapshot lists remote-less local Git checkout even when server returns null.
		const keys = new ProjectKeys(async (items) => items.map(() => null));
		const snapshot: NodesSnapshot = {
			status: "open",
			nodes: [makeNodeView("node-mac", [], { name: "QA Mac", checkouts: [localCheckout] })],
		};
		const knownRepos = collectKnownReposFromSnapshot(snapshot, keys);
		expect(knownRepos).toEqual([{ repoKey: expectedLocalKey, label: "sample-local-repo · QA Mac" }]);
		keys.dispose();

		// 3. ProjectManagerDialog offers the remote-less local checkout in the checkout picker and links it M:N.
		const linkedCalls: Array<[string, string]> = [];
		const projA = makeProject("proj_local_a", "Local Alpha", [makeLink("proj_local_a", expectedLocalKey, { isLegacyDefault: true })]);
		const projB = makeProject("proj_local_b", "Local Beta", []);
		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			const mgr = render(
				<PortalContainer.Provider value={portalRoot}>
					<ProjectManagerDialog
						open
						onOpenChange={() => {}}
						projects={[projA, projB]}
						knownRepos={knownRepos}
						onCreateProject={async () => {}}
						onUpdateProject={async () => {}}
						onDeleteProject={async () => {}}
						onLinkRepo={async (projectId, repoKey) => {
							linkedCalls.push([projectId, repoKey]);
						}}
						onUnlinkRepo={async () => {}}
					/>
				</PortalContainer.Provider>,
			);

			// Known checkout picker is present for linking onto Local Beta!
			fireEvent.click(await openProjectMenu("Local Beta", "Link repo"));
			fireEvent.click(q("[data-project-link-select='proj_local_b']")!);
			const localOpt = await screen.findByRole("option", { name: "sample-local-repo · QA Mac" });
			pickSelectOption(localOpt);
			fireEvent.click(q("[data-project-link-submit='proj_local_b']")!);
			await waitFor(() => expect(linkedCalls).toEqual([["proj_local_b", expectedLocalKey]]));
			mgr.unmount();

			// 4. DraftThreadView with that remote-less local checkout linked to 2 Projects shows ProjectContextSelector
			//    and forwards the chosen projectId on BOTH draft submit and More options!
			const projBLinked = makeProject("proj_local_b", "Local Beta", [makeLink("proj_local_b", expectedLocalKey)]);
			const submitted: DraftThreadSubmitParams[] = [];
			const openedSpawn: Array<OpenSpawnDialogContext | undefined> = [];

			render(
				<PortalContainer.Provider value={portalRoot}>
					<DraftThreadView
						nodeId="node-mac"
						nodeName="QA Mac"
						home={DEFAULT_HOME}
						checkouts={[localCheckout]}
						logicalProjects={[projA, projBLinked]}
						providers={SAMPLE_CATALOG}
						onOpenSpawnDialog={(ctx) => openedSpawn.push(ctx)}
						onSubmitDraft={async (params) => {
							submitted.push(params);
						}}
					/>
				</PortalContainer.Provider>,
			);

			expect(q("[data-project-context-mode='multi']")).not.toBeNull();
			const trigger = q("[data-project-context-select]")!;
			expect(trigger.textContent).toContain("Local Alpha");

			// Switch to Local Beta, click More options, and also submit draft.
			fireEvent.click(trigger);
			const optLocalB = await waitFor(() => {
				const el = q("[data-project-context-option='proj_local_b']", portalRoot);
				if (!el) throw new Error("waiting for proj_local_b");
				return el;
			});
			pickSelectOption(optLocalB);
			await waitFor(() => expect(trigger.textContent).toContain("Local Beta"));

			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			expect(openedSpawn[0]).toMatchObject({
				cwd: localPath,
				projectId: "proj_local_b",
				projectLabel: "Local Beta",
				repoKey: expectedLocalKey,
			});

			const textarea = screen.getByRole("textbox");
			fireEvent.change(textarea, { target: { value: "Work on local Beta" } });
			fireEvent.keyDown(textarea, { key: "Enter" });
			await waitFor(() => expect(submitted).toHaveLength(1));
			expect(submitted[0]?.projectId).toBe("proj_local_b");
		} finally {
			portalRoot.remove();
		}
	});
});
