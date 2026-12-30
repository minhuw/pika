import { cleanAssetName, type PageElement, textOf, webAssets } from "@pika/docs-source";
import { createStore } from "@pika/documents";
import { ChevronRight, Plus, X } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";
import { uiIcon } from "../../../components/icons";
import { cn } from "../../../components/ui";
import { Button, IconButton } from "../../../components/ui/button";
import { FileInput } from "../../../components/ui/file-input";
import { Pressable } from "../../../components/ui/pressable";
import { isFolderSession } from "../../files/folder";
import { errorText, useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import { useWeb, webMainPath } from "./controller";

const OPEN_DEPTH = 3;
/** Parts of a page that show nothing by themselves. */
const QUIET = new Set(["head", "meta", "link", "title", "style", "script", "br", "source", "template"]);
/** Matches `SourceSidebar` row styling: inset focus ring so the scrolling list does not clip it. */
const ROW = "flex h-7 w-full items-center gap-1.5 rounded-sm px-2 text-left text-ui focus-visible:-outline-offset-2 max-sm:h-11";
const NO_ABSENT = createStore<boolean>(false);

export function WebSidebar({ session, shell }: ModeProps) {
	const folder = isFolderSession(session) ? session : undefined;
	const mainAbsent = useStore(folder ? folder.mainAbsent : NO_ABSENT);
	const controller = useWeb(session);
	const { tree, selected, files, activeFileId } = useStore(controller.state);
	/** Rows whose state differs from the default of their depth, by path, so that it survives edits. */
	const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
	const picker = useRef<HTMLInputElement>(null);
	const assets = webAssets(session.doc);
	const names = useSyncExternalStore(
		(listener) => {
			assets.observe(listener);
			return () => assets.unobserve(listener);
		},
		() => [...assets.keys()].sort().join("\n"),
	);

	const rows: { element: PageElement; depth: number; path: string; open: boolean; inner: number[] }[] = [];
	const visit = (ids: readonly number[], depth: number, parent: string) => {
		const shown = ids.filter((id) => !QUIET.has(tree.elements[id]!.tag));
		shown.forEach((id, position) => {
			const element = tree.elements[id]!;
			const path = `${parent}/${position}${element.tag}`;
			const inner = element.children.filter((child) => !QUIET.has(tree.elements[child]!.tag));
			const open = depth < OPEN_DEPTH !== toggled.has(path);
			rows.push({ element, depth, path, open, inner });
			if (open) visit(inner, depth + 1, path);
		});
	};
	// <html> and <body> are always there and always hold everything.
	const unwrap = (ids: readonly number[]): readonly number[] =>
		ids.flatMap((id) => (["html", "body"].includes(tree.elements[id]!.tag) ? unwrap(tree.elements[id]!.children) : [id]));
	visit(unwrap(tree.roots), 0, "");

	const upload = async (files: FileList | null) => {
		for (const file of files ?? []) {
			try {
				const asset = await session.assets.upload(new Uint8Array(await file.arrayBuffer()), file.type);
				const wished = cleanAssetName(file.name.replace(/[^\w.-]+/g, "-"));
				let name = wished;
				for (let n = 2; assets.has(name); n++) name = wished.replace(/(\.[^.]*)?$/, `-${n}$1`);
				session.doc.transact(() => assets.set(name, asset), session.localOrigin);
			} catch (error) {
				shell.notify(`${file.name} was not added: ${errorText(error)}`, "error");
			}
		}
		if (picker.current) picker.current.value = "";
	};

	const mainPath = folder ? webMainPath(folder) : undefined;
	const siblingFiles = folder ? files.filter((file) => file.id !== "main" && file.path !== mainPath) : [];

	const elementList = (
		<ul className="flex flex-col gap-px" aria-label="Elements of the page">
			{rows.map(({ element, depth, path, open, inner }) => {
				const isSelected = activeFileId === "main" && selected?.from === element.start && selected.to === element.end;
				// What an open element holds stands in the rows below it.
				const words = element.name || (open && inner.length > 0 ? "" : textOf(tree, element).slice(0, 60));
				return (
					<li key={path} className="group relative" data-web-element={element.id}>
						<IconButton
							type="button"
							label={open ? "Collapse" : "Expand"}
							aria-expanded={open}
							className={cn(
								"absolute top-0.5 z-10 flex size-6 items-center justify-center rounded-xs text-subtle hover:text-ink focus-visible:-outline-offset-2",
								inner.length === 0 && "invisible",
							)}
							style={{ left: 3 + 12 * depth }}
							onClick={() => {
								const next = new Set(toggled);
								if (!next.delete(path)) next.add(path);
								setToggled(next);
							}}
						>
							<ChevronRight {...uiIcon(14)} className={cn("transition-transform duration-[120ms]", open && "rotate-90")} />
						</IconButton>
						<Pressable
							type="button"
							aria-current={isSelected ? "location" : undefined}
							className={cn(
								"flex h-7 w-full items-center gap-1.5 rounded-sm pr-2 text-left text-meta group-hover:bg-hover group-hover:text-ink focus-visible:-outline-offset-2 max-sm:h-11",
								isSelected ? "text-ink" : "text-muted",
							)}
							style={{ paddingLeft: 26 + 12 * depth }}
							onClick={() => {
								if (folder) controller.open("main");
								controller.patch({
									target: { fileId: "main", from: element.start, to: element.end },
									selected: { from: element.start, to: element.end, element: true },
								});
							}}
						>
							<span className="shrink-0 font-mono">{element.tag}</span>
							<span className="truncate text-subtle">{words}</span>
						</Pressable>
					</li>
				);
			})}
		</ul>
	);

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 pb-4">
			{folder && mainPath ? (
				<>
					<ul className="flex flex-col gap-px" aria-label="Files in this folder">
						{!mainAbsent && (
							<li data-web-file={mainPath}>
								<Pressable
									type="button"
									aria-current={activeFileId === "main" ? "location" : undefined}
									className={cn(ROW, "hover:bg-hover", activeFileId === "main" ? "font-medium text-ink" : "text-muted hover:text-ink")}
									title={mainPath}
									onClick={() => controller.open("main")}
								>
									<span className="truncate">{mainPath}</span>
									<span className="shrink-0 text-meta font-normal text-subtle">
										Main<span className="sr-only"> file</span>
									</span>
								</Pressable>
							</li>
						)}
						{siblingFiles.map((file) => {
							const active = file.id === activeFileId;
							return (
								<li key={file.id} data-web-file={file.path}>
									<Pressable
										type="button"
										aria-current={active ? "location" : undefined}
										className={cn(
											ROW,
											file.text && "hover:bg-hover",
											active ? "font-medium text-ink" : file.text ? "text-muted hover:text-ink" : "text-subtle",
										)}
										title={file.path}
										disabled={!file.text}
										onClick={() => controller.open(file.id)}
									>
										<span className="truncate">{file.path}</span>
									</Pressable>
								</li>
							);
						})}
					</ul>
					{!mainAbsent && (
						<section aria-label="Elements">
							<h3 className="flex h-7 items-center px-2 text-meta text-subtle">Elements</h3>
							{elementList}
						</section>
					)}
				</>
			) : (
				<>
					{elementList}
					<section aria-label="Images">
						<h3 className="flex h-7 items-center px-2 text-meta text-subtle">Images</h3>
						<ul className="flex flex-col gap-px">
							{names
								.split("\n")
								.filter(Boolean)
								.map((name) => (
									<li
										key={name}
										className="group flex h-7 items-center rounded-sm pr-0.5 pl-2 text-ui text-muted hover:bg-hover max-sm:h-11"
									>
										<span className="min-w-0 flex-1 truncate" title={`assets/${name}`}>
											{name}
										</span>
										{!shell.readOnly && (
											<IconButton
												type="button"
												label={`Remove ${name}`}
												size="icon-xs"
												variant="ghost"
												aria-label={`Remove ${name}`}
												className="flex size-6 shrink-0 items-center justify-center rounded-xs opacity-0 group-hover:opacity-100 hover:text-ink focus-visible:-outline-offset-2 focus-visible:opacity-100"
												onClick={() => session.doc.transact(() => assets.delete(name), session.localOrigin)}
											>
												<X {...uiIcon(14)} />
											</IconButton>
										)}
									</li>
								))}
						</ul>
						{!shell.readOnly && (
							<Button
								type="button"
								variant="ghost"
								className="h-7 w-full justify-start px-2 font-normal text-subtle hover:text-ink max-sm:h-11"
								onClick={() => picker.current?.click()}
							>
								<Plus {...uiIcon(14)} />
								Add image
							</Button>
						)}
						<FileInput
							ref={picker}
							accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml"
							multiple
							hidden
							onChange={(event) => void upload(event.target.files)}
						/>
					</section>
				</>
			)}
		</div>
	);
}
