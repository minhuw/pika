/** Which conversation of the Bot is open, and a search over all of them. It stands in the bar, beside the Bot's name. */
import { ChevronDown, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { uiIcon } from "../../../components/icons";
import { Button } from "../../../components/ui/button";
import { Combobox, ComboboxGroup, ComboboxGroupLabel, ComboboxInput, ComboboxItem, ComboboxList } from "../../../components/ui/combobox";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover";
import type { BotConversationSummary, LogicalProject } from "../../../lib/api";
import { useNow } from "../../../lib/hooks";
import { sanitize } from "../../contract";
import { WorkingRing } from "../status";
import { type BotConversationGroup, conversationGroup, conversationTitle, isWorkingConversation } from "./botActivity";
import { formatTimeAgo, resolveProjectName } from "./types";

const GROUPS: readonly { id: BotConversationGroup; label: string }[] = [
	{ id: "direct", label: "Direct" },
	{ id: "automations", label: "Automations" },
	{ id: "rooms", label: "Rooms" },
	{ id: "documents", label: "Documents" },
];

/** Why the conversation takes no more messages. */
function readOnlyWord(conv: BotConversationSummary): string | undefined {
	if (conv.archived) return "Archived";
	if (conv.lifecycleState === "released") return "Released";
	if (conv.lifecycleState === "sealed") return "Sealed";
	return undefined;
}

const titleOf = (conv: BotConversationSummary, homeId: string | undefined): string =>
	conv.id === homeId && !conv.name?.trim() ? "Chat" : sanitize(conversationTitle(conv));

const lastAt = (conv: BotConversationSummary): number => conv.lastTurnAt ?? conv.updatedAt ?? conv.createdAt ?? 0;

export interface BotConversationSwitcherProps {
	conversations: readonly BotConversationSummary[];
	/** The open conversation; none while a draft is. */
	selectedId?: string | undefined;
	homeId?: string | undefined;
	draftIntent: "home" | "new";
	projects?: readonly LogicalProject[] | undefined;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSelect: (convId: string) => void;
}

interface SwitcherRow {
	conv: BotConversationSummary;
	title: string;
	scope: string;
	word: string | undefined;
	group: BotConversationGroup;
}

export function BotConversationSwitcher({
	conversations,
	selectedId,
	homeId,
	draftIntent,
	projects,
	open,
	onOpenChange,
	onSelect,
}: BotConversationSwitcherProps) {
	const [query, setQuery] = useState("");
	const now = useNow(open, 30_000);

	const selected = conversations.find((conv) => conv.id === selectedId);
	const title = selected ? titleOf(selected, homeId) : selectedId ? "Conversation" : draftIntent === "home" ? "Chat" : "New chat";

	const rows = useMemo<SwitcherRow[]>(() => {
		const needle = query.trim().toLowerCase();
		const all = [...conversations]
			.sort((a, b) => lastAt(b) - lastAt(a))
			.map((conv) => ({
				conv,
				title: titleOf(conv, homeId),
				scope: sanitize(resolveProjectName(projects, conv.projectId)),
				word: readOnlyWord(conv),
				group: conversationGroup(conv),
			}))
			.filter((row) => !needle || `${row.title} ${row.scope} ${row.word ?? ""}`.toLowerCase().includes(needle));
		return GROUPS.flatMap(({ id }) => all.filter((row) => row.group === id));
	}, [conversations, homeId, projects, query]);

	const change = (next: boolean) => {
		if (!next) setQuery("");
		onOpenChange(next);
	};

	return (
		<Popover open={open} onOpenChange={change}>
			<PopoverTrigger
				render={<Button type="button" variant="ghost" size="sm" className="min-w-0 shrink gap-1 px-2 font-normal" />}
				aria-label={`Conversation: ${title}`}
				data-bot-switcher=""
			>
				<span className="min-w-0 truncate">{title}</span>
				<ChevronDown {...uiIcon(14)} className="shrink-0" />
			</PopoverTrigger>
			<PopoverContent
				align="start"
				className="flex max-h-[min(480px,var(--available-height))] w-[360px] max-w-[calc(100vw-16px)] flex-col overflow-hidden"
				aria-label="Conversations of this bot"
				data-bot-switcher-list=""
			>
				<Combobox<SwitcherRow>
					inline
					open
					autoHighlight
					items={rows}
					filter={null}
					value={rows.find((row) => row.conv.id === selectedId) ?? null}
					inputValue={query}
					onInputValueChange={setQuery}
					itemToStringLabel={(row) => row.title}
					itemToStringValue={(row) => row.conv.id}
					isItemEqualToValue={(a, b) => a.conv.id === b.conv.id}
					onValueChange={(row) => {
						if (!row) return;
						change(false);
						onSelect(row.conv.id);
					}}
				>
					<div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3">
						<Search {...uiIcon(14)} className="shrink-0 text-subtle" />
						<ComboboxInput
							type="search"
							autoFocus
							placeholder="Search conversations…"
							aria-label="Search conversations"
							onKeyDown={(event) => {
								if (event.key !== "Escape") return;
								event.preventDefault();
								event.stopPropagation();
								change(false);
							}}
							className="h-full min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 focus:border-transparent focus:shadow-none"
							data-bot-switcher-search=""
						/>
					</div>
					{rows.length === 0 && (
						<p className="px-3 py-5 text-center text-meta text-subtle" role="status">
							{query.trim() ? `No matches for “${query.trim()}”` : "No conversations yet"}
						</p>
					)}
					<ComboboxList aria-label="Conversations" className="min-h-0 flex-1 p-1">
						{GROUPS.map(({ id, label }) => {
							const own = rows.filter((row) => row.group === id);
							if (own.length === 0) return null;
							return (
								<ComboboxGroup key={id} data-bot-switcher-group={id}>
									<ComboboxGroupLabel className="font-medium">{label}</ComboboxGroupLabel>
									{own.map((row) => (
										<ComboboxItem
											key={row.conv.id}
											value={row}
											index={rows.indexOf(row)}
											className="h-7 py-0 pointer-coarse:h-11"
											data-active={row.conv.id === selectedId ? "true" : undefined}
											data-bot-switcher-item={row.conv.id}
										>
											<span className={row.conv.id === selectedId ? "min-w-0 truncate font-medium" : "min-w-0 truncate"}>{row.title}</span>
											{row.scope && <span className="max-w-[40%] shrink-0 truncate text-meta text-subtle">{row.scope}</span>}
											<span className="ml-auto flex shrink-0 items-center gap-2 pl-2 text-meta text-subtle tnum">
												{row.word && <span>{row.word}</span>}
												{isWorkingConversation(row.conv) ? (
													<>
														<WorkingRing size={14} />
														<span className="sr-only">Working</span>
													</>
												) : (
													<span>{formatTimeAgo(lastAt(row.conv) || undefined, now)}</span>
												)}
											</span>
										</ComboboxItem>
									))}
								</ComboboxGroup>
							);
						})}
					</ComboboxList>
				</Combobox>
			</PopoverContent>
		</Popover>
	);
}
