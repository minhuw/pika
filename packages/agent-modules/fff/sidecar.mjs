import fs from "node:fs";
import path from "node:path";

const MAX_AUX = 16;
const DEFAULT_WAIT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_DEAD_HANDLES = 64;
const parsedMaxDeadHandles = Number.parseInt(process.env.PI_FFF_MAX_DEAD_HANDLES ?? "", 10);
const MAX_DEAD_HANDLES = Number.isFinite(parsedMaxDeadHandles) && parsedMaxDeadHandles >= 1 ? parsedMaxDeadHandles : DEFAULT_MAX_DEAD_HANDLES;

process.on("disconnect", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

const entries = new Map();
const pending = new Map();

let dbDisabled = false;
let lastDbFallbackError;
let lastDbPathsKey = null;
let lastTick = 0;
let fileFinderPromise = null;
let deadHandleCount = 0;
let inFlightRpcCount = 0;
let recycleScheduled = false;

const makeConfigKey = (params) =>
	JSON.stringify({
		enableHomeDirScanning: Boolean(params.enableHomeDirScanning),
		enableFsRootScanning: Boolean(params.enableFsRootScanning),
		followSymlinks: Boolean(params.followSymlinks),
		frecencyDbPath: params.frecencyDbPath ?? null,
		historyDbPath: params.historyDbPath ?? null,
	});

const makeDbPathsKey = (params) =>
	JSON.stringify({
		frecencyDbPath: params.frecencyDbPath ?? null,
		historyDbPath: params.historyDbPath ?? null,
	});

function resetDbFallback() {
	dbDisabled = false;
	lastDbFallbackError = undefined;
	lastDbPathsKey = null;
}

function buildEnsureResult(root, created) {
	return dbDisabled && lastDbFallbackError !== undefined ? { root, created, dbFallbackError: lastDbFallbackError } : { root, created };
}

function nextTick() {
	const now = Date.now();
	lastTick = now > lastTick ? now : lastTick + 1;
	return lastTick;
}

async function loadFileFinder() {
	if (!fileFinderPromise) {
		fileFinderPromise = import("@ff-labs/fff-node").then((mod) => mod.FileFinder);
		fileFinderPromise.catch(() => {
			fileFinderPromise = null;
		});
	}
	return fileFinderPromise;
}

function canonicalizeRoot(p) {
	const resolved = path.resolve(p);
	try {
		return fs.realpathSync.native(resolved);
	} catch {
		return resolved;
	}
}

function coversRoot(entryRoot, target) {
	return entryRoot === target || target.startsWith(entryRoot.endsWith(path.sep) ? entryRoot : entryRoot + path.sep);
}

function isLinkedGitWorktree(root) {
	let current = root;
	while (true) {
		try {
			return fs.statSync(path.join(current, ".git")).isFile();
		} catch {
			// Walk up to parent directory.
		}
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

function readGitHeadState(root) {
	try {
		const dotGit = path.join(root, ".git");
		const stat = fs.statSync(dotGit);
		let gitdir;
		if (stat.isDirectory()) {
			gitdir = dotGit;
		} else if (stat.isFile()) {
			const match = fs.readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m);
			if (!match?.[1]) return null;
			gitdir = path.resolve(root, match[1].trim());
		} else {
			return null;
		}
		return fs.readFileSync(path.join(gitdir, "HEAD"), "utf8").trim();
	} catch {
		return null;
	}
}

function retireEntry(entry) {
	if (!entry || entry.retired) return;
	entry.retired = true;
	deadHandleCount++;
}

function sweepMissingRoots() {
	for (const [root, entry] of entries.entries()) {
		if (!fs.existsSync(entry.root)) {
			entries.delete(root);
			retireEntry(entry);
		}
	}
}

async function refreshEntryIfHeadChanged(entry, waitTimeoutMs) {
	while (true) {
		if (entry.finder.isDestroyed) return;
		const currentHead = readGitHeadState(entry.root);
		const headChanged = currentHead !== null && entry.headState !== null && currentHead !== entry.headState;

		if (entry.refreshPromise) {
			if (headChanged) entry.rescanRequested = true;
			await entry.refreshPromise;
			continue;
		}
		if (!headChanged && !entry.rescanRequested) return;

		const previousHead = entry.headState;
		const targetHead = currentHead !== null ? currentHead : entry.headState;
		entry.rescanRequested = false;
		entry.headState = targetHead;

		const task = (async () => {
			const scanRes = entry.finder.scanFiles();
			if (scanRes && scanRes.ok === false) throw new Error(scanRes.error ?? "scanFiles failed");
			const waitRes = await entry.finder.waitForScan(waitTimeoutMs);
			if (waitRes && waitRes.ok === false) throw new Error(waitRes.error ?? "waitForScan failed");
		})();
		entry.refreshPromise = task;
		try {
			await task;
		} catch (err) {
			if (entry.headState === targetHead) entry.headState = previousHead;
			throw err;
		} finally {
			if (entry.refreshPromise === task) entry.refreshPromise = null;
		}
	}
}

async function finishEnsure(entry, created, waitTimeoutMs) {
	await refreshEntryIfHeadChanged(entry, waitTimeoutMs);
	entry.lastUsed = nextTick();
	return buildEnsureResult(entry.root, created);
}

function evictAuxIfNeeded() {
	while (true) {
		let unpinnedCount = 0;
		let oldest = null;
		for (const entry of entries.values()) {
			if (entry.pinned) continue;
			unpinnedCount++;
			if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry;
		}
		if (unpinnedCount <= MAX_AUX || !oldest) break;
		entries.delete(oldest.root);
		retireEntry(oldest);
	}
}

async function ensureEntry(params) {
	if (!params || typeof params.basePath !== "string" || params.basePath.length === 0) {
		throw new Error("ensure requires a non-empty basePath");
	}
	sweepMissingRoots();

	const target = canonicalizeRoot(params.basePath);
	const isWorkspace = params.kind === "workspace";
	const shouldPin = isWorkspace && !isLinkedGitWorktree(target);
	const exact = isWorkspace || params.exact === true;
	const configKey = makeConfigKey(params);
	const dbPathsKey = makeDbPathsKey(params);
	const hasDbPaths = Boolean(params.frecencyDbPath || params.historyDbPath);
	const waitTimeoutMs = params.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;

	if (exact) {
		while (true) {
			const inflight = pending.get(target);
			if (inflight) {
				if (inflight.configKey === configKey) {
					if (shouldPin) inflight.pinned = true;
					const entry = await inflight.promise;
					if (shouldPin) entry.pinned = true;
					return finishEnsure(entry, false, waitTimeoutMs);
				}
				await inflight.promise.catch(() => {});
				continue;
			}
			const existing = entries.get(target);
			if (existing && !existing.finder.isDestroyed) {
				if (existing.configKey === configKey) {
					if (shouldPin) existing.pinned = true;
					return finishEnsure(existing, false, waitTimeoutMs);
				}
				if (existing.dbPathsKey !== dbPathsKey) resetDbFallback();
			}
			break;
		}
	} else {
		let bestEntry = null;
		for (const entry of entries.values()) {
			if (!entry.finder.isDestroyed && coversRoot(entry.root, target) && (!bestEntry || entry.root.length > bestEntry.root.length)) {
				bestEntry = entry;
			}
		}
		let bestPendingRoot = null;
		let bestPending = null;
		for (const [pendingRoot, record] of pending.entries()) {
			if (
				coversRoot(pendingRoot, target) &&
				(!bestEntry || pendingRoot.length > bestEntry.root.length) &&
				(!bestPendingRoot || pendingRoot.length > bestPendingRoot.length)
			) {
				bestPendingRoot = pendingRoot;
				bestPending = record;
			}
		}
		if (bestPending) return finishEnsure(await bestPending.promise, false, waitTimeoutMs);
		if (bestEntry) return finishEnsure(bestEntry, false, waitTimeoutMs);
	}

	if (dbDisabled && hasDbPaths && lastDbPathsKey !== null && lastDbPathsKey !== dbPathsKey) {
		resetDbFallback();
	}

	const priorEntry = entries.get(target);
	const pendingRecord = { promise: null, pinned: shouldPin || Boolean(priorEntry?.pinned), configKey };
	const createTask = (async () => {
		const FileFinder = await loadFileFinder();
		const initialHeadState = readGitHeadState(target);
		const baseOptions = {
			basePath: target,
			aiMode: true,
			enableHomeDirScanning: params.enableHomeDirScanning,
			enableFsRootScanning: params.enableFsRootScanning,
			followSymlinks: params.followSymlinks,
		};

		let res;
		if (hasDbPaths && !dbDisabled) {
			res = FileFinder.create({
				...baseOptions,
				frecencyDbPath: params.frecencyDbPath,
				historyDbPath: params.historyDbPath,
			});
			if (!res.ok) {
				const firstError = res.error;
				res = FileFinder.create(baseOptions);
				if (res.ok) {
					dbDisabled = true;
					lastDbFallbackError = firstError;
					lastDbPathsKey = dbPathsKey;
				}
			}
		} else {
			res = FileFinder.create(baseOptions);
		}
		if (!res.ok) throw new Error(res.error);

		const finder = res.value;
		try {
			await finder.waitForScan(waitTimeoutMs);
		} catch (err) {
			deadHandleCount++;
			throw err;
		}

		const entry = {
			root: target,
			finder,
			pinned: pendingRecord.pinned,
			lastUsed: nextTick(),
			configKey,
			dbPathsKey,
			headState: initialHeadState,
			refreshPromise: null,
			rescanRequested: false,
			retired: false,
		};
		const replaced = entries.get(target);
		entries.set(target, entry);
		if (replaced && replaced !== entry) retireEntry(replaced);
		evictAuxIfNeeded();
		return entry;
	})();

	createTask.catch(() => {});
	pendingRecord.promise = createTask;
	pending.set(target, pendingRecord);

	let entry;
	try {
		entry = await createTask;
	} finally {
		if (pending.get(target) === pendingRecord) pending.delete(target);
	}
	return finishEnsure(entry, true, waitTimeoutMs);
}

function requireEntry(root) {
	if (typeof root !== "string" || root.length === 0) throw new Error("Missing root parameter");
	const entry = entries.get(root) ?? entries.get(canonicalizeRoot(root));
	if (!entry || entry.finder.isDestroyed) throw new Error(`FFF root not initialized: ${root}`);
	entry.lastUsed = nextTick();
	return entry;
}

async function handleMethod(method, params = {}) {
	switch (method) {
		case "ensure":
			return ensureEntry(params);
		case "scanProgress":
			return requireEntry(params.root).finder.getScanProgress();
		case "grep":
			return requireEntry(params.root).finder.grep(params.query, params.options);
		case "multiGrep":
			return requireEntry(params.root).finder.multiGrep(params.options);
		case "fileSearch":
			return requireEntry(params.root).finder.fileSearch(params.query, params.options);
		case "mixedSearch":
			return requireEntry(params.root).finder.mixedSearch(params.query, params.options);
		case "healthCheck": {
			sweepMissingRoots();
			const res = requireEntry(params.root).finder.healthCheck();
			let pinnedRoots = 0;
			let auxRoots = 0;
			for (const entry of entries.values()) {
				if (entry.pinned) pinnedRoots++;
				else auxRoots++;
			}
			return res.ok
				? { ok: true, value: { ...res.value, pid: process.pid, sharedRoots: entries.size, pinnedRoots, auxRoots } }
				: res;
		}
		case "scanFiles": {
			const res = requireEntry(params.root).finder.scanFiles();
			return res.ok ? { ok: true, value: true } : res;
		}
		default:
			throw new Error(`Unknown FFF sidecar method: ${String(method)}`);
	}
}

function sendReply(payload) {
	if (typeof process.send !== "function" || !process.connected) return;
	try {
		process.send(payload);
	} catch {
		// Ignore IPC write races during disconnect.
	}
}

const canRecycle = () => deadHandleCount >= MAX_DEAD_HANDLES && inFlightRpcCount === 0 && pending.size === 0;

function maybeScheduleRecycle() {
	if (recycleScheduled || !canRecycle()) return;
	recycleScheduled = true;
	setImmediate(() => {
		recycleScheduled = false;
		if (canRecycle()) process.exit(0);
	});
}

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object" || !("id" in msg)) return;
	const { id, method, params } = msg;
	inFlightRpcCount++;
	void (async () => {
		try {
			sendReply({ id, ok: true, value: await handleMethod(method, params) });
		} catch (err) {
			sendReply({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
		} finally {
			inFlightRpcCount--;
			maybeScheduleRecycle();
		}
	})();
});
