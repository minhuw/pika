/** Files a document in a folder, and gives a folder another name. */
import { type DocumentsClient, normalizeFolder } from "@pika/documents";
import { useQueryClient } from "@tanstack/react-query";
import { Folder } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { uiIcon } from "../components/icons";
import { Button, cn, Dialog, DialogContent, DialogFooter, DialogTitle, Field, Input, Pressable } from "../components/ui";
import { sanitize } from "../nodes/contract";
import { errorText, isComposing } from "./hooks";
import { libraryChanged, useFolders } from "./library";

/** The folder as the server spells it, or why it cannot be one. */
function readFolder(typed: string): { folder: string } | { problem: string } {
	try {
		return { folder: normalizeFolder(typed) };
	} catch (error) {
		return { problem: errorText(error).replaceAll("`", '"') };
	}
}

function FolderForm({
	title,
	submit,
	initial,
	check,
	hint,
	suggestions,
	onSubmit,
	onClose,
}: {
	title: string;
	submit: string;
	initial: string;
	/** Why this folder cannot be taken. An empty text: there is nothing to do. */
	check: (folder: string) => string | undefined;
	hint?: (folder: string) => string | undefined;
	suggestions?: (typed: string, choose: (folder: string) => void) => ReactNode;
	onSubmit: (folder: string) => Promise<void>;
	onClose: () => void;
}) {
	const [typed, setTyped] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const id = useId();
	const read = readFolder(typed);
	const problem = "problem" in read ? read.problem : check(read.folder);
	const change = (next: string) => {
		setTyped(next);
		setFailure(undefined);
	};
	const run = async () => {
		if ("problem" in read || problem !== undefined || busy) return;
		setBusy(true);
		try {
			await onSubmit(read.folder);
			onClose();
		} catch (error) {
			setFailure(errorText(error));
			setBusy(false);
		}
	};
	return (
		<Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
			<DialogContent data-folder-dialog="">
				<form
					onSubmit={(event) => {
						event.preventDefault();
						void run();
					}}
				>
					<DialogTitle>{title}</DialogTitle>
					<Field
						className="mt-3"
						label="Folder"
						htmlFor={id}
						error={failure ?? (problem || undefined)}
						hint={"folder" in read ? hint?.(read.folder) : undefined}
					>
						<Input
							id={id}
							autoFocus
							value={typed}
							placeholder="Research/Graphs"
							spellCheck={false}
							autoComplete="off"
							aria-invalid={problem ? true : undefined}
							onChange={(event) => change(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter" && isComposing(event)) event.preventDefault();
							}}
							data-folder-input=""
						/>
					</Field>
					{suggestions?.(typed, change)}
					<DialogFooter>
						<Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
							Cancel
						</Button>
						<Button type="submit" variant="primary" disabled={busy || problem !== undefined} data-folder-submit="">
							{submit}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** `folder` undefined: it is not known where the document is now. */
export function MoveToFolderDialog({
	client,
	document: { id, title, folder },
	onClose,
}: {
	client: DocumentsClient;
	document: { id: string; title: string; folder?: string | undefined };
	onClose: () => void;
}) {
	const queries = useQueryClient();
	const folders = useFolders(client) ?? [];
	return (
		<FolderForm
			title={`Move "${sanitize(title) || "Untitled"}"`}
			submit="Move"
			initial={folder ?? ""}
			check={(next) => (next === folder ? "" : undefined)}
			hint={(next) =>
				next === "" ? "In no folder" : folders.every(({ path }) => path !== next && !path.startsWith(`${next}/`)) ? "New folder" : undefined
			}
			suggestions={(typed, choose) => {
				const words = typed === (folder ?? "") ? "" : typed.trim().toLowerCase();
				const found = folders.filter(({ path }) => path.toLowerCase().includes(words));
				if (found.length === 0) return null;
				return (
					<ul className="mt-2 max-h-[180px] overflow-y-auto rounded-sm bg-soft p-1" aria-label="Folders">
						{found.map(({ path }) => (
							<li key={path}>
								<Pressable
									variant="row"
									onClick={() => choose(path)}
									aria-current={path === folder || undefined}
									className={cn("h-7 gap-2 rounded-xs px-2 text-ui hover:bg-hover max-sm:h-11", path === typed && "bg-active")}
									data-folder-choice={path}
								>
									<Folder {...uiIcon(14)} className="shrink-0 text-muted" />
									<span className="min-w-0 truncate">{sanitize(path)}</span>
								</Pressable>
							</li>
						))}
					</ul>
				);
			}}
			onSubmit={async (next) => {
				await client.setFolder(id, next);
				libraryChanged(queries);
			}}
			onClose={onClose}
		/>
	);
}

export function RenameFolderDialog({
	client,
	folder,
	onRenamed,
	onClose,
}: {
	client: DocumentsClient;
	folder: string;
	onRenamed: (to: string) => void;
	onClose: () => void;
}) {
	const queries = useQueryClient();
	const folders = useFolders(client) ?? [];
	return (
		<FolderForm
			title={`Rename "${sanitize(folder)}"`}
			submit="Rename"
			initial={folder}
			check={(next) => (next === folder ? "" : next === "" ? "A folder needs a name" : undefined)}
			hint={(next) =>
				next !== folder && folders.some(({ path }) => path === next || path.startsWith(`${next}/`)) && !folder.startsWith(`${next}/`)
					? "This folder exists. The documents of both will be together in it."
					: undefined
			}
			onSubmit={async (next) => {
				await client.renameFolder(folder, next);
				libraryChanged(queries);
				onRenamed(next);
			}}
			onClose={onClose}
		/>
	);
}
