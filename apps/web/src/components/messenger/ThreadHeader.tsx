import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Ellipsis, Users } from "lucide-react";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { Link } from "react-router";
import { useApi } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { RELAY_ROOMS_KEY, relayRoomKey } from "../../lib/relay";
import type { RelayRoom } from "../../lib/types";
import { ShowSidebarButton, useTopBar } from "../../nodes/chrome/SidebarColumn";
import { tip } from "../../nodes/chrome/Tooltips";
import { uiIcon } from "../icons";
import { cn } from "../ui";
import { Button, IconButton } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { type ToastController, useToast } from "../ui/toast";
import { formatError, isManagedRoom } from "./helpers";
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

/** A copy says nothing when it worked, as everywhere; only a refused one has to be said. */
async function copyOrSay(text: string, what: string, toast: ToastController) {
	if (!(await copyText(text))) toast.show(`Couldn’t copy the ${what}.`);
}

/** The bar of a conversation: 44 px on the page ground, its name at the left and what can be done at the right. */
function HeaderBar({ embeddedInShell, onBack, children }: { embeddedInShell: boolean; onBack?: () => void; children: ReactNode }) {
	const topBar = useTopBar();
	return (
		<header
			className={cn(
				"flex h-11 min-w-0 shrink-0 items-center gap-3 border-b border-line bg-page pr-3 pl-4 max-sm:pl-3",
				embeddedInShell && topBar.className,
			)}
			{...(embeddedInShell ? topBar.attrs : {})}
		>
			{embeddedInShell && <ShowSidebarButton />}
			{onBack && (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					onClick={onBack}
					data-imessage-back=""
					className="gap-1 text-meta font-medium max-sm:h-11 md:hidden"
				>
					<ArrowLeft {...uiIcon(14)} />
					Conversations
				</Button>
			)}
			{children}
		</header>
	);
}

export function RoomHeader({
	room,
	memberCount,
	membersShown,
	onToggleMembers,
	onAskDelete,
	topicEditor,
	roomLink,
	onBack,
	embeddedInShell = false,
}: {
	room: RelayRoom;
	/** The rows under Agents, Bots and People in the rail. */
	memberCount: number;
	membersShown: boolean;
	onToggleMembers: () => void;
	onAskDelete: () => void;
	topicEditor: TopicEditorController;
	roomLink: string;
	onBack?: () => void;
	embeddedInShell?: boolean;
}) {
	const toast = useToast();
	const trigger = useRef<HTMLButtonElement>(null);
	/** Set by an item that puts the focus somewhere itself: the menu must not take it back to its button. */
	const focusMoved = useRef(false);
	const managed = isManagedRoom(room);

	return (
		<div data-imessage-header="" className="@container/room-hdr shrink-0">
			<HeaderBar embeddedInShell={embeddedInShell} onBack={onBack}>
				<div className="flex min-w-0 flex-1 items-center gap-3">
					<h2 className="min-w-0 truncate text-ui font-semibold text-ink" data-imessage-active-title="">
						#{room.name}
					</h2>
					{room.topic && !topicEditor.editing && (
						<span
							data-imessage-topic=""
							{...(embeddedInShell ? tip(room.topic) : { title: room.topic })}
							className="hidden min-w-0 flex-1 truncate text-meta text-muted @[420px]/room-hdr:block"
						>
							{room.topic}
						</span>
					)}
				</div>

				<div className="flex shrink-0 items-center gap-1">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={onToggleMembers}
						data-imessage-manage-members=""
						aria-pressed={membersShown}
						className={cn("px-2 max-sm:h-11", membersShown && "bg-hover text-ink")}
					>
						<Users {...uiIcon()} />
						<span className="max-sm:sr-only">Members</span>
						<span className="font-normal text-subtle tnum">{memberCount}</span>
					</Button>

					<DropdownMenu
						modal={false}
						onOpenChange={(open) => {
							if (open) focusMoved.current = false;
						}}
					>
						<DropdownMenuTrigger
							render={
								<IconButton
									ref={trigger}
									label="Room actions"
									data-imessage-room-menu=""
									className="max-sm:size-11 data-popup-open:bg-hover data-popup-open:text-ink"
								/>
							}
						>
							<Ellipsis {...uiIcon()} />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" finalFocus={() => !focusMoved.current}>
							{!managed && (
								<DropdownMenuItem
									data-imessage-edit-topic=""
									onClick={() => {
										focusMoved.current = true;
										topicEditor.startEdit(room.topic);
									}}
								>
									Edit topic
								</DropdownMenuItem>
							)}
							<DropdownMenuItem data-imessage-copy-link="" onClick={() => void copyOrSay(roomLink, "link", toast)}>
								Copy link
							</DropdownMenuItem>
							{!managed && (
								<>
									<DropdownMenuSeparator />
									<DropdownMenuItem
										variant="destructive"
										data-imessage-delete-room-ask=""
										onClick={() => {
											// The dialog gives the focus back to what had it: that must be the button, not an item that is gone.
											trigger.current?.focus();
											focusMoved.current = true;
											onAskDelete();
										}}
									>
										Delete room
									</DropdownMenuItem>
								</>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</HeaderBar>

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
						<Button type="submit" size="sm" disabled={topicEditor.saving} className="max-sm:h-11">
							{topicEditor.saving ? "Saving…" : "Save"}
						</Button>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={topicEditor.saving}
							onClick={topicEditor.cancelEdit}
							className="max-sm:h-11"
						>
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

export function DmHeader({ dm, onBack, embeddedInShell = false }: { dm: DmThread; onBack?: () => void; embeddedInShell?: boolean }) {
	const toast = useToast();
	const where = [dm.project !== "—" ? dm.project : "", dm.device].filter(Boolean).join(" · ");
	const facts = [dm.label, dm.title, where].filter(Boolean).join("\n");

	return (
		<div data-imessage-header="" className="shrink-0">
			<HeaderBar embeddedInShell={embeddedInShell} onBack={onBack}>
				<div className="flex min-w-0 flex-1 items-center gap-3" {...(embeddedInShell ? tip(facts) : { title: facts })}>
					<h2 className={cn("min-w-0 truncate text-ui font-semibold text-ink", !dm.named && "mono")} data-imessage-active-title="">
						{dm.label}
					</h2>
					{dm.title && <span className="min-w-0 flex-1 truncate text-meta text-muted">{dm.title}</span>}
				</div>

				<DropdownMenu modal={false}>
					<DropdownMenuTrigger
						render={
							<IconButton
								label="Conversation actions"
								data-imessage-room-menu=""
								className="max-sm:size-11 data-popup-open:bg-hover data-popup-open:text-ink"
							/>
						}
					>
						<Ellipsis {...uiIcon()} />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						{dm.recorded && (
							<DropdownMenuItem data-imessage-open-session="" render={<Link to={`/s/${encodeURIComponent(dm.sessionId)}`} />}>
								Open session
							</DropdownMenuItem>
						)}
						<DropdownMenuItem data-imessage-copy-session="" onClick={() => void copyOrSay(dm.sessionId, "session ID", toast)}>
							Copy session ID
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</HeaderBar>
		</div>
	);
}
