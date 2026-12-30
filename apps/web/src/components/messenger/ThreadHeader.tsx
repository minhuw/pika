import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Copy, Folder, Pencil, Plus, Trash2, Users } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";
import { Link } from "react-router";
import { useApi } from "../../lib/api";
import { useCopyFeedback } from "../../lib/clipboard";
import { plural } from "../../lib/format";
import { RELAY_ROOMS_KEY, relayName, relayRoomKey, relayTitle, shortId } from "../../lib/relay";
import type { LogicalProject, RelayRoom } from "../../lib/types";
import { ShowSidebarButton, useTopBar } from "../../nodes/chrome/SidebarColumn";
import { tip } from "../../nodes/chrome/Tooltips";
import { uiIcon } from "../icons";
import { ModelMark } from "../ModelName";
import { cx } from "../ui";
import { Button } from "../ui-shadcn/button";
import { Input } from "../ui-shadcn/input";
import { formatError, isManagedRoom, projectDisplayName, roomLogicalProjectId, STATE_WORD } from "./helpers";
import { RepBadge, SessionName, StateDot } from "./primitives";
import type { DmThread } from "./types";

export interface TopicEditorController {
	editing: boolean;
	draft: string;
	saving: boolean;
	error: string | null;
	startEdit: (currentTopic?: string) => void;
	cancelEdit: () => void;
	setDraft: (value: string) => void;
	save: (roomName: string) => Promise<void>;
}

export function useTopicEditor({
	resolvedKey,
	resolvedKeyRef,
}: {
	resolvedKey: string;
	resolvedKeyRef: RefObject<string>;
}): TopicEditorController {
	const api = useApi();
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState(false);
	const [draft, setDraftState] = useState("");
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// Reset synchronously on thread switch so a click right after commit is not undone.
	const [prevKey, setPrevKey] = useState(resolvedKey);
	if (prevKey !== resolvedKey) {
		setPrevKey(resolvedKey);
		setEditing(false);
		setError(null);
	}

	const save = async (roomName: string) => {
		if (saving) return;
		const targetKey = `room:${roomName}`;
		setSaving(true);
		setError(null);
		try {
			const trimmed = draft.trim();
			await api.saveRelayRoom({ name: roomName, topic: trimmed || null });
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY }),
				queryClient.invalidateQueries({ queryKey: relayRoomKey(roomName) }),
			]);
			if (resolvedKeyRef.current === targetKey) {
				setEditing(false);
			}
		} catch (cause) {
			if (resolvedKeyRef.current === targetKey) {
				setError(formatError(cause));
			}
		} finally {
			setSaving(false);
		}
	};

	return {
		editing,
		draft,
		saving,
		error,
		startEdit: (currentTopic) => {
			setDraftState(currentTopic ?? "");
			setError(null);
			setEditing(true);
		},
		cancelEdit: () => {
			setEditing(false);
			setError(null);
		},
		setDraft: (value) => {
			setDraftState(value);
			setError(null);
		},
		save,
	};
}

export function RoomHeader({
	room,
	projectsById,
	roomView,
	onRoomViewChange,
	managingMembers,
	onToggleMembers,
	onAskDelete,
	topicEditor,
	onBack,
	embeddedInShell = false,
}: {
	room: RelayRoom;
	projectsById?: ReadonlyMap<string, LogicalProject>;
	roomView: "messages" | "board";
	onRoomViewChange: (next: "messages" | "board") => void;
	managingMembers: boolean;
	onToggleMembers: () => void;
	onAskDelete: () => void;
	topicEditor: TopicEditorController;
	onBack?: () => void;
	embeddedInShell?: boolean;
}) {
	const topBar = useTopBar();
	const onlineMemberCount = room.members.filter((m) => m.online || m.state !== "offline").length;
	const repMember = room.representative
		? room.members.find((m) => m.sessionId === room.representative)
		: undefined;
	const managed = isManagedRoom(room);
	const logicalProjectId = roomLogicalProjectId(room);
	const logicalProject = logicalProjectId ? projectsById?.get(logicalProjectId) : undefined;
	const logicalProjectLabel = logicalProjectId
		? logicalProject
			? projectDisplayName(logicalProject)
			: logicalProjectId
		: null;

	return (
		<div data-imessage-header="" className="@container/room-hdr shrink-0">
			<header
				className={cx("flex h-11 min-w-0 items-center gap-2 border-b border-line bg-page px-4 max-sm:px-3", embeddedInShell && topBar.className)}
				{...(embeddedInShell ? topBar.attrs : {})}
			>
				{embeddedInShell && <ShowSidebarButton />}
				{onBack && (
					<button
						type="button"
						onClick={onBack}
						data-imessage-back=""
						className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm px-2 text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11 md:hidden"
					>
						<ArrowLeft {...uiIcon(14)} />
						Threads
					</button>
				)}

				<div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
					<h2
						className="min-w-0 shrink truncate text-ui leading-5 font-semibold text-ink"
						data-imessage-active-title=""
					>
						#{room.name}
					</h2>

					{logicalProjectId && logicalProjectLabel && (
						<span
							data-imessage-room-project={logicalProjectId}
							title={`Logical project scope: ${logicalProjectLabel} (decoupled from physical checkouts)`}
							className="inline-flex h-5 max-w-[22ch] shrink-0 items-center gap-1 rounded-xs bg-soft px-1.5 text-meta leading-none font-medium text-muted"
						>
							<Folder {...uiIcon(14)} className="shrink-0 text-subtle" />
							<span className="truncate">{logicalProjectLabel}</span>
						</span>
					)}

					{!topicEditor.editing && (
						<div className="hidden min-w-0 flex-1 items-center gap-1.5 @[520px]/room-hdr:flex">
							<span className="shrink-0 text-line-strong" aria-hidden="true">
								·
							</span>
							{room.topic ? (
								managed ? (
									<span data-imessage-topic="" className="min-w-0 truncate text-meta text-muted">
										{room.topic}
									</span>
								) : (
									<>
										<span
											onClick={() => topicEditor.startEdit(room.topic)}
											data-imessage-topic=""
											title="Click to edit topic"
											className="min-w-0 cursor-pointer truncate text-meta text-muted transition-colors duration-[120ms] hover:text-ink"
										>
											{room.topic}
										</span>
										<button
											type="button"
											onClick={() => topicEditor.startEdit(room.topic)}
											data-imessage-edit-topic=""
											aria-label="Edit topic"
											{...tip("Edit topic")}
											className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-subtle transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
										>
											<Pencil {...uiIcon(14)} />
										</button>
									</>
								)
							) : managed ? (
								<span className="min-w-0 truncate text-meta text-subtle">
									{room.kind === "workspace" ? "Workspace room" : "Project peer room"}
								</span>
							) : (
								<button
									type="button"
									onClick={() => topicEditor.startEdit(room.topic)}
									data-imessage-edit-topic=""
									aria-label="Add topic"
									className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-meta text-subtle transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
								>
									<Plus {...uiIcon(14)} />
									<span>Add topic</span>
								</button>
							)}
						</div>
					)}
				</div>

				<div className="ml-auto flex shrink-0 items-center gap-1.5">
					<div className="hidden items-center gap-2 pr-1 text-meta text-subtle @[780px]/room-hdr:flex">
						<span className="tnum shrink-0">
							{plural(room.members.length, "member")} · {onlineMemberCount} online
						</span>
						{repMember && (
							<span className="inline-flex max-w-[200px] min-w-0 items-center gap-1">
								<span>Rep:</span>
								<span className="truncate font-medium text-ink">
									<SessionName label={relayName(repMember)} title={relayTitle(repMember)} />
								</span>
								<RepBadge />
							</span>
						)}
					</div>

					<div
						role="group"
						aria-label="Room view"
						className="inline-flex h-7 items-center rounded-sm bg-soft p-0.5 text-meta max-sm:h-11"
					>
						{(
							[
								["messages", "Messages"],
								["board", "Board"],
							] as const
						).map(([val, label]) => {
							const active = roomView === val;
							return (
								<button
									key={val}
									type="button"
									aria-pressed={active}
									onClick={() => onRoomViewChange(val)}
									className={cx(
										"inline-flex h-6 items-center rounded-xs px-2 font-medium transition-colors duration-[120ms] max-sm:h-full",
										active ? "bg-raised text-ink" : "text-muted hover:text-ink",
									)}
								>
									{label}
								</button>
							);
						})}
					</div>

					<button
						type="button"
						onClick={onToggleMembers}
						data-imessage-manage-members=""
						aria-expanded={managingMembers}
						{...tip("Room members")}
						className={cx(
							"inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-meta font-medium whitespace-nowrap transition-colors duration-[120ms] max-sm:h-11",
							managingMembers ? "bg-hover text-ink" : "text-muted hover:bg-hover hover:text-ink",
						)}
					>
						<Users {...uiIcon(14)} />
						<span className="max-sm:sr-only">Members</span>
						<span className="tnum text-meta text-subtle">{room.members.length}</span>
					</button>

					{!managed && (
						<button
							type="button"
							onClick={onAskDelete}
							data-imessage-delete-room-ask=""
							aria-label={`Delete room #${room.name}`}
							{...tip("Delete room")}
							className="inline-flex size-7 items-center justify-center rounded-sm text-subtle transition-colors duration-[120ms] hover:bg-red-soft hover:text-red max-sm:size-11"
						>
							<Trash2 {...uiIcon(14)} />
						</button>
					)}
				</div>
			</header>

			{!managed && topicEditor.editing && (
				<div className="border-b border-line bg-soft/65 px-4 py-2 max-sm:px-3">
					<form
						data-imessage-topic-form=""
						className="flex flex-wrap items-center gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							void topicEditor.save(room.name);
						}}
					>
						<span className="shrink-0 text-meta font-medium text-muted">Topic</span>
						<Input
							type="text"
							value={topicEditor.draft}
							onChange={(e) => topicEditor.setDraft(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape") {
									e.preventDefault();
									topicEditor.cancelEdit();
								}
							}}
							placeholder="What are these agents coordinating?"
							aria-label="Room topic"
							autoFocus
							className="min-w-[200px] flex-1"
						/>
						<Button type="submit" size="sm" disabled={topicEditor.saving}>
							{topicEditor.saving ? "Saving…" : "Save"}
						</Button>
						<Button type="button" variant="outline" size="sm" disabled={topicEditor.saving} onClick={topicEditor.cancelEdit}>
							Cancel
						</Button>
						{topicEditor.error && (
							<span role="alert" data-imessage-topic-error="" className="w-full text-meta text-red">
								{topicEditor.error}
							</span>
						)}
					</form>
				</div>
			)}
		</div>
	);
}

export function DmHeader({
	dm,
	onBack,
	embeddedInShell = false,
}: {
	dm: DmThread;
	onBack?: () => void;
	embeddedInShell?: boolean;
}) {
	const topBar = useTopBar();
	const { copied: copiedDmId, copy: copyDmId, reset: resetCopy } = useCopyFeedback(1_600);
	useEffect(() => {
		resetCopy();
	}, [dm.sessionId, resetCopy]);

	return (
		<header
			data-imessage-header=""
			className={cx("flex h-11 shrink-0 items-center gap-2 border-b border-line bg-page px-4 max-sm:px-3", embeddedInShell && topBar.className)}
			{...(embeddedInShell ? topBar.attrs : {})}
		>
			{embeddedInShell && <ShowSidebarButton />}
			{onBack && (
				<button
					type="button"
					onClick={onBack}
					data-imessage-back=""
					className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm px-2 text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11 md:hidden"
				>
					<ArrowLeft {...uiIcon(14)} />
					Threads
				</button>
			)}

			<StateDot state={dm.state} />

			<h2
				className="flex min-w-0 items-center gap-1.5 text-ui leading-5 font-semibold text-ink"
				data-imessage-active-title=""
			>
				{dm.recorded ? (
					<Link
						to={`/s/${encodeURIComponent(dm.sessionId)}`}
						className={cx(
							"min-w-0 truncate underline decoration-line underline-offset-[3px] hover:decoration-accent",
							!dm.named && "mono",
						)}
					>
						<SessionName label={dm.label} title={dm.title} />
					</Link>
				) : (
					<span className={cx("min-w-0 truncate", !dm.named && "mono")}>
						<SessionName label={dm.label} title={dm.title} />
					</span>
				)}
			</h2>

			<div className="flex min-w-0 items-center gap-2 text-meta text-subtle max-sm:hidden">
				<span className="font-medium text-muted">{STATE_WORD[dm.state]}</span>
				{dm.project !== "—" && <span className="truncate">{dm.project}</span>}
				{dm.device && <span className="truncate">{dm.device}</span>}
				{dm.model && (
					<span className="inline-flex shrink-0 items-center gap-1">
						<span className="mono text-meta">{dm.model}</span>
						<ModelMark model={dm.model} size={14} />
					</span>
				)}
			</div>

			<button
				type="button"
				onClick={() => void copyDmId(dm.sessionId)}
				title={`Copy session ID ${dm.sessionId}`}
				aria-label={copiedDmId ? "Copied session ID" : `Copy session ID ${dm.sessionId}`}
				className="mono ml-auto inline-flex h-7 shrink-0 items-center gap-1 rounded-sm px-2 text-meta text-subtle transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11"
			>
				<span>{shortId(dm.sessionId)}</span>
				{copiedDmId ? <Check {...uiIcon(14)} /> : <Copy {...uiIcon(14)} />}
			</button>
		</header>
	);
}
