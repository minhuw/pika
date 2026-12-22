/**
 * Pure LSP JSON-RPC payload projection, normalization, prefix-ranking, outbound URI filtering,
 * and atomic executable-edit validation helpers (RFC-011 §4.1.1 & §4.1.3).
 */
import { fileURLToPath } from "node:url";
import {
	LSP_LIMITS,
	type LspCodeAction,
	type LspCodeActionResult,
	type LspCompletionItem,
	type LspCompletionResolveResult,
	type LspCompletionResult,
	type LspDiagnostic,
	type LspDiagnosticRelatedInformation,
	type LspHoverResult,
	type LspLocation,
	type LspLocationsResult,
	type LspRange,
	type LspSignatureHelpResult,
	type LspSignatureInfo,
	type LspSignatureParameter,
	type LspTextEdit,
	type NodeEvent,
	utf8Length,
} from "@pika/protocol/protocol";

export type LspDiagnosticsEvent = Extract<NodeEvent, { type: "lsp.diagnostics" }>;
import { inside } from "./checkouts.ts";
import {
	compareLspPos,
	projectRange4,
	sanitizeOptionalLabel,
	splitsSurrogatePair,
	truncateUtf8,
	validateDisjointEditsUtf16,
} from "./lsp-framing.ts";
import { isDeniedNodePath, type PathPolicyOptions, resolveRealPathForPolicy } from "./store.ts";

const KiB = 1024;

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseRawPos(raw: unknown): { line: number; character: number } | undefined {
	if (!isRecord(raw)) return undefined;
	const line = raw.line;
	const character = raw.character;
	if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 0) return undefined;
	if (typeof character !== "number" || !Number.isSafeInteger(character) || character < 0) return undefined;
	return { line, character };
}

export function parseRawRange(raw: unknown): LspRange | undefined {
	if (!isRecord(raw)) return undefined;
	const start = parseRawPos(raw.start);
	const end = parseRawPos(raw.end);
	if (!start || !end) return undefined;
	return { start, end };
}

/** Converts an LSP `file://` URI to a canonical POSIX path, returning `undefined` for non-file or malformed URIs. */
export function lspUriToFilePath(uri: unknown): string | undefined {
	if (typeof uri !== "string" || !uri.startsWith("file://")) return undefined;
	try {
		const rawPath = fileURLToPath(uri);
		if (!rawPath.startsWith("/")) return undefined;
		return resolveRealPathForPolicy(rawPath);
	} catch {
		return undefined;
	}
}

export interface OutboundUriPolicy {
	policy: PathPolicyOptions;
	readableTargetRoots: readonly string[];
}

/**
 * Enforces outbound URI filtering (RFC-011 §4.1.2 #1):
 * Drops any path failing `isDeniedNodePath`, EXCEPT paths inside an active server's validated
 * `readableTargetRoots` (which are marked `readOnlyTarget: true`).
 */
export function filterOutboundUri(
	uri: unknown,
	ctx: OutboundUriPolicy,
): { filePath: string; readOnlyTarget?: true } | undefined {
	const filePath = lspUriToFilePath(uri);
	if (!filePath) return undefined;
	for (const root of ctx.readableTargetRoots) {
		if (inside(filePath, root)) {
			return { filePath, readOnlyTarget: true };
		}
	}
	if (isDeniedNodePath(filePath, ctx.policy)) return undefined;
	return { filePath };
}

function renderMarkupContent(raw: unknown): string | undefined {
	if (typeof raw === "string") return raw;
	if (!isRecord(raw)) return undefined;
	if (typeof raw.value === "string") {
		if (typeof raw.language === "string" && raw.language.trim().length > 0) {
			return `\`\`\`${raw.language.trim()}\n${raw.value}\n\`\`\``;
		}
		return raw.value;
	}
	return undefined;
}

/** Projects LSP `Hover` into `LspHoverResult` (`<= 32 KiB` display markdown; NEVER passed through `redactSecrets`). */
export function projectHoverResult(raw: unknown): LspHoverResult | undefined {
	if (raw === null || raw === undefined) return null;
	if (!isRecord(raw)) return undefined;
	const contentsRaw = raw.contents;
	let rendered: string | undefined;
	if (Array.isArray(contentsRaw)) {
		const parts: string[] = [];
		for (const part of contentsRaw) {
			const s = renderMarkupContent(part);
			if (s && s.trim().length > 0) parts.push(s);
		}
		rendered = parts.join("\n\n");
	} else {
		rendered = renderMarkupContent(contentsRaw);
	}
	if (rendered === undefined) return undefined;
	const trimmed = truncateUtf8(rendered, 32 * KiB);
	if (trimmed.length === 0) return null;
	const parsedRange = raw.range !== undefined ? parseRawRange(raw.range) : undefined;
	if (raw.range !== undefined && !parsedRange) return undefined;
	return {
		contents: trimmed,
		...(parsedRange && compareLspPos(parsedRange.start, parsedRange.end) <= 0 ? { range: projectRange4(parsedRange) } : {}),
	};
}

/** Projects LSP `Location | Location[] | LocationLink[] | null` into bounded `LspLocationsResult`. */
export function projectLocationsResult(
	raw: unknown,
	uriCtx: OutboundUriPolicy,
	maxBytes: number,
): { result: LspLocationsResult; truncated: boolean } | undefined {
	if (raw === null || raw === undefined) return { result: { locations: [] }, truncated: false };
	const list = Array.isArray(raw) ? raw : isRecord(raw) ? [raw] : undefined;
	if (!list) return undefined;

	const locations: LspLocation[] = [];
	let truncated = false;
	const budget = Math.min(LSP_LIMITS.maxReplyJsonBytes, Math.max(256, maxBytes));
	let totalBytes = 64; // wrapper overhead

	for (const entry of list) {
		if (!isRecord(entry)) continue;
		let loc: LspLocation | undefined;
		if (typeof entry.targetUri === "string") {
			// LocationLink
			const target = filterOutboundUri(entry.targetUri, uriCtx);
			const targetRange = parseRawRange(entry.targetRange);
			const targetSelectionRange = parseRawRange(entry.targetSelectionRange ?? entry.targetRange);
			if (!target || !targetRange || !targetSelectionRange) continue;
			if (compareLspPos(targetRange.start, targetRange.end) > 0) continue;
			if (compareLspPos(targetSelectionRange.start, targetSelectionRange.end) > 0) continue;
			const originSelectionRange =
				entry.originSelectionRange !== undefined ? parseRawRange(entry.originSelectionRange) : undefined;
			loc = {
				filePath: target.filePath,
				targetRange: projectRange4(targetRange),
				targetSelectionRange: projectRange4(targetSelectionRange),
				...(originSelectionRange && compareLspPos(originSelectionRange.start, originSelectionRange.end) <= 0
					? { originSelectionRange: projectRange4(originSelectionRange) }
					: {}),
				...(target.readOnlyTarget ? { readOnlyTarget: true } : {}),
			};
		} else if (typeof entry.uri === "string") {
			// Location
			const target = filterOutboundUri(entry.uri, uriCtx);
			const range = parseRawRange(entry.range);
			if (!target || !range) continue;
			if (compareLspPos(range.start, range.end) > 0) continue;
			const projected = projectRange4(range);
			loc = {
				filePath: target.filePath,
				targetRange: projected,
				targetSelectionRange: projectRange4(range),
				...(target.readOnlyTarget ? { readOnlyTarget: true } : {}),
			};
		}
		if (!loc) continue;
		if (locations.length >= 200) {
			truncated = true;
			break;
		}
		const itemBytes = utf8Length(JSON.stringify(loc)) + (locations.length > 0 ? 1 : 0);
		if (totalBytes + itemBytes > budget) {
			truncated = true;
			break;
		}
		totalBytes += itemBytes;
		locations.push(loc);
	}
	return { result: { locations }, truncated };
}

export interface CompletionCursorSlice {
	cursorLine: number;
	cursorChar: number;
	cursorPrefix: string;
	cursorLineSliceStart: number;
	cursorLineSlice: string;
}

function isValidCompletionRangeOnSlice(range: LspRange, slice: CompletionCursorSlice): boolean {
	if (range.start.line !== slice.cursorLine || range.end.line !== slice.cursorLine) return false;
	if (range.start.character > range.end.character) return false;
	// Must contain cursor (Monaco `editor.api.d.ts:7423-7428`).
	if (range.start.character > slice.cursorChar || slice.cursorChar > range.end.character) return false;
	const sliceEnd = slice.cursorLineSliceStart + slice.cursorLineSlice.length;
	// Must lie strictly within retained slice so surrogate safety is proven!
	if (range.start.character < slice.cursorLineSliceStart || range.end.character > sliceEnd) return false;
	const relStart = range.start.character - slice.cursorLineSliceStart;
	const relEnd = range.end.character - slice.cursorLineSliceStart;
	if (splitsSurrogatePair(slice.cursorLineSlice, relStart) || splitsSurrogatePair(slice.cursorLineSlice, relEnd)) {
		return false;
	}
	return true;
}

export interface ProjectedCompletionItem {
	item: LspCompletionItem;
	rawForResolve?: Record<string, unknown>;
	rankTier: number;
	sortKey: string;
	origIndex: number;
}

/**
 * Projects, strictly validates, prefix-ranks, and budget-packs LSP `CompletionItem[] | CompletionList`
 * (RFC-011 §4.1.1 #3 & #7, §4.1.3 #5).
 */
export function projectCompletionResult(
	raw: unknown,
	slice: CompletionCursorSlice,
	maxBytes: number,
	allocateResolveToken: (rawItem: Record<string, unknown>, itemBytes: number) => string | undefined,
): { result: LspCompletionResult; truncated: boolean } | undefined {
	if (raw === null || raw === undefined) {
		return { result: { isIncomplete: false, items: [] }, truncated: false };
	}
	let rawItems: unknown[];
	let serverIsIncomplete = false;
	if (Array.isArray(raw)) {
		rawItems = raw;
	} else if (isRecord(raw) && Array.isArray(raw.items)) {
		rawItems = raw.items;
		serverIsIncomplete = raw.isIncomplete === true;
	} else {
		return undefined;
	}

	const prefixLower = slice.cursorPrefix.toLowerCase();
	const candidates: ProjectedCompletionItem[] = [];

	for (let idx = 0; idx < rawItems.length; idx++) {
		const entry = rawItems[idx];
		if (!isRecord(entry) || typeof entry.label !== "string" || entry.label.length === 0) continue;

		// Derive executable edit text BEFORE any display normalization; NEVER truncate executable strings!
		let projectedTextEdit: LspTextEdit | undefined;
		let projectedInsertReplace:
			| { insert: LspRange; replace: LspRange; newText: string }
			| undefined;

		if (entry.textEdit !== undefined) {
			if (!isRecord(entry.textEdit) || typeof entry.textEdit.newText !== "string") continue;
			if ("insert" in entry.textEdit || "replace" in entry.textEdit) {
				// InsertReplaceEdit
				const ins = parseRawRange(entry.textEdit.insert);
				const rep = parseRawRange(entry.textEdit.replace);
				if (!ins || !rep) continue;
				if (!isValidCompletionRangeOnSlice(ins, slice) || !isValidCompletionRangeOnSlice(rep, slice)) continue;
				// Monaco suggest.js:67-74 / suggestController.js:454-467 invariant:
				if (ins.start.character !== rep.start.character || ins.end.character > rep.end.character) continue;
				if (utf8Length(entry.textEdit.newText) > 16 * KiB) continue;
				projectedInsertReplace = {
					insert: projectRange4(ins),
					replace: projectRange4(rep),
					newText: entry.textEdit.newText,
				};
			} else {
				const range = parseRawRange(entry.textEdit.range);
				if (!range || !isValidCompletionRangeOnSlice(range, slice)) continue;
				if (utf8Length(entry.textEdit.newText) > 64 * KiB) continue;
				projectedTextEdit = {
					range: projectRange4(range),
					newText: entry.textEdit.newText,
				};
			}
		}

		let insertText: string | undefined;
		if (entry.insertText !== undefined) {
			if (typeof entry.insertText !== "string") continue;
			if (utf8Length(entry.insertText) > 16 * KiB) continue;
			insertText = entry.insertText;
		}

		// `label` is executable when neither `textEdit`/`insertReplaceEdit` nor `insertText` is supplied;
		// schema enforces `label <= 256` B in all cases (never truncate an executable label!).
		const labelIsExecutable = !projectedTextEdit && !projectedInsertReplace && insertText === undefined;
		let label: string;
		if (utf8Length(entry.label) > 256) {
			if (labelIsExecutable) continue; // Atomic discard!
			label = truncateUtf8(entry.label, 256);
			if (label.length === 0) continue;
		} else {
			label = entry.label;
		}

		const kindRaw = typeof entry.kind === "number" && Number.isSafeInteger(entry.kind) ? entry.kind : undefined;
		const kind = kindRaw !== undefined ? (kindRaw >= 1 && kindRaw <= 25 ? kindRaw : 1) : undefined;
		const detail = typeof entry.detail === "string" ? truncateUtf8(entry.detail, 1_024) : undefined;
		const docStr = entry.documentation !== undefined ? renderMarkupContent(entry.documentation) : undefined;
		const documentation = docStr !== undefined ? truncateUtf8(docStr, 8 * KiB) : undefined;
		const sortText = typeof entry.sortText === "string" ? truncateUtf8(entry.sortText, 256) : undefined;
		const filterText = typeof entry.filterText === "string" ? truncateUtf8(entry.filterText, 256) : undefined;
		const insertTextFormat: "plain" | "snippet" | undefined =
			entry.insertTextFormat === 2 ? "snippet" : entry.insertTextFormat === 1 ? "plain" : undefined;

		const matchSubject = (filterText ?? label).toLowerCase();
		let rankTier = 3;
		if (prefixLower.length === 0) {
			rankTier = 1;
		} else if (matchSubject === prefixLower) {
			rankTier = 0;
		} else if (matchSubject.startsWith(prefixLower)) {
			rankTier = 1;
		} else if (matchSubject.includes(prefixLower)) {
			rankTier = 2;
		}

		const item: LspCompletionItem = {
			label,
			...(kind !== undefined ? { kind } : {}),
			...(detail !== undefined ? { detail } : {}),
			...(documentation !== undefined ? { documentation } : {}),
			...(sortText !== undefined ? { sortText } : {}),
			...(filterText !== undefined ? { filterText } : {}),
			...(insertText !== undefined ? { insertText } : {}),
			...(insertTextFormat !== undefined ? { insertTextFormat } : {}),
			...(projectedTextEdit ? { textEdit: projectedTextEdit } : {}),
			...(projectedInsertReplace ? { insertReplaceEdit: projectedInsertReplace } : {}),
		};

		const needsResolve =
			(detail === undefined || documentation === undefined) &&
			(entry.data !== undefined || Object.keys(entry).length > 0);
		candidates.push({
			item,
			...(needsResolve ? { rawForResolve: entry } : {}),
			rankTier,
			sortKey: sortText ?? label,
			origIndex: idx,
		});
	}

	candidates.sort((a, b) => {
		if (a.rankTier !== b.rankTier) return a.rankTier - b.rankTier;
		if (a.sortKey !== b.sortKey) return a.sortKey < b.sortKey ? -1 : 1;
		return a.origIndex - b.origIndex;
	});

	const budget = Math.min(LSP_LIMITS.maxReplyJsonBytes, Math.max(512, maxBytes));
	const items: LspCompletionItem[] = [];
	let truncated = false;
	let totalBytes = 128; // envelope overhead

	for (const cand of candidates) {
		if (items.length >= 200) {
			truncated = true;
			break;
		}
		let finalItem = cand.item;
		if (cand.rawForResolve) {
			const rawBytes = utf8Length(JSON.stringify(cand.rawForResolve));
			const token = allocateResolveToken(cand.rawForResolve, rawBytes);
			if (token) {
				finalItem = { ...finalItem, resolveToken: token };
			}
		}
		const itemBytes = utf8Length(JSON.stringify(finalItem)) + (items.length > 0 ? 1 : 0);
		if (totalBytes + itemBytes > budget) {
			truncated = true;
			break;
		}
		totalBytes += itemBytes;
		items.push(finalItem);
	}

	return {
		result: {
			isIncomplete: serverIsIncomplete || truncated,
			items,
		},
		truncated,
	};
}

/** Projects `completionItem/resolve` result (`detail` + `documentation` only; Phase 1A omits `additionalTextEdits`). */
export function projectCompletionResolveResult(raw: unknown): LspCompletionResolveResult | undefined {
	if (!isRecord(raw)) return undefined;
	const detail = typeof raw.detail === "string" ? truncateUtf8(raw.detail, 1_024) : undefined;
	const docStr = raw.documentation !== undefined ? renderMarkupContent(raw.documentation) : undefined;
	const documentation = docStr !== undefined ? truncateUtf8(docStr, 8 * KiB) : undefined;
	return {
		...(detail !== undefined ? { detail } : {}),
		...(documentation !== undefined ? { documentation } : {}),
	};
}

/** Projects `textDocument/signatureHelp` into `LspSignatureHelpResult`. */
export function projectSignatureHelpResult(raw: unknown, maxBytes: number): LspSignatureHelpResult | undefined {
	if (raw === null || raw === undefined) return null;
	if (!isRecord(raw) || !Array.isArray(raw.signatures)) return undefined;

	const budget = Math.min(LSP_LIMITS.maxReplyJsonBytes, Math.max(512, maxBytes));
	const signatures: LspSignatureInfo[] = [];
	let totalBytes = 128;

	for (const rawSig of raw.signatures) {
		if (!isRecord(rawSig) || typeof rawSig.label !== "string") continue;
		if (signatures.length >= 32) break;
		const label = truncateUtf8(rawSig.label, 1_024);
		const docStr = rawSig.documentation !== undefined ? renderMarkupContent(rawSig.documentation) : undefined;
		const documentation = docStr !== undefined ? truncateUtf8(docStr, 8 * KiB) : undefined;

		let parameters: LspSignatureParameter[] | undefined;
		if (Array.isArray(rawSig.parameters)) {
			parameters = [];
			for (const rawParam of rawSig.parameters) {
				if (!isRecord(rawParam)) continue;
				if (parameters.length >= 32) break;
				let paramLabel: string | [number, number] | undefined;
				if (typeof rawParam.label === "string") {
					paramLabel = truncateUtf8(rawParam.label, 256);
				} else if (
					Array.isArray(rawParam.label) &&
					rawParam.label.length === 2 &&
					typeof rawParam.label[0] === "number" &&
					typeof rawParam.label[1] === "number" &&
					Number.isSafeInteger(rawParam.label[0]) &&
					Number.isSafeInteger(rawParam.label[1]) &&
					rawParam.label[0] >= 0 &&
					rawParam.label[1] >= rawParam.label[0]
				) {
					paramLabel = [rawParam.label[0], rawParam.label[1]];
				}
				if (paramLabel === undefined) continue;
				const pDocStr = rawParam.documentation !== undefined ? renderMarkupContent(rawParam.documentation) : undefined;
				const pDoc = pDocStr !== undefined ? truncateUtf8(pDocStr, 4 * KiB) : undefined;
				parameters.push({
					label: paramLabel,
					...(pDoc !== undefined ? { documentation: pDoc } : {}),
				});
			}
		}

		const activeParameter =
			typeof rawSig.activeParameter === "number" &&
			Number.isSafeInteger(rawSig.activeParameter) &&
			rawSig.activeParameter >= 0
				? rawSig.activeParameter
				: undefined;

		const sig: LspSignatureInfo = {
			label,
			...(documentation !== undefined ? { documentation } : {}),
			...(parameters !== undefined ? { parameters } : {}),
			...(activeParameter !== undefined ? { activeParameter } : {}),
		};
		const itemBytes = utf8Length(JSON.stringify(sig)) + (signatures.length > 0 ? 1 : 0);
		if (totalBytes + itemBytes > budget) break;
		totalBytes += itemBytes;
		signatures.push(sig);
	}

	const activeSignature =
		typeof raw.activeSignature === "number" &&
		Number.isSafeInteger(raw.activeSignature) &&
		raw.activeSignature >= 0
			? raw.activeSignature
			: undefined;
	const activeParameter =
		typeof raw.activeParameter === "number" &&
		Number.isSafeInteger(raw.activeParameter) &&
		raw.activeParameter >= 0
			? raw.activeParameter
			: undefined;

	return {
		signatures,
		...(activeSignature !== undefined ? { activeSignature } : {}),
		...(activeParameter !== undefined ? { activeParameter } : {}),
	};
}

/**
 * Checks the user-approved Option A carve-out for `vtsls`:
 * Permits `_typescript.applyCodeActionCommand` ONLY when `arguments[0].commands` is absent or empty
 * and a valid complete single-file edit is present (zero `workspace/executeCommand`).
 */
function isAllowedNoopTsCommand(rawCommand: unknown, allowNoopTsCodeActionCommand: boolean): boolean {
	if (!allowNoopTsCodeActionCommand) return false;
	if (!isRecord(rawCommand)) return false;
	if (rawCommand.command !== "_typescript.applyCodeActionCommand") return false;
	const args = rawCommand.arguments;
	if (!Array.isArray(args) || args.length === 0) return false;
	const first = args[0];
	if (!isRecord(first)) return false;
	if (first.commands === undefined) return true;
	return Array.isArray(first.commands) && first.commands.length === 0;
}

/**
 * Projects `textDocument/codeAction` into `LspCodeActionResult` with atomic discard:
 * Permits ONLY actions whose entire effect is single-file, in-bounds, non-reversed, non-overlapping,
 * non-surrogate-splitting `TextEdit[]` targeting `canonicalFilePath` (each `newText <= 64 KiB`, `<= 64` edits),
 * with zero executable `command` (except Option A no-op `_typescript.applyCodeActionCommand`), zero multi-file edits,
 * and zero resource operations.
 */
export function projectCodeActionResult(
	raw: unknown,
	canonicalFilePath: string,
	liveDocText: string,
	allowNoopTsCodeActionCommand: boolean,
	maxBytes: number,
): { result: LspCodeActionResult; truncated: boolean } | undefined {
	if (raw === null || raw === undefined) return { result: { actions: [] }, truncated: false };
	if (!Array.isArray(raw)) return undefined;

	const budget = Math.min(LSP_LIMITS.maxReplyJsonBytes, Math.max(512, maxBytes));
	const actions: LspCodeAction[] = [];
	let truncated = false;
	let totalBytes = 128;

	for (const entry of raw) {
		if (!isRecord(entry) || typeof entry.title !== "string" || entry.title.length === 0) continue;
		// Bare Command (has `command: string`, no `edit`) -> discard atomically.
		if (typeof entry.command === "string") continue;
		// Command object attached -> discard unless Option A no-op carve-out holds!
		if (entry.command !== undefined && !isAllowedNoopTsCommand(entry.command, allowNoopTsCodeActionCommand)) {
			continue;
		}
		if (!isRecord(entry.edit)) continue;

		const rawEdits: unknown[] = [];
		let validSingleFile = true;

		if (entry.edit.documentChanges !== undefined) {
			if (!Array.isArray(entry.edit.documentChanges) || entry.edit.documentChanges.length === 0) continue;
			for (const dc of entry.edit.documentChanges) {
				// Reject CreateFile/RenameFile/DeleteFile resource ops (they have `kind` instead of `textDocument`).
				if (!isRecord(dc) || "kind" in dc || !isRecord(dc.textDocument) || !Array.isArray(dc.edits)) {
					validSingleFile = false;
					break;
				}
				const targetPath = lspUriToFilePath(dc.textDocument.uri);
				if (!targetPath || targetPath !== canonicalFilePath) {
					validSingleFile = false;
					break;
				}
				for (const e of dc.edits) rawEdits.push(e);
			}
		}
		if (!validSingleFile) continue;

		if (entry.edit.changes !== undefined) {
			if (!isRecord(entry.edit.changes)) continue;
			const keys = Object.keys(entry.edit.changes);
			if (keys.length === 0 && rawEdits.length === 0) continue;
			for (const uri of keys) {
				const targetPath = lspUriToFilePath(uri);
				if (!targetPath || targetPath !== canonicalFilePath) {
					validSingleFile = false;
					break;
				}
				const uriEdits = entry.edit.changes[uri];
				if (!Array.isArray(uriEdits)) {
					validSingleFile = false;
					break;
				}
				for (const e of uriEdits) rawEdits.push(e);
			}
		}
		if (!validSingleFile || rawEdits.length === 0 || rawEdits.length > 64) continue;

		const edits: LspTextEdit[] = [];
		let editsOk = true;
		for (const rawEdit of rawEdits) {
			if (!isRecord(rawEdit) || typeof rawEdit.newText !== "string") {
				editsOk = false;
				break;
			}
			// NEVER truncate executable edit text!
			if (utf8Length(rawEdit.newText) > 64 * KiB) {
				editsOk = false;
				break;
			}
			const range = parseRawRange(rawEdit.range);
			if (!range) {
				editsOk = false;
				break;
			}
			edits.push({ range: projectRange4(range), newText: rawEdit.newText });
		}
		if (!editsOk) continue;

		// Validate all edits against LIVE openDoc.lastText (non-reversed, in-bounds, non-overlapping, non-surrogate-splitting).
		if (!validateDisjointEditsUtf16(liveDocText, edits)) continue;

		const title = truncateUtf8(entry.title, 256);
		if (title.length === 0) continue;
		const kind = sanitizeOptionalLabel(entry.kind, 64);
		const action: LspCodeAction = {
			title,
			...(kind ? { kind } : {}),
			...(entry.isPreferred === true ? { isPreferred: true } : {}),
			edits,
		};

		if (actions.length >= 32) {
			truncated = true;
			break;
		}
		const itemBytes = utf8Length(JSON.stringify(action)) + (actions.length > 0 ? 1 : 0);
		if (totalBytes + itemBytes > budget) {
			truncated = true;
			break;
		}
		totalBytes += itemBytes;
		actions.push(action);
	}

	return { result: { actions }, truncated };
}

/** Normalizes a raw LSP `Diagnostic` array into schema-safe `LspDiagnostic[]` (filtering relatedInfo URIs). */
export function normalizeRawDiagnostics(
	rawList: readonly unknown[],
	uriCtx: OutboundUriPolicy,
): { diagnostics: LspDiagnostic[]; totalCount: number } {
	const diagnostics: LspDiagnostic[] = [];
	let totalCount = 0;

	for (const raw of rawList) {
		if (!isRecord(raw)) continue;
		const range = parseRawRange(raw.range);
		if (!range || compareLspPos(range.start, range.end) > 0) continue;
		if (typeof raw.message !== "string") continue;

		totalCount++;
		const sevRaw = raw.severity;
		const severity =
			typeof sevRaw === "number" && Number.isSafeInteger(sevRaw) && sevRaw >= 1 && sevRaw <= 4 ? sevRaw : 3;

		let code: string | undefined;
		if (typeof raw.code === "string" || typeof raw.code === "number") {
			const c = truncateUtf8(String(raw.code), 64);
			if (c.length > 0) code = c;
		}
		const source = typeof raw.source === "string" ? truncateUtf8(raw.source, 64) || undefined : undefined;
		const message = truncateUtf8(raw.message, 4_096);

		let tags: number[] | undefined;
		if (Array.isArray(raw.tags)) {
			const validTags: number[] = [];
			for (const t of raw.tags) {
				if ((t === 1 || t === 2) && !validTags.includes(t)) {
					validTags.push(t);
					if (validTags.length >= 4) break;
				}
			}
			if (validTags.length > 0) tags = validTags;
		}

		let relatedInformation: LspDiagnosticRelatedInformation[] | undefined;
		if (Array.isArray(raw.relatedInformation)) {
			const validRel: LspDiagnosticRelatedInformation[] = [];
			for (const rel of raw.relatedInformation) {
				if (!isRecord(rel) || !isRecord(rel.location) || typeof rel.message !== "string") continue;
				const target = filterOutboundUri(rel.location.uri, uriCtx);
				const relRange = parseRawRange(rel.location.range);
				if (!target || !relRange || compareLspPos(relRange.start, relRange.end) > 0) continue;
				validRel.push({
					filePath: target.filePath,
					range: projectRange4(relRange),
					message: truncateUtf8(rel.message, 512),
					...(target.readOnlyTarget ? { readOnlyTarget: true } : {}),
				});
				if (validRel.length >= 8) break;
			}
			if (validRel.length > 0) relatedInformation = validRel;
		}

		diagnostics.push({
			range: projectRange4(range),
			severity,
			...(code !== undefined ? { code } : {}),
			...(source !== undefined ? { source } : {}),
			message,
			...(tags ? { tags } : {}),
			...(relatedInformation ? { relatedInformation } : {}),
		});
	}

	return { diagnostics, totalCount };
}

/**
 * Packs `LspDiagnostic[]` into an `LspDiagnosticsEvent` guaranteed `<= 200` items AND serialized JSON `<= budgetBytes`
 * (RFC-011 §4.1.1 #3 & §4.1.3): trims oversized item's `relatedInformation` or skips that item (never stopping on item #0)
 * while preserving accurate `totalCount` and setting `truncated: true`.
 */
export function packDiagnosticsEvent(
	header: Omit<LspDiagnosticsEvent, "diagnostics" | "totalCount" | "truncated">,
	diagnostics: readonly LspDiagnostic[],
	totalCount: number,
	budgetBytes: number,
): { event: LspDiagnosticsEvent; bytes: number } {
	const ceiling = Math.min(LSP_LIMITS.maxDiagnosticsJsonBytes, Math.max(512, budgetBytes));
	const baseEvent: LspDiagnosticsEvent = {
		...header,
		diagnostics: [],
		totalCount,
		truncated: true, // measure with worst-case `truncated: true`
	};
	let totalBytes = utf8Length(JSON.stringify(baseEvent));
	const kept: LspDiagnostic[] = [];
	let truncated = diagnostics.length < totalCount;

	for (const diag of diagnostics) {
		if (kept.length >= 200) {
			truncated = true;
			break;
		}
		const sep = kept.length > 0 ? 1 : 0;
		const fullBytes = utf8Length(JSON.stringify(diag)) + sep;
		if (totalBytes + fullBytes <= ceiling) {
			kept.push(diag);
			totalBytes += fullBytes;
			continue;
		}
		// Try trimming relatedInformation before skipping this item.
		if (diag.relatedInformation && diag.relatedInformation.length > 0) {
			const trimmed: LspDiagnostic = { ...diag };
			delete trimmed.relatedInformation;
			const trimmedBytes = utf8Length(JSON.stringify(trimmed)) + sep;
			if (totalBytes + trimmedBytes <= ceiling) {
				kept.push(trimmed);
				totalBytes += trimmedBytes;
				truncated = true;
				continue;
			}
		}
		// Skip oversized item rather than stopping on item #0!
		truncated = true;
	}

	const event: LspDiagnosticsEvent = {
		...header,
		diagnostics: kept,
		totalCount,
		truncated,
	};
	return { event, bytes: utf8Length(JSON.stringify(event)) };
}
