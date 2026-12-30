/**
 * M:N `Repo ↔ Project` Management Dialog (`DOMAIN.md` §1–§3, `RFC-016` §6.2).
 *
 * Built strictly on `apps/web/src/components/ui-shadcn/{dialog,button,input,select}`:
 * - Supports zero-repo (pure docs/knowledge) Projects and multi-repo Projects.
 * - Allows linking the same canonical `repo:` or `local:<nodeId>:<16hex>` key to 2+ Projects.
 * - Explicitly rejects legacy Deck keys (`local:<name>@node:<id>`) inline with `role="alert"`.
 */
import { useEffect, useId, useMemo, useState } from "react";
import { Icon, uiIcon } from "../../components/icons";
import { Button } from "../../components/ui-shadcn/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from "../../components/ui-shadcn/dialog";
import { Input } from "../../components/ui-shadcn/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "../../components/ui-shadcn/select";
import { apiErrorCode } from "../../lib/api";
import type { LogicalProject } from "../../lib/types";
import { validProjectName } from "../workspace-projects";
import {
	activeProjectRepos,
	formatRepoKeyLabel,
	isCanonicalRepoKey,
	isLegacyDeckKey,
	normalizeCanonicalRepoKey,
	projectDisplayName,
	sortLogicalProjects,
} from "./projectContext";
import { errorMessage } from "./threadCanvasHooks";

export interface KnownRepoOption {
	repoKey: string;
	label?: string;
}

export interface ProjectManagerDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	projects: readonly LogicalProject[];
	/** Canonical repository keys discovered from connected nodes' checkouts. */
	knownRepos?: readonly KnownRepoOption[];
	onCreateProject: (input: { name: string; repos?: string[] }) => Promise<unknown>;
	onUpdateProject: (
		id: string,
		patch: { name?: string | null; collapsed?: boolean; published?: boolean },
	) => Promise<unknown>;
	onDeleteProject: (id: string) => Promise<unknown>;
	onLinkRepo: (projectId: string, repoKey: string) => Promise<unknown>;
	onUnlinkRepo: (projectId: string, repoKey: string) => Promise<unknown>;
}

const PROJECT_API_ERRORS: Readonly<Record<string, string>> = {
	invalid_project: "Project name cannot contain slashes, control characters, “.”, or “..”.",
	invalid_key:
		"Repository key must be a canonical repo:https://... or local:<nodeId>:<16-hex> key. Legacy Deck keys (local:<name>@node:<id>) are not allowed.",
	too_many_repos: "A project can link at most 64 repositories.",
	legacy_default_conflict: "Another project is already the legacy default for this repository.",
	not_found: "Project was not found. Refresh and try again.",
};

function formatProjectApiError(cause: unknown): string {
	const code = apiErrorCode(cause);
	if (code && PROJECT_API_ERRORS[code]) return PROJECT_API_ERRORS[code]!;
	return errorMessage(cause);
}

function validateAndNormalizeRepoKey(raw: string): { ok: true; key: string } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (!trimmed) {
		return { ok: false, error: "Enter a canonical repository key (e.g. repo:https://github.com/org/repo)." };
	}
	if (isLegacyDeckKey(trimmed)) {
		return {
			ok: false,
			error:
				"Legacy Deck keys (local:<name>@node:<id>) are not allowed. Use a canonical repo:https://... or local:<nodeId>:<16-hex> key.",
		};
	}
	const canonical = normalizeCanonicalRepoKey(trimmed);
	if (!canonical || !isCanonicalRepoKey(canonical)) {
		return {
			ok: false,
			error: "Repository key must be a canonical repo:https://... or local:<nodeId>:<16-hex> key.",
		};
	}
	return { ok: true, key: canonical };
}

function repoCountSummary(count: number): string {
	if (count === 0) return "0 repos · Docs / knowledge";
	if (count === 1) return "1 repo";
	return `${count} repos`;
}

export function ProjectManagerDialog({
	open,
	onOpenChange,
	projects,
	knownRepos = [],
	onCreateProject,
	onUpdateProject,
	onDeleteProject,
	onLinkRepo,
	onUnlinkRepo,
}: ProjectManagerDialogProps) {
	const createNameId = useId();
	const createRepoId = useId();

	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// Create form state
	const [newName, setNewName] = useState("");
	const [newRepos, setNewRepos] = useState<string[]>([]);
	const [newRepoInput, setNewRepoInput] = useState("");
	const [newKnownPick, setNewKnownPick] = useState<string | null>(null);

	// Per-row active inline actions
	const [renamingId, setRenamingId] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [deletingId, setDeletingId] = useState<string | null>(null);
	const [linkingId, setLinkingId] = useState<string | null>(null);
	const [linkInput, setLinkInput] = useState("");
	const [linkKnownPick, setLinkKnownPick] = useState<string | null>(null);

	useEffect(() => {
		if (!open) {
			setError(null);
			setRenamingId(null);
			setDeletingId(null);
			setLinkingId(null);
			setLinkInput("");
			setLinkKnownPick(null);
		}
	}, [open]);

	const sortedProjects = useMemo(() => sortLogicalProjects(projects), [projects]);

	// Keep only canonical repo keys in the known-repo picker; never expose legacy Deck keys.
	const canonicalKnownRepos = useMemo(() => {
		const seen = new Set<string>();
		const out: Array<{ repoKey: string; label: string }> = [];
		for (const item of knownRepos) {
			const canonical = normalizeCanonicalRepoKey(item.repoKey);
			if (!canonical || seen.has(canonical)) continue;
			seen.add(canonical);
			out.push({ repoKey: canonical, label: item.label?.trim() || formatRepoKeyLabel(canonical) });
		}
		return out.sort((a, b) => a.label.localeCompare(b.label, "en", { sensitivity: "base" }));
	}, [knownRepos]);

	const knownLabelByKey = useMemo(
		() => new Map(canonicalKnownRepos.map((opt) => [opt.repoKey, opt.label])),
		[canonicalKnownRepos],
	);
	const repoLabelOf = (repoKey: string) => knownLabelByKey.get(repoKey) ?? formatRepoKeyLabel(repoKey);

	const availableForCreate = useMemo(
		() => canonicalKnownRepos.filter((opt) => !newRepos.includes(opt.repoKey)),
		[canonicalKnownRepos, newRepos],
	);

	const createSelectItems = useMemo(() => {
		const map: Record<string, string> = {};
		for (const opt of availableForCreate) map[opt.repoKey] = opt.label;
		return map;
	}, [availableForCreate]);

	const runBusy = async (task: () => Promise<void>) => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await task();
		} catch (cause) {
			setError(formatProjectApiError(cause));
		} finally {
			setBusy(false);
		}
	};

	const addPendingCreateRepo = (raw: string): boolean => {
		const parsed = validateAndNormalizeRepoKey(raw);
		if (!parsed.ok) {
			setError(parsed.error);
			return false;
		}
		if (newRepos.includes(parsed.key)) {
			setError("That repository is already in the list.");
			return false;
		}
		setError(null);
		setNewRepos((cur) => [...cur, parsed.key]);
		setNewRepoInput("");
		setNewKnownPick(null);
		return true;
	};

	const handleCreateSubmit = () => {
		const trimmedName = newName.trim();
		if (!trimmedName || !validProjectName(trimmedName)) {
			setError("Enter a valid project name (no slashes, control characters, “.”, or “..”).");
			return;
		}
		let reposToCreate = newRepos;
		if (newRepoInput.trim()) {
			const parsed = validateAndNormalizeRepoKey(newRepoInput);
			if (!parsed.ok) {
				setError(parsed.error);
				return;
			}
			if (!reposToCreate.includes(parsed.key)) {
				reposToCreate = [...reposToCreate, parsed.key];
			}
		}
		void runBusy(async () => {
			await onCreateProject({
				name: trimmedName,
				...(reposToCreate.length > 0 ? { repos: reposToCreate } : {}),
			});
			setNewName("");
			setNewRepos([]);
			setNewRepoInput("");
			setNewKnownPick(null);
		});
	};

	const handleRenameSubmit = (projectId: string) => {
		const trimmed = renameDraft.trim();
		if (!trimmed || !validProjectName(trimmed)) {
			setError("Enter a valid project name (no slashes, control characters, “.”, or “..”).");
			return;
		}
		void runBusy(async () => {
			await onUpdateProject(projectId, { name: trimmed });
			setRenamingId(null);
			setRenameDraft("");
		});
	};

	const handleDeleteConfirm = (projectId: string) => {
		void runBusy(async () => {
			await onDeleteProject(projectId);
			setDeletingId(null);
		});
	};

	const handleLinkSubmit = (project: LogicalProject) => {
		const raw = linkInput.trim() || linkKnownPick?.trim() || "";
		const parsed = validateAndNormalizeRepoKey(raw);
		if (!parsed.ok) {
			setError(parsed.error);
			return;
		}
		const alreadyLinked = activeProjectRepos(project).some((link) => link.repoKey === parsed.key);
		if (alreadyLinked) {
			setError("That repository is already linked to this project.");
			return;
		}
		void runBusy(async () => {
			await onLinkRepo(project.id, parsed.key);
			setLinkInput("");
			setLinkKnownPick(null);
			setLinkingId(null);
		});
	};

	const handleUnlink = (projectId: string, repoKey: string) => {
		void runBusy(async () => {
			await onUnlinkRepo(projectId, repoKey);
		});
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(nextOpen) => {
				if (!nextOpen && busy) return;
				onOpenChange(nextOpen);
			}}
		>
			<DialogContent
				className="flex max-h-[82vh] max-w-[560px] flex-col"
				data-dialog="project-manager"
			>
				<DialogTitle>Projects</DialogTitle>
				<DialogDescription>
					Organize logical Projects across repositories, or create zero-repo Projects for documents and knowledge. A repository can belong to multiple Projects.
				</DialogDescription>

				<div className="mt-4 min-h-0 flex-1 space-y-4 overflow-y-auto pr-0.5">
					{error && (
						<p role="alert" data-project-manager-error="" className="rounded-sm bg-red-soft px-2.5 py-1.5 text-meta text-red">
							{error}
						</p>
					)}

					<form
						className="space-y-2.5"
						data-project-create-form=""
						onSubmit={(event) => {
							event.preventDefault();
							handleCreateSubmit();
						}}
					>
						<div className="flex items-end gap-2">
							<div className="min-w-0 flex-1">
								<label htmlFor={createNameId} className="block text-ui font-medium text-ink">
									New project
								</label>
								<Input
									id={createNameId}
									value={newName}
									onChange={(event) => {
										setNewName(event.target.value);
										if (error) setError(null);
									}}
									placeholder="Platform core, Product docs…"
									disabled={busy}
									autoFocus
									className="mt-1 font-sans"
									data-project-create-name=""
								/>
							</div>
							<Button
								type="submit"
								variant="default"
								size="default"
								disabled={busy || !newName.trim()}
								data-project-create-submit=""
							>
								{busy ? "Saving…" : "Create project"}
							</Button>
						</div>

						<div className="space-y-1.5">
							<label htmlFor={createRepoId} className="block text-meta text-muted">
								Initial repositories <span className="text-subtle">(optional — leave empty for a docs/knowledge project)</span>
							</label>
							<div className="flex flex-wrap items-center gap-1.5">
								{availableForCreate.length > 0 && (
									<Select
										items={createSelectItems}
										value={newKnownPick}
										disabled={busy}
										onValueChange={(picked) => {
											if (!picked) return;
											addPendingCreateRepo(String(picked));
										}}
									>
										<SelectTrigger
											aria-label="Add known repository"
											className="w-auto min-w-[170px] max-w-[230px]"
											data-project-create-known-select=""
										>
											<SelectValue placeholder="Add checkout repo…" />
										</SelectTrigger>
										<SelectContent>
											{availableForCreate.map((opt) => (
												<SelectItem key={opt.repoKey} value={opt.repoKey}>
													{opt.label}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								)}
								<Input
									id={createRepoId}
									value={newRepoInput}
									onChange={(event) => {
										setNewRepoInput(event.target.value);
										if (error) setError(null);
									}}
									placeholder="repo:https://github.com/org/repo"
									disabled={busy}
									className="min-w-[190px] flex-1"
									data-project-create-repo-input=""
								/>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={busy || !newRepoInput.trim()}
									onClick={() => addPendingCreateRepo(newRepoInput)}
									data-project-create-add-repo=""
								>
									Add repo
								</Button>
							</div>
							{newRepos.length > 0 && (
								<div className="flex flex-wrap items-center gap-1.5 pt-0.5" data-project-create-pending-repos="">
									{newRepos.map((repoKey) => (
										<span
											key={repoKey}
											title={repoKey}
											className="inline-flex h-6 items-center gap-1 rounded-xs bg-soft px-2 text-meta text-ink"
										>
											<span className="max-w-[220px] truncate">{repoLabelOf(repoKey)}</span>
											<button
												type="button"
												disabled={busy}
												aria-label={`Remove ${repoLabelOf(repoKey)}`}
												onClick={() => setNewRepos((cur) => cur.filter((item) => item !== repoKey))}
												className="inline-flex items-center text-muted hover:text-ink"
											>
												<Icon name="close" {...uiIcon(14)} />
											</button>
										</span>
									))}
								</div>
							)}
						</div>
					</form>

					<div className="border-t border-line pt-3">
						{sortedProjects.length === 0 ? (
							<p className="py-4 text-center text-ui text-muted" data-project-empty="">
								No projects yet. Create one above to group repositories, documents, and memory.
							</p>
						) : (
							<ul className="divide-y divide-line" data-project-list="">
								{sortedProjects.map((project) => {
									const displayName = projectDisplayName(project);
									const activeRepos = activeProjectRepos(project);
									const linkedKeys = new Set(activeRepos.map((link) => link.repoKey));
									const linkableKnown = canonicalKnownRepos.filter((opt) => !linkedKeys.has(opt.repoKey));
									const linkSelectItems: Record<string, string> = {};
									for (const opt of linkableKnown) linkSelectItems[opt.repoKey] = opt.label;

									const isRenaming = renamingId === project.id;
									const isDeleting = deletingId === project.id;
									const isLinking = linkingId === project.id;

									return (
										<li key={project.id} className="space-y-2 py-3 first:pt-1 last:pb-1" data-project-row={project.id}>
											<div className="flex flex-wrap items-center justify-between gap-2">
												<div className="flex min-w-0 items-center gap-2">
													<Icon name="tokens" {...uiIcon(14)} className="shrink-0 text-muted" />
													<span className="min-w-0 truncate text-ui font-medium text-ink" data-project-name={project.id}>
														{displayName}
													</span>
													<span
														className="inline-flex h-6 shrink-0 items-center rounded-xs bg-soft px-1.5 text-meta text-muted"
														data-project-repo-count={project.id}
													>
														{repoCountSummary(activeRepos.length)}
													</span>
												</div>
												<div className="flex shrink-0 items-center gap-1">
													<Button
														type="button"
														variant="ghost"
														size="sm"
														disabled={busy}
														onClick={() => {
															setError(null);
															setRenamingId(null);
															setDeletingId(null);
															setLinkingId(isLinking ? null : project.id);
															setLinkInput("");
															setLinkKnownPick(null);
														}}
														data-project-link-toggle={project.id}
													>
														Link repo
													</Button>
													<Button
														type="button"
														variant="ghost"
														size="sm"
														disabled={busy}
														onClick={() => {
															setError(null);
															setLinkingId(null);
															setDeletingId(null);
															setRenamingId(isRenaming ? null : project.id);
															setRenameDraft(project.name ?? displayName);
														}}
														data-project-rename-toggle={project.id}
													>
														Rename
													</Button>
													<Button
														type="button"
														variant="ghost"
														size="sm"
														disabled={busy}
														onClick={() => {
															setError(null);
															setLinkingId(null);
															setRenamingId(null);
															setDeletingId(isDeleting ? null : project.id);
														}}
														data-project-delete-toggle={project.id}
													>
														Delete
													</Button>
												</div>
											</div>

											{activeRepos.length > 0 && (
												<div className="flex flex-wrap items-center gap-1.5" data-project-repos={project.id}>
													{activeRepos.map((link) => {
														const repoLabel = repoLabelOf(link.repoKey);
														return (
															<span
																key={link.repoKey}
																title={link.repoKey}
																data-project-repo-item={link.repoKey}
																className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-xs bg-soft px-2 text-meta text-ink"
															>
																<Icon
																	name={link.repoKey.startsWith("repo:") ? "branch" : "folder"}
																	{...uiIcon(14)}
																	className="shrink-0 text-muted"
																/>
																<span className="max-w-[240px] truncate">{repoLabel}</span>
																{link.isLegacyDefault && (
																	<span className="text-meta text-subtle">Default</span>
																)}
																<button
																	type="button"
																	disabled={busy}
																	aria-label={`Unlink ${repoLabel} from ${displayName}`}
																	title={`Unlink ${repoLabel}`}
																	onClick={() => handleUnlink(project.id, link.repoKey)}
																	data-project-unlink-repo={link.repoKey}
																	className="inline-flex items-center text-muted hover:text-red disabled:opacity-45"
																>
																	<Icon name="close" {...uiIcon(14)} />
																</button>
															</span>
														);
													})}
												</div>
											)}

											{isRenaming && (
												<form
													className="flex items-center gap-1.5"
													data-project-rename-form={project.id}
													onSubmit={(event) => {
														event.preventDefault();
														handleRenameSubmit(project.id);
													}}
												>
													<Input
														aria-label={`Rename ${displayName}`}
														value={renameDraft}
														onChange={(event) => {
															setRenameDraft(event.target.value);
															if (error) setError(null);
														}}
														disabled={busy}
														autoFocus
														className="flex-1 font-sans"
														data-project-rename-input={project.id}
													/>
													<Button
														type="submit"
														variant="outline"
														size="sm"
														disabled={busy || !renameDraft.trim()}
														data-project-rename-submit={project.id}
													>
														Save
													</Button>
													<Button
														type="button"
														variant="ghost"
														size="sm"
														disabled={busy}
														onClick={() => setRenamingId(null)}
													>
														Cancel
													</Button>
												</form>
											)}

											{isLinking && (
												<form
													className="flex flex-wrap items-center gap-1.5"
													data-project-link-form={project.id}
													onSubmit={(event) => {
														event.preventDefault();
														handleLinkSubmit(project);
													}}
												>
													{linkableKnown.length > 0 && (
														<Select
															items={linkSelectItems}
															value={linkKnownPick}
															disabled={busy}
															onValueChange={(picked) => {
																setLinkKnownPick(picked ? String(picked) : null);
																if (picked) setLinkInput(String(picked));
																if (error) setError(null);
															}}
														>
															<SelectTrigger
																aria-label={`Choose known repository to link to ${displayName}`}
																className="w-auto min-w-[160px] max-w-[220px]"
																data-project-link-select={project.id}
															>
																<SelectValue placeholder="Choose checkout repo…" />
															</SelectTrigger>
															<SelectContent>
																{linkableKnown.map((opt) => (
																	<SelectItem key={opt.repoKey} value={opt.repoKey}>
																		{opt.label}
																	</SelectItem>
																))}
															</SelectContent>
														</Select>
													)}
													<Input
														aria-label={`Canonical repository key to link to ${displayName}`}
														value={linkInput}
														onChange={(event) => {
															setLinkInput(event.target.value);
															if (error) setError(null);
														}}
														placeholder="repo:https://github.com/org/repo"
														disabled={busy}
														autoFocus={linkableKnown.length === 0}
														className="min-w-[180px] flex-1"
														data-project-link-input={project.id}
													/>
													<Button
														type="submit"
														variant="outline"
														size="sm"
														disabled={busy || (!linkInput.trim() && !linkKnownPick)}
														data-project-link-submit={project.id}
													>
														Link
													</Button>
													<Button
														type="button"
														variant="ghost"
														size="sm"
														disabled={busy}
														onClick={() => setLinkingId(null)}
													>
														Cancel
													</Button>
												</form>
											)}

											{isDeleting && (
												<div
													className="flex flex-wrap items-center justify-between gap-2 rounded-sm bg-soft px-2.5 py-2"
													data-project-delete-confirm-bar={project.id}
												>
													<p className="min-w-0 flex-1 text-meta text-muted">
														Delete {displayName}? Repositories and checkouts stay on disk; linked sessions become unscoped.
													</p>
													<div className="flex shrink-0 items-center gap-1.5">
														<Button
															type="button"
															variant="outline"
															size="sm"
															autoFocus
															disabled={busy}
															onClick={() => setDeletingId(null)}
															data-project-delete-cancel={project.id}
														>
															Cancel
														</Button>
														<Button
															type="button"
															variant="destructive"
															size="sm"
															disabled={busy}
															onClick={() => handleDeleteConfirm(project.id)}
															data-project-delete-confirm={project.id}
														>
															Delete project
														</Button>
													</div>
												</div>
											)}
										</li>
									);
								})}
							</ul>
						)}
					</div>
				</div>

				<DialogFooter>
					<Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
						Close
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
