/** The LaTeX bottom status line: compile status with its machine picker, problems, caret, pages and zoom. */
import { Check, ChevronDown, Monitor, RefreshCw } from "lucide-react";
import { useEffect } from "react";
import { uiIcon } from "../../../components/icons";
import { cn, Pressable } from "../../../components/ui";
import { Button } from "../../../components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu";
import { STATUS_BAR_ITEM } from "../../../components/ui/status-bar";
import { tip } from "../../../nodes/chrome/Tooltips";
import { isFolderSession } from "../../files/folder";
import { useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import { formatCompileMeta, type SourceCompileTrigger, SourceStatusLine, useDelayed } from "../source/StatusLine";
import { useLatex } from "./controller";
import { describeStatus, isBusy, shortStatus } from "./status";

export function LatexStatusLine(props: ModeProps) {
	const { session, shell } = props;
	const controller = useLatex(session);
	const machines = shell.machines;
	useEffect(() => controller.setMachines(machines), [controller, machines]);

	const state = useStore(controller.state);
	const status = useStore(controller.status);
	const isFolder = isFolderSession(session);
	const able = machines?.list.filter((machine) => machine.canCompileLatex && (!isFolder || machine.canCompileLatexFolder === true)) ?? [];
	const chosen = able.find((machine) => machine.id === controller.machineId);
	const needsUpgrade = isFolder
		? machines?.list.find((machine) => machine.canCompileLatex && machine.canCompileLatexFolder !== true)
		: undefined;
	const hasPages = state.pages.length > 0;
	const errorCount = state.problems.filter((problem) => problem.severity === "error").length;
	const failed = state.phase === "failed";
	const busy = isBusy(status);
	const immediate = !hasPages || status.phase === "installing" || status.phase === "fetching";
	const busyVisible = useDelayed(busy, immediate);
	const offline = !needsUpgrade && (status.phase === "offline" || (!chosen && !busy));

	let tone: SourceCompileTrigger["tone"] = "muted";
	let label: string;
	let spinning = false;
	let calm = false;

	if (needsUpgrade) {
		tone = "yellow";
		label = `Update Pika on ${needsUpgrade.name}`;
	} else if (failed) {
		tone = "red";
		label = "Preview stopped";
	} else if (busy) {
		if (busyVisible) {
			spinning = true;
			label = shortStatus(status, hasPages) ?? "Compiling…";
		} else if (errorCount > 0) {
			label = hasPages ? "Last good preview" : "Compile failed";
		} else {
			tone = "ok";
			label = "Up to date";
			calm = true;
		}
	} else if (offline) {
		label = hasPages && status.stale ? "Compiler offline · out of date" : "Compiler offline";
	} else if (errorCount > 0) {
		label = hasPages ? "Last good preview" : "Compile failed";
	} else if (state.phase === "loading") {
		spinning = true;
		label = controller.mode.words.loading;
	} else if (hasPages && status.stale) {
		label = "Out of date";
	} else if (hasPages && status.unsavedPreview) {
		label = "Showing unsaved edits";
	} else {
		tone = "ok";
		label = "Up to date";
		calm = true;
	}

	const described = describeStatus(status, hasPages, chosen !== undefined);
	let description: string;
	if (needsUpgrade) {
		description = `Update Pika on ${needsUpgrade.name} to compile LaTeX folders.`;
	} else if (failed) {
		description = state.failure ?? "The preview stopped.";
	} else if (busy) {
		description = described ?? shortStatus(status, hasPages) ?? "Compiling the document…";
	} else if (offline) {
		description =
			described ??
			(hasPages && status.stale
				? "Out of date: this preview was made before the newest edits, and no machine that can compile LaTeX is online."
				: "No machine that can compile LaTeX is online. You can edit and comment.");
	} else if (errorCount > 0) {
		description = hasPages
			? `The source has ${errorCount} ${errorCount === 1 ? "error" : "errors"}. Showing the last good preview.`
			: `The source has ${errorCount} ${errorCount === 1 ? "error" : "errors"}, so there is no preview.`;
	} else {
		description = described ?? "The preview is up to date.";
	}
	// Offline and stored previews report `milliseconds: 0`; never show a bogus compile duration for them, and omit one
	// after a fatal failure or before any real compile has succeeded.
	const realCompile = !offline && !failed && state.milliseconds !== undefined && state.milliseconds > 0 && state.compiledAt !== undefined;
	const meta = realCompile ? formatCompileMeta(state.milliseconds, state.compiledAt) : undefined;
	const online = !needsUpgrade && chosen !== undefined && status.phase !== "offline";

	const compile: SourceCompileTrigger = {
		dataset: { "data-typst-status": state.phase, "data-latex-status": needsUpgrade ? "upgrade" : status.phase },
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
				{!isFolder && chosen && able.length > 0 && (
					<div className="flex flex-col gap-0.5 border-t border-line pt-2" data-compile-machines="">
						<span className="px-2 pt-1 text-meta text-subtle">Compiles on</span>
						{able.map((machine) => (
							<Pressable
								key={machine.id}
								type="button"
								variant="row"
								className="h-7 w-full gap-2 rounded-xs px-2 text-ui text-ink hover:bg-hover"
								onClick={() => {
									controller.choose(machine.id);
									close();
								}}
								data-compile-machine={machine.id}
							>
								<Check {...uiIcon(14)} className={cn("shrink-0", machine.id !== chosen.id && "invisible")} />
								<span className="truncate">{machine.name}</span>
							</Pressable>
						))}
					</div>
				)}
				{online && (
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

	const machine =
		!isFolder && chosen ? (
			<DropdownMenu>
				<DropdownMenuTrigger
					type="button"
					className={cn(STATUS_BAR_ITEM, "max-w-40 max-sm:hidden")}
					aria-label={`Compiles on ${chosen.name}. Choose another machine`}
					{...tip(`Compiles on ${chosen.name}`)}
					data-latex-machine={chosen.id}
				>
					<Monitor {...uiIcon(14)} className="shrink-0" />
					<span className="truncate">{chosen.name}</span>
					<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
				</DropdownMenuTrigger>
				<DropdownMenuContent side="top" align="start" className="min-w-[176px]">
					<DropdownMenuGroup>
						<DropdownMenuLabel>Compiles on</DropdownMenuLabel>
						{able.map((item) => (
							<DropdownMenuItem key={item.id} onClick={() => controller.choose(item.id)}>
								<DropdownMenuIcon>{item.id === chosen.id ? <Check {...uiIcon(14)} /> : null}</DropdownMenuIcon>
								{item.name}
							</DropdownMenuItem>
						))}
					</DropdownMenuGroup>
				</DropdownMenuContent>
			</DropdownMenu>
		) : null;

	const showProblems =
		(state.milliseconds !== undefined || failed) && !(status.phase === "offline" && !hasPages && state.problems.length === 0);

	return (
		<SourceStatusLine
			controller={controller}
			session={session}
			compile={compile}
			{...(machine ? { machine } : {})}
			showProblems={showProblems}
			{...(props.statusSlots ? { statusSlots: props.statusSlots } : {})}
		/>
	);
}
