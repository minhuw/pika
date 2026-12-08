/**
 * worker-source.ts — Inlined JS executed inside the workflow worker thread and null-prototype VM realm.
 */

import { MODEL_OVERRIDE_ERROR } from "../invocation-config.js";

/** Single-line prelude run ahead of the script body (must stay 1 line for `lineOffset: -1` stack traces). */
const DETERMINISM_PRELUDE =
	"const Date = (function () {" +
	" const RealDate = globalThis.Date;" +
	" const die = function (what) {" +
	' throw new Error(what + " is unavailable in workflow scripts (breaks resume).' +
	' Stamp results after the workflow returns, or pass timestamps via `args`.");' +
	" };" +
	' RealDate.now = function () { return die("Date.now()"); };' +
	' Math.random = function () { return die("Math.random()"); };' +
	" return class WorkflowDate extends RealDate {" +
	' constructor() { if (arguments.length === 0) die("new Date()"); super(...arguments); }' +
	" };" +
	"})();";

/** Evaluates inside the VM context upfront to capture intrinsics and construct realm-native wrappers. */
const REALM_HELPERS_SOURCE = [
	'"use strict";',
	"(function () {",
	"  const RealmPromise = Promise, defineProperty = Object.defineProperty, freeze = Object.freeze;",
	"  const wrapAsync = (impl, name) => ({ [name]: function (...rest) { return new RealmPromise((resolve, reject) => impl(rest, resolve, reject)); } })[name];",
	"  const wrapSync = (impl, name) => ({ [name]: function (...rest) { return impl(rest); } })[name];",
	"  return {",
	"    Error,",
	"    errors: { Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError },",
	"    ObjectPrototype: Object.prototype,",
	"    parse: JSON.parse,",
	"    newArray: () => [],",
	"    push: (array, value) => defineProperty(array, array.length, { value, writable: true, enumerable: true, configurable: true }),",
	"    wrapAsync,",
	"    wrapSync,",
	"    makeConsole: (impl) => freeze({ log: wrapSync(impl, 'log'), info: wrapSync(impl, 'info'), warn: wrapSync(impl, 'warn'), error: wrapSync(impl, 'error'), debug: wrapSync(impl, 'debug') }),",
	"    makeBudget: (spentImpl, remainingImpl) => freeze({ total: null, spent: wrapSync(spentImpl, 'spent'), remaining: wrapSync(remainingImpl, 'remaining') }),",
	"    defineGlobal: (name, value) => defineProperty(globalThis, name, { value, writable: false, enumerable: true, configurable: false }),",
	"  };",
	"})()",
].join("\n");

export const WORKER_SOURCE = `"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const port = parentPort;
const ITEM_CAP = workerData.itemCap;
const PRELUDE = ${JSON.stringify(DETERMINISM_PRELUDE)};
const REALM_HELPERS = ${JSON.stringify(REALM_HELPERS_SOURCE)};

let nextCallId = 1;
const pendingCalls = new Map();
const fatalErrors = new WeakSet();
let spentOutput = 0;

function callHost(method, payload) {
	flushProgress();
	return new Promise((resolve, reject) => {
		const callId = nextCallId++;
		pendingCalls.set(callId, { resolve, reject });
		port.postMessage({ type: "call", callId, method, payload });
	});
}

port.on("message", (message) => {
	if (!message || message.type !== "response") return;
	if (typeof message.spent === "number") spentOutput = message.spent;
	const waiter = pendingCalls.get(message.callId);
	if (!waiter) return;
	pendingCalls.delete(message.callId);
	if (message.ok) return waiter.resolve(message.value);
	const error = new Error(message.error || "The workflow host rejected the call.");
	if (message.fatal) fatalErrors.add(error);
	waiter.reject(error);
});

const isFatal = (error) => !!(error !== null && typeof error === "object" && fatalErrors.has(error));

let progressQueue = [];
let flushTimer = null;

function emit(entry) {
	progressQueue.push(entry);
	if (flushTimer === null) flushTimer = setTimeout(flushProgress, 0);
}

function flushProgress() {
	if (flushTimer !== null) {
		clearTimeout(flushTimer);
		flushTimer = null;
	}
	if (progressQueue.length === 0) return;
	const batch = progressQueue;
	progressQueue = [];
	port.postMessage({ type: "progress", entries: batch });
}

let realmObjectPrototype = null;
let realmParse = null;
let rootScope = null;
let realmContext = null;
let nestedCount = 0;

const boundaryError = (what, path) => new Error("Cannot pass " + what + " across the workflow VM boundary (at " + path + ").");

function assertBoundary(value, path, seen) {
	if (value === null) return;
	const kind = typeof value;
	if (kind === "string" || kind === "boolean") return;
	if (kind === "number") {
		if (!Number.isFinite(value)) throw boundaryError("a non-finite number", path);
		return;
	}
	if (kind === "undefined") {
		if (path === "the workflow result") return;
		throw boundaryError("undefined", path);
	}
	if (kind === "bigint") throw boundaryError("a BigInt", path);
	if (kind === "symbol") throw boundaryError("a symbol", path);
	if (kind === "function") throw boundaryError("a function", path);
	if (kind !== "object") throw boundaryError("a " + kind, path);

	if (seen.has(value)) throw boundaryError("a circular structure", path);
	seen.add(value);

	if (Object.getOwnPropertySymbols(value).length > 0) throw boundaryError("an object with symbol keys", path);

	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (!Object.prototype.hasOwnProperty.call(value, i)) throw boundaryError("a sparse array", path + "[" + i + "]");
			assertBoundary(value[i], path + "[" + i + "]", seen);
		}
		seen.delete(value);
		return;
	}

	const prototype = Object.getPrototypeOf(value);
	if (prototype !== null && prototype !== realmObjectPrototype && prototype !== Object.prototype) {
		throw boundaryError("a non-plain object", path);
	}
	for (const key of Object.keys(value)) assertBoundary(value[key], path + "." + key, seen);
	seen.delete(value);
}

function checkBoundary(value, path) {
	assertBoundary(value, path, new Set());
	return value;
}

let realmNewArray = null;
let realmPush = null;
let realmHelpers = null;
let RealmError = Error;
let realmErrors = {};

function toRealmArray(items) {
	const array = realmNewArray();
	for (let i = 0; i < items.length; i++) realmPush(array, items[i]);
	return array;
}

function toRealmError(error) {
	if (error === null || typeof error !== "object" || !(error instanceof Error)) return error;
	const Ctor = Object.prototype.hasOwnProperty.call(realmErrors, error.name) ? realmErrors[error.name] : RealmError;
	const copy = new Ctor(error.message);
	if (fatalErrors.has(error)) fatalErrors.add(copy);
	return copy;
}

function toRealmValue(value) {
	if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
	if (value instanceof Error) return toRealmError(value);
	if (value instanceof Object) {
		if (typeof value === "function") throw new Error("Cannot pass a worker function across the workflow VM boundary.");
		return realmParse(JSON.stringify(value));
	}
	return value;
}

function wrapAsyncFn(fn, name) {
	return realmHelpers.wrapAsync((rest, resolve, reject) => {
		let result;
		try {
			result = fn.apply(undefined, rest);
		} catch (error) {
			reject(toRealmError(error));
			return;
		}
		Promise.resolve(result).then(
			(value) => {
				try {
					resolve(toRealmValue(value));
				} catch (error) {
					reject(toRealmError(error));
				}
			},
			(error) => reject(toRealmError(error))
		);
	}, name);
}

function wrapSyncFn(fn, name) {
	return realmHelpers.wrapSync((rest) => {
		try {
			return toRealmValue(fn.apply(undefined, rest));
		} catch (error) {
			throw toRealmError(error);
		}
	}, name);
}

function toList(value, what) {
	if (!Array.isArray(value)) throw new Error(what + " expects an array.");
	const length = value.length >>> 0;
	if (length > ITEM_CAP) throw new Error(what + " was given " + length + " items, over the limit of " + ITEM_CAP + ".");
	const out = [];
	for (let i = 0; i < length; i++) out.push(value[i]);
	return out;
}

function requireText(value, what) {
	if (typeof value !== "string" || value.trim() === "") throw new Error(what + " requires a non-empty string.");
	return value;
}

const optionalText = (value, what) => (value === undefined || value === null ? undefined : requireText(value, what));

const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const AGENT_OPTIONS = ["label", "phase", "agentType", "isolation", "gate", "resume", "effort", "schema"];
const UNSUPPORTED_AGENT_OPTIONS = {};
const RESUME_CONFLICTS = [
	["agentType", "agent() opts.resume and opts.agentType are mutually exclusive: a resumed agent keeps the agent type it was started with."],
	["isolation", "agent() opts.resume and opts.isolation are mutually exclusive: a resumed agent keeps the working tree it was started in."],
	["effort", "agent() opts.resume and opts.effort are mutually exclusive: a resumed agent keeps the reasoning effort it was started with."],
	["schema", "agent() opts.resume and opts.schema are mutually exclusive: a resumed child re-prompts the session it already had, whose tool set was fixed when it started — it has no StructuredOutput tool to answer through."],
	["gate", "agent() opts.gate cannot be combined with opts.resume."],
];

let nextPhaseIndex = 0;

function makeScope(name, depth) {
	const scope = {
		name,
		depth,
		prefix: name === undefined ? "" : "\u25b8 " + name,
		ambientPhaseIndex: undefined,
		ambientPhaseTitle: undefined,
		phaseIndexByTitle: new Map(),
	};
	scope.agent = wrapAsyncFn((prompt, opts) => agentIn(scope, prompt, opts), "agent");
	scope.phase = wrapSyncFn((title) => phaseIn(scope, title), "phase");
	scope.log = wrapSyncFn((message) => logIn(scope, message), "log");
	scope.workflow = wrapAsyncFn((ref, args) => workflowIn(scope, ref, args), "workflow");
	scope.console = makeConsole(scope);
	return scope;
}

const scopedTitle = (scope, title) =>
	scope.prefix === "" ? title : title === undefined ? scope.prefix : scope.prefix + " \u203a " + title;

function definePhaseIn(scope, title) {
	let index = scope.phaseIndexByTitle.get(title);
	if (index !== undefined) return index;
	index = nextPhaseIndex++;
	scope.phaseIndexByTitle.set(title, index);
	emit({ type: "workflow_phase", index, title: scopedTitle(scope, title) });
	return index;
}

function phaseIn(scope, title) {
	const text = requireText(title, "phase(title)");
	scope.ambientPhaseIndex = definePhaseIn(scope, text);
	scope.ambientPhaseTitle = scopedTitle(scope, text);
}

function describe(value) {
	if (typeof value === "string") return value;
	if (value && typeof value === "object" && typeof value.message === "string" && typeof value.stack === "string") {
		return value.message;
	}
	try {
		const json = JSON.stringify(value);
		if (json !== undefined) return json;
	} catch {}
	return String(value);
}

const logPrefix = (scope) => (scope.prefix === "" ? "" : scope.prefix + ": ");
const logIn = (scope, message) => emit({ type: "workflow_log", message: logPrefix(scope) + describe(message) });

function makeConsole(scope) {
	return realmHelpers.makeConsole((rest) => {
		try {
			emit({ type: "workflow_log", message: logPrefix(scope) + rest.map(describe).join(" ") });
		} catch (error) {
			throw toRealmError(error);
		}
	});
}

async function agentIn(scope, prompt, opts) {
	const text = requireText(prompt, "agent(prompt)");
	const options = opts === undefined || opts === null ? {} : opts;
	if (typeof options !== "object" || Array.isArray(options)) {
		throw new Error("agent(prompt, opts) expects opts to be an object.");
	}
	if ("model" in options) throw new Error(${JSON.stringify(MODEL_OVERRIDE_ERROR)});

	for (const key of Object.keys(options)) {
		if (AGENT_OPTIONS.indexOf(key) !== -1) continue;
		const why = UNSUPPORTED_AGENT_OPTIONS[key];
		throw new Error(
			why !== undefined
				? "agent() opts." + key + " is not supported here: " + why
				: "agent() opts." + key + " is not a recognised option. Supported: " + AGENT_OPTIONS.join(", ") + "."
		);
	}

	const label = optionalText(options.label, "agent() opts.label");
	const phaseName = optionalText(options.phase, "agent() opts.phase");
	const agentType = optionalText(options.agentType, "agent() opts.agentType");
	const isolation = optionalText(options.isolation, "agent() opts.isolation");
	if (isolation !== undefined && isolation !== "worktree") {
		throw new Error('agent() opts.isolation must be "worktree".');
	}
	const gate = optionalText(options.gate, "agent() opts.gate");
	const resume = optionalText(options.resume, "agent() opts.resume");
	const effort = optionalText(options.effort, "agent() opts.effort");
	const schema = options.schema;
	if (schema !== undefined) {
		if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
			throw new Error("agent() opts.schema must be a JSON Schema object.");
		}
		checkBoundary(schema, "agent() opts.schema");
	}
	if (effort !== undefined && EFFORT_LEVELS.indexOf(effort) === -1) {
		throw new Error("agent() opts.effort must be one of: " + EFFORT_LEVELS.join(", ") + ".");
	}

	if (resume !== undefined) {
		const resolved = { agentType, isolation, effort, schema, gate };
		for (const [k, msg] of RESUME_CONFLICTS) {
			if (resolved[k] !== undefined) throw new Error(msg);
		}
	}

	const phaseIndex = phaseName !== undefined ? definePhaseIn(scope, phaseName) : scope.ambientPhaseIndex;
	const phaseTitle = phaseName !== undefined ? scopedTitle(scope, phaseName) : scope.ambientPhaseTitle;

	const result = await callHost("agent", { prompt: text, label, agentType, isolation, phaseIndex, phaseTitle, gate, resume, effort, schema });
	if (result === undefined || result === null) return null;
	if (schema === undefined) return result;
	try {
		return realmParse(result);
	} catch {
		logIn(scope, "agent(): the host returned a structured result that is not JSON");
		return null;
	}
}

async function parallel(thunks) {
	const list = toList(thunks, "parallel(thunks)");
	for (let i = 0; i < list.length; i++) {
		if (typeof list[i] !== "function") {
			throw new Error("parallel(thunks) expects an array of functions; item " + i + " is not one.");
		}
	}
	const settled = await Promise.all(
		list.map(async (thunk) => {
			try {
				return await thunk();
			} catch (error) {
				if (isFatal(error)) throw error;
				return null;
			}
		})
	);
	return toRealmArray(settled);
}

async function pipeline(items, ...stages) {
	const list = toList(items, "pipeline(items, ...stages)");
	for (let i = 0; i < stages.length; i++) {
		if (typeof stages[i] !== "function") {
			throw new Error("pipeline(items, ...stages) expects stages to be functions; stage " + i + " is not one.");
		}
	}
	const settled = await Promise.all(
		list.map(async (item, index) => {
			let value = item;
			for (let s = 0; s < stages.length; s++) {
				try {
					value = await stages[s](value, item, index);
				} catch (error) {
					if (isFatal(error)) throw error;
					return null;
				}
			}
			return value;
		})
	);
	return toRealmArray(settled);
}

async function workflowIn(scope, nameOrRef, args) {
	if (scope.depth > 0) {
		throw new Error(
			"workflow() cannot be nested more than one level deep — you are already inside the workflow '" +
				scope.name + "'. Call the agents inline instead."
		);
	}

	let ref;
	if (typeof nameOrRef === "string") {
		if (nameOrRef.trim() === "") throw new Error("workflow(nameOrRef) expects a non-empty name.");
		ref = { name: nameOrRef };
	} else if (nameOrRef && typeof nameOrRef === "object" && !Array.isArray(nameOrRef)) {
		const scriptPath = optionalText(nameOrRef.scriptPath, "workflow() scriptPath");
		const name = optionalText(nameOrRef.name, "workflow() name");
		if (scriptPath === undefined && name === undefined) {
			throw new Error("workflow({ ... }) expects a \`name\` or a \`scriptPath\`.");
		}
		ref = { name, scriptPath };
	} else {
		throw new Error("workflow(nameOrRef) expects a saved workflow name or { scriptPath }.");
	}

	const label = ref.name !== undefined ? ref.name : ref.scriptPath;
	if (args !== undefined) checkBoundary(args, 'workflow("' + label + '") args');
	const childArgs = args === undefined ? undefined : realmParse(JSON.stringify(args));

	if (nestedCount >= workerData.nestedCap) {
		const error = new Error("Workflow exceeded its cap of " + workerData.nestedCap + " nested workflow() calls.");
		fatalErrors.add(error);
		throw error;
	}
	nestedCount++;

	let loaded;
	try {
		loaded = await callHost("workflow", ref);
	} catch (error) {
		if (isFatal(error)) throw error;
		throw new Error('workflow("' + label + '"): ' + describe(error));
	}

	const child = makeScope(loaded.name, scope.depth + 1);
	child.ambientPhaseIndex = definePhaseIn(child, undefined);
	child.ambientPhaseTitle = scopedTitle(child, undefined);

	let run;
	try {
		const compiled = new vm.Script(
			"(async (agent, phase, log, workflow, console, args) => {" + PRELUDE + "\\n" + loaded.body + "\\n})",
			{ filename: "workflow:" + loaded.name + ".js", lineOffset: -1 }
		);
		run = compiled.runInContext(realmContext);
	} catch (error) {
		throw new Error('workflow("' + label + '"): ' + describe(error));
	}

	const value = await run(child.agent, child.phase, child.log, child.workflow, child.console, childArgs);
	checkBoundary(value, 'the result of workflow("' + label + '")');
	return value;
}

const makeBudget = () => realmHelpers.makeBudget(() => spentOutput, () => Infinity);

async function main() {
	// Null-prototype sandbox prevents walking globalThis.constructor.constructor into worker realm.
	const context = vm.createContext(Object.create(null), {
		name: "workflow",
		codeGeneration: { strings: false, wasm: false },
	});
	vm.runInContext("delete globalThis.console;", context);

	realmContext = context;
	realmHelpers = vm.runInContext(REALM_HELPERS, context);
	RealmError = realmHelpers.Error;
	realmErrors = realmHelpers.errors;
	realmObjectPrototype = realmHelpers.ObjectPrototype;
	realmNewArray = realmHelpers.newArray;
	realmPush = realmHelpers.push;
	realmParse = realmHelpers.parse;

	rootScope = makeScope(undefined, 0);
	realmHelpers.defineGlobal("agent", rootScope.agent);
	realmHelpers.defineGlobal("parallel", wrapAsyncFn(parallel, "parallel"));
	realmHelpers.defineGlobal("pipeline", wrapAsyncFn(pipeline, "pipeline"));
	realmHelpers.defineGlobal("phase", rootScope.phase);
	realmHelpers.defineGlobal("log", rootScope.log);
	realmHelpers.defineGlobal("workflow", rootScope.workflow);
	realmHelpers.defineGlobal("budget", makeBudget());
	realmHelpers.defineGlobal("console", rootScope.console);
	realmHelpers.defineGlobal("meta", realmParse(workerData.metaJson));
	realmHelpers.defineGlobal("args", workerData.argsJson === undefined ? undefined : realmParse(workerData.argsJson));

	const script = new vm.Script("(async () => {" + PRELUDE + "\\n" + workerData.body + "\\n})()", {
		filename: "workflow.js",
		lineOffset: -1,
	});

	const value = await script.runInContext(context);
	checkBoundary(value, "the workflow result");
	flushProgress();
	port.postMessage({ type: "complete", resultJson: value === undefined ? undefined : JSON.stringify(value) });
}

main().catch((error) => {
	flushProgress();
	port.postMessage({
		type: "error",
		message: error && error.message ? String(error.message) : String(error),
		stack: error && error.stack ? String(error.stack) : undefined,
	});
});
`;
