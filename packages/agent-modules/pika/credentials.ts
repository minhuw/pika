import { type ConfigResult, isExcluded } from "./config.ts";
import { type RepositoryInfo, resolveRepository } from "./repository.ts";

export const CREDENTIALS = Symbol.for("pi-extensions.pika.credentials");
export interface PikaCredentials { url: string; token: string; isExcluded(cwd: string): boolean }
export interface CredentialsRegistry {
	current: PikaCredentials | undefined;
	listeners: Set<() => void>;
	repository?: (cwd: string) => Promise<RepositoryInfo>;
}

const global = globalThis as { [CREDENTIALS]?: CredentialsRegistry };
export const credentialsRegistry = (): CredentialsRegistry => {
	const registry = (global[CREDENTIALS] ??= { current: undefined, listeners: new Set() });
	registry.repository ??= resolveRepository;
	return registry;
};

const KEY = Symbol.for("pi-extensions.pika.credentials.key");
type Keyed = PikaCredentials & { [KEY]?: string };

/** Publishes the credentials of `config`, notifying listeners only on actual changes. */
export function publishCredentials(config: ConfigResult): void {
	const registry = credentialsRegistry();
	const enabled = config.enabled ? config.config : undefined;
	const key = enabled ? JSON.stringify([enabled.url, enabled.token, enabled.exclude]) : undefined;
	const before = registry.current as Keyed | undefined;
	if (before === undefined ? key === undefined : before[KEY] !== undefined && before[KEY] === key) return;
	if (enabled) {
		const exclude = [...enabled.exclude];
		const current: Keyed = { url: enabled.url, token: enabled.token, isExcluded: (cwd) => isExcluded(cwd, exclude) };
		Object.defineProperty(current, KEY, { value: key });
		registry.current = current;
	} else registry.current = undefined;
	for (const listener of [...registry.listeners]) {
		try { listener(); } catch { /* a listener's failure is its own */ }
	}
}
