import { textModule } from "@pika/docs-text";
import { cn, Pressable } from "../../../components/ui";
import type { ModeProps } from "../../mode";
import { useHeadings, useView } from "./state";

/** "3.1 Agents" as its number and its name, so that the names start on one edge. */
function numbered(text: string): { number?: string; name: string } {
	const match = /^(\d+(?:\.\d+)*[.)]?)\s+(\S.*)$/.exec(text);
	return match ? { number: match[1]!, name: match[2]! } : { name: text };
}

export function Outline({ session, shell }: ModeProps) {
	const headings = useHeadings(session);
	const reading = useView(session, (state) => state.reading);
	const goTo = useView(session, (state) => state.goTo);
	if (headings.length === 0) return <p className="px-4 py-2 text-meta text-subtle">Headings appear here.</p>;
	const [first, ...rest] = headings;
	/** The title of the document stands in the top bar and over the text. */
	const titled = rest.length > 0 && rest.every((heading) => heading.level > first!.level);
	const sections = titled ? rest : headings;
	const base = Math.min(...sections.map((heading) => heading.level));
	/** The section of an offset; -1 is what stands before the first one. */
	const sectionAt = (offset: number) => sections.findLastIndex((heading) => heading.from <= offset);
	/** The changes waiting in each section; one that touches several places counts where it begins. */
	const waiting = new Map<number, Set<string>>();
	const proposals = shell.review?.groups.flatMap((group) => group.edits) ?? [];
	for (const { id, anchor } of [...shell.changes, ...proposals]) {
		if (!anchor) continue;
		const place = textModule.resolveAnchor(session.doc, anchor);
		if (place.state !== "attached" || [...waiting.values()].some((ids) => ids.has(id))) continue;
		const section = sectionAt(place.order);
		waiting.set(section, (waiting.get(section) ?? new Set()).add(id));
	}
	const current = sectionAt(reading);
	const rows = sections.map((heading, index) => ({ index, text: heading.text, from: heading.from, depth: heading.level - base }));
	// Only while a change waits there: the introduction is no section, and the title would stand here a third time.
	if (waiting.has(-1)) rows.unshift({ index: -1, text: "Introduction", from: 0, depth: 0 });
	return (
		<nav aria-label="Outline" className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
			<ul>
				{rows.map(({ index, text, from, depth }) => {
					const { number, name } = numbered(text);
					const count = waiting.get(index)?.size ?? 0;
					return (
						<li key={`${index}:${depth}`}>
							<Pressable
								variant="row"
								type="button"
								onClick={() => goTo?.(from)}
								aria-current={index === current ? "location" : undefined}
								title={text}
								className={cn(
									"relative flex h-7 w-full items-center gap-1.5 rounded-sm pr-2 text-left hover:bg-hover max-sm:h-11",
									depth > 0 ? "text-meta" : "text-ui",
									index === current ? "font-medium text-ink" : "text-muted",
								)}
								style={{ paddingLeft: 8 + depth * 12 }}
							>
								{number && <span className="min-w-4 shrink-0 tnum">{number}</span>}
								<span className="truncate">{name || "Untitled heading"}</span>
								{count > 0 && (
									<span
										className="ml-auto inline-flex shrink-0 items-center gap-1.5 pl-1 text-meta font-normal text-yellow tnum"
										data-outline-changes={count}
									>
										<span aria-hidden="true" className="size-2 rounded-full bg-yellow-glyph" />
										{count}
										<span className="sr-only">to review</span>
									</span>
								)}
							</Pressable>
						</li>
					);
				})}
			</ul>
		</nav>
	);
}
