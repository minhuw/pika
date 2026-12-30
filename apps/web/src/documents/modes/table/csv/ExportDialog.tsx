/** Writes the table to a CSV file: this view or everything, with what a spreadsheet program needs. */
import type { CsvExportInfo, TableQueryInput, TableSession } from "@pika/documents/table";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../../../components/ui/button";
import { Dialog, DialogFooter } from "../../../../components/ui/dialog";
import { ToggleGroup, ToggleGroupItem } from "../../../../components/ui/toggle-group";
import { formatBytes } from "../../../../trace/format";
import { downloadBlob } from "../../../transfer";
import { useProposalCount } from "../marks";
import { collectCsv, csvFilename } from "./collect";
import { type CsvProblem, problemOf } from "./errors";
import { Check, Problem, Progress, Sheet } from "./parts";

type Scope = "view" | "all";
/** The answer to one question to the server. */
interface Inspection {
	asked: string;
	info?: CsvExportInfo;
	problem?: CsvProblem;
}

export interface ExportDialogProps {
	table: TableSession;
	/** What the person looks at: the view with its search and quick filter. */
	query: TableQueryInput;
	/** Names the file. */
	title: string;
	onClose: () => void;
	save?: (blob: Blob, filename: string) => void;
}

/** Mount it to open it. */
export function ExportDialog({ table, query, title, onClose, save = downloadBlob }: ExportDialogProps) {
	const proposals = useProposalCount();
	const [scope, setScope] = useState<Scope>("view");
	const [safe, setSafe] = useState(false);
	const [mark, setMark] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const [inspection, setInspection] = useState<Inspection>();
	/** Bytes that have arrived, while it runs. */
	const [arrived, setArrived] = useState<number>();
	const [problem, setProblem] = useState<CsvProblem>();
	const running = useRef<AbortController>(undefined);
	useEffect(() => () => running.current?.abort(), []);

	// A parent may pass a new object with every rendering; the question is the same while its text is.
	const input = JSON.stringify(scope === "view" ? { query } : {});
	const asked = `${attempt} ${input}`;
	useEffect(() => {
		let current = true;
		table.inspectCsvExport(JSON.parse(input) as { query?: TableQueryInput }).then(
			(info) => current && setInspection({ asked, info }),
			(error: unknown) => current && setInspection({ asked, problem: problemOf(error) }),
		);
		return () => {
			current = false;
		};
	}, [asked, input, table]);
	const { info, problem: notCounted } = inspection?.asked === asked ? inspection : {};

	const run = async () => {
		const abort = new AbortController();
		running.current = abort;
		setProblem(undefined);
		setArrived(0);
		try {
			const parts = table.exportCsv({ ...(scope === "view" && { query }), safeForSpreadsheets: safe, byteOrderMark: mark });
			const blob = await collectCsv(parts, { signal: abort.signal, onBytes: setArrived });
			const view = "viewId" in query ? table.schema.get()?.views.find(({ id }) => id === query.viewId) : undefined;
			save(blob, scope === "view" ? csvFilename(title, view?.name ?? "") : csvFilename(title));
			onClose();
		} catch (error) {
			if (!abort.signal.aborted) setProblem(problemOf(error));
		} finally {
			setArrived(undefined);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && arrived === undefined && onClose()}>
			<Sheet title="Export CSV" className="max-w-[480px]">
				{proposals > 0 && (
					<p className="text-ui text-subtle">
						Current version, without {proposals} {proposals === 1 ? "proposal" : "proposals"}
					</p>
				)}
				{arrived !== undefined ? (
					<>
						<Progress label={`Reading the table: ${formatBytes(arrived)}`} />
						<DialogFooter className="mt-0">
							<Button variant="outline" onClick={() => running.current?.abort()} data-csv-cancel="">
								Cancel the export
							</Button>
						</DialogFooter>
					</>
				) : (
					<>
						<div className="flex flex-col gap-2">
							<ToggleGroup<Scope>
								aria-label="What to export"
								size="sm"
								value={[scope]}
								onValueChange={([next]) => next && setScope(next)}
								className="self-start rounded-sm"
							>
								<ToggleGroupItem size="sm" value="view" className="rounded-xs" data-csv-scope="view">
									This view
								</ToggleGroupItem>
								<ToggleGroupItem size="sm" value="all" className="rounded-xs" data-csv-scope="all">
									Everything
								</ToggleGroupItem>
							</ToggleGroup>
							<p className="text-meta text-muted">
								{scope === "view"
									? "The rows and shown columns of this view, in its order."
									: "Every row and every column, also those the view hides."}{" "}
								Files and automatic columns are written as text, which an import cannot read back.
							</p>
							{!notCounted && (
								<p role="status" className="tnum" data-csv-rows="">
									{info ? `${info.rows.toLocaleString("en-US")} ${info.rows === 1 ? "row" : "rows"}` : "Counting the rows…"}
								</p>
							)}
						</div>
						<Check
							label="Safe for Excel"
							name="safe"
							checked={safe}
							onChange={setSafe}
							hint={
								<>
									{info && info.formulaCells > 0 && (
										<span className="block text-ink tnum" data-csv-formulas="">
											{info.formulaCells === 1 ? "1 text begins" : `${info.formulaCells.toLocaleString("en-US")} texts begin`} like a
											formula.
										</span>
									)}
									Puts an apostrophe before texts that a spreadsheet would run as a formula. They then differ from the table.
								</>
							}
						/>
						<Check
							label="Byte order mark"
							name="mark"
							checked={mark}
							onChange={setMark}
							hint="Excel needs it to show Chinese and accents. Other programs may show it as a stray character."
						/>
						{notCounted && <Problem {...notCounted} />}
						{problem && <Problem message={`${problem.message} No file was saved.`} cells={[]} />}
						<DialogFooter className="mt-0">
							<Button variant="outline" onClick={onClose}>
								Close
							</Button>
							{notCounted ? (
								<Button onClick={() => setAttempt((n) => n + 1)} data-csv-retry="">
									Try again
								</Button>
							) : (
								<Button disabled={!info} onClick={() => void run()} data-csv-export="">
									Export
								</Button>
							)}
						</DialogFooter>
					</>
				)}
			</Sheet>
		</Dialog>
	);
}
