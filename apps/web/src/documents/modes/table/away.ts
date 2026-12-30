/** The words for rows that are not here: they are only on the server, and it cannot be asked now. */
import type { DocumentSession } from "@pika/documents";
import { edits } from "../../held";
import { useStorePart } from "../../hooks";
import { useOnlyHere } from "../../status";

export interface Away {
	title: string;
	detail: string;
}
/** Undefined while the rows can still arrive by themselves. */
export function useAway(session: DocumentSession): Away | undefined {
	const state = useStorePart(session.connection, (now) => now.state);
	const isSignedOut = useStorePart(session.connection, (now) => now.state === "rejected" && now.error?.code === "unauthorized");
	const isStored = useStorePart(session.connection, (now) => now.persistedLocally);
	const { waiting = 0 } = useOnlyHere(session);
	if (state !== "offline" && state !== "reconnecting" && !isSignedOut) return undefined;
	const back = `They come back ${isSignedOut ? "after you sign in" : "with the connection"}.`;
	const mine = isStored
		? `${edits(waiting)} ${waiting === 1 ? "waits on this device and is" : "wait on this device and are"} safe.`
		: `${edits(waiting)} could not be stored. Keep this tab open.`;
	return { title: "The rows are not on this device", detail: waiting > 0 ? `${back} ${mine}` : back };
}
