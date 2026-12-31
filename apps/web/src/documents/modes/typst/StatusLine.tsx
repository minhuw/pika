/** The Typst bottom status line: local compile status, problems, caret, page counter and zoom. */
import { RefreshCw } from "lucide-react";
import { uiIcon } from "../../../components/icons";
import { Button } from "../../../components/ui/button";
import { useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import { formatCompileMeta, type SourceCompileTrigger, SourceStatusLine, useDelayed } from "../source/StatusLine";
import { useTypst } from "./controller";

export function TypstStatusLine(props: ModeProps) {
	const { session } = props;
	const controller = useTypst(session);
	const state = useStore(controller.state);
	const hasPages = state.pages.length > 0;
	const errorCount = state.problems.filter((problem) => problem.severity === "error").length;
	const failed = state.phase === "failed";
	const working = state.phase === "working";
	const busyVisible = useDelayed(working, !hasPages);

	let tone: SourceCompileTrigger["tone"] = "muted";
	let label: string;
	let spinning = false;
	let calm = false;

	if (state.phase === "loading") {
		spinning = true;
		label = controller.mode.words.loading;
	} else if (failed) {
		tone = "red";
		label = "Preview stopped";
	} else if (working) {
		if (busyVisible) {
			spinning = true;
			label = hasPages ? "Updating…" : "Compiling…";
		} else if (errorCount > 0) {
			label = hasPages ? "Last good preview" : "Compile failed";
		} else {
			tone = "ok";
			label = "Up to date";
			calm = true;
		}
	} else if (errorCount > 0) {
		label = hasPages ? "Last good preview" : "Compile failed";
	} else {
		tone = "ok";
		label = "Up to date";
		calm = true;
	}

	let description: string;
	if (state.phase === "loading") {
		description = controller.mode.words.loading;
	} else if (failed) {
		description = state.failure ?? "The preview stopped.";
	} else if (working) {
		description = hasPages ? "Updating the preview…" : "Compiling the document…";
	} else if (errorCount > 0) {
		description = hasPages
			? `The source has ${errorCount} ${errorCount === 1 ? "error" : "errors"}. Showing the last good preview.`
			: `The source has ${errorCount} ${errorCount === 1 ? "error" : "errors"}, so there is no preview.`;
	} else {
		description = "The preview is up to date.";
	}
	// A fatal failure has no current compile result; do not present the previous run's duration as its own.
	const meta = failed ? undefined : formatCompileMeta(state.milliseconds, state.compiledAt);

	const compile: SourceCompileTrigger = {
		dataset: { "data-typst-status": state.phase },
		label,
		tone,
		spinning,
		calm,
		popover: (close) => (
			<div className="flex flex-col gap-2">
				<p className="text-ui text-ink" data-compile-description="">
					{description}
				</p>
				{meta && (
					<p className="text-meta text-muted tnum" data-compile-meta="">
						{meta}
					</p>
				)}
				{state.phase !== "loading" && (
					<div className="flex justify-end border-t border-line pt-2">
						<Button
							type="button"
							size="sm"
							variant="secondary"
							onClick={() => {
								close();
								void controller.typeset();
							}}
							data-compile-again=""
						>
							<RefreshCw {...uiIcon(14)} />
							Compile again
						</Button>
					</div>
				)}
			</div>
		),
	};

	return (
		<SourceStatusLine
			controller={controller}
			session={session}
			compile={compile}
			showProblems={state.milliseconds !== undefined || failed}
			{...(props.statusSlots ? { statusSlots: props.statusSlots } : {})}
		/>
	);
}
