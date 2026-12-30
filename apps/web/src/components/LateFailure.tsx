/** What stands in the place of a part of Pika that could not be loaded. */
import type { ReactNode } from "react";
import { type LateReason, needsReload } from "../lib/late";
import { Callout } from "./ui";
import { Button } from "./ui/button";

export interface LateFailureProps {
	/** As in "The code editor". */
	name: string;
	reason: LateReason;
	/** Another attempt runs. */
	loading?: boolean;
	onRetry: () => void;
	/** Other ways to go on. */
	children?: ReactNode;
}

const COPY = "Unsaved text of files is kept. Copy other text that you have not sent.";

export const lateTitle = (name: string, reason: LateReason): string => (reason === "updated" ? "Pika was updated" : `${name} could not be loaded`);
export const lateDetail = (reason: LateReason): string =>
	({
		offline: "There is no connection to Pika. It loads when the connection is back.",
		failed: "The server answers, but did not send it.",
		stuck: `Trying again does not help. Reload the page. ${COPY}`,
		updated: `This page is of the version before. Reload it to go on. ${COPY}`,
	})[reason];

/** The one button that can help: `Try again`, or `Reload` where trying again cannot work. The page never reloads by itself. */
export function LateAction({ reason, loading = false, onRetry }: Pick<LateFailureProps, "reason" | "loading" | "onRetry">) {
	return needsReload(reason) ? (
		<Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()} data-late-reload="">
			Reload
		</Button>
	) : (
		// Not disabled while it loads: the button would lose the focus.
		<Button type="button" size="sm" variant="outline" aria-disabled={loading} onClick={() => !loading && onRetry()} data-late-retry="">
			{loading ? "Loading…" : "Try again"}
		</Button>
	);
}

export function LateFailure({ name, reason, loading, onRetry, children }: LateFailureProps) {
	return (
		<div className="min-w-0 flex-1 p-3 text-ui" role="alert" data-late-failure={reason}>
			<Callout tone={reason === "offline" || reason === "updated" ? "yellow" : "red"} title={lateTitle(name, reason)}>
				<p>{lateDetail(reason)}</p>
				<div className="mt-2 flex flex-wrap items-center gap-2">
					<LateAction reason={reason} {...(loading ? { loading } : {})} onRetry={onRetry} />
					{children}
				</div>
			</Callout>
		</div>
	);
}
