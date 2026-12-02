import { useId, useState, type FormEvent } from "react";
import { Button } from "../components/ui-shadcn/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../components/ui-shadcn/dialog";
import { Input } from "../components/ui-shadcn/input";
import { Segmented } from "../components/ui";
import { isCloneUrl, type Requests } from "./contract";
import { expandHome } from "./files";

export interface CloneCheckoutDialogProps {
	nodeName: string;
	home: string;
	defaultDir?: string;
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
 * RFC-004 §3.3.3 hardened Clone / Create Checkout dialog (`checkout.clone` & `checkout.create`).
 * Validates clone URLs against `isCloneUrl` (rejects embedded userinfo, leading `-`, `ext::`, `file://`).
 */
export function CloneCheckoutDialog({ nodeName, home, defaultDir, onClone, onCreate, onCancel }: CloneCheckoutDialogProps) {
	const [mode, setMode] = useState<Mode>("clone");
	const [url, setUrl] = useState("");
	const [targetPath, setTargetPath] = useState(defaultDir || (home ? `${home}/code/` : "/"));
	const [branch, setBranch] = useState("");
	const [name, setName] = useState("");
	const [initGit, setInitGit] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const urlId = useId();
	const pathId = useId();
	const branchId = useId();
	const nameId = useId();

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
				<DialogTitle>Add Checkout on {nodeName}</DialogTitle>
				<DialogDescription>
					Clone a git repository or initialize a new project folder on {nodeName} (admin role required).
				</DialogDescription>
				<div className="mt-3">
					<Segmented label="Checkout creation mode" value={mode} options={MODES} onChange={(next) => { setMode(next); setError(null); }} />
				</div>
				<form onSubmit={(event) => void submit(event)} className="mt-3 space-y-3">
					{mode === "clone" && (
						<div>
							<label htmlFor={urlId} className="block text-[12.5px] font-medium text-ink">
								Repository URL
							</label>
							<Input
								id={urlId}
								value={url}
								onChange={(e) => {
									setUrl(e.target.value);
									setError(null);
								}}
								placeholder="https://github.com/org/repo.git or git@github.com:org/repo.git"
								disabled={busy}
								autoFocus
								className="mt-1 font-mono text-[12.5px]"
								data-clone-url=""
							/>
						</div>
					)}
					<div>
						<label htmlFor={pathId} className="block text-[12.5px] font-medium text-ink">
							Target path
						</label>
						<Input
							id={pathId}
							value={targetPath}
							onChange={(e) => {
								setTargetPath(e.target.value);
								setError(null);
							}}
							placeholder="~/code/my-project"
							disabled={busy}
							className="mt-1 font-mono text-[12.5px]"
							data-clone-target-path=""
						/>
					</div>
					{mode === "clone" ? (
						<div>
							<label htmlFor={branchId} className="block text-[12.5px] font-medium text-ink">
								Branch <span className="font-normal text-subtle">(optional)</span>
							</label>
							<Input
								id={branchId}
								value={branch}
								onChange={(e) => setBranch(e.target.value)}
								placeholder="main"
								disabled={busy}
								className="mt-1 font-mono text-[12.5px]"
								data-clone-branch=""
							/>
						</div>
					) : (
						<>
							<div>
								<label htmlFor={nameId} className="block text-[12.5px] font-medium text-ink">
									Display name <span className="font-normal text-subtle">(optional)</span>
								</label>
								<Input
									id={nameId}
									value={name}
									onChange={(e) => setName(e.target.value)}
									placeholder="My Project"
									disabled={busy}
									className="mt-1"
									data-create-name=""
								/>
							</div>
							<label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-ink">
								<input
									type="checkbox"
									checked={initGit}
									disabled={busy}
									onChange={(e) => setInitGit(e.target.checked)}
									className="size-3.5 accent-accent"
									data-create-init-git=""
								/>
								Initialize git repository (<code className="code-chip">git init</code>)
							</label>
						</>
					)}
					{error && (
						<p role="alert" className="text-[12.5px] text-red" data-clone-error="">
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
