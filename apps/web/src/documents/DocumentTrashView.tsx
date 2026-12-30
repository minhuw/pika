/**
 * The Trash of cloud documents: what was moved here in the last 30 days, to restore or to delete for good.
 * Opening it lists what the server still holds deleted, with the days left before each one is purged; restoring
 * puts a document back among the active ones, and deleting for good names the document before it goes.
 */
import type { DocumentSummary } from "@pika/documents";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { FileQuestion, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { uiIcon } from "../components/icons";
import { ActionRow, Button, Callout, ConfirmDialog, EmptyState, RowList, SkeletonLines, useToast } from "../components/ui";
import { sanitize } from "../nodes/contract";
import { errorText, useStore } from "./hooks";
import { typeInfo } from "./registry";
import { alreadyPurged, type DocumentTrashClient, purgeConflict, type TrashedDocument, trashFailure, trashUnsupported } from "./trash";

const DAY_MS = 86_400_000;
const TRASH_RETENTION_DAYS = 30;
const TRASH_KEY = ["documents", "trash"] as const;
const LIST_KEY = ["documents"] as const;

/** How a trashed document is named where its own title is empty. */
const titleOf = (item: TrashedDocument): string => sanitize(item.title) || "Untitled";

/** Whole days until `purgeAt`, at least today: the server purges when the window closes. */
function daysLeft(purgeAt: number, now: number): number {
	return Math.max(0, Math.ceil((purgeAt - now) / DAY_MS));
}

/** "Deleted 3 days ago · Permanently removed in 27 days", with the day of each in the singular. */
function deletionWords(item: TrashedDocument, now: number): string {
	const deletedDays = Math.max(0, Math.floor((now - item.trashedAt) / DAY_MS));
	const deleted = deletedDays === 0 ? "Deleted today" : deletedDays === 1 ? "Deleted yesterday" : `Deleted ${deletedDays} days ago`;
	const left = daysLeft(item.purgeAt, now);
	const remaining =
		left === 0 ? "Permanently removed today" : left === 1 ? "Permanently removed in 1 day" : `Permanently removed in ${left} days`;
	return `${deleted} · ${remaining}`;
}

export function DocumentTrashView({
	trash,
	onRestored,
	onBack,
}: {
	trash: DocumentTrashClient;
	/** A document came back: the active list takes it in again at once. */
	onRestored?: (summary: DocumentSummary) => void;
	/** Leaves Trash for the active documents. */
	onBack: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [now] = useState(() => Date.now());
	const [purging, setPurging] = useState<TrashedDocument | null>(null);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notes, setNotes] = useState<readonly string[]>([]);

	const list = useInfiniteQuery({
		queryKey: TRASH_KEY,
		queryFn: ({ pageParam }) => trash.listTrashedDocuments({ ...(pageParam ? { cursor: pageParam } : {}) }),
		initialPageParam: "",
		getNextPageParam: (page) => page.next,
		networkMode: "always",
	});
	const items = (list.data?.pages ?? []).flatMap((page) => page.items);
	const capability = useStore(trash.trashCapability);
	const unsupported = capability === "unsupported" || trashUnsupported(list.error);

	// Another tab may restore, rename, or re-trash the same id while this confirmation is open. Whenever the
	// list refreshes, close the dialog unless the exact row that was named is still there.
	useEffect(() => {
		if (!purging) return;
		const current = items.find((item) => item.id === purging.id);
		if (!current || current.trashedAt !== purging.trashedAt || current.title !== purging.title) setPurging(null);
	}, [items, purging]);

	/** Refreshes the active list and this one after a restore or a purge, so neither shows a document the other holds. */
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: LIST_KEY });
		void queryClient.invalidateQueries({ queryKey: TRASH_KEY });
	};

	const restore = async (item: TrashedDocument) => {
		if (busyId) return;
		setBusyId(item.id);
		setError(null);
		setNotes([]);
		try {
			const summary = await trash.restoreDocument(item.id);
			refresh();
			onRestored?.(summary);
			toast.show(`"${titleOf(item)}" was restored.`);
		} catch (reason) {
			if (alreadyPurged(reason)) {
				refresh();
				setNotes([`"${titleOf(item)}" was already permanently removed.`]);
			} else {
				setError(`"${titleOf(item)}" was not restored: ${trashFailure(reason)}`);
			}
		} finally {
			setBusyId(null);
		}
	};

	const purge = async (item: TrashedDocument) => {
		if (busyId) return;
		setBusyId(item.id);
		setError(null);
		setNotes([]);
		try {
			await trash.purgeDocument(item.id, item.trashedAt);
			refresh();
			toast.show(`"${titleOf(item)}" was permanently removed.`);
		} catch (reason) {
			if (purgeConflict(reason)) {
				refresh();
				toast.show("This document changed in another tab; list refreshed.", { type: "failed", timeout: 8_000 });
			} else if (alreadyPurged(reason)) {
				refresh();
				setNotes([`"${titleOf(item)}" was already permanently removed.`]);
			} else {
				setError(`"${titleOf(item)}" was not permanently removed: ${trashFailure(reason)}`);
			}
		} finally {
			setBusyId(null);
			setPurging(null);
		}
	};

	return (
		<div className="min-h-0 flex-1 overflow-y-auto scroll-stable" data-document-trash="">
			<div className="mx-auto w-full max-w-[860px] px-8 pt-8 pb-12 max-sm:px-4">
				<div className="flex items-center gap-2">
					<Button type="button" variant="ghost" size="sm" onClick={onBack} data-trash-back="">
						← Documents
					</Button>
					<h2 className="text-read font-semibold text-ink">Trash</h2>
				</div>
				{!unsupported && (
					<p className="mt-1 text-talk text-muted">
						Deleted documents stay here for {TRASH_RETENTION_DAYS} days. Restore one to bring it back, or delete it permanently to remove it
						now.
					</p>
				)}

				{error && (
					<div className="mt-4" role="alert">
						<Callout tone="red">{error}</Callout>
					</div>
				)}
				{notes.length > 0 && (
					<div className="mt-4" role="status" data-trash-note="">
						<Callout>{notes.join(" ")}</Callout>
					</div>
				)}

				{unsupported ? (
					<div className="mt-4" role="note" data-trash-upgrade="">
						<Callout tone="yellow" title="Trash needs a newer Pika server">
							This server does not support Trash yet. Update Pika to keep deleted documents recoverable for 30 days; deleting now removes
							them permanently.
						</Callout>
					</div>
				) : list.isPending ? (
					<div className="mt-8" aria-busy="true">
						<SkeletonLines lines={3} />
					</div>
				) : list.isError ? (
					<div className="mt-4" role="alert">
						<Callout tone="red" title="Trash could not be loaded">
							{errorText(list.error)}
							<Button type="button" size="sm" variant="outline" className="ml-2" onClick={() => void list.refetch()}>
								Try again
							</Button>
						</Callout>
					</div>
				) : items.length === 0 ? (
					<EmptyState title="Trash is empty" visual={<Trash2 {...uiIcon(16)} className="text-muted" />}>
						Deleted documents stay here for {TRASH_RETENTION_DAYS} days.
					</EmptyState>
				) : (
					<>
						<RowList topBorder className="mt-4" aria-label="Trashed documents">
							{items.map((item) => {
								const info = typeInfo(item.type);
								const Icon = info?.icon ?? FileQuestion;
								const title = titleOf(item);
								return (
									<ActionRow
										key={item.id}
										data-trashed-document={item.id}
										leading={<Icon {...uiIcon()} className="text-muted" />}
										title={title}
										meta={[info?.label, deletionWords(item, now)]}
										action={
											<Button
												type="button"
												variant="secondary"
												size="sm"
												disabled={busyId !== null}
												onClick={() => void restore(item)}
												data-restore-document={item.id}
											>
												Restore
											</Button>
										}
										menuItems={[
											{
												id: "purge",
												label: "Delete permanently…",
												destructive: true,
												disabled: busyId !== null,
												onSelect: () => setPurging(item),
											},
										]}
										menuLabel={`Actions for ${title}`}
									/>
								);
							})}
						</RowList>
						{list.hasNextPage && (
							<div className="mt-3 text-center">
								<Button type="button" variant="ghost" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
									{list.isFetchingNextPage ? "Loading…" : "Load more"}
								</Button>
							</div>
						)}
					</>
				)}
			</div>

			{purging && (
				<ConfirmDialog
					title={`Delete "${titleOf(purging)}" permanently?`}
					confirmLabel="Delete permanently"
					busy={busyId === purging.id}
					onCancel={() => setPurging(null)}
					onConfirm={() => void purge(purging)}
					label="purge-document"
				>
					<p>
						"{titleOf(purging)}" and its attachments will be permanently removed. This cannot be undone: the document will not be in Trash
						any more.
					</p>
				</ConfirmDialog>
			)}
		</div>
	);
}
