/** Who is in the document, and whether what was written is safe. */
import { type ConnectionState, createStore, type DocumentSession, type PresenceEntry, type Store } from "@pika/documents";
import { PanelRight } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { uiIcon } from "../components/icons";
import { cn, IconButton, Pressable } from "../components/ui";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { edits, losesEdits, notSaved } from "./held";
import { useStore } from "./hooks";
import type { DocumentAgents } from "./host";
import { useCellDrafts } from "./modes/table/cells";
import { useLeft, useOutboxErrors } from "./OnlyHere";
import { AuthorMark } from "./parts";
import { sameAgent } from "./ThreadNote";

/** Saving is usually over sooner; words that flash with every key would be noise. */
const SAVING_DELAY_MS = 1_000;

const NONE: Store<readonly never[]> = createStore<readonly never[]>([]);
const ZERO = createStore<number | undefined>(0);
/** `listed` is refused, or left of a deleted document. `waiting` is still to be sent; undefined where text was typed into the document itself. */
export interface OnlyHere {
	listed: number;
	waiting: number | undefined;
	errors?: number;
	otherCount?: number;
}

function useOtherCount(session: DocumentSession): number {
	const holderStore = session.holder;
	return useSyncExternalStore(
		(listener) => {
			if (!holderStore) return () => {};
			let stopCount: (() => void) | undefined;
			const bind = () => {
				stopCount?.();
				stopCount = holderStore.get().otherCount.subscribe(listener);
			};
			bind();
			const stopHolder = holderStore.subscribe(() => {
				bind();
				listener();
			});
			return () => {
				stopCount?.();
				stopHolder();
			};
		},
		() => holderStore?.get().otherCount.get() ?? 0,
	);
}

export function useOnlyHere(session: DocumentSession): OnlyHere {
	const { table } = session;
	const allRefused = useStore<readonly { changeId: string }[]>(table?.refusedEdits ?? NONE);
	const left = useLeft(session);
	const errors = useOutboxErrors(session).length;
	const otherCount = useOtherCount(session);
	const waiting = useStore(session.waitingEdits ?? ZERO);
	const drafts = useCellDrafts(session.holder);
	const draftIds = new Set(drafts.map((d) => d.id));
	const refused = allRefused.filter((e) => !draftIds.has(e.changeId)).length;
	// One list, one count: `left` already includes refused comments, lost texts, outbox errors, returned fields/titles, and unposted drafts on deleted docs.
	return { listed: left.length + refused + drafts.length, waiting, errors, otherCount };
}

const inAnotherWindow = (n: number): string => `${edits(n)} ${n === 1 ? "waits" : "wait"} in another window`;

export function connectionWords(
	connection: ConnectionState,
	{ listed, waiting, errors = 0, otherCount = 0 }: OnlyHere = { listed: 0, waiting: 0 },
): { text: string; tone: "quiet" | "warn" | "error"; detail: string } {
	const { state, unsavedUpdates: unsaved, persistedLocally } = connection;
	if (state === "rejected") {
		const isDeleted = connection.error?.code === "deleted";
		// A deleted document lists also what was still to be sent.
		const count = waiting === undefined ? 0 : isDeleted ? listed : listed + waiting;
		const text = count > 0 ? notSaved(count) : unsaved > 0 ? notSaved(undefined) : isDeleted ? "Deleted elsewhere" : "Not saved";
		return { text, tone: "error", detail: connection.error?.message ?? "The server no longer accepts this document." };
	}
	if (losesEdits(connection)) {
		return {
			text: "Not saved: keep this tab open",
			tone: "error",
			detail:
				unsaved > 0
					? `${edits(unsaved)} could be stored neither on the server nor on this device.`
					: "Your edits could be stored neither on the server nor on this device.",
		};
	}
	const refused = listed > 0 ? ` ${notSaved(listed)}. Press to see.` : "";
	const elsewhere = otherCount > 0 ? ` ${inAnotherWindow(otherCount)}.` : "";
	const kept = !persistedLocally
		? `This device cannot store edits. Keep this tab open until the connection is back.${refused}${elsewhere}`
		: unsaved > 0
			? `${edits(waiting || unsaved)} kept on this device until the connection is back.${refused}${elsewhere}`
			: `Edits are kept on this device until the connection is back.${refused}${elsewhere}`;
	switch (state) {
		case "connecting":
			return { text: "Connecting…", tone: "quiet", detail: kept };
		case "reconnecting":
			return { text: "Reconnecting…", tone: "warn", detail: kept };
		case "offline":
			return { text: "Offline", tone: "warn", detail: kept };
		case "live":
			if (listed > 0)
				return {
					text: notSaved(listed),
					tone: errors > 0 ? "error" : "warn",
					detail: `${edits(listed)} only on this device. Press to see.${elsewhere}`,
				};
			if (unsaved > 0) return { text: "Saving…", tone: "quiet", detail: `${edits(unsaved)} on the way to the server.${elsewhere}` };
			if (otherCount > 0) return { text: inAnotherWindow(otherCount), tone: "warn", detail: `${inAnotherWindow(otherCount)}.` };
			return { text: "", tone: "quiet", detail: "Everything is saved." };
	}
}

/** `onShow` leads to what is only on this device, where the document lists it. `brief`: in a bar without room for it, "Saved" is said to screen readers only. What needs attention is always seen. `whole`: the title is cut before these words. */
export function ConnectionStatus({
	session,
	onShow,
	brief = false,
	whole = false,
}: {
	session: DocumentSession;
	onShow: () => void;
	brief?: boolean;
	whole?: boolean;
}) {
	const connection = useStore(session.connection);
	const onlyHere = useOnlyHere(session);
	const saving = connection.state === "live" && connection.unsavedUpdates > 0 && connection.persistedLocally;
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		if (!saving) return setSlow(false);
		const timer = setTimeout(() => setSlow(true), SAVING_DELAY_MS);
		return () => clearTimeout(timer);
	}, [saving]);
	const { text, tone, detail } = connectionWords(connection, onlyHere);
	// Until it is slow, an edit is kept on this device, and "Saved" stays: words that change with every key are noise.
	const saved =
		connection.state === "live" && onlyHere.listed === 0 && (onlyHere.otherCount ?? 0) === 0 && (text === "" || (saving && !slow));
	return (
		<span
			role="status"
			className={cn(
				"text-meta",
				brief && saved && "sr-only",
				tone === "quiet" && !whole ? "min-w-0 shrink-[100] truncate" : "shrink-0",
				tone === "error" ? "font-medium text-red" : tone === "warn" ? "text-yellow" : "text-subtle",
			)}
			data-document-connection={connection.state}
			data-unsaved={connection.unsavedUpdates}
			{...(text ? tip(detail) : {})}
		>
			{onlyHere.listed > 0 ? (
				<Pressable
					type="button"
					onClick={onShow}
					className="-mx-1 rounded-xs px-1 hover:bg-hover max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
					data-show-only-here=""
				>
					{text}
				</Pressable>
			) : saved ? (
				"Saved"
			) : (
				text
			)}
		</span>
	);
}

const SHOWN = 4;

/** The owner first, then who else is here. An agent has the blue dot only while its session is known to work. */
export function PresenceMarks({
	session,
	agents,
	onFollow,
}: {
	session: DocumentSession;
	agents: DocumentAgents;
	onFollow: (entry: PresenceEntry) => void;
}) {
	const self = String(session.awareness.clientID);
	const others = useStore(session.presence).filter((entry) => entry.clientId !== self);
	if (others.length === 0) return null;
	const working = ({ author }: PresenceEntry) =>
		author.kind === "agent" && agents.targets.some(({ ref, mark }) => mark === "working" && sameAgent(ref, author.agent));
	const words = (entry: PresenceEntry) => {
		const who = entry.author.kind === "owner" ? "You, in another window" : `${sanitize(entry.label)}${working(entry) ? ", working" : ""}`;
		return entry.anchor ? `${who}: ${sanitize(entry.anchor.label)}` : who;
	};
	return (
		<ul className="flex items-center gap-0.5" aria-label="In this document" data-document-presence="">
			<li className="flex h-7 w-6 items-center justify-center" {...tip("You")} data-presence-self="">
				<AuthorMark author={{ kind: "owner" }} />
				<span className="sr-only">You</span>
			</li>
			{others.slice(0, SHOWN).map((entry) => (
				<li key={entry.clientId}>
					<IconButton
						type="button"
						label={words(entry)}
						size="icon-sm"
						variant="ghost"
						disabled={!entry.anchor}
						{...tip(words(entry))}
						onClick={() => onFollow(entry)}
						className="w-6 rounded-sm not-disabled:hover:bg-hover"
						data-presence={entry.author.kind}
					>
						<span className="relative inline-flex">
							<AuthorMark author={entry.author} working={working(entry)} />
							{entry.author.kind === "owner" && (
								<span
									className="absolute -right-1 -bottom-1 grid size-3.5 place-content-center rounded-full bg-page text-subtle"
									aria-hidden="true"
								>
									<PanelRight {...uiIcon(14)} className="size-2.5" />
								</span>
							)}
						</span>
					</IconButton>
				</li>
			))}
			{others.length > SHOWN && <li className="px-1 text-meta text-subtle tnum">+{others.length - SHOWN}</li>}
		</ul>
	);
}
