/** Files in cells: stored with the document, then named in the cell. A cell is written once, when all its files are there. */
import { type AgentChange, ANY_FILE_TYPE, ASSET_MIME_TYPES, DOCUMENT_LIMITS, type DocumentSession } from "@pika/documents";
import { type CellValue, type ColumnId, type FileValue, type RowId, TABLE_LIMITS, type TableColumn } from "@pika/documents/table";
import { Paperclip, Plus } from "lucide-react";
import { createContext, type DragEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { createStore, type StoreApi, useStore } from "zustand";
import { cn } from "../../../components/ui";
import { Button } from "../../../components/ui/button";
import { WorkingRing } from "../../../nodes/workspace/status";
import { errorText, useStore as useSessionStore } from "../../hooks";
import type { ModeShell } from "../../mode";
import { downloadBlob } from "../../transfer";
import { shownName } from "./CellView";
import { sendEdit } from "./edit/send";
import type { AuthorOf } from "./edit/value";
import { INLINE_ICON } from "./icons";
import { openRowOf } from "./page/store";

export interface FileCell {
	rowId: RowId;
	column: Pick<TableColumn, "id" | "name">;
}
type Notify = ModeShell["notify"];
export const filesIn = (value: CellValue | undefined): readonly FileValue[] =>
	Array.isArray(value) ? (value as unknown as FileValue[]) : [];

const sizes = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
/** Non-breaking, so that a number and its unit stay on one line. */
export const sizeText = (bytes: number): string =>
	bytes < 1000 ? `${bytes}\u00a0B` : bytes < 1e6 ? `${sizes.format(bytes / 1000)}\u00a0KB` : `${sizes.format(bytes / 1e6)}\u00a0MB`;

/** Rounded down: a file just over the limit must not read as large as the limit. */
const limitText = (bytes: number): string => sizeText(Math.floor(bytes / 1e5) * 1e5);

/** What is on its way into which cell, per open document. */
const uploads = new WeakMap<DocumentSession, StoreApi<Readonly<Record<string, string>>>>();
function uploadsOf(session: DocumentSession): StoreApi<Readonly<Record<string, string>>> {
	let store = uploads.get(session);
	if (!store) uploads.set(session, (store = createStore(() => ({}))));
	return store;
}
const keyOf = (rowId: RowId, columnId: ColumnId): string => `${rowId}/${columnId}`;

const isKnownType = (type: string): boolean => (ASSET_MIME_TYPES as readonly string[]).includes(type);
/** Older servers do not say it, and an old version takes nothing. */
const NEVER = { get: () => false, subscribe: () => () => {} };
const anyFileOf = (session: DocumentSession) => session.table?.takesAnyFile ?? NEVER;

function refusalOf(session: DocumentSession, file: File): string | undefined {
	if (file.size === 0) return "it is empty";
	if (!isKnownType(file.type) && !anyFileOf(session).get()) return `${file.type || "files of this type"} cannot be stored`;
	if (file.size > DOCUMENT_LIMITS.assetBytes)
		return `it has ${sizeText(file.size)}, and a file has at most ${limitText(DOCUMENT_LIMITS.assetBytes)}`;
	return undefined;
}

/** The files the cell has now; undefined when the row is gone. Rejects when nobody can say. */
async function presentFiles(session: DocumentSession, { rowId, column }: FileCell): Promise<readonly FileValue[] | undefined> {
	const open = openRowOf(session, rowId);
	const stops: (() => void)[] = [];
	try {
		return await new Promise((resolve, reject) => {
			const look = () => {
				const row = open.row.get();
				const { state } = session.connection.get();
				if (row !== undefined) resolve(row === null ? undefined : filesIn(row.cells[column.id]));
				else if (state !== "live" && state !== "connecting") reject(new Error("there is no connection"));
			};
			stops.push(open.row.subscribe(look), session.connection.subscribe(look));
			look();
		});
	} finally {
		for (const stop of stops) stop();
		open.close();
	}
}

/** Stores the files and adds them to the cell in one edit. What was not added is said by name; the others are. */
export async function addFiles(session: DocumentSession, notify: Notify, cell: FileCell, files: readonly File[]): Promise<void> {
	const store = uploadsOf(session);
	const key = keyOf(cell.rowId, cell.column.id);
	if (store.getState()[key])
		return void notify(`${cell.column.name} still takes the files from before. Try again when they are there.`, "error");
	const problems: string[] = [];
	const refuse = (file: { name: string }, reason: string) =>
		problems.push(`${shownName(file.name) || "A file"} was not added: ${reason.replace(/\.$/, "")}.`);
	const say = (text: string | undefined) =>
		store.setState(({ [key]: _old, ...others }) => (text === undefined ? others : { ...others, [key]: text }), true);
	const added: FileValue[] = [];
	try {
		say("Uploading…");
		for (const [i, file] of files.entries()) {
			const reason = refusalOf(session, file);
			if (reason) {
				refuse(file, reason);
				continue;
			}
			say(files.length > 1 ? `Uploading ${i + 1} of ${files.length}…` : "Uploading…");
			try {
				// What comes back counts: the same bytes can be known by a better type already.
				const sent = isKnownType(file.type) ? file.type : ANY_FILE_TYPE;
				const { id, mimeType, size } = await session.assets.upload(new Uint8Array(await file.arrayBuffer()), sent);
				added.push({ id, mimeType, size, name: file.name.trim() || "file" });
			} catch (error) {
				refuse(file, errorText(error));
			}
		}
		if (added.length > 0) {
			// Read only now: somebody may have changed the cell during the upload.
			const present = await presentFiles(session, cell);
			if (!present) throw new Error("the row was deleted");
			const room = Math.max(0, TABLE_LIMITS.filesPerCell - present.length);
			for (const file of added.splice(room)) refuse(file, `a cell has at most ${TABLE_LIMITS.filesPerCell} files`);
			if (added.length > 0) {
				const value = [...present, ...added] as unknown as CellValue;
				const problem = sendEdit(
					session.table!,
					[{ op: "cells.set", rows: [{ rowId: cell.rowId, cells: { [cell.column.id]: value } }] }],
					(notice) => notify(notice, "error"),
				);
				if (problem) throw new Error(problem);
			}
		}
	} catch (error) {
		for (const file of added) refuse(file, errorText(error));
	} finally {
		say(undefined);
	}
	if (problems.length > 0) notify(problems.join(" "), "error");
}

/** By place and id: the same file can be in a cell twice. */
export async function removeFile(session: DocumentSession, notify: Notify, cell: FileCell, index: number, id: string): Promise<void> {
	try {
		const present = await presentFiles(session, cell);
		if (!present) throw new Error("The row was deleted.");
		const at = present[index]?.id === id ? index : present.findIndex((file) => file.id === id);
		if (at < 0) return;
		const rest = present.filter((_, i) => i !== at);
		const value = rest.length > 0 ? (rest as unknown as CellValue) : null;
		const problem = sendEdit(
			session.table!,
			[{ op: "cells.set", rows: [{ rowId: cell.rowId, cells: { [cell.column.id]: value } }] }],
			(notice) => notify(notice, "error"),
		);
		if (problem) throw new Error(problem);
	} catch (error) {
		notify(`The file was not removed: ${errorText(error)}`, "error");
	}
}

function pickFiles(anyFile: boolean, onFiles: (files: File[]) => void): void {
	const input = document.createElement("input");
	input.type = "file";
	if (!anyFile) input.accept = ASSET_MIME_TYPES.join(",");
	input.multiple = true;
	input.addEventListener("change", () => onFiles([...(input.files ?? [])]));
	input.click();
}

export const hasFiles = (event: DragEvent): boolean => event.dataTransfer.types.includes("Files");
/** For an element that takes files. Elsewhere a dropped file would replace the page of the app. */
export function useFileDrop(onFiles: ((files: File[]) => void) | undefined): { over: boolean; handlers: object } {
	const [over, setOver] = useState(false);
	const handlers = {
		onDragOver: (event: DragEvent) => {
			if (!hasFiles(event)) return;
			event.preventDefault();
			event.stopPropagation();
			event.dataTransfer.dropEffect = onFiles ? "copy" : "none";
			setOver(onFiles !== undefined);
		},
		onDragLeave: () => setOver(false),
		onDrop: (event: DragEvent) => {
			setOver(false);
			if (!hasFiles(event)) return;
			event.preventDefault();
			event.stopPropagation();
			onFiles?.([...event.dataTransfer.files]);
		},
	};
	return { over, handlers };
}

const FilesContext = createContext<{ session: DocumentSession; notify: Notify } | undefined>(undefined);
export function FilesProvider({ session, notify, children }: { session: DocumentSession; notify: Notify; children: ReactNode }) {
	const value = useMemo(() => ({ session, notify }), [session, notify]);
	return <FilesContext value={value}>{children}</FilesContext>;
}

const NONE: readonly AgentChange[] = [];
const NO_CHANGES = { get: () => NONE, subscribe: () => () => {} };
/** Who made a change that the mark of a cell names. Renewed when changes come. */
export function useAuthorOf(): AuthorOf {
	const changes = useSessionStore<readonly AgentChange[]>(useContext(FilesContext)?.session.changes ?? NO_CHANGES);
	return useCallback((id) => changes.find((change) => change.id === id)?.author, [changes]);
}

const IDLE = createStore<Readonly<Record<string, string>>>(() => ({}));
/** Beside the files of a cell while more are on their way. */
export function UploadMark({ rowId, columnId }: { rowId: RowId; columnId: ColumnId }) {
	const files = useContext(FilesContext);
	const text = useStore(files ? uploadsOf(files.session) : IDLE, (state) => state[keyOf(rowId, columnId)]);
	if (!text) return null;
	return (
		<span role="status" className="flex shrink-0 items-center gap-1 text-meta text-muted" data-uploading="">
			<WorkingRing size={14} />
			{text}
		</span>
	);
}

/** Images up to this size are shown small, in an `img`, where a script in one never runs; every other file is only downloaded. An image over it would be loaded whole for a few pixels. */
const THUMBNAIL_BYTES = 1_000_000;
function Thumbnail({ session, file }: { session: DocumentSession; file: FileValue }) {
	const small = file.mimeType.startsWith("image/") && isKnownType(file.mimeType) && file.size <= THUMBNAIL_BYTES;
	const [src, setSrc] = useState<string>();
	useEffect(() => {
		if (!small) return;
		let current = true;
		session.assets.url(file.id).then(
			(url) => current && setSrc(url),
			// The name and "Download" stay, and the download says why.
			(error: unknown) => console.warn(`pika: no small picture of ${file.name}`, error),
		);
		return () => {
			current = false;
		};
	}, [session, file.id, file.mimeType, file.name, small]);
	return src ? (
		<img src={src} alt="" className="size-5 shrink-0 rounded-xs object-cover" />
	) : (
		<Paperclip {...INLINE_ICON} className="mx-[3px] shrink-0 text-subtle" />
	);
}

/** All files of a cell with what can be done with them; in the grid it opens below the cell, on the page of a row it is the field. */
export function FileList({ cell, value, closed }: { cell: FileCell; value: CellValue | undefined; closed: boolean }) {
	const context = useContext(FilesContext);
	if (!context) throw new Error("A list of files needs its session.");
	const { session, notify } = context;
	const anyFile = useSessionStore(anyFileOf(session));
	const files = filesIn(value);
	const add = (chosen: File[]) => void addFiles(session, notify, cell, chosen);
	const { over, handlers } = useFileDrop(closed ? undefined : add);
	const download = async (file: FileValue) => {
		try {
			const { bytes, mimeType } = await session.assets.get(file.id);
			downloadBlob(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType }), file.name);
		} catch (error) {
			notify(`${shownName(file.name)} was not downloaded: ${errorText(error)}`, "error");
		}
	};
	return (
		<div {...handlers} className={cn("min-w-0 flex-1 rounded-sm", over && "outline-2 outline-accent")} data-file-list="">
			<ul aria-label={`Files in ${cell.column.name}`}>
				{files.map((file, i) => (
					<li key={`${i} ${file.id}`} className="flex h-7 items-center gap-2 pl-1 text-ui" data-file={file.id}>
						<Thumbnail session={session} file={file} />
						<span className="min-w-0 flex-1 truncate" title={shownName(file.name)}>
							{shownName(file.name)}
						</span>
						<span className="shrink-0 text-meta text-subtle tnum">{sizeText(file.size)}</span>
						<Button
							variant="ghost"
							size="sm"
							aria-label={`Download ${shownName(file.name)}`}
							onClick={() => void download(file)}
							data-download-file=""
						>
							Download
						</Button>
						{!closed && (
							<Button
								variant="ghost"
								size="sm"
								aria-label={`Remove ${shownName(file.name)}`}
								onClick={() => void removeFile(session, notify, cell, i, file.id)}
								data-remove-file=""
							>
								Remove
							</Button>
						)}
					</li>
				))}
			</ul>
			<div className="flex h-7 items-center gap-2">
				{!closed && (
					<Button variant="ghost" size="sm" className="gap-1" onClick={() => pickFiles(anyFile, add)} data-add-files="">
						<Plus {...INLINE_ICON} />
						Add files
					</Button>
				)}
				{closed && files.length === 0 && <span className="px-2 text-ui text-subtle">No files</span>}
				<UploadMark rowId={cell.rowId} columnId={cell.column.id} />
			</div>
		</div>
	);
}
