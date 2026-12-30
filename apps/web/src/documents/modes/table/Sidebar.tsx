/** The views of the table, and the columns the open one shows, which lead to their headers. */
import { useRef } from "react";
import { cn } from "../../../components/ui";
import { Pressable } from "../../../components/ui/pressable";
import type { ModeProps } from "../../mode";
import { GroupHeading } from "../../parts";
import { shownColumns, viewColumns } from "./columns";
import { typeIcon } from "./GridParts";
import { ICON } from "./icons";
import { tableStore, useSchema } from "./state";
import { typeName } from "./views";

/** The ring is inset, because the list scrolls and would cut it. */
const ROW = "h-7 rounded-sm px-2 hover:bg-hover hover:text-ink focus-visible:-outline-offset-2 max-sm:h-11";
/** Below the names: past the sign of the type and the gap after it. */
const BELOW_NAMES = "pl-8 text-subtle";

export function Sidebar({ session, shell }: ModeProps) {
	const shown = useSchema(session);
	const list = useRef<HTMLUListElement>(null);
	if (!shown) return null;
	const { schema, view } = shown;
	const columns = shownColumns(schema, view);
	const hidden = viewColumns(schema, view).filter((column) => column.hidden);
	const [firstHidden] = hidden;
	const hiddenText = `${hidden.length} hidden`;
	// A board has no headers to go to.
	const hasHeaders = view.type === "table";
	const showHidden = (columnId: string) =>
		tableStore(session).setState({
			asked: {
				panel: "columns",
				columnId,
				// The button goes when the last hidden column is shown.
				returnTo: () =>
					list.current?.querySelector<HTMLElement>("[data-hidden-columns]") ??
					[...(list.current?.querySelectorAll<HTMLElement>("[data-go-to-column]") ?? [])].at(-1) ??
					null,
			},
		});
	return (
		// Positioned: the hidden words for the types would otherwise lie below the window, and make the whole shell scroll.
		<div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto pb-4 text-ui tracking-normal">
			<ul className="px-2" aria-label="Views">
				{schema.views.map(({ id, name }) => (
					<li key={id}>
						<Pressable
							variant="row"
							aria-current={id === view.id ? "true" : undefined}
							onClick={() => tableStore(session).setState({ viewId: id })}
							className={cn(ROW, id === view.id ? "bg-nav-active font-medium text-ink" : "text-muted")}
						>
							<span className="truncate">{name}</span>
						</Pressable>
					</li>
				))}
			</ul>
			<GroupHeading count={columns.length}>Columns</GroupHeading>
			<ul ref={list} className="px-2" aria-label="Columns">
				{columns.map(({ id, name, type }) => {
					const Icon = typeIcon(type);
					// The sign says the type; the sidebar has no room for its word beside the name.
					const content = (
						<>
							<span className="shrink-0 text-subtle" title={typeName(type)}>
								<Icon {...ICON} />
								<span className="sr-only">{typeName(type)}</span>
							</span>
							<span className="min-w-0 flex-1 truncate" title={name}>
								{name}
							</span>
						</>
					);
					return (
						<li key={id}>
							{hasHeaders ? (
								<Pressable
									variant="row"
									aria-label={`Go to column ${name}`}
									aria-description={typeName(type)}
									onClick={() => tableStore(session).getState().goToColumn?.(id)}
									className={cn(ROW, "gap-2 text-muted")}
									data-go-to-column={id}
								>
									{content}
								</Pressable>
							) : (
								<div className="flex h-7 items-center gap-2 px-2 text-muted">{content}</div>
							)}
						</li>
					);
				})}
				{firstHidden && (
					<li>
						{shell.readOnly ? (
							<div className={cn("flex h-7 items-center pr-2", BELOW_NAMES)}>{hiddenText}</div>
						) : (
							<Pressable
								variant="row"
								aria-label={`${hidden.length} hidden ${hidden.length === 1 ? "column" : "columns"}. Show the list`}
								aria-haspopup="dialog"
								onClick={() => showHidden(firstHidden.columnId)}
								className={cn(ROW, BELOW_NAMES)}
								data-hidden-columns=""
							>
								{hiddenText}
							</Pressable>
						)}
					</li>
				)}
			</ul>
		</div>
	);
}
