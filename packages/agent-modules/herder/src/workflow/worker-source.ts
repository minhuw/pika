// Adapted from the Subagents workflow runtime (MIT; see ./LICENSE).
// Worker thread + null-prototype vm context with realm-native wrappers so script code cannot reach worker globals.
export const SCRIPT_FILENAME = "herder-script.js";

export const WORKER_SOURCE = String.raw`"use strict";
const { parentPort: port, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const { limits: LIMITS, filename: FILENAME, agentKeys: AGENT_KEYS, integrateKeys: INTEGRATE_KEYS, efforts: EFFORTS } = workerData;
const COLLECT = workerData.collect === true;

const fatal = new WeakSet(), sites = new WeakMap();
let RealmError = Error, realmErrors = {}, realmParse = JSON.parse, realmObjectPrototype = Object.prototype;
let realmNewArray = () => [], realmPush = (array, value) => { array.push(value); };

const FRAME = new RegExp(FILENAME.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&") + ":(\\d+):(\\d+)");

function siteOf(stack) {
	if (typeof stack !== "string") return undefined;
	for (const line of stack.split("\n")) {
		if (!/^\s+at /.test(line)) continue;
		const m = FRAME.exec(line);
		if (m && Number(m[1]) >= 1) return { line: Number(m[1]), column: Number(m[2]) };
	}
	return undefined;
}
const callSite = () => siteOf(new Error().stack);

function fail(message, site) {
	const error = new RealmError(message);
	fatal.add(error);
	if (site) sites.set(error, site);
	return error;
}

let nextCallId = 1;
const pending = new Map();

function callHost(method, payload, site) {
	return new Promise((resolve, reject) => {
		const callId = nextCallId++;
		pending.set(callId, { resolve, reject, site });
		port.postMessage({ type: "call", callId, method, payload, site });
	});
}

port.on("message", (msg) => {
	if (!msg || msg.type !== "response") return;
	const waiter = pending.get(msg.callId);
	if (!waiter) return;
	pending.delete(msg.callId);
	if (msg.ok) {
		try { waiter.resolve(msg.valueJson === undefined ? undefined : realmParse(msg.valueJson)); }
		catch { waiter.reject(fail("The host returned a value that is not JSON.", waiter.site)); }
		return;
	}
	waiter.reject(fail(typeof msg.error === "string" && msg.error ? msg.error : "The host rejected the call.", waiter.site));
});

const boundaryError = (what, path) => new Error("Cannot pass " + what + " across the script boundary (at " + path + ").");

function assertBoundary(value, path, seen, allowUndefined) {
	if (value === null) return;
	const kind = typeof value;
	if (kind === "string" || kind === "boolean") return;
	if (kind === "number") { if (!Number.isFinite(value)) throw boundaryError("a non-finite number", path); return; }
	if (kind === "undefined") { if (allowUndefined) return; throw boundaryError("undefined", path); }
	if (kind !== "object") throw boundaryError("a " + kind, path);
	if (seen.has(value)) throw boundaryError("a circular structure", path);
	seen.add(value);
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (!Object.prototype.hasOwnProperty.call(value, i)) throw boundaryError("a sparse array", path + "[" + i + "]");
			assertBoundary(value[i], path + "[" + i + "]", seen, false);
		}
	} else {
		const proto = Object.getPrototypeOf(value);
		if (proto !== null && proto !== realmObjectPrototype && proto !== Object.prototype) throw boundaryError("a non-plain object", path);
		for (const k of Object.keys(value)) assertBoundary(value[k], path + "." + k, seen, true);
	}
	seen.delete(value);
}

function toData(value, path) {
	assertBoundary(value, path, new Set(), true);
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function problem(message, site) {
	if (!COLLECT) throw fail(message, site);
	port.postMessage({ type: "problem", message, line: site && site.line, column: site && site.column });
}
const warning = (message, site) => { if (COLLECT) port.postMessage({ type: "problem", message, line: site && site.line, column: site && site.column, severity: "warning" }); };

const isText = (v) => typeof v === "string" && v.trim() !== "";
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const TEXT_CHECK = [isText, "a non-empty string"];
const BOOL_CHECK = [(v) => typeof v === "boolean", "a boolean"];
const POS_CHECK = [(v) => typeof v === "number" && Number.isFinite(v) && v > 0, "a positive number"];

const AGENT_CHECKS = {
	id: TEXT_CHECK, label: TEXT_CHECK, phase: TEXT_CHECK, task: TEXT_CHECK, role: TEXT_CHECK, base: TEXT_CHECK,
	effort: [(v) => EFFORTS.includes(v), "one of " + EFFORTS.join(", ")],
	write: BOOL_CHECK, fresh: BOOL_CHECK,
	schema: [isPlainObject, "a JSON Schema object"],
	gate: [(v) => isText(v) || (Array.isArray(v) && v.length > 0 && v.every(isText)), "a check id or a non-empty array of check ids"],
	timeoutMs: POS_CHECK, stallMs: POS_CHECK,
};
const INTEGRATE_CHECKS = {
	message: TEXT_CHECK, task: TEXT_CHECK,
	checks: [(v) => Array.isArray(v) && v.every(isText), "an array of check ids"],
};

function readOptions(what, opts, keys, checks, site) {
	const out = {};
	if (opts === undefined || opts === null) return out;
	if (!isPlainObject(opts)) { problem(what + " expects opts to be an object.", site); return out; }
	for (const key of Object.keys(opts)) {
		const value = opts[key];
		if (!keys.includes(key)) { problem(what + " opts." + key + " is not a recognised option. Supported: " + keys.join(", ") + ".", site); continue; }
		if (value === undefined) continue;
		if (!checks[key][0](value)) { problem(what + " opts." + key + " must be " + checks[key][1] + ".", site); continue; }
		try { out[key] = toData(value, what + " opts." + key); } catch (error) { problem(error.message, site); }
	}
	return out;
}

let agentCount = 0, branches = 0;

async function agent(prompt, opts) {
	const site = callSite();
	if (!isText(prompt)) problem("agent(prompt) requires a non-empty string prompt.", site);
	const options = readOptions("agent()", opts, AGENT_KEYS, AGENT_CHECKS, site);
	if (++agentCount > LIMITS.agentsPerLaunch) throw fail("agent() exceeded the limit of " + LIMITS.agentsPerLaunch + " agents per launch.", site);
	return callHost("agent", { prompt: typeof prompt === "string" ? prompt : String(prompt), opts: options }, site);
}

async function integrate(source, opts) {
	const site = callSite();
	let from = source;
	if (isPlainObject(source)) {
		if (!isText(source.key)) problem("integrate(source) expects a step result (with a key) or a commit.", site);
		try { from = toData(source, "integrate() source"); } catch (error) { problem(error.message, site); from = { key: String(source.key) }; }
	} else if (!isText(source)) {
		problem("integrate(source) expects a step result (with a key) or a commit.", site);
		from = String(source);
	}
	if (!isPlainObject(opts) || !isText(opts.message)) problem("integrate() opts.message is required and must be a non-empty string.", site);
	const options = readOptions("integrate()", opts, INTEGRATE_KEYS, INTEGRATE_CHECKS, site);
	if (options.message === undefined) options.message = "(missing message)";
	if (branches > 0) warning("integrate() was called while a parallel() or pipeline() call was still running. On a resumed launch concurrent branches can integrate in a different order, so later steps rerun; integrate from the top level, one task after another.", site);
	return callHost("integrate", { source: from, opts: options }, site);
}

function toList(value, what, site) {
	if (!Array.isArray(value)) throw fail(what + " expects an array.", site);
	const length = value.length >>> 0;
	if (length > LIMITS.itemsPerCall) throw fail(what + " was given " + length + " items, over the limit of " + LIMITS.itemsPerCall + ".", site);
	const out = [];
	for (let i = 0; i < length; i++) out.push(value[i]);
	return out;
}

function toRealmArray(items) {
	const array = realmNewArray();
	for (const item of items) realmPush(array, item);
	return array;
}

function describe(value) {
	if (typeof value === "string") return value;
	if (value && typeof value === "object" && typeof value.message === "string") return value.message;
	try { const json = JSON.stringify(value); if (json !== undefined) return json; } catch {}
	return String(value);
}

const itemFailed = (what, index, error) => { port.postMessage({ type: "log", message: what + " item " + index + " failed: " + describe(error) }); return null; };

async function runBranch(items, what, fn) {
	branches++;
	try { return toRealmArray(await Promise.all(items.map((item, index) => fn(item, index).catch((e) => { if (fatal.has(e)) throw e; return itemFailed(what, index, e); })))); }
	finally { branches--; }
}

async function parallel(thunks) {
	const site = callSite(), list = toList(thunks, "parallel(thunks)", site);
	for (let i = 0; i < list.length; i++) if (typeof list[i] !== "function") throw fail("parallel(thunks) expects an array of functions; item " + i + " is not one.", site);
	return runBranch(list, "parallel()", async (thunk) => thunk());
}

async function pipeline(items, ...stages) {
	const site = callSite(), list = toList(items, "pipeline(items, ...stages)", site);
	for (let i = 0; i < stages.length; i++) if (typeof stages[i] !== "function") throw fail("pipeline(items, ...stages) expects functions; stage " + i + " is not one.", site);
	return runBranch(list, "pipeline()", async (item, index) => {
		let value = item;
		for (const stage of stages) value = await stage(value, item, index);
		return value;
	});
}

function phase(title) {
	if (!isText(title)) { problem("phase(title) requires a non-empty string.", callSite()); return; }
	port.postMessage({ type: "phase", title });
}
const log = (message) => port.postMessage({ type: "log", message: describe(message) });

const unawaited = new Map();
const track = (promise) => { unawaited.set(promise, callSite()); };
const observe = (promise) => { unawaited.delete(promise); };

const PRELUDE = [
	"(function () {",
	"  const RealDate = globalThis.Date, RealError = Error, defineProperty = Object.defineProperty;",
	"  const die = (what) => { const e = new RealError(what + ' is unavailable in Herder scripts (it breaks resume). Pass timestamps or seeds through args.'); defineProperty(e, 'name', { value: 'DeterminismError', writable: true, configurable: true }); throw e; };",
	"  const define = (t, k, v) => defineProperty(t, k, { value: v, writable: false, configurable: false });",
	"  const Date = function Date(...rest) { if (new.target === undefined) return die('Date()'); if (!rest.length) return die('new Date()'); return Reflect.construct(RealDate, rest, new.target); };",
	"  define(Date, 'prototype', RealDate.prototype); define(Date, 'UTC', RealDate.UTC); define(Date, 'parse', RealDate.parse);",
	"  define(Date, 'now', function now() { return die('Date.now()'); }); define(RealDate.prototype, 'constructor', Date); define(globalThis, 'Date', Date);",
	"  define(Math, 'random', function random() { return die('Math.random()'); });",
	"  for (const name of ['WeakRef', 'FinalizationRegistry', 'Intl', 'Temporal', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Atomics', 'WebAssembly',",
	"    'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array',",
	"    'Float64Array', 'BigInt64Array', 'BigUint64Array']) delete globalThis[name];",
	"})();",
].join("\n");

function report(type, error) {
	const site = (error !== null && typeof error === "object" && sites.get(error)) || siteOf(error && error.stack);
	let name;
	try { if (error !== null && typeof error === "object" && typeof error.name === "string") name = error.name; } catch {}
	port.postMessage({ type, message: describe(error), line: site && site.line, column: site && site.column, exception: { name, fatal: fatal.has(error) } });
}

const EXPOSE = [
	"(function (track, observe) {",
	"  class Call extends Promise {",
	"    static get [Symbol.species]() { return Promise; }",
	"    then(onFulfilled, onRejected) { observe(this); return super.then(onFulfilled, onRejected); }",
	"  }",
	"  Object.freeze(Call.prototype); Object.freeze(Call);",
	"  return function (impl, name, async) {",
	"    const holder = async",
	"      ? { [name]: function (...rest) { const call = new Call((resolve, reject) => impl(rest, resolve, reject)); track(call); return call; } }",
	"      : { [name]: function (...rest) { return impl(rest); } };",
	"    Object.defineProperty(globalThis, name, { value: holder[name], writable: false, enumerable: true, configurable: false });",
	"  };",
	"})",
].join("\n");

function toRealm(error) {
	if (error === null || typeof error !== "object" || !(error instanceof Error)) return error;
	const Ctor = Object.prototype.hasOwnProperty.call(realmErrors, error.name) ? realmErrors[error.name] : RealmError;
	const copy = new Ctor(error.message);
	if (fatal.has(error)) fatal.add(copy);
	if (sites.has(error)) sites.set(copy, sites.get(error));
	return copy;
}

async function main() {
	const context = vm.createContext(Object.create(null), { name: "herder-script", codeGeneration: { strings: false, wasm: false } });
	vm.runInContext("delete globalThis.console;\n" + PRELUDE, context);
	RealmError = vm.runInContext("Error", context);
	realmErrors = vm.runInContext("({ Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError })", context);
	const expose = vm.runInContext(EXPOSE, context)(track, observe);
	for (const [name, fn] of Object.entries({ agent, integrate, parallel, pipeline })) {
		expose((rest, resolve, reject) => {
			let result;
			try { result = fn.apply(undefined, rest); } catch (error) { reject(toRealm(error)); return; }
			result.then(resolve, (error) => reject(toRealm(error)));
		}, name, true);
	}
	for (const [name, fn] of Object.entries({ phase, log })) {
		expose((rest) => { try { fn.apply(undefined, rest); } catch (error) { throw toRealm(error); } }, name, false);
	}
	realmParse = vm.runInContext("JSON.parse", context);
	realmObjectPrototype = vm.runInContext("Object.prototype", context);
	realmNewArray = vm.runInContext("(() => [])", context);
	realmPush = vm.runInContext("((a, v) => { a.push(v); })", context);
	const args = workerData.argsJson === undefined ? undefined : realmParse(workerData.argsJson);
	vm.runInContext("(v => Object.defineProperty(globalThis, 'args', { value: v, writable: false, enumerable: true, configurable: false }))", context)(args);

	const script = new vm.Script("(async () => {\n" + workerData.source + "\n})()", { filename: FILENAME, lineOffset: -1 });
	const value = await script.runInContext(context);
	if (unawaited.size > 0 || pending.size > 0) {
		const site = unawaited.values().next().value;
		port.postMessage({ type: "error", message: "The script returned while calls were still pending or never awaited; await every agent(), integrate(), parallel(), and pipeline() call.", line: site && site.line, column: site && site.column });
		return;
	}
	let resultJson;
	try { resultJson = value === undefined ? undefined : JSON.stringify(toData(value, "the script result")); }
	catch (error) { port.postMessage({ type: "error", message: error.message }); return; }
	port.postMessage({ type: "complete", resultJson });
}

process.on("unhandledRejection", (error) => report("error", error));
main().catch((error) => report("error", error));
`;
