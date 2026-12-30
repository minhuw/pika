import { useContext, useEffect, useRef, useState } from "react";
import { ApiContext, type PikaApi } from "../../../lib/api";
import type { BotRunRecord } from "../../contract";

const PAGE = 200;
const MAX_PAGES = 5;
/** A session reaches the server a moment after its run has ended. */
const RECENT_MS = 2 * 60_000;
const RETRY_MS = 5_000;

type SessionRun = Pick<BotRunRecord, "sessionId" | "hostNodeId" | "startedAt" | "finishedAt">;

/** Which sessions of `runs` the server has: one list for all of them, and no request for each. */
export async function loadRecordedSessions(api: Pick<PikaApi, "sessions">, runs: readonly SessionRun[]): Promise<ReadonlySet<string>> {
	const withSession = runs.filter((run) => run.sessionId);
	const wanted = new Set(withSession.map((run) => run.sessionId));
	const found = new Set<string>();
	if (wanted.size === 0) return found;
	const hosts = new Set(withSession.map((run) => run.hostNodeId));
	const [host] = hosts;
	const filters = {
		from: new Date(Math.min(...withSession.map((run) => run.startedAt))).toISOString(),
		...(hosts.size === 1 && host ? { device: host } : {}),
	};
	let cursor: string | undefined;
	// What lies behind the last page stays without a link: rather none than a dead one.
	for (let page = 0; page < MAX_PAGES && found.size < wanted.size; page++) {
		const { items, nextCursor } = await api.sessions(filters, cursor, PAGE);
		for (const { id } of items) if (wanted.has(id)) found.add(id);
		if (!nextCursor) break;
		cursor = nextCursor;
	}
	return found;
}

/** The same for a page, asked again while a new run's session is on its way, and when the owner comes back to the page. */
export function useRecordedSessions(runs: readonly SessionRun[]): ReadonlySet<string> {
	const api = useContext(ApiContext);
	const [recorded, setRecorded] = useState<ReadonlySet<string>>(() => new Set());
	const runsRef = useRef(runs);
	runsRef.current = runs;
	const key = runs.flatMap((run) => (run.sessionId ? [`${run.sessionId}:${run.finishedAt ? "ended" : ""}`] : [])).join(" ");

	useEffect(() => {
		if (!api || !key) return;
		let gone = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const load = async () => {
			clearTimeout(timer);
			try {
				const found = await loadRecordedSessions(api, runsRef.current);
				if (gone) return;
				setRecorded(found);
				const comes = runsRef.current.some(
					(run) => run.sessionId && !found.has(run.sessionId) && Date.now() - (run.finishedAt ?? run.startedAt) < RECENT_MS,
				);
				if (comes) timer = setTimeout(load, RETRY_MS);
			} catch (error) {
				console.warn("pika: the sessions of the bot's runs could not be read", error);
			}
		};
		const onFocus = () => void load();
		void load();
		window.addEventListener("focus", onFocus);
		return () => {
			gone = true;
			clearTimeout(timer);
			window.removeEventListener("focus", onFocus);
		};
	}, [api, key]);
	return recorded;
}
