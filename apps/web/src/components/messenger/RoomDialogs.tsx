import { type UseQueryResult, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useMemo, useRef, useState } from "react";
import { useApi } from "../../lib/api";
import { deviceLabel } from "../../lib/devices";
import { RELAY_ROOMS_KEY, relayName, relayRoomKey, relayTitle, sessionLabel } from "../../lib/relay";
import type { LogicalProject, OnlineSession, RelayRoom } from "../../lib/types";
import { uiIcon } from "../icons";
import { useSigningOut } from "../Layout";
import { cn } from "../ui";
import {
	AlertDialog,
	AlertDialogClose,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Pressable } from "../ui/pressable";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { formatError, projectDisplayName, ROOM_NAME_RE, STATE_WORD } from "./helpers";
import { SessionName, StateDot } from "./primitives";
import type { PeerState } from "./types";

interface AgentChoice {
	id: string;
	label: string;
	title?: string;
	named: boolean;
	project: string;
	device: string;
	state: PeerState;
}

/** Agents that can be chosen, the online ones first, then the recent ones; `taken` are those already there. */
function useAgentChoices(sessions: readonly OnlineSession[], filter: string, taken?: ReadonlySet<string>) {
	const api = useApi();
	const { signingOut } = useSigningOut();
	const recentQuery = useQuery({
		queryKey: ["sessions", "relay-picker"],
		queryFn: () => api.sessions({}, undefined, 30),
		enabled: !signingOut,
	});
	const recent = recentQuery.data?.items;

	const candidates = useMemo(() => {
		const list: AgentChoice[] = [];
		const seen = new Set<string>(taken);
		for (const s of sessions) {
			if (seen.has(s.id)) continue;
			seen.add(s.id);
			list.push({
				id: s.id,
				label: relayName(s),
				title: relayTitle(s),
				named: Boolean(s.handle || s.name || s.title),
				project: s.project || "—",
				device: deviceLabel(s),
				state: s.state,
			});
		}
		for (const rec of recent ?? []) {
			if (seen.has(rec.id)) continue;
			seen.add(rec.id);
			list.push({
				id: rec.id,
				label: sessionLabel(rec),
				named: Boolean(rec.title),
				project: rec.project || "—",
				device: deviceLabel(rec),
				state: "offline",
			});
		}
		const q = filter.trim().toLowerCase();
		if (!q) return list;
		return list.filter((item) =>
			[item.label, item.title, item.id, item.project, item.device].some((value) => value?.toLowerCase().includes(q)),
		);
	}, [sessions, recent, filter, taken]);

	return { recentQuery, candidates };
}

function RecentError({ query }: { query: UseQueryResult<unknown> }) {
	if (!query.isError) return null;
	return (
		<div
			role="alert"
			data-imessage-recent-sessions-error=""
			className="mt-1.5 flex items-center justify-between gap-2 rounded-sm bg-red-soft px-2.5 py-1.5 text-meta text-red"
		>
			<span className="min-w-0 flex-1">Couldn’t load recent agents: {formatError(query.error)}</span>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				onClick={() => void query.refetch()}
				className="font-medium underline hover:no-underline"
			>
				Retry
			</Button>
		</div>
	);
}

/**
 * One search over the online and the recent agents. A session ID that none of them has can be pasted into it: what
 * matches nothing and has no space is offered as one.
 */
function AgentPicker({
	inputRef,
	sessions,
	taken,
	takenText,
	searchLabel,
	disabled = false,
	onPick,
	pickAttr,
	children,
}: {
	inputRef: Ref<HTMLInputElement>;
	sessions: readonly OnlineSession[];
	taken?: ReadonlySet<string>;
	/** What to say about the ID of one that is there already. */
	takenText?: string;
	searchLabel: string;
	disabled?: boolean;
	onPick: (sessionId: string) => void;
	pickAttr: `data-${string}`;
	children?: ReactNode;
}) {
	const [filter, setFilter] = useState("");
	const { recentQuery, candidates } = useAgentChoices(sessions, filter, taken);
	const typed = filter.trim();
	const isTaken = taken?.has(typed) ?? false;
	const pastedId = candidates.length === 0 && !isTaken && /^\S+$/.test(typed) ? typed : undefined;
	const online = candidates.filter((c) => c.state !== "offline");
	const recent = candidates.filter((c) => c.state === "offline");

	const renderRow = (c: AgentChoice) => {
		const meta = [c.project !== "—" ? c.project : "", c.device].filter(Boolean).join(" · ");
		return (
			<li key={c.id}>
				<Pressable
					variant="row"
					disabled={disabled}
					onClick={() => onPick(c.id)}
					{...{ [pickAttr]: c.id }}
					className="flex gap-2 rounded-sm px-2 py-1.5 hover:bg-hover max-sm:min-h-11"
				>
					<StateDot state={c.state} />
					<span className="min-w-0 flex-1">
						<span className={cn("block truncate text-ui font-medium text-ink", !c.named && "mono")}>
							<SessionName label={c.label} title={c.title} />
						</span>
						{meta && <span className="block truncate text-meta text-subtle">{meta}</span>}
					</span>
					{c.state !== "offline" && <span className="shrink-0 text-meta text-subtle">{STATE_WORD[c.state]}</span>}
				</Pressable>
			</li>
		);
	};

	const renderGroup = (title: string, items: readonly AgentChoice[]) =>
		items.length > 0 && (
			<section aria-label={title}>
				<h3 className="px-2 py-1 text-meta font-medium text-subtle">{title}</h3>
				<ul className="space-y-0.5">{items.map(renderRow)}</ul>
			</section>
		);

	return (
		<form
			className="mt-3"
			onSubmit={(event) => {
				event.preventDefault();
				const only = pastedId ?? (typed && candidates.length === 1 ? candidates[0]?.id : undefined);
				if (only && !disabled) onPick(only);
			}}
		>
			<div className="relative flex items-center">
				<Search {...uiIcon(14)} className="pointer-events-none absolute left-2.5 text-subtle" />
				<Input
					ref={inputRef}
					type="search"
					value={filter}
					spellCheck={false}
					onChange={(e) => setFilter(e.target.value)}
					placeholder="Search agents or paste a session ID"
					aria-label={searchLabel}
					className="pl-7"
				/>
			</div>
			<RecentError query={recentQuery} />
			{children}
			<div className="mt-2 max-h-72 space-y-2 overflow-y-auto">
				{renderGroup("Online", online)}
				{renderGroup("Recent", recent)}
				{pastedId ? (
					<Pressable
						variant="row"
						disabled={disabled}
						onClick={() => onPick(pastedId)}
						{...{ [pickAttr]: pastedId }}
						data-imessage-pasted-session=""
						className="flex h-7 gap-1.5 rounded-sm px-2 text-ui text-ink hover:bg-hover max-sm:h-11"
					>
						<span className="shrink-0">Use session ID</span>
						<span className="mono min-w-0 truncate text-muted">{pastedId}</span>
					</Pressable>
				) : (
					candidates.length === 0 &&
					!recentQuery.isPending && (
						<p className="px-2 py-1.5 text-meta text-subtle">
							{isTaken ? takenText : typed ? `No agents match “${typed}”.` : "No online or recent agents."}
						</p>
					)
				)}
			</div>
		</form>
	);
}

export function NewRoomDialog({
	initialName,
	sessions,
	projects = [],
	onCancel,
	onCreated,
}: {
	initialName: string;
	sessions: readonly OnlineSession[];
	projects?: readonly LogicalProject[];
	onCancel: () => void;
	onCreated: (roomName: string) => void;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const roomNameId = useId();
	const roomTopicId = useId();
	const roomProjectId = useId();
	const nameRef = useRef<HTMLInputElement>(null);

	const [roomName, setRoomName] = useState(initialName);
	const [roomTopic, setRoomTopic] = useState("");
	const [projectId, setProjectId] = useState("");
	const [filter, setFilter] = useState("");
	const [members, setMembers] = useState<ReadonlySet<string>>(() => new Set());
	const [formError, setFormError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	const projectItems = useMemo<Record<string, string>>(() => {
		const map: Record<string, string> = { "": "None (unscoped)" };
		for (const project of projects) {
			map[project.id] = projectDisplayName(project);
		}
		return map;
	}, [projects]);

	const { recentQuery, candidates } = useAgentChoices(sessions, filter);

	useEffect(() => {
		nameRef.current?.focus();
	}, []);

	const handleSubmit = async () => {
		if (saving) return;
		const cleanName = roomName.trim().replace(/^#/, "");
		if (!ROOM_NAME_RE.test(cleanName)) {
			setFormError("Use 1–64 letters, digits, dots, hyphens, or underscores, such as auth-sync.");
			return;
		}
		setSaving(true);
		setFormError(null);
		try {
			const created = await api.saveRelayRoom({
				name: cleanName,
				...(roomTopic.trim() ? { topic: roomTopic.trim() } : {}),
				...(projectId ? { projectId } : {}),
				members: [...members],
			});
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY }),
				queryClient.invalidateQueries({ queryKey: relayRoomKey(created.room.name) }),
			]);
			onCreated(created.room.name);
		} catch (cause) {
			setFormError(formatError(cause));
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !saving && onCancel()}>
			<DialogContent initialFocus={nameRef} className="max-w-[460px]" data-dialog="new-room">
				<DialogTitle>New room</DialogTitle>
				<DialogDescription className="mt-1">
					Agents can also join with <code className="code-chip">/relay join</code>.
				</DialogDescription>
				<form
					data-imessage-room-form=""
					className="mt-4 space-y-3"
					onSubmit={(event) => {
						event.preventDefault();
						void handleSubmit();
					}}
				>
					<div>
						<label htmlFor={roomNameId} className="mb-1 block text-meta font-medium text-ink">
							Room name
						</label>
						<Input
							ref={nameRef}
							id={roomNameId}
							type="text"
							mono
							value={roomName}
							onChange={(e) => {
								setRoomName(e.target.value);
								setFormError(null);
							}}
							placeholder="auth-sync"
						/>
					</div>

					<div>
						<label htmlFor={roomTopicId} className="mb-1 block text-meta font-medium text-ink">
							Topic (optional)
						</label>
						<Input
							id={roomTopicId}
							type="text"
							value={roomTopic}
							onChange={(e) => setRoomTopic(e.target.value)}
							placeholder="What are these agents coordinating?"
						/>
					</div>

					<div>
						<label htmlFor={roomProjectId} className="mb-1 block text-meta font-medium text-ink">
							Logical project (optional)
						</label>
						<Select items={projectItems} value={projectId} onValueChange={(next) => setProjectId(next ?? "")}>
							<SelectTrigger id={roomProjectId} aria-label="Logical project (optional)" data-imessage-room-project-select="" size="sm">
								<SelectValue className="data-placeholder:text-ink" />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="">None (unscoped)</SelectItem>
								{projects.map((project) => (
									<SelectItem key={project.id} value={project.id}>
										{projectDisplayName(project)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					<fieldset className="min-w-0">
						<legend className="mb-1 text-meta font-medium text-ink">Initial members (optional)</legend>
						{(sessions.length > 0 || (recentQuery.data?.items.length ?? 0) > 0) && (
							<div className="relative flex items-center">
								<Search {...uiIcon(14)} className="pointer-events-none absolute left-2.5 text-subtle" />
								<Input
									type="search"
									value={filter}
									onChange={(e) => setFilter(e.target.value)}
									placeholder="Filter agents"
									aria-label="Filter agents for room"
									className="pl-7 text-meta"
								/>
							</div>
						)}
						<RecentError query={recentQuery} />
						{candidates.length === 0 ? (
							<p className="mt-2 text-meta text-subtle">
								{filter.trim() ? `No agents match “${filter.trim()}”.` : "No online or recent agents yet."}
							</p>
						) : (
							<ul className="mt-2 max-h-44 space-y-0.5 overflow-y-auto rounded-sm border border-line bg-soft/45 p-1">
								{candidates.map((s) => (
									<li key={s.id}>
										<label className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-ui transition-colors duration-[100ms] hover:bg-hover max-sm:min-h-11">
											<Checkbox
												aria-label={`${s.label} ${s.title ?? ""}`.trim()}
												checked={members.has(s.id)}
												onCheckedChange={() =>
													setMembers((prev) => {
														const next = new Set(prev);
														if (!next.delete(s.id)) next.add(s.id);
														return next;
													})
												}
											/>
											<StateDot state={s.state} />
											<span className={cn("min-w-0 truncate font-medium text-ink", !s.named && "mono")}>
												<SessionName label={s.label} title={s.title} />
											</span>
											<span className="ml-auto shrink-0 text-meta text-subtle">{s.project}</span>
										</label>
									</li>
								))}
							</ul>
						)}
					</fieldset>

					{formError && (
						<p role="alert" className="text-meta text-red">
							{formError}
						</p>
					)}

					<DialogFooter>
						<Button type="button" variant="outline" disabled={saving} onClick={onCancel}>
							Cancel
						</Button>
						<Button type="submit" disabled={saving || !roomName.trim()} data-imessage-create-room="">
							{saving ? "Creating…" : "Create room"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

export function MessageAgentDialog({
	sessions,
	onCancel,
	onSelectSession,
}: {
	sessions: readonly OnlineSession[];
	onCancel: () => void;
	onSelectSession: (sessionId: string) => void;
}) {
	const searchRef = useRef<HTMLInputElement>(null);
	return (
		<Dialog open onOpenChange={(open) => !open && onCancel()}>
			<DialogContent initialFocus={searchRef} className="max-w-[460px]" data-imessage-dm-dialog="">
				<DialogTitle>Message an agent</DialogTitle>
				<AgentPicker
					inputRef={searchRef}
					sessions={sessions}
					searchLabel="Agent to message"
					onPick={onSelectSession}
					pickAttr="data-imessage-pick-session"
				/>
			</DialogContent>
		</Dialog>
	);
}

export function AddAgentDialog({
	room,
	onlineSessions,
	memberBusyId,
	onAdd,
	onCancel,
}: {
	room: RelayRoom;
	onlineSessions: readonly OnlineSession[];
	memberBusyId: string | null;
	onAdd: (sessionId: string) => Promise<void>;
	/** Also called once an agent was added. */
	onCancel: () => void;
}) {
	const searchRef = useRef<HTMLInputElement>(null);
	const [adding, setAdding] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const memberIds = useMemo(() => new Set(room.members.map((m) => m.sessionId)), [room.members]);

	const add = async (sessionId: string) => {
		setAdding(true);
		setError(null);
		try {
			await onAdd(sessionId);
			onCancel();
		} catch (cause) {
			setError(formatError(cause));
		} finally {
			setAdding(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !adding && onCancel()}>
			<DialogContent initialFocus={searchRef} className="max-w-[460px]" data-imessage-add-members="">
				<DialogTitle>Add agent to #{room.name}</DialogTitle>
				<AgentPicker
					inputRef={searchRef}
					sessions={onlineSessions}
					taken={memberIds}
					takenText="This agent is in the room already."
					searchLabel="Agent to add"
					disabled={adding || memberBusyId !== null}
					onPick={(sessionId) => void add(sessionId)}
					pickAttr="data-imessage-toggle-member"
				>
					{error && (
						<p role="alert" data-imessage-add-error="" className="mt-2 text-meta text-red">
							{error}
						</p>
					)}
				</AgentPicker>
			</DialogContent>
		</Dialog>
	);
}

export function DeleteRoomDialog({
	room,
	onCancel,
	onDelete,
}: {
	room: RelayRoom;
	onCancel: () => void;
	onDelete: (roomName: string) => Promise<void>;
}) {
	const cancelRef = useRef<HTMLButtonElement>(null);
	const [deleting, setDeleting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		cancelRef.current?.focus();
	}, []);

	const handleConfirm = async () => {
		if (deleting) return;
		setDeleting(true);
		setError(null);
		try {
			await onDelete(room.name);
		} catch (cause) {
			setError(formatError(cause));
		} finally {
			setDeleting(false);
		}
	};

	return (
		<AlertDialog open onOpenChange={(open) => !open && !deleting && onCancel()}>
			<AlertDialogContent initialFocus={cancelRef} className="max-w-[440px]" data-dialog="delete-room">
				<AlertDialogTitle>Delete #{room.name}?</AlertDialogTitle>
				<AlertDialogDescription>
					Deletes <span className="mono text-ink">#{room.name}</span>, its room message history, and its memory. Sessions in the room are
					not stopped.
				</AlertDialogDescription>
				{error && (
					<p role="alert" data-imessage-delete-error="" className="mt-3 text-meta text-red">
						{error}
					</p>
				)}
				<AlertDialogFooter>
					<AlertDialogClose render={<Button ref={cancelRef} type="button" variant="outline" disabled={deleting} onClick={onCancel} />}>
						Cancel
					</AlertDialogClose>
					<Button type="button" variant="destructive" disabled={deleting} onClick={() => void handleConfirm()} data-imessage-delete-room="">
						{deleting ? "Deleting…" : "Delete room"}
					</Button>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
