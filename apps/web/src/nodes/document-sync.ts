/**
 * File tabs that the document editor has opened: they save on a pause, and what others write to the file is merged into
 * the buffer. For one file everything runs in turn, one read or write at a time, so that no answer meets a buffer that
 * another one has changed since. `EditorStore` owns the tabs; this class only decides what happens to them.
 */
import { applyChanges, conflictsIn, holds, hunks, letterHunks, merge, pick } from "@pika/docs-text/merge";
import { NodeRequestError } from "./channel";
import type { Stat } from "./contract";
import { afterOtherEdit, afterOwnEdit, type Mark, spliceRaw, toLf } from "./document-text";
import { type FileTab, isDirty, type SaveResult, splitLeadingBom, synthesizeDiskText, type TabBody } from "./editor";
import { dirName, type NodeFiles, READ_LIMIT_LABEL } from "./files";
import type { KeptText, KeptTexts } from "./kept-text";

/** Saves this long after the last edit. */
export const SAVE_PAUSE_MS = 1_000;
/** Of somebody who types without a pause, nothing is older than this. */
export const SAVE_LATEST_MS = 5_000;
/** The first pause after a write that failed; each further one is twice as long, up to the longest. */
const RETRY_MS = 2_000;
const RETRY_LONGEST_MS = 60_000;
/** After a merge, or a write that met one, the owner has stopped typing already. */
const SAVE_SOON_MS = 150;
/** A program that rewrites a file in place empties it first, and git deletes it first: such a state is read again. */
const HALFWAY_MS = 150;
/** `git checkout` writes the files before it names the new branch. */
const CHECKOUT_MS = 400;
/** A composition longer than this gives time enough to switch the branch. */
const LONG_HOLD_MS = 5_000;
/** Somebody who begins to type begins on the branch that is there now. It is asked for no more often than this. */
const BRANCH_AGE_MS = 15_000;
/** Coalesces concurrent/burst `git.status` lookups for the same root across folder tabs without outliving `CHECKOUT_MS`. */
const BRANCH_CACHE_MS = 250;

export interface DocumentTab {
	/** What others changed since the file was opened, in offsets of the text with "\n" ends. */
	marks: readonly Mark[];
	/** Changes when the text became that of another branch: edits from before must not be undone into it. */
	generation: number;
	/**
	 * Counts what the owner chose in the bar or beside a change. The last one led from `between`, which has everything
	 * that others wrote, to `chosen`: only this part is a step of undo. Line ends are "\n". The text can have moved on
	 * since; `choiceAfter` tells.
	 */
	step: number;
	between?: string;
	chosen?: string;
	/** Where the text was typed: null outside a repository, "HEAD <commit>" without a branch, undefined while it is not known. */
	branch?: string | null;
	/** Why the file cannot be read any more. Nothing is saved over it. */
	unreadable?: string;
	/** Why this browser cannot keep text that is not saved. */
	unkept?: string;
	/** When the text was typed that was not saved then and is back in the file now. */
	restored?: number;
}

/**
 * `between` for a view that has followed up to the choice `step`, when the newest choice is the only one since and the
 * text is still what it led to: then the view can have it as a step of undo. Otherwise what the owner and others wrote
 * since cannot be told apart from it any more.
 */
export const choiceAfter = (step: number, document: DocumentTab, text: string): string | undefined =>
	document.step === step + 1 && document.chosen === text ? document.between : undefined;

type TextBody = Extract<TabBody, { kind: "text" }>;
type OpenTab = FileTab & { body: TextBody; document: DocumentTab };

/** Where unsaved text of the files of one node is kept. */
export interface Keeping {
	texts: KeptTexts;
	node: string;
	nodeName(): string | undefined;
}

export interface DocumentHost {
	readonly kept: Keeping | undefined;
	/** Case E14: owner chose "Use the file's", taking out their unsaved words; recorded as a `returned` outbox entry. */
	onTheirsChosen?: (path: string, words: string) => void;
	files(): NodeFiles | undefined;
	tab(key: string): FileTab | undefined;
	replace(key: string, change: Partial<FileTab>): void;
	/** Watches the file unless it is watched already. False when the node cannot. */
	watch(path: string): Promise<boolean>;
	saved(tab: FileTab, submitted: { text: string; hasLeadingBom: boolean; revision: number }, stat: Stat): void;
}

/** What a file has, or had. */
interface Content {
	text: string;
	hasLeadingBom: boolean;
}
type OnDisk = Content & { stat: Stat };
interface Sent extends Content {
	raw: string;
}
const rawOf = ({ text, hasLeadingBom }: Content): string => synthesizeDiskText(text, hasLeadingBom);
const savedOf = (body: TextBody): OnDisk => ({ text: body.saved, hasLeadingBom: body.savedHasLeadingBom, stat: body.stat });

/** For a text that the file never had, or nobody knows when: no file is as this says, so nothing is written over one. */
const NEVER_ON_DISK: Stat = { mtimeMs: -1, size: 0 };

type Times = Pick<Stat, "mtimeMs" | "ctimeMs">;
/** Whether nobody has written the file since, not even the same text. Without `ctimeMs` that cannot be told: a backup can have its old `mtimeMs`. */
const sameTimes = (a: Times | undefined, b: Times): boolean =>
	a !== undefined && a.mtimeMs === b.mtimeMs && a.ctimeMs !== undefined && a.ctimeMs === b.ctimeMs;

/**
 * Whether unsaved text may be merged into the file without a question. `mine` was typed on the content `base`, on
 * `branch`. `sent` went to the node and was not answered: where the file has it, it is saved; where the file is
 * untouched since `base`, it never arrived; and otherwise it may have been there and been taken out by others.
 */
function judge(
	mine: Content & { base: Content & { stat: Times | undefined }; branch: Branch; sent: Content | undefined },
	disk: OnDisk,
	branch: Branch,
): "same" | "branch" | "sent" | "landed" | "merge" {
	const now = rawOf(disk);
	if (now === rawOf(mine)) return "same";
	if (branch === undefined || branch !== mine.branch) return "branch";
	if (!mine.sent) return "merge";
	if (now === rawOf(mine.sent)) return "landed";
	return now === rawOf(mine.base) && sameTimes(mine.base.stat, disk.stat) ? "merge" : "sent";
}

/** Null outside a repository; "HEAD <commit>" without a branch, which no branch can be named; undefined when git does not tell. */
type Branch = string | null | undefined;

interface BufferState {
	text: string;
	hasLeadingBom: boolean;
	marks: readonly Mark[];
}
/** So many choices are remembered for restoring exact line ends, BOM, and marks on undo or redo. */
const PLAIN_CHOICES = 10;

export type UndoStep = "undo" | "redo";

/** What the owner chose, for one plain step of undo and redo. */
interface Choice {
	step: number;
	/** The buffer on both sides of the owner's part. What others wrote is in both. */
	before: BufferState;
	after: BufferState;
}

/** `text` in the places where both wrote, and what is common elsewhere. `whole`: the file as it is, not only where both wrote. */
function sidesOf(base: string, mine: string, disk: string, whole: boolean): { mine: string; theirs: string } {
	const parts = merge(base, mine, disk);
	return { mine: pick(parts, "mine"), theirs: whole ? disk : pick(parts, "theirs") };
}

interface Job {
	check: boolean;
	save: boolean;
	/** An input method composes: what is on the screen is not in the buffer yet. */
	held: boolean;
	running: Promise<void>;
	busy: boolean;
	/** A loop of an earlier connection stops at the next step. */
	epoch: number;
	timer?: ReturnType<typeof setTimeout>;
	/** When the first edit was made that no write has taken yet. */
	since?: number;
	/** Writes and reads that failed one after another, and when the next is tried. */
	failures: number;
	retry?: ReturnType<typeof setTimeout>;
	/** What was sent and not answered. When the disk has it, the answer was lost and not the text. */
	unanswered?: Sent;
	/** The same, from the moment before it is sent: it is stored first. */
	marked?: Sent;
	/** Time has passed in which nobody looked, so the branch may be another one: it is asked for before the next write. */
	doubt?: boolean;
	heldSince?: number;
	/** The first question for the branch, and when it was asked the last time. */
	learning?: Promise<void>;
	branchAt?: number;
	/** What the owner chose, newest first. */
	choices: Choice[];
	/** A write on its way, and how it ended: what the file is after it, or that it was not sent, not done, or not answered. */
	sending?: Promise<OnDisk | "unsent" | "refused" | "unknown">;
	/** The record that holds the unsaved text of this tab, and what it has now. */
	kept?: { id: string; record: KeptText | null };
	/** The text before and after unsaved text was brought back, for taking it out again. */
	brought?: { before: string; after: string };
	/** Somebody left unsaved text of this file behind: it is brought back once all of this tab is saved. */
	wanted?: boolean;
	left?: KeptText;
	/** Waits for a deleted file to come back. */
	stopDirectory?: () => void;
	/** Pending delayed branch check scheduled after adopting clean disk changes. */
	checkoutTimer?: ReturnType<typeof setTimeout>;
	/** Disk text captured when `checkoutTimer` was scheduled, so an interrupted check can be resumed. */
	checkoutText?: string;
	/** Watched externally (e.g. by a folder directory watch), so do not register per-file watches. */
	externalWatch?: boolean;
	/** Shared root directory for deduplicated `git.status` lookups across a folder. */
	branchRoot?: string;
	/** Set while the owner explicitly chose "Write it again" on a deleted file. */
	recreating?: boolean;
	/** Set when a deleted dirty file returned on disk and is waiting for the owner's decision. */
	returnedDeleted?: boolean;
	/** Set when the file disappeared because git switched to a branch without it. */
	deletedOnOtherBranch?: boolean;
	/** Pending delayed branch check after a deletion, in case git unlinked before updating HEAD. */
	deletedBranchTimer?: ReturnType<typeof setTimeout>;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface DocumentOpenOptions {
	unsure?: boolean;
	externalWatch?: boolean;
	branchRoot?: string;
}

export class DocumentSync {
	#jobs = new Map<string, Job>();
	#branchCache = new WeakMap<NodeFiles, Map<string, { at: number; promise: Promise<Branch> }>>();
	#host: DocumentHost;

	constructor(host: DocumentHost) {
		this.#host = host;
	}

	/** From now on the tab saves by itself. Opening it again updates watch/root options without resetting state. `unsure`: nobody knows on which branch its edits were made. */
	open(key: string, options: boolean | DocumentOpenOptions = false): void {
		const unsure = typeof options === "boolean" ? options : Boolean(options.unsure);
		const externalWatch = typeof options === "boolean" ? false : Boolean(options.externalWatch);
		const branchRoot = typeof options === "boolean" ? undefined : options.branchRoot;
		const tab = this.#host.tab(key);
		if (tab?.body.kind !== "text") return;
		if (tab.document) {
			const job = this.#job(key);
			if (externalWatch) job.externalWatch = true;
			if (branchRoot !== undefined) job.branchRoot = branchRoot;
			return;
		}
		const job = this.#job(key);
		job.externalWatch = externalWatch;
		if (branchRoot !== undefined) job.branchRoot = branchRoot;
		this.#host.replace(key, { document: { marks: [], generation: 0, step: 0 } });
		if (unsure && isDirty(tab)) job.doubt = true;
		else job.learning = this.#learnBranch(key);
		// A change that was seen while the tab was code has not been merged.
		if (tab.disk) void this.check(key);
		if (isDirty(tab)) this.#schedule(key);
		this.bring(key);
	}

	setExternalWatch(key: string, externalWatch: boolean): void {
		const job = this.#jobs.get(key);
		if (job) job.externalWatch = externalWatch;
	}

	/** Waits until the unsaved text of a tab is kept on this device. */
	async stored(key: string): Promise<void> {
		const id = this.#jobs.get(key)?.kept?.id;
		if (id !== undefined) await this.#host.kept?.texts.flush(id);
	}

	/** The change of a tab that belongs to an edit of the owner, or to undo and redo; `step` is the choice that these move over. */
	edited(
		tab: FileTab,
		text: string,
		{
			undo,
			step,
			own = false,
			hasLeadingBom = tab.body.kind === "text" && tab.body.hasLeadingBom,
		}: { undo?: UndoStep; step?: number; own?: boolean; hasLeadingBom?: boolean } = {},
	): Partial<FileTab> {
		if (!tab.document || tab.body.kind !== "text") return {};
		const { body, disk, document } = tab;
		const job = this.#job(tab.key);
		this.#schedule(tab.key);
		if (!isDirty(tab)) void this.#refreshBranch(tab.key);
		const plain = toLf(text);
		const sides = ({ before, after }: Choice) => (undo === "undo" ? { from: after, to: before } : { from: before, to: after });
		/** From the very text on the other side; others may have written other line ends since. */
		const exact = (choice: Choice): boolean => {
			const { from, to } = sides(choice);
			return from.text === body.text && from.hasLeadingBom === body.hasLeadingBom && toLf(to.text) === plain;
		};
		// Monaco does not name the step. Nobody else has written since, or it would have none, so the words tell.
		const byWords = (choice: Choice): boolean => toLf(sides(choice).from.text) === toLf(body.text) && toLf(sides(choice).to.text) === plain;
		const choice = undo && job.choices.find((each) => (step === undefined ? byWords(each) : each.step === step));
		const known = choice && exact(choice) ? sides(choice).to : undefined;
		const next: TextBody = { ...body, text: known?.text ?? text, hasLeadingBom: known?.hasLeadingBom ?? hasLeadingBom };
		const marks = known?.marks ?? afterOwnEdit(document.marks, letterHunks(toLf(body.text), plain));
		const edited: DocumentTab = {
			...document,
			marks,
			...(own ? { step: document.step + 1, between: toLf(body.text), chosen: plain } : {}),
		};
		if (disk?.kind === "changed" && disk.text !== undefined && plain === toLf(disk.text)) {
			// The buffer is as the file: nothing is left to ask, and nothing to save.
			this.#answered(job, disk.why);
			job.returnedDeleted = false;
			job.deletedOnOtherBranch = false;
			clearTimeout(job.deletedBranchTimer);
			job.deletedBranchTimer = undefined;
			const same: TextBody = {
				...body,
				text: disk.text,
				saved: disk.text,
				stat: disk.stat,
				hasLeadingBom: disk.hasLeadingBom ?? false,
				savedHasLeadingBom: disk.hasLeadingBom ?? false,
			};
			return {
				body: same,
				document: disk.why === "branch" ? { ...edited, branch: disk.branch } : edited,
				disk: undefined,
				compare: false,
				...this.#nothingLeft(tab.key, same),
			};
		}
		return { body: next, document: edited, ...this.#nothingLeft(tab.key, next) };
	}

	/** Without anything to save, no write is left that could end the word of the one that failed. */
	#nothingLeft(key: string, body: TextBody): Partial<FileTab> {
		if (body.text !== body.saved || body.hasLeadingBom !== body.savedHasLeadingBom) return {};
		const job = this.#job(key);
		if (job.failures > 0) {
			this.#worked(job);
			// It may have been a read that failed.
			job.check = true;
			this.#schedule(key);
		}
		return { saveError: undefined };
	}

	/**
	 * Makes a change that the owner chose. `other` is the text on the other side of the owner's part: what others wrote is
	 * in both, so that undo and redo never touch it.
	 */
	#choose(
		{ key }: OpenTab,
		change: Partial<FileTab> & { body: TextBody; document: DocumentTab },
		other: string,
		otherMarks?: readonly Mark[],
	): void {
		const tab = this.#open(key);
		if (!tab) return;
		const { body, document } = change;
		const text = toLf(body.text);
		const step = text === other ? undefined : tab.document.step + 1;
		if (step !== undefined) {
			const job = this.#job(key);
			const marks = otherMarks ?? afterOwnEdit(document.marks, letterHunks(text, other));
			job.choices.unshift({
				step,
				before: { text: spliceRaw(body.text, other), hasLeadingBom: body.hasLeadingBom, marks },
				after: { text: body.text, hasLeadingBom: body.hasLeadingBom, marks: document.marks },
			});
			if (job.choices.length > PLAIN_CHOICES) job.choices.length = PLAIN_CHOICES;
		}
		this.#host.replace(key, {
			...change,
			...this.#nothingLeft(key, body),
			document: { ...document, ...(step === undefined ? {} : { step, between: other, chosen: text }) },
			mutationEpoch: tab.mutationEpoch + 1,
			localRevision: tab.localRevision + 1,
		});
	}

	/**
	 * The owner's answer in the bar: the file as it is, with the owner's words or without them. With `whole` these are all
	 * unsaved words, else only those in the places where both wrote.
	 */
	#decide(tab: OpenTab, disk: OnDisk, base: string, side: "mine" | "theirs", whole: boolean, document = tab.document): void {
		const { body } = tab;
		const mine = toLf(body.text);
		const sides = sidesOf(base, mine, toLf(disk.text), whole);
		const text = sides[side];
		// The marks of another branch say nothing here; and a deletion of the owner's words is not a change of others.
		const start = document.generation === tab.document.generation || side === "mine" ? document.marks : [];
		const withMine =
			document.generation !== tab.document.generation && side === "theirs"
				? []
				: afterOtherEdit(mine, start, hunks(mine, sides.mine), Date.now());
		const marks = side === "mine" ? withMine : withMine.length === 0 ? withMine : afterOwnEdit(withMine, letterHunks(sides.mine, text));
		const change = {
			body: {
				...body,
				text: spliceRaw(disk.text, text),
				saved: disk.text,
				stat: disk.stat,
				hasLeadingBom: side === "mine" && body.hasLeadingBom !== body.savedHasLeadingBom ? body.hasLeadingBom : disk.hasLeadingBom,
				savedHasLeadingBom: disk.hasLeadingBom,
			},
			// The owner has decided on text that came back, so nothing is left to say of it.
			document: { ...document, unreadable: undefined, restored: undefined, marks },
			disk: undefined,
			compare: false,
			saveError: undefined,
		};
		this.#choose(tab, change, side === "mine" ? sides.theirs : sides.mine, side === "theirs" ? withMine : undefined);
		if (side === "theirs" && sides.mine !== sides.theirs) {
			const takenOut = hunks(sides.theirs, sides.mine)
				.map((hunk) => hunk.insert.trim())
				.filter((chunk) => chunk.length > 0)
				.join("\n\n");
			if (takenOut) this.#host.onTheirsChosen?.(tab.path, takenOut);
		}
		this.#saveRest(tab.key);
	}

	/**
	 * The question is over. Only one with a `why` was asked after a look at the file that told what became of the sent
	 * words, or that asked about them. Undo asks without a look: what is on its way or not answered still counts then.
	 */
	#answered(job: Job, why: "branch" | "sent" | undefined): void {
		if (why === undefined) {
			job.check ||= job.unanswered !== undefined;
			return;
		}
		job.doubt = false;
		job.unanswered = undefined;
	}

	/** Compares the tab with the disk. */
	check(key: string): Promise<void> {
		this.#job(key).check = true;
		return this.#run(key);
	}

	/** Compares multiple tabs with the disk concurrently (sharing deduplicated `git.status` lookups). */
	async checkMany(keys: readonly string[]): Promise<void> {
		await Promise.allSettled(keys.map((key) => this.check(key)));
	}

	/**
	 * Immediately settles the live git branch on clean open tabs, bypassing any short branch cache and
	 * cancelling pending delayed checkout timers so an immediate Review decision never races with them.
	 */
	async syncBranches(keys: readonly string[]): Promise<void> {
		const files = this.#host.files();
		if (!files || keys.length === 0) return;
		const byRoot = this.#branchCache.get(files);
		const targets: { key: string; job: Job; epoch: number; path: string; root: string; pendingText: string | undefined }[] = [];
		for (const key of keys) {
			const tab = this.#open(key);
			if (!tab || isDirty(tab) || tab.disk) continue;
			const job = this.#job(key);
			const pendingText = job.checkoutTimer !== undefined ? job.checkoutText : undefined;
			if (job.checkoutTimer !== undefined) {
				clearTimeout(job.checkoutTimer);
				job.checkoutTimer = undefined;
				job.checkoutText = undefined;
			}
			const root = job.branchRoot ?? dirName(tab.path);
			byRoot?.delete(root);
			targets.push({ key, job, epoch: job.epoch, path: tab.path, root, pendingText });
		}
		if (targets.length === 0) return;
		await Promise.allSettled(
			targets.map(async ({ key, job, epoch, path, root, pendingText }) => {
				const restore = () => {
					if (pendingText !== undefined && job.epoch === epoch && job.checkoutTimer === undefined && this.#open(key)) {
						this.#scheduleCheckout(key, job, epoch, pendingText);
					}
				};
				const branch = await this.#branchOf(files, path, root);
				const tab = this.#open(key);
				if (branch === undefined || !tab || job.epoch !== epoch || isDirty(tab) || tab.disk) {
					restore();
					return;
				}
				if (tab.document.branch === branch) {
					restore();
					return;
				}
				this.#host.replace(key, {
					document: {
						...tab.document,
						...(pendingText !== undefined ? { marks: [], generation: tab.document.generation + 1 } : {}),
						branch,
					},
				});
			}),
		);
	}

	/** Writes what is not saved, without waiting for a pause. */
	composing(key: string): boolean {
		return this.#job(key).held;
	}

	async save(key: string): Promise<SaveResult> {
		const before = this.#host.tab(key);
		if (!before || !isDirty(before)) return "skipped";
		const job = this.#job(key);
		clearTimeout(job.timer);
		job.save = true;
		await this.#run(key);
		const tab = this.#host.tab(key);
		if (!tab) return "failed";
		if (tab.disk || tab.document?.unreadable) return "conflict";
		return isDirty(tab) ? "failed" : "saved";
	}

	/** While an input method composes, nothing is written and nothing from the disk comes in. */
	hold(key: string, on: boolean): void {
		const job = this.#job(key);
		if (job.held === on) return;
		job.held = on;
		if (on) job.heldSince = Date.now();
		else if (Date.now() - (job.heldSince ?? 0) > LONG_HOLD_MS) job.doubt = true;
		if (!on) void this.#run(key);
	}

	/** The owner's choice where both changed the same words. Everything else was merged already. */
	async settle(key: string, side: "mine" | "theirs"): Promise<SaveResult> {
		const tab = this.#open(key);
		if (!tab?.disk) return "skipped";
		const { disk, body } = tab;
		const job = this.#job(key);
		if (disk.kind === "deleted") {
			if (side === "theirs") return "skipped";
			job.doubt = false;
			job.returnedDeleted = false;
			job.deletedOnOtherBranch = false;
			clearTimeout(job.deletedBranchTimer);
			job.deletedBranchTimer = undefined;
			job.recreating = true;
			try {
				await this.#write(tab, job, job.epoch, true);
				// Refused when the file is there again: then the question is about what it has now.
				await this.#run(key);
			} finally {
				job.recreating = false;
			}
			return this.#host.tab(key)?.disk ? "conflict" : "saved";
		}
		if (disk.text === undefined || disk.stat === undefined) {
			await this.check(key);
			return "conflict";
		}
		const read: OnDisk = { text: disk.text, hasLeadingBom: disk.hasLeadingBom ?? false, stat: disk.stat };
		const why = disk.kind === "changed" ? disk.why : undefined;
		const { unanswered } = job;
		const wasReturnedDeleted = job.returnedDeleted;
		this.#answered(job, why);
		job.returnedDeleted = false;
		job.deletedOnOtherBranch = false;
		clearTimeout(job.deletedBranchTimer);
		job.deletedBranchTimer = undefined;
		// Sent words that are still in the file would be doubled by a merge from before them.
		const sent =
			why !== undefined && unanswered && holds(toLf(read.text), toLf(savedOf(body).text), toLf(unanswered.text)) ? unanswered : undefined;
		const base = toLf(sent?.text ?? body.saved);
		if (why === "branch") {
			const { branch } = disk as { branch?: string | null };
			// Undo of anything from before would bring text of the other branch.
			const document = { ...tab.document, branch, generation: tab.document.generation + 1 };
			if (side === "theirs") this.#decide(tab, read, base, side, true, document);
			else this.#moveTo(tab, read, base, document, unanswered, sent);
			if (branch === undefined) job.learning = this.#learnBranch(key);
		} else this.#decide(tab, read, base, side, why === "sent" || wasReturnedDeleted || toLf(read.text) === base);
		const result = await this.save(key);
		// Nothing may have been left to save, but more to bring back.
		void this.#run(key);
		return result;
	}

	/**
	 * The owner wants the unsaved words on the branch that is there now. They are merged into the file as any edit, so
	 * that nothing of it is lost; what cannot be merged is asked about as on one branch.
	 */
	#moveTo(tab: OpenTab, disk: OnDisk, base: string, document: DocumentTab, sent: Sent | undefined, landed: Sent | undefined): void {
		// The branch is settled: `null` on both sides leaves only the question of what became of the words that were sent.
		if (!landed && judge({ ...tab.body, base: savedOf(tab.body), branch: null, sent }, disk, null) === "sent") {
			this.#job(tab.key).unanswered = sent;
			return this.#ask({ ...tab, document }, disk, "sent");
		}
		if (conflictsIn(merge(base, toLf(tab.body.text), toLf(disk.text))) === 0) return this.#decide(tab, disk, base, "mine", true, document);
		// Words that are in the file already are no edit any more. -1: nobody knows when they came there.
		if (landed)
			this.#host.replace(tab.key, {
				body: { ...tab.body, saved: landed.text, savedHasLeadingBom: landed.hasLeadingBom, stat: NEVER_ON_DISK },
			});
		this.#ask({ ...tab, document }, disk);
	}

	keep(key: string, ids: readonly string[]): void {
		const tab = this.#open(key);
		if (tab) this.#host.replace(key, { document: { ...tab.document, marks: tab.document.marks.filter(({ id }) => !ids.includes(id)) } });
	}

	/** Puts back what stood there before. */
	undo(key: string, ids: readonly string[]): void {
		const tab = this.#open(key);
		if (!tab) return;
		const taken = tab.document.marks.filter(({ id }) => ids.includes(id));
		if (taken.length === 0) return;
		const changes = taken.map(({ from, to, old }) => ({ from, to, insert: old }));
		this.#choose(
			tab,
			{
				body: { ...tab.body, text: spliceRaw(tab.body.text, applyChanges(toLf(tab.body.text), changes)) },
				document: {
					...tab.document,
					marks: afterOwnEdit(
						tab.document.marks.filter((mark) => !taken.includes(mark)),
						changes,
					),
				},
			},
			toLf(tab.body.text),
			tab.document.marks,
		);
		this.#schedule(key, SAVE_SOON_MS);
	}

	/** The channel ended or a new one is there. Requests of the old one do not count any more. */
	connect(): Promise<unknown> {
		const connected = this.#host.files() !== undefined;
		const runs: Promise<void>[] = [];
		for (const [key, job] of this.#jobs) {
			job.epoch++;
			job.busy = false;
			job.stopDirectory = undefined;
			clearTimeout(job.checkoutTimer);
			job.checkoutTimer = undefined;
			job.checkoutText = undefined;
			clearTimeout(job.deletedBranchTimer);
			job.deletedBranchTimer = undefined;
			// What was really sent is in `unanswered`.
			job.marked = undefined;
			job.check = true;
			job.doubt = true;
			const tab = this.#host.tab(key);
			if (tab && isDirty(tab)) job.save = true;
			this.#worked(job);
			if (connected) runs.push(this.#run(key));
		}
		return Promise.allSettled(runs);
	}

	/** The tab goes. What it has and the file has not is written now, or else kept, in the record that this names. */
	forget(tab: FileTab): string | undefined {
		const job = this.#jobs.get(tab.key);
		if (!job) return undefined;
		job.epoch++;
		clearTimeout(job.timer);
		clearTimeout(job.retry);
		clearTimeout(job.checkoutTimer);
		job.checkoutText = undefined;
		clearTimeout(job.deletedBranchTimer);
		job.stopDirectory?.();
		this.#jobs.delete(tab.key);
		if (job.left) this.#host.kept?.texts.leave(job.left.id);
		void this.#finish(tab, job);
		return job.kept?.record ? job.kept.id : undefined;
	}

	dispose(): void {
		for (const key of [...this.#jobs.keys()]) {
			const tab = this.#host.tab(key);
			if (tab) this.forget(tab);
		}
	}

	async #finish(tab: FileTab, job: Job): Promise<void> {
		const { body } = tab;
		const texts = this.#host.kept?.texts;
		const { kept } = job;
		const outstanding = job.marked ?? job.unanswered;
		let written = !isDirty(tab) && (body.kind !== "text" || !outstanding || outstanding.raw === rawOf(body));
		if (!written && body.kind === "text" && tab.document && !tab.disk && !tab.document.unreadable && !job.doubt)
			written = await this.#writeLast(tab.path, body, job);
		if (!kept || !texts) return;
		if (written) texts.update(kept.id, null);
		texts.leave(kept.id);
	}

	/** Writes the last words of a tab that is closed. False when they are not known to be in the file. */
	async #writeLast(path: string, body: TextBody, { kept, sending, unanswered }: Job): Promise<boolean> {
		const files = this.#host.files();
		const texts = this.#host.kept?.texts;
		if (!files?.safeWrite) return false;
		// Without a write under way this runs on at once: the page may be going.
		const sent = sending ? await sending : unanswered ? "unknown" : "unsent";
		if (sent === "unknown") return false;
		if (sent === "refused") return body.text === body.saved && body.hasLeadingBom === body.savedHasLeadingBom;
		const base = sent === "unsent" ? savedOf(body) : sent;
		const data = rawOf(body);
		if (data === rawOf(base)) return true;
		const { hash, mtimeMs, ctimeMs, size } = base.stat;
		const record = kept?.record && {
			...kept.record,
			base: base.text,
			baseHasLeadingBom: base.hasLeadingBom,
			hash,
			baseStat: { mtimeMs, ctimeMs },
		};
		if (kept && record && texts) {
			// What cannot be marked any more is not sent: the record offers it later.
			if (!texts.update(kept.id, { ...record, sent: { text: body.text, hasLeadingBom: body.hasLeadingBom } })) return false;
			await texts.flush(kept.id);
		}
		try {
			await files.request("fs.write", { path, encoding: "utf8", data, expected: hash === undefined ? { mtimeMs, size } : { hash } });
			return true;
		} catch (error) {
			console.warn(`pika: ${path} was closed before its last words were saved`, error);
			if (kept && record && error instanceof NodeRequestError) texts?.update(kept.id, record);
			return false;
		}
	}

	/** Keeps on this device what the file does not have. To be called after every change of a tab. */
	changed(tab: FileTab): void {
		const keeping = this.#host.kept;
		const { body, document } = tab;
		const job = this.#jobs.get(tab.key);
		if (!keeping || !job || !document || body.kind !== "text") return;
		const sent = job.marked ?? job.unanswered;
		// As long as the answer is missing, the file may have words that the owner has deleted since.
		if (!isDirty(tab) && (!sent || sent.raw === rawOf(body))) {
			if (job.kept?.record) {
				job.kept.record = null;
				keeping.texts.update(job.kept.id, null);
			}
			return;
		}
		const last = job.kept?.record;
		const { mtimeMs, ctimeMs } = body.stat;
		if (
			last &&
			last.text === body.text &&
			last.base === body.saved &&
			last.hasLeadingBom === body.hasLeadingBom &&
			last.baseHasLeadingBom === body.savedHasLeadingBom &&
			last.hash === body.stat.hash &&
			last.baseStat?.mtimeMs === mtimeMs &&
			last.baseStat.ctimeMs === ctimeMs &&
			last.branch === document.branch &&
			last.sent?.text === sent?.text &&
			last.sent?.hasLeadingBom === sent?.hasLeadingBom
		)
			return;
		job.kept ??= { id: keeping.texts.begin(this.#teller(tab.key)), record: null };
		const nodeName = keeping.nodeName();
		job.kept.record = {
			id: job.kept.id,
			node: keeping.node,
			...(nodeName === undefined ? {} : { nodeName }),
			path: tab.path,
			realPath: tab.realPath ?? tab.path,
			text: body.text,
			base: body.saved,
			hasLeadingBom: body.hasLeadingBom,
			baseHasLeadingBom: body.savedHasLeadingBom,
			...(body.stat.hash === undefined ? {} : { hash: body.stat.hash }),
			baseStat: { mtimeMs, ...(ctimeMs === undefined ? {} : { ctimeMs }) },
			...(sent ? { sent: { text: sent.text, hasLeadingBom: sent.hasLeadingBom } } : {}),
			...(document.branch === undefined ? {} : { branch: document.branch }),
			at: Date.now(),
		};
		keeping.texts.update(job.kept.id, job.kept.record);
	}

	#teller(key: string) {
		return (unkept: string | undefined): void => {
			const tab = this.#open(key);
			if (tab && tab.document.unkept !== unkept) this.#host.replace(key, { document: { ...tab.document, unkept } });
		};
	}

	/** Unsaved text of this file was left behind, by a page that went or a tab that was closed. */
	bring(key: string): void {
		const job = this.#job(key);
		job.wanted = true;
		void this.#run(key);
	}

	/** Brings the text back as an edit that was made from the file as it was then, and is made now. */
	async #bring(key: string, job: Job, epoch: number): Promise<void> {
		const keeping = this.#host.kept;
		const files = this.#host.files();
		const before = this.#open(key);
		job.wanted = false;
		if (!keeping || !files || !before) return;
		if (!job.left) {
			const left = await keeping.texts
				.claim(keeping.node, before.path, before.realPath ?? before.path, this.#teller(key))
				.catch((error) => {
					console.warn(`pika: unsaved text of ${before.path} could not be read`, error);
					return undefined;
				});
			if (!left) return;
			// The tab was closed meanwhile.
			if (this.#jobs.get(key) !== job) return keeping.texts.leave(left.id);
			job.left = left;
		}
		job.wanted = true;
		const { left } = job;
		const branch = await this.#branchOf(files, before.path, job.branchRoot);
		const tab = this.#open(key);
		// It waits for the next time that everything here is saved.
		if (!tab || job.epoch !== epoch || job.held || job.check || isDirty(tab) || tab.disk) return;
		job.left = undefined;
		job.wanted = keeping.texts.hasLeft(keeping.node, tab.path, tab.realPath ?? tab.path);
		if (job.kept) keeping.texts.leave(job.kept.id);
		job.kept = { id: left.id, record: left };
		const { body } = tab;
		const disk = savedOf(body);
		const base = { text: left.base, hasLeadingBom: left.baseHasLeadingBom, stat: left.baseStat };
		const verdict = judge({ ...left, base, branch: left.branch, sent: left.sent }, disk, branch);
		// All of it is in the file, or it only took out words that were sent, in a file that others have changed since.
		if (verdict === "same" || (rawOf(left) === rawOf(base) && (!left.sent || rawOf(left.sent) !== rawOf(disk)))) return this.changed(tab);
		const from = verdict === "landed" ? disk : base;
		const parts = merge(toLf(from.text), toLf(left.text), toLf(disk.text));
		if (verdict === "branch" || verdict === "sent" || conflictsIn(parts) > 0) {
			if (left.sent) job.unanswered = { ...left.sent, raw: rawOf(left.sent) };
			if (verdict === "branch") job.doubt = true;
			this.#host.replace(key, {
				body: {
					...body,
					text: left.text,
					saved: left.base,
					hasLeadingBom: left.hasLeadingBom,
					savedHasLeadingBom: left.baseHasLeadingBom,
					// -1: nobody knows when the file was as the text was typed on it.
					stat: { ...NEVER_ON_DISK, ...left.baseStat, ...(left.hash === undefined ? {} : { hash: left.hash }) },
				},
				document: { ...tab.document, marks: [], restored: left.at, branch: left.branch },
				mutationEpoch: tab.mutationEpoch + 1,
				localRevision: tab.localRevision + 1,
			});
			this.#ask(this.#open(key)!, disk, verdict === "branch" || verdict === "sent" ? verdict : undefined, branch);
			return;
		}
		const text = pick(parts, "mine");
		const hasLeadingBom = left.hasLeadingBom === from.hasLeadingBom ? disk.hasLeadingBom : left.hasLeadingBom;
		if (text === toLf(disk.text) && hasLeadingBom === disk.hasLeadingBom) return this.changed(tab);
		job.brought = { before: toLf(body.text), after: text };
		this.#choose(
			tab,
			{
				body: { ...body, text: spliceRaw(disk.text, text), hasLeadingBom },
				document: { ...tab.document, marks: afterOwnEdit(tab.document.marks, letterHunks(toLf(body.text), text)), restored: left.at },
			},
			toLf(body.text),
			tab.document.marks,
		);
		this.#saveRest(key);
	}

	/** Takes text out again that was brought back, and leaves what was written since. */
	takeOut(key: string): void {
		const tab = this.#open(key);
		const job = this.#jobs.get(key);
		if (!tab || !job?.brought) return;
		const { before, after } = job.brought;
		job.brought = undefined;
		const now = toLf(tab.body.text);
		const text = pick(merge(after, now, before), "mine");
		this.#choose(
			tab,
			{
				body: { ...tab.body, text: spliceRaw(tab.body.text, text) },
				document: { ...tab.document, marks: afterOwnEdit(tab.document.marks, letterHunks(now, text)), restored: undefined },
			},
			now,
			tab.document.marks,
		);
		this.#saveRest(key);
	}

	/** The owner gives up what is not saved. */
	discard(key: string): void {
		const tab = this.#open(key);
		if (!tab) return;
		const job = this.#job(key);
		job.marked = undefined;
		job.unanswered = undefined;
		job.returnedDeleted = false;
		job.deletedOnOtherBranch = false;
		clearTimeout(job.deletedBranchTimer);
		job.deletedBranchTimer = undefined;
		const { body } = tab;
		this.#host.replace(key, {
			body: { ...body, text: body.saved, hasLeadingBom: body.savedHasLeadingBom },
			disk: undefined,
			compare: false,
		});
	}

	#job(key: string): Job {
		let job = this.#jobs.get(key);
		if (!job) {
			job = { check: false, save: false, held: false, running: Promise.resolve(), busy: false, epoch: 0, failures: 0, choices: [] };
			this.#jobs.set(key, job);
		}
		return job;
	}

	#open(key: string): OpenTab | undefined {
		const tab = this.#host.tab(key);
		return tab?.document && tab.body.kind === "text" ? (tab as OpenTab) : undefined;
	}

	#schedule(key: string, ms = SAVE_PAUSE_MS): void {
		const job = this.#job(key);
		clearTimeout(job.timer);
		job.since ??= Date.now();
		job.timer = setTimeout(
			() => {
				job.save = true;
				void this.#run(key);
			},
			Math.min(ms, Math.max(0, job.since + SAVE_LATEST_MS - Date.now())),
		);
	}

	/** The disk may be full now and not later. The owner sees that it is not saved until a write succeeds. */
	#failed(key: string, job: Job, reading = false): void {
		clearTimeout(job.retry);
		job.retry = setTimeout(
			() => {
				if (reading) job.check = true;
				job.save = true;
				void this.#run(key);
			},
			Math.min(RETRY_MS * 2 ** job.failures, RETRY_LONGEST_MS),
		);
		job.failures++;
		job.doubt = true;
	}

	#worked(job: Job): void {
		clearTimeout(job.retry);
		job.failures = 0;
	}

	#run(key: string): Promise<void> {
		const job = this.#job(key);
		if (!job.busy) job.running = this.#loop(key, job, job.epoch);
		return job.running;
	}

	async #loop(key: string, job: Job, epoch: number): Promise<void> {
		job.busy = true;
		let looked = false;
		try {
			for (;;) {
				const tab = this.#open(key);
				if (!tab || job.epoch !== epoch || job.held || !this.#host.files()) return;
				if (job.check) {
					job.check = false;
					await this.#check(tab, job, epoch);
				} else if (job.save) {
					if (isDirty(tab) && !tab.disk && !tab.document.unreadable && (job.doubt || job.unanswered)) {
						// First what became of the file and the branch. A look that failed is made again after a pause.
						if (looked) return;
						looked = true;
						job.check = true;
						continue;
					}
					job.save = false;
					job.since = undefined;
					looked = false;
					if (isDirty(tab) && !tab.disk && !tab.document.unreadable) await this.#write(tab, job, epoch);
				} else if (job.wanted && !isDirty(tab) && !tab.disk && !tab.document.unreadable) {
					await this.#bring(key, job, epoch);
					// Something came in between; what ends that runs this again.
					if (job.left && !job.check && !job.save) return;
				} else return;
			}
		} finally {
			if (job.epoch === epoch) job.busy = false;
		}
	}

	async #write({ key, path, body, localRevision }: OpenTab, job: Job, epoch: number, anew = false): Promise<void> {
		const files = this.#host.files();
		if (!files) return;
		const submitted = { text: body.text, hasLeadingBom: body.hasLeadingBom, revision: localRevision };
		const sent: Sent = { raw: rawOf(submitted), text: submitted.text, hasLeadingBom: submitted.hasLeadingBom };
		job.marked = sent;
		this.#host.replace(key, { saving: true });
		const { hash, mtimeMs, size } = body.stat;
		const expected = anew ? { absent: true as const } : hash === undefined ? { mtimeMs, size } : { hash };
		let failure: unknown;
		const sending = (async (): Promise<Awaited<NonNullable<Job["sending"]>>> => {
			if (job.kept) await this.#host.kept?.texts.flush(job.kept.id);
			if (job.epoch !== epoch || this.#host.files() !== files) return "unsent";
			job.unanswered = sent;
			try {
				const { stat } = await files.request("fs.write", { path, encoding: "utf8", data: sent.raw, expected });
				return { text: sent.text, hasLeadingBom: sent.hasLeadingBom, stat };
			} catch (error) {
				failure = error;
				// Without an answer of the node nobody knows whether it wrote: the disk tells.
				if (!(error instanceof NodeRequestError)) return "unknown";
				return error.code === "conflict" ? "refused" : "unsent";
			}
		})();
		job.sending = sending;
		const end = await sending;
		if (job.sending === sending) job.sending = undefined;
		if (job.marked === sent) job.marked = undefined;
		const now = this.#open(key);
		if (!now || job.epoch !== epoch) {
			// It waited for the browser when the connection ended: the record must not say that it was sent.
			if (now && end === "unsent" && failure === undefined) this.changed(now);
			return;
		}
		if (end !== "unknown") job.unanswered = undefined;
		if (typeof end === "object") {
			this.#worked(job);
			this.#stopDirectory(job);
			this.#host.replace(key, {
				saving: false,
				saveError: undefined,
				disk: undefined,
				compare: false,
				mutationEpoch: now.mutationEpoch + 1,
				body: { ...now.body, saved: submitted.text, savedHasLeadingBom: submitted.hasLeadingBom, stat: end.stat },
			});
			this.#host.saved(now, submitted, end.stat);
			if (!now.watched && !job.externalWatch) void this.#host.watch(path);
			return;
		}
		if (end !== "unsent") job.check = true;
		if (end !== "refused") this.#failed(key, job);
		this.#host.replace(key, { saving: false, saveError: end === "refused" ? undefined : messageOf(failure) });
	}

	/** Reads the file, and once more when it is in a state that a program may only pass through. */
	async #read(files: NodeFiles, path: string, had: boolean) {
		try {
			const read = await files.read(path);
			if (read.data !== "" || !had) return read;
		} catch (error) {
			if (!(error instanceof NodeRequestError && error.code === "not_found")) throw error;
		}
		await delay(HALFWAY_MS);
		return files.read(path);
	}

	async #check({ key, path, body, watched }: OpenTab, job: Job, epoch: number): Promise<void> {
		const files = this.#host.files();
		if (!files) return;
		const alive = () => job.epoch === epoch && this.#open(key) !== undefined;
		let read: Awaited<ReturnType<NodeFiles["read"]>>;
		let branch: Branch;
		let asked = false;
		try {
			// First the watch: a change between a read and the watch would be missed.
			if (!watched && !job.externalWatch) await this.#host.watch(path);
			read = await this.#read(files, path, body.text !== "");
			const tab = this.#open(key);
			if (alive() && tab && isDirty(tab) && read.data !== rawOf(tab.body)) {
				const changed = read.stat.hash !== tab.body.stat.hash && job.unanswered?.raw !== read.data;
				const returned = tab.disk?.kind === "deleted";
				if (changed || returned) {
					await delay(CHECKOUT_MS);
					read = await this.#read(files, path, true);
				}
				// A merge could write the words of one branch into another.
				if (changed || job.doubt || job.unanswered || returned) {
					await job.learning;
					if (returned) this.#branchCache.get(files)?.delete(job.branchRoot ?? dirName(path));
					branch = await this.#branchOf(files, path, job.branchRoot);
					asked = true;
				}
			}
		} catch (error) {
			if (!alive()) return;
			if (error instanceof NodeRequestError && error.code === "not_found") {
				this.#host.replace(key, { disk: { kind: "deleted" }, compare: false, watched: false });
				if (!job.externalWatch) this.#awaitReturn(key, path, job, files);
				if (!job.deletedOnOtherBranch) await this.#noteDeletedBranch(key, job, epoch, files, path);
			} else if (error instanceof NodeRequestError && error.code === "too_large")
				this.#unreadable(key, `is now over ${READ_LIMIT_LABEL}, the most a node sends in one read`);
			else {
				this.#failed(key, job, true);
				this.#host.replace(key, { saveError: `The file could not be read: ${messageOf(error)}` });
			}
			return;
		}
		const tab = this.#open(key);
		if (!tab || !alive()) return;
		this.#stopDirectory(job);
		clearTimeout(job.deletedBranchTimer);
		job.deletedBranchTimer = undefined;
		if (job.held) {
			job.check = true;
			return;
		}
		if (read.encoding !== "utf8") return this.#unreadable(key, "is no longer UTF-8 text", read.realPath);
		const { hasLeadingBom, bodyText: text } = splitLeadingBom(read.data);
		const disk: OnDisk = { text, hasLeadingBom, stat: read.stat };
		const untouched = text === tab.body.saved && hasLeadingBom === tab.body.savedHasLeadingBom;
		const { unanswered } = job;
		const dirty = isDirty(tab);
		if (dirty && !asked && read.data !== rawOf(tab.body) && (!untouched || job.doubt || unanswered || tab.disk?.kind === "deleted")) {
			// The first letter was typed while this looked.
			job.check = true;
			return;
		}
		if (dirty && asked) {
			const verdict = judge({ ...tab.body, base: savedOf(tab.body), branch: tab.document.branch, sent: unanswered }, disk, branch);
			if (verdict === "branch" || verdict === "sent") {
				if (verdict === "branch") job.doubt = true;
				return this.#ask(tab, disk, verdict, branch, read.realPath);
			}
		}
		const known = tab.document.branch;
		const away = job.doubt || known === undefined;
		job.unanswered = undefined;
		job.doubt = false;
		const own = unanswered?.raw === read.data ? unanswered : undefined;
		const { saved } = tab.body;
		const keepDeletedQuestion =
			dirty &&
			untouched &&
			rawOf(tab.body) !== read.data &&
			!job.recreating &&
			!job.deletedOnOtherBranch &&
			(tab.disk?.kind === "deleted" || (Boolean(job.returnedDeleted) && tab.disk?.kind === "changed"));
		if (keepDeletedQuestion) {
			job.returnedDeleted = true;
			const why = branch !== undefined && tab.document.branch !== undefined && branch !== tab.document.branch ? "branch" : undefined;
			const sameAsk =
				tab.disk?.kind === "changed" &&
				tab.disk.why === why &&
				tab.disk.branch === (why === "branch" ? branch : undefined) &&
				tab.disk.text === text &&
				(tab.disk.hasLeadingBom ?? false) === hasLeadingBom &&
				tab.disk.stat.hash === read.stat.hash &&
				tab.disk.stat.mtimeMs === read.stat.mtimeMs &&
				tab.disk.stat.size === read.stat.size &&
				tab.disk.stat.ctimeMs === read.stat.ctimeMs &&
				tab.document.unreadable === undefined &&
				tab.realPath === read.realPath;
			if (!sameAsk) this.#ask(tab, disk, why, branch, read.realPath);
			return;
		} else if (own || untouched) {
			job.returnedDeleted = false;
			job.deletedOnOtherBranch = false;
			const nextSaveError = dirty && !own && job.failures > 0 ? tab.saveError : undefined;
			const sameStat =
				read.stat.hash === tab.body.stat.hash &&
				read.stat.mtimeMs === tab.body.stat.mtimeMs &&
				read.stat.size === tab.body.stat.size &&
				read.stat.ctimeMs === tab.body.stat.ctimeMs;
			const noop =
				!own &&
				sameStat &&
				tab.realPath === read.realPath &&
				tab.document.unreadable === undefined &&
				tab.disk === undefined &&
				!tab.compare &&
				tab.saveError === nextSaveError;
			if (!noop) {
				this.#host.replace(key, {
					body: { ...tab.body, ...(own ? { saved: own.text, savedHasLeadingBom: own.hasLeadingBom } : {}), stat: read.stat },
					document: { ...tab.document, unreadable: undefined },
					realPath: read.realPath,
					disk: undefined,
					compare: false,
					// Reading works again; a write that failed is not over before one succeeds.
					saveError: nextSaveError,
				});
			}
			// The owner has deleted words that were sent. That is an edit only now, and the branch is not known for it.
			const late = away && !dirty && own !== undefined && own.raw !== rawOf(tab.body);
			if (late) job.doubt = true;
			// After a failure the next try has its own pause.
			if (job.failures === 0) this.#saveRest(key);
			if (away && !dirty && !late) void this.#refreshBranch(key, true);
			return;
		}
		const parts = merge(toLf(saved), toLf(tab.body.text), toLf(text));
		if (conflictsIn(parts) > 0) return this.#ask(tab, disk, undefined, undefined, read.realPath);
		this.#adopt(tab, pick(parts, "mine"), disk, read.realPath);
		if (!dirty) {
			this.#scheduleCheckout(key, job, epoch, text);
		}
	}

	#scheduleCheckout(key: string, job: Job, epoch: number, text: string): void {
		clearTimeout(job.checkoutTimer);
		job.checkoutText = text;
		job.checkoutTimer = setTimeout(() => {
			job.checkoutTimer = undefined;
			const pending = job.checkoutText;
			job.checkoutText = undefined;
			if (pending !== undefined) void this.#checkedOutLater(key, epoch, pending);
		}, CHECKOUT_MS);
	}

	/** `why` when it is not merged although it might be. The question stays until the owner answers it, or the disk does. */
	#ask(tab: OpenTab, disk: OnDisk, why?: "branch" | "sent", branch?: Branch, realPath: string | undefined = tab.realPath): void {
		this.#host.replace(tab.key, {
			disk: { kind: "changed", ...disk, ...(why ? { why } : {}), ...(why === "branch" && branch !== undefined ? { branch } : {}) },
			document: { ...tab.document, unreadable: undefined },
			realPath,
		});
	}

	#unreadable(key: string, reason: string, realPath?: string): void {
		const tab = this.#open(key);
		if (tab)
			this.#host.replace(key, {
				disk: undefined,
				compare: false,
				document: { ...tab.document, unreadable: reason },
				...(realPath !== undefined ? { realPath } : {}),
			});
	}

	/** Takes what others wrote into the buffer. `text` is the merged text; the disk is what the next save starts from. */
	#adopt(tab: OpenTab, text: string, disk: OnDisk, realPath: string | undefined = tab.realPath): void {
		const { body } = tab;
		const mine = toLf(body.text);
		this.#host.replace(tab.key, {
			body: {
				...body,
				text: spliceRaw(disk.text, text),
				saved: disk.text,
				stat: disk.stat,
				hasLeadingBom: body.hasLeadingBom === body.savedHasLeadingBom ? disk.hasLeadingBom : body.hasLeadingBom,
				savedHasLeadingBom: disk.hasLeadingBom,
			},
			document: { ...tab.document, unreadable: undefined, marks: afterOtherEdit(mine, tab.document.marks, hunks(mine, text), Date.now()) },
			realPath,
			disk: undefined,
			compare: false,
			saveError: undefined,
			mutationEpoch: tab.mutationEpoch + 1,
			localRevision: tab.localRevision + 1,
		});
		this.#saveRest(tab.key);
	}

	#saveRest(key: string): void {
		const tab = this.#host.tab(key);
		if (tab && isDirty(tab)) this.#schedule(key, SAVE_SOON_MS);
	}

	/** The watch of a deleted file has ended; its directory tells when it is there again. */
	#awaitReturn(key: string, path: string, job: Job, files: NodeFiles): void {
		job.stopDirectory ??= files.watch(dirName(path), () => void this.check(key)).stop;
	}

	#stopDirectory(job: Job): void {
		job.stopDirectory?.();
		job.stopDirectory = undefined;
	}

	async #noteDeletedBranch(key: string, job: Job, epoch: number, files: NodeFiles, path: string): Promise<void> {
		clearTimeout(job.deletedBranchTimer);
		job.deletedBranchTimer = undefined;
		await job.learning;
		if (job.epoch !== epoch || this.#host.files() !== files) return;
		if (this.#open(key)?.disk?.kind !== "deleted") return;
		const root = job.branchRoot ?? dirName(path);
		this.#branchCache.get(files)?.delete(root);
		const branch = await this.#branchOf(files, path, job.branchRoot);
		const now = this.#open(key);
		if (job.epoch !== epoch || !now || now.disk?.kind !== "deleted") return;
		if (branch !== undefined && now.document.branch !== undefined && branch !== now.document.branch) {
			job.deletedOnOtherBranch = true;
			return;
		}
		// `git checkout` may unlink a file briefly before updating HEAD; re-check once after CHECKOUT_MS.
		job.deletedBranchTimer = setTimeout(() => {
			job.deletedBranchTimer = undefined;
			void this.#recheckDeletedBranch(key, job, epoch, files, path);
		}, CHECKOUT_MS);
	}

	async #recheckDeletedBranch(key: string, job: Job, epoch: number, files: NodeFiles, path: string): Promise<void> {
		if (job.epoch !== epoch || this.#host.files() !== files) return;
		if (this.#open(key)?.disk?.kind !== "deleted") return;
		const root = job.branchRoot ?? dirName(path);
		this.#branchCache.get(files)?.delete(root);
		const branch = await this.#branchOf(files, path, job.branchRoot);
		const now = this.#open(key);
		if (job.epoch !== epoch || !now || now.disk?.kind !== "deleted") return;
		if (branch !== undefined && now.document.branch !== undefined && branch !== now.document.branch) {
			job.deletedOnOtherBranch = true;
		}
	}

	async #branchOf(files: NodeFiles, path: string, branchRoot?: string): Promise<Branch> {
		const root = branchRoot ?? dirName(path);
		let byRoot = this.#branchCache.get(files);
		if (!byRoot) this.#branchCache.set(files, (byRoot = new Map()));
		const now = Date.now();
		const cached = byRoot.get(root);
		if (cached && now - cached.at < BRANCH_CACHE_MS) return cached.promise;
		const promise = (async (): Promise<Branch> => {
			try {
				const { branch, head } = await files.request("git.status", { root });
				return branch ?? (head && `HEAD ${head}`);
			} catch (error) {
				if (error instanceof NodeRequestError && error.code === "not_found") return null;
				console.warn(`pika: no branch for ${path}`, error);
				return undefined;
			}
		})();
		byRoot.set(root, { at: now, promise });
		void promise.then((value) => {
			if (value === undefined && byRoot.get(root)?.promise === promise) byRoot.delete(root);
		});
		return promise;
	}

	async #learnBranch(key: string): Promise<void> {
		const files = this.#host.files();
		const tab = this.#open(key);
		if (!files || !tab) return;
		const job = this.#job(key);
		job.branchAt = Date.now();
		const branch = await this.#branchOf(files, tab.path, job.branchRoot);
		const now = this.#open(key);
		if (now && now.document.branch === undefined && branch !== undefined)
			this.#host.replace(key, { document: { ...now.document, branch } });
	}

	/** For a tab where nothing is unsaved, or was not a moment ago. A file that differs there is left to the check. */
	async #refreshBranch(key: string, now = false): Promise<void> {
		const job = this.#jobs.get(key);
		const files = this.#host.files();
		const before = this.#open(key);
		if (!job || !files || !before || (!now && Date.now() - (job.branchAt ?? 0) < BRANCH_AGE_MS)) return;
		job.branchAt = Date.now();
		const { epoch } = job;
		const branch = await this.#branchOf(files, before.path, job.branchRoot);
		if (branch === undefined || branch === before.document.branch) return;
		// Git writes the files before it names the branch, so the file is as it is there.
		const read = await files.read(before.path).catch(() => undefined);
		const tab = this.#open(key);
		if (!read || !tab || job.epoch !== epoch || tab.disk || read.stat.hash !== tab.body.stat.hash) return;
		this.#host.replace(key, { document: { ...tab.document, branch } });
	}

	/**
	 * The branch, when the text on the disk came with a switch to it: the branch is another one, and the file is as
	 * committed there. An edit that somebody made after a switch is an edit.
	 */
	async #checkedOut(files: NodeFiles, key: string, text: string): Promise<Branch> {
		const tab = this.#open(key);
		if (!tab) return undefined;
		const branch = await this.#branchOf(files, tab.path, this.#jobs.get(key)?.branchRoot);
		const known = tab.document.branch;
		if (branch === undefined || branch === known) return undefined;
		let committed: string | undefined;
		try {
			const head = await files.request("fs.gitShow", { path: tab.path, ref: "HEAD" });
			committed = head.encoding === "utf8" ? toLf(splitLeadingBom(head.data).bodyText) : undefined;
		} catch (error) {
			if (!(error instanceof NodeRequestError)) throw error;
		}
		if (known !== undefined && committed === toLf(text)) return branch;
		const now = this.#open(key);
		if (now) this.#host.replace(key, { document: { ...now.document, branch } });
		return undefined;
	}

	/** The buffer was clean and shows the new text already; after a switch of the branch nothing in it is a change. */
	async #checkedOutLater(key: string, epoch: number, text: string): Promise<void> {
		const files = this.#host.files();
		if (!files || this.#jobs.get(key)?.epoch !== epoch) return;
		try {
			const branch = await this.#checkedOut(files, key, text);
			const tab = this.#open(key);
			if (branch === undefined || !tab || this.#jobs.get(key)?.epoch !== epoch) return;
			this.#host.replace(key, { document: { ...tab.document, marks: [], generation: tab.document.generation + 1, branch } });
		} catch (error) {
			console.warn(`pika: the branch of ${key} could not be read`, error);
		}
	}
}
