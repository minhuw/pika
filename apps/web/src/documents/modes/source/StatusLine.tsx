/**
 * The shared bottom status line of a typeset document (LaTeX and Typst):
 * problems counter, compile state with an upward popover, machine picker, filename, caret, page counter and zoom.
 * It only subscribes to the small view-info store for the caret, page and fitted zoom, so typing never redraws the canvas.
 */

import type { DocumentSession } from "@pika/documents";
import { Check, ChevronDown, CircleX, Minus, Plus, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { uiIcon } from "../../../components/icons";
import { cn } from "../../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { StatusBar, StatusBarGroup, StatusBarItem, StatusBarText } from "../../../components/ui/status-bar";
import { usePhoneViewport } from "../../../lib/phone";
import { tip } from "../../../nodes/chrome/Tooltips";
import { baseName } from "../../../nodes/files";
import { WorkingRing } from "../../../nodes/workspace/status";
import { useStore } from "../../hooks";
import type { SourceController } from "./controller";
import { problemsIdOf, problemsOpenOf, toggleProblemsOpen } from "./problemsState";
import { stepZoom } from "./zoom";

/** How long a compile must run before it replaces the last stable word in the status line. */
const COMPILING_DELAY_MS = 1_000;

/** True while `active`, after `delayMs` (immediately when `immediate`). */
export function useDelayed(active: boolean, immediate: boolean, delayMs = COMPILING_DELAY_MS): boolean {
	const [shown, setShown] = useState(immediate);
	useEffect(() => {
		if (!active) {
			setShown(false);
			return;
		}
		if (immediate) {
			setShown(true);
			return;
		}
		const timer = setTimeout(() => setShown(true), delayMs);
		return () => clearTimeout(timer);
	}, [active, immediate, delayMs]);
	return active && (immediate || shown);
}

/** "Compiled in 1.2 s at 14:32" for the compile popover. */
export function formatCompileMeta(milliseconds: number | undefined, compiledAt: number | undefined): string | undefined {
	if (milliseconds === undefined) return undefined;
	const duration = milliseconds < 1_000 ? `${Math.round(milliseconds)} ms` : `${(milliseconds / 1_000).toFixed(1)} s`;
	const time = compiledAt ? ` at ${new Date(compiledAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "";
	return `Compiled in ${duration}${time}`;
}

export interface SourceCompileTrigger {
	/** `data-typst-status` / `data-latex-status` hooks for end-to-end tests. */
	dataset: { "data-typst-status"?: string; "data-latex-status"?: string };
	label: string;
	tone: "ok" | "muted" | "red" | "yellow";
	spinning: boolean;
	/** Calm "Up to date": its words may hide below 560 px, keeping the green check. */
	calm?: boolean;
	popover: (close: () => void) => ReactNode;
}

export interface SourceStatusLineProps {
	controller: SourceController;
	session: DocumentSession;
	compile: SourceCompileTrigger;
	/** Machine picker item for LaTeX; omitted for Typst. */
	machine?: ReactNode;
	/** Whether a compile has produced a result whose problem counts are truthful. */
	showProblems: boolean;
	/** Draw the items into the Code status bar's slots instead of a footer of its own. */
	statusSlots?: { left: HTMLElement; right: HTMLElement };
}

export function SourceStatusLine({ controller, session, compile, machine, showProblems, statusSlots }: SourceStatusLineProps) {
	const state = useStore(controller.state);
	const info = useStore(controller.viewInfo);
	const openProblems = useStore(problemsOpenOf(session));
	const phone = usePhoneViewport();
	const problemsId = problemsIdOf(session);
	const embedded = statusSlots !== undefined;
	const tall = embedded ? "" : "h-11 sm:h-5";
	const [popoverOpen, setPopoverOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);

	const active = state.files.find((file) => file.id === state.activeId);
	const textFiles = state.files.filter((file) => file.text).length;
	const errors =
		state.problems.filter((problem) => problem.severity === "error").length +
		(state.phase === "failed" && state.problems.every((p) => p.severity !== "error") ? 1 : 0);
	const warnings = state.problems.filter((problem) => problem.severity === "warning").length;
	const pageCount = state.pages.length;
	const currentPage = Math.min(pageCount, Math.max(1, info.page ?? 1));
	const zoomLabel = state.zoom === "fit" ? "Fit width" : `${Math.round(state.zoom * 100)}%`;

	const left = (
		<>
			{showProblems && !embedded && (
				<StatusBarItem
					aria-label={`Problems: ${errors} errors, ${warnings} warnings`}
					aria-expanded={openProblems}
					aria-controls={problemsId}
					onClick={() => toggleProblemsOpen(session)}
					{...tip(openProblems ? "Hide problems" : "Show problems")}
					data-problem-counts=""
					className={cn("gap-1.5", tall)}
				>
					<span className={cn("inline-flex items-center gap-0.5 tnum", errors > 0 && "text-red")} data-problem-errors={errors}>
						<CircleX {...uiIcon(14)} className="shrink-0" />
						<span>{errors}</span>
					</span>
					<span className={cn("inline-flex items-center gap-0.5 tnum", warnings > 0 && "text-yellow")} data-problem-warnings={warnings}>
						<TriangleAlert {...uiIcon(14)} className="shrink-0" />
						<span>{warnings}</span>
					</span>
				</StatusBarItem>
			)}

			<Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
				<StatusBarItem
					ref={triggerRef}
					aria-haspopup="dialog"
					aria-expanded={popoverOpen}
					onClick={() => setPopoverOpen((open) => !open)}
					{...compile.dataset}
					{...tip(compile.label)}
					data-compile-trigger=""
					className={cn(
						"max-w-[min(260px,45vw)] gap-1.5",
						tall,
						compile.tone === "red" ? "text-red hover:text-red" : compile.tone === "yellow" ? "text-yellow hover:text-yellow" : "text-muted",
					)}
				>
					{compile.spinning ? (
						<WorkingRing size={14} />
					) : compile.tone === "ok" ? (
						<Check {...uiIcon(14)} className="shrink-0 text-green" />
					) : null}
					<span role="status" className={cn("truncate", compile.calm && "@max-[560px]:sr-only")}>
						{compile.label}
					</span>
				</StatusBarItem>
				<PopoverContent
					anchor={triggerRef}
					side="top"
					align="start"
					sideOffset={6}
					className="surface-popover w-[min(320px,calc(100vw-24px))] p-2.5 text-meta"
					data-compile-popover=""
				>
					{compile.popover(() => setPopoverOpen(false))}
				</PopoverContent>
			</Popover>

			{machine && <div className="@max-[680px]:hidden inline-flex min-w-0 items-center">{machine}</div>}
		</>
	);

	const right = (
		<>
			{!embedded && state.view !== "preview" && active?.text && textFiles > 1 && (
				<StatusBarText className="max-w-40 font-mono @max-[680px]:hidden" data-source-filename="">
					<span className="truncate">{baseName(active.path)}</span>
				</StatusBarText>
			)}
			{state.view !== "preview" && info.caret && (
				<StatusBarText className="tnum @max-[480px]:hidden" data-source-caret="">
					Ln {info.caret.line}, Col {info.caret.column}
				</StatusBarText>
			)}
			{state.view !== "source" && pageCount > 1 && (
				<StatusBarText
					className="tnum"
					aria-label={`Page ${currentPage} of ${pageCount}`}
					data-source-pages=""
					data-current-page={currentPage}
					data-page-count={pageCount}
				>
					{currentPage} / {pageCount}
				</StatusBarText>
			)}
			{state.view !== "source" && !phone && (
				<DropdownMenu>
					<DropdownMenuTrigger
						type="button"
						className={cn(
							"inline-flex h-5 shrink-0 items-center gap-1 rounded-xs px-1.5 text-meta text-muted tnum transition-colors outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph",
							tall,
						)}
						aria-label={`Zoom: ${zoomLabel}`}
						data-zoom-menu-trigger=""
						{...tip("Zoom")}
					>
						<span>{zoomLabel}</span>
						<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
					</DropdownMenuTrigger>
					<DropdownMenuContent side="top" align="end" sideOffset={4} className="min-w-[176px]" data-zoom-menu="">
						<DropdownMenuGroup>
							<DropdownMenuLabel>{`Zoom (${zoomLabel})`}</DropdownMenuLabel>
							<DropdownMenuItem onClick={() => stepZoom(controller, -1)} data-zoom-out="">
								<DropdownMenuIcon>
									<Minus {...uiIcon(14)} />
								</DropdownMenuIcon>
								<span>Zoom out</span>
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => stepZoom(controller, 1)} data-zoom-in="">
								<DropdownMenuIcon>
									<Plus {...uiIcon(14)} />
								</DropdownMenuIcon>
								<span>Zoom in</span>
							</DropdownMenuItem>
						</DropdownMenuGroup>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>
							<DropdownMenuItem onClick={() => controller.patch({ zoom: "fit" })} data-zoom-fit="">
								<DropdownMenuIcon>{state.zoom === "fit" ? <Check {...uiIcon(14)} /> : null}</DropdownMenuIcon>
								<span>Fit width</span>
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => controller.patch({ zoom: 1 })} data-zoom-actual="">
								<DropdownMenuIcon>{state.zoom === 1 ? <Check {...uiIcon(14)} /> : null}</DropdownMenuIcon>
								<span>Actual size</span>
							</DropdownMenuItem>
						</DropdownMenuGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</>
	);

	if (statusSlots) {
		return (
			<>
				{createPortal(left, statusSlots.left)}
				{createPortal(right, statusSlots.right)}
			</>
		);
	}

	return (
		<StatusBar aria-label="Document status" data-document-status-line="" className="h-11 sm:h-6">
			<StatusBarGroup>{left}</StatusBarGroup>
			<StatusBarGroup className="shrink-0 justify-end gap-0.5">{right}</StatusBarGroup>
		</StatusBar>
	);
}
