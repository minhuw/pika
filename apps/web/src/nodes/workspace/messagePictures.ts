/**
 * The pictures of a message as they are sent. The draft keeps the originals. What is too large for the message is made smaller as soon as
 * the pictures and the text are known, not at the press on Send.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { lookAtImage } from "../../lib/imageBytes";
import {
	type DecodedImage,
	type EncodedImage,
	findStep,
	ImageEncoder,
	type ImageStep,
	imageSteps,
	type SentImageMime,
	type ShrinkDeps,
} from "../../lib/shrinkImage";
import { type Theme, useAppliedTheme } from "../../lib/theme";
import { type AgentImage, LIMITS, maxInnerJsonForFrame, utf8Length } from "../contract";

/** Below it small text cannot be read, so the picture counts as one that does not fit. */
const SMALLEST_EDGE = 1024;
/** The request around the message: ids, model, and for a new agent its folder, whose path may have 4096 bytes. */
export const ENVELOPE_BYTES = 6 * 1024;
/** What one picture takes beside its data. */
export const PICTURE_JSON_BYTES = '{"type":"image","data":"","mimeType":"image/jpeg"},'.length;
/** With so much room the first try is the best step, else one in the middle. */
const ROOM_FOR_LARGE = 200 * 1024;
const TEXT_PAUSE_MS = 400;
/** At the same time, and in memory as pixels. */
const MAX_JOBS = 3;
/** Base64 is turned into bytes in parts, with room for key presses between them. */
const PART = 1024 * 1024;

/** The bytes that pictures may take in a message with this text. Negative when the text alone is too long. */
export function roomForPictures(message: string, frameBytes?: number): number {
	if (utf8Length(message) > LIMITS.maxAgentCommandBytes) return Number.NEGATIVE_INFINITY;
	return maxInnerJsonForFrame(frameBytes) - ENVELOPE_BYTES - utf8Length(JSON.stringify({ message, images: [] }));
}

export type PictureProblem = "room" | "count" | "unreadable";

export interface PicturePlan {
	/** Nothing is being prepared. */
	ready: boolean;
	/** What is sent, in the order of the message. Complete only when it is `ready` and nothing is wrong. */
	images: AgentImage[];
	/** The bytes that `images` take. */
	bytes: number;
	/** By the data of the original. */
	problems: ReadonlyMap<string, PictureProblem>;
	/** Those of which only the first frame is sent, by the data of the original. */
	stills: ReadonlySet<string>;
	/** Not a picture but the text is too long. */
	textTooLong: boolean;
	asks: readonly Ask[];
}
const NO_PICTURES: PicturePlan = {
	ready: true,
	images: [],
	bytes: 0,
	problems: new Map(),
	stills: new Set(),
	textTooLong: false,
	asks: [],
};

/** An encoding that the plan needs to know. Without a step only the size of the picture is asked for. */
interface Ask {
	entry: Entry;
	step?: number;
}
interface Entry {
	data: string;
	mimeType: string;
	moves: boolean;
	/** When it was seen first. */
	seen: number;
	/** It may be sent byte for byte. */
	original?: EncodedImage;
	steps?: ImageStep[];
	/** On the ground of `theme`. Undefined where the browser could not do it. */
	made: Map<number, { size: number; image?: EncodedImage }>;
	theme: Theme;
	unreadable?: true;
}

const SENT_AS_IT_IS: ReadonlySet<string> = new Set<SentImageMime>(["image/png", "image/jpeg", "image/webp"]);

async function blobOf({ data, mimeType }: Entry): Promise<Blob> {
	const parts: Uint8Array<ArrayBuffer>[] = [];
	for (let at = 0; at < data.length; at += PART) {
		if (at > 0) await new Promise((resolve) => setTimeout(resolve, 0));
		const binary = atob(data.slice(at, at + PART));
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		parts.push(bytes);
	}
	return new Blob(parts, { type: mimeType });
}

type Planner = (...of: Parameters<MessagePictures["plan"]>) => PicturePlan;

/** Knows the pictures of one composer and what was made of them. Results belong to a picture, so a late one cannot land elsewhere. */
export class MessagePictures {
	readonly #encoder: ImageEncoder;
	readonly #entries = new Map<string, Entry>();
	readonly #running = new Set<Entry>();
	readonly #decoded = new Map<Entry, DecodedImage>();
	readonly #listeners = new Set<() => void>();
	#asks: readonly Ask[] = [];
	#seen = 0;
	#planner = this.#newPlanner();

	constructor(deps?: ShrinkDeps) {
		this.#encoder = new ImageEncoder(deps);
	}
	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};
	/** `plan` with what is known now. It is another function after each result, so that who uses it plans again. */
	planner = (): Planner => this.#planner;
	#newPlanner(): Planner {
		return (...of) => this.plan(...of);
	}

	#entry({ data, mimeType }: AgentImage, theme: Theme): Entry {
		let entry = this.#entries.get(data);
		if (!entry) {
			const look = lookAtImage(data);
			const declared = mimeType.trim().toLowerCase().replace("image/jpg", "image/jpeg");
			entry = { data, mimeType: look.mimeType ?? declared, moves: look.moves, seen: ++this.#seen, made: new Map(), theme };
			if (SENT_AS_IT_IS.has(entry.mimeType) && !look.moves && !look.turned && data.length <= LIMITS.maxAgentCommandBytes) {
				entry.original = { mimeType: entry.mimeType as SentImageMime, data };
			}
			this.#entries.set(data, entry);
		}
		if (entry.theme !== theme) {
			entry.theme = theme;
			entry.made = new Map();
		}
		return entry;
	}

	/** `own` are the pictures of the draft and `ofChips` those of its chips, each in the order in which they were added. */
	plan(own: readonly AgentImage[], ofChips: readonly AgentImage[], room: number, roomWithoutText: number, theme: Theme): PicturePlan {
		const all = [...new Set([...own, ...ofChips].map((image) => this.#entry(image, theme)))];
		if (all.length === 0) return NO_PICTURES;
		// A picture that came late out of the database stands before one that was added meanwhile, and is older.
		const age = new Map<Entry, number>();
		for (const list of [ofChips, own]) {
			let latest = 0;
			for (const image of list) {
				const entry = this.#entry(image, theme);
				latest = Math.max(latest, entry.seen);
				age.set(entry, latest);
			}
		}
		const problems = new Map<string, PictureProblem>();
		for (const entry of all) if (entry.unreadable) problems.set(entry.data, "unreadable");
		let kept = all.filter((entry) => !entry.unreadable).sort((a, b) => age.get(a)! - age.get(b)!);
		for (const entry of kept.splice(LIMITS.maxAgentImages)) problems.set(entry.data, "count");
		// No text and no other picture is to blame for these.
		for (const entry of kept) if (!divide([entry], roomWithoutText)) problems.set(entry.data, "room");
		kept = kept.filter((entry) => !problems.has(entry.data));

		const [oldest] = kept;
		const without: Entry[] = [];
		let found = divide(kept, room);
		while (!found) {
			without.push(kept.pop()!);
			found = divide(kept, room);
		}
		const noneFits = oldest !== undefined && kept.length === 0;
		const asks = noneFits ? divide([oldest], roomWithoutText)!.asks : found.asks;
		const textTooLong = noneFits && asks.length === 0;
		if (!noneFits) for (const entry of without) problems.set(entry.data, "room");
		const { chosen } = found;
		const images = all.flatMap((entry) => {
			const image = chosen.get(entry);
			return image ? [{ type: "image" as const, data: image.data, mimeType: image.mimeType }] : [];
		});
		return {
			ready: asks.length === 0,
			images,
			bytes: images.reduce((sum, { data }) => sum + data.length + PICTURE_JSON_BYTES, 0),
			problems,
			stills: new Set(all.flatMap((entry) => (entry.moves && !entry.unreadable ? [entry.data] : []))),
			textTooLong,
			asks,
		};
	}

	/** Forgets the pictures that are not in the message any more. */
	keep(images: readonly AgentImage[]): void {
		const kept = new Set(images.map(({ data }) => data));
		for (const [data, entry] of this.#entries) {
			if (kept.has(data)) continue;
			this.#entries.delete(data);
			if (!this.#running.has(entry)) this.#release(entry);
		}
	}
	/** What is asked for from now on. What was asked before and has not begun is dropped. */
	prepare(asks: readonly Ask[]): void {
		this.#asks = asks;
		if (asks.length === 0 && this.#running.size === 0) for (const entry of [...this.#decoded.keys()]) this.#release(entry);
		this.#next();
	}

	#next(): void {
		const open = this.#asks.filter(({ entry }) => !this.#running.has(entry));
		// One whose pixels are here first: they take much memory.
		open.sort((a, b) => Number(this.#decoded.has(b.entry)) - Number(this.#decoded.has(a.entry)));
		for (const ask of open.slice(0, MAX_JOBS - this.#running.size)) void this.#run(ask);
	}
	async #run({ entry, step }: Ask): Promise<void> {
		this.#running.add(entry);
		this.#asks = this.#asks.filter((ask) => ask.entry !== entry);
		const { made } = entry;
		try {
			let decoded = this.#decoded.get(entry);
			if (!decoded) {
				for (const idle of [...this.#decoded.keys()]) if (this.#decoded.size >= MAX_JOBS && !this.#running.has(idle)) this.#release(idle);
				decoded = await this.#encoder.decode(await blobOf(entry));
				this.#decoded.set(entry, decoded);
				entry.steps = imageSteps(decoded.width, decoded.height, { smallest: SMALLEST_EDGE });
			}
			if (step !== undefined) {
				const image = await this.#encoder.encode(decoded, entry.steps![step]!);
				const size = image?.data.length ?? Number.POSITIVE_INFINITY;
				made.set(step, size <= LIMITS.maxAgentCommandBytes ? { size, image } : { size });
			}
		} catch (error) {
			console.warn("pika: a picture could not be read", error);
			entry.unreadable = true;
		}
		this.#running.delete(entry);
		if (this.#entries.get(entry.data) !== entry) this.#release(entry);
		this.#planner = this.#newPlanner();
		for (const listener of this.#listeners) listener();
		this.#next();
	}
	#release(entry: Entry): void {
		this.#decoded.get(entry)?.cleanup();
		this.#decoded.delete(entry);
	}
}

/**
 * Divides the room. Pictures that need less than an equal share stay as they are, and the rest divide what is left. Undefined when they
 * do not fit together. With `asks` something is not known yet.
 */
function divide(entries: readonly Entry[], room: number): { chosen: Map<Entry, EncodedImage>; asks: Ask[] } | undefined {
	const chosen = new Map<Entry, EncodedImage>();
	const share = (left: number, count: number) => Math.min(LIMITS.maxAgentCommandBytes, Math.floor(left / count) - PICTURE_JSON_BYTES);
	let left = room;
	let open = [...entries];
	const best = [({ original }: Entry) => original, ({ made }: Entry) => made.get(0)?.image];
	for (;;) {
		const equal = share(left, open.length);
		const small = best.flatMap((of) =>
			open.flatMap((entry) => ((of(entry)?.data.length ?? Number.POSITIVE_INFINITY) <= equal ? [[entry, of(entry)!] as const] : [])),
		)[0];
		if (!small) break;
		chosen.set(small[0], small[1]);
		left -= small[1].data.length + PICTURE_JSON_BYTES;
		open = open.filter((entry) => entry !== small[0]);
	}
	// Nothing has to be tried.
	if (open.length > 0 && share(left, open.length) <= 0) return undefined;
	/** Those that did not fit are tried after the others, which may leave them something. */
	for (let late: Entry[] = []; ; ) {
		const order = [...open.filter((entry) => !late.includes(entry)), ...late];
		const asks: Ask[] = [];
		const missed: Entry[] = [];
		const picked = new Map(chosen);
		let rest = left;
		order.forEach((entry, i) => {
			const most = share(rest, order.length - i);
			const { steps, made } = entry;
			const first = most >= ROOM_FOR_LARGE ? 0 : steps ? steps.length >> 1 : 0;
			const found = steps && findStep(steps.length, first, (step) => (made.has(step) ? made.get(step)!.size <= most : undefined));
			if (!steps) asks.push({ entry });
			else if (!found) missed.push(entry);
			else if ("ask" in found) asks.push({ entry, step: found.ask });
			else picked.set(entry, made.get(found.step)!.image!);
			const image = picked.get(entry);
			if (image) rest -= image.data.length + PICTURE_JSON_BYTES;
			else if (found || !steps) rest -= most + PICTURE_JSON_BYTES;
		});
		if (asks.length > 0 || missed.length === 0) return { chosen: picked, asks };
		const before = late.length;
		late = [...late.filter((entry) => !missed.includes(entry)), ...missed];
		if (missed.every((entry) => order.indexOf(entry) >= order.length - missed.length) || late.length === before) return undefined;
	}
}

export function useMessagePictures(options: {
	own: readonly AgentImage[];
	ofChips: readonly AgentImage[];
	text: string;
	/** The message with this text, as it is sent. */
	compose: (text: string) => string;
	frameBytes: number | undefined;
	shrink?: ShrinkDeps | undefined;
}) {
	const { own, ofChips, text, compose, frameBytes, shrink } = options;
	const theme = useAppliedTheme();
	const [pictures] = useState(() => new MessagePictures(shrink));
	const planWithKnown = useSyncExternalStore(pictures.subscribe, pictures.planner);
	const some = own.length + ofChips.length > 0;
	/** The text for which the room was divided. A long one leaves less. */
	const [settledText, setSettledText] = useState(text);
	const [settledFor, setSettledFor] = useState({ own, ofChips });
	if (settledFor.own !== own || settledFor.ofChips !== ofChips) {
		setSettledFor({ own, ofChips });
		setSettledText(text);
	}
	useEffect(() => {
		if (!some) return;
		const timer = setTimeout(() => setSettledText(text), TEXT_PAUSE_MS);
		return () => clearTimeout(timer);
	}, [some, text]);

	const plan = useMemo(
		() =>
			some
				? planWithKnown(own, ofChips, roomForPictures(compose(settledText), frameBytes), roomForPictures("", frameBytes), theme)
				: NO_PICTURES,
		[compose, frameBytes, ofChips, own, planWithKnown, settledText, some, theme],
	);
	useEffect(() => pictures.keep([...own, ...ofChips]), [ofChips, own, pictures]);
	useEffect(() => pictures.prepare(plan.asks), [pictures, plan]);
	useEffect(() => () => pictures.prepare([]), [pictures]);

	return {
		plan,
		/** Whether the message with the text of this moment has room for them. If not, they are prepared for it now. */
		fits: (): boolean => {
			if (!some || plan.bytes <= roomForPictures(compose(text), frameBytes)) return true;
			setSettledText(text);
			return false;
		},
	};
}
