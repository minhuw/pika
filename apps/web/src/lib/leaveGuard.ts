/**
 * What is open and would lose something when the page goes elsewhere asks the owner first. Only one surface can be in front,
 * so there is one question at a time; without one, everybody goes at once.
 */
type Ask = (go: () => void) => void;

let ask: Ask | undefined;

/** Goes now, or once the owner agreed to lose what is open. */
export function askBeforeLeaving(go: () => void): void {
	if (ask) ask(go);
	else go();
}

/**
 * From now on `next` decides whether `askBeforeLeaving` and Back of the browser go through, and the browser asks before a
 * reload or a close. Returns the end of it.
 */
export function guardLeaving(next: Ask): () => void {
	ask = next;
	const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();

	// The address has already changed when Back is heard of. It is put back before the router, which listens later, sees it.
	const here: unknown = window.history.state?.idx;
	let returning = false;
	const onPopState = (event: PopStateEvent) => {
		if (returning) {
			returning = false;
			event.stopImmediatePropagation();
			return;
		}
		const there: unknown = event.state?.idx;
		if (typeof here !== "number" || typeof there !== "number" || here === there) return;
		event.stopImmediatePropagation();
		returning = true;
		window.history.go(here - there);
		next(() => window.history.go(there - here));
	};
	window.addEventListener("beforeunload", onBeforeUnload);
	window.addEventListener("popstate", onPopState, true);
	return () => {
		if (ask === next) ask = undefined;
		window.removeEventListener("beforeunload", onBeforeUnload);
		window.removeEventListener("popstate", onPopState, true);
	};
}
