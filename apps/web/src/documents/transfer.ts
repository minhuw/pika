/** Files in and out of documents. */
import type { DocumentSession, DocumentSummary, DocumentsClient, KnownDocumentType } from "@pika/documents";
import { DOCUMENT_LIMITS } from "@pika/documents";
import { leaveSession, takeHeld } from "./held";
import { errorText } from "./hooks";
import type { ModeExport, ModeImport, ModeShell } from "./mode";

/**
 * Resolves once the server's content is there; rejects when it refused the document or did not answer in time.
 * With `orStored` it also resolves, with "away" or "refused", when only what this device keeps of the document can be had.
 */
function whenLive(session: DocumentSession, { orStored = false, timeoutMs = 20_000 } = {}): Promise<"live" | "away" | "refused"> {
	return new Promise((resolve, reject) => {
		let stop = () => {};
		const timer = setTimeout(() => {
			stop();
			reject(new Error("The server did not answer in time."));
		}, timeoutMs);
		const check = () => {
			const { state, error } = session.connection.get();
			const stored = orStored && state !== "connecting" && session.summary.get() !== undefined;
			if (state !== "live" && state !== "rejected" && !stored) return;
			clearTimeout(timer);
			stop();
			if (state === "live") resolve("live");
			else if (stored) resolve(state === "rejected" ? "refused" : "away");
			else reject(error ?? new Error("The server refused the document."));
		};
		stop = session.connection.subscribe(check);
		check();
	});
}

const titleOf = (name: string): string => (name.replace(/\.[^.]+$/, "").trim() || "Untitled").slice(0, DOCUMENT_LIMITS.titleChars);

/** Makes a document from `files`. When that fails, no document is left behind. */
export async function importDocument(
	client: DocumentsClient,
	type: KnownDocumentType,
	format: ModeImport,
	files: File[],
): Promise<DocumentSummary> {
	const first = files[0];
	if (!first) throw new Error("No file was chosen.");
	const created = await client.create({ type, title: titleOf(first.name), idempotencyKey: crypto.randomUUID() });
	const session = client.open(created.id);
	try {
		await whenLive(session);
		await format.run(files, session.doc, session);
		await session.flush();
	} catch (error) {
		session.close();
		await client.delete(created.id, { discardLocal: true }).catch((cleanup: unknown) => {
			throw new Error(`${errorText(error)} The unfinished document "${created.title}" could not be deleted either: ${errorText(cleanup)}`);
		});
		throw error;
	}
	session.close();
	return created;
}

const nothing = () => {};

/** The formats that need no view. */
export const exportsUnopened = (formats: readonly ModeExport[] = []): ModeExport[] => formats.filter((format) => !format.needsOpen);

/** Exports a document that is not open, with one of `exportsUnopened` of its mode and on a session of its own. */
export async function exportDocument(client: DocumentsClient, id: string, format: ModeExport, notify: ModeShell["notify"]): Promise<void> {
	// As a view does: a session left with unsaved edits has more than the server, and goes back to saving them afterwards.
	const session = takeHeld(client, id) ?? client.open(id);
	const shell: ModeShell = {
		readOnly: true,
		threads: [],
		changes: [],
		pending: [],
		activeChange: null,
		notify,
		bind: () => nothing,
		setSelection: nothing,
		activateThread: nothing,
		activateChange: nothing,
		showHistory: nothing,
		askAgent: nothing,
		layoutChanged: nothing,
		setPresenting: nothing,
	};
	try {
		const from = await whenLive(session, { orStored: true });
		const file = await format.run({ session, shell });
		if (file) downloadBlob(file.blob, file.filename);
		if (from !== "live")
			notify(
				`${from === "away" ? "The server cannot be reached" : "The server no longer accepts this document"}. The export has what is stored on this device.`,
				"info",
			);
	} finally {
		leaveSession(client, session);
	}
}

/** The import format that takes a file of this name, by the extensions in `accept`. */
export function formatFor(formats: readonly ModeImport[], filename: string): ModeImport | undefined {
	const name = filename.toLowerCase();
	return formats.find((format) =>
		format.accept
			.split(",")
			.map((part) => part.trim().toLowerCase())
			.some((part) => part.startsWith(".") && name.endsWith(part)),
	);
}

export function downloadBlob(blob: Blob, filename: string): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = filename;
	link.click();
	// The download reads the URL after this turn.
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
