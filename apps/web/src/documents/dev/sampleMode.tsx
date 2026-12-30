/**
 * A plain-text mode for the development page and the shell's own tests. It is not registered: the smallest thing that
 * exercises every part of the mode interface, with an agent operation to go with it.
 */
import {
	type AgentOp,
	type DocAnchor,
	DocumentError,
	type DocumentTypeModule,
	encodeTextRange,
	findUnique,
	replaceText,
	resolveTextRange,
	type TextRangeData,
	textProposalPlace,
} from "@pika/documents";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import { Pressable } from "../../components/ui/pressable";
import { Textarea } from "../../components/ui/textarea";
import type { DocumentMode, ModeProps } from "../mode";

const bodyOf = (doc: Y.Doc): Y.Text => doc.getText("body");

function anchorAt(doc: Y.Doc, from: number, to: number): DocAnchor {
	const body = bodyOf(doc);
	const line = body.toString().slice(0, from).split("\n").length;
	return { kind: "range", data: encodeTextRange(body, from, to), quote: body.toString().slice(from, to), label: `Line ${line}` };
}

const rangeOf = (doc: Y.Doc, anchor: DocAnchor) => resolveTextRange(doc, bodyOf(doc), anchor.data as TextRangeData, anchor.quote);

export const sampleModule: DocumentTypeModule & { readonly type: "text" } = {
	type: "text",
	schemaVersion: 1,
	roots: { body: "text" },
	initialize: (doc, { source }) => {
		if (source) bodyOf(doc).insert(0, source);
	},
	validate: () => [],
	proposalPlace: (live, after) => textProposalPlace(bodyOf(live), bodyOf(after).toString(), "Text", "range"),
	read: (doc) => ({ content: bodyOf(doc).toString() }),
	apply(doc, ops: AgentOp[]) {
		const anchors: DocAnchor[] = [];
		for (const op of ops) {
			if (op.op !== "replace" || typeof op.text !== "string")
				throw new DocumentError("invalid_operation", 'Use { op: "replace", expected, text }.');
			const body = bodyOf(doc);
			const from = findUnique(body.toString(), op.expected ?? "", { address: "body" });
			replaceText(body, from, from + (op.expected ?? "").length, op.text);
			if (op.text) anchors.push(anchorAt(doc, from, from + op.text.length));
		}
		return { summary: ops.length === 1 ? "Rewrote a sentence" : `Rewrote ${ops.length} sentences`, anchors, output: "ok" };
	},
	resolveAnchor(doc, anchor) {
		const range = rangeOf(doc, anchor);
		if (!range) return { state: "detached" };
		const text = bodyOf(doc).toString();
		const line = text.slice(0, range.from).split("\n").length;
		return {
			state: "attached",
			order: range.from,
			address: `chars:${range.from}-${range.to}`,
			label: `Line ${line}`,
			excerpt: text.slice(range.from, range.to),
		};
	},
	exportFormats: [],
	export: () => Promise.reject(new DocumentError("invalid_request", "No format")),
	help: "",
};

function useBody(doc: Y.Doc): string {
	const [text, setText] = useState(() => bodyOf(doc).toString());
	useEffect(() => {
		const body = bodyOf(doc);
		const read = () => setText(body.toString());
		read();
		body.observe(read);
		return () => body.unobserve(read);
	}, [doc]);
	return text;
}

/** Where a position of the old text is after a change. */
function shifted(delta: Y.YTextEvent["delta"], at: number): number {
	let old = 0;
	let out = at;
	for (const { retain = 0, delete: removed = 0, insert } of delta) {
		if (typeof insert === "string" && old < at) out += insert.length;
		out -= Math.min(Math.max(at - old, 0), removed);
		old += retain + removed;
	}
	return out;
}

function SampleCanvas({ session, shell }: ModeProps) {
	const { doc } = session;
	const [{ text, seen }, setShown] = useState(() => ({ text: bodyOf(doc).toString(), seen: 0 }));
	/** The text the field's content was typed into, and what others changed since. */
	const base = useRef<{ text: string; since: { at: number; delta: Y.YTextEvent["delta"] }[] }>({ text, since: [] });
	const caret = useRef<[number, number]>([0, 0]);
	useEffect(() => {
		const body = bodyOf(doc);
		let count = 0;
		const read = (event?: Y.YTextEvent) => {
			count += 1;
			if (event && !event.transaction.local) base.current.since.push({ at: count, delta: event.delta });
			if (event && !event.transaction.local)
				caret.current = [shifted(event.delta, caret.current[0]), shifted(event.delta, caret.current[1])];
			setShown({ text: body.toString(), seen: count });
		};
		read();
		body.observe(read);
		return () => body.unobserve(read);
	}, [doc]);
	const field = useRef<HTMLTextAreaElement>(null);
	const mirror = useRef<HTMLDivElement>(null);
	const [draft, setDraft] = useState<string | null>(null);

	const rectOf = useCallback(
		(anchor: DocAnchor): DOMRect | null => {
			const at = rangeOf(doc, anchor);
			const node = mirror.current?.firstChild;
			if (!at || !(node instanceof Text)) return null;
			const range = document.createRange();
			range.setStart(node, Math.min(at.from, node.length));
			range.setEnd(node, Math.min(at.to, node.length));
			return range.getBoundingClientRect?.() ?? null;
		},
		[doc],
	);
	const { bind, setSelection } = shell;
	useEffect(
		() =>
			bind({
				reveal(anchor) {
					const at = rangeOf(doc, anchor);
					if (!at) return false;
					field.current?.focus();
					field.current?.setSelectionRange(at.from, at.to);
					return true;
				},
				rectOf,
				focus: () => field.current?.focus(),
			}),
		[bind, doc, rectOf],
	);

	/** Applies only what was typed: the field may not show the latest edits of others yet, least of all in a composition. */
	const write = (next: string) => {
		const { text: old, since } = base.current;
		const body = bodyOf(doc);
		if (since.length === 0) return doc.transact(() => replaceText(body, 0, body.length, next), session.localOrigin);
		const now = (at: number) => since.reduce((place, { delta }) => shifted(delta, place), at);
		let from = 0;
		while (from < old.length && from < next.length && old[from] === next[from]) from++;
		let end = 0;
		while (end < old.length - from && end < next.length - from && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
		doc.transact(() => replaceText(body, now(from), now(old.length - end), next.slice(from, next.length - end)), session.localOrigin);
	};
	const select = () => {
		if (!field.current || document.activeElement !== field.current) return;
		const { selectionStart: from, selectionEnd: to } = field.current;
		// While composing the field is behind the document, and its offsets mean other places.
		if (draft !== null) return;
		caret.current = [from, to];
		if (from === to) return setSelection(null);
		const anchor = anchorAt(doc, from, to);
		setSelection({ anchor, quote: anchor.quote, label: anchor.label, rect: () => rectOf(anchor) });
	};
	// A remote edit moves the caret to the end of a controlled field; keep it at the text it was at.
	useLayoutEffect(() => {
		if (draft !== null) return;
		base.current = { text, since: base.current.since.filter(({ at }) => at > seen) };
		if (document.activeElement === field.current) field.current?.setSelectionRange(...caret.current);
	}, [draft, seen, text]);
	// React's `onSelect` does not hear of a selection made by a script, as `reveal` does.
	useEffect(() => {
		const node = field.current;
		node?.addEventListener("select", select);
		return () => node?.removeEventListener("select", select);
	});

	const box = "absolute inset-0 px-10 py-8 font-reading text-[14px] leading-[1.65] whitespace-pre-wrap break-words";
	return (
		<div className="relative min-h-0 flex-1 overflow-hidden">
			<div ref={mirror} aria-hidden="true" className={`${box} text-transparent`}>
				{text}
			</div>
			{shell.threads.map((thread) => (
				<Mark
					key={thread.id}
					name="thread"
					id={thread.id}
					rect={() => rectOf(thread.anchor)}
					text={text}
					color="bg-yellow-glyph/20"
					onClick={() => shell.activateThread(thread.id)}
				/>
			))}
			{shell.changes.map((change, index) => (
				<Mark
					key={`${change.id}:${index}`}
					name="change"
					id={change.id}
					rect={() => rectOf(change.anchor)}
					text={text}
					color="bg-green-glyph/20"
					onClick={() => shell.activateChange(change.id)}
				/>
			))}
			{(shell.review?.groups ?? []).flatMap((proposal) =>
				proposal.edits.flatMap((edit, index) =>
					edit.anchor ? (
						<Mark
							key={`proposal:${edit.id}:${index}`}
							name="change"
							id={edit.id}
							rect={() => rectOf(edit.anchor!)}
							text={text}
							color="bg-green-glyph/20"
							onClick={() => shell.activateChange(edit.id)}
						/>
					) : (
						[]
					),
				),
			)}
			<Textarea
				ref={field}
				aria-label="Document text"
				value={draft ?? text}
				readOnly={shell.readOnly}
				spellCheck={false}
				onChange={(event) => {
					const { value, selectionStart, selectionEnd } = event.target;
					caret.current = [selectionStart, selectionEnd];
					if ((event.nativeEvent as InputEvent).isComposing) setDraft(value);
					else write(value);
				}}
				onCompositionEnd={(event) => {
					const { value, selectionStart, selectionEnd } = event.currentTarget;
					const now = (at: number) => base.current.since.reduce((place, { delta }) => shifted(delta, place), at);
					caret.current = [now(selectionStart), now(selectionEnd)];
					setDraft(null);
					write(value);
				}}
				onSelect={select}
				className={`${box} min-h-0 resize-none border-0 bg-transparent text-ink shadow-none outline-none focus:shadow-none`}
			/>
		</div>
	);
}

function Mark({
	name,
	id,
	rect,
	text,
	color,
	onClick,
}: {
	name: string;
	id: string;
	rect: () => DOMRect | null;
	text: string;
	color: string;
	onClick: () => void;
}) {
	const ref = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		void text;
		const at = rect();
		const parent = ref.current?.offsetParent?.getBoundingClientRect();
		if (!at || !parent || !ref.current) return;
		Object.assign(ref.current.style, {
			left: `${at.left - parent.left}px`,
			top: `${at.top - parent.top}px`,
			width: `${at.width}px`,
			height: `${at.height}px`,
		});
	});
	return (
		<Pressable
			ref={ref}
			type="button"
			aria-label={`Open ${name}`}
			onClick={onClick}
			className={`absolute rounded-[2px] ${color}`}
			data-sample-mark={name}
			data-mark-id={id}
		/>
	);
}

function SampleSidebar({ session }: ModeProps) {
	const lines = useBody(session.doc).split("\n").filter(Boolean);
	return (
		<ol className="flex flex-col gap-px px-2">
			{lines.map((line, index) => (
				<li key={`${index}:${line}`} className="truncate rounded-[6px] px-2 py-1 text-[13px] text-muted">
					{line}
				</li>
			))}
		</ol>
	);
}

export const sampleMode: DocumentMode = {
	module: sampleModule,
	Sidebar: SampleSidebar,
	Canvas: SampleCanvas,
	imports: [
		{
			id: "txt",
			label: "Plain text (.txt)",
			accept: ".txt",
			run: async ([file], doc, session) => {
				const source = await file!.text();
				if (!source) throw new Error("The file is empty.");
				doc.transact(() => bodyOf(doc).insert(0, source), session.localOrigin);
			},
		},
	],
	exports: [
		{
			id: "txt",
			label: "Plain text (.txt)",
			run: async ({ session }) => ({ filename: "document.txt", blob: new Blob([bodyOf(session.doc).toString()]) }),
		},
	],
};

export default sampleMode;
