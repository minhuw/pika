import { useId, useState } from "react";
import { BUTTON, cx } from "../../components/ui";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../components/ui-shadcn/dialog";
import { Input } from "../../components/ui-shadcn/input";
import { ApiError, apiErrorCode } from "../../lib/api";
import type { WorkspaceSummary } from "../../lib/types";

function formatWorkspaceError(cause: unknown): string {
	const code = apiErrorCode(cause);
	if (code === "workspace_limit_reached" || (cause instanceof ApiError && cause.status === 429)) {
		return "Workspace limit reached (200 maximum). Delete an unused Workspace before creating another.";
	}
	if (code === "workspace_slug_exists") {
		return "A Workspace with that slug already exists. Choose another slug or leave it blank.";
	}
	if (code === "invalid_workspace_name") {
		return "Workspace name must be between 1 and 80 characters.";
	}
	if (code === "invalid_workspace_slug") {
		return "Slug must use lowercase letters, numbers, and hyphens (up to 48 characters).";
	}
	return cause instanceof Error ? cause.message : String(cause);
}

export function CreateWorkspaceDialog({
	onCreate,
	onCancel,
}: {
	onCreate: (input: { name: string; slug?: string }) => Promise<void>;
	onCancel: () => void;
}) {
	const [name, setName] = useState("");
	const [slug, setSlug] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const nameId = useId();
	const slugId = useId();

	const handleSubmit = async () => {
		const trimmed = name.trim();
		if (!trimmed || busy) return;
		setBusy(true);
		setError(null);
		try {
			const trimmedSlug = slug.trim();
			await onCreate({ name: trimmed, ...(trimmedSlug ? { slug: trimmedSlug } : {}) });
		} catch (cause) {
			setError(formatWorkspaceError(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
			<DialogContent className="max-w-[420px]" data-dialog="create-workspace">
				<DialogTitle>New Workspace</DialogTitle>
				<DialogDescription>
					Group coding Agents across projects and machines with an automatic shared Chatroom.
				</DialogDescription>
				<form
					className="mt-4 space-y-3"
					onSubmit={(event) => {
						event.preventDefault();
						void handleSubmit();
					}}
				>
					<div>
						<label htmlFor={nameId} className="block text-[12.5px] font-medium text-ink">
							Name
						</label>
						<Input
							id={nameId}
							value={name}
							onChange={(event) => {
								setName(event.target.value);
								setError(null);
							}}
							placeholder="Auth refactor"
							autoFocus
							disabled={busy}
							maxLength={80}
							className="mt-1"
							data-workspace-name-input=""
						/>
					</div>
					<div>
						<label htmlFor={slugId} className="block text-[12.5px] font-medium text-muted">
							Room slug <span className="font-normal text-subtle">(optional)</span>
						</label>
						<Input
							id={slugId}
							value={slug}
							onChange={(event) => {
								setSlug(event.target.value);
								setError(null);
							}}
							placeholder="auth-refactor"
							disabled={busy}
							maxLength={48}
							className="mt-1 font-mono text-[12.5px]"
							data-workspace-slug-input=""
						/>
						<p className="mt-1 text-[11.5px] text-subtle">
							Creates a managed <code className="code-chip">#ws-{slug.trim() || "slug"}</code> Chatroom.
						</p>
					</div>
					{error && (
						<p role="alert" data-workspace-dialog-error="" className="text-[12.5px] text-red">
							{error}
						</p>
					)}
					<div className="flex justify-end gap-2 pt-2">
						<button type="button" disabled={busy} onClick={onCancel} className={BUTTON.secondary}>
							Cancel
						</button>
						<button
							type="submit"
							disabled={!name.trim() || busy}
							className={BUTTON.primary}
							data-workspace-create-submit=""
						>
							{busy ? "Creating…" : "Create Workspace"}
						</button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function displayRoomName(roomName: string): string {
	return roomName.startsWith("#") ? roomName : `#${roomName}`;
}

export function RenameWorkspaceDialog({
	workspace,
	onRename,
	onCancel,
}: {
	workspace: WorkspaceSummary;
	onRename: (id: string, name: string) => Promise<void>;
	onCancel: () => void;
}) {
	const [name, setName] = useState(workspace.name);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const nameId = useId();

	const handleSubmit = async () => {
		const trimmed = name.trim();
		if (!trimmed || busy) return;
		setBusy(true);
		setError(null);
		try {
			await onRename(workspace.id, trimmed);
		} catch (cause) {
			setError(formatWorkspaceError(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
			<DialogContent className="max-w-[400px]" data-dialog="rename-workspace">
				<DialogTitle>Rename Workspace</DialogTitle>
				<DialogDescription>
					Renaming updates the display label. Its managed Chatroom <code className="code-chip">{displayRoomName(workspace.roomName)}</code> stays unchanged.
				</DialogDescription>
				<form
					className="mt-4 space-y-3"
					onSubmit={(event) => {
						event.preventDefault();
						void handleSubmit();
					}}
				>
					<div>
						<label htmlFor={nameId} className="block text-[12.5px] font-medium text-ink">
							Name
						</label>
						<Input
							id={nameId}
							value={name}
							onChange={(event) => {
								setName(event.target.value);
								setError(null);
							}}
							autoFocus
							disabled={busy}
							maxLength={80}
							className="mt-1"
							data-workspace-rename-input=""
						/>
					</div>
					{error && (
						<p role="alert" data-workspace-dialog-error="" className="text-[12.5px] text-red">
							{error}
						</p>
					)}
					<div className="flex justify-end gap-2 pt-2">
						<button type="button" disabled={busy} onClick={onCancel} className={BUTTON.secondary}>
							Cancel
						</button>
						<button
							type="submit"
							disabled={!name.trim() || busy}
							className={BUTTON.primary}
							data-workspace-rename-submit=""
						>
							{busy ? "Saving…" : "Save"}
						</button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}

export function DeleteWorkspaceDialog({
	workspace,
	onDelete,
	onCancel,
}: {
	workspace: WorkspaceSummary;
	onDelete: (id: string) => Promise<void>;
	onCancel: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const handleConfirm = async () => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await onDelete(workspace.id);
		} catch (cause) {
			setError(formatWorkspaceError(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
			<DialogContent className="max-w-[420px]" data-dialog="delete-workspace">
				<DialogTitle>Delete {workspace.name}?</DialogTitle>
				<DialogDescription>
					This deletes the Workspace and its managed Chatroom <code className="code-chip">{displayRoomName(workspace.roomName)}</code>. Coding Agents inside it remain running and become ungrouped.
				</DialogDescription>
				{error && (
					<p role="alert" data-workspace-dialog-error="" className="mt-3 text-[12.5px] text-red">
						{error}
					</p>
				)}
				<div className="mt-5 flex justify-end gap-2">
					<button type="button" disabled={busy} onClick={onCancel} className={BUTTON.secondary}>
						Cancel
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => void handleConfirm()}
						className={cx(BUTTON.danger)}
						data-workspace-delete-confirm=""
					>
						{busy ? "Deleting…" : "Delete Workspace"}
					</button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
