import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useNavigate } from "react-router";
import { PikaLink as Link } from "../components/PikaLink";
import { Icon } from "../components/icons";
import { BUTTON, ConfirmDialog, cx, Pill } from "../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
} from "../components/ui-shadcn/dropdown-menu";
import { useApi } from "../lib/api";
import { extractCloudSessionActiveError } from "../lib/cloud";
import { isCloudDevice } from "../lib/devices";
import { formatCount, plural } from "../lib/format";
import type { SessionSummary } from "../lib/types";
import { useOptionalWorkspaceRuntime } from "../nodes/runtime";

/** Whether the session is hidden through a recorded ancestor rather than by its own flag. */
function hiddenByAncestor(session: SessionSummary): boolean {
	return Boolean(session.hidden && session.hiddenBy && session.hiddenBy !== session.id);
}

/** Badge marking sessions hosted by Pika Cloud (`session.device === "__cloud__"`). */
export function CloudRuntimeBadge({ session }: { session: Pick<SessionSummary, "device"> }) {
	if (!isCloudDevice(session.device)) return null;
	return (
		<span className="flex shrink-0" data-cloud-runtime-badge="" title="Hosted in Pika Cloud">
			<Pill tone="neutral">Cloud</Pill>
		</span>
	);
}

/** The owner's "Hidden from public" badge; public responses never mark sessions, and public pages show nothing. */
export function HiddenBadge({ session }: { session: SessionSummary }) {
	const api = useApi();
	if (api.publicView || !session.hidden) return null;
	const title = hiddenByAncestor(session)
		? "Hidden from public with the session that started it; visitors cannot see it even when its project is published"
		: "Hidden from public: visitors cannot see it, or the sessions it started, even when its project is published";
	return (
		<span className="flex shrink-0" data-hidden-badge="" title={title}>
			<Pill tone="yellow">Hidden from public</Pill>
		</span>
	);
}

/** Secondary session management actions (export, public visibility, deletion) tucked into a Base UI `⋯` overflow menu. */
export function SessionManageActions({ session, exportUrl }: { session: SessionSummary; exportUrl?: string }) {
	const api = useApi();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [menuOpen, setMenuOpen] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	if (api.publicView) return null;

	const toggle = async () => {
		setBusy(true);
		setError(null);
		try {
			const updated = await api.setSessionHidden(session.id, !session.hidden);
			queryClient.setQueryData(["session", session.id], (old: object | undefined) => (old ? { ...old, ...updated } : old));
			// The flag also marks its descendants, in lists, trees, and the publishing counts.
			void queryClient.invalidateQueries();
		} catch (cause) {
			setError(`Could not change its visibility: ${cause instanceof Error ? cause.message : String(cause)}`);
		} finally {
			setBusy(false);
		}
	};

	const ancestorHidden = hiddenByAncestor(session);
	const resumeTarget = session.cloudConversationId
		? {
				path: `/workspace/cloud/${encodeURIComponent(session.cloudConversationId)}`,
				title: "Open this Cloud Conversation in Workspace",
			}
		: isCloudDevice(session.device) || session.kind === "conversation"
			? null
			: session.device
				? {
						path: `/workspace/${encodeURIComponent(session.device)}?resume=${encodeURIComponent(session.id)}`,
						title: `Resume this session on ${session.device} in Workspace`,
					}
				: null;

	return (
		<>
			{ancestorHidden && (
				<span className="inline-flex h-8 items-center px-1 text-[12.5px] text-muted" data-hidden-by={session.hiddenBy}>
					Hidden with&nbsp;
					<Link to={`/s/${encodeURIComponent(session.hiddenBy!)}`} className="text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink">
						the session that started it
					</Link>
				</span>
			)}
			<div className="relative" data-filter-menu={menuOpen ? "" : undefined}>
				<button
					ref={triggerRef}
					type="button"
					aria-label="Session actions"
					aria-haspopup="menu"
					aria-expanded={menuOpen}
					onClick={() => setMenuOpen((current) => !current)}
					className={cx(BUTTON.secondary, "w-8 justify-center px-0")}
					title="Session actions"
					data-session-actions=""
				>
					<svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
						<circle cx="3.25" cy="8" r="1.25" />
						<circle cx="8" cy="8" r="1.25" />
						<circle cx="12.75" cy="8" r="1.25" />
					</svg>
				</button>
				{menuOpen && (
					<DropdownMenu
						open
						modal={false}
						onOpenChange={(next, details) => {
							if (next) return;
							if (details.reason === "outside-press" && triggerRef.current?.contains(details.event.target as Node)) return;
							setMenuOpen(false);
						}}
					>
						<DropdownMenuContent
							anchor={triggerRef.current}
							align="end"
							sideOffset={4}
							finalFocus={false}
							aria-label="Session actions"
							data-filter-menu=""
							className="min-w-[200px]"
						>
							{resumeTarget && (
								<DropdownMenuItem
									onClick={() => {
										setMenuOpen(false);
										navigate(resumeTarget.path);
									}}
									data-action="resume-in-workspace"
									title={resumeTarget.title}
								>
									<DropdownMenuIcon>
										<Icon name="sparkle" size={13} />
									</DropdownMenuIcon>
									Resume in Workspace
								</DropdownMenuItem>
							)}
							{exportUrl && (
								<DropdownMenuItem
									render={
										<a
											href={exportUrl}
											download
											title={`Export all ${formatCount(session.entryCount)} entries as JSONL`}
										/>
									}
									onClick={() => setMenuOpen(false)}
								>
									<DropdownMenuIcon>
										<Icon name="download" size={13} />
									</DropdownMenuIcon>
									Export JSONL
								</DropdownMenuItem>
							)}
							{!ancestorHidden && (
								<DropdownMenuItem
									disabled={busy}
									aria-pressed={Boolean(session.hidden)}
									onClick={() => {
										setMenuOpen(false);
										void toggle();
									}}
									data-action="toggle-hidden"
									title={
										session.hidden
											? "Visitors can see it again when its project is published"
											: "Visitors cannot see it, or the sessions it started, even when its project is published"
									}
								>
									<DropdownMenuIcon>
										<Icon name="eye" size={13} />
									</DropdownMenuIcon>
									{session.hidden ? "Show in public" : "Hide from public"}
								</DropdownMenuItem>
							)}
							{(exportUrl || !ancestorHidden) && <DropdownMenuSeparator />}
							<DropdownMenuItem
								variant="destructive"
								onClick={() => {
									setMenuOpen(false);
									setDeleting(true);
								}}
								data-action="delete-session"
							>
								<DropdownMenuIcon>
									<Icon name="trash" size={13} />
								</DropdownMenuIcon>
								Delete…
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</div>
			{error && (
				<span role="alert" className="text-[13px] text-red">
					{error}
				</span>
			)}
			{deleting && <DeleteSessionDialog session={session} onCancel={() => setDeleting(false)} />}
		</>
	);
}

function DeleteSessionDialog({ session, onCancel }: { session: SessionSummary; onCancel: () => void }) {
	const api = useApi();
	const runtime = useOptionalWorkspaceRuntime();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const count = useQuery({ queryKey: ["deletion", "session", session.id], queryFn: () => api.sessionDeletion(session.id), gcTime: 0 });
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [cloudConflict, setCloudConflict] = useState<{ conversationId?: string; message: string } | null>(null);
	const sessions = count.data?.deletedSessions;

	const confirm = async () => {
		setBusy(true);
		setError(null);
		setCloudConflict(null);
		try {
			await api.deleteSession(session.id);
		} catch (cause) {
			const activeCloud = extractCloudSessionActiveError(cause, session.cloudConversationId);
			if (activeCloud) {
				setCloudConflict(activeCloud);
			} else {
				setError(cause instanceof Error ? cause.message : String(cause));
			}
			setBusy(false);
			return;
		}
		// Owner-first recursive delete succeeded; best-effort clean up the live agent on the origin node if connected.
		if (runtime?.client && session.device && !isCloudDevice(session.device) && runtime.client.channel(session.device)) {
			await runtime.client.deleteAgent(session.device, session.id).catch(() => {});
		}
		// Every page refetches when it next shows; nothing refetches now, so the deleted session is not fetched again.
		void queryClient.invalidateQueries({ refetchType: "none" });
		// Go to the parent only when it is still recorded: it may never have been uploaded, or have gone with this
		// session when their links form a cycle. Otherwise go to the session list.
		const parent = session.parentSessionId;
		let target = "/";
		if (parent && parent !== session.id) {
			try {
				await queryClient.fetchQuery({ queryKey: ["session", parent], queryFn: () => api.session(parent) });
				target = `/s/${encodeURIComponent(parent)}`;
			} catch {
				queryClient.removeQueries({ queryKey: ["session", parent], exact: true });
			}
		}
		queryClient.removeQueries({ queryKey: ["session", session.id] });
		navigate(target);
	};

	return (
		<ConfirmDialog
			title={`Delete ${session.title || "this session"}?`}
			confirmLabel={sessions === undefined ? "Delete" : `Delete ${plural(sessions, "session")}`}
			busy={count.isPending}
			locked={busy}
			onConfirm={() => void confirm()}
			onCancel={onCancel}
		>
			<div data-dialog="delete-session">
				{count.isPending ? (
					"Counting the sessions it started…"
				) : count.isError ? (
					"pika could not count the sessions this one started; deleting it deletes them too."
				) : sessions === 1 ? (
					"This deletes the session, its captured requests, and its search entries."
				) : (
					<>
						This deletes {plural(sessions!, "session")}: this one and the {plural(sessions! - 1, "session")} it started (subagents and Herder steps), with their captured requests and search entries.
					</>
				)}{" "}
				<strong className="font-medium text-ink">It cannot be undone.</strong> A pi that is still running this session keeps working, but pika discards what it uploads, and deletes the sessions it starts later as they arrive.
				{cloudConflict && (
					<div role="alert" className="mt-2 rounded-[6px] border border-red/25 bg-red-soft px-3 py-2 text-[12px] text-red" data-cloud-session-active-error="">
						<p>{cloudConflict.message}</p>
						<Link
							to={cloudConflict.conversationId ? `/workspace/cloud/${encodeURIComponent(cloudConflict.conversationId)}` : "/workspace/cloud"}
							onClick={onCancel}
							data-cloud-session-active-link=""
							className="mt-1 inline-block font-medium text-ink underline decoration-ink/40 underline-offset-[3px] hover:decoration-ink"
						>
							Open Cloud Conversation
						</Link>
					</div>
				)}
				{error && (
					<div role="alert" className="mt-2 text-red">
						Could not delete it: {error}
					</div>
				)}
			</div>
		</ConfirmDialog>
	);
}
