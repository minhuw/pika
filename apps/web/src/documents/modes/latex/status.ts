/** What the engine is doing, in words for the owner. */
import type { LatexStatus } from "./engine/latex";

export const isBusy = ({ phase }: LatexStatus): boolean => phase !== "idle" && phase !== "offline";

/** For the bar above the preview; undefined when the pages are current and nothing happens. */
export function describeStatus(status: LatexStatus, hasPages: boolean, canCompile: boolean): string | undefined {
	const { phase, step, name, done, total, machine, stale, savedAt, saveProblem } = status;
	const on = machine ? ` on ${machine.name}` : "";
	const count = done !== undefined && total !== undefined && total > 1 ? ` (${done} of ${total})` : "";
	switch (phase) {
		case "installing":
			return `Setting up LaTeX${on}, once: ${step === "engine" ? "downloading Tectonic" : step === "format" ? "preparing LaTeX" : "downloading packages"}${count}`;
		case "fetching":
			return `Downloading packages this document needs${on}: ${name ?? ""}`;
		case "sending":
			return `Sending files${count}`;
		case "compiling":
			// The machine is named beside it.
			return step === "references" ? "Updating references…" : hasPages && stale ? "Updating…" : "Compiling…";
		case "offline": {
			if (!hasPages) return "No machine that can compile LaTeX is online. You can edit and comment.";
			const from =
				savedAt === undefined ? "" : ` from ${new Date(savedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`;
			return stale
				? `Out of date: this preview is${from || " older than the source"}. No machine that can compile LaTeX is online.`
				: `Preview${from}. No machine that can compile LaTeX is online.`;
		}
		case "idle":
			// The source has an error, which the top bar says, or another window compiles it. One line, so that the pages do not move.
			if (hasPages && stale) return "Out of date";
			if (hasPages && status.unsavedPreview) return "Showing unsaved edits";
			return saveProblem
				? `This PDF is not stored for offline use: ${saveProblem}`
				: canCompile
					? undefined
					: "No machine that can compile LaTeX is online.";
	}
}

/** For the top bar, where there is little room. */
export function shortStatus({ phase, step, stale, done, total }: LatexStatus, hasPages: boolean): string | undefined {
	switch (phase) {
		case "installing":
			return done !== undefined && total !== undefined && total > 1
				? `Setting up LaTeX, ${Math.floor((100 * done) / total)}%`
				: "Setting up LaTeX…";
		case "fetching":
			return "Downloading packages…";
		case "sending":
			return hasPages && stale ? "Updating…" : "Compiling…";
		case "compiling":
			return step === "references" ? "Updating references…" : hasPages && stale ? "Updating…" : "Compiling…";
		case "offline":
			return hasPages && stale ? "Compiler offline · out of date" : "Compiler offline";
		case "idle":
			return undefined;
	}
}
