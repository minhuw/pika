/**
 * What the owner wrote for an agent, bot, chatroom, DM, or cloud conversation and has not sent:
 * messages with their chips, pictures, and thread metadata (mentions, urgency, reply target, documents),
 * plus answers to agent questions.
 *
 * Backed by `@pika/outbox` (`Holder`, IndexedDB + synchronous page-end mirror, Web Locks, and
 * single-winner claim on closed tabs). Pictures live directly inside their entry's `data` and
 * leave with it (no separate picture database, no 30-day picture cleaning).
 *
 * Per `decisions.md` #11: a message draft belongs to one window while open and is claimed when
 * that window closes; there is no live cross-window overwrite while typing.
 */
import { createMemoryDevice, type Entry, type Holder, newEntryId, Outbox, type Store } from "@pika/outbox";
import { createContext, useContext, useSyncExternalStore } from "react";
import { outboxForScope } from "../lib/outbox";
import type { AgentImage, AskUserQuestion, Checkout, PendingAgentUIRequest } from "./contract";
import type { SurfaceContextChip } from "./workspace/surfaceContext";

/** A message with a lost answer auto-resends with the same entry id only while younger than this. */
export const RESEND_WINDOW_MS = 5 * 60_000;

const ANSWERS_ADDRESS = "answers";

export interface DraftPlace {
	node: string;
	/** An agent, bot, room/DM, cloud conversation, or a project where an agent is not started yet (`projectPlace`). */
	conversation: string;
}

/** An agent that is not started has one draft for its project, whichever worktree it was begun in. */
export function projectPlace(node: string, checkouts: readonly Checkout[], path: string | undefined): DraftPlace {
	const checkout = checkouts.find((item) => item.path === path || item.worktrees.some((worktree) => worktree.path === path));
	return { node, conversation: checkout ? `project:${checkout.id}` : `folder:${path ?? ""}` };
}

/** A chatroom or a direct thread, by its key (`threadSelectionKey`). */
export const threadPlace = (threadKey: string): DraftPlace => ({ node: "__relay__", conversation: threadKey });

/** Canonical outbox address for a message conversation (`agent:...`, `room:...`, `cloud:...`). */
export function placeAddress({ node, conversation }: DraftPlace): string {
	if (node === "__relay__") return `room:${conversation}`;
	if (node === "__cloud__") return `cloud:${conversation}`;
	return `agent:${node}:${conversation}`;
}

/**
 * In a room or a direct message, one draft is shown at a time: a refused message never mixes with the one being written,
 * because mentions, urgency and the reply target hold for a whole message. Other composers join the texts.
 */
const showsOneAtATime = (address: string): boolean => address.startsWith("room:");

/** Room/DM composer metadata preserved with its message entry across reload and failed sends. */
export interface ThreadDraftMeta {
	readonly mentions?: readonly string[];
	readonly urgent?: boolean;
	readonly replyTo?: { readonly id: string; readonly text?: string; readonly sender?: string };
	/** Ids of the documents attached to it. They join the text only when it is sent. */
	readonly documents?: readonly string[];
}

interface MessageEntryData {
	readonly images: readonly AgentImage[];
	readonly chips: readonly SurfaceContextChip[];
	readonly meta?: ThreadDraftMeta;
	readonly sentAt?: number;
	readonly idempotent?: boolean;
}

export interface MessageContent {
	text: string;
	images: readonly AgentImage[];
	chips: readonly SurfaceContextChip[];
	meta?: ThreadDraftMeta;
}

interface View extends MessageContent {
	/** Ids of `returned` entries currently reflected in `text` / `images` / `chips`. */
	readonly back: ReadonlySet<string>;
	/** Ids of all entries whose images were already reflected in `images`. */
	readonly seenIds: ReadonlySet<string>;
	/** Ids of entries that are shown only when this one is gone. */
	readonly waiting: ReadonlySet<string>;
}

const NO_IDS: ReadonlySet<string> = new Set();
const NOTHING: View = { text: "", images: [], chips: [], back: NO_IDS, seenIds: NO_IDS, waiting: NO_IDS };

const hasMeta = (meta: ThreadDraftMeta | undefined): boolean =>
	Boolean(
		meta && ((meta.mentions && meta.mentions.length > 0) || meta.urgent || meta.replyTo || (meta.documents && meta.documents.length > 0)),
	);

export const cleanMeta = (meta: ThreadDraftMeta | undefined): ThreadDraftMeta | undefined => {
	if (!meta) return undefined;
	const mentions = meta.mentions && meta.mentions.length > 0 ? [...meta.mentions] : undefined;
	const urgent = meta.urgent ? true : undefined;
	const replyTo = meta.replyTo ? { ...meta.replyTo } : undefined;
	const documents = meta.documents && meta.documents.length > 0 ? [...meta.documents] : undefined;
	if (!mentions && !urgent && !replyTo && !documents) return undefined;
	return {
		...(mentions && { mentions }),
		...(urgent && { urgent }),
		...(replyTo && { replyTo }),
		...(documents && { documents }),
	};
};

const isEmptyContent = (
	text: string,
	images: readonly AgentImage[],
	chips: readonly SurfaceContextChip[],
	meta?: ThreadDraftMeta,
): boolean => !text.trim() && images.length === 0 && chips.length === 0 && !hasMeta(meta);

const sameImages = (a: readonly AgentImage[], b: readonly AgentImage[]): boolean =>
	a === b || (a.length === b.length && a.every((image, i) => image.data === b[i]!.data && image.mimeType === b[i]!.mimeType));

const sameMeta = (a: ThreadDraftMeta | undefined, b: ThreadDraftMeta | undefined): boolean => {
	const ca = cleanMeta(a);
	const cb = cleanMeta(b);
	if (ca === cb) return true;
	if (!ca || !cb) return false;
	return JSON.stringify(ca) === JSON.stringify(cb);
};

const sameDocuments = (a: ThreadDraftMeta | undefined, b: ThreadDraftMeta | undefined): boolean =>
	JSON.stringify(a?.documents ?? []) === JSON.stringify(b?.documents ?? []);

function asMessageData(value: unknown): MessageEntryData {
	if (!value || typeof value !== "object") return { images: [], chips: [] };
	const raw = value as Partial<MessageEntryData>;
	return {
		images: Array.isArray(raw.images) ? raw.images : [],
		chips: Array.isArray(raw.chips) ? raw.chips : [],
		...(raw.meta && typeof raw.meta === "object" ? { meta: cleanMeta(raw.meta) } : {}),
		...(typeof raw.sentAt === "number" ? { sentAt: raw.sentAt } : {}),
		...(typeof raw.idempotent === "boolean" ? { idempotent: raw.idempotent } : {}),
	};
}

function isMessageEntry(entry: Entry): entry is Entry<MessageEntryData> {
	return entry.kind === "message";
}

/** Once all of the holder is on the device, which can take until there is room again. False when it ended before. */
function isStored(holder: Holder): Promise<boolean> {
	return new Promise((resolve) => {
		const stops: (() => void)[] = [];
		const check = () => {
			const ended = holder.ended.get() !== undefined;
			if (!ended && !holder.persisted.get()) return;
			for (const stop of stops) stop();
			resolve(!ended);
		};
		stops.push(holder.persisted.subscribe(check), holder.ended.subscribe(check));
		check();
	});
}

export interface AnswerToQuestion {
	readonly selected: readonly string[];
	readonly otherActive: boolean;
	readonly otherText: string;
}
export interface TypedAnswers {
	answers: Readonly<Record<string, AnswerToQuestion>>;
	note: string;
	noteOpen: boolean;
}

interface AnswerData {
	readonly answers: Readonly<Record<string, AnswerToQuestion>>;
	readonly noteOpen: boolean;
}

const answerKey = (agentId: string, requestId: string): string => JSON.stringify([agentId, requestId]);

function isAnswerData(value: unknown): value is AnswerData {
	return Boolean(
		value && typeof value === "object" && typeof (value as AnswerData).answers === "object" && (value as AnswerData).answers !== null,
	);
}

const ATTENTION_DRAFT_SCOPE = "attention";
const agentQuestionIdCache = new Map<string, string>();

/** Deterministic `agent_question` item id matching `agent_question_item_id` on the server (`agentq_` + hex SHA-256 of `<nodeId>\n<agentId>\n<requestId>`). */
export async function agentQuestionItemId(nodeId: string, agentId: string, requestId: string): Promise<string> {
	const cacheKey = `${nodeId}\n${agentId}\n${requestId}`;
	const cached = agentQuestionIdCache.get(cacheKey);
	if (cached) return cached;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cacheKey));
	const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
	const id = `agentq_${hex}`;
	agentQuestionIdCache.set(cacheKey, id);
	return id;
}

/** True when the owner typed own words (not merely clicked a preset option). */
export function hasOwnTypedAnswerWords(answers: Readonly<Record<string, AnswerToQuestion>> | undefined): boolean {
	if (!answers) return false;
	return Object.values(answers).some((entry) => (entry.otherActive || entry.selected.length === 0) && entry.otherText.trim().length > 0);
}

function mapOptionSelectionId(selId: string, question?: AskUserQuestion): string {
	if (question?.options) {
		const idx = question.options.findIndex((opt) => opt.id === selId);
		if (idx >= 0) return String(idx);
	}
	const m = /^opt(\d+)$/.exec(selId);
	return m ? String(Math.max(0, Number(m[1]) - 1)) : selId;
}

/** Normalizes an Agent-view `AskUserCard` draft (`q1`/`opt1` keys) into the positional `"0"`, `"1"`, … format used by `AttentionQuestion`. */
export function normalizeAgentAnswerDraft(draft: TypedAnswers, questions?: readonly AskUserQuestion[]): TypedAnswers {
	const out: Record<string, AnswerToQuestion> = {};
	if (questions && questions.length > 0) {
		for (let i = 0; i < questions.length; i += 1) {
			const q = questions[i]!;
			const entry = draft.answers[q.id] ?? draft.answers[String(i)];
			if (!entry) continue;
			out[String(i)] = {
				selected: entry.selected.map((sel) => mapOptionSelectionId(sel, q)),
				otherActive: entry.otherActive,
				otherText: entry.otherText,
			};
		}
		return { answers: out, note: "", noteOpen: false };
	}
	for (const [key, entry] of Object.entries(draft.answers)) {
		const m = /^q(\d+)$/.exec(key);
		const pos = m ? String(Math.max(0, Number(m[1]) - 1)) : key;
		out[pos] = {
			selected: entry.selected.map((sel) => mapOptionSelectionId(sel)),
			otherActive: entry.otherActive,
			otherText: entry.otherText,
		};
	}
	return { answers: out, note: "", noteOpen: false };
}

/** Answers to agent questions (`AskUserCard`), backed by `@pika/outbox` (`answers` address). */
export class AnswerDrafts {
	readonly #getHolder: () => Holder;
	readonly #notify: () => void;
	readonly #listeners = new Set<() => void>();
	readonly #botQuestionsByReq = new Map<string, readonly AskUserQuestion[]>();
	readonly #preserving = new Set<string>();
	#allSnapshot: readonly {
		id: string;
		text: string;
		at: number;
		answers: Readonly<Record<string, AnswerToQuestion>>;
		noteOpen: boolean;
	}[] = [];

	readonly all: Store<
		readonly { id: string; text: string; at: number; answers: Readonly<Record<string, AnswerToQuestion>>; noteOpen: boolean }[]
	>;

	constructor(getHolder: () => Holder, notify: () => void) {
		this.#getHolder = getHolder;
		this.#notify = notify;
		this.all = {
			// Opens nothing: opening a holder notifies the listeners, and they read again. `subscribe` opens it once.
			get: () => this.#allSnapshot,
			subscribe: (listener) => {
				this.#getHolder();
				this.#listeners.add(listener);
				return () => void this.#listeners.delete(listener);
			},
		};
	}

	/** Called whenever the backing `answers` holder's entries change (load, claim, or write). */
	refresh(entries: readonly Entry[]): void {
		const next: { id: string; text: string; at: number; answers: Readonly<Record<string, AnswerToQuestion>>; noteOpen: boolean }[] = [];
		for (const entry of entries) {
			if (entry.kind !== "answer" || !entry.key || !isAnswerData(entry.data)) continue;
			next.push({
				id: entry.key,
				text: entry.words,
				at: entry.at,
				answers: entry.data.answers,
				noteOpen: entry.data.noteOpen,
			});
		}
		this.#allSnapshot = next;
		for (const listener of [...this.#listeners]) listener();
	}

	read(agentId: string, requestId: string): TypedAnswers | undefined {
		const holder = this.#getHolder();
		const key = answerKey(agentId, requestId);
		const entry = holder.entries.get().find((item) => item.kind === "answer" && item.key === key && isAnswerData(item.data));
		if (!entry || !isAnswerData(entry.data)) return undefined;
		return { answers: entry.data.answers, note: entry.words, noteOpen: entry.data.noteOpen };
	}

	write(agentId: string, requestId: string, { answers, note, noteOpen }: TypedAnswers): void {
		const holder = this.#getHolder();
		const key = answerKey(agentId, requestId);
		const some = note.trim() || Object.values(answers).some((answer) => answer.selected.length > 0 || answer.otherText.trim());
		const existing = holder.entries.get().filter((item) => item.kind === "answer" && item.key === key);
		if (!some) {
			this.remove(agentId, requestId);
			return;
		}
		const ownOpen = existing.find((item) => item.state === "open" && item.holder === holder.id);
		const id = ownOpen?.id ?? newEntryId("ans");
		const remove = existing.filter((item) => item.id !== id).map((item) => ({ id: item.id, into: id }));
		void holder
			.write({
				put: [{ id, kind: "answer", key, state: "open", words: note, data: { answers, noteOpen } satisfies AnswerData }],
				...(remove.length > 0 ? { remove } : {}),
			})
			.catch(() => {});
		this.#notify();
	}

	remove(agentId: string, requestId: string): void {
		const holder = this.#getHolder();
		const key = answerKey(agentId, requestId);
		const existing = holder.entries.get().filter((item) => item.kind === "answer" && item.key === key);
		for (const item of existing) {
			if (item.state === "open" && item.holder === holder.id) {
				void holder.letGo([item.id], { because: "cancelled" }).catch(() => {});
			} else if (item.state === "returned") {
				void holder.claimReturned(item.id, "removed").catch(() => {});
			} else if (item.state === "pending" && item.holder === holder.id) {
				void holder.letGo([item.id], { because: "kept by the server" }).catch(() => {});
			}
		}
		if (existing.length > 0) this.#notify();
	}

	/** Moves own words typed in a Bot-controlled Agent's view to `("attention", itemId)` before removing `(agentId, requestId)`. */
	preserveBotQuestionDraft(
		agentId: string,
		requestId: string,
		itemId: string,
		draft: TypedAnswers,
		questions?: readonly AskUserQuestion[],
	): boolean {
		const keptWords = hasOwnTypedAnswerWords(draft.answers);
		if (keptWords) {
			const existing = this.read(ATTENTION_DRAFT_SCOPE, itemId);
			if (!hasOwnTypedAnswerWords(existing?.answers)) {
				const normalized = normalizeAgentAnswerDraft(draft, questions ?? this.#botQuestionsByReq.get(answerKey(agentId, requestId)));
				this.write(ATTENTION_DRAFT_SCOPE, itemId, normalized);
			}
		}
		this.remove(agentId, requestId);
		this.#botQuestionsByReq.delete(answerKey(agentId, requestId));
		return keptWords;
	}

	/** Removes answers whose question is gone. For a Bot-controlled Agent, own words move to `("attention", itemId)` first. */
	settle(
		agents: Iterable<{
			nodeId?: string;
			agentId: string;
			pendingRequests: readonly PendingAgentUIRequest[];
			botControlled?: boolean;
		}>,
		isAnswering: (agentId: string, requestId: string) => boolean,
	): void {
		const known = new Map<
			string,
			{ nodeId?: string; agentId: string; pendingRequests: readonly PendingAgentUIRequest[]; botControlled?: boolean }
		>();
		for (const agent of agents) {
			known.set(agent.agentId, agent);
			if (agent.botControlled) {
				for (const req of agent.pendingRequests) {
					if (req.method === "ask_user") {
						this.#botQuestionsByReq.set(answerKey(agent.agentId, req.id), req.payload.questions);
					}
				}
			}
		}
		if (known.size === 0) return;
		const holder = this.#getHolder();
		for (const entry of holder.entries.get()) {
			if (entry.kind !== "answer" || !entry.key || !isAnswerData(entry.data)) continue;
			try {
				const [agentId, requestId] = JSON.parse(entry.key) as [string, string];
				if (agentId === ATTENTION_DRAFT_SCOPE) continue;
				const agent = known.get(agentId);
				if (!agent || agent.pendingRequests.some((request) => request.id === requestId) || isAnswering(agentId, requestId)) {
					continue;
				}
				const draft: TypedAnswers = { answers: entry.data.answers, note: entry.words, noteOpen: entry.data.noteOpen };
				if (agent.botControlled && agent.nodeId && hasOwnTypedAnswerWords(draft.answers)) {
					const key = entry.key;
					if (this.#preserving.has(key)) continue;
					this.#preserving.add(key);
					const nodeId = agent.nodeId;
					const cachedQuestions = this.#botQuestionsByReq.get(key);
					void agentQuestionItemId(nodeId, agentId, requestId)
						.then((itemId) => {
							this.preserveBotQuestionDraft(agentId, requestId, itemId, draft, cachedQuestions);
						})
						.catch(() => {
							this.remove(agentId, requestId);
						})
						.finally(() => {
							this.#preserving.delete(key);
						});
				} else {
					this.remove(agentId, requestId);
					this.#botQuestionsByReq.delete(entry.key);
				}
			} catch {
				// Leave unreadable keys untouched.
			}
		}
	}
}

/** The message did not reach the node although nothing threw. `agentId`: the agent was started, and the message is for it. */
export interface NotTaken {
	notTaken: true;
	agentId?: string;
}

/** How a send ended when nothing threw. Without a value the node took the message. */
// biome-ignore lint/suspicious/noConfusingVoidType: most callers are async functions without a result.
export type SendOutcome = void | NotTaken;

/** A message that is on its way. */
export interface Sending {
	/** Entry id stored in `@pika/outbox` and sent on the wire (`messageId` / `id` / `requestId`). */
	readonly id: string;
	/** Timestamp when the send began (for the 5-minute auto-resend window). */
	readonly sentAt: number;
	taken(): void;
	/** It is a draft again (`returned`), in `to` if the agent/conversation it is for has been started meanwhile. */
	failed(to?: DraftPlace, reason?: string): void;
}

/** One composer that writes a draft. */
export interface MessageField {
	/** What to show, from now on. */
	read(): MessageContent;
	/** Kept for caller ergonomics; pictures now live with their entry and load with `holder.ready`. */
	late(): readonly AgentImage[];
	/** Whether there is something else to show than what this field read or wrote last. */
	changed(): boolean;
	/** Every change. Messages that came back and are not shown yet stay. */
	write(text: string, images: readonly AgentImage[], meta?: ThreadDraftMeta): void;
	/** Updates room/DM metadata (mentions, urgency, reply target, documents) without disturbing the text. */
	writeMeta(meta: ThreadDraftMeta | undefined): void;
	/** `chips` are the ids of those that go with it. The others stay. */
	send(
		text: string,
		images: readonly AgentImage[],
		chips: ReadonlySet<string>,
		options?: { meta?: ThreadDraftMeta; idempotent?: boolean },
	): Sending;
}

interface HolderSlot {
	readonly holder: Holder;
	readonly unsubEntries: () => void;
	readonly unsubPersisted: () => void;
	ready: boolean;
	writtenLocally: boolean;
	cachedEntries?: readonly Entry[];
	cachedInFlightSeq?: number;
	cachedView?: View;
}

/** What one account on one server has only on this device, backed by `@pika/outbox`. */
export class MessageDrafts {
	readonly outbox: Outbox;
	readonly #ownsOutbox: boolean;
	readonly #holders = new Map<string, HolderSlot>();
	/** Addresses known to have non-empty message entries from `outbox.list()` (for unopened sidebar badges). */
	readonly #listedHas = new Set<string>();
	/** Entries currently in-flight from THIS window (hidden from `field.read()` and `has()` until answered). */
	readonly #inFlight = new Set<string>();
	#inFlightSeq = 0;
	readonly #listeners = new Set<() => void>();
	readonly answers: AnswerDrafts;
	#listRefreshing = false;
	/** Addresses that `takeOver` is emptying. */
	readonly #takingOver = new Set<string>();

	constructor(scopeOrOutbox: string | Outbox) {
		if (scopeOrOutbox instanceof Outbox) {
			this.outbox = scopeOrOutbox;
			this.#ownsOutbox = false;
		} else {
			this.outbox = outboxForScope(scopeOrOutbox, { openThrottleMs: 0 });
			this.#ownsOutbox = typeof indexedDB === "undefined";
		}
		this.answers = new AnswerDrafts(
			() => this.#slot(ANSWERS_ADDRESS).holder,
			() => this.#tell(),
		);
		void this.#refreshList();
	}

	/** Subscribes to outbox device changes and refreshes the address index; cleanup closes open holders (React StrictMode safe). */
	connect(): () => void {
		const stop =
			this.outbox.device?.follow(() => {
				void this.#refreshList();
				this.#tell();
			}) ?? (() => {});
		void this.#refreshList();
		return () => {
			stop();
			this.closeHolders();
		};
	}

	/** Alias of `connect()` for callers and tests that follow changes from other windows. */
	follow(_target?: Window): () => void {
		return this.connect();
	}

	/** Closes all open holders (flushing dirty entries and releasing Web Locks) without destroying the outbox. */
	closeHolders(): void {
		for (const [, slot] of [...this.#holders]) {
			slot.unsubEntries();
			slot.unsubPersisted();
			void slot.holder.close().catch(() => {});
		}
		this.#holders.clear();
	}

	/** Closes all holders and disposes the underlying fallback outbox if owned by this instance. */
	dispose(): void {
		this.closeHolders();
		if (this.#ownsOutbox) this.outbox.dispose();
	}

	/** Awaits readiness of a conversation's holder (or the overall address index when omitted). */
	async ready(place?: DraftPlace): Promise<void> {
		if (place) {
			await this.#slot(placeAddress(place)).holder.ready;
		} else {
			await this.#refreshList();
			await Promise.all([...this.#holders.values()].map((slot) => slot.holder.ready));
		}
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => void this.#listeners.delete(listener);
	};

	#tell(): void {
		for (const listener of [...this.#listeners]) listener();
	}

	async #refreshList(): Promise<void> {
		if (this.#listRefreshing) return;
		this.#listRefreshing = true;
		try {
			const listed = await this.outbox.list();
			const next = new Set<string>();
			for (const info of listed) {
				const { address } = info;
				if (!address.startsWith("agent:") && !address.startsWith("room:") && !address.startsWith("cloud:")) continue;
				const has = info.entries.some(
					(entry) =>
						isMessageEntry(entry) &&
						!this.#inFlight.has(entry.id) &&
						!isEmptyContent(entry.words, asMessageData(entry.data).images, asMessageData(entry.data).chips, asMessageData(entry.data).meta),
				);
				if (has) next.add(address);
			}
			let changed = next.size !== this.#listedHas.size;
			if (!changed) {
				for (const addr of next) if (!this.#listedHas.has(addr)) changed = true;
			}
			this.#listedHas.clear();
			for (const addr of next) this.#listedHas.add(addr);
			if (changed) this.#tell();
		} catch {
			// Best-effort sidebar badge refresh; open holders remain authoritative.
		} finally {
			this.#listRefreshing = false;
		}
	}

	#slot(address: string): HolderSlot {
		let slot = this.#holders.get(address);
		if (slot && slot.holder.ended.get() === undefined) return slot;
		if (slot) {
			slot.unsubEntries();
			slot.unsubPersisted();
			this.#holders.delete(address);
		}
		const holder = this.outbox.open(address);
		const onEntries = () => {
			if (address === ANSWERS_ADDRESS) this.answers.refresh(holder.entries.get());
			this.#settleClaimedPending(holder);
			this.#syncListed(address, holder);
			this.#tell();
		};
		const unsubEntries = holder.entries.subscribe(onEntries);
		const unsubPersisted = holder.persisted.subscribe(() => this.#tell());
		slot = { holder, unsubEntries, unsubPersisted, ready: false, writtenLocally: false };
		this.#holders.set(address, slot);
		const captured = slot;
		void holder.ready.then(() => {
			captured.ready = true;
			if (address === ANSWERS_ADDRESS) this.answers.refresh(holder.entries.get());
			this.#settleClaimedPending(holder);
			this.#syncListed(address, holder);
			this.#tell();
		});
		return slot;
	}

	/**
	 * Any `pending` message entry claimed from a closed/reloaded page (not in `#inFlight`) is returned
	 * to the composer (`pending -> returned`, keeping its id so retrying sends the exact same id).
	 */
	#settleClaimedPending(holder: Holder): void {
		if (holder.ended.get() !== undefined) return;
		const orphaned: string[] = [];
		for (const entry of holder.entries.get()) {
			if (isMessageEntry(entry) && entry.state === "pending" && entry.holder === holder.id && !this.#inFlight.has(entry.id)) {
				orphaned.push(entry.id);
			}
		}
		if (orphaned.length > 0) {
			void holder.giveBack(orphaned, "not answered before the page closed").catch(() => {});
		}
	}

	#syncListed(address: string, holder: Holder): void {
		const entries = this.#shownEntries(holder);
		if (entries.length > 0) this.#listedHas.add(address);
		else this.#listedHas.delete(address);
	}

	#shownEntries(holder: Holder): Entry<MessageEntryData>[] {
		const returned: Entry<MessageEntryData>[] = [];
		const open: Entry<MessageEntryData>[] = [];
		for (const entry of holder.entries.get()) {
			if (!isMessageEntry(entry) || this.#inFlight.has(entry.id)) continue;
			const data = asMessageData(entry.data);
			if (isEmptyContent(entry.words, data.images, data.chips, data.meta)) continue;
			if (entry.state === "returned") returned.push({ ...entry, data });
			else if (entry.state === "open" && entry.holder === holder.id) open.push({ ...entry, data });
			else if (entry.state === "pending" && entry.holder === holder.id) returned.push({ ...entry, data });
		}
		return [...returned, ...open];
	}

	#view(address: string): View {
		const slot = this.#holders.get(address);
		if (!slot) return NOTHING;
		const raw = slot.holder.entries.get();
		if (slot.cachedView && slot.cachedEntries === raw && slot.cachedInFlightSeq === this.#inFlightSeq) {
			return slot.cachedView;
		}
		const all = this.#shownEntries(slot.holder);
		// A page that closes returns what was being written, too. It was never sent, so it still comes first.
		const one = showsOneAtATime(address)
			? (all.find((entry) => entry.state === "open") ?? all.find((entry) => entry.data.sentAt === undefined) ?? all[0])
			: undefined;
		const entries = one ? [one] : all;
		if (entries.length === 0) {
			slot.cachedEntries = raw;
			slot.cachedInFlightSeq = this.#inFlightSeq;
			slot.cachedView = NOTHING;
			return NOTHING;
		}
		const back = new Set<string>();
		const seenIds = new Set<string>();
		const texts: string[] = [];
		const images: AgentImage[] = [];
		const chips: SurfaceContextChip[] = [];
		let meta: ThreadDraftMeta | undefined;
		const documents = new Set<string>();
		for (const entry of entries) {
			seenIds.add(entry.id);
			if (entry.state === "returned" || entry.state === "pending") back.add(entry.id);
			if (entry.words.trim()) texts.push(entry.words);
			images.push(...entry.data.images);
			chips.push(...entry.data.chips);
			if (hasMeta(entry.data.meta)) meta = entry.data.meta;
			for (const id of entry.data.meta?.documents ?? []) documents.add(id);
		}
		// A message that came back and what was written meanwhile become one draft, which has the documents of both.
		if (documents.size > 0) meta = { ...meta, documents: [...documents] };
		const view: View = {
			text: texts.join("\n\n"),
			images,
			chips,
			...(meta ? { meta } : {}),
			back,
			seenIds,
			waiting: one && all.length > 1 ? new Set(all.filter((entry) => entry !== one).map((entry) => entry.id)) : NO_IDS,
		};
		slot.cachedEntries = raw;
		slot.cachedInFlightSeq = this.#inFlightSeq;
		slot.cachedView = view;
		return view;
	}

	has(place: DraftPlace): boolean {
		const address = placeAddress(place);
		const slot = this.#holders.get(address);
		if (slot && (slot.ready || slot.writtenLocally)) {
			return this.#shownEntries(slot.holder).length > 0;
		}
		return this.#listedHas.has(address) || (slot ? this.#shownEntries(slot.holder).length > 0 : false);
	}

	chips(place: DraftPlace): readonly SurfaceContextChip[] {
		const address = placeAddress(place);
		this.#slot(address);
		return this.#view(address).chips;
	}

	/** Ids of the messages that come back only when the one that is shown is sent or cleared. */
	waiting(place: DraftPlace): ReadonlySet<string> {
		return this.#view(placeAddress(place)).waiting;
	}

	/** Non-zero while an unopened conversation's holder is still loading its persisted draft + images from storage. */
	loading(place: DraftPlace): number {
		const address = placeAddress(place);
		const slot = this.#slot(address);
		return !slot.ready && !slot.writtenLocally ? 1 : 0;
	}

	/** True when `place` has an unsent draft that device storage could not persist (Case D15). */
	isPlaceUnkept(place: DraftPlace): boolean {
		const slot = this.#holders.get(placeAddress(place));
		return Boolean(slot && !slot.holder.persisted.get() && this.#shownEntries(slot.holder).length > 0);
	}

	/** True when the entry holding `data` has not been persisted to device storage (e.g. quota exceeded or closed storage). */
	isUnkept({ data }: { data: string }): boolean {
		for (const slot of this.#holders.values()) {
			if (slot.holder.persisted.get()) continue;
			for (const entry of slot.holder.entries.get()) {
				if (!isMessageEntry(entry)) continue;
				const parsed = asMessageData(entry.data);
				if (parsed.images.some((img) => img.data === data) || parsed.chips.some((chip) => chip.image?.data === data)) {
					return true;
				}
			}
		}
		return false;
	}

	#openEntriesOf(holder: Holder): Entry<MessageEntryData>[] {
		return (
			holder.entries
				.get()
				.filter((item): item is Entry<MessageEntryData> => isMessageEntry(item) && item.state === "open" && item.holder === holder.id)
				// A retry is open until the device has it. What is typed meanwhile is another message.
				.filter((item) => !(showsOneAtATime(holder.address) && this.#inFlight.has(item.id)))
				.map((item) => ({ ...item, data: asMessageData(item.data) }))
		);
	}

	#openEntryOf(holder: Holder): Entry<MessageEntryData> | undefined {
		return this.#openEntriesOf(holder)[0];
	}

	#putDraft(
		slot: HolderSlot,
		next: { text: string; images: readonly AgentImage[]; chips: readonly SurfaceContextChip[]; meta?: ThreadDraftMeta },
		absorbedIds: ReadonlySet<string>,
	): void {
		const { holder } = slot;
		slot.writtenLocally = true;
		const openEntries = this.#openEntriesOf(holder);
		const existingOpen = openEntries[0];
		const absorbedEntries = holder.entries.get().filter((e) => absorbedIds.has(e.id));
		const meta = cleanMeta(next.meta);

		if (isEmptyContent(next.text, next.images, next.chips, meta)) {
			for (const item of openEntries) void holder.letGo([item.id], { because: "cancelled" }).catch(() => {});
			for (const item of absorbedEntries) {
				if (item.state === "returned") void holder.claimReturned(item.id, "removed").catch(() => {});
				else if (item.state === "open" && item.holder === holder.id) void holder.letGo([item.id], { because: "cancelled" }).catch(() => {});
			}
			this.#syncListed(holder.address, holder);
			this.#tell();
			return;
		}

		// Preserve an existing open entry's id when only editing open content; mint a fresh id when absorbing returned entries
		// whose content changed (Rule 1: once an entry may have been sent, changed content gets a new id).
		const newId = existingOpen && absorbedEntries.length === 0 ? existingOpen.id : newEntryId("msg");
		const removeIds = new Set<string>();
		const remove: { id: string; into: string }[] = [];
		for (const item of [...absorbedEntries, ...openEntries]) {
			if (item.id === newId || removeIds.has(item.id)) continue;
			removeIds.add(item.id);
			remove.push({ id: item.id, into: newId });
		}
		const data: MessageEntryData = {
			images: [...next.images],
			chips: [...next.chips],
			...(meta ? { meta } : {}),
		};
		void holder
			.write({
				put: [{ id: newId, kind: "message", state: "open", words: next.text, data }],
				...(remove.length > 0 ? { remove } : {}),
			})
			.catch(() => {});
		this.#syncListed(holder.address, holder);
		this.#tell();
	}

	field(place: DraftPlace): MessageField {
		const address = placeAddress(place);
		this.#slot(address);
		let base = this.#view(address);
		let own: { text: string; images: readonly AgentImage[]; meta?: ThreadDraftMeta } = base;
		let changing = false;

		const runChange = (work: () => void) => {
			changing = true;
			try {
				work();
			} finally {
				changing = false;
			}
		};

		const field: MessageField = {
			read: () => {
				this.#slot(address);
				base = this.#view(address);
				own = base;
				return base;
			},
			late: () => {
				if (changing) return [];
				const slot = this.#holders.get(address);
				if (!slot) return [];
				const entries = this.#shownEntries(slot.holder);
				const arrived: AgentImage[] = [];
				const nextSeen = new Set(base.seenIds);
				for (const entry of entries) {
					if (nextSeen.has(entry.id)) continue;
					nextSeen.add(entry.id);
					arrived.push(...entry.data.images);
				}
				if (arrived.length > 0) {
					base = { ...base, images: [...arrived, ...base.images], seenIds: nextSeen };
					own = { ...own, images: [...arrived, ...own.images] };
				}
				return arrived;
			},
			changed: () => {
				if (changing) return false;
				const now = this.#view(address);
				return now.text !== base.text || !sameImages(now.images, base.images) || !sameMeta(now.meta, base.meta);
			},
			write: (text, images, meta) => {
				const resolvedMeta = meta !== undefined ? cleanMeta(meta) : own.meta;
				if (text === own.text && sameImages(images, own.images) && sameMeta(resolvedMeta, own.meta)) return;
				const slot = this.#slot(address);
				const holder = slot.holder;
				const shownReturned = holder.entries.get().filter((item) => isMessageEntry(item) && base.back.has(item.id));
				const existingOpen = this.#openEntryOf(holder);
				const chips = [
					...shownReturned.flatMap((item) => asMessageData(item.data).chips),
					...(existingOpen ? existingOpen.data.chips : []),
				];
				runChange(() => {
					this.#putDraft(slot, { text, images, chips, ...(resolvedMeta ? { meta: resolvedMeta } : {}) }, base.back);
				});
				own = { text, images, ...(resolvedMeta ? { meta: resolvedMeta } : {}) };
				base = {
					...NOTHING,
					text: text.trim() ? text : "",
					images,
					chips,
					...(resolvedMeta ? { meta: resolvedMeta } : {}),
					seenIds: new Set(slot.holder.entries.get().map((e) => e.id)),
				};
			},
			writeMeta: (meta) => {
				const resolvedMeta = cleanMeta(meta);
				if (sameMeta(resolvedMeta, own.meta)) return;
				const slot = this.#slot(address);
				const existingOpen = this.#openEntryOf(slot.holder);
				const shownReturned = slot.holder.entries.get().filter((item) => isMessageEntry(item) && base.back.has(item.id));
				const chips = [
					...shownReturned.flatMap((item) => asMessageData(item.data).chips),
					...(existingOpen ? existingOpen.data.chips : []),
				];
				// Its listeners read the field, which takes in what came back meanwhile, though nobody was shown it.
				const shown = base;
				const { text, images } = own;
				runChange(() => {
					this.#putDraft(slot, { text, images, chips, ...(resolvedMeta ? { meta: resolvedMeta } : {}) }, shown.back);
				});
				own = { text, images, ...(resolvedMeta ? { meta: resolvedMeta } : {}) };
				base = {
					...shown,
					...(resolvedMeta ? { meta: resolvedMeta } : { meta: undefined }),
					back: new Set(),
				};
			},
			send: (text, images, sentChipIds, options = {}) => {
				const slot = this.#slot(address);
				const holder = slot.holder;
				slot.writtenLocally = true;
				const sentAt = Date.now();
				const meta = cleanMeta(options.meta ?? own.meta);

				const shownReturned = holder.entries
					.get()
					.filter((item): item is Entry<MessageEntryData> => isMessageEntry(item) && base.back.has(item.id))
					.map((item) => ({ ...item, data: asMessageData(item.data) }));
				const existingOpen = this.#openEntryOf(holder);
				const allChips = [...shownReturned.flatMap((item) => item.data.chips), ...(existingOpen ? existingOpen.data.chips : [])];
				const sentChips = allChips.filter((chip) => sentChipIds.has(chip.id));
				const remainingChips = allChips.filter((chip) => !sentChipIds.has(chip.id));

				// Reuse an existing id when sending an open draft, OR when retrying a single unchanged returned message
				// (Rule 1: one id from first key to confirmation; unchanged retry keeps its id across reload/failure).
				const singleUnchangedReturned =
					shownReturned.length === 1 &&
					!existingOpen &&
					shownReturned[0]!.state === "returned" &&
					shownReturned[0]!.words === text &&
					sameImages(shownReturned[0]!.data.images, images) &&
					sameDocuments(shownReturned[0]!.data.meta, meta)
						? shownReturned[0]!
						: undefined;

				const pendingId = singleUnchangedReturned
					? singleUnchangedReturned.id
					: existingOpen && shownReturned.length === 0
						? existingOpen.id
						: newEntryId("msg");

				const pendingData: MessageEntryData = {
					images: [...images],
					chips: sentChips,
					...(meta ? { meta } : {}),
					sentAt,
					...(options.idempotent !== undefined ? { idempotent: options.idempotent } : {}),
				};

				let settled: "taken" | "failed" | undefined;
				this.#inFlight.add(pendingId);
				this.#inFlightSeq++;
				runChange(() => {
					if (singleUnchangedReturned) {
						// Rule 3 & 4: claim the returned entry with CAS first (`returned -> open`), then promote `open -> pending`.
						void holder
							.claimReturned(pendingId, {
								state: "open",
								kind: "message",
								words: text,
								data: pendingData,
								prior: {
									words: singleUnchangedReturned.words,
									data: singleUnchangedReturned.data,
									...(singleUnchangedReturned.reason !== undefined ? { reason: singleUnchangedReturned.reason } : {}),
									at: singleUnchangedReturned.at,
								},
							})
							.then((won) => {
								if (!won || settled) return;
								return holder.write({
									put: [{ id: pendingId, kind: "message", state: "pending", pendingAt: sentAt, words: text, data: pendingData }],
								});
							})
							.catch(() => {});
					} else {
						const remove = [
							...shownReturned.filter((item) => item.id !== pendingId).map((item) => ({ id: item.id, into: pendingId })),
							...(existingOpen && existingOpen.id !== pendingId ? [{ id: existingOpen.id, into: pendingId }] : []),
						];
						void holder
							.write({
								put: [{ id: pendingId, kind: "message", state: "pending", pendingAt: sentAt, words: text, data: pendingData }],
								...(remove.length > 0 ? { remove } : {}),
							})
							.catch(() => {});
					}
					if (remainingChips.length > 0) {
						void holder
							.write({
								put: [
									{
										id: newEntryId("msg"),
										kind: "message",
										state: "open",
										words: "",
										data: { images: [], chips: remainingChips } satisfies MessageEntryData,
									},
								],
							})
							.catch(() => {});
					}
					this.#syncListed(address, holder);
					this.#tell();
				});

				own = { text: "", images: [] };
				base = { ...NOTHING, chips: remainingChips, seenIds: new Set(holder.entries.get().map((e) => e.id)) };

				return {
					id: pendingId,
					sentAt,
					taken: () => {
						settled = "taken";
						const liveHolder = this.#slot(address).holder;
						const current = liveHolder.get(pendingId);
						let gone: Promise<unknown> = Promise.resolve();
						if (current?.state === "pending" && current.holder === liveHolder.id) {
							gone = liveHolder.letGo([pendingId], { because: "kept by the server" });
						} else if (current?.state === "open" && current.holder === liveHolder.id) {
							gone = liveHolder.letGo([pendingId], { because: "cancelled" });
						} else if (current?.state === "returned") {
							gone = liveHolder.claimReturned(pendingId, "removed");
						}
						// Hidden until it is gone. The device tells of its change before the entry is away, and the field would show it again.
						const forgetIt = () => {
							this.#inFlight.delete(pendingId);
							this.#inFlightSeq++;
						};
						void gone.then(forgetIt, forgetIt);
						this.#syncListed(address, liveHolder);
						this.#tell();
					},
					failed: (to = place, reason = "not sent") => {
						settled = "failed";
						this.#inFlight.delete(pendingId);
						this.#inFlightSeq++;
						const sourceHolder = this.#slot(address).holder;
						const current = sourceHolder.get(pendingId);
						if (!current) return;
						const targetAddress = placeAddress(to);
						if (targetAddress === address) {
							const unsettled = current.state === "pending" || (current.state === "open" && showsOneAtATime(address));
							if (unsettled && current.holder === sourceHolder.id) {
								void sourceHolder.giveBack([pendingId], reason).catch(() => {});
							}
							this.#syncListed(address, sourceHolder);
							this.#tell();
							return;
						}
						// Moved to a newly started agent or cloud conversation: put returned entry at target, remove from source.
						const targetSlot = this.#slot(targetAddress);
						targetSlot.writtenLocally = true;
						void targetSlot.holder
							.write({
								put: [
									{
										id: newEntryId("msg"),
										kind: "message",
										state: "returned",
										words: current.words,
										data: current.data,
										reason,
									},
								],
							})
							.catch(() => {});
						if (current.state === "pending" && current.holder === sourceHolder.id) {
							void sourceHolder.letGo([pendingId], { because: "discarded" }).catch(() => {});
						} else if (current.state === "open" && current.holder === sourceHolder.id) {
							void sourceHolder.letGo([pendingId], { because: "cancelled" }).catch(() => {});
						} else if (current.state === "returned") {
							void sourceHolder.claimReturned(pendingId, "removed").catch(() => {});
						}
						this.#syncListed(address, sourceHolder);
						this.#syncListed(targetAddress, targetSlot.holder);
						this.#tell();
					},
				};
			},
		};
		return field;
	}

	/** Adds pictures to a draft that no composer shows any more. */
	attach(place: DraftPlace, images: readonly AgentImage[]): void {
		if (images.length === 0) return;
		const address = placeAddress(place);
		const slot = this.#slot(address);
		const open = this.#openEntryOf(slot.holder);
		this.#putDraft(
			slot,
			{
				text: open?.words ?? "",
				images: [...(open?.data.images ?? []), ...images],
				chips: open?.data.chips ?? [],
				...(open?.data.meta ? { meta: open.data.meta } : {}),
			},
			new Set(),
		);
	}

	/** Puts a chip into the draft, replacing one with the same id. The oldest go when there are more than `max`. */
	pinChip(place: DraftPlace, chip: SurfaceContextChip, max: number): void {
		const address = placeAddress(place);
		const slot = this.#slot(address);
		this.#changeChips(slot, (chips) => [...chips.filter(({ id }) => id !== chip.id), chip].slice(-max));
	}

	dropChips(place: DraftPlace, ids: ReadonlySet<string>): void {
		const address = placeAddress(place);
		const slot = this.#slot(address);
		this.#changeChips(slot, (chips) => chips.filter(({ id }) => !ids.has(id)));
	}

	#changeChips(slot: HolderSlot, change: (chips: readonly SurfaceContextChip[]) => SurfaceContextChip[]): void {
		const holder = slot.holder;
		const existingOpen = this.#openEntryOf(holder);
		const returned = holder.entries
			.get()
			.filter((item): item is Entry<MessageEntryData> => isMessageEntry(item) && item.state === "returned")
			.map((item) => ({ ...item, data: asMessageData(item.data) }));
		const currentChips = [...returned.flatMap((item) => item.data.chips), ...(existingOpen?.data.chips ?? [])];
		const nextChips = change(currentChips);
		if (currentChips.length === 0 && nextChips.length === 0) return;
		this.#putDraft(
			slot,
			{
				text: existingOpen?.words ?? "",
				images: existingOpen?.data.images ?? [],
				chips: nextChips,
				...(existingOpen?.data.meta ? { meta: existingOpen.data.meta } : {}),
			},
			new Set(),
		);
		// Also prune dropped chips from returned entries so they do not reappear.
		const keptIds = new Set(nextChips.map((chip) => chip.id));
		for (const item of returned) {
			const filtered = item.data.chips.filter((chip) => keptIds.has(chip.id));
			if (filtered.length === item.data.chips.length) continue;
			const nextData: MessageEntryData = { ...item.data, chips: filtered };
			if (isEmptyContent(item.words, nextData.images, nextData.chips, nextData.meta)) {
				void holder.claimReturned(item.id, "removed").catch(() => {});
			} else {
				const replacementId = newEntryId("msg");
				void holder
					.write({
						put: [
							{
								id: replacementId,
								kind: "message",
								state: "returned",
								words: item.words,
								data: nextData,
								...(item.reason ? { reason: item.reason } : {}),
							},
						],
						remove: [{ id: item.id, into: replacementId }],
					})
					.catch(() => {});
			}
		}
	}

	/** An agent got another id, or was not started after all. */
	move(from: DraftPlace, to: DraftPlace): void {
		const fromAddr = placeAddress(from);
		const toAddr = placeAddress(to);
		if (fromAddr === toAddr) return;
		const fromSlot = this.#slot(fromAddr);
		const items = this.#shownEntries(fromSlot.holder);
		if (items.length === 0) return;
		const toSlot = this.#slot(toAddr);
		toSlot.writtenLocally = true;
		for (const item of items) {
			void toSlot.holder
				.write({
					put: [
						{
							id: newEntryId("msg"),
							kind: "message",
							state: "returned",
							words: item.words,
							data: item.data,
							reason: item.reason ?? "moved",
						},
					],
				})
				.catch(() => {});
		}
		this.forget(from);
	}

	/**
	 * What was written at `from` joins what `to` has; messages on their way stay where they are. An entry
	 * leaves `from` only once `to` has stored it, so that it is never in neither. It keeps its id: a message that may have
	 * reached the server already is still the same one when it is sent again.
	 */
	async takeOver(from: DraftPlace, to: DraftPlace): Promise<void> {
		const fromAddr = placeAddress(from);
		const toAddr = placeAddress(to);
		if (fromAddr === toAddr || this.#takingOver.has(fromAddr)) return;
		this.#takingOver.add(fromAddr);
		try {
			const source = this.#slot(fromAddr).holder;
			const targetSlot = this.#slot(toAddr);
			const target = targetSlot.holder;
			await Promise.all([source.ready, target.ready]);
			for (const item of this.#shownEntries(source)) {
				// A returned entry belongs to every window: only the one that claims it may move it.
				if (item.state === "returned") {
					const { id, kind, words, data, at, reason } = item;
					const prior = { words, data, at, ...(reason !== undefined ? { reason } : {}) };
					if (!(await source.claimReturned(id, { state: "open", kind, words, data, prior }))) continue;
				}
				const own = source.get(item.id);
				if (own?.state !== "open") continue;
				// It is there already when the page closed between the two steps.
				if (!target.get(own.id)) {
					targetSlot.writtenLocally = true;
					const moved = { id: own.id, kind: own.kind, words: own.words, data: own.data, reason: "moved" };
					await target.write({ put: [{ ...moved, state: "returned" }] }).catch(() => {});
				}
				if (!(await isStored(target))) return;
				if (source.get(own.id) === own) await source.letGo([own.id], { because: "cancelled" }).catch(() => {});
			}
		} finally {
			this.#takingOver.delete(fromAddr);
			this.#tell();
		}
	}

	/** The agent, room, or conversation is deleted: remove all entries for its address. */
	forget(place: DraftPlace): void {
		const address = placeAddress(place);
		const slot = this.#holders.get(address);
		if (slot) {
			for (const entry of slot.holder.entries.get()) {
				this.#inFlight.delete(entry.id);
			}
		}
		this.#listedHas.delete(address);
		void this.outbox.removeAll(address).catch(() => {});
		this.#tell();
	}
}

/** Drafts that live as long as the page (in-memory `@pika/outbox`, no `beforeunload` leak). */
export function createMemoryMessageDrafts(): MessageDrafts {
	return new MessageDrafts(new Outbox(createMemoryDevice(), { openThrottleMs: 0, beforeUnload: false }));
}

/** Null where a composer stands outside of the workspace, as in previews: it keeps nothing. */
export const MessageDraftsContext = createContext<MessageDrafts | null>(null);
export const useMessageDrafts = (): MessageDrafts | null => useContext(MessageDraftsContext);

const noSubscription = () => () => {};
/** Whether something is written for the conversation and not sent. */
export function useHasDraft(node: string, conversation: string): boolean {
	const drafts = useMessageDrafts();
	return useSyncExternalStore(drafts?.subscribe ?? noSubscription, () => drafts?.has({ node, conversation }) ?? false);
}

/** Somebody writes in the field, or in a part of it: nothing changes there now. Of all windows only one has the keyboard. */
export const isWriting = (field: Element | null): boolean =>
	field !== null && document.hasFocus() && field.contains(document.activeElement);
