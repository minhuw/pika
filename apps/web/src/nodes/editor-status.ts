/**
 * Zero-Monaco external store for active Code Editor status-bar telemetry (`Ln/Col`, selection, indentation, EOL, encoding, language).
 * Updated directly from `CodeEditor.tsx` and subscribed ONLY by `CodeStatusBar.tsx` so cursor movement never re-renders Workspace.
 */
import { normalizePosixPath } from "./files";

export interface CodeEditorStatus {
	nodeId: string;
	tabKey: string;
	path: string;
	line: number;
	column: number;
	selectedChars: number;
	selectedLines: number;
	insertSpaces: boolean;
	tabSize: number;
	eol: "LF" | "CRLF";
	encoding: "UTF-8" | "UTF-8 with BOM";
	languageId: string;
	languageLabel: string;
	readOnly?: boolean;
}

const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
	typescript: "TypeScript",
	javascript: "JavaScript",
	json: "JSON",
	markdown: "Markdown",
	yaml: "YAML",
	rust: "Rust",
	python: "Python",
	go: "Go",
	css: "CSS",
	scss: "SCSS",
	less: "LESS",
	html: "HTML",
	xml: "XML",
	shell: "Shell",
	bash: "Shell",
	sql: "SQL",
	graphql: "GraphQL",
	dockerfile: "Dockerfile",
	ini: "INI",
	toml: "TOML",
	c: "C",
	cpp: "C++",
	csharp: "C#",
	java: "Java",
	kotlin: "Kotlin",
	swift: "Swift",
	ruby: "Ruby",
	php: "PHP",
	lua: "Lua",
	plaintext: "Plain Text",
};

export function formatEditorLanguageLabel(languageId: string, filePath?: string): string {
	const lowerPath = filePath ? normalizePosixPath(filePath).toLowerCase() : "";
	if (languageId === "typescript" && lowerPath.endsWith(".tsx")) return "TypeScript JSX";
	if (languageId === "javascript" && lowerPath.endsWith(".jsx")) return "JavaScript JSX";
	if (lowerPath.endsWith(".toml")) return "TOML";
	const known = LANGUAGE_LABELS[languageId.toLowerCase()];
	if (known) return known;
	if (!languageId) return "Plain Text";
	return languageId.charAt(0).toUpperCase() + languageId.slice(1);
}

function statusEqual(a: CodeEditorStatus | null, b: CodeEditorStatus | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.nodeId === b.nodeId &&
		a.tabKey === b.tabKey &&
		a.path === b.path &&
		a.line === b.line &&
		a.column === b.column &&
		a.selectedChars === b.selectedChars &&
		a.selectedLines === b.selectedLines &&
		a.insertSpaces === b.insertSpaces &&
		a.tabSize === b.tabSize &&
		a.eol === b.eol &&
		a.encoding === b.encoding &&
		a.languageId === b.languageId &&
		a.languageLabel === b.languageLabel &&
		a.readOnly === b.readOnly
	);
}

let activeStatus: CodeEditorStatus | null = null;
const listeners = new Set<() => void>();

export function setActiveEditorStatus(next: CodeEditorStatus | null): void {
	if (statusEqual(activeStatus, next)) return;
	activeStatus = next;
	for (const listener of [...listeners]) listener();
}

export function clearActiveEditorStatus(tabKey?: string): void {
	if (!activeStatus) return;
	if (tabKey !== undefined && activeStatus.tabKey !== tabKey) return;
	activeStatus = null;
	for (const listener of [...listeners]) listener();
}

export function getActiveEditorStatus(): CodeEditorStatus | null {
	return activeStatus;
}

export function subscribeActiveEditorStatus(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Compile problems reported by a document editor (LaTeX / Typst / web) so `CodeStatusBar` shows the same counts. */
export interface DocumentProblemsStatus {
	key: string;
	path?: string;
	errors: number;
	warnings: number;
	/** Which mounted pane owns this report, so another pane's cleanup never clears it. */
	owner?: object;
	/** The drawer the status-bar counter toggles, for a document mode that has one. */
	problemsId?: string;
	problemsOpen?: boolean;
	onToggleProblems?: () => void;
	onJump?: () => void;
}

let activeDocProblems: DocumentProblemsStatus | null = null;
const docProblemListeners = new Set<() => void>();

export function setDocumentProblems(next: DocumentProblemsStatus | null): void {
	if (
		activeDocProblems === next ||
		(activeDocProblems &&
			next &&
			activeDocProblems.key === next.key &&
			activeDocProblems.path === next.path &&
			activeDocProblems.errors === next.errors &&
			activeDocProblems.warnings === next.warnings &&
			activeDocProblems.owner === next.owner &&
			activeDocProblems.problemsId === next.problemsId &&
			activeDocProblems.problemsOpen === next.problemsOpen &&
			activeDocProblems.onToggleProblems === next.onToggleProblems &&
			activeDocProblems.onJump === next.onJump)
	) {
		return;
	}
	activeDocProblems = next;
	for (const listener of [...docProblemListeners]) listener();
}

/** With `owner`, only the pane that published the report may clear it. */
export function clearDocumentProblems(key?: string, owner?: object): void {
	if (!activeDocProblems) return;
	if (key !== undefined && activeDocProblems.key !== key) return;
	if (owner !== undefined && activeDocProblems.owner !== owner) return;
	activeDocProblems = null;
	for (const listener of [...docProblemListeners]) listener();
}

export function getDocumentProblems(): DocumentProblemsStatus | null {
	return activeDocProblems;
}

export function subscribeDocumentProblems(listener: () => void): () => void {
	docProblemListeners.add(listener);
	return () => docProblemListeners.delete(listener);
}

/**
 * Slots inside `CodeStatusBar` where an open LaTeX/Typst document draws its status items (compile state, caret,
 * pages, zoom) so Code mode never shows two stacked status lines. The document editor portals its items here.
 */
export interface CodeDocumentSlots {
	left: HTMLElement | null;
	right: HTMLElement | null;
}

let codeDocumentSlots: CodeDocumentSlots = { left: null, right: null };
const codeDocumentSlotListeners = new Set<() => void>();

export function setCodeDocumentSlots(next: Partial<CodeDocumentSlots>): void {
	const merged = { ...codeDocumentSlots, ...next };
	if (merged.left === codeDocumentSlots.left && merged.right === codeDocumentSlots.right) return;
	codeDocumentSlots = merged;
	for (const listener of [...codeDocumentSlotListeners]) listener();
}

export function getCodeDocumentSlots(): CodeDocumentSlots {
	return codeDocumentSlots;
}

export function subscribeCodeDocumentSlots(listener: () => void): () => void {
	codeDocumentSlotListeners.add(listener);
	return () => codeDocumentSlotListeners.delete(listener);
}

let codeDocumentOwner: object | null = null;
const codeDocumentActiveListeners = new Set<() => void>();

/** The focused document pane claims the Code bar's document slots; only that owner may release them. */
export function claimCodeDocument(owner: object): void {
	if (codeDocumentOwner === owner) return;
	codeDocumentOwner = owner;
	for (const listener of [...codeDocumentActiveListeners]) listener();
}

export function releaseCodeDocument(owner: object): void {
	if (codeDocumentOwner !== owner) return;
	codeDocumentOwner = null;
	for (const listener of [...codeDocumentActiveListeners]) listener();
}

/** Whether the focused pane currently puts a document's own items in the Code status bar. */
export function getCodeDocumentActive(): boolean {
	return codeDocumentOwner !== null;
}

export function subscribeCodeDocumentActive(listener: () => void): () => void {
	codeDocumentActiveListeners.add(listener);
	return () => codeDocumentActiveListeners.delete(listener);
}
