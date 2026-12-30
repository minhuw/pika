/**
 * Calm Neon `Project` context indicator & selector (`DOMAIN.md` §1 & §3, `RFC-016` §6.2):
 * - 1-project repo (`mode: "single"`): quiet, zero-friction single-project chip with no dropdown clutter.
 * - 2+-project repo (`mode: "multi"`): explicit accessible `Select` listing all linked Projects + `"Unscoped"`.
 * - 0-project / unscoped (`mode: "none"`): hidden by default, or optional picker across all logical Projects
 *   when `allowAllWhenUnlinked` is enabled.
 */
import { useMemo } from "react";
import { Icon, uiIcon } from "../../components/icons";
import { cn } from "../../components/ui";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
} from "../../components/ui/select";
import type { LogicalProject } from "../../lib/types";
import { projectDisplayName, resolveDefaultProjectContext, sortLogicalProjects } from "./projectContext";

export const UNSCOPED_PROJECT_VALUE = "__unscoped__";

export interface ProjectContextSelectorProps {
	projects: readonly LogicalProject[];
	repoKey?: string | null;
	activeSidebarProjectId?: string | null;
	/** Controlled value (`undefined` = auto default, `null` = explicitly Unscoped, `string` = explicit project ID). */
	value?: string | null | undefined;
	onChange?: (projectId: string | null) => void;
	/** When true and `mode === "none"`, lets the owner pick from any logical Project or `"Unscoped"`. */
	allowAllWhenUnlinked?: boolean;
	/** Optional callback to open the M:N Project Manager dialog. */
	onOpenProjectManager?: () => void;
	/** `"quiet"` renders a borderless 12px muted trigger for the bottom target rail. */
	variant?: "default" | "quiet";
	disabled?: boolean;
	compact?: boolean;
	ariaLabel?: string;
	className?: string;
}

export function ProjectContextSelector({
	projects,
	repoKey,
	activeSidebarProjectId,
	value,
	onChange,
	allowAllWhenUnlinked = false,
	onOpenProjectManager,
	variant = "default",
	disabled = false,
	compact = false,
	ariaLabel,
	className,
}: ProjectContextSelectorProps) {
	const resolved = useMemo(
		() =>
			resolveDefaultProjectContext({
				projects,
				repoKey: repoKey ?? null,
				activeSidebarProjectId: activeSidebarProjectId ?? null,
				explicitProjectId: value,
			}),
		[activeSidebarProjectId, projects, repoKey, value],
	);

	const allSortedProjects = useMemo(
		() => (allowAllWhenUnlinked && resolved.mode === "none" ? sortLogicalProjects(projects) : []),
		[allowAllWhenUnlinked, projects, resolved.mode],
	);

	if (resolved.mode === "single") {
		const singleProject = resolved.candidates[0]!;
		const label = projectDisplayName(singleProject);
		return (
			<div
				className={cn("inline-flex min-w-0 items-center gap-1.5", className)}
				data-project-context-mode="single"
				data-project-context-id={resolved.projectId ?? ""}
			>
				<span
					role="status"
					aria-label={`Project context: ${label}`}
					title={`Project: ${label}`}
					data-project-context-chip=""
					className={cn(
						"inline-flex h-6 min-w-0 items-center gap-1.5 rounded-xs bg-soft px-2 text-meta font-medium text-muted select-none",
						compact ? "max-w-[180px]" : "max-w-[240px]",
					)}
				>
					<Icon name="tokens" {...uiIcon(14)} className="shrink-0 opacity-80" />
					<span className="min-w-0 truncate">{label}</span>
				</span>
			</div>
		);
	}

	const options = resolved.mode === "multi" ? resolved.candidates : allowAllWhenUnlinked ? allSortedProjects : [];
	if (options.length === 0) return null;

	const isMulti = resolved.mode === "multi";
	const selectedProjectId =
		resolved.projectId && options.some((project) => project.id === resolved.projectId) ? resolved.projectId : null;
	const selectValue = selectedProjectId ?? UNSCOPED_PROJECT_VALUE;

	const items: Record<string, string> = {
		[UNSCOPED_PROJECT_VALUE]: "Unscoped",
	};
	for (const project of options) {
		items[project.id] = projectDisplayName(project);
	}

	const triggerTooltip = isMulti
		? "This repository belongs to multiple projects. Choose which project context to use."
		: "Choose a logical project context or leave unscoped.";
	const triggerAriaLabel =
		ariaLabel ??
		(isMulti
			? "Project context (repository belongs to multiple projects)"
			: "Project context");

	return (
		<div
			className={cn("inline-flex min-w-0 items-center gap-1.5", className)}
			data-project-context-mode={resolved.mode}
			data-project-context-id={selectedProjectId ?? ""}
		>
			<Select
				items={items}
				value={selectValue}
				disabled={disabled}
				onValueChange={(next) => {
					const nextId = next === UNSCOPED_PROJECT_VALUE || next == null ? null : String(next);
					onChange?.(nextId);
				}}
			>
				<SelectTrigger
					aria-label={triggerAriaLabel}
					title={triggerTooltip}
					data-project-context-select=""
					className={
						variant === "quiet"
							? cn(
									"h-6 w-auto min-w-0 gap-1 rounded-sm border-0 bg-transparent px-1.5 text-meta font-normal text-muted hover:bg-soft hover:text-ink data-popup-open:bg-soft data-popup-open:text-ink",
									compact ? "max-w-[132px]" : "max-w-[180px]",
								)
							: cn("w-auto min-w-[140px]", compact ? "h-6 max-w-[200px]" : "h-7 max-w-[240px]")
					}
				>
					<span className={cn("inline-flex min-w-0 items-center", variant === "quiet" ? "gap-1" : "gap-1.5")}>
						<Icon
							name={variant === "quiet" ? "folder" : "tokens"}
							{...uiIcon(14)}
							className={cn("shrink-0", variant === "quiet" ? "opacity-80" : "text-muted")}
						/>
						<SelectValue placeholder="Choose project…" />
					</span>
				</SelectTrigger>
				<SelectContent side={variant === "quiet" ? "top" : "bottom"}>
					<SelectGroup>
						<SelectLabel>{isMulti ? `Projects for this repo (${options.length})` : "Projects"}</SelectLabel>
						{options.map((project) => (
							<SelectItem
								key={project.id}
								value={project.id}
								data-project-context-option={project.id}
							>
								{projectDisplayName(project)}
							</SelectItem>
						))}
					</SelectGroup>
					<SelectSeparator />
					<SelectItem value={UNSCOPED_PROJECT_VALUE} data-project-context-option={UNSCOPED_PROJECT_VALUE}>
						Unscoped
					</SelectItem>
					{onOpenProjectManager && (
						<>
							<SelectSeparator />
							<div className="px-1 pb-0.5" data-project-context-manage-footer="">
								<button
									type="button"
									disabled={disabled}
									onMouseDown={(event) => event.preventDefault()}
									onClick={() => onOpenProjectManager()}
									aria-label="Manage projects"
									title="Manage projects and repository links"
									data-project-context-manage=""
									className="flex h-7 w-full items-center rounded-sm px-2 text-left text-meta text-muted transition-colors duration-[120ms] outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:opacity-45"
								>
									Manage projects…
								</button>
							</div>
						</>
					)}
				</SelectContent>
			</Select>

		</div>
	);
}
