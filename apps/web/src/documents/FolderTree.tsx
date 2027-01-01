/** The folders of the library in the sidebar, beside the list and the graph: each shows what is in it and below it. */
import type { DocumentFolder, DocumentsClient } from "@pika/documents";
import { ChevronRight, FileMinus2, Files, Folder, type LucideIcon, MoreHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import {
	Button,
	cn,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
	IconButton,
	Pressable,
} from "../components/ui";
import { sanitize } from "../nodes/contract";
import { RenameFolderDialog } from "./FolderDialogs";
import { type FolderNode, folderTree, renamedFolder } from "./library";

const INDENT_PX = 12;

export function FolderTree({
	client,
	folders,
	folder,
	onFolder,
}: {
	client: DocumentsClient;
	folders: readonly DocumentFolder[];
	/** Undefined: all documents. Empty: those in no folder. */
	folder: string | undefined;
	onFolder: (folder: string | undefined) => void;
}) {
	const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
	const [renaming, setRenaming] = useState<string>();
	const tree = useRef<HTMLElement>(null);
	/** A folder with another name has another row, which takes the focus when the one that had it goes. */
	const renamed = useRef<{ from: string; to: string }>(undefined);
	useEffect(() => {
		if (!renamed.current) return;
		const rowOf = (path: string) => tree.current?.querySelector<HTMLElement>(`[data-folder-filter="${CSS.escape(path)}"]`);
		const { from, to } = renamed.current;
		if (rowOf(from)) return;
		renamed.current = undefined;
		if (document.activeElement === document.body) rowOf(to)?.focus();
	});
	const toggle = (path: string) =>
		setClosed((now) => {
			const next = new Set(now);
			if (!next.delete(path)) next.add(path);
			return next;
		});
	const place = (label: string, Icon: LucideIcon, value: string | undefined, name: string) => (
		<li>
			<Pressable
				variant="row"
				onClick={() => onFolder(value)}
				aria-current={folder === value ? "true" : undefined}
				className={cn("h-7 gap-2 rounded-sm px-2 text-ui text-ink hover:bg-hover max-sm:h-11", folder === value && "bg-active font-medium")}
				data-folder-filter={name}
			>
				<Icon {...uiIcon(14)} className="shrink-0 text-muted" />
				<span className="min-w-0 truncate">{label}</span>
			</Pressable>
		</li>
	);
	const row = ({ path, name, count, children }: FolderNode, depth: number) => {
		const isOpen = !closed.has(path);
		const label = sanitize(name);
		return (
			<li key={path}>
				<div className="group relative">
					<Pressable
						variant="row"
						onClick={() => onFolder(path)}
						aria-current={folder === path ? "true" : undefined}
						aria-label={`${sanitize(path)}, ${count} ${count === 1 ? "document" : "documents"}`}
						title={sanitize(path)}
						style={{ paddingLeft: 8 + depth * INDENT_PX }}
						className={cn(
							"h-7 gap-2 rounded-sm pr-2 text-ui text-ink group-hover:bg-hover max-sm:h-11 max-sm:pr-12",
							folder === path && "bg-active font-medium",
						)}
						data-folder-filter={path}
					>
						{/* The button that folds stands here. */}
						<span className="size-3.5 shrink-0" />
						<span className="min-w-0 flex-1 truncate">{label}</span>
						<span className="shrink-0 text-meta font-normal text-subtle tnum sm:group-hover:opacity-0 sm:group-has-[[data-folder-actions]:focus-visible]:opacity-0 sm:group-has-[[data-folder-actions][data-popup-open]]:opacity-0">
							{count}
						</span>
					</Pressable>
					<span
						className="absolute top-1/2 flex size-3.5 -translate-y-1/2 items-center justify-center"
						style={{ left: 8 + depth * INDENT_PX }}
					>
						{children.length > 0 ? (
							<IconButton
								label={`${isOpen ? "Fold" : "Unfold"} ${label}`}
								variant="ghost"
								size="icon-xs"
								aria-expanded={isOpen}
								onClick={() => toggle(path)}
								data-folder-toggle={path}
							>
								<ChevronRight {...uiIcon(14)} className={cn("transition-transform motion-reduce:transition-none", isOpen && "rotate-90")} />
							</IconButton>
						) : (
							<Folder {...uiIcon(14)} className="pointer-events-none text-muted" />
						)}
					</span>
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									type="button"
									variant="ghost"
									size="icon-xs"
									aria-label={`Actions for ${label}`}
									className="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100 max-sm:size-11 max-sm:opacity-100"
									data-folder-actions={path}
								/>
							}
						>
							<MoreHorizontal {...uiIcon(14)} />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-[140px]">
							<DropdownMenuItem onClick={() => setRenaming(path)} data-rename-folder="">
								Rename…
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
				{children.length > 0 && isOpen && <ul>{children.map((child) => row(child, depth + 1))}</ul>}
			</li>
		);
	};
	return (
		<nav ref={tree} aria-label="Document folders" className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-4" data-folder-tree="">
			<ul>
				{place("All documents", Files, undefined, "all")}
				{place("Unfiled", FileMinus2, "", "unfiled")}
			</ul>
			<ul className="mt-2">{folderTree(folders).map((node) => row(node, 0))}</ul>
			{renaming !== undefined && (
				<RenameFolderDialog
					client={client}
					folder={renaming}
					onRenamed={(to) => {
						renamed.current = { from: renaming, to };
						if (folder) onFolder(renamedFolder(folder, renaming, to) || undefined);
					}}
					onClose={() => setRenaming(undefined)}
				/>
			)}
		</nav>
	);
}
