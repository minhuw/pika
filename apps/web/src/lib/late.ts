/**
 * The one place through which code is loaded late: every `import()` of the app goes through `late`, and every component
 * that is loaded late through `onDemand` or `latePart` (`onDemand.tsx`), which use it. `tests/late-parts-gate.test.ts`
 * keeps the list of the exceptions.
 *
 * A load that failed is tried again with the same `import()`. Chromium asks the server again for what failed, also for
 * a file that the chunk imports itself, and Vite forgets a style sheet that failed. A query on the address would load
 * a second copy of a module, with a state of its own, so none is ever added. Where a browser does keep the failure,
 * the second attempt fails although the server answers, and the owner is told to reload the page.
 */

/**
 * - `offline`: the server cannot be reached. It loads when the connection is back.
 * - `failed`: the server answers, but the part did not load. Trying again may help.
 * - `stuck`: it failed again while the server answers. Only a reload can help.
 * - `updated`: the server has another build of Pika, without the files of this page. Only a reload helps.
 */
export type LateReason = "offline" | "failed" | "stuck" | "updated";

const WORDS: Record<LateReason, string> = {
	offline: "There is no connection to Pika. Try again when it is back.",
	failed: "A part of Pika could not be loaded. Try again.",
	stuck: "A part of Pika could not be loaded. Reload the page.",
	updated: "Pika was updated. Reload the page.",
};

/** A part could not be loaded. The message is for the owner; `cause` is what the browser said. */
export class LateError extends Error {
	override readonly name = "LateError";
	constructor(
		readonly reason: LateReason,
		cause?: unknown,
	) {
		super(WORDS[reason], { cause });
	}
}

/** Only a reload of the page can help. */
export const needsReload = (reason: LateReason): boolean => reason === "stuck" || reason === "updated";

// --- Why it failed -------------------------------------------------------------------------------------------------

const PROBE_MS = 8_000;
const fileName = (url: string): string => new URL(url, location.href).pathname.split("/").at(-1)!;
const entries = (page: Document): string[] =>
	[...page.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')].map((script) => script.getAttribute("src")!);

/**
 * Asks the server for its page, which is never cached. The page names the first script by the hash of its content, and
 * that script names all others by theirs: another name is another build. A page without such a script (a login of a
 * proxy) says nothing, and no answer is never taken for an update. `navigator.onLine` alone is not believed: without a
 * network it is false, also where Pika runs on the same machine.
 */
async function askServer(): Promise<Exclude<LateReason, "stuck">> {
	const mine = entries(document).at(-1);
	if (mine === undefined || !/^https?:$/.test(location.protocol)) return navigator.onLine === false ? "offline" : "failed";
	let html: string;
	try {
		const page = await fetch(new URL("../", new URL(mine, location.href)), { cache: "no-store", signal: AbortSignal.timeout(PROBE_MS) });
		// A proxy whose server is gone.
		if (page.status >= 500) return "offline";
		if (!page.ok) return "failed";
		html = await page.text();
	} catch {
		return "offline";
	}
	const now = entries(new DOMParser().parseFromString(html, "text/html")).map(fileName);
	return now.length > 0 && !now.includes(fileName(mine)) ? "updated" : "failed";
}

let asking: Promise<Exclude<LateReason, "stuck">> | undefined;
/** Parts that fail together ask once. */
const whyNow = () =>
	(asking ??= askServer().finally(() => {
		asking = undefined;
	}));

/** What a browser says when a chunk, or Vite when its style sheet, did not come. For libraries that load parts of their own. */
const LOAD_FAILURE = /dynamically imported module|importing a module script|unable to preload css/i;
export async function explainLoad(error: unknown): Promise<unknown> {
	return error instanceof Error && !(error instanceof LateError) && LOAD_FAILURE.test(error.message)
		? new LateError(await whyNow(), error)
		: error;
}

// --- The connection ------------------------------------------------------------------------------------------------

const waiting = new Set<() => void>();

/** Calls `listener` when the browser is online again, or Workspace's connection to the server is open again. */
export function onConnectionBack(listener: () => void): () => void {
	if (waiting.size === 0 && typeof window !== "undefined") window.addEventListener("online", connectionIsBack);
	waiting.add(listener);
	return () => {
		if (!waiting.delete(listener)) return;
		if (waiting.size === 0 && typeof window !== "undefined") window.removeEventListener("online", connectionIsBack);
	};
}

/** Whoever has a connection to the server calls this when it opens. */
export function connectionIsBack(): void {
	for (const listener of [...waiting]) listener();
}

/** Runs `load` now, and after a part that did not come once more each time the connection is back. Returns the function that stops it. */
export function keepLoading(load: () => Promise<unknown>, onError: (error: unknown) => void): () => void {
	let stopped = false;
	let stopWaiting: (() => void) | undefined;
	const run = () => {
		stopWaiting?.();
		stopWaiting = undefined;
		load().catch((error: unknown) => {
			if (stopped) return;
			onError(error);
			if (error instanceof LateError && error.reason !== "updated") stopWaiting = onConnectionBack(run);
		});
	};
	run();
	return () => {
		stopped = true;
		stopWaiting?.();
	};
}

// --- Parts ---------------------------------------------------------------------------------------------------------

export interface LateState<T> {
	/** In a box, as a component is a function. */
	value?: { is: T };
	/** The last attempt failed. It stays while the next one runs. */
	error?: LateError;
	loading: boolean;
}

export interface Late<T> {
	/** The part. All callers share one attempt; after one that failed, the next call loads again. Rejects with a `LateError`. */
	(): Promise<T>;
	getState(): LateState<T>;
	subscribe(listener: () => void): () => void;
}

/** An error that nobody has looked at for so long is forgotten: who comes later gets a new attempt, not old news. */
const FORGET_MS = 1_000;

export function late<T>(load: () => Promise<T>): Late<T> {
	let state: LateState<T> = { loading: false };
	let attempt: Promise<T> | undefined;
	/** The server answered, and yet it failed. */
	let failures = 0;
	const listeners = new Set<() => void>();
	let stopWaiting: (() => void) | undefined;
	let forgetting: ReturnType<typeof setTimeout> | undefined;
	const forgetSoon = () => {
		clearTimeout(forgetting);
		forgetting = setTimeout(() => {
			if (listeners.size === 0 && state.error) state = { loading: state.loading };
		}, FORGET_MS);
	};
	const set = (next: LateState<T>) => {
		state = next;
		for (const listener of [...listeners]) listener();
	};
	const explain = async (cause: unknown): Promise<LateError> => {
		const why = await whyNow();
		if (why === "failed") failures += 1;
		console.warn(`pika: a part could not be loaded (${why})`, cause);
		return new LateError(why === "failed" && failures > 1 ? "stuck" : why, cause);
	};
	const run = async (): Promise<T> => {
		try {
			const value = await load();
			set({ value: { is: value }, loading: false });
			return value;
		} catch (cause) {
			const error = cause instanceof LateError ? cause : await explain(cause);
			attempt = undefined;
			set({ error, loading: false });
			if (listeners.size === 0) forgetSoon();
			throw error;
		}
	};
	const get = (): Promise<T> => {
		if (!attempt) {
			attempt = run();
			set({ ...state, loading: true });
		}
		return attempt;
	};
	/** Only a part that somebody looks at loads by itself, once for each time the connection is back. */
	const again = () => {
		if (state.error && state.error.reason !== "updated") get().catch(() => {});
	};
	return Object.assign(get, {
		getState: () => state,
		subscribe(listener: () => void) {
			if (listeners.size === 0) stopWaiting = onConnectionBack(again);
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
				if (listeners.size > 0) return;
				stopWaiting?.();
				stopWaiting = undefined;
				forgetSoon();
			};
		},
	});
}
