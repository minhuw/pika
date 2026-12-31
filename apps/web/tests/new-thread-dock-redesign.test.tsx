import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PortalContainer } from "../src/components/ui/portal";
import { PikaApi } from "../src/lib/api";
import type { LogicalProject, ProjectRepoLink } from "../src/lib/types";
import type { NodesClient, NodesSnapshot, NodeView } from "../src/nodes/client";
import type { AgentModelProviderCatalog, NodeSandboxDiagnostic, NodeSandboxStatusResult, Requests } from "../src/nodes/contract";
import { type DraftThreadSubmitParams, DraftThreadView, type OpenSpawnDialogContext } from "../src/nodes/workspace/DraftThreadView";
import { UNSCOPED_PROJECT_VALUE } from "../src/nodes/workspace/ProjectContextSelector";
import { computeLocalProjectKey } from "../src/nodes/workspace/projectContext";
import { WorkspaceHub } from "../src/nodes/workspace/store";
import type { SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { ThreadTabShell } from "../src/nodes/workspace/ThreadTabShell";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { WorkspaceDialogsLayer } from "../src/pages/workspace/WorkspaceDialogsLayer";
import { folderCheckout, gitCheckout } from "./support/checkouts";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { DEFAULT_HOME as HOME, makeNodeView } from "./support/workspace";

const q = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => root.querySelector<T>(selector);

const PROVIDERS: readonly AgentModelProviderCatalog[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 }],
	},
];

const AT = "2026-12-30T00:00:00Z";

function makeLink(projectId: string, repoKey: string, opts: { isLegacyDefault?: boolean } = {}): ProjectRepoLink {
	return {
		projectId,
		repoKey,
		isLegacyDefault: opts.isLegacyDefault ?? false,
		reboundTo: null,
		createdAt: AT,
		updatedAt: AT,
	};
}

function makeProject(id: string, name: string, repos: ProjectRepoLink[]): LogicalProject {
	return {
		id,
		key: repos.find((r) => r.reboundTo == null && r.isLegacyDefault)?.repoKey ?? repos.find((r) => r.reboundTo == null)?.repoKey ?? id,
		name,
		collapsed: false,
		published: false,
		repos,
		createdAt: AT,
		updatedAt: AT,
	};
}

function makeSandboxStatus(defaultEnabled: boolean): NodeSandboxStatusResult {
	const diagnostic: NodeSandboxDiagnostic = {
		platformSupported: true,
		backend: "seatbelt",
		defaultEnabled,
		defaultSource: "config.json",
		probeStatus: "ok",
		binaryPath: "/usr/bin/sandbox-exec",
		binaryVersion: "seatbelt-1",
	};
	return {
		diagnostic,
		overrideFilePath: `${HOME}/.pika/sandbox.json`,
		overrideFilePresent: false,
	};
}

function pickSelectOption(option: Element) {
	fireEvent.pointerDown(option);
	fireEvent.click(option);
}

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	sessionStorage.clear();
	vi.restoreAllMocks();
});

describe("New Thread empty state redesign (Option A: serene whitespace + single-box composer + quiet bottom rail)", () => {
	it("renders a pure serene empty canvas in both docked (compact) and standalone modes with zero duplicate heading, zero Directory box, and borderless single-box document chip", () => {
		const docChip: SurfaceContextChip = {
			id: "document:doc-untitled",
			kind: "document-selection",
			label: "Untitled",
			dismissible: true,
		};
		const onDismiss = vi.fn();
		const onOpenSpawnDialog = vi.fn();

		for (const compact of [true, false]) {
			const { unmount } = render(
				<ThreadTabShell
					mode="draft"
					mountKey={`draft-${compact ? "dock" : "standalone"}`}
					node="node-homelab"
					nodeName="minhu-homelab"
					home={HOME}
					connected
					checkouts={[]}
					providers={PROVIDERS}
					surfaceChips={[docChip]}
					onDismissSurfaceChip={onDismiss}
					onOpenSpawnDialog={onOpenSpawnDialog}
					onSubmitDraft={async () => undefined}
					compact={compact}
					hideHeader
				/>,
			);

			// 1. Pure serene empty canvas: no redundant "New Agent" heading, no draft header slot, no splayed Directory form bar.
			expect(screen.queryByRole("heading")).toBeNull();
			expect(q("[data-draft-header-slot]")).toBeNull();
			expect(q("[data-draft-custom-path-row]")).toBeNull();
			expect(q("[data-draft-custom-path-input]")).toBeNull();
			expect(document.body.textContent).not.toContain("New Agent");
			expect(document.body.textContent).not.toContain("准备就绪");

			// 2. Single-box composer shell: chip sits directly inside top padding with NO grey split header band or border-b divider.
			const strip = q("[data-surface-context-strip]")!;
			expect(strip).not.toBeNull();
			expect(strip.className).not.toContain("border-b");
			expect(strip.className).not.toContain("bg-sidebar");
			expect(strip.className).not.toContain("bg-soft");
			const chip = q("[data-surface-chip='document:doc-untitled']")!;
			expect(chip).not.toBeNull();
			expect(chip.className).toContain("bg-soft");
			expect(chip.className).toContain("rounded-xs");
			expect(chip.textContent).toContain("Untitled");

			// 3. Quiet target rail sits directly ABOVE the composer dock (popovers open upward into open space).
			const composer = q("[data-composer-dock]")!;
			const rail = q("[data-draft-target-rail]")!;
			expect(rail).not.toBeNull();
			expect(rail.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

			expect(q("[data-draft-node='minhu-homelab']", rail)?.textContent).toContain("minhu-homelab");
			const trigger = q<HTMLButtonElement>("[data-draft-target-trigger]", rail)!;
			expect(trigger.textContent).toContain("~");
			expect(trigger.className).not.toContain("border ");

			const moreBtn = q<HTMLButtonElement>("[data-draft-open-spawn-dialog]", rail)!;
			expect(moreBtn.getAttribute("aria-label")).toBe("More options");
			expect(moreBtn.textContent?.trim()).toBe("");

			fireEvent.click(q("[data-dismiss-surface-chip='document:doc-untitled']")!);
			expect(onDismiss).toHaveBeenCalledWith("document:doc-untitled");

			unmount();
		}
	});

	it("opens unified floating .surface-popover for node switching, checkouts, custom path + Enter confirm, Browse…, Escape, and outside-click close", async () => {
		const repo = gitCheckout("c1", `${HOME}/pika`);
		const notes = folderCheckout("c2", `${HOME}/notes`);
		const onSelectNode = vi.fn();
		const onPickNative = vi.fn(async () => `${HOME}/picked-via-browse`);
		const submitted: DraftThreadSubmitParams[] = [];

		render(
			<DraftThreadView
				nodeId="n-homelab"
				nodeName="minhu-homelab"
				availableNodes={[
					{ id: "n-homelab", name: "minhu-homelab" },
					{ id: "n-air", name: "MacBookAir" },
				]}
				onSelectNode={onSelectNode}
				home={HOME}
				checkouts={[repo, notes]}
				onPickNative={onPickNative}
				providers={PROVIDERS}
				onSubmitDraft={async (params) => {
					submitted.push(params);
				}}
				compact
			/>,
		);

		const trigger = q<HTMLButtonElement>("[data-draft-target-trigger]")!;
		expect(document.querySelector("[data-draft-node='minhu-homelab']")?.textContent).toContain("minhu-homelab");
		expect(trigger.textContent).toContain("pika · main");
		expect(q("[data-draft-target-popover]")).toBeNull();

		// Open the Folder picker -> bounded .surface-popover with checkouts, ~ (Home), Browse…, and zero machine/custom-path clutter.
		fireEvent.click(trigger);
		const popover = await waitFor(() => {
			const el = q("[data-draft-target-popover]");
			if (!el) throw new Error("popover missing");
			return el;
		});
		expect(popover.className).toContain("surface-popover");
		expect(popover.className).toContain("max-h-[min(340px,var(--available-height,340px))]");
		expect(popover.getAttribute("data-side")).toBe("top");
		expect(popover.getAttribute("data-align")).toBe("start");
		expect(q("[data-draft-machine-popover]")).toBeNull();
		expect(q("[data-draft-node-option='n-homelab']", popover)).toBeNull();
		expect(q(`[data-draft-worktree-option="${HOME}/pika"]`, popover)).not.toBeNull();
		expect(q(`[data-draft-worktree-option="${HOME}/notes"]`, popover)).not.toBeNull();
		expect(q("[data-draft-home-option]", popover)).not.toBeNull();
		expect(q("[data-draft-custom-path-input]", popover)).toBeNull();
		expect(q("[data-draft-browse-folder-option]", popover)).not.toBeNull();

		// Escape closes popover cleanly.
		fireEvent.keyDown(popover, { key: "Escape" });
		await waitFor(() => expect(q("[data-draft-target-popover]")).toBeNull());

		// Re-open and click outside -> closes popover cleanly.
		fireEvent.click(trigger);
		await waitFor(() => expect(q("[data-draft-target-popover]")).not.toBeNull());
		fireEvent.pointerDown(document.body);
		fireEvent.mouseDown(document.body);
		fireEvent.click(document.body);
		await waitFor(() => expect(q("[data-draft-target-popover]")).toBeNull());

		// Machine picker is its own short popover listing only machines with online status.
		fireEvent.click(q<HTMLButtonElement>("[data-draft-machine-trigger]")!);
		const machinePopover = await waitFor(() => {
			const el = q("[data-draft-machine-popover]");
			if (!el) throw new Error("machine popover missing");
			return el;
		});
		expect(machinePopover.className).toContain("max-h-[min(320px,var(--available-height,320px))]");
		expect(machinePopover.getAttribute("data-side")).toBe("top");
		expect(q("[data-draft-node-option='n-homelab']", machinePopover)).not.toBeNull();
		expect(q("[data-draft-node-option='n-air']", machinePopover)).not.toBeNull();
		expect(q(`[data-draft-worktree-option="${HOME}/pika"]`, machinePopover)).toBeNull();
		expect(q("[data-draft-node-option='n-homelab'] [role='img'][aria-label='Online']", machinePopover)).not.toBeNull();
		fireEvent.click(
			await waitFor(() => {
				const el = q("[data-draft-node-option='n-air']");
				if (!el) throw new Error("missing n-air");
				return el;
			}),
		);
		expect(onSelectNode).toHaveBeenCalledWith("n-air", undefined);
		await waitFor(() => expect(q("[data-draft-machine-popover]")).toBeNull());

		// Re-open Folder picker, request a custom path, enter invalid relative path + Enter -> inline error, stays open.
		fireEvent.click(trigger);
		await waitFor(() => expect(q("[data-draft-target-popover]")).not.toBeNull());
		fireEvent.click(
			await waitFor(() => {
				const el = q("[data-draft-custom-path-toggle]");
				if (!el) throw new Error("missing custom path toggle");
				return el;
			}),
		);
		const pathInput = await waitFor(() => {
			const el = q<HTMLInputElement>("[data-draft-custom-path-input]");
			if (!el) throw new Error("missing path input");
			return el;
		});
		fireEvent.change(pathInput, { target: { value: "relative/not-allowed" } });
		fireEvent.keyDown(pathInput, { key: "Enter" });
		expect(q("[data-draft-path-error]")?.textContent).toContain("absolute path");
		expect(q("[data-draft-target-popover]")).not.toBeNull();

		// Enter valid custom path + Enter -> confirms, updates rail trigger, closes popover.
		fireEvent.change(pathInput, { target: { value: "~/work/sandbox-app" } });
		fireEvent.keyDown(pathInput, { key: "Enter" });
		await waitFor(() => expect(q("[data-draft-target-popover]")).toBeNull());
		expect(trigger.textContent).toContain("~/work/sandbox-app");

		// Browse… inside popover closes popover and applies picked folder.
		fireEvent.click(trigger);
		fireEvent.click(
			await waitFor(() => {
				const el = q("[data-draft-browse-folder-option]");
				if (!el) throw new Error("missing browse button");
				return el;
			}),
		);
		await waitFor(() => expect(onPickNative).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(trigger.textContent).toContain("~/picked-via-browse"));
		expect(q("[data-draft-target-popover]")).toBeNull();

		// Direct submit sends the confirmed directory.
		const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Inspect project layout" } });
		fireEvent.click(q("[data-composer-send]")!);
		await waitFor(() => expect(submitted).toHaveLength(1));
		expect(submitted[0]?.cwd).toBe(`${HOME}/picked-via-browse`);
	});

	it("renders inline quiet M:N ProjectContextSelector on the bottom rail ONLY for 2+-project checkouts and forwards projectId (string & null) on direct send and ⋯", async () => {
		const localPath = `${HOME}/local-shared`;
		const localKey = computeLocalProjectKey("n1", localPath)!;
		const localCheckout = gitCheckout("local-1", localPath, { name: "local-shared", project: "local-shared" });
		delete localCheckout.repository;

		const singlePath = `${HOME}/single-repo`;
		const singleKey = computeLocalProjectKey("n1", singlePath)!;
		const singleCheckout = gitCheckout("single-1", singlePath, { name: "single-repo", project: "single-repo" });
		delete singleCheckout.repository;

		const projAlpha = makeProject("proj_alpha", "Project Alpha", [
			makeLink("proj_alpha", localKey, { isLegacyDefault: true }),
			makeLink("proj_alpha", singleKey, { isLegacyDefault: true }),
		]);
		const projBeta = makeProject("proj_beta", "Project Beta", [makeLink("proj_beta", localKey)]);

		const submitted: DraftThreadSubmitParams[] = [];
		const spawnContexts: Array<OpenSpawnDialogContext | undefined> = [];
		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			render(
				<PortalContainer.Provider value={portalRoot}>
					<DraftThreadView
						nodeId="n1"
						nodeName="minhu-homelab"
						home={HOME}
						checkouts={[singleCheckout, localCheckout]}
						logicalProjects={[projAlpha, projBeta]}
						onOpenProjectManager={vi.fn()}
						onOpenSpawnDialog={(ctx) => spawnContexts.push(ctx)}
						providers={PROVIDERS}
						onSubmitDraft={async (params) => {
							submitted.push(params);
						}}
						compact
					/>
				</PortalContainer.Provider>,
			);

			// 1-project checkout: zero extra project selector clutter on the quiet rail.
			expect(q("[data-project-context-select]")).toBeNull();
			expect(q("[data-project-context-mode]")).toBeNull();
			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			expect(spawnContexts[0]).toMatchObject({ cwd: singlePath, projectId: "proj_alpha", projectLabel: "Project Alpha" });

			// Switch to 2-project remote-less local Git checkout inside target popover.
			fireEvent.click(q("[data-draft-target-trigger]")!);
			fireEvent.click(
				await waitFor(() => {
					const el = q(`[data-draft-worktree-option="${localPath}"]`, portalRoot);
					if (!el) throw new Error("missing local-shared option");
					return el;
				}),
			);

			// Inline borderless quiet ProjectContextSelector appears on the same rail (with no noisy sibling Manage button).
			const rail = q("[data-draft-target-rail]")!;
			const selectTrigger = q<HTMLButtonElement>("[data-project-context-select]", rail)!;
			expect(selectTrigger).not.toBeNull();
			expect(selectTrigger.className).toContain("border-0");
			expect(selectTrigger.className).toContain("bg-transparent");
			expect(q("[data-project-context-manage]", rail)).toBeNull();
			expect(selectTrigger.textContent).toContain("Project Alpha");

			// Choose Project Beta -> verify direct submit AND ⋯ forward "proj_beta".
			fireEvent.click(selectTrigger);
			const optBeta = await waitFor(() => {
				const el = q("[data-project-context-option='proj_beta']", portalRoot);
				if (!el) throw new Error("missing proj_beta");
				return el;
			});
			pickSelectOption(optBeta);
			await waitFor(() => expect(selectTrigger.textContent).toContain("Project Beta"));

			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			expect(spawnContexts[1]).toMatchObject({ cwd: localPath, projectId: "proj_beta", projectLabel: "Project Beta", repoKey: localKey });

			const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]")!;
			fireEvent.change(textarea, { target: { value: "Run Beta check" } });
			fireEvent.click(q("[data-composer-send]")!);
			await waitFor(() => expect(submitted).toHaveLength(1));
			expect(submitted[0]?.projectId).toBe("proj_beta");

			// Choose explicit Unscoped (null) -> verify direct submit AND ⋯ forward null.
			fireEvent.click(selectTrigger);
			const optUnscoped = await waitFor(() => {
				const el = q(`[data-project-context-option='${UNSCOPED_PROJECT_VALUE}']`, portalRoot);
				if (!el) throw new Error("missing unscoped");
				return el;
			});
			pickSelectOption(optUnscoped);
			await waitFor(() => expect(selectTrigger.textContent).toContain("Unscoped"));

			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			expect(spawnContexts[2]).toMatchObject({ cwd: localPath, projectId: null, projectLabel: "Unscoped", repoKey: localKey });

			fireEvent.change(textarea, { target: { value: "Run Unscoped check" } });
			fireEvent.click(q("[data-composer-send]")!);
			await waitFor(() => expect(submitted).toHaveLength(2));
			expect(submitted[1]?.projectId).toBeNull();
		} finally {
			portalRoot.remove();
		}
	});

	it("opens AgentSpawnDialog from ⋯ with live sandboxDefault, explicit sandbox On/Off override, cwd, and M:N projectId preserved", async () => {
		const repoPath = `${HOME}/shared-core`;
		const repoKey = computeLocalProjectKey("n1", repoPath)!;
		const repo = gitCheckout("chk-1", repoPath, { name: "shared-core", project: "shared-core" });
		delete repo.repository;
		const projA = makeProject("proj_a", "Platform Core", [makeLink("proj_a", repoKey, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Project Beta", [makeLink("proj_b", repoKey)]);

		let resolveSandbox!: (value: NodeSandboxStatusResult) => void;
		const nodeSandboxStatus = vi.fn(
			() =>
				new Promise<NodeSandboxStatusResult>((resolve) => {
					resolveSandbox = resolve;
				}),
		);
		const spawnCalls: Array<Requests["agent.spawn"]> = [];
		const nodeView: NodeView = makeNodeView("n1", [], {
			name: "minhu-homelab",
			home: HOME,
			checkouts: [repo],
			capabilities: ["terminal", "files", "agent", "sandbox"],
		});
		const snapshot: NodesSnapshot = { status: "open", nodes: [nodeView] };
		const clientStub = {
			clientRole: () => "admin",
			channel: () => undefined,
			files: () => undefined,
			identitySpki: () => "spki-test",
			identitySpkiBytes: () => new Uint8Array([1, 2, 3]),
			nodeSandboxStatus,
			spawnAgent: vi.fn(async (_node: string, params: Requests["agent.spawn"]) => {
				spawnCalls.push(params);
				return {
					agentId: `ag-${spawnCalls.length}`,
					sessionId: `sess-${spawnCalls.length}`,
					cwd: params.profile.kind === "coding" ? params.profile.cwd : repoPath,
					runState: "idle",
				};
			}),
			attachAgent: vi.fn(async () => {}),
		} as unknown as NodesClient;

		const shell = new WorkspaceShellStore({ routeView: "workspace", hasNodeTarget: true });
		const hub = new WorkspaceHub();
		const fakeFetch = createFakeServer({}).fetch;
		const api = new PikaApi("/", fakeFetch);
		const place = `chk:${repoPath}`;
		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			renderWithApi(
				<PortalContainer.Provider value={portalRoot}>
					<WorkspaceShellProvider store={shell}>
						<DraftThreadView
							nodeId="n1"
							nodeName="minhu-homelab"
							home={HOME}
							checkouts={[repo]}
							logicalProjects={[projA, projB]}
							providers={PROVIDERS}
							onOpenSpawnDialog={(ctx) =>
								shell.setSpawningAgent({
									node: "n1",
									place,
									...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
									...(ctx && ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
									...(ctx?.projectLabel ? { projectLabel: ctx.projectLabel } : {}),
									...(ctx?.repoKey !== undefined ? { repoKey: ctx.repoKey } : {}),
								})
							}
							onSubmitDraft={async () => {}}
							compact
						/>
						<WorkspaceDialogsLayer
							api={api}
							client={clientStub}
							hub={hub}
							snapshot={snapshot}
							darwinDesktop={false}
							aggregatedModelProviders={PROVIDERS}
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
							roots={[{ path: repoPath, label: "shared-core" }]}
							home={HOME}
							railNodes={new Map()}
							agentMap={new Map()}
							modelCatalogs={new Map([["n1", PROVIDERS]])}
							viewOf={(id) => (id === "n1" ? nodeView : undefined)}
							checkoutOf={() => repo}
							homeOf={() => HOME}
							folderPickerProps={() => ({ nodeName: "minhu-homelab", home: HOME, quickRoots: [] })}
							nodeClient={() => clientStub}
							openPlace={vi.fn()}
							openEditor={vi.fn(() => "tab-1")}
							onSelectThread={vi.fn()}
							onSelectConversation={vi.fn()}
							newTerminal={vi.fn()}
							refreshWorkspaces={vi.fn(async () => {})}
							workspaceSyncSeqRef={{ current: 0 }}
							setAgentWorkspaceOverrides={vi.fn()}
							onConfirmRemoveProject={vi.fn()}
							discardUnsaved={vi.fn()}
						/>
					</WorkspaceShellProvider>
				</PortalContainer.Provider>,
				fakeFetch,
			);

			// 1. Pick Project Beta on the quiet rail, click ⋯, wait for live sandboxDefault=true, toggle explicitly OFF, and spawn.
			const selectTrigger = q<HTMLButtonElement>("[data-project-context-select]")!;
			fireEvent.click(selectTrigger);
			pickSelectOption(
				await waitFor(() => {
					const el = q("[data-project-context-option='proj_b']", portalRoot);
					if (!el) throw new Error("missing proj_b");
					return el;
				}),
			);
			await waitFor(() => expect(selectTrigger.textContent).toContain("Project Beta"));

			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			await waitFor(() => expect(q("[data-agent-spawn-dialog]", portalRoot)).not.toBeNull());
			await waitFor(() => expect(nodeSandboxStatus).toHaveBeenCalledWith("n1"));

			const sw1 = q<HTMLElement>("[data-spawn-sandbox]", portalRoot)!;
			expect(sw1.getAttribute("aria-checked")).toBe("false");
			await act(async () => {
				resolveSandbox(makeSandboxStatus(true));
			});
			await waitFor(() => expect(sw1.getAttribute("aria-checked")).toBe("true"));
			expect(q("[data-spawn-sandbox-state]", portalRoot)?.textContent).toContain("On by node default");

			// Explicit override -> Off
			fireEvent.click(sw1);
			expect(sw1.getAttribute("aria-checked")).toBe("false");
			expect(q("[data-spawn-sandbox-state]", portalRoot)?.textContent).toContain("Off for this session (explicit)");

			fireEvent.click(q("[data-spawn-submit]", portalRoot)!);
			await waitFor(() => expect(spawnCalls).toHaveLength(1));
			expect(spawnCalls[0]).toMatchObject({
				profile: { kind: "coding", cwd: repoPath },
				projectId: "proj_b",
				sandbox: false,
			});
			await waitFor(() => expect(q("[data-agent-spawn-dialog]", portalRoot)).toBeNull());

			// 2. Switch to Unscoped (null), re-open via ⋯ with live sandboxDefault=false, toggle explicitly ON, and spawn.
			nodeSandboxStatus.mockResolvedValueOnce(makeSandboxStatus(false));
			fireEvent.click(selectTrigger);
			pickSelectOption(
				await waitFor(() => {
					const el = q(`[data-project-context-option='${UNSCOPED_PROJECT_VALUE}']`, portalRoot);
					if (!el) throw new Error("missing unscoped");
					return el;
				}),
			);
			await waitFor(() => expect(selectTrigger.textContent).toContain("Unscoped"));

			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			await waitFor(() => expect(q("[data-agent-spawn-dialog]", portalRoot)).not.toBeNull());
			await waitFor(() => expect(q("[data-spawn-sandbox-state]", portalRoot)?.textContent).toContain("Off by node default"));
			const sw2 = q<HTMLElement>("[data-spawn-sandbox]", portalRoot)!;
			expect(sw2.getAttribute("aria-checked")).toBe("false");
			fireEvent.click(sw2);
			expect(sw2.getAttribute("aria-checked")).toBe("true");

			fireEvent.click(q("[data-spawn-submit]", portalRoot)!);
			await waitFor(() => expect(spawnCalls).toHaveLength(2));
			expect(spawnCalls[1]).toMatchObject({
				profile: { kind: "coding", cwd: repoPath },
				projectId: null,
				sandbox: true,
			});
		} finally {
			portalRoot.remove();
		}
	});

	it("keeps custom path edits provisional until confirmed: Escape and outside-click preserve checkout, worktree isolation, and explicit Beta/Unscoped", async () => {
		const repoUrl = "https://github.com/acme/shared-core";
		const repoKey = `repo:${repoUrl}`;
		const repoPath = `${HOME}/shared-core`;
		const repo = gitCheckout("chk-remote", repoPath, { name: "shared-core", repository: repoUrl });
		const projA = makeProject("proj_a", "Project Alpha", [makeLink("proj_a", repoKey, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Project Beta", [makeLink("proj_b", repoKey)]);

		const submitted: DraftThreadSubmitParams[] = [];
		const spawnContexts: Array<OpenSpawnDialogContext | undefined> = [];
		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			render(
				<PortalContainer.Provider value={portalRoot}>
					<DraftThreadView
						nodeId="n1"
						nodeName="minhu-homelab"
						home={HOME}
						checkouts={[repo]}
						logicalProjects={[projA, projB]}
						onOpenSpawnDialog={(ctx) => spawnContexts.push(ctx)}
						providers={PROVIDERS}
						onSubmitDraft={async (params) => {
							submitted.push(params);
						}}
						compact
					/>
				</PortalContainer.Provider>,
			);

			// 1. Select explicit Project Beta + enable worktree isolation with branch feat/keep-me.
			const selectTrigger = q<HTMLButtonElement>("[data-project-context-select]")!;
			fireEvent.click(selectTrigger);
			pickSelectOption(
				await waitFor(() => {
					const el = q("[data-project-context-option='proj_b']", portalRoot);
					if (!el) throw new Error("missing proj_b");
					return el;
				}),
			);
			await waitFor(() => expect(selectTrigger.textContent).toContain("Project Beta"));

			const targetTrigger = q<HTMLButtonElement>("[data-draft-target-trigger]")!;
			fireEvent.click(targetTrigger);
			fireEvent.click(
				await waitFor(() => {
					const el = q("[data-draft-worktree-toggle]", portalRoot);
					if (!el) throw new Error("missing worktree toggle");
					return el;
				}),
			);
			const branchInput = q<HTMLInputElement>("[data-draft-branch-input]", portalRoot)!;
			fireEvent.change(branchInput, { target: { value: "feat/keep-me" } });

			// 2. Type a provisional custom path (without confirming) -> worktree toggle & Beta stay intact, then press Escape.
			fireEvent.click(
				await waitFor(() => {
					const el = q("[data-draft-custom-path-toggle]", portalRoot);
					if (!el) throw new Error("missing custom path toggle");
					return el;
				}),
			);
			const pathInput1 = q<HTMLInputElement>("[data-draft-custom-path-input]", portalRoot)!;
			fireEvent.change(pathInput1, { target: { value: "~/scratch/abandoned" } });
			expect(q("[data-draft-worktree-toggle]", portalRoot)).not.toBeNull();
			expect(q("[data-draft-custom-path-apply]", portalRoot)).not.toBeNull();
			expect(selectTrigger.textContent).toContain("Project Beta");
			expect(targetTrigger.textContent).toContain("shared-core");
			expect(targetTrigger.textContent).toContain("+feat/keep-me");

			fireEvent.keyDown(q("[data-draft-target-popover]", portalRoot)!, { key: "Escape" });
			await waitFor(() => expect(q("[data-draft-target-popover]", portalRoot)).toBeNull());

			// Committed target, worktree isolation, and explicit Project Beta are untouched!
			expect(targetTrigger.textContent).toContain("shared-core");
			expect(targetTrigger.textContent).toContain("+feat/keep-me");
			expect(selectTrigger.textContent).toContain("Project Beta");

			// 3. Re-open -> input reset to ~/shared-core; type provisional edit then dismiss via outside click!
			fireEvent.click(targetTrigger);
			fireEvent.click(
				await waitFor(() => {
					const el = q("[data-draft-custom-path-toggle]", portalRoot);
					if (!el) throw new Error("missing custom path toggle 2");
					return el;
				}),
			);
			const pathInput2 = await waitFor(() => {
				const el = q<HTMLInputElement>("[data-draft-custom-path-input]", portalRoot);
				if (!el) throw new Error("missing path input 2");
				return el;
			});
			expect(pathInput2.value).toBe("~/shared-core");
			fireEvent.change(pathInput2, { target: { value: "~/other/discarded" } });
			fireEvent.pointerDown(document.body);
			fireEvent.mouseDown(document.body);
			fireEvent.click(document.body);
			await waitFor(() => expect(q("[data-draft-target-popover]", portalRoot)).toBeNull());

			expect(targetTrigger.textContent).toContain("shared-core");
			expect(targetTrigger.textContent).toContain("+feat/keep-me");
			expect(selectTrigger.textContent).toContain("Project Beta");

			// Direct submit & More options still carry checkoutId, createWorktreeBranch, and explicit proj_b!
			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			expect(spawnContexts[0]).toMatchObject({ cwd: repoPath, projectId: "proj_b", projectLabel: "Project Beta", repoKey });

			const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]")!;
			fireEvent.change(textarea, { target: { value: "Keep Beta and worktree" } });
			fireEvent.click(q("[data-composer-send]")!);
			await waitFor(() => expect(submitted).toHaveLength(1));
			expect(submitted[0]).toMatchObject({
				cwd: repoPath,
				checkoutId: repo.id,
				createWorktreeBranch: "feat/keep-me",
				projectId: "proj_b",
			});

			// 4. Switch to explicit Unscoped (null), type provisional path, Escape -> explicit null & isolation preserved!
			fireEvent.click(selectTrigger);
			pickSelectOption(
				await waitFor(() => {
					const el = q(`[data-project-context-option='${UNSCOPED_PROJECT_VALUE}']`, portalRoot);
					if (!el) throw new Error("missing unscoped");
					return el;
				}),
			);
			await waitFor(() => expect(selectTrigger.textContent).toContain("Unscoped"));

			fireEvent.click(targetTrigger);
			fireEvent.click(
				await waitFor(() => {
					const el = q("[data-draft-custom-path-toggle]", portalRoot);
					if (!el) throw new Error("missing custom path toggle 3");
					return el;
				}),
			);
			const pathInput3 = await waitFor(() => {
				const el = q<HTMLInputElement>("[data-draft-custom-path-input]", portalRoot);
				if (!el) throw new Error("missing path input 3");
				return el;
			});
			fireEvent.change(pathInput3, { target: { value: "~/scratch/ignored" } });
			fireEvent.keyDown(q("[data-draft-target-popover]", portalRoot)!, { key: "Escape" });
			await waitFor(() => expect(q("[data-draft-target-popover]", portalRoot)).toBeNull());

			expect(selectTrigger.textContent).toContain("Unscoped");
			expect(targetTrigger.textContent).toContain("+feat/keep-me");
			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			expect(spawnContexts[1]).toMatchObject({ cwd: repoPath, projectId: null, projectLabel: "Unscoped", repoKey });
		} finally {
			portalRoot.remove();
		}
	});

	it("confirming an unchanged checkout path with trailing slash(es) preserves checkout match, worktree isolation, and explicit Beta/Unscoped", async () => {
		const repoUrl = "https://github.com/acme/shared-core";
		const repoKey = `repo:${repoUrl}`;
		const repoPath = `${HOME}/shared-core`;
		const repo = gitCheckout("chk-remote", repoPath, { name: "shared-core", repository: repoUrl });
		const projA = makeProject("proj_a", "Project Alpha", [makeLink("proj_a", repoKey, { isLegacyDefault: true })]);
		const projB = makeProject("proj_b", "Project Beta", [makeLink("proj_b", repoKey)]);

		const submitted: DraftThreadSubmitParams[] = [];
		const spawnContexts: Array<OpenSpawnDialogContext | undefined> = [];
		const portalRoot = document.createElement("div");
		document.body.appendChild(portalRoot);

		try {
			render(
				<PortalContainer.Provider value={portalRoot}>
					<DraftThreadView
						nodeId="n1"
						nodeName="minhu-homelab"
						home={HOME}
						checkouts={[repo]}
						logicalProjects={[projA, projB]}
						onOpenSpawnDialog={(ctx) => spawnContexts.push(ctx)}
						providers={PROVIDERS}
						onSubmitDraft={async (params) => {
							submitted.push(params);
						}}
						compact
					/>
				</PortalContainer.Provider>,
			);

			// Choose explicit Project Beta + enable worktree isolation.
			const selectTrigger = q<HTMLButtonElement>("[data-project-context-select]")!;
			fireEvent.click(selectTrigger);
			pickSelectOption(
				await waitFor(() => {
					const el = q("[data-project-context-option='proj_b']", portalRoot);
					if (!el) throw new Error("missing proj_b");
					return el;
				}),
			);
			await waitFor(() => expect(selectTrigger.textContent).toContain("Project Beta"));

			const targetTrigger = q<HTMLButtonElement>("[data-draft-target-trigger]")!;
			fireEvent.click(targetTrigger);
			fireEvent.click(
				await waitFor(() => {
					const el = q("[data-draft-worktree-toggle]", portalRoot);
					if (!el) throw new Error("missing worktree toggle");
					return el;
				}),
			);
			fireEvent.change(q<HTMLInputElement>("[data-draft-branch-input]", portalRoot)!, { target: { value: "feat/slash-safe" } });

			// Append trailing slash to checkout path and confirm via Enter.
			fireEvent.click(
				await waitFor(() => {
					const el = q("[data-draft-custom-path-toggle]", portalRoot);
					if (!el) throw new Error("missing custom path toggle slash 1");
					return el;
				}),
			);
			const pathInput1 = q<HTMLInputElement>("[data-draft-custom-path-input]", portalRoot)!;
			fireEvent.change(pathInput1, { target: { value: "~/shared-core/" } });
			fireEvent.keyDown(pathInput1, { key: "Enter" });
			await waitFor(() => expect(q("[data-draft-target-popover]", portalRoot)).toBeNull());

			expect(targetTrigger.textContent).toContain("shared-core");
			expect(targetTrigger.textContent).toContain("+feat/slash-safe");
			expect(selectTrigger.textContent).toContain("Project Beta");

			const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]")!;
			fireEvent.change(textarea, { target: { value: "Run with trailing slash" } });
			fireEvent.click(q("[data-composer-send]")!);
			await waitFor(() => expect(submitted).toHaveLength(1));
			expect(submitted[0]).toMatchObject({
				cwd: repoPath,
				checkoutId: repo.id,
				createWorktreeBranch: "feat/slash-safe",
				projectId: "proj_b",
			});

			// Switch to explicit Unscoped (null), confirm absolute path with multiple trailing slashes via Apply button.
			fireEvent.click(selectTrigger);
			pickSelectOption(
				await waitFor(() => {
					const el = q(`[data-project-context-option='${UNSCOPED_PROJECT_VALUE}']`, portalRoot);
					if (!el) throw new Error("missing unscoped");
					return el;
				}),
			);
			await waitFor(() => expect(selectTrigger.textContent).toContain("Unscoped"));

			fireEvent.click(targetTrigger);
			fireEvent.click(
				await waitFor(() => {
					const el = q("[data-draft-custom-path-toggle]", portalRoot);
					if (!el) throw new Error("missing custom path toggle slash 2");
					return el;
				}),
			);
			const pathInput2 = await waitFor(() => {
				const el = q<HTMLInputElement>("[data-draft-custom-path-input]", portalRoot);
				if (!el) throw new Error("missing path input 2");
				return el;
			});
			fireEvent.change(pathInput2, { target: { value: `${repoPath}///` } });
			fireEvent.click(q("[data-draft-custom-path-apply]", portalRoot)!);
			await waitFor(() => expect(q("[data-draft-target-popover]", portalRoot)).toBeNull());

			expect(targetTrigger.textContent).toContain("+feat/slash-safe");
			expect(selectTrigger.textContent).toContain("Unscoped");
			fireEvent.click(q("[data-draft-open-spawn-dialog]")!);
			expect(spawnContexts[0]).toMatchObject({ cwd: repoPath, projectId: null, projectLabel: "Unscoped", repoKey });

			fireEvent.change(textarea, { target: { value: "Run unscoped with slashes" } });
			fireEvent.click(q("[data-composer-send]")!);
			await waitFor(() => expect(submitted).toHaveLength(2));
			expect(submitted[1]).toMatchObject({
				cwd: repoPath,
				checkoutId: repo.id,
				createWorktreeBranch: "feat/slash-safe",
				projectId: null,
			});
		} finally {
			portalRoot.remove();
		}
	});
});
