/**
 * meta.ts — Extract and validate a workflow script's pure-literal `export const meta` block.
 */

import { types } from "node:util";
import { createContext, Script } from "node:vm";

export interface WorkflowPhaseMeta {
	title: string;
	detail?: string;
	model?: string;
}

export interface WorkflowMeta {
	name: string;
	description: string;
	whenToUse?: string;
	phases?: WorkflowPhaseMeta[];
}

export interface MetaExtraction {
	meta: WorkflowMeta;
	body: string;
}

export class WorkflowMetaError extends Error {}

const META_EVAL_TIMEOUT_MS = 100;
const PURE_LITERAL_HINT = "The `meta` object must be a PURE LITERAL — no variables, function calls, spreads, or template interpolation.";
const META_DECLARATION = /(^|[\r\n])[ \t]*export[ \t\r\n]+const[ \t\r\n]+meta[ \t\r\n]*=/;

/** Fast check whether `source` declares `export const meta =`. */
export function hasMetaDeclaration(source: string): boolean {
	return META_DECLARATION.test(source);
}

interface ScanResult {
	end: number;
	sawInterpolation: boolean;
}

function scanObjectLiteral(source: string, open: number): ScanResult {
	let depth = 0;
	let i = open;
	let sawInterpolation = false;
	let mode: "code" | "line-comment" | "block-comment" | "single" | "double" | "template" | "regex" = "code";
	const templateStack: number[] = [];

	while (i < source.length) {
		const c = source[i];
		const next = source[i + 1];

		if (mode === "line-comment") {
			if (c === "\n") mode = "code";
			i++;
			continue;
		}
		if (mode === "block-comment") {
			if (c === "*" && next === "/") {
				mode = "code";
				i += 2;
				continue;
			}
			i++;
			continue;
		}
		if (mode === "single" || mode === "double" || mode === "regex") {
			if (c === "\\") {
				i += 2;
				continue;
			}
			if ((mode === "single" && c === "'") || (mode === "double" && c === '"') || (mode === "regex" && c === "/")) {
				mode = "code";
			} else if (c === "\n" && mode !== "double") {
				mode = "code";
			}
			i++;
			continue;
		}
		if (mode === "template") {
			if (c === "\\") {
				i += 2;
				continue;
			}
			if (c === "`") {
				mode = "code";
				i++;
				continue;
			}
			if (c === "$" && next === "{") {
				sawInterpolation = true;
				templateStack.push(depth);
				depth++;
				mode = "code";
				i += 2;
				continue;
			}
			i++;
			continue;
		}

		if (c === "/" && next === "/") {
			mode = "line-comment";
			i += 2;
			continue;
		}
		if (c === "/" && next === "*") {
			mode = "block-comment";
			i += 2;
			continue;
		}
		if (c === "'") mode = "single";
		else if (c === '"') mode = "double";
		else if (c === "`") mode = "template";
		else if (c === "/" && isRegexPosition(source, i)) mode = "regex";
		else if (c === "{") depth++;
		else if (c === "}") {
			depth--;
			i++;
			if (templateStack.length > 0 && depth === templateStack[templateStack.length - 1]) {
				templateStack.pop();
				mode = "template";
				continue;
			}
			if (depth === 0) return { end: i, sawInterpolation };
			continue;
		}
		i++;
	}
	return { end: -1, sawInterpolation };
}

function isRegexPosition(source: string, i: number): boolean {
	let j = i - 1;
	while (j >= 0 && /\s/.test(source[j])) j--;
	return j < 0 || !/[\w$)\]]/.test(source[j]);
}

function fail(message: string): never {
	throw new WorkflowMetaError(message);
}

function readNativeErrorDetail(error: unknown): { code?: string; message: string } {
	if (!types.isNativeError(error)) return { message: "unknown evaluation error" };
	const codeDesc = Object.getOwnPropertyDescriptor(error, "code");
	const msgDesc = Object.getOwnPropertyDescriptor(error, "message");
	return {
		code: codeDesc && "value" in codeDesc && typeof codeDesc.value === "string" ? codeDesc.value : undefined,
		message: msgDesc && "value" in msgDesc && typeof msgDesc.value === "string" ? msgDesc.value : "unknown evaluation error",
	};
}

function assertPhases(value: unknown): WorkflowPhaseMeta[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) fail("`meta.phases` must be an array of { title, detail?, model? } objects.");
	return value.map((entry, index) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			fail(`\`meta.phases[${index}]\` must be an object with a \`title\`.`);
		}
		const { title, detail, model } = entry as Record<string, unknown>;
		if (typeof title !== "string" || title.trim() === "") fail(`\`meta.phases[${index}].title\` must be a non-empty string.`);
		if (detail !== undefined && typeof detail !== "string") fail(`\`meta.phases[${index}].detail\` must be a string.`);
		if (model !== undefined && typeof model !== "string") fail(`\`meta.phases[${index}].model\` must be a string.`);
		return { title, ...(detail !== undefined ? { detail } : {}), ...(model !== undefined ? { model } : {}) };
	});
}

/** Extract and validate `meta` in an isolated VM realm, returning `meta` and the `export`-stripped body. */
export function extractMeta(source: string): MetaExtraction {
	const declaration = META_DECLARATION.exec(source);
	if (!declaration) {
		fail(`A workflow script must begin with \`export const meta = { name, description }\`.\n${PURE_LITERAL_HINT}`);
	}

	const open = source.indexOf("{", declaration.index + declaration[0].length);
	if (open === -1) fail(`\`export const meta\` must be assigned an object literal.\n${PURE_LITERAL_HINT}`);

	const { end: close, sawInterpolation } = scanObjectLiteral(source, open);
	if (close === -1) fail("`meta` object literal is never closed — check for an unbalanced `{`.");
	if (sawInterpolation) {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: quoting the syntax being rejected
		fail("`meta` must not use template interpolation (`${...}`).\n" + PURE_LITERAL_HINT);
	}

	const fragment = source.slice(open, close);
	let value: unknown;
	try {
		new Script(`"use strict"; (${fragment})`, { filename: "workflow-meta.js" });
		const context = createContext(Object.create(null), {
			codeGeneration: { strings: false, wasm: false },
			microtaskMode: "afterEvaluate",
		});
		const wrapper = `"use strict";
((__eval) => {
  const __stringify = JSON.stringify, __isArray = Array.isArray, __String = String, __TypeError = TypeError;
  try {
    const __value = __eval();
    if (!__value || typeof __value !== "object" || __isArray(__value)) return "N";
    const __json = __stringify(__value, (_key, __v) => {
      if (typeof __v === "function" || typeof __v === "symbol") throw new __TypeError("functions and symbols are not allowed in meta");
      return __v;
    });
    return typeof __json === "string" ? "O:" + __json : "N";
  } catch (__err) {
    try {
      const __msg = __err && typeof __err === "object" && typeof __err.message === "string" ? __err.message : __String(__err);
      return "E:" + __String(__msg);
    } catch {
      return "E:unreadable error";
    }
  }
})(() => (${fragment}))`;

		const serialized = new Script(wrapper, { filename: "workflow-meta.js" }).runInContext(context, { timeout: META_EVAL_TIMEOUT_MS });
		if (typeof serialized !== "string") fail(`\`meta\` must be an object literal.\n${PURE_LITERAL_HINT}`);
		if (serialized.startsWith("E:")) fail(`\`meta\` could not be evaluated: ${serialized.slice(2)}\n${PURE_LITERAL_HINT}`);
		value = serialized.startsWith("O:") ? JSON.parse(serialized.slice(2)) : null;
	} catch (error) {
		if (error instanceof WorkflowMetaError) throw error;
		const { code, message: detail } = readNativeErrorDetail(error);
		if (code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || /timed out|Script execution/i.test(detail)) {
			fail(
				`\`meta\` did not finish evaluating within ${META_EVAL_TIMEOUT_MS}ms — it must be a literal, not a computation.\n${PURE_LITERAL_HINT}`,
			);
		}
		fail(`\`meta\` could not be evaluated: ${detail}\n${PURE_LITERAL_HINT}`);
	}

	if (!value || typeof value !== "object" || Array.isArray(value)) {
		fail(`\`meta\` must be an object literal.\n${PURE_LITERAL_HINT}`);
	}
	const raw = value as Record<string, unknown>;
	if (typeof raw.name !== "string" || raw.name.trim() === "") fail("`meta.name` is required and must be a non-empty string.");
	if (typeof raw.description !== "string" || raw.description.trim() === "") {
		fail("`meta.description` is required and must be a non-empty string.");
	}
	if (raw.whenToUse !== undefined && typeof raw.whenToUse !== "string") fail("`meta.whenToUse` must be a string.");
	const phases = assertPhases(raw.phases);

	const meta: WorkflowMeta = {
		name: raw.name,
		description: raw.description,
		...(raw.whenToUse !== undefined ? { whenToUse: raw.whenToUse as string } : {}),
		...(phases !== undefined ? { phases } : {}),
	};

	// Replace `export` with spaces to preserve source offsets and stack-trace line/column numbers.
	const exportAt = source.indexOf("export", declaration.index);
	const body = `${source.slice(0, exportAt)}      ${source.slice(exportAt + 6)}`;
	return { meta, body };
}

const workflowNames = new Map<string, string>();

/** Display label for a `SubagentWorkflow` call from its script, path, or saved name. */
export function workflowCallName(args: { script?: string; scriptPath?: string; name?: string }): string {
	const source = args.script;
	if (!source) {
		if (args.scriptPath !== undefined) return args.scriptPath.split(/[/\\]/).pop() ?? "workflow";
		return args.name || "workflow";
	}
	const cached = workflowNames.get(source);
	if (cached !== undefined) return cached;
	let name = "workflow";
	try {
		name = extractMeta(source).meta.name;
	} catch {
		/* invalid script still renders a call line */
	}
	workflowNames.set(source, name);
	return name;
}
