import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { getStructuredUiRequest, RUNTIME_REGISTRY_KEYS, type StructuredUiRequestFn } from "../../../runtime-registry.ts";
import { collapseSpace } from "../utils.ts";
import type { StandingApproval } from "./standing.ts";

export const STRUCTURED_UI_KEY = RUNTIME_REGISTRY_KEYS.structuredUi;

const optional = (description: string) => Type.Optional(Type.String({ description }));
const FindingSchema = Type.Object({
	id: Type.String({ minLength: 1, pattern: "^\\S+$", description: 'The finding\'s number in the table you posted, e.g. "1"' }),
	title: Type.String({ description: 'Short imperative title, e.g. "Delete the unused v1 plan parser"' }),
	kind: optional("Category, e.g. deletion, duplicate, abstraction, compat"),
	effort: optional("Effort, e.g. S, M, L"),
	risk: optional("Risk, e.g. low, med, high"),
	confidence: optional("Confidence, e.g. HIGH, MED, LOW"),
	summary: Type.String({ description: "The 2-3 sentence plain-language explanation from the table" }),
	evidence: optional("file:line anchors"),
	recommended: Type.Optional(Type.Boolean({ description: "Preselect this finding; Enter alone accepts the recommended set" })),
	dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Ids of findings this one needs; selecting it selects them too" })),
});
export const PickParameters = Type.Object({
	title: Type.String({ minLength: 1, description: 'Header, e.g. "Simplify · standard · src/"' }),
	findings: Type.Array(FindingSchema, { minItems: 1, maxItems: 99, description: "The findings in table order" }),
});
export type Finding = Static<typeof FindingSchema>;
export interface PickDetails { selected: string[]; note?: string; cancelled: boolean; via: "picker" | "editor" | "standing"; grant?: string }
export interface PickState { title: string; findings: readonly Finding[]; selected: Set<string>; note?: string; cursor: number; offset: number }
export type PickerAction = "confirm" | "cancel" | "note";
export interface FindingsPickerPayload { title: string; findings: readonly Finding[]; recommendedIds: string[] }
export const VISIBLE_ROWS = 12;

export function validateFindings(findings: readonly Finding[]): void {
	const ids = new Set<string>();
	for (const { id } of findings) {
		if (!/^\S+$/.test(id)) throw new Error(`Finding id "${id}" must be a single word without spaces (its table number).`);
		if (ids.has(id)) throw new Error(`Duplicate finding id "${id}"; every finding needs a unique id (its table number).`);
		ids.add(id);
	}
	for (const { id, dependsOn = [] } of findings) {
		for (const dep of dependsOn) {
			if (dep === id) throw new Error(`Finding ${id} depends on itself.`);
			if (!ids.has(dep)) throw new Error(`Finding ${id} depends on unknown finding ${dep}.`);
		}
	}
}

export function closure(findings: readonly Finding[], id: string, direction: "needs" | "neededBy"): Set<string> {
	const next = (current: string) => direction === "needs"
		? findings.find((f) => f.id === current)?.dependsOn ?? []
		: findings.filter((f) => f.dependsOn?.includes(current)).map((f) => f.id);
	const seen = new Set<string>([id]), queue = [id];
	while (queue.length) for (const other of next(queue.shift()!)) if (!seen.has(other)) { seen.add(other); queue.push(other); }
	return seen;
}

const ordered = (findings: readonly Finding[], ids: ReadonlySet<string>) => findings.map((f) => f.id).filter((id) => ids.has(id));

function expandNeeded(findings: readonly Finding[], ids: Iterable<unknown>): Set<string> {
	const known = new Set(findings.map((f) => f.id));
	const selected = new Set<string>();
	for (const id of ids) if (typeof id === "string" && known.has(id)) for (const dep of closure(findings, id, "needs")) selected.add(dep);
	return selected;
}

export const recommendedSet = (findings: readonly Finding[]): Set<string> =>
	expandNeeded(findings, findings.filter((f) => f.recommended).map((f) => f.id));

export function toggle(findings: readonly Finding[], selected: ReadonlySet<string>, id: string): { selected: Set<string>; added: string[]; removed: string[] } {
	const next = new Set(selected), checking = !selected.has(id);
	for (const other of closure(findings, id, checking ? "needs" : "neededBy")) checking ? next.add(other) : next.delete(other);
	const diff = (from: ReadonlySet<string>, to: ReadonlySet<string>) => ordered(findings, to).filter((other) => other !== id && !from.has(other));
	return { selected: next, added: diff(selected, next), removed: diff(next, selected) };
}

export const initialState = (title: string, findings: readonly Finding[]): PickState => ({ title, findings, selected: recommendedSet(findings), cursor: 0, offset: 0 });

export function renderChecklist(title: string, findings: readonly Finding[], selected: ReadonlySet<string>, note?: string): string {
	const row = (f: Finding) => {
		const needs = f.dependsOn?.length ? ` (needs ${f.dependsOn.map(collapseSpace).join(", ")})` : "";
		const cells = [f.kind, f.effort, f.risk, f.confidence].map((c) => c && collapseSpace(c)).filter(Boolean).join(" · ");
		return `[${selected.has(f.id) ? "x" : " "}] ${collapseSpace(f.id)}  ${collapseSpace(f.title)}${needs}${cells ? ` — ${cells}` : ""}`;
	};
	return [`# ${collapseSpace(title)}`, '# Mark the findings to resolve with [x]; leave [ ] to skip. A line starting with "note:" adds a note.', ...findings.map(row), `note:${note ? ` ${collapseSpace(note)}` : ""}`].join("\n");
}

export function parseChecklist(text: string, findings: readonly Finding[]): { selected: string[]; note?: string } {
	const checked: string[] = [], notes: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const row = /^\s*\[([ xX])\]\s*(\S+)/.exec(line);
		if (row && row[1] !== " ") checked.push(row[2]!);
		const note = /^\s*note:(.*)$/i.exec(line)?.[1]?.trim();
		if (note) notes.push(note);
	}
	return { selected: ordered(findings, expandNeeded(findings, checked)), ...(notes.length ? { note: notes.join(" ") } : {}) };
}

export function pickResult(total: number, details: PickDetails) {
	const summary = details.cancelled ? "The user cancelled the selection; start no run."
		: details.selected.length ? `Selected ${details.selected.length} of ${total}: ${details.selected.map((id) => `#${id}`).join(", ")}.`
		: `Selected none of ${total}; start no run.`;
	const note = !details.cancelled && details.note ? `\nNote: ${details.note}` : "";
	const standing = details.via === "standing" ? "The user's standing authorization (self-driving mode) took the recommended findings and their dependencies, without asking. " : "";
	return { content: [{ type: "text" as const, text: standing + summary + note }], details };
}

function unlessAborted<T>(promise: Promise<T | undefined>, signal: AbortSignal | undefined): Promise<T | undefined> {
	if (!signal) return promise;
	let onAbort = () => {};
	const aborted = new Promise<undefined>((resolve) => {
		onAbort = () => resolve(undefined);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
	return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

const cancelled = (via: "picker" | "editor" = "picker"): PickDetails => ({ selected: [], cancelled: true, via });

function normalizeStructuredPickResponse(raw: unknown, findings: readonly Finding[]): PickDetails {
	if (!raw || typeof raw !== "object") return cancelled();
	const r = raw as { cancelled?: unknown; selected?: unknown; selectedIds?: unknown; note?: unknown };
	const rawSelected = r.cancelled === true ? undefined : Array.isArray(r.selected) ? r.selected : Array.isArray(r.selectedIds) ? r.selectedIds : undefined;
	if (!rawSelected) return cancelled();
	const note = typeof r.note === "string" && r.note.trim() ? r.note.trim() : undefined;
	return { selected: ordered(findings, expandNeeded(findings, rawSelected)), ...(note ? { note } : {}), cancelled: false, via: "picker" };
}

async function pickViaStructuredUi(request: StructuredUiRequestFn, title: string, findings: readonly Finding[], signal: AbortSignal | undefined): Promise<PickDetails> {
	if (signal?.aborted) return cancelled();
	try {
		const payload: FindingsPickerPayload = { title, findings, recommendedIds: ordered(findings, recommendedSet(findings)) };
		const response = await request("findings_picker", payload, { signal });
		return signal?.aborted ? cancelled() : normalizeStructuredPickResponse(response, findings);
	} catch {
		return cancelled();
	}
}

async function pickInEditor(ctx: ExtensionContext, title: string, findings: readonly Finding[], signal: AbortSignal | undefined): Promise<PickDetails> {
	const edited = signal?.aborted ? undefined : await unlessAborted(ctx.ui.editor(title, renderChecklist(title, findings, recommendedSet(findings))), signal);
	return edited === undefined || signal?.aborted ? cancelled("editor") : { ...parseChecklist(edited, findings), cancelled: false, via: "editor" };
}

export function registerPickerTool(pi: ExtensionAPI, standing: (ctx: ExtensionContext) => StandingApproval | undefined = () => undefined): void {
	pi.registerTool({
		name: "herder_pick_findings", label: "Herder Pick Findings", defaultActive: false, executionMode: "sequential",
		description: "Let the user pick which audit findings to resolve. Post the findings table and explanations in chat first, then pass the same findings in table order; recommended ones start selected. Returns the selected ids and an optional note: build the Herder run from exactly that selection, and start no run if none is selected or the user cancels. Needs no run.",
		parameters: PickParameters,
		async execute(_id, params, signal, _update, ctx) {
			validateFindings(params.findings);
			const grant = standing(ctx);
			if (grant) return pickResult(params.findings.length, { selected: ordered(params.findings, recommendedSet(params.findings)), cancelled: false, via: "standing", grant: grant.id });
			const structuredRequest = getStructuredUiRequest();
			if (structuredRequest) return pickResult(params.findings.length, await pickViaStructuredUi(structuredRequest, params.title, params.findings, signal));
			if (ctx.hasUI) return pickResult(params.findings.length, await pickInEditor(ctx, params.title, params.findings, signal));
			throw new Error("herder_pick_findings needs an interactive session; ask the user in chat which findings to resolve.");
		},
	});
}
