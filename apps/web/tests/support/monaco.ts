import { vi } from "vitest";

export interface SelectionStub {
	startLineNumber: number;
	startColumn: number;
	endLineNumber: number;
	endColumn: number;
	isEmpty: () => boolean;
}

export interface FakeMonacoModel {
	id: number;
	value: string;
	language: string;
	disposed: boolean;
	listeners: Set<() => void>;
	getValue: () => string;
	setValue: (next: string) => void;
	getValueLength: () => number;
	getLanguageId: () => string;
	getFullModelRange: () => { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
	getValueInRange: (sel: SelectionStub) => string;
	pushEditOperations: ReturnType<typeof vi.fn>;
	onDidChangeContent: (fn: () => void) => { dispose: () => void };
	dispose: ReturnType<typeof vi.fn>;
	simulateEdit: (next: string) => void;
}

export interface FakeMonacoEditor {
	model: FakeMonacoModel | null;
	selection: SelectionStub | null;
	viewState: unknown;
	contentListeners: Set<() => void>;
	selListeners: Set<() => void>;
	emitSelection: (startLine: number, endLine: number) => void;
	setModel: ReturnType<typeof vi.fn<(next: FakeMonacoModel | null) => void>>;
	getModel: () => FakeMonacoModel | null;
	getSelection: () => SelectionStub | null;
	saveViewState: ReturnType<typeof vi.fn<() => unknown>>;
	restoreViewState: ReturnType<typeof vi.fn<(s: unknown) => void>>;
	addCommand: ReturnType<typeof vi.fn>;
	onDidChangeModelContent: (fn: () => void) => { dispose: () => void };
	onDidChangeCursorSelection: (fn: () => void) => { dispose: () => void };
	setPosition: ReturnType<typeof vi.fn>;
	revealPositionInCenter: ReturnType<typeof vi.fn>;
	focus: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
}

export interface FakeMonacoDiffEditor {
	models: { original: FakeMonacoModel; modified: FakeMonacoModel } | null;
	modified: FakeMonacoEditor;
	setModel: ReturnType<typeof vi.fn>;
	getModifiedEditor: () => FakeMonacoEditor;
	updateOptions: ReturnType<typeof vi.fn>;
	onDidUpdateDiff: (fn: () => void) => { dispose: () => void };
	getLineChanges: () => unknown[];
	goToDiff: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
}

export function createMonacoMock() {
	let nextModelId = 0;
	const events: string[] = [];
	const models: FakeMonacoModel[] = [];
	const editors: FakeMonacoEditor[] = [];
	const diffEditors: FakeMonacoDiffEditor[] = [];

	const makeEditor = (): FakeMonacoEditor => {
		let currentModel: FakeMonacoModel | null = null;
		let currentSelection: SelectionStub | null = null;
		let modelSub: { dispose: () => void } | null = null;
		const contentListeners = new Set<() => void>();
		const selListeners = new Set<() => void>();
		const editor: FakeMonacoEditor = {
			get model() {
				return currentModel;
			},
			set model(v) {
				currentModel = v;
			},
			get selection() {
				return currentSelection;
			},
			viewState: null,
			contentListeners,
			selListeners,
			emitSelection: (startLine: number, endLine: number) => {
				currentSelection = { startLineNumber: startLine, startColumn: 1, endLineNumber: endLine, endColumn: 20, isEmpty: () => false };
				for (const fn of [...selListeners]) fn();
			},
			setModel: vi.fn((next: FakeMonacoModel | null) => {
				events.push(`editor.setModel(${next ? `m${next.id}` : "null"})`);
				modelSub?.dispose();
				modelSub = null;
				currentModel = next;
				if (next) modelSub = next.onDidChangeContent(() => { for (const fn of [...contentListeners]) fn(); });
			}),
			getModel: () => currentModel,
			getSelection: () => currentSelection,
			saveViewState: vi.fn(() => editor.viewState),
			restoreViewState: vi.fn((s: unknown) => { editor.viewState = s; }),
			addCommand: vi.fn(),
			onDidChangeModelContent: (fn: () => void) => {
				contentListeners.add(fn);
				return { dispose: () => contentListeners.delete(fn) };
			},
			onDidChangeCursorSelection: (fn: () => void) => {
				selListeners.add(fn);
				return { dispose: () => selListeners.delete(fn) };
			},
			setPosition: vi.fn(),
			revealPositionInCenter: vi.fn(),
			focus: vi.fn(),
			dispose: vi.fn(() => {
				events.push("editor.dispose()");
				modelSub?.dispose();
				modelSub = null;
				contentListeners.clear();
				selListeners.clear();
			}),
		};
		editors.push(editor);
		return editor;
	};

	const createModel = vi.fn((initial: string, language = "typescript"): FakeMonacoModel => {
		const id = ++nextModelId;
		events.push(`createModel(m${id})`);
		const listeners = new Set<() => void>();
		const fire = () => { for (const fn of [...listeners]) fn(); };
		const model: FakeMonacoModel = {
			id,
			value: initial,
			language,
			disposed: false,
			listeners,
			getValue: () => model.value,
			setValue: (next: string) => { model.value = next; fire(); },
			getValueLength: () => model.value.length,
			getLanguageId: () => model.language,
			getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: Math.max(1, model.value.split("\n").length), endColumn: model.value.length + 1 }),
			getValueInRange: (sel: SelectionStub) => model.value.split("\n").slice(Math.max(0, sel.startLineNumber - 1), sel.endLineNumber).join("\n"),
			pushEditOperations: vi.fn((_sel: unknown, edits: { text: string }[]) => {
				if (edits[0]) model.value = edits[0].text;
				fire();
				return null;
			}),
			onDidChangeContent: (fn: () => void) => {
				listeners.add(fn);
				return { dispose: () => listeners.delete(fn) };
			},
			dispose: vi.fn(() => {
				events.push(`model.dispose(m${id})`);
				model.disposed = true;
				listeners.clear();
			}),
			simulateEdit: (next: string) => { model.value = next; fire(); },
		};
		models.push(model);
		return model;
	});

	const create = vi.fn(() => makeEditor());
	const createDiffEditor = vi.fn((): FakeMonacoDiffEditor => {
		const modified = makeEditor();
		const diffListeners = new Set<() => void>();
		const diff: FakeMonacoDiffEditor = {
			models: null,
			modified,
			setModel: vi.fn((pair: { original: FakeMonacoModel; modified: FakeMonacoModel } | null) => {
				events.push(`diff.setModel(${pair ? `m${pair.original.id},m${pair.modified.id}` : "null"})`);
				diff.models = pair;
				modified.setModel(pair?.modified ?? null);
				for (const fn of [...diffListeners]) fn();
			}),
			getModifiedEditor: () => modified,
			updateOptions: vi.fn(),
			onDidUpdateDiff: (fn: () => void) => {
				diffListeners.add(fn);
				return { dispose: () => diffListeners.delete(fn) };
			},
			getLineChanges: () => (diff.models ? [{}] : []),
			goToDiff: vi.fn(),
			dispose: vi.fn(() => { events.push("diff.dispose()"); }),
		};
		diffEditors.push(diff);
		return diff;
	});

	const setTheme = vi.fn();
	const reset = () => {
		nextModelId = 0;
		events.length = 0;
		models.length = 0;
		editors.length = 0;
		diffEditors.length = 0;
		createModel.mockClear();
		create.mockClear();
		createDiffEditor.mockClear();
		setTheme.mockClear();
	};

	return {
		events,
		models,
		editors,
		diffEditors,
		createModel,
		create,
		createDiffEditor,
		setTheme,
		reset,
		monaco: {
			KeyMod: { CtrlCmd: 2048 },
			KeyCode: { KeyS: 49 },
			languages: { getLanguages: () => [{ id: "typescript", extensions: [".ts", ".tsx"] }] },
			editor: { setTheme, createModel, create, createDiffEditor },
		},
	};
}
