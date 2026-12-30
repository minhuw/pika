/** The text on the page of a row, in the editor of text documents. Loaded with the first page that is opened. */
import type { DocumentSession } from "@pika/documents";
import { createStore, DocumentError } from "@pika/documents";
import type { RowTextSession, TableSession } from "@pika/documents/table";
import { useLayoutEffect, useMemo } from "react";
import type { HolderRef } from "../../../../lib/useField";
import type { ModeShell } from "../../../mode";
import { bindSessionHolder } from "../../../sessionHolder";
import { RichView } from "../../text/RichView";
import "../../text/text.css";

const never = (): never => {
	throw new DocumentError("invalid_operation", "The page of a row has no comments, changes, or versions of its own");
};
const reject = async () => never();

/**
 * The editor names a whole `DocumentSession` as its session, but uses only what a row's text has as well. What is missing is empty here,
 * and says so when it is called.
 */
function asDocument({
	rowId,
	doc,
	localOrigin,
	awareness,
	assets,
	summary,
	presence,
	readOnly,
	connection,
	close,
}: RowTextSession): DocumentSession {
	return {
		id: rowId,
		doc,
		localOrigin,
		awareness,
		assets,
		summary,
		presence,
		readOnly,
		connection,
		close,
		threads: createStore([]),
		changes: createStore([]),
		batches: createStore([]),
		createThread: never,
		reply: never,
		editMessage: never,
		deleteThread: never,
		resolve: never,
		reopen: never,
		sendThreads: reject,
		announce: reject,
		keepChange: never,
		revertChange: reject,
		listVersions: reject,
		createVersion: reject,
		nameVersion: reject,
		openVersion: reject,
		restoreVersion: reject,
		stored: reject,
		flush: reject,
	};
}

/**
 * The editor writes an open composition when it goes. Whoever opened the text is cleaned up before it, as every parent is before its
 * children, and what is written into a closed text is lost. This opens the same text once more, and is cleaned up after the editor
 * because it stands behind it: so the text closes last, whatever makes the page go.
 */
function OpenUntilWritten({ table, text }: { table: TableSession; text: RowTextSession }) {
	useLayoutEffect(() => {
		// Nothing is written into an old version, where every opening is a copy of its own, nor into a document the server has refused, which
		// opens no text any more.
		if (text.readOnly || text.connection.get().state === "rejected") return;
		const same = table.openRowText(text.rowId);
		return () => same.close();
	}, [table, text]);
	return null;
}

interface Props {
	table: TableSession;
	text: RowTextSession;
	shell: ModeShell;
	readOnly: boolean;
	/** Of the table: the words of a formula or of Markdown source that cannot be written are kept and listed with it. */
	holder: HolderRef;
	/** Names the page: "on the page of “Library”". */
	place: () => string;
}

export default function PageText({ table, text, shell, readOnly, holder, place }: Props) {
	const session = useMemo(() => {
		const made = asDocument(text);
		bindSessionHolder(made, holder, place);
		return made;
	}, [text, holder, place]);
	// Selections and places in here are none of the table's, so the shell hears nothing of them.
	const inner = useMemo<ModeShell>(
		() => ({
			...shell,
			readOnly,
			threads: [],
			changes: [],
			pending: [],
			activeChange: null,
			setSelection: () => {},
			activateThread: () => {},
			activateChange: () => {},
			bind: () => () => {},
		}),
		[shell, readOnly],
	);
	return (
		<>
			<RichView session={session} shell={inner} />
			<OpenUntilWritten table={table} text={text} />
		</>
	);
}
