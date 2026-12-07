import { useId, useState, type ReactNode } from "react";
import { BUTTON } from "../../components/ui";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../components/ui-shadcn/dialog";
import { Input } from "../../components/ui-shadcn/input";
import { ApiError, apiErrorCode } from "../../lib/api";
import type { WorkspaceSummary } from "../../lib/types";
import { errorMessage } from "./threadCanvasHooks";

const WORKSPACE_ERROR_MESSAGES: Readonly<Record<string, string>> = {
	workspace_limit_reached: "Workspace limit reached (200 maximum). Delete an unused Workspace before creating another.",
	workspace_slug_exists: "A Workspace with that slug already exists. Choose another slug or leave it blank.",
	invalid_workspace_name: "Workspace name must be between 1 and 80 characters.",
	invalid_workspace_slug: "Slug must use lowercase letters, numbers, and hyphens (up to 48 characters).",
};

function formatWorkspaceError(cause: unknown): string {
	const code = apiErrorCode(cause);
	if (code && WORKSPACE_ERROR_MESSAGES[code]) return WORKSPACE_ERROR_MESSAGES[code]!;
	if (cause instanceof ApiError && cause.status === 429) return WORKSPACE_ERROR_MESSAGES.workspace_limit_reached!;
	return errorMessage(cause);
}

const displayRoomName = (roomName: string) => (roomName.startsWith("#") ? roomName : `#${roomName}`);

function useDialogSubmit() {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const run = async (task: () => Promise<void>) => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await task();
		} catch (cause) {
			setError(formatWorkspaceError(cause));
			setBusy(false);
		}
	};
	return { busy, error, setError, run };
}

function WorkspaceDialogShell(props: {
	dialogKey: string;
	maxWidth?: string;
	title: string;
	description: ReactNode;
	busy: boolean;
	error: string | null;
	submitLabel: string;
	submitAttr: string;
	submitVariant?: "primary" | "danger";
	submitDisabled?: boolean;
	onCancel: () => void;
	onSubmit: () => void;
	isForm?: boolean;
	children?: ReactNode;
}) {
	const footer = (
		<div className={props.isForm ? "flex justify-end gap-2 pt-2" : "mt-5 flex justify-end gap-2"}>
			<button type="button" disabled={props.busy} onClick={props.onCancel} className={BUTTON.secondary}>
				Cancel
			</button>
			<button
				type={props.isForm ? "submit" : "button"}
				disabled={props.submitDisabled || props.busy}
				onClick={props.isForm ? undefined : props.onSubmit}
				className={BUTTON[props.submitVariant ?? "primary"]}
				{...{ [props.submitAttr]: "" }}
			>
				{props.submitLabel}
			</button>
		</div>
	);
	const errorEl = props.error && (
		<p role="alert" data-workspace-dialog-error="" className={props.isForm ? "text-[12.5px] text-red" : "mt-3 text-[12.5px] text-red"}>
			{props.error}
		</p>
	);

	return (
		<Dialog open onOpenChange={(open) => !open && !props.busy && props.onCancel()}>
			<DialogContent className={props.maxWidth ?? "max-w-[420px]"} data-dialog={props.dialogKey}>
				<DialogTitle>{props.title}</DialogTitle>
				<DialogDescription>{props.description}</DialogDescription>
				{props.isForm ? (
					<form
						className="mt-4 space-y-3"
						onSubmit={(e) => {
							e.preventDefault();
							props.onSubmit();
						}}
					>
						{props.children}
						{errorEl}
						{footer}
					</form>
				) : (
					<>
						{props.children}
						{errorEl}
						{footer}
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}

export function CreateWorkspaceDialog({ onCreate, onCancel }: { onCreate: (input: { name: string; slug?: string }) => Promise<void>; onCancel: () => void }) {
	const [name, setName] = useState("");
	const [slug, setSlug] = useState("");
	const { busy, error, setError, run } = useDialogSubmit();
	const nameId = useId();
	const slugId = useId();

	return (
		<WorkspaceDialogShell
			dialogKey="create-workspace"
			title="New Workspace"
			description="Group coding Agents across projects and machines with an automatic shared Chatroom."
			busy={busy}
			error={error}
			submitLabel={busy ? "Creating…" : "Create Workspace"}
			submitAttr="data-workspace-create-submit"
			submitDisabled={!name.trim()}
			isForm
			onCancel={onCancel}
			onSubmit={() => {
				const trimmed = name.trim();
				if (!trimmed) return;
				const trimmedSlug = slug.trim();
				void run(() => onCreate({ name: trimmed, ...(trimmedSlug ? { slug: trimmedSlug } : {}) }));
			}}
		>
			<div>
				<label htmlFor={nameId} className="block text-[12.5px] font-medium text-ink">
					Name
				</label>
				<Input
					id={nameId}
					value={name}
					onChange={(e) => {
						setName(e.target.value);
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
					onChange={(e) => {
						setSlug(e.target.value);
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
		</WorkspaceDialogShell>
	);
}

export function RenameWorkspaceDialog({ workspace, onRename, onCancel }: { workspace: WorkspaceSummary; onRename: (id: string, name: string) => Promise<void>; onCancel: () => void }) {
	const [name, setName] = useState(workspace.name);
	const { busy, error, setError, run } = useDialogSubmit();
	const nameId = useId();

	return (
		<WorkspaceDialogShell
			dialogKey="rename-workspace"
			maxWidth="max-w-[400px]"
			title="Rename Workspace"
			description={
				<>
					Renaming updates the display label. Its managed Chatroom <code className="code-chip">{displayRoomName(workspace.roomName)}</code> stays unchanged.
				</>
			}
			busy={busy}
			error={error}
			submitLabel={busy ? "Saving…" : "Save"}
			submitAttr="data-workspace-rename-submit"
			submitDisabled={!name.trim()}
			isForm
			onCancel={onCancel}
			onSubmit={() => {
				const trimmed = name.trim();
				if (trimmed) void run(() => onRename(workspace.id, trimmed));
			}}
		>
			<div>
				<label htmlFor={nameId} className="block text-[12.5px] font-medium text-ink">
					Name
				</label>
				<Input
					id={nameId}
					value={name}
					onChange={(e) => {
						setName(e.target.value);
						setError(null);
					}}
					autoFocus
					disabled={busy}
					maxLength={80}
					className="mt-1"
					data-workspace-rename-input=""
				/>
			</div>
		</WorkspaceDialogShell>
	);
}

export function DeleteWorkspaceDialog({ workspace, onDelete, onCancel }: { workspace: WorkspaceSummary; onDelete: (id: string) => Promise<void>; onCancel: () => void }) {
	const { busy, error, run } = useDialogSubmit();

	return (
		<WorkspaceDialogShell
			dialogKey="delete-workspace"
			title={`Delete ${workspace.name}?`}
			description={
				<>
					This deletes the Workspace and its managed Chatroom <code className="code-chip">{displayRoomName(workspace.roomName)}</code>. Coding Agents inside it remain running and become ungrouped.
				</>
			}
			busy={busy}
			error={error}
			submitLabel={busy ? "Deleting…" : "Delete Workspace"}
			submitAttr="data-workspace-delete-confirm"
			submitVariant="danger"
			onCancel={onCancel}
			onSubmit={() => void run(() => onDelete(workspace.id))}
		/>
	);
}
