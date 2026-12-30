/** An input method in the plain fields outside of documents: messages, names, settings, and searches. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type ReactElement, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../src/components/messenger/Composer";
import { useComposer } from "../src/components/messenger/useComposer";
import { PlainInput, PlainTextarea } from "../src/components/PlainField";
import { ResponseLanguageSection } from "../src/components/settings/ResponseLanguageSection";
import { Autocomplete, AutocompleteInput } from "../src/components/ui/autocomplete";
import { Combobox, ComboboxInput } from "../src/components/ui/combobox";
import { Input } from "../src/components/ui/input";
import { ApiContext, type PikaApi } from "../src/lib/api";
import type { RelayRoom } from "../src/lib/types";
import { InlineRename } from "../src/nodes/chrome/InlineRename";
import { SidebarSearch } from "../src/nodes/workspace/SidebarSearch";

type Field = HTMLInputElement | HTMLTextAreaElement;
const TEXT = "Meet at 东门 today";
const DONE = "Meet at 北门 today";
const AT = TEXT.indexOf("东门");

/** Closing, giving up, sending, or saving: nothing that a key of the input method may do. */
const acted = vi.fn();
/** Every keydown that goes on to the page around the field. */
const pageKey = vi.fn();
const onKey = (event: KeyboardEvent) => pageKey(event.key);
beforeEach(() => window.addEventListener("keydown", onKey));
afterEach(() => {
	window.removeEventListener("keydown", onKey);
	cleanup();
	vi.clearAllMocks();
	localStorage.clear();
});

type Controlled = { value: string; onChange: (event: { target: { value: string } }) => void };
function Owner({ children }: { children: (props: Controlled) => ReactElement }) {
	const [value, setValue] = useState("");
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				acted("submit");
			}}
		>
			{children({ value, onChange: (event) => setValue(event.target.value) })}
		</form>
	);
}

const ROOM: RelayRoom = { name: "ops", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", messageCount: 0, members: [] };
const REPLY = { id: "m-1", sender: "Milo", preview: "Which gate?" };
function Messenger() {
	const resolvedKeyRef = useRef("room:ops");
	const composer = useComposer({
		resolvedSelection: { kind: "room", room: "ops" },
		resolvedKey: "room:ops",
		resolvedKeyRef,
		activeRoom: ROOM,
		replyTo: REPLY,
		onClearReply: () => acted("clear reply"),
		onMessageSent: () => acted("sent"),
		onReplySent: () => {},
		onWrite: () => {},
	});
	return <Composer selection={{ kind: "room", room: "ops" }} activeRoom={ROOM} replyTo={REPLY} onClearReply={() => acted("clear reply")} composer={composer} />;
}
const messenger = (
	<ApiContext value={{ sendRelayMessage: async () => acted("send") } as unknown as PikaApi}>
		<QueryClientProvider client={new QueryClient()}>
			<Messenger />
		</QueryClientProvider>
	</ApiContext>
);
function Search() {
	const [value, setValue] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	return <SidebarSearch inputRef={inputRef} open value={value} onChange={setValue} onClose={() => acted("close")} onArrowDown={() => acted("down")} placeholder="Filter" ariaLabel="Filter" />;
}

const FIELDS: [name: string, draw: () => ReactElement, prepare?: () => void][] = [
	["the shared input, controlled", () => <Owner>{(props) => <Input {...props} />}</Owner>],
	["the shared input, uncontrolled", () => <Input defaultValue="" />],
	["the shared input, an address", () => <Owner>{(props) => <Input type="url" {...props} />}</Owner>],
	["a plain input, controlled", () => <Owner>{(props) => <PlainInput {...props} />}</Owner>],
	["a plain input, uncontrolled", () => <PlainInput defaultValue="" />],
	["a plain search", () => <Owner>{(props) => <PlainInput type="search" {...props} />}</Owner>],
	["a plain textarea, controlled", () => <Owner>{(props) => <PlainTextarea {...props} />}</Owner>],
	["a plain textarea, uncontrolled", () => <PlainTextarea defaultValue="" />],
	["the field of a combobox", () => <Combobox inline open items={["one", "two"]}><ComboboxInput /></Combobox>],
	["the field with completions", () => <Autocomplete inline open items={["one", "two"]}><AutocompleteInput /></Autocomplete>],
	["a name that is edited in place", () => <InlineRename initial="" label="Rename" onCommit={(name) => acted("commit", name)} onCancel={() => acted("cancel")} />],
	["the message to a room", () => messenger],
	["a field of the settings", () => <ResponseLanguageSection onFeedback={acted} />, () => fireEvent.click(document.querySelector("[data-default-language-custom-toggle]")!)],
	["the search of the sidebar", () => <Search />],
];

/** What the browser does: the text and the caret change, then it tells of it. */
const shows = (field: Field, value: string, caret: number, init: InputEventInit) => {
	Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
	field.setSelectionRange(caret, caret);
	act(() => void field.dispatchEvent(new InputEvent("input", { bubbles: true, ...init })));
};
const letters = (field: Field, text: string) => shows(field, TEXT.replace("东门", text), AT + text.length, { inputType: "insertCompositionText", isComposing: true });
const composingKey = (field: Field, key: string) => fireEvent.keyDown(field, { key, keyCode: 229, isComposing: true });
/** Safari sends the last key after the end, and only its code tells whose it is. */
const lateKey = (field: Field, key: string) => fireEvent.keyDown(field, { key, keyCode: 229, isComposing: false });
const undo = (field: Field) => fireEvent.keyDown(field, { key: "z", keyCode: 90, ctrlKey: true });
const redo = (field: Field) => fireEvent.keyDown(field, { key: "z", keyCode: 90, ctrlKey: true, shiftKey: true });
const selected = (field: Field) => field.value.slice(field.selectionStart!, field.selectionEnd!);

describe.each(FIELDS)("%s", (_name, draw, prepare) => {
	const begin = () => {
		const { container } = render(draw());
		prepare?.();
		const field = container.querySelector<Field>("input, textarea")!;
		act(() => field.focus());
		shows(field, TEXT, TEXT.length, { inputType: "insertFromPaste" });
		act(() => field.setSelectionRange(AT, AT + 2));
		acted.mockClear();
		fireEvent.compositionStart(field, { data: "东门" });
		letters(field, "b");
		letters(field, "bei");
		return field;
	};

	it.each([
		["Chromium", true],
		["Safari", false],
	])("brings the words back when the composition is cancelled, in the order of %s", (_browser, keyFirst) => {
		const field = begin();
		if (keyFirst) composingKey(field, "Escape");
		letters(field, "");
		fireEvent.compositionEnd(field, { data: "" });
		if (!keyFirst) lateKey(field, "Escape");
		expect([field.isConnected, field.value, selected(field)]).toEqual([true, TEXT, "东门"]);
		undo(field);
		expect(["", TEXT]).toContain(field.value);
		redo(field);
		expect(field.value).toBe(TEXT);
		expect(acted).not.toHaveBeenCalled();
	});

	it("replaces the words once when the composition is completed, and undo is one step", () => {
		const field = begin();
		letters(field, "北门");
		fireEvent.compositionEnd(field, { data: "北门" });
		expect(field.value).toBe(DONE);
		undo(field);
		expect([field.value, selected(field)]).toEqual([TEXT, "东门"]);
		redo(field);
		expect(field.value).toBe(DONE);
	});

	it("leaves the keys of a composition to the input method", () => {
		const field = begin();
		for (const key of ["Enter", "Escape", "ArrowDown"]) composingKey(field, key);
		letters(field, "北门");
		fireEvent.compositionEnd(field, { data: "北门" });
		for (const key of ["Enter", "Escape"]) lateKey(field, key);
		expect([field.isConnected, field.value]).toEqual([true, DONE]);
		expect(acted).not.toHaveBeenCalled();
		expect(pageKey).not.toHaveBeenCalled();
	});
});

it("takes the name with the words that came back", () => {
	const commit = vi.fn();
	const { container } = render(<InlineRename initial={TEXT} label="Rename" onCommit={commit} onCancel={acted} />);
	const field = container.querySelector("input")!;
	field.setSelectionRange(AT, AT + 2);
	fireEvent.compositionStart(field, { data: "东门" });
	letters(field, "bei");
	letters(field, "");
	fireEvent.compositionEnd(field, { data: "" });
	fireEvent.keyDown(field, { key: "Enter", keyCode: 13 });
	expect(acted).toHaveBeenCalledTimes(1);
	expect(commit).not.toHaveBeenCalled();
});

describe.each([
	["the shared input", Input],
	["a plain input", PlainInput],
])("%s", (_name, Tag) => {
	it.each([{ type: "number" }, { type: "password" }, { type: "email" }, { type: "date" }, { readOnly: true }])("is left to the browser with %o", (props) => {
		const field = render(<Tag {...props} defaultValue="" />).container.querySelector("input")!;
		act(() => field.focus());
		fireEvent.compositionStart(field, { data: "" });
		fireEvent.compositionEnd(field, { data: "" });
		// True: nobody prevented it.
		expect(undo(field)).toBe(true);
	});
});
