import type { ReactNode } from "react";
import { Icon, type IconName } from "../icons";

export interface Property {
	icon: IconName;
	label: string;
	value: ReactNode;
}

/** Database properties: icon, muted label, value. */
export function Properties({ items }: { items: Property[] }) {
	return (
		<dl className="my-4 grid grid-cols-[minmax(120px,160px)_1fr] gap-y-1.5 text-ui">
			{items.map((item) => (
				<div key={item.label} className="contents">
					<dt className="flex h-7 items-center gap-2 rounded-sm px-1.5 text-muted">
						<Icon name={item.icon} className="shrink-0" />
						<span className="truncate">{item.label}</span>
					</dt>
					<dd className="flex min-h-7 min-w-0 flex-wrap items-center gap-1.5 rounded-sm px-2 hover:bg-hover">{item.value}</dd>
				</div>
			))}
		</dl>
	);
}
