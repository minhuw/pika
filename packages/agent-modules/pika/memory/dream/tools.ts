import { randomUUID } from "node:crypto";
import { type AgentToolResult, defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { recallReadTool, recallSearchTool } from "../../recall/index.ts";
import { errorText, isRecord, omitUndefined, plural, singleLine } from "../../util.ts";
import { MemoryServerError } from "../client.ts";
import { BODY_LIMIT, bodyTooLong, type Category, formatFull, formatNote, type FullAnswer, LIMIT_LINES, limitSize, type Note, type Tier } from "../format.ts";
import { failure, FORGET_NOTE_FIELDS, memoryReadTool, noteId, SAVE_NOTE_FIELDS } from "../tools.ts";
import { type Change, type CommitAnswer, type CommitBody, type DreamRun, type DreamScope, MAX_CHANGES, MAX_SOURCES, type Source } from "./run.ts";
import { outcomeUnknown, send } from "./server.ts";

export const DREAM_TOOLS = ["dream_save", "dream_forget", "dream_commit"];

export interface StageDetails { position?: number; staged: number; error?: string }
export interface CommitDetails { batchId?: string; changes?: number; discarded?: number; unknown?: boolean; note?: Note; error?: string }

const SOURCE = Type.Object({
	sessionId: Type.String({ description: "A session id, as recall_read shows it" }),
	seq: Type.Integer({ minimum: 0, description: "The seq of the entry in that session" }),
});
const SOURCES = (minItems: number) =>
	Type.Array(SOURCE, { minItems, maxItems: MAX_SOURCES, description: `The session entries that support the change, ${minItems} to ${MAX_SOURCES}` });

const UNSAVED = "Nothing is written until dream_commit; a commit the server refuses discards its staged changes, and so does the end of the dream.";
const isAre = (n: number) => (n === 1 ? "is" : "are");
const stageFail = (run: DreamRun, text: string): AgentToolResult<StageDetails> => failure(text, { staged: run.staged.length });
const stagedResult = (run: DreamRun, position: number, summary: string): AgentToolResult<StageDetails> => ({
	content: [{ type: "text", text: `Staged change ${position} ${summary}. ${plural(run.staged.length, "change")} staged. ${UNSAVED}` }],
	details: { position, staged: run.staged.length },
});

export function dreamTools(run: DreamRun): ToolDefinition[] {
	const host = run.options.host;
	return [
		recallSearchTool(host),
		recallReadTool(host),
		memoryReadTool(host, { dream: true }),
		dreamSaveTool(run),
		dreamForgetTool(run),
		dreamCommitTool(run),
	];
}

function refusal(run: DreamRun): string | undefined {
	if (run.ended) return `the dream has ended (${run.reason}); nothing more can be staged.`;
	if (run.staged.length >= MAX_CHANGES) return `${MAX_CHANGES} changes are staged already, the most one commit takes; call dream_commit first.`;
	return undefined;
}

function dreamSaveTool(run: DreamRun) {
	return defineTool({
		name: "dream_save", label: "Dream Save",
		description: "Stage a note to create or update in the user's memory; dream_commit writes the staged changes. "
			+ "Create: leave out `id` and pass `expectedRevision: 0`. Update: pass the note's `id` and the `revision` memory_read showed; the whole note is replaced. "
			+ '`scope: "user"` applies to every project and needs no project\'s context to understand, `scope: "project"` to the dream\'s project. '
			+ '`tier: "pinned"` (default on create) puts the note in every session\'s `<memory>` index and counts toward its scope\'s index budget; `tier: "archival"` excludes it from `<memory>` and uses no index budget, remaining searchable via `memory_read({ query })` full-text search (omitting `tier` on update preserves the note\'s existing tier). '
			+ `Every note needs \`sources\`: 1 to ${MAX_SOURCES} session entries ({ sessionId, seq }) that support it. `
			+ `Limits: title up to 120 characters, hook one line up to 150, body up to ${BODY_LIMIT} characters; the user scope's index is limited to ${limitSize("user")} and the project scope's to ${limitSize("project")}, with ${LIMIT_LINES} lines each, independently of each other. `
			+ `Never downgrade a user-wide rule into \`scope: "project"\` if the user scope is full. ${UNSAVED}`,
		parameters: Type.Object({ ...SAVE_NOTE_FIELDS, sources: SOURCES(1) }),
		async execute(_id, params): Promise<AgentToolResult<StageDetails>> {
			const refused = refusal(run);
			if (refused) return stageFail(run, refused);
			if (!params.sources.length || params.sources.length > MAX_SOURCES) return stageFail(run, `dream_save needs 1 to ${MAX_SOURCES} sources.`);
			const long = bodyTooLong(params.body, "Nothing was staged.");
			if (long) return stageFail(run, long);
			const id = params.id ? noteId(params.id) : "";
			const position = run.stage(omitUndefined({
				op: "save" as const, id: id || undefined, expectedRevision: params.expectedRevision, scope: params.scope as DreamScope,
				category: params.category as Category, tier: (params.tier as Tier) || undefined, title: params.title, hook: params.hook,
				body: params.body, reason: params.reason || undefined, sources: params.sources as Source[],
			}));
			const what = id ? `update of note ${id} at revision ${params.expectedRevision}` : "new note";
			return stagedResult(run, position, `(${what}${params.tier === "archival" ? " [archival]" : ""}) in the ${params.scope} scope: ${singleLine(params.title)} — ${singleLine(params.hook)}, with ${plural(params.sources.length, "source")}`);
		},
	});
}

function dreamForgetTool(run: DreamRun) {
	return defineTool({
		name: "dream_forget", label: "Dream Forget",
		description: "Stage a note to forget, by its id and current revision from memory_read; dream_commit writes the staged changes. "
			+ `\`sources\` may name up to ${MAX_SOURCES} session entries ({ sessionId, seq }) showing why it goes. ${UNSAVED}`,
		parameters: Type.Object({ ...FORGET_NOTE_FIELDS, sources: Type.Optional(SOURCES(0)) }),
		async execute(_id, params): Promise<AgentToolResult<StageDetails>> {
			const refused = refusal(run);
			if (refused) return stageFail(run, refused);
			const id = noteId(params.id);
			if (!id) return stageFail(run, "dream_forget needs the id of a note; memory_read lists them.");
			const sources = (params.sources ?? []) as Source[];
			if (sources.length > MAX_SOURCES) return stageFail(run, `dream_forget takes at most ${MAX_SOURCES} sources.`);
			const position = run.stage(omitUndefined({
				op: "forget" as const, id, expectedRevision: params.expectedRevision,
				reason: params.reason || undefined, sources: sources.length ? sources : undefined,
			}));
			return stagedResult(run, position, `(forget note ${id} at revision ${params.expectedRevision})`);
		},
	});
}

function committedText(answer: CommitAnswer, sessions: string[]): string {
	return [
		`Committed batch ${answer.batch.id}: ${plural(answer.batch.changes.length, "note")} changed${sessions.length ? `, ${plural(sessions.length, "session")} consolidated` : ""}.`,
		...answer.batch.changes.map((c) => `- ${c.action === "forget" ? "forgot" : c.created ? "created" : "updated"} [${c.noteId}] ${singleLine(c.title)} (revision ${c.revision})`),
		`The index is now (${answer.indexBytes} bytes, ${answer.indexLines} lines):`,
		answer.index || "(empty)",
	].join("\n");
}

const others = (kept: number) => (kept ? ` ${plural(kept, "other staged change")} ${isAre(kept)} still staged.` : "");

function explainCommit(error: unknown, changes: Change[], run: DreamRun, kept: number, before: string[]): AgentToolResult<CommitDetails> {
	const discarded = changes.length;
	const lost = `Nothing was written, and the ${plural(discarded, "staged change")} ${discarded === 1 ? "was" : "were"} discarded.${others(kept)}`;
	const fail = (text: string, details: CommitDetails = {}) => failure([...before, text].join("\n\n"), { discarded, ...details });
	if (!(error instanceof MemoryServerError)) return fail(`${errorText(error)} ${lost}`);
	const { status, body } = error;
	const details = isRecord(body.details) ? body.details : undefined;
	const code = typeof body.error === "string" ? body.error : undefined;
	if (status === 409 && code === "lease_lost") { run.stop("stopped", "lost its lease"); return fail(`lease_lost: this dream no longer holds its lease, so it ends now. ${lost}`); }
	if (status === 409 && code === "revision_conflict") {
		const note = isRecord(details?.note) ? (details.note as unknown as Note) : undefined;
		const index = typeof details?.change === "number" ? details.change : undefined;
		const change = index !== undefined ? changes[index] : undefined;
		const which = change ? `change ${index! + 1} (${change.op}${change.id ? ` of note ${change.id}` : ""} at expected revision ${change.expectedRevision})` : "a change";
		const current = note ? ` Note ${note.id} is at revision ${note.revision}; its current state:\n\n${formatNote(note)}\n\n` : " ";
		return fail(`revision_conflict: ${which} no longer matches its note.${current}${lost} Merge with the current state, stage every change again with the current revisions, and commit again.`, note ? { note } : {});
	}
	if (status === 422) return fail(`${formatFull((details ?? {}) as FullAnswer).replace("Nothing was saved. ", "")} ${lost} Stage the changes again with fewer or shorter notes.`);
	if (status === 400) {
		const reason = typeof body.message === "string" && body.message.trim() ? body.message.trim() : "no reason given";
		return fail(`the pika server refused the commit (HTTP 400 bad_request): ${reason}. ${lost}`);
	}
	if (status === 404) return fail(`the pika server has no memory dream API (HTTP 404): it needs a newer pika. ${lost}`);
	return fail(`${error.message} ${lost}`);
}

function unknownCommit(error: unknown, body: CommitBody, kept: number, before: string[]): AgentToolResult<CommitDetails> {
	const count = body.changes.length;
	const what = [count ? plural(count, "change") : "", body.sessions.length ? plural(body.sessions.length, "session") : ""].filter(Boolean).join(" and ");
	const text = `${errorText(error)} The outcome of this commit (${what}) is unknown: the server may or may not have written it.`
		+ `${count ? ` Its ${plural(count, "change")} ${isAre(count)} still staged, as sent.` : ""}${others(kept)}`
		+ " Call dream_commit again to retry it: that is safe, since the retry carries the same commit id and the server writes a commit at most once. Do not stage these changes again.";
	return { content: [{ type: "text", text: [...before, text].join("\n\n") }], details: { unknown: true, error: text }, isError: true };
}

function committedResult(texts: string[], run: DreamRun): AgentToolResult<CommitDetails> {
	const last = run.batches.at(-1);
	const kept = run.staged.length;
	return {
		content: [{ type: "text", text: texts.join("\n\n") + (kept ? `\n${others(kept).trim()}` : "") }],
		details: last ? { batchId: last.id, changes: last.changes.length } : {},
	};
}

async function commit(run: DreamRun, sessions: string[], summary: string | undefined): Promise<AgentToolResult<CommitDetails>> {
	const texts: string[] = [];
	const sendBatch = async (body: CommitBody, own: Change[], rest: Change[], isRetry: boolean): Promise<AgentToolResult<CommitDetails> | undefined> => {
		try {
			// Never aborted with the child so an in-flight commit gets its answer or times out.
			const answer = await send<CommitAnswer>(run.options.server, "POST", `memory/dream/${encodeURIComponent(run.lease.id)}/commit`, { body });
			if (isRetry) run.pending = undefined;
			run.committed(answer.batch);
			texts.push(committedText(answer, body.sessions));
			return undefined;
		} catch (error) {
			if (outcomeUnknown(error)) {
				if (!isRetry) { run.pending = { body }; run.commitFailed(); }
				const kept = isRetry ? rest.length : run.staged.length;
				run.restage(isRetry ? [...own, ...rest] : own);
				return unknownCommit(error, body, kept, texts);
			}
			if (isRetry) { run.pending = undefined; run.restage(rest); }
			else run.commitFailed();
			run.dropped(own.length);
			return explainCommit(error, own, run, run.staged.length, texts);
		}
	};
	let changes = run.takeStaged();
	let left = sessions;
	if (run.pending) {
		const { body } = run.pending;
		const own = changes.slice(0, body.changes.length);
		const rest = changes.slice(own.length);
		const err = await sendBatch(body, own, rest, true);
		if (err) return err;
		changes = rest;
		left = sessions.filter((id) => !body.sessions.includes(id));
		if (!changes.length && !left.length) return committedResult(texts, run);
		if (run.ended) { run.restage(changes); return committedResult([...texts, `The dream has ended (${run.reason}); nothing more was committed.`], run); }
	}
	if (!left.length && !changes.length) return failure("nothing to commit: no change is staged and no session is named.", { discarded: 0 });
	const body: CommitBody = omitUndefined({ commitId: randomUUID(), dreamSessionId: run.child?.sessionId, summary, sessions: left, changes });
	return (await sendBatch(body, changes, [], false)) ?? committedResult(texts, run);
}

function dreamCommitTool(run: DreamRun) {
	return defineTool({
		name: "dream_commit", label: "Dream Commit",
		description: "Write every staged change as one batch, and mark the sessions you name as consolidated up to the entries this dream was given. "
			+ "Name only sessions you finished, from the task message; `sessions` may be empty when only staged changes are written, and a commit may name sessions with no change. "
			+ "If the server refuses the commit (a note changed meanwhile, the index would be too large, or a change is invalid), nothing is written and its staged changes are discarded: read again, stage again, and commit again. "
			+ "If its outcome is unknown (no answer in time, or a server error), its changes stay staged: call dream_commit again, which never writes a commit twice.",
		parameters: Type.Object({
			sessions: Type.Array(Type.String(), { description: "The ids of the sessions this batch finishes" }),
			summary: Type.Optional(Type.String({ description: "One line on what this batch changes, up to 1000 characters" })),
		}),
		// Sequential so a change staged beside a commit never races it.
		executionMode: "sequential",
		async execute(_id, params): Promise<AgentToolResult<CommitDetails>> {
			if (run.ended) return failure(`the dream has ended (${run.reason}); nothing can be committed.`, {});
			if (run.committing) return failure("another dream_commit is still running; call dream_commit again once it has returned.", {});
			const sessions = [...new Set(params.sessions.map((id) => id.trim()).filter(Boolean))];
			const foreign = sessions.filter((id) => !run.sessions.some((s) => s.id === id));
			if (foreign.length) {
				const staged = run.staged.length;
				return failure(
					`${foreign.join(", ")} ${foreign.length === 1 ? "is not one of" : "are not among"} this dream's sessions (${run.sessions.map((s) => s.id).join(", ") || "it has none"}). `
						+ `Nothing was sent${staged ? `, and the ${plural(staged, "staged change")} ${isAre(staged)} still staged` : ""}: name only sessions the task message lists, and commit again.`,
					{ discarded: 0 },
				);
			}
			const done = run.beginCommit();
			try { return await commit(run, sessions, params.summary?.trim() || undefined); } finally { done(); }
		},
	});
}
