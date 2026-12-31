/** Saved versions of a document, newest first: look at one, name it, or restore it. */
import type { DocumentSession, DocumentVersion, FallenText } from "@pika/documents";
import { Check, Pencil, Plus } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import { cn } from "../components/ui";
import { Button, IconButton } from "../components/ui/button";
import { Pressable } from "../components/ui/pressable";
import { useCopyFeedback } from "../lib/clipboard";
import { formatDateTime } from "../lib/format";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { errorText } from "./hooks";
import { FoldedText } from "./OnlyHere";
import { useAuthorName } from "./parts";
import { sessionHolderOf } from "./sessionHolder";
import { TitleField } from "./TitleField";

export const versionTitle = (version: DocumentVersion): string =>
	version.name ? sanitize(version.name) : formatDateTime(version.createdAt);

export function HistoryPanel({
	children,
	session,
	revision,
	shownId,
	readOnly,
	onShow,
	notify,
}: {
	children?: ReactNode;
	session: DocumentSession;
	/** Changes when a version was made elsewhere, such as by a restore. */
	revision: number;
	shownId: string | undefined;
	readOnly: boolean;
	onShow: (version: DocumentVersion | null) => void;
	notify: (message: string, tone: "info" | "error") => void;
}) {
	const nameOf = useAuthorName();
	const [versions, setVersions] = useState<readonly DocumentVersion[]>();
	const [fallen, setFallen] = useState<readonly FallenText[]>([]);
	const [next, setNext] = useState<string>();
	const [error, setError] = useState<string>();
	const [loadingMore, setLoadingMore] = useState(false);
	const [naming, setNaming] = useState<string | "new" | null>(null);
	const request = useRef(0);

	const load = useCallback(async () => {
		const mine = ++request.current;
		setError(undefined);
		try {
			const page = await session.listVersions();
			if (mine !== request.current) return;
			setVersions(page.items);
			setFallen(page.fallen ?? []);
			setNext(page.next);
		} catch (reason) {
			if (mine === request.current) setError(errorText(reason));
		}
	}, [session]);
	useEffect(() => {
		void revision;
		void load();
		return () => {
			request.current += 1;
		};
	}, [load, revision]);

	const more = async () => {
		if (!next) return;
		const mine = request.current;
		setLoadingMore(true);
		try {
			const page = await session.listVersions(next);
			if (mine !== request.current) return;
			setVersions((shown) => [...(shown ?? []), ...page.items]);
			setNext(page.next);
		} catch (reason) {
			notify(`Older versions could not be loaded: ${errorText(reason)}`, "error");
		} finally {
			setLoadingMore(false);
		}
	};

	const holder = sessionHolderOf(session);
	/** For both fields below. */
	const ofName = {
		holder,
		outbox: session.outbox,
		label: "Version name",
		below: true,
		onEnd: () => setNaming(null),
		onLost: (message: string) => notify(message, "error"),
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-document-history="">
			{children && (
				<div className="max-h-32 shrink-0 overflow-y-auto border-b border-line empty:hidden" data-history-recent="">
					{children}
				</div>
			)}
			{fallen.length > 0 && (
				<section className="max-h-32 shrink-0 overflow-y-auto border-b border-line px-3 py-2" data-history-fallen="">
					<h3 className="mb-1 text-meta font-medium text-subtle">Words from deleted places</h3>
					<ul className="flex flex-col gap-2">
						{fallen.map((item) => (
							<HistoryFallenItem key={item.id} item={item} deletedBy={item.deletedBy ? nameOf(item.deletedBy) : undefined} />
						))}
					</ul>
				</section>
			)}
			{!readOnly && (
				<div className="shrink-0 border-b border-line p-1.5">
					{naming === "new" ? (
						<div className="flex min-w-0 items-center px-0.5 py-0.5">
							<TitleField
								{...ofName}
								of="version:new"
								what="Name of the current version"
								initial=""
								save={(name) => session.createVersion(name!).then(load)}
							/>
						</div>
					) : (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="w-full justify-start px-1.5"
							onClick={() => setNaming("new")}
							data-name-current-version=""
						>
							<Plus {...uiIcon()} />
							Name the current version
						</Button>
					)}
				</div>
			)}
			{error !== undefined && (
				<div role="alert" className="shrink-0 border-b border-line px-3 py-2 text-meta text-red">
					The history could not be loaded: {error}
					<Button type="button" size="sm" variant="ghost" className="ml-1" onClick={() => void load()}>
						Try again
					</Button>
				</div>
			)}
			<div className="min-h-0 flex-1 overflow-y-auto">
				{versions === undefined && error === undefined && (
					<p className="px-3 py-4 text-center text-meta text-muted" role="status">
						Loading…
					</p>
				)}
				{versions?.length === 0 && (
					<p className="px-3 py-4 text-center text-meta text-muted">No versions yet. They are saved while the document is edited.</p>
				)}
				<ul className="flex flex-col gap-px p-1.5">
					{versions?.map((version, i) => (
						<li key={version.id} className="group/version relative flex items-center" data-document-version={version.id}>
							{naming === version.id ? (
								<span className="my-1 flex min-w-0 flex-1">
									<TitleField
										{...ofName}
										of={`version:${version.id}`}
										what={`Name of the version of ${formatDateTime(version.createdAt)}`}
										initial={version.name ?? ""}
										clears
										save={(name) => session.nameVersion(version.id, name).then(load)}
									/>
								</span>
							) : (
								<>
									<Pressable
										type="button"
										variant="stack"
										aria-current={version.id === shownId ? "true" : undefined}
										onClick={() => onShow(version.id === shownId ? null : version)}
										className={cn(
											"min-w-0 flex-1 shrink gap-0 rounded-sm py-1 pr-8 pl-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph",
											version.id === shownId ? "bg-active" : "hover:bg-hover",
										)}
										data-show-version=""
									>
										<span className="flex min-w-0 items-center gap-1.5">
											{version.id === shownId && <Check {...uiIcon(14)} className="shrink-0 text-ink" data-version-shown="" />}
											<span className={cn("min-w-0 truncate text-ui text-ink tnum", version.name && "font-medium")}>
												{versionTitle(version)}
											</span>
										</span>
										<span className="block truncate text-meta text-subtle tnum" {...tip(version.authors.map(nameOf).join(", "))}>
											{[
												version.name ? formatDateTime(version.createdAt) : undefined,
												// A restore records what was there, and then what it brought back.
												version.kind === "restore" ? "Restored" : versions[i - 1]?.kind === "restore" ? "Before a restore" : undefined,
												version.authors.map(nameOf).join(", "),
											]
												.filter(Boolean)
												.join(" · ")}
										</span>
									</Pressable>
									{!readOnly && (
										<IconButton
											type="button"
											size="icon-xs"
											label={`Name version of ${formatDateTime(version.createdAt)}`}
											{...tip("Name version")}
											onClick={() => setNaming(version.id)}
											className="absolute right-1 rounded-xs [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/version:opacity-100 [@media(hover:hover)]:group-focus-within/version:opacity-100"
											data-name-version=""
										>
											<Pencil {...uiIcon()} />
										</IconButton>
									)}
								</>
							)}
						</li>
					))}
				</ul>
				{next && (
					<div className="p-1.5 text-center">
						<Button type="button" size="sm" variant="ghost" disabled={loadingMore} onClick={() => void more()}>
							{loadingMore ? "Loading…" : "Show older versions"}
						</Button>
					</div>
				)}
			</div>
		</div>
	);
}

function HistoryFallenItem({ item, deletedBy }: { item: FallenText; deletedBy?: string | undefined }) {
	const { copied, failed, copy } = useCopyFeedback();
	return (
		<li className="rounded-sm border border-line border-l-2 border-l-yellow-glyph bg-yellow-soft px-2 py-1.5" data-fallen-text={item.id}>
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<p className="truncate text-meta font-medium text-ink">{item.place ? `Deleted ${sanitize(item.place)}` : "Deleted elsewhere"}</p>
					<p className="truncate text-meta text-subtle tnum">
						{deletedBy ? `${formatDateTime(item.at)} · ${deletedBy}` : formatDateTime(item.at)}
					</p>
				</div>
				<Button type="button" size="sm" variant="ghost" className="shrink-0" onClick={() => void copy(item.text)} data-copy-fallen="">
					{failed ? "Copy failed" : copied ? "Copied" : "Copy"}
				</Button>
			</div>
			<div className="mt-1">
				<FoldedText text={sanitize(item.text)} />
			</div>
		</li>
	);
}
