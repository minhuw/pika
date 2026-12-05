import { useId, useRef, useState, type FormEvent } from "react";
import { Segmented } from "../components/ui";
import { Button } from "../components/ui-shadcn/button";
import { Checkbox } from "../components/ui-shadcn/checkbox";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../components/ui-shadcn/dialog";
import { Input } from "../components/ui-shadcn/input";
import { FolderPathField, formatDisplayPath, type FolderQuickRoot } from "./chrome/FolderPathField";
import { isCloneUrl, type Requests } from "./contract";
import { expandHome } from "./files";

export interface CloneCheckoutDialogProps {
	nodeName: string;
	home: string;
	defaultDir?: string;
	listFolders?: (dir: string) => Promise<string[]>;
	quickRoots?: readonly FolderQuickRoot[];
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	onClone: (params: Requests["checkout.clone"]) => Promise<void>;
	onCreate: (params: Requests["checkout.create"]) => Promise<void>;
	onCancel: () => void;
}

const MODES = [
	["clone", "Clone Repository"],
	["create", "Create Folder"],
] as const;

type Mode = (typeof MODES)[number][0];

/**
 * Extract a safe repository folder name from a valid clone URL (`https://`, `ssh://`, or SCP-style).
 * Returns `undefined` for invalid URLs or unsafe segment names (`.`, `..`, leading `-`, separators, control chars).
 */
export function repoNameFromUrl(rawUrl: string): string | undefined {
	const trimmed = rawUrl.trim();
	if (!trimmed || !isCloneUrl(trimmed)) return undefined;
	const lower = trimmed.toLowerCase();
	let pathPart = "";
	if (lower.startsWith("https://") || lower.startsWith("ssh://")) {
		try {
			pathPart = new URL(trimmed).pathname;
		} catch {
			return undefined;
		}
	} else {
		const colon = trimmed.indexOf(":");
		if (colon < 0) return undefined;
		pathPart = trimmed.slice(colon + 1);
	}
	const clean = pathPart.replace(/\/+$/, "");
	if (!clean) return undefined;
	const segment = clean.slice(clean.lastIndexOf("/") + 1).replace(/\.git$/i, "");
	if (
		!segment ||
		segment === "." ||
		segment === ".." ||
		segment.startsWith("-") ||
		segment.length > 128 ||
		/[/\\:\s\u0000-\u001f\u007f]/.test(segment)
	) {
		return undefined;
	}
	return segment;
}

function joinDisplayPath(parent: string, child: string): string {
	const cleanParent = parent === "/" ? "" : parent.replace(/\/+$/, "");
	return `${cleanParent}/${child}`;
}

function initialTargetBase(defaultDir: string | undefined, home: string): string {
	if (defaultDir?.trim()) return formatDisplayPath(defaultDir, home) || defaultDir.trim();
	return home && home !== "/" ? "~/code" : "/";
}

/**
 * RFC-004 §3.3.3 hardened Clone / Create Repository dialog (`checkout.clone` & `checkout.create`).
 * Validates clone URLs against `isCloneUrl` (rejects embedded userinfo, leading `-`, `ext::`, `file://`).
 */
export function CloneCheckoutDialog({
	nodeName,
	home,
	defaultDir,
	listFolders,
	quickRoots,
	onPickNative,
	onClone,
	onCreate,
	onCancel,
}: CloneCheckoutDialogProps) {
	const initialBase = initialTargetBase(defaultDir, home);
	const [mode, setMode] = useState<Mode>("clone");
	const [url, setUrl] = useState("");
	const [targetPath, setTargetPath] = useState(initialBase);
	const [branch, setBranch] = useState("");
	const [name, setName] = useState("");
	const [initGit, setInitGit] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// Track whether the user manually typed Target path so URL changes never overwrite manual edits.
	const baseParentRef = useRef(initialBase);
	const manualPathEditRef = useRef(false);

	const urlId = useId();
	const pathId = useId();
	const branchId = useId();
	const nameId = useId();
	const initGitId = useId();

	const handleUrlChange = (nextUrl: string) => {
		setUrl(nextUrl);
		setError(null);
		const canAutoDerive = !manualPathEditRef.current || (targetPath.length > 1 && targetPath.endsWith("/"));
		if (!canAutoDerive) return;
		if (targetPath.length > 1 && targetPath.endsWith("/")) {
			const trimmedBase = targetPath.replace(/\/+$/, "");
			if (!trimmedBase) return;
			baseParentRef.current = trimmedBase;
		}
		const repo = repoNameFromUrl(nextUrl);
		if (repo) {
			manualPathEditRef.current = false;
			setTargetPath(joinDisplayPath(baseParentRef.current, repo));
		} else if (!manualPathEditRef.current) {
			setTargetPath(baseParentRef.current);
		}
	};

	const handleTargetPathChange = (nextPath: string) => {
		setTargetPath(nextPath);
		manualPathEditRef.current = true;
		setError(null);
	};

	const handleBrowseSelect = (selectedAbsPath: string) => {
		const pickedDisplay = formatDisplayPath(selectedAbsPath, home) || selectedAbsPath;
		setError(null);
		if (mode === "clone") {
			const repo = repoNameFromUrl(url);
			if (repo) {
				const alreadyHasRepo = pickedDisplay === repo || pickedDisplay.endsWith(`/${repo}`);
				if (alreadyHasRepo) {
					manualPathEditRef.current = true;
					setTargetPath(pickedDisplay);
				} else {
					baseParentRef.current = pickedDisplay;
					manualPathEditRef.current = false;
					setTargetPath(joinDisplayPath(pickedDisplay, repo));
				}
				return;
			}
			baseParentRef.current = pickedDisplay;
			manualPathEditRef.current = false;
			setTargetPath(pickedDisplay);
			return;
		}
		baseParentRef.current = pickedDisplay;
		manualPathEditRef.current = true;
		setTargetPath(pickedDisplay);
	};

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const expanded = expandHome(targetPath.trim(), home);
		if (!expanded || expanded === "/") {
			setError("Target path must be an absolute directory path (or start with ~).");
			return;
		}
		const cleanPath = expanded.replace(/\/+$/, "");

		if (mode === "clone") {
			const cleanUrl = url.trim();
			if (!isCloneUrl(cleanUrl)) {
				setError(
					"Invalid clone URL. Use https://, ssh://, or SCP-style host:path without embedded credentials, leading '-', file://, or ext::.",
				);
				return;
			}
			const cleanBranch = branch.trim();
			if (cleanBranch.startsWith("-")) {
				setError("Branch name cannot start with '-'.");
				return;
			}
			setBusy(true);
			setError(null);
			try {
				await onClone({
					url: cleanUrl,
					targetPath: cleanPath,
					...(cleanBranch ? { branch: cleanBranch } : {}),
				});
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
				setBusy(false);
			}
			return;
		}

		setBusy(true);
		setError(null);
		try {
			await onCreate({
				targetPath: cleanPath,
				...(name.trim() ? { name: name.trim() } : {}),
				initGit,
			});
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
			<DialogContent className="max-w-[480px]" data-clone-checkout-dialog="">
				<DialogTitle>{mode === "clone" ? `Clone a repository on ${nodeName}` : `Create a folder on ${nodeName}`}</DialogTitle>
				<DialogDescription>
					{mode === "clone"
						? `Clone a git repository directly onto ${nodeName}.`
						: `Create a new project folder on ${nodeName}.`}
				</DialogDescription>
				<div className="mt-3">
					<Segmented
						label="Repository creation mode"
						value={mode}
						options={MODES}
						onChange={(next) => {
							setMode(next);
							setError(null);
						}}
					/>
				</div>
				<form onSubmit={(event) => void submit(event)} className="mt-3 space-y-3">
					{mode === "clone" && (
						<div>
							<label htmlFor={urlId} className="block text-[12px] font-medium text-muted">
								Repository URL
							</label>
							<Input
								id={urlId}
								value={url}
								onChange={(e) => handleUrlChange(e.target.value)}
								placeholder="https://github.com/org/repo.git or git@github.com:org/repo.git"
								disabled={busy}
								autoFocus
								className="mt-1 font-mono text-[12px]"
								data-clone-url=""
							/>
						</div>
					)}
					<div>
						<label htmlFor={pathId} className="block text-[12px] font-medium text-muted">
							Target path
						</label>
						<FolderPathField
							id={pathId}
							className="mt-1"
							value={targetPath}
							onChange={handleTargetPathChange}
							onBrowseSelect={handleBrowseSelect}
							home={home}
							nodeName={nodeName}
							{...(listFolders ? { listFolders } : {})}
							{...(quickRoots ? { quickRoots } : {})}
							{...(onPickNative ? { onPickNative } : {})}
							placeholder={mode === "clone" ? "~/code/my-project" : "~/code/new-project"}
							disabled={busy}
							invalid={Boolean(error)}
							browseTitle={mode === "clone" ? `Choose parent folder on ${nodeName}` : `Choose folder on ${nodeName}`}
							browseConfirmLabel="Select Folder"
							inputProps={{ "data-clone-target-path": "" }}
						/>
					</div>
					{mode === "clone" ? (
						<div>
							<label htmlFor={branchId} className="block text-[12px] font-medium text-muted">
								Branch <span className="font-normal text-subtle">(optional)</span>
							</label>
							<Input
								id={branchId}
								value={branch}
								onChange={(e) => {
									setBranch(e.target.value);
									if (error) setError(null);
								}}
								placeholder="main"
								disabled={busy}
								className="mt-1 font-mono text-[12px]"
								data-clone-branch=""
							/>
						</div>
					) : (
						<>
							<div>
								<label htmlFor={nameId} className="block text-[12px] font-medium text-muted">
									Display name <span className="font-normal text-subtle">(optional)</span>
								</label>
								<Input
									id={nameId}
									value={name}
									onChange={(e) => {
										setName(e.target.value);
										if (error) setError(null);
									}}
									placeholder="My Project"
									disabled={busy}
									className="mt-1"
									data-create-name=""
								/>
							</div>
							<label htmlFor={initGitId} className="flex w-fit cursor-pointer items-center gap-2 text-[13px] text-ink">
								<Checkbox id={initGitId} checked={initGit} onCheckedChange={setInitGit} disabled={busy} data-create-init-git="" />
								<span>
									Initialize git repository (<code className="code-chip">git init</code>)
								</span>
							</label>
						</>
					)}
					{error && (
						<p role="alert" className="text-[13px] text-red" data-clone-error="">
							{error}
						</p>
					)}
					<DialogFooter>
						<DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>Cancel</DialogClose>
						<Button type="submit" disabled={busy} data-clone-submit="">
							{busy ? (mode === "clone" ? "Cloning…" : "Creating…") : mode === "clone" ? "Clone" : "Create"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
