/** Small pieces every Documents surface shares. */
import { type AgentRef, type Author, DOCUMENT_LIMITS } from "@pika/documents";
import { X } from "lucide-react";
import {
	createContext,
	type ReactNode,
	type Ref,
	type RefObject,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Avatar } from "../components/Avatar";
import { uiIcon } from "../components/icons";
import { cn, IconButton, Textarea } from "../components/ui";
import { Button } from "../components/ui/button";
import { InlineRename } from "../nodes/chrome/InlineRename";
import { sanitize } from "../nodes/contract";
import { errorText, isComposing, useComposition } from "./hooks";
import type { DocumentAgentTarget } from "./host";

export { Time } from "../components/Avatar";

/** The circle of a person or an agent. Its name has to stand beside it, or be in the label of the control around it. */
export const AuthorMark = ({ author, working = false }: { author: Author; working?: boolean }) => (
	<Avatar kind={author.kind} working={working} />
);

/** Live workspace agent targets, so document cards call each agent by the same name as the rest of the app. */
export const AuthorNamesContext = createContext<readonly DocumentAgentTarget[]>([]);

const matchesAgentRef = (a: AgentRef, b: AgentRef): boolean =>
	a.conversationId || b.conversationId
		? a.conversationId === b.conversationId
		: a.agentId && b.agentId
			? a.agentId === b.agentId && a.nodeId === b.nodeId
			: a.sessionId === b.sessionId;

export function authorName(author: Author, targets?: readonly DocumentAgentTarget[]): string {
	if (author.kind === "owner") return "You";
	if (targets?.length) {
		const live = targets.find((target) => matchesAgentRef(target.ref, author.agent) || target.ref.sessionId === author.agent.sessionId);
		const label = live ? sanitize(live.label).trim() : "";
		if (label) return label;
	}
	return sanitize(author.agent.name) || "Agent";
}

/** Resolves an author's display name using the live workspace agent labels when the session is known. */
export function useAuthorName(): (author: Author) => string {
	const targets = useContext(AuthorNamesContext);
	return (author: Author) => authorName(author, targets);
}

/** Something waits for the owner: always the dot and the words together. */
export function Waiting({ children }: { children: ReactNode }) {
	return (
		<span className="inline-flex shrink-0 items-center gap-1.5 text-meta text-yellow">
			<span aria-hidden="true" className="size-2 rounded-full bg-yellow-glyph" />
			{children}
		</span>
	);
}

/** Runs `onLost` when the component goes away with the focus inside, as "Keep" does with its note. */
export function useFocusLost(ref: RefObject<HTMLElement | null>, onLost: () => void): void {
	const latest = useRef(onLost);
	useEffect(() => {
		latest.current = onLost;
	});
	useLayoutEffect(() => {
		const node = ref.current;
		return () => {
			if (!node?.contains(document.activeElement)) return;
			queueMicrotask(() => {
				if (document.activeElement === document.body) latest.current();
			});
		};
	}, [ref]);
}

/** The name of a document, a version, or a view, edited in place. */
export const Rename = InlineRename;

function submitted(submit: () => void | false): { kept: boolean; error?: string } {
	try {
		return { kept: submit() === false };
	} catch (error) {
		return { kept: true, error: errorText(error) };
	}
}

/** The writing field of comments and replies: Enter sends, Shift+Enter breaks the line, Escape leaves. */
export function CommentField({
	label,
	placeholder,
	submitLabel,
	initial = "",
	autoFocus = false,
	blocked,
	note,
	fieldRef,
	onSubmit,
	onCancel,
	onDraft,
}: {
	label: string;
	placeholder: string;
	submitLabel: string;
	initial?: string;
	autoFocus?: boolean;
	/** Why nothing can be submitted now. */
	blocked?: string;
	/** Beside the buttons, about the text. */
	note?: ReactNode;
	fieldRef?: Ref<HTMLTextAreaElement>;
	/** The field is emptied after it, but keeps its text when this throws, and says why. False: the caller keeps the text and closes the field. */
	onSubmit: (text: string) => void | false;
	onCancel?: () => void;
	/** Every change, so that what was written survives the field. */
	onDraft?: (text: string) => void;
}) {
	const [text, setText] = useState(initial);
	/** Why the text, as it is now, was not taken. */
	const [failed, setFailed] = useState<string>();
	const composition = useComposition();
	const id = useId();
	const change = (next: string) => {
		setText(next);
		setFailed(undefined);
		onDraft?.(next);
	};
	const clean = text.trim();
	const tooLong = new TextEncoder().encode(clean).byteLength > DOCUMENT_LIMITS.commentBytes;
	const problem = blocked ?? (tooLong ? `Too long: a comment holds at most ${DOCUMENT_LIMITS.commentBytes / 1024} KB.` : undefined);
	const submit = () => {
		if (!clean || problem) return;
		const answer = submitted(() => onSubmit(clean));
		if (answer.error !== undefined) setFailed(answer.error);
		else if (!answer.kept) change("");
	};
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
			className="flex flex-col gap-1.5"
			data-comment-field=""
		>
			<label htmlFor={id} className="sr-only">
				{label}
			</label>
			<Textarea
				id={id}
				ref={fieldRef}
				value={text}
				rows={1}
				autoFocus={autoFocus}
				placeholder={placeholder}
				{...composition}
				onChange={(event) => change(event.target.value)}
				onKeyDown={(event) => {
					if (isComposing(event)) return;
					if (event.key === "Enter" && !event.shiftKey) {
						event.preventDefault();
						submit();
					} else if (event.key === "Escape" && onCancel) {
						event.preventDefault();
						event.stopPropagation();
						onCancel();
					}
				}}
				className="field-sizing-content max-h-[200px] min-h-[28px] w-full resize-none rounded-xs border border-line bg-soft px-2 py-[3px] text-ui text-ink outline-none placeholder:text-subtle focus-visible:border-blue-glyph focus-visible:bg-page"
			/>
			{(problem ?? failed) && (
				<p role="alert" className="text-meta text-red">
					{problem ?? failed}
				</p>
			)}
			{(clean || onCancel) && (
				<div className="flex items-center justify-end gap-1.5">
					{note && <span className="mr-auto text-meta text-subtle">{note}</span>}
					{onCancel && (
						<Button type="button" variant="ghost" size="sm" onClick={onCancel}>
							Cancel
						</Button>
					)}
					<Button type="submit" size="sm" variant="outline" disabled={!clean || problem !== undefined}>
						{submitLabel}
					</Button>
				</div>
			)}
		</form>
	);
}

/** The frame of a comment or a change: a hairline, and an edge in amber while it is open. */
export const cardClass = ({ open = true, active = false }: { open?: boolean; active?: boolean }): string =>
	cn(
		"surface-card rounded-sm border border-l-2 bg-raised px-2.5 py-2",
		active ? "border-line-strong shadow-card" : "border-line",
		open && (active ? "border-l-yellow-glyph" : "border-l-mark-line"),
	);

export const SIDE_PANEL_PX = 288;

/**
 * The frame of a side panel. When the control that has the focus goes away, as "Keep" does with its card, the frame
 * takes the focus, so that Tab and Escape go on from here and not from the top of the page.
 */
export function SidePanel({ label, onClose, children, name }: { label: string; onClose: () => void; children: ReactNode; name: string }) {
	const ref = useRef<HTMLElement>(null);
	useEffect(() => {
		const frame = ref.current;
		if (!frame) return;
		let last: Element | null = null;
		const onFocus = (event: FocusEvent) => {
			last = event.target as Element;
		};
		const observer = new MutationObserver(() => {
			if (!last || last.isConnected) return;
			last = null;
			if (document.activeElement === document.body) frame.focus({ preventScroll: true });
		});
		document.addEventListener("focusin", onFocus);
		observer.observe(frame, { childList: true, subtree: true });
		return () => {
			document.removeEventListener("focusin", onFocus);
			observer.disconnect();
		};
	}, []);
	return (
		<aside
			ref={ref}
			tabIndex={-1}
			aria-label={label}
			style={{ width: SIDE_PANEL_PX }}
			className="flex shrink-0 flex-col border-l border-line bg-page outline-none @max-[640px]:absolute @max-[640px]:inset-y-0 @max-[640px]:right-0 @max-[640px]:z-20 @max-[640px]:shadow-float"
			onKeyDown={(event) => {
				if (event.key !== "Escape" || event.defaultPrevented || isComposing(event)) return;
				// A menu opened from the panel is its child in React only; its Escape closes the menu.
				if (!event.currentTarget.contains(event.target as Node)) return;
				event.preventDefault();
				onClose();
			}}
			data-document-panel={name}
		>
			<div className="flex h-11 shrink-0 items-center justify-between border-b border-line pr-2 pl-4">
				<h2 className="text-ui font-medium text-ink">{label}</h2>
				<IconButton type="button" label="Close panel" size="icon-sm" variant="ghost" onClick={onClose}>
					<X {...uiIcon()} />
				</IconButton>
			</div>
			{children}
		</aside>
	);
}

/** The heading of a group in a side panel. */
export function GroupHeading({ children, count }: { children: ReactNode; count?: number }) {
	return (
		<h3 className="flex items-center justify-between px-4 pt-3 pb-1 text-meta text-subtle">
			<span>{children}</span>
			{count !== undefined && count > 0 && <span className="tnum">{count}</span>}
		</h3>
	);
}

export function PanelEmpty({ children }: { children: ReactNode }) {
	return <p className="px-4 py-6 text-center text-talk text-muted">{children}</p>;
}
