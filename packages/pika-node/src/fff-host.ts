/**
 * Daemon-owned shared `fff` sidecar host (RFC-004 §3.2): maintains a single
 * `packages/agent-modules/fff/sidecar.mjs` child process pooled per canonical `cwd`
 * and serves IPC requests forwarded from per-session `agent-host` workers.
 */
import { fork, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FFF_ALLOWED_METHODS = new Set([
	"ensure",
	"scanProgress",
	"grep",
	"multiGrep",
	"fileSearch",
	"mixedSearch",
	"healthCheck",
	"scanFiles",
]);

export interface FffHostOptions {
	sidecarPath?: string;
	callTimeoutMs?: number;
	ensureTimeoutMs?: number;
	log?: (line: string) => void;
	env?: NodeJS.ProcessEnv;
}

interface PendingCall {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

interface SidecarReply {
	id: number;
	ok: boolean;
	value?: unknown;
	error?: string;
}

function defaultSidecarPath(): string {
	try {
		const req = createRequire(import.meta.url);
		const manifestPath = req.resolve("@pika/agent-modules/manifest");
		const candidate = join(dirname(manifestPath), "fff", "sidecar.mjs");
		if (existsSync(candidate)) return candidate;
	} catch {
		// Fall back to relative monorepo path.
	}
	const here = dirname(fileURLToPath(import.meta.url));
	return resolve(here, "..", "..", "agent-modules", "fff", "sidecar.mjs");
}

function canonicalizeCwd(raw: string): string {
	try {
		return realpathSync(raw);
	} catch {
		return resolve(raw);
	}
}

export class FffHost {
	#sidecarPath: string;
	#callTimeoutMs: number;
	#ensureTimeoutMs: number;
	#log: (line: string) => void;
	#env: NodeJS.ProcessEnv | undefined;
	#child: ChildProcess | undefined;
	#nextId = 1;
	#pending = new Map<number, PendingCall>();
	#pooledRoots = new Set<string>();
	#disposed = false;

	constructor(options: FffHostOptions = {}) {
		this.#sidecarPath = options.sidecarPath ?? defaultSidecarPath();
		this.#callTimeoutMs = options.callTimeoutMs ?? 30_000;
		this.#ensureTimeoutMs = options.ensureTimeoutMs ?? 60_000;
		this.#log = options.log ?? (() => {});
		this.#env = options.env;
	}

	get pid(): number | undefined {
		return this.#child && !this.#child.killed && this.#child.exitCode === null ? this.#child.pid : undefined;
	}

	get pooledRootCount(): number {
		return this.#pooledRoots.size;
	}

	#ensureChild(): ChildProcess {
		if (this.#disposed) throw new Error("FffHost disposed");
		if (this.#child && !this.#child.killed && this.#child.exitCode === null && this.#child.connected) {
			return this.#child;
		}
		if (!existsSync(this.#sidecarPath)) {
			throw new Error(`fff sidecar script not found at ${this.#sidecarPath}`);
		}
		const child = fork(this.#sidecarPath, [], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			env: this.#env ?? process.env,
		});
		this.#child = child;
		child.stderr?.on("data", (chunk) => {
			const text = String(chunk).trim();
			if (text) this.#log(`fff-sidecar stderr: ${text}`);
		});
		child.on("message", (msg: unknown) => {
			if (!msg || typeof msg !== "object" || !("id" in msg)) return;
			const reply = msg as SidecarReply;
			const pending = this.#pending.get(reply.id);
			if (!pending) return;
			this.#pending.delete(reply.id);
			clearTimeout(pending.timer);
			if (reply.ok) pending.resolve(reply.value);
			else pending.reject(new Error(reply.error ?? "fff sidecar call failed"));
		});
		const onGone = (reason: string) => {
			if (this.#child === child) {
				this.#child = undefined;
				this.#pooledRoots.clear();
			}
			for (const [id, pending] of [...this.#pending.entries()]) {
				this.#pending.delete(id);
				clearTimeout(pending.timer);
				pending.reject(new Error(reason));
			}
		};
		child.once("exit", (code, signal) => onGone(`fff sidecar exited (code=${code}, signal=${signal})`));
		child.once("error", (error) => onGone(`fff sidecar error: ${error.message}`));
		return child;
	}

	async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
		if (!FFF_ALLOWED_METHODS.has(method)) {
			throw new Error(`unsupported fff method: ${method}`);
		}
		const normalizedParams: Record<string, unknown> = { ...params };
		if (method === "ensure" && typeof normalizedParams.basePath === "string") {
			normalizedParams.basePath = canonicalizeCwd(normalizedParams.basePath);
		} else if (typeof normalizedParams.root === "string") {
			normalizedParams.root = canonicalizeCwd(normalizedParams.root);
		}

		const child = this.#ensureChild();
		const id = this.#nextId++;
		const timeoutMs = method === "ensure" ? this.#ensureTimeoutMs : this.#callTimeoutMs;

		const result = await new Promise<unknown>((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				rejectPromise(new Error(`fff sidecar method ${method} timed out after ${timeoutMs} ms`));
			}, timeoutMs);
			timer.unref();
			this.#pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
			try {
				child.send({ id, method, params: normalizedParams });
			} catch (error) {
				this.#pending.delete(id);
				clearTimeout(timer);
				rejectPromise(error instanceof Error ? error : new Error(String(error)));
			}
		});

		if (method === "ensure" && result && typeof result === "object" && typeof (result as { root?: unknown }).root === "string") {
			this.#pooledRoots.add((result as { root: string }).root);
		}
		return result;
	}

	async dispose(): Promise<void> {
		this.#disposed = true;
		const child = this.#child;
		this.#child = undefined;
		this.#pooledRoots.clear();
		for (const [id, pending] of [...this.#pending.entries()]) {
			this.#pending.delete(id);
			clearTimeout(pending.timer);
			pending.reject(new Error("FffHost disposed"));
		}
		if (!child || child.exitCode !== null || child.killed) return;
		await new Promise<void>((resolvePromise) => {
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					/* exited */
				}
				resolvePromise();
			}, 1_000);
			timer.unref();
			child.once("exit", () => {
				clearTimeout(timer);
				resolvePromise();
			});
			try {
				child.kill("SIGTERM");
			} catch {
				clearTimeout(timer);
				resolvePromise();
			}
		});
	}
}
