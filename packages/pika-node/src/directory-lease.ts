/**
 * In-process directory removal lease coordinator (RFC-013 / RFC-017 §4.3):
 * Serializes Pika directory users (`agent.spawn`, `agent.resume`, `agent.prewarm`, `wakeSession`,
 * `spawnCloudControlled`, `term.create`, `term.restart`, `worktree.create`, `cloudWorktreeCreate`)
 * against directory removers (`worktree.remove`, `node.gc_run`, and idle GC sweeps) over
 * canonicalized paths with ancestor/descendant overlap checks.
 */
import { resolve, sep } from "node:path";
import { resolveRealPathForPolicy } from "./store.ts";

function normalizePath(targetPath: string): string {
	const resolved = resolve(targetPath);
	return resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

/** True iff `child` equals `parent` or lies strictly inside `parent` (normalized canonical POSIX paths). */
export function isPathAtOrInside(child: string, parent: string): boolean {
	if (child === parent || parent === sep) return true;
	return child.startsWith(`${parent}${sep}`);
}

/** True iff two normalized canonical POSIX paths are equal or one is an ancestor of the other. */
export function pathsOverlap(a: string, b: string): boolean {
	return isPathAtOrInside(a, b) || isPathAtOrInside(b, a);
}

export class DirectoryRemovalLease {
	#entries = new Map<string, { uses: number; removing: boolean }>();
	#closing = false;
	#drainWaiters: Array<() => void> = [];

	canonicalize(targetPath: string): string {
		return normalizePath(resolveRealPathForPolicy(targetPath));
	}

	/**
	 * Acquires a shared `"use"` lease for `targetPath`.
	 * Fails (`null`) iff `targetPath` is equal to or inside a directory currently holding a `"remove"`
	 * lease — an ancestor directory like `$HOME` or a main checkout is NEVER blocked by removing a
	 * descendant worktree or cache subdirectory.
	 */
	tryAcquireUse(targetPath: string): (() => void) | null {
		const key = this.canonicalize(targetPath);
		for (const [existing, state] of this.#entries) {
			if (state.removing && isPathAtOrInside(key, existing)) return null;
		}
		const entry = this.#entries.get(key) ?? { uses: 0, removing: false };
		entry.uses += 1;
		this.#entries.set(key, entry);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const current = this.#entries.get(key);
			if (!current) return;
			current.uses -= 1;
			if (current.uses <= 0 && !current.removing) this.#entries.delete(key);
		};
	}

	/**
	 * Acquires an exclusive `"remove"` lease for `targetPath`.
	 * Fails (`null`) when shutting down, when any overlapping `"remove"` lease exists (symmetric),
	 * or when any active `"use"` lease is at or inside `targetPath` (directional: an active `"use"`
	 * on an ancestor like `$HOME` or main checkout does NOT block removing a child worktree/cache).
	 */
	tryAcquireRemove(targetPath: string): (() => void) | null {
		if (this.#closing) return null;
		const key = this.canonicalize(targetPath);
		for (const [existing, state] of this.#entries) {
			if (state.removing && pathsOverlap(key, existing)) return null;
			if (state.uses > 0 && isPathAtOrInside(existing, key)) return null;
		}
		this.#entries.set(key, { uses: 0, removing: true });
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const current = this.#entries.get(key);
			if (!current) return;
			current.removing = false;
			if (current.uses <= 0) this.#entries.delete(key);
			this.#maybeResolveDrain();
		};
	}

	/** True when any active `"use"` lease is at or inside `targetPath`. */
	hasActiveUse(targetPath: string): boolean {
		const key = this.canonicalize(targetPath);
		for (const [existing, state] of this.#entries) {
			if (state.uses > 0 && isPathAtOrInside(existing, key)) return true;
		}
		return false;
	}

	/** True when any active `"remove"` lease exists (or overlaps `targetPath` when provided). */
	hasActiveRemoval(targetPath?: string): boolean {
		if (targetPath === undefined) {
			for (const state of this.#entries.values()) {
				if (state.removing) return true;
			}
			return false;
		}
		const key = this.canonicalize(targetPath);
		for (const [existing, state] of this.#entries) {
			if (state.removing && pathsOverlap(key, existing)) return true;
		}
		return false;
	}

	get isClosing(): boolean {
		return this.#closing;
	}

	/** Refuses new removal leases and resolves once every in-flight removal lease has released. */
	beginShutdownAndDrain(): Promise<void> {
		this.#closing = true;
		if (!this.hasActiveRemoval()) return Promise.resolve();
		return new Promise((resolvePromise) => {
			this.#drainWaiters.push(resolvePromise);
		});
	}

	#maybeResolveDrain(): void {
		if (!this.#closing || this.hasActiveRemoval()) return;
		const waiters = this.#drainWaiters.splice(0);
		for (const resolvePromise of waiters) resolvePromise();
	}
}
