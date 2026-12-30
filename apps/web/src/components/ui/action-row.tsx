/**
 * Canonical list action row (`ActionRow`): title, quiet `MetaLine`, a single primary action slot,
 * and an optional Base UI `DropdownMenu` overflow trigger (`⋯`) so list rows never devolve into button matrices.
 */
import { MoreHorizontal } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { uiIcon } from "../icons";
import { IconButton } from "./button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "./dropdown-menu";
import { MetaLine } from "./status";
import { cn } from "./utils";

export type ActionRowMenuItem =
	| "separator"
	| {
			id: string;
			label: string;
			icon?: ReactNode;
			onSelect: () => void;
			disabled?: boolean;
			destructive?: boolean;
	  };

export interface ActionRowProps extends Omit<ComponentPropsWithoutRef<"div">, "title"> {
	leading?: ReactNode;
	title: ReactNode;
	/** Array of metadata items rendered via `MetaLine`, or custom metadata node. */
	meta?: readonly ReactNode[] | ReactNode;
	description?: ReactNode;
	/** Single quiet primary action displayed inline. */
	action?: ReactNode;
	/** Secondary/destructive overflow actions collapsed behind a `⋯` Base UI DropdownMenu. */
	menuItems?: readonly ActionRowMenuItem[];
	menuLabel?: string;
}

export function ActionRow({
	leading,
	title,
	meta,
	description,
	action,
	menuItems,
	menuLabel = "More actions",
	className,
	...props
}: ActionRowProps) {
	const hasMenu = Boolean(menuItems && menuItems.length > 0);
	return (
		<div
			data-slot="action-row"
			className={cn("flex items-center justify-between gap-3 py-2.5", className)}
			{...props}
		>
			<div className="flex min-w-0 flex-1 items-start gap-2.5">
				{leading && <div className="mt-0.5 shrink-0">{leading}</div>}
				<div className="min-w-0 flex-1">
					<div className="truncate text-ui font-medium text-ink">{title}</div>
					{Array.isArray(meta) ? (
						<MetaLine items={meta} className="mt-0.5" />
					) : (
						meta && <div className="mt-0.5 text-meta text-muted">{meta}</div>
					)}
					{description && <div className="mt-0.5 text-meta text-muted">{description}</div>}
				</div>
			</div>
			{(action || hasMenu) && (
				<div className="flex shrink-0 items-center gap-1">
					{action}
					{hasMenu && menuItems && (
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<IconButton label={menuLabel} size="icon-sm" variant="ghost">
										<MoreHorizontal {...uiIcon(14)} />
									</IconButton>
								}
							/>
							<DropdownMenuContent align="end">
								{menuItems.map((entry, idx) =>
									entry === "separator" ? (
										<DropdownMenuSeparator key={`sep-${idx}`} />
									) : (
										<DropdownMenuItem
											key={entry.id}
											disabled={entry.disabled}
											variant={entry.destructive ? "destructive" : "default"}
											onClick={entry.onSelect}
										>
											{entry.icon && <DropdownMenuIcon>{entry.icon}</DropdownMenuIcon>}
											<span className="min-w-0 truncate">{entry.label}</span>
										</DropdownMenuItem>
									),
								)}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</div>
			)}
		</div>
	);
}
