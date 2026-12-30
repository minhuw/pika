/** Reads a CSV file into the table: which file, how it is written, where its columns go, and what came of it. */
import type {
	ColumnId,
	CsvColumnTarget,
	CsvFormat,
	CsvPreview,
	ImportJob,
	ImportResult,
	TableSchema,
	TableSession,
} from "@pika/documents/table";
import { Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../../../components/ui/button";
import { Dialog, DialogFooter } from "../../../../components/ui/dialog";
import { FileInput } from "../../../../components/ui/file-input";
import { cn } from "../../../../components/ui/utils";
import { sanitize } from "../../../../nodes/contract";
import { formatBytes } from "../../../../trace/format";
import { useStore } from "../../../hooks";
import {
	type Answers,
	type CsvType,
	canTake,
	columnOf,
	conventionsOf,
	defaultTargets,
	localTimeZone,
	NEW_TYPES,
	newColumn,
	optionColumns,
	type Question,
	questionsOf,
	sampleRows,
	targetsProblem,
	withNewIds,
} from "./columns";
import { type CsvSource, ENCODINGS, type Encoding, openCsv, utf8Chunks } from "./encoding";
import { type CsvProblem, problemOf, wasCancelled } from "./errors";
import { Check, Choice, Field, ICON, InvalidCells, Problem, Progress, Sheet } from "./parts";

const DELIMITERS = [
	{ value: ",", label: "Comma" },
	{ value: ";", label: "Semicolon" },
	{ value: "\t", label: "Tab" },
	{ value: "|", label: "Vertical bar" },
];
const INVALID = [
	{ value: "refuse", label: "Refuse the import" },
	{ value: "empty", label: "Leave the cell empty" },
] as const;
type Invalid = (typeof INVALID)[number]["value"];
const PREVIEW_ROWS = 6;
const ZONED = /\d:\d\d.*(?:Z|UTC|GMT|[+-]\d\d:?\d\d)$/i;

type Step =
	| { at: "choose" }
	/** The file is read through, or the server looks at its start. */
	| { at: "reading"; name: string }
	| { at: "setup" }
	| { at: "running"; job: ImportJob }
	| { at: "done"; result: ImportResult };
interface Opened {
	source: CsvSource;
	preview: CsvPreview;
	schema: TableSchema;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export interface ImportDialogProps {
	table: TableSession;
	/** Dropped on the table before the dialog opened. */
	file?: File;
	onClose: () => void;
}

/** Mount it to open it. */
export function ImportDialog({ table, file, onClose }: ImportDialogProps) {
	const schema = useStore(table.schema);
	const [step, setStep] = useState<Step>({ at: "choose" });
	const [opened, setOpened] = useState<Opened>();
	const [wanted, setWanted] = useState<Partial<CsvFormat>>({});
	/** What the person chose, by position in the file. The others have their default. */
	const [chosen, setChosen] = useState<Readonly<Record<number, CsvColumnTarget>>>({});
	const [answers, setAnswers] = useState<Answers>({});
	const [invalid, setInvalid] = useState<Invalid>("refuse");
	/** Undefined until the person says it. */
	const [creates, setCreates] = useState<boolean>();
	const [problem, setProblem] = useState<CsvProblem>();
	const [notice, setNotice] = useState<string>();
	/** The same file is read again, in another way. */
	const [rereading, setRereading] = useState(false);
	const reading = useRef<AbortController>(undefined);
	const running = useRef<ImportJob>(undefined);
	/** The import was cancelled when the server may have written its rows already. */
	const cancelledLate = useRef(false);

	const read = async (next: File, again?: { encoding?: Encoding; format: Partial<CsvFormat>; source?: CsvSource }) => {
		reading.current?.abort();
		const abort = new AbortController();
		reading.current = abort;
		if (again) setRereading(true);
		else setStep({ at: "reading", name: next.name });
		setProblem(undefined);
		setNotice(undefined);
		try {
			const source = again?.source ?? (await openCsv(next, { ...(again?.encoding && { wanted: again.encoding }), signal: abort.signal }));
			const preview = await table.previewCsv(source.head, again?.format);
			if (abort.signal.aborted) return;
			const present = table.schema.get();
			if (!present) throw new Error("The columns of the table are not here yet");
			setOpened({ source, preview, schema: present });
			setWanted(again?.format ?? {});
			// Other columns, or other names: earlier choices say nothing about them.
			setChosen({});
			setAnswers({});
			setCreates(undefined);
			setStep({ at: "setup" });
		} catch (error) {
			if (abort.signal.aborted) return;
			setProblem(problemOf(error));
			// When it was read before, that is still shown and still true.
			if (!again) setStep({ at: "choose" });
		} finally {
			if (!abort.signal.aborted) setRereading(false);
		}
	};

	// Opened with a file, and closed while something runs.
	const readRef = useRef(read);
	useEffect(() => {
		readRef.current = read;
	});
	useEffect(() => {
		if (file) void readRef.current(file);
		return () => {
			reading.current?.abort();
			running.current?.cancel();
		};
	}, [file]);

	const choose = (files: readonly File[]) => {
		const [first] = files;
		if (!first) return;
		if (files.length > 1) return setProblem({ message: "Choose one file at a time.", cells: [] });
		void read(first);
	};

	const start = async (
		{ source, preview }: Opened,
		targets: CsvColumnTarget[],
		given: Answers,
		onInvalid: Invalid,
		createOptions: boolean,
	) => {
		setProblem(undefined);
		setNotice(undefined);
		cancelledLate.current = false;
		try {
			const job = table.importCsv({
				chunks: utf8Chunks(source),
				bytes: source.bytes,
				format: { ...preview.format, conventions: conventionsOf(preview, given) },
				columns: withNewIds(targets),
				invalid: onInvalid,
				createOptions,
			});
			running.current = job;
			setStep({ at: "running", job });
			setStep({ at: "done", result: await job.result });
		} catch (error) {
			if (wasCancelled(error)) {
				setNotice(
					cancelledLate.current
						? "The import was cancelled. Rows that were written already were taken back, except those somebody edited in the meantime."
						: "The import was cancelled. Nothing was added.",
				);
			} else setProblem(problemOf(error));
			setStep({ at: "setup" });
		} finally {
			running.current = undefined;
		}
	};

	const present = schema ?? opened?.schema;
	return (
		// While it runs, only Cancel ends it: a press beside the dialog must not take the rows back.
		<Dialog open onOpenChange={(open) => !open && step.at !== "running" && onClose()}>
			<Sheet title="Import CSV" className={step.at === "setup" ? "max-w-[960px]" : "max-w-[560px]"}>
				{step.at === "choose" && (
					<>
						<ChooseFile onFiles={choose} />
						{problem && <Problem {...problem} />}
						<DialogFooter className="mt-0">
							<Button variant="outline" onClick={onClose}>
								Close
							</Button>
						</DialogFooter>
					</>
				)}
				{step.at === "reading" && (
					<>
						<Progress label={`Reading ${sanitize(step.name)}…`} />
						<DialogFooter className="mt-0">
							<Button variant="outline" onClick={onClose}>
								Cancel
							</Button>
						</DialogFooter>
					</>
				)}
				{step.at === "setup" && opened && present && (
					<Setup
						{...opened}
						schema={present}
						chosen={chosen}
						answers={answers}
						invalid={invalid}
						creates={creates}
						problem={problem}
						notice={notice}
						rereading={rereading}
						onEncoding={(encoding) => void read(opened.source.file, { encoding, format: wanted })}
						onFormat={(format) => void read(opened.source.file, { source: opened.source, format: { ...wanted, ...format } })}
						onTarget={(index, target) => setChosen((before) => ({ ...before, [index]: target }))}
						onAnswer={(answer) => setAnswers((before) => ({ ...before, ...answer }))}
						onInvalid={setInvalid}
						onCreates={setCreates}
						onAnotherFile={() => {
							setProblem(undefined);
							setNotice(undefined);
							setStep({ at: "choose" });
						}}
						onStart={(targets, given, onInvalid, createOptions) => void start(opened, targets, given, onInvalid, createOptions)}
						onClose={onClose}
					/>
				)}
				{step.at === "running" && opened && (
					<Running
						job={step.job}
						bytes={opened.source.bytes}
						onCancel={() => {
							cancelledLate.current = step.job.progress.get().state === "applying";
							step.job.cancel();
						}}
					/>
				)}
				{step.at === "done" && <Done result={step.result} onClose={onClose} />}
			</Sheet>
		</Dialog>
	);
}

function ChooseFile({ onFiles }: { onFiles: (files: readonly File[]) => void }) {
	const input = useRef<HTMLInputElement>(null);
	const [over, setOver] = useState(false);
	return (
		<section
			aria-label="File"
			onDragOver={(event) => {
				event.preventDefault();
				setOver(true);
			}}
			onDragLeave={() => setOver(false)}
			onDrop={(event) => {
				event.preventDefault();
				setOver(false);
				onFiles([...event.dataTransfer.files]);
			}}
			className={cn(
				"flex flex-col items-center gap-3 rounded-sm border border-dashed border-line-strong px-6 py-12 text-center",
				over && "bg-hover",
			)}
			data-csv-drop=""
		>
			<p className="text-muted">Drop a CSV file here, or</p>
			<Button onClick={() => input.current?.click()}>
				<Upload {...ICON} />
				Choose a file
			</Button>
			<FileInput
				ref={input}
				hidden
				accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
				onChange={(event) => {
					const files = [...(event.target.files ?? [])];
					event.target.value = "";
					onFiles(files);
				}}
				data-csv-file=""
			/>
		</section>
	);
}

function Setup({
	source,
	preview,
	schema,
	chosen,
	answers,
	invalid,
	creates,
	problem,
	notice,
	rereading,
	onEncoding,
	onFormat,
	onTarget,
	onAnswer,
	onInvalid,
	onCreates,
	onAnotherFile,
	onStart,
	onClose,
}: Opened & {
	chosen: Readonly<Record<number, CsvColumnTarget>>;
	answers: Answers;
	invalid: Invalid;
	creates: boolean | undefined;
	problem: CsvProblem | undefined;
	notice: string | undefined;
	rereading: boolean;
	onEncoding: (encoding: Encoding) => void;
	onFormat: (format: Partial<CsvFormat>) => void;
	onTarget: (index: number, target: CsvColumnTarget) => void;
	onAnswer: (answer: Answers) => void;
	onInvalid: (invalid: Invalid) => void;
	onCreates: (creates: boolean) => void;
	onAnotherFile: () => void;
	onStart: (targets: CsvColumnTarget[], answers: Answers, invalid: Invalid, createOptions: boolean) => void;
	onClose: () => void;
}) {
	const defaults = defaultTargets(preview, schema);
	const targets = defaults.map((target, index) => chosen[index] ?? target);
	const questions = questionsOf(preview, targets, schema);
	const open = questions.filter(({ about }) => answers[about] === undefined);
	const blocked = targetsProblem(targets, schema);
	const { delimiter, header } = preview.format;
	const delimiters = DELIMITERS.some(({ value }) => value === delimiter)
		? DELIMITERS
		: [...DELIMITERS, { value: delimiter, label: `"${delimiter}"` }];
	const rows = sampleRows(preview);
	const zoned = targets.some(
		(target, i) => columnOf(target, schema)?.type === "date" && rows.some((row) => ZONED.test((row[i] ?? "").trim())),
	);
	const { fresh, existing } = optionColumns(targets, schema);
	// The columns of the table are other people's too, so only new ones get options unasked.
	const createOptions = creates ?? fresh.length > 0;
	const canStart = blocked === undefined && open.length === 0 && !rereading;
	// Only answers that were asked for: a column can have been skipped after its question.
	const given: Answers = Object.fromEntries(questions.map(({ about }) => [about, answers[about]]));

	return (
		<>
			<div className="-mx-6 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6">
				{problem && <Problem {...problem} />}
				{problem && problem.cells.length > 0 && invalid === "refuse" && (
					<div>
						<Button
							variant="outline"
							disabled={!canStart}
							onClick={() => {
								onInvalid("empty");
								onStart(targets, given, "empty", createOptions);
							}}
							data-csv-leave-empty=""
						>
							Import and leave such cells empty
						</Button>
					</div>
				)}
				{notice && (
					<p role="status" className="text-muted" data-csv-notice="">
						{notice}
					</p>
				)}
				<div className="flex min-w-0 items-center gap-2">
					<span className="min-w-0 truncate font-medium">{sanitize(source.file.name)}</span>
					<span className="shrink-0 text-meta text-muted tnum">{formatBytes(source.file.size)}</span>
					<Button variant="ghost" onClick={onAnotherFile} data-csv-another="">
						Another file
					</Button>
				</div>
				<div className="flex flex-wrap items-end gap-4">
					<Field label="Encoding">
						<Choice
							label="Encoding"
							name="encoding"
							value={source.encoding}
							options={ENCODINGS}
							onChange={(value) => onEncoding(value as Encoding)}
							className="w-[208px]"
						/>
					</Field>
					<Field label="Columns are separated by">
						<Choice
							label="Delimiter"
							name="delimiter"
							value={delimiter}
							options={delimiters}
							onChange={(value) => onFormat({ delimiter: value })}
							className="w-[160px]"
						/>
					</Field>
					<div className="flex h-7 items-center">
						<Check label="The first row has names" name="header" checked={header} onChange={(checked) => onFormat({ header: checked })} />
					</div>
				</div>
				{source.damaged && (
					<p role="alert" className="text-red" data-csv-damaged="">
						Some characters cannot be read in this encoding. They would be stored as �. Choose another one.
					</p>
				)}
				{questions.map((question) => (
					<Ask key={question.about} question={question} answer={answers[question.about]} onAnswer={onAnswer} />
				))}
				<Mapping preview={preview} schema={schema} targets={targets} rows={rows.slice(0, PREVIEW_ROWS)} onTarget={onTarget} />
				{zoned && <p className="text-meta text-muted">Times that name a time zone are written as the time in {localTimeZone()}.</p>}
				{fresh.length + existing.length > 0 && (
					<Check
						label="Add options that are missing"
						name="options"
						checked={createOptions}
						onChange={onCreates}
						hint={
							existing.length === 0
								? "Otherwise a cell with a name that is no option counts as one that cannot be read."
								: createOptions
									? `This also adds options to ${existing.map(sanitize).join(", ")}, which the table has already.`
									: `Off: names that are no options cannot be read. On would add them to ${existing.map(sanitize).join(", ")}, which the table has already.`
						}
					/>
				)}
				<Field label="If a cell cannot be read">
					<Choice
						label="If a cell cannot be read"
						name="invalid"
						value={invalid}
						options={INVALID}
						onChange={(value) => onInvalid(value as Invalid)}
						className="w-[208px]"
					/>
				</Field>
			</div>
			<DialogFooter className="mt-0 items-center">
				<p className={cn("mr-auto min-w-0 text-meta", blocked && !rereading ? "text-red" : "text-muted")} data-csv-summary="">
					{rereading ? "Reading the file again…" : (blocked ?? "The import is one change and one step to undo.")}
				</p>
				<Button variant="outline" onClick={onClose}>
					Cancel
				</Button>
				<Button disabled={!canStart} onClick={() => onStart(targets, given, invalid, createOptions)} data-csv-import="">
					Import
				</Button>
			</DialogFooter>
		</>
	);
}

/** Amber while it waits for the owner, and only then. */
function Ask({
	question: { about, column, example, readings },
	answer,
	onAnswer,
}: {
	question: Question;
	answer: string | undefined;
	onAnswer: (answer: Answers) => void;
}) {
	return (
		<div className="flex flex-wrap items-center gap-2" data-csv-question={about}>
			{answer === undefined && <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-yellow-glyph" />}
			<span className={cn(answer === undefined && "text-yellow")}>
				{about === "dateOrder" ? "Dates" : "Numbers"} can be read in two ways, such as “{sanitize(example)}” in {sanitize(column)}.
			</span>
			<Choice
				label={about === "dateOrder" ? "Order of day and month" : "Decimal sign"}
				name={about}
				value={answer}
				options={readings}
				onChange={(value) => onAnswer({ [about]: value })}
				className="w-auto min-w-[208px]"
			/>
		</div>
	);
}

const NEW = "new";
const SKIP = "skip";
const isId = (value: string): value is ColumnId => value !== NEW && value !== SKIP;

function Mapping({
	preview,
	schema,
	targets,
	rows,
	onTarget,
}: {
	preview: CsvPreview;
	schema: TableSchema;
	targets: readonly CsvColumnTarget[];
	rows: readonly (readonly string[])[];
	onTarget: (index: number, target: CsvColumnTarget) => void;
}) {
	const used = new Set(targets.flatMap((target) => (target.to === "column" ? [target.columnId] : [])));
	const cell = "max-w-[240px] min-w-[176px] border-r border-line px-2 last:border-r-0";
	return (
		// biome-ignore lint/a11y/noNoninteractiveTabindex: a table that scrolls must be reachable with the keyboard.
		<section
			aria-label="Columns of the file"
			tabIndex={0}
			className="shrink-0 overflow-x-auto rounded-sm border border-line"
			data-csv-columns=""
		>
			<table className="min-w-full border-separate border-spacing-0">
				<thead>
					<tr>
						{preview.columns.map(({ name, suggested }, index) => {
							const target = targets[index]!;
							const label = sanitize(name) || `Column ${index + 1}`;
							return (
								<th
									key={suggested.id}
									scope="col"
									className={cn(cell, "border-b bg-soft py-2 text-left align-top font-normal")}
									data-csv-column={index}
								>
									<span className="mb-1 block truncate font-medium">{label}</span>
									<span className="flex flex-col gap-1">
										<Choice
											label={`Where ${label} goes`}
											name={`target-${index}`}
											value={target.to === "column" ? target.columnId : target.to}
											options={[
												{ value: NEW, label: "New column" },
												{ value: SKIP, label: "Skip" },
												...schema.columns.map((column) => ({
													value: column.id,
													label: `To ${sanitize(column.name)}`,
													disabled: !canTake(column) || (used.has(column.id) && !(target.to === "column" && target.columnId === column.id)),
												})),
											]}
											onChange={(value) =>
												onTarget(
													index,
													isId(value)
														? { to: "column", columnId: value }
														: value === SKIP
															? { to: "skip" }
															: { to: "new", column: newColumn(suggested, index) },
												)
											}
										/>
										{target.to === "new" && (
											<Choice
												label={`Type of ${label}`}
												name={`type-${index}`}
												value={target.column.type}
												options={NEW_TYPES}
												onChange={(value) => onTarget(index, { to: "new", column: newColumn(suggested, index, value as CsvType) })}
											/>
										)}
									</span>
								</th>
							);
						})}
					</tr>
				</thead>
				<tbody>
					{rows.map((row, r) => (
						<tr key={r}>
							{preview.columns.map(({ suggested }, index) => (
								<td
									key={suggested.id}
									className={cn(cell, "h-7 truncate", r > 0 && "border-t", targets[index]!.to === "skip" && "text-subtle line-through")}
								>
									{sanitize(row[index] ?? "")}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</section>
	);
}

function Running({ job, bytes, onCancel }: { job: ImportJob; bytes: number; onCancel: () => void }) {
	const { state, bytesSent } = useStore(job.progress);
	/** The rows that were written already are taken back first, which can take a moment. */
	const [cancelling, setCancelling] = useState(false);
	return (
		<>
			{cancelling ? (
				<Progress label="Cancelling…" />
			) : state === "sending" ? (
				<Progress label={`Sending: ${formatBytes(bytesSent)} of ${formatBytes(bytes)}`} share={bytes > 0 ? bytesSent / bytes : 0} />
			) : (
				<Progress label="Writing the rows…" />
			)}
			<p className="text-meta text-muted">Nobody sees a row before all of them are stored.</p>
			<DialogFooter className="mt-0">
				<Button
					variant="outline"
					disabled={cancelling}
					onClick={() => {
						setCancelling(true);
						onCancel();
					}}
					data-csv-cancel=""
				>
					Cancel the import
				</Button>
			</DialogFooter>
		</>
	);
}

function Done({ result: { rows, invalidCells, invalid, createdOptions = 0 }, onClose }: { result: ImportResult; onClose: () => void }) {
	return (
		<>
			<div role="status" data-csv-done="">
				<p className="font-medium tnum">{count(rows, "row")} imported.</p>
				{createdOptions > 0 && <p className="tnum">{count(createdOptions, "option was", "options were")} added.</p>}
				<p className="text-muted">This is one change: one Undo takes it back, except rows that were edited since.</p>
			</div>
			{invalidCells > 0 && (
				<>
					<p className="tnum">
						{count(invalidCells, "cell")} could not be read and {invalidCells === 1 ? "is" : "are"} empty.
						{invalid.length < invalidCells && ` These are the first ${invalid.length}.`}
					</p>
					<InvalidCells cells={invalid} />
				</>
			)}
			<DialogFooter className="mt-0">
				<Button onClick={onClose} data-csv-close="">
					Done
				</Button>
			</DialogFooter>
		</>
	);
}
