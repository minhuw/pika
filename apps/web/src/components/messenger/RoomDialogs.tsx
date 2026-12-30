import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useApi } from "../../lib/api";
import { deviceLabel } from "../../lib/devices";
import { RELAY_ROOMS_KEY, relayName, relayRoomKey, relayTitle, sessionLabel } from "../../lib/relay";
import type { LogicalProject, OnlineSession, RelayRoom } from "../../lib/types";
import { uiIcon } from "../icons";
import { useSigningOut } from "../Layout";
import { cx } from "../ui";
import { AlertDialog, AlertDialogClose, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle } from "../ui-shadcn/alert-dialog";
import { Button } from "../ui-shadcn/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui-shadcn/dialog";
import { Input } from "../ui-shadcn/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui-shadcn/select";
import { formatError, projectDisplayName, ROOM_NAME_RE, STATE_WORD } from "./helpers";
import { SessionName, StateDot } from "./primitives";
import type { PeerState } from "./types";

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
	const { signingOut } = useSigningOut();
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

	const recentQuery = useQuery({
		queryKey: ["sessions", "relay-picker"],
		queryFn: () => api.sessions({}, undefined, 30),
		enabled: !signingOut,
	});

	useEffect(() => {
		nameRef.current?.focus();
	}, []);

	const candidates = useMemo(() => {
		const list: { id: string; label: string; title?: string; named: boolean; project: string; state: PeerState }[] = [];
		const seen = new Set<string>();
		for (const s of sessions) {
			seen.add(s.id);
			list.push({
				id: s.id,
				label: relayName(s),
				title: relayTitle(s),
				named: Boolean(s.handle || s.name || s.title),
				project: s.project || "—",
				state: s.state,
			});
		}
		for (const rec of recentQuery.data?.items ?? []) {
			if (seen.has(rec.id)) continue;
			seen.add(rec.id);
			list.push({ id: rec.id, label: sessionLabel(rec), named: Boolean(rec.title), project: rec.project || "—", state: "offline" });
		}
		const q = filter.trim().toLowerCase();
		if (!q) return list;
		return list.filter(
			(item) =>
				item.label.toLowerCase().includes(q)
				|| (item.title?.toLowerCase().includes(q) ?? false)
				|| item.id.toLowerCase().includes(q)
				|| item.project.toLowerCase().includes(q),
		);
	}, [sessions, recentQuery.data, filter]);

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
					Coordinate sessions across repositories. Agents can also join with <code className="code-chip">/relay join</code>.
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
							value={roomName}
							onChange={(e) => {
								setRoomName(e.target.value);
								setFormError(null);
							}}
							placeholder="auth-sync"
							className="mono"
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
						<Select
							items={projectItems}
							value={projectId}
							onValueChange={(next) => setProjectId(next ?? "")}
						>
							<SelectTrigger
								id={roomProjectId}
								aria-label="Logical project (optional)"
								data-imessage-room-project-select=""
								size="sm"
							>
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
						<p className="mt-1 text-meta leading-[1.45] text-subtle">
							Multiple rooms can belong to the same Project. Room membership is strictly logical and never auto-pruned.
						</p>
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
									placeholder="Filter sessions"
									aria-label="Filter sessions for room"
									className="pl-7 text-meta"
								/>
							</div>
						)}
						{recentQuery.isError && (
							<div
								role="alert"
								className="mt-1.5 flex items-center justify-between gap-2 rounded-sm bg-red-soft px-2.5 py-1.5 text-meta text-red"
							>
								<span className="min-w-0 flex-1">Couldn’t load recent sessions: {formatError(recentQuery.error)}</span>
								<button
									type="button"
									onClick={() => void recentQuery.refetch()}
									className="shrink-0 font-medium underline hover:no-underline"
								>
									Retry
								</button>
							</div>
						)}
						{candidates.length === 0 ? (
							<p className="mt-2 text-meta text-subtle">
								{filter.trim() ? `No sessions matching “${filter.trim()}”.` : "No online or recent sessions available yet."}
							</p>
						) : (
							<ul className="mt-2 max-h-44 space-y-0.5 overflow-y-auto rounded-sm border border-line bg-soft/45 p-1">
								{candidates.map((s) => (
									<li key={s.id}>
										<label className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-ui transition-colors duration-[100ms] hover:bg-hover max-sm:min-h-11">
											<input
												type="checkbox"
												checked={members.has(s.id)}
												onChange={() =>
													setMembers((prev) => {
														const next = new Set(prev);
														if (!next.delete(s.id)) next.add(s.id);
														return next;
													})
												}
												className="accent-accent"
											/>
											<StateDot state={s.state} />
											<span className={cx("min-w-0 truncate font-medium text-ink", !s.named && "mono")}>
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

export function MessageSessionDialog({
	sessions,
	onCancel,
	onSelectSession,
}: {
	sessions: readonly OnlineSession[];
	onCancel: () => void;
	onSelectSession: (sessionId: string) => void;
}) {
	const api = useApi();
	const { signingOut } = useSigningOut();
	const filterRef = useRef<HTMLInputElement>(null);
	const [filter, setFilter] = useState("");
	const [customSessionId, setCustomSessionId] = useState("");

	const recentQuery = useQuery({
		queryKey: ["sessions", "relay-picker"],
		queryFn: () => api.sessions({}, undefined, 30),
		enabled: !signingOut,
	});

	const candidates = useMemo(() => {
		const list: { id: string; label: string; title?: string; named: boolean; project: string; device: string; state: PeerState }[] = [];
		const seen = new Set<string>();
		for (const s of sessions) {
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
		for (const rec of recentQuery.data?.items ?? []) {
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
		return list.filter(
			(item) =>
				item.label.toLowerCase().includes(q)
				|| (item.title?.toLowerCase().includes(q) ?? false)
				|| item.id.toLowerCase().includes(q)
				|| item.project.toLowerCase().includes(q)
				|| item.device.toLowerCase().includes(q),
		);
	}, [sessions, recentQuery.data, filter]);

	const onlineCandidates = useMemo(() => candidates.filter((c) => c.state !== "offline"), [candidates]);
	const offlineCandidates = useMemo(() => candidates.filter((c) => c.state === "offline"), [candidates]);

	const renderRow = (c: (typeof candidates)[number]) => {
		const meta = [c.project !== "—" ? c.project : "", c.device].filter(Boolean).join(" · ");
		return (
			<li key={c.id}>
				<button
					type="button"
					onClick={() => onSelectSession(c.id)}
					data-imessage-pick-session={c.id}
					className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors duration-[100ms] hover:bg-hover focus-visible:outline-2 focus-visible:outline-blue-glyph max-sm:min-h-11"
				>
					<StateDot state={c.state} />
					<span className="min-w-0 flex-1">
						<span className={cx("block truncate text-ui font-medium text-ink", !c.named && "mono")}>
							<SessionName label={c.label} title={c.title} />
						</span>
						{meta && (
							<span className="block truncate text-meta text-subtle">
								<span className="sr-only">{STATE_WORD[c.state]} · </span>
								{meta}
							</span>
						)}
					</span>
					<span className="shrink-0 text-meta text-subtle">{STATE_WORD[c.state]}</span>
				</button>
			</li>
		);
	};

	return (
		<Dialog open onOpenChange={(open) => !open && onCancel()}>
			<DialogContent initialFocus={filterRef} className="max-w-[460px]" data-imessage-dm-dialog="">
				<DialogTitle>Message session</DialogTitle>
				<DialogDescription className="mt-1">
					Send a direct relay message to an online or CLI session. Coordinate Cloud Bots via <code className="code-chip">@slug</code> in a <code className="code-chip">#room</code> instead.
				</DialogDescription>

				<div className="mt-4 space-y-3">
					<div className="relative flex items-center">
						<Search {...uiIcon(14)} className="pointer-events-none absolute left-2.5 text-subtle" />
						<Input
							ref={filterRef}
							type="search"
							value={filter}
							onChange={(e) => setFilter(e.target.value)}
							placeholder="Filter online or recent sessions…"
							aria-label="Filter sessions to message"
							className="pl-7"
						/>
					</div>

					<div className="max-h-60 space-y-2 overflow-y-auto rounded-sm border border-line bg-soft/45 p-1.5">
						{candidates.length === 0 ? (
							<p className="px-2 py-4 text-center text-meta text-subtle">
								{filter.trim() ? `No sessions matching “${filter.trim()}”.` : "No online or recent sessions yet."}
							</p>
						) : (
							<>
								{onlineCandidates.length > 0 && (
									<div>
										<div className="px-2 py-1 text-meta font-medium text-subtle">Online</div>
										<ul className="space-y-0.5">{onlineCandidates.map(renderRow)}</ul>
									</div>
								)}
								{offlineCandidates.length > 0 && (
									<div>
										<div className="px-2 py-1 text-meta font-medium text-subtle">Recent</div>
										<ul className="space-y-0.5">{offlineCandidates.map(renderRow)}</ul>
									</div>
								)}
							</>
						)}
					</div>

					<form
						className="flex items-center gap-1.5 border-t border-line pt-3"
						onSubmit={(event) => {
							event.preventDefault();
							const clean = customSessionId.trim();
							if (clean) onSelectSession(clean);
						}}
					>
						<Input
							type="text"
							value={customSessionId}
							onChange={(e) => setCustomSessionId(e.target.value)}
							placeholder="Or paste a session ID…"
							aria-label="Session ID to message"
							className="mono flex-1 text-meta placeholder:font-sans"
						/>
						<Button type="submit" variant="outline" disabled={!customSessionId.trim()}>
							Open
						</Button>
					</form>
				</div>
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
					Deletes <span className="mono text-ink">#{room.name}</span>, its room message history, and its memory. Sessions in the room
					are not stopped.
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
					<Button
						type="button"
						variant="destructive"
						disabled={deleting}
						onClick={() => void handleConfirm()}
						data-imessage-delete-room=""
					>
						{deleting ? "Deleting…" : "Delete room"}
					</Button>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
