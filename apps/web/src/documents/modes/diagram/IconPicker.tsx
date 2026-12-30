import { ICON_NAMES, ICONS } from "@pika/docs-diagram";
import { useState } from "react";
import { Input } from "../../../components/ui/input";
import { Tool } from "../../canvas/controls";
import { isComposing, useComposition } from "../../hooks";

const wordsOf = (name: string): string => name.replace("logo-", "").replaceAll("-", " ");

/** All icons of figures, to be found by name. */
export function IconPicker({ value, onPick }: { value?: string | null; onPick: (name: string) => void }) {
	const [search, setSearch] = useState("");
	const composition = useComposition();
	const wanted = search.trim().toLowerCase().split(/\s+/);
	const found = ICON_NAMES.filter((name) => wanted.every((word) => name.includes(word)));
	return (
		<div className="flex w-[272px] flex-col gap-2">
			<Input
				autoFocus
				aria-label="Search icons"
				placeholder="Search icons"
				{...composition}
				value={search}
				onChange={(event) => setSearch(event.target.value)}
				onKeyDown={(event) => {
					if (event.key !== "Enter" || isComposing(event) || !found[0]) return;
					event.preventDefault();
					onPick(found[0]);
				}}
			/>
			<div className="grid max-h-[232px] grid-cols-8 gap-1 overflow-y-auto" data-diagram-icons="">
				{found.map((name) => {
					const { paths, filled } = ICONS[name]!;
					return (
						<Tool key={name} label={wordsOf(name)} active={name === value} onClick={() => onPick(name)} data-icon={name}>
							<svg
								width="16"
								height="16"
								viewBox="0 0 24 24"
								aria-hidden="true"
								className={filled ? "fill-current" : "fill-none stroke-current"}
								strokeWidth={filled ? undefined : 2.25}
								strokeLinecap="round"
								strokeLinejoin="round"
							>
								{paths.map((d) => (
									<path key={d} d={d} />
								))}
							</svg>
						</Tool>
					);
				})}
			</div>
			{found.length === 0 && <p className="pb-1 text-center text-[13px] text-muted">No icon has this name.</p>}
		</div>
	);
}
