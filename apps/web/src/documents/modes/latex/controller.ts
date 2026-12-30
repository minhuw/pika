/** One open LaTeX document: which machine compiles it, and what that machine is doing. Loads the engine, so only the LaTeX mode may import it. */
import { deleteLatexFile, latexKeys, latexMain, latexOutline, setLatexMain } from "@pika/docs-source";
import { createStore, type DocumentSession, type Store } from "@pika/documents";
import { isFolderSession } from "../../files/folder";
import type { DocumentMachine, DocumentMachines } from "../../host";
import { FilesController, useSourceController } from "../source/controller";
import { latexLanguage } from "../source/latex-language";
import type { EngineFile, EngineProblem } from "../typst/engine/engine";
import { createLatexEngine, type LatexEngine, type LatexStatus, type LatexTransport } from "./engine/latex";
import type { LatexFiles } from "./files";

/** Shorter pause when the previous compile was fast; longer pause avoids starting doomed slow compiles mid-word. */
const FAST_TYPING_PAUSE_MS = 150;
const FAST_COMPILE_THRESHOLD_MS = 1_500;
const TYPING_PAUSE_MS = 300;

/** Files that an import left out, by document. They are shown until the page is loaded again. */
const leftOut = new Map<string, LatexFiles["skipped"]>();
export const rememberLeftOut = (documentId: string, skipped: LatexFiles["skipped"]): void => void leftOut.set(documentId, skipped);

function leftOutProblems(documentId: string, files: readonly EngineFile[]): EngineProblem[] {
	const present = new Set(files.map((file) => file.path));
	return (leftOut.get(documentId) ?? [])
		.filter(({ path }) => !present.has(path))
		.map(({ path, reason }) => ({ severity: "warning", message: `${path} was left out of the import. ${reason}`, hints: [] }));
}

const transports = new WeakMap<DocumentMachine, LatexTransport>();
function transportOf(machine: DocumentMachine): LatexTransport {
	let transport = transports.get(machine);
	if (!transport) {
		const { id, name } = machine;
		transports.set(
			machine,
			(transport = {
				machine: { id, name },
				request: (type, params) => machine.request(type, params),
				onProgress: (listener) => machine.onProgress(listener),
			}),
		);
	}
	return transport;
}

/** Stays with the present machine while it is there: another one may have to install LaTeX first. */
export function pickMachine(
	machines: Pick<DocumentMachines, "list" | "preferredId">,
	present: string | undefined,
	requireFolder = false,
): string | undefined {
	const able = machines.list.filter((machine) => machine.canCompileLatex && (!requireFolder || machine.canCompileLatexFolder === true));
	return [present, machines.preferredId].find((id) => able.some((machine) => machine.id === id)) ?? able[0]?.id;
}

export class LatexController extends FilesController {
	declare engine: LatexEngine | undefined;
	readonly status: Store<LatexStatus> & { set(value: LatexStatus): void };
	#machineId: string | undefined;
	#transport: LatexTransport | undefined;
	#machines: DocumentMachines | undefined;

	constructor(session: DocumentSession) {
		// Assigned after `super`, and read only once the engine runs.
		const status = createStore<LatexStatus>({ phase: "idle", stale: false });
		super(session, {
			words: {
				loading: "Loading…",
				broken: "This LaTeX document does not compile",
				noMain: "The document has no .tex file.",
				addFiles: "Figure or file",
				accept: ".pdf,.png,.jpg,.jpeg,.tex,.bib,.sty,.cls,.bst,.ttf,.otf",
				extension: ".tex",
			},
			files: {
				settingsRoot: "latex",
				mainOf: latexMain,
				remove: deleteLatexFile,
				setMain: setLatexMain,
				canBeMain: (path) => /\.tex$/i.test(path),
				isText: (name) => /\.(?:tex|bib|sty|cls|bst|ltx|def|cfg|txt|csv|dat)$/i.test(name),
				language: latexLanguage,
				keys: latexKeys,
			},
			bitmapPages: true,
			typingPauseMs: (lastMs) => (lastMs !== undefined && lastMs < FAST_COMPILE_THRESHOLD_MS ? FAST_TYPING_PAUSE_MS : TYPING_PAUSE_MS),
			createEngine: () => {
				const folder = isFolderSession(session) ? session : undefined;
				const engine = createLatexEngine({
					// An old version must not take the place of the present one on the machine.
					documentId: folder ? folder.compile.compileId : session.readOnly ? `${session.id}.version` : session.id,
					...(folder && { folder: folder.compile }),
					transport: () => this.#transport,
					...(session.output && { outputs: session.output }),
					onPreview: (pages) => this.patch({ pages, current: true }),
					onStatus: (next) => {
						status.set(next);
						// Also when another window took over, and no result comes here.
						if ((next.phase === "idle" || next.phase === "offline") && this.state.get().phase === "working") this.patch({ phase: "ready" });
					},
				});
				if (!folder) {
					engine.loadStored().then(
						(stored) => stored && engine === this.engine && this.state.get().pages.length === 0 && this.patch({ pages: stored.pages }),
						(error: unknown) => console.error("pika: the stored PDF could not be shown", error),
					);
				}
				return engine;
			},
			inputProblems: (files) => leftOutProblems(session.id, files),
		});
		this.status = status;
	}

	/** Needs no machine, so it does not wait for one: the first compilation can take minutes. */
	override async readOutline(): Promise<void> {
		const { files, activeId } = this.state.get();
		const text = files.find((file) => file.id === activeId)?.text;
		if (text) this.patch({ outline: latexOutline(text.toString()) });
	}
	override async typeset(): Promise<void> {
		await this.readOutline();
		await super.typeset();
	}

	get machineId(): string | undefined {
		return this.#machineId;
	}

	override use(): () => void {
		const stop = super.use();
		if (!isFolderSession(this.session)) return stop;
		const sync = () => this.engine?.syncUnsaved?.();
		const stopActive = this.session.activeTab.subscribe(sync);
		const stopAttention = this.session.attentionTabs.subscribe(sync);
		return () => {
			stopActive();
			stopAttention();
			stop();
		};
	}

	/** Compiles again when the machine or its connection is another one. */
	setMachines(machines: DocumentMachines | undefined, chosen?: string): void {
		this.#machines = machines;
		this.#machineId = machines && pickMachine(machines, chosen ?? this.#machineId, isFolderSession(this.session));
		const machine = this.#machineId === undefined ? undefined : machines?.connect(this.#machineId);
		const transport = machine && transportOf(machine);
		if (transport === this.#transport) return;
		this.#transport = transport;
		this.restartTypeset();
	}
	choose(id: string): void {
		this.setMachines(this.#machines, id);
	}

	/** The PDF of the present source; compiles first when the one shown is older. */
	async currentPdf(): Promise<Blob> {
		if (!this.engine) throw new Error("The document is not open.");
		const isCurrent = () =>
			this.state.get().phase === "ready" && this.state.get().current && this.state.get().pages.length > 0 && !this.status.get().stale;
		if (!isCurrent()) await this.typeset();
		const { problems, failure } = this.state.get();
		const error = failure ?? problems.find((problem) => problem.severity === "error")?.message;
		if (error) throw new Error(`The document has an error, so there is no PDF: ${error}`);
		if (!isCurrent()) {
			throw new Error(
				this.#transport
					? "The document changed while it was compiled. Try again."
					: "No machine that can compile LaTeX is online, so there is no PDF of the present source.",
			);
		}
		return this.engine.pdf();
	}
}

const controllers = new WeakMap<DocumentSession, LatexController>();
const create = (session: DocumentSession) => new LatexController(session);

export const useLatex = (session: DocumentSession): LatexController => useSourceController(controllers, session, create);
export const latexControllerOf = (session: DocumentSession): LatexController | undefined => controllers.get(session);
