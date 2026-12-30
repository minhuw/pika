/** The files and the outline, for every mode with a `SourceController`. Nothing here may load an engine. */
import { addSourceFile, checkSourceName, renameSourceFile, type SourceFile, sourceFiles } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { MoreHorizontal, Plus } from "lucide-react";
import { useId, useRef, useState } from "react";
import { uiIcon } from "../../../components/icons";
import { cn } from "../../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu";
import { FileInput } from "../../../components/ui/file-input";
import { Input } from "../../../components/ui/input";
import { Pressable } from "../../../components/ui/pressable";
import { useField } from "../../../lib/useField";
import { sanitize } from "../../../nodes/contract";
import { isFolderSession } from "../../files/folder";
import { errorText, isComposing, useComposition, useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import { returnFocusTo } from "../../returnFocus";
import { sessionHolderOf, sessionPlaceOf } from "../../sessionHolder";
import type { SourceController } from "../source/controller";

/** The ring is inset, because the list scrolls and would cut it. */
const ROW = "flex h-7 w-full items-center gap-1.5 rounded-sm px-2 text-left text-ui focus-visible:-outline-offset-2 max-sm:h-11";

/** `of` names what it is for by its id. `write` gets a name that is new, and answers why it cannot be taken. */
function NameField({
	session,
	of,
	initial,
	label,
	field: title,
	check,
	write,
	onEnd,
}: {
	session: DocumentSession;
	of: string;
	initial: string;
	label: string;
	field: string;
	check: (name: string) => string | undefined;
	write: (name: string) => string | undefined;
	onEnd: () => void;
}) {
	/** Somebody else may rename the file while this is open. */
	const [began] = useState(initial);
	const composition = useComposition();
	const ifNew = (run: (name: string) => string | undefined) => (words: string) =>
		words.trim() && words.trim() !== began ? run(words.trim()) : undefined;
	const where = sessionPlaceOf(session);
	const field = useField(sessionHolderOf(session), {
		key: of,
		label: title,
		value: began,
		owner: session,
		...(where !== undefined && { where }),
		check: ifNew(check),
		write: ifNew(write),
		onEnd,
	});
	const problem = useId();
	return (
		<>
			<Input
				autoFocus
				mono
				aria-label={label}
				aria-invalid={field.reason !== undefined}
				aria-describedby={field.reason === undefined ? undefined : problem}
				{...composition}
				value={field.words}
				className="px-[7px]"
				onFocus={(event) => event.target.select()}
				onChange={(event) => field.type(event.target.value)}
				onBlur={field.commit}
				onKeyDown={(event) => {
					if (isComposing(event)) return;
					if (event.key === "Enter") field.commit();
					if (event.key === "Escape") field.discard();
				}}
			/>
			{field.reason !== undefined && (
				<p id={problem} role="alert" className="px-2 py-1 text-meta break-words text-red" data-name-refused="">
					Not saved: {sanitize(field.reason)}.
				</p>
			)}
		</>
	);
}

export function SourceSidebar({ session, shell, controller }: ModeProps & { controller: SourceController }) {
	const { doc, localOrigin } = session;
	const folder = isFolderSession(session) ? session : undefined;
	const canEditFiles = !shell.readOnly && !folder;
	const { words, files: functions, Asset } = controller.mode;
	const { files, mainId, activeId, outline } = useStore(controller.state);
	const [editing, setEditing] = useState<string | "new">();
	const picker = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLUListElement>(null);
	const active = files.find((file) => file.id === activeId);
	const base = Math.min(...outline.map((heading) => heading.level));

	const change = (run: () => void) => {
		try {
			doc.transact(run, localOrigin);
		} catch (error) {
			shell.notify(errorText(error), "error");
		}
	};
	/** Runs `run` and answers why it was refused. */
	const problemOf = (run: () => void): string | undefined => {
		try {
			run();
		} catch (error) {
			return errorText(error);
		}
		return undefined;
	};
	const nameOfNew = (name: string) => (name.includes(".") ? name : `${name}${words.extension}`);
	const create = (name: string) =>
		problemOf(() => {
			const id = doc.transact(() => addSourceFile(doc, nameOfNew(name), ""), localOrigin);
			queueMicrotask(() => controller.open(id));
		});
	const rename = (id: string, name: string) =>
		problemOf(() => {
			checkSourceName(doc, name, id);
			doc.transact(() => renameSourceFile(doc, id, name), localOrigin);
		});
	const upload = async (list: FileList | null) => {
		for (const file of list ?? []) {
			try {
				const bytes = new Uint8Array(await file.arrayBuffer());
				// Text in another encoding than UTF-8 is refused: its letters would be lost without a word.
				const content = functions.isText(file.name)
					? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
					: await session.assets.upload(bytes, file.type);
				let name = file.name.replace(/[\\/:]/g, "-");
				const taken = new Set(sourceFiles(doc).map((item) => item.path));
				for (let n = 2; taken.has(name); n++) name = file.name.replace(/(\.[^.]*)?$/, `-${n}$1`);
				change(() => void addSourceFile(doc, name, content));
			} catch (error) {
				shell.notify(`${file.name} was not added: ${errorText(error)}`, "error");
			}
		}
	};

	const row = (file: SourceFile) => {
		if (editing === file.id) {
			return (
				<NameField
					session={session}
					of={`file:${file.id}`}
					initial={file.path}
					label="File name"
					field={`Name of ${file.path}`}
					check={(name) => problemOf(() => checkSourceName(doc, name, file.id))}
					write={(name) => rename(file.id, name)}
					onEnd={() => setEditing(undefined)}
				/>
			);
		}
		const canMakeMain = Boolean(
			file.text &&
				functions.canBeMain(file.path) &&
				(!folder || folder.modeType !== "typst" || /\.typ$/i.test(file.path)) &&
				file.id !== mainId,
		);
		const hasMenu = canEditFiles || (!shell.readOnly && canMakeMain);
		return (
			<div className="group relative" data-typst-file={file.path}>
				<Pressable
					aria-current={file.id === activeId ? "location" : undefined}
					className={cn(
						ROW,
						"group-hover:bg-hover",
						hasMenu && "pr-8",
						file.id === activeId ? "font-medium text-ink" : "text-muted group-hover:text-ink",
					)}
					title={file.path}
					disabled={!file.text && !Asset}
					onClick={() => controller.open(file.id)}
				>
					<span className="truncate">{file.path}</span>
					{file.id === mainId && (
						<span className="shrink-0 text-meta font-normal text-subtle">
							Main<span className="sr-only"> file</span>
						</span>
					)}
				</Pressable>
				{hasMenu && (
					<DropdownMenu>
						<DropdownMenuTrigger
							aria-label={`Actions for ${file.path}`}
							className="absolute top-0.5 right-0.5 flex size-6 items-center justify-center rounded-xs text-muted opacity-0 group-hover:opacity-100 hover:text-ink focus-visible:-outline-offset-2 focus-visible:opacity-100 data-popup-open:opacity-100"
						>
							<MoreHorizontal {...uiIcon(14)} />
						</DropdownMenuTrigger>
						<DropdownMenuContent
							align="start"
							// The menu goes away with its row on "Rename", and would give the focus to what had it before.
							finalFocus={returnFocusTo(() =>
								list.current?.querySelector<HTMLElement>(`[data-typst-file="${CSS.escape(file.path)}"] [aria-haspopup]`)?.focus(),
							)}
						>
							{canEditFiles && <DropdownMenuItem onClick={() => setEditing(file.id)}>Rename</DropdownMenuItem>}
							{canMakeMain && (
								<DropdownMenuItem onClick={() => change(() => functions.setMain(doc, file.id))}>Make main file</DropdownMenuItem>
							)}
							{canEditFiles && file.id !== mainId && (
								<DropdownMenuItem onClick={() => change(() => functions.remove(doc, file.id))}>Delete</DropdownMenuItem>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</div>
		);
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 pb-4">
			<ul ref={list} className="flex flex-col gap-px">
				{files.map((file) => (
					<li key={file.id}>{row(file)}</li>
				))}
				{editing === "new" && (
					<li>
						<NameField
							session={session}
							of="file:new"
							initial=""
							label="Name of the new file"
							field="Name of the new file"
							check={(name) => problemOf(() => checkSourceName(doc, nameOfNew(name)))}
							write={create}
							onEnd={() => setEditing(undefined)}
						/>
					</li>
				)}
				{canEditFiles && (
					<li>
						<DropdownMenu>
							<DropdownMenuTrigger className={cn(ROW, "text-subtle hover:bg-hover hover:text-ink")} data-typst-add="">
								<Plus {...uiIcon(14)} />
								Add
							</DropdownMenuTrigger>
							<DropdownMenuContent align="start">
								<DropdownMenuItem onClick={() => setEditing("new")}>New file</DropdownMenuItem>
								<DropdownMenuItem onClick={() => picker.current?.click()}>{words.addFiles}</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
						<FileInput
							ref={picker}
							accept={words.accept}
							multiple
							hidden
							onChange={(event) => {
								void upload(event.target.files).then(() => {
									if (picker.current) picker.current.value = "";
								});
							}}
						/>
					</li>
				)}
			</ul>
			{active?.text && (
				<nav aria-label="Outline">
					<h3 className="flex h-7 items-center px-2 text-meta text-subtle">Outline</h3>
					{outline.length === 0 && <p className="px-2 text-meta text-subtle">Headings appear here.</p>}
					<ol className="flex flex-col gap-px">
						{outline.map((heading) => (
							<li key={heading.start}>
								<Pressable
									className={cn(ROW, "text-muted hover:bg-hover hover:text-ink", heading.level > base && "text-meta")}
									style={{ paddingLeft: 8 + 12 * (heading.level - base) }}
									onClick={() => controller.show({ path: active.path, start: heading.start, end: heading.start })}
								>
									<span className="truncate">{heading.title || "Untitled"}</span>
								</Pressable>
							</li>
						))}
					</ol>
				</nav>
			)}
		</div>
	);
}
