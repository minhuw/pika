import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentImage } from "./contract";
import { type DraftPlace, isWriting, type MessageContent, type MessageDrafts, type MessageField } from "./message-drafts";

/** While an input method composes, what stands on the screen is written this often: the composition may never end. */
const COMPOSING_WRITE_MS = 300;
const noSubscription = () => () => {};

/** The text and the pictures of a composer, and the draft they are kept in. Without a place they live as long as the composer. */
export function useDraftField(options: {
	drafts: MessageDrafts | null;
	place: DraftPlace | undefined;
	area: RefObject<HTMLTextAreaElement | null>;
	defaultText?: string;
	/** Those of an owner who has them in a state of its own. */
	text?: string | undefined;
	images?: AgentImage[] | undefined;
	/** Called with the draft whenever it is put into the field, for what belongs to its text. Must be stable. */
	onShow?: (content: MessageContent, field: MessageField) => void;
}) {
	const { drafts, area, defaultText = "", onShow } = options;
	const node = options.place?.node;
	const conversation = options.place?.conversation;
	const field = useMemo(
		() => (drafts && node !== undefined && conversation !== undefined ? drafts.field({ node, conversation }) : null),
		[conversation, drafts, node],
	);
	const [localText, setLocalText] = useState(() => field?.read().text || defaultText);
	const [localImages, setLocalImages] = useState<AgentImage[]>(() => [...(field?.read().images ?? [])]);
	const text = options.text ?? localText;
	const images = options.images ?? localImages;
	/** So many pictures of the draft are not here yet: a message that is sent now would go without them. */
	const loading = useSyncExternalStore(drafts?.subscribe ?? noSubscription, () =>
		drafts && node !== undefined && conversation !== undefined ? drafts.loading({ node, conversation }) : 0,
	);

	const composingRef = useRef(false);
	const composingWriteRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const textRef = useRef(text);
	const imagesRef = useRef(images);
	useLayoutEffect(() => {
		textRef.current = text;
		imagesRef.current = images;
	}, [text, images]);
	const fieldRef = useRef(field);
	useLayoutEffect(() => {
		fieldRef.current = field;
	}, [field]);

	const showStored = useCallback(() => {
		if (!field) return;
		const content = field.read();
		const { text: kept, images: keptImages } = content;
		if (kept !== textRef.current) setLocalText(kept);
		if (keptImages.length > 0 || imagesRef.current.length > 0) setLocalImages([...keptImages]);
		textRef.current = kept;
		imagesRef.current = [...keptImages];
		onShow?.(content, field);
	}, [field, onShow]);
	/** Shows what another window wrote, or a message that came back, but never under the hands of somebody who writes here. */
	const followStored = useCallback(() => {
		// When the composer is empty or not focused, restore text and pictures together before scanning for late pictures.
		if (
			field?.changed() &&
			!composingRef.current &&
			(!isWriting(area.current) || (textRef.current === "" && imagesRef.current.length === 0))
		) {
			showStored();
			return;
		}
		// Pictures that arrive from slow storage while somebody is already typing still join the composer.
		const late = field?.late() ?? [];
		if (late.length > 0) {
			imagesRef.current = [...late, ...imagesRef.current];
			setLocalImages(imagesRef.current);
		}
	}, [area, field, showStored]);
	const write = useCallback(() => {
		clearTimeout(composingWriteRef.current);
		composingWriteRef.current = undefined;
		field?.write(textRef.current, imagesRef.current);
		if (textRef.current === "") followStored();
	}, [field, followStored]);
	const keep = useCallback(
		(nextText: string, nextImages: AgentImage[]) => {
			textRef.current = nextText;
			imagesRef.current = nextImages;
			if (!composingRef.current) write();
			else composingWriteRef.current ??= setTimeout(write, COMPOSING_WRITE_MS);
		},
		[write],
	);
	/** The message is sent: the field is empty from now on. */
	const empty = useCallback(() => {
		clearTimeout(composingWriteRef.current);
		composingWriteRef.current = undefined;
		if (!field) return;
		textRef.current = "";
		imagesRef.current = [];
	}, [field]);
	useLayoutEffect(() => {
		if (!drafts || !field) return;
		showStored();
		const stop = drafts.subscribe(followStored);
		return () => {
			stop();
			if (composingWriteRef.current !== undefined) write();
		};
	}, [drafts, field, followStored, showStored, write]);

	return {
		field,
		fieldRef,
		text,
		images,
		textRef,
		imagesRef,
		composingRef,
		loading,
		setLocalText,
		setLocalImages,
		followStored,
		write,
		keep,
		empty,
	};
}
