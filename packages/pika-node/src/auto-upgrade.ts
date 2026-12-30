/**
 * Idle auto-upgrade scheduler & status tracker for managed `pika-node` installations.
 *
 * Safety invariants (`COMPATIBILITY.md` §1.5):
 * - Fetches release manifests strictly from an independent release origin (`assertIndependentReleaseOrigin`,
 *   never `PIKA_URL`), verified with the embedded Ed25519 publisher public key + SHA-256 + strictly
 *   increasing `buildNumber`.
 * - Never activates automatically on developer / unmanaged checkouts (`managedRuntime === false`).
 * - Pre-stages verified tarballs in the background without touching `runtime/current`; hands off to
 *   the independent `upgrade-supervisor.mjs` ONLY when the node is strictly idle (zero active runs,
 *   zero live terminals, zero active WebRTC/Browser sessions, zero active LSP installs).
 * - Persists `autoUpgrade.lastFailedBuildNumber` whenever the supervisor reports `rolled_back` or
 *   `aborted` for a build so a broken release never causes a restart loop; manual `node.upgrade`
 *   clears the skip marker.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NodeUpgradeLastResult, NodeUpgradeStatusResult } from "@pika/protocol/protocol";
import { BUILD_NUMBER, type Paths, VERSION } from "./paths.ts";
import {
	type Config,
	effectiveAutoUpgradeConfig,
	MAX_AUTO_UPGRADE_INTERVAL_MINUTES,
	MIN_AUTO_UPGRADE_INTERVAL_MINUTES,
} from "./store.ts";
import {
	checkReleaseManifest,
	isManagedRuntime,
	readUpgradeResult,
	type ReleaseManifest,
	stageReleaseFromManifest,
	stageUpgradeSupervisor,
	type StagedReleaseInfo,
} from "./upgrade.ts";

const DEFAULT_INITIAL_CHECK_DELAY_MS = 60_000;
const DEFAULT_IDLE_POLL_MS = 60_000;
const DEFAULT_MAX_JITTER_MS = 10 * 60_000;

export interface AutoUpgradeLaunchContext {
	releaseDir: string;
	entry: string;
	previousDir?: string;
	targetVersion: string;
	targetBuildNumber: number;
	supervisorScript: string;
}

export interface AutoUpgradeManagerOptions {
	paths: Paths;
	config: () => Config;
	saveConfig: (next: Config) => void;
	currentVersion?: string;
	currentBuildNumber?: number;
	currentEntryPath?: string;
	/** Injectable runtime check (defaults to `isManagedRuntime(paths, currentEntryPath)`). */
	isManagedRuntime?: () => boolean;
	isIdleForAutoUpgrade: () => boolean;
	isUpgradeInFlight: () => boolean;
	acquireUpgradeLock: () => boolean;
	releaseUpgradeLock: () => void;
	onLaunchSupervisor: (ctx: AutoUpgradeLaunchContext) => void;
	releaseUrl?: string;
	publisherPublicKey?: string;
	platformKey?: string;
	fetchFn?: typeof fetch;
	now?: () => number;
	log?: (line: string) => void;
	initialCheckDelayMs?: number;
	idlePollMs?: number;
	maxJitterMs?: number;
}

export class AutoUpgradeManager {
	readonly #options: AutoUpgradeManagerOptions;
	readonly #currentVersion: string;
	readonly #baseBuildNumber: number;
	readonly #currentEntryPath: string;
	readonly #now: () => number;
	readonly #log: (line: string) => void;

	#started = false;
	#stopped = false;
	#checkTimer: ReturnType<typeof setTimeout> | undefined;
	#idlePollTimer: ReturnType<typeof setInterval> | undefined;
	#checkInFlight: Promise<void> | undefined;

	#etag: string | undefined;
	#availableManifest: ReleaseManifest | undefined;
	#staged: StagedReleaseInfo | undefined;
	#state: NodeUpgradeStatusResult["state"] = "idle";
	#lastCheckedAt: number | undefined;
	#lastError: string | undefined;

	constructor(options: AutoUpgradeManagerOptions) {
		this.#options = options;
		this.#currentVersion = options.currentVersion ?? VERSION;
		this.#baseBuildNumber = options.currentBuildNumber ?? BUILD_NUMBER;
		this.#currentEntryPath = options.currentEntryPath ?? join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
		this.#now = options.now ?? (() => Date.now());
		this.#log = options.log ?? (() => {});
	}

	#effectiveBuildNumber(cfg: Config): number {
		return Math.max(this.#baseBuildNumber, cfg.buildNumber ?? 0);
	}

	get managedRuntime(): boolean {
		return this.#options.isManagedRuntime
			? this.#options.isManagedRuntime()
			: isManagedRuntime(this.#options.paths, this.#currentEntryPath);
	}

	/** Canonical directory of any currently pre-staged release awaiting idle activation (used by GC). */
	get stagedReleaseDir(): string | undefined {
		return this.#staged?.releaseDir;
	}

	/** Whether a release manifest check / background staging operation is currently in flight (used by GC). */
	get isCheckInFlight(): boolean {
		return this.#checkInFlight !== undefined;
	}

	/** Starts periodic background manifest checks when auto-upgrade is enabled on a managed runtime. */
	start(): void {
		if (this.#started || this.#stopped) return;
		this.#started = true;
		this.#recordRollbackFailureIfNeeded();
		this.#reschedule(true);
	}

	stop(): void {
		this.#stopped = true;
		if (this.#checkTimer) {
			clearTimeout(this.#checkTimer);
			this.#checkTimer = undefined;
		}
		if (this.#idlePollTimer) {
			clearInterval(this.#idlePollTimer);
			this.#idlePollTimer = undefined;
		}
	}

	/** Clears any prior automatic failure skip marker when the owner initiates a manual `node.upgrade`. */
	onManualUpgradeStarted(): void {
		const cfg = this.#options.config();
		const raw =
			cfg.autoUpgrade && typeof cfg.autoUpgrade === "object" && !Array.isArray(cfg.autoUpgrade)
				? { ...cfg.autoUpgrade }
				: undefined;
		if (!raw || (raw.lastFailedBuildNumber === undefined && raw.lastFailedError === undefined && raw.lastFailedAt === undefined)) {
			return;
		}
		delete raw.lastFailedBuildNumber;
		delete raw.lastFailedAt;
		delete raw.lastFailedError;
		this.#options.saveConfig({ ...cfg, autoUpgrade: raw });
		this.#lastError = undefined;
	}

	/** Returns current upgrade status, optionally running an immediate manifest check first. */
	async status(options: { checkNow?: boolean } = {}): Promise<NodeUpgradeStatusResult> {
		this.#recordRollbackFailureIfNeeded();
		if (options.checkNow) {
			await this.checkAndMaybeStage({ allowActivate: false });
		}
		return this.#buildStatus();
	}

	/** Updates persisted `config.autoUpgrade` settings and re-arms/disarms the scheduler. */
	async updateConfig(patch: { autoUpgrade?: boolean; checkIntervalMinutes?: number }): Promise<NodeUpgradeStatusResult> {
		const cfg = this.#options.config();
		const prevRaw =
			cfg.autoUpgrade && typeof cfg.autoUpgrade === "object" && !Array.isArray(cfg.autoUpgrade)
				? { ...cfg.autoUpgrade }
				: {};

		if (patch.autoUpgrade !== undefined) {
			prevRaw.enabled = patch.autoUpgrade;
		}
		if (patch.checkIntervalMinutes !== undefined) {
			const clamped = Math.max(
				MIN_AUTO_UPGRADE_INTERVAL_MINUTES,
				Math.min(MAX_AUTO_UPGRADE_INTERVAL_MINUTES, Math.floor(patch.checkIntervalMinutes)),
			);
			prevRaw.checkIntervalMinutes = clamped;
		}
		this.#options.saveConfig({ ...cfg, autoUpgrade: prevRaw });
		this.#reschedule(false);

		const eff = effectiveAutoUpgradeConfig(this.#options.config());
		if (eff.enabled && this.managedRuntime && !this.#stopped) {
			// Trigger a non-blocking check so enabling auto-upgrade discovers pending updates promptly.
			void this.checkAndMaybeStage({ allowActivate: true }).catch(() => {});
		} else if (!eff.enabled && this.#idlePollTimer) {
			clearInterval(this.#idlePollTimer);
			this.#idlePollTimer = undefined;
		}
		return this.#buildStatus();
	}

	/** Checks the release manifest, pre-stages when enabled & managed, and optionally activates if idle. */
	async checkAndMaybeStage(options: { allowActivate?: boolean } = {}): Promise<void> {
		if (this.#stopped) return;
		if (this.#checkInFlight) {
			await this.#checkInFlight;
			if (options.allowActivate) this.tryActivateStagedIfIdle();
			return;
		}

		const run = (async () => {
			this.#recordRollbackFailureIfNeeded();
			const cfg = this.#options.config();
			const eff = effectiveAutoUpgradeConfig(cfg);
			const currentBuild = this.#effectiveBuildNumber(cfg);
			const prevState = this.#state;
			this.#state = "checking";
			this.#lastError = undefined;
			try {
				const checked = await checkReleaseManifest({
					config: cfg,
					...(this.#options.releaseUrl ? { releaseUrl: this.#options.releaseUrl } : {}),
					...(this.#options.publisherPublicKey ? { publisherPublicKey: this.#options.publisherPublicKey } : {}),
					...(this.#etag ? { etag: this.#etag } : {}),
					...(this.#options.fetchFn ? { fetchFn: this.#options.fetchFn } : {}),
				});
				this.#lastCheckedAt = this.#now();
				if (checked.etag) this.#etag = checked.etag;

				let manifest = this.#availableManifest;
				if (!checked.notModified && checked.manifest) {
					manifest = checked.manifest;
					this.#availableManifest = manifest;
				}

				if (!manifest || manifest.buildNumber <= currentBuild) {
					this.#availableManifest = undefined;
					this.#staged = undefined;
					this.#state = "idle";
					return;
				}

				// Newer build available!
				if (this.#staged && this.#staged.buildNumber === manifest.buildNumber) {
					this.#state = "staged";
				} else {
					this.#staged = undefined;
					this.#state = "available";
				}

				// Background pre-stage ONLY when auto-upgrade is enabled on a managed runtime
				// and this build hasn't already failed/rolled back.
				const failedSameBuild = eff.lastFailedBuildNumber === manifest.buildNumber;
				if (eff.enabled && this.managedRuntime && !failedSameBuild && !this.#staged) {
					this.#staged = await stageReleaseFromManifest({
						paths: this.#options.paths,
						config: cfg,
						manifest,
						...(this.#options.platformKey ? { platformKey: this.#options.platformKey } : {}),
						...(this.#options.fetchFn ? { fetchFn: this.#options.fetchFn } : {}),
						log: this.#log,
					});
					this.#state = "staged";
					this.#log(`auto-upgrade: staged v${this.#staged.version} (build ${this.#staged.buildNumber}); awaiting idle window`);
					this.#ensureIdlePoll();
				}
			} catch (error) {
				this.#lastCheckedAt = this.#now();
				this.#lastError = error instanceof Error ? error.message : String(error);
				this.#state = this.#staged ? "staged" : prevState === "available" ? "available" : "error";
				this.#log(`auto-upgrade check failed: ${this.#lastError}`);
			}
		})();

		this.#checkInFlight = run;
		try {
			await run;
		} finally {
			this.#checkInFlight = undefined;
		}

		if (options.allowActivate) {
			this.tryActivateStagedIfIdle();
		}
	}

	/**
	 * Attempts to hand off an already pre-staged update to the independent `upgrade-supervisor.mjs`
	 * if and only if the node is strictly idle, managed, enabled, and not locked.
	 */
	tryActivateStagedIfIdle(): boolean {
		if (this.#stopped) return false;
		const staged = this.#staged;
		if (!staged) return false;

		const cfg = this.#options.config();
		const eff = effectiveAutoUpgradeConfig(cfg);
		const currentBuild = this.#effectiveBuildNumber(cfg);
		if (!eff.enabled || !this.managedRuntime) return false;
		if (staged.buildNumber <= currentBuild) {
			this.#staged = undefined;
			this.#state = "idle";
			return false;
		}
		if (eff.lastFailedBuildNumber === staged.buildNumber) return false;
		if (this.#options.isUpgradeInFlight()) return false;
		if (!this.#options.isIdleForAutoUpgrade()) return false;
		if (!this.#options.acquireUpgradeLock()) return false;

		try {
			const supervisorScript = stageUpgradeSupervisor(this.#options.paths);
			this.#state = "upgrading";
			if (this.#idlePollTimer) {
				clearInterval(this.#idlePollTimer);
				this.#idlePollTimer = undefined;
			}
			this.#log(`auto-upgrade: node is idle; activating v${staged.version} (build ${staged.buildNumber}) via supervisor`);
			this.#options.onLaunchSupervisor({
				releaseDir: staged.releaseDir,
				entry: staged.entry,
				...(staged.previousDir ? { previousDir: staged.previousDir } : {}),
				targetVersion: staged.version,
				targetBuildNumber: staged.buildNumber,
				supervisorScript,
			});
			return true;
		} catch (error) {
			this.#options.releaseUpgradeLock();
			const message = error instanceof Error ? error.message : String(error);
			this.#lastError = message;
			this.#state = "error";
			this.#persistFailedBuild(staged.buildNumber, message);
			this.#log(`auto-upgrade: failed to launch supervisor for build ${staged.buildNumber}: ${message}`);
			return false;
		}
	}

	#ensureIdlePoll(): void {
		if (this.#stopped || this.#idlePollTimer) return;
		const pollMs = Math.max(50, this.#options.idlePollMs ?? DEFAULT_IDLE_POLL_MS);
		this.#idlePollTimer = setInterval(() => {
			if (this.#stopped || !this.#staged) {
				if (this.#idlePollTimer) {
					clearInterval(this.#idlePollTimer);
					this.#idlePollTimer = undefined;
				}
				return;
			}
			this.tryActivateStagedIfIdle();
		}, pollMs);
		this.#idlePollTimer.unref?.();
	}

	#reschedule(isInitial: boolean): void {
		if (this.#checkTimer) {
			clearTimeout(this.#checkTimer);
			this.#checkTimer = undefined;
		}
		if (this.#stopped || !this.#started) return;
		const cfg = this.#options.config();
		const eff = effectiveAutoUpgradeConfig(cfg);
		if (!eff.enabled || !this.managedRuntime) return;

		const intervalMs = eff.checkIntervalMinutes * 60_000;
		const maxJitter = this.#options.maxJitterMs ?? DEFAULT_MAX_JITTER_MS;
		const jitter = maxJitter > 0 ? Math.floor(Math.random() * Math.min(maxJitter, Math.max(1, intervalMs / 4))) : 0;
		const delayMs = isInitial
			? Math.max(10, this.#options.initialCheckDelayMs ?? DEFAULT_INITIAL_CHECK_DELAY_MS) + jitter
			: intervalMs + jitter;

		this.#checkTimer = setTimeout(() => {
			this.#checkTimer = undefined;
			void this.checkAndMaybeStage({ allowActivate: true }).finally(() => {
				this.#reschedule(false);
			});
		}, delayMs);
		this.#checkTimer.unref?.();
	}

	#recordRollbackFailureIfNeeded(): void {
		const last = readUpgradeResult(this.#options.paths);
		if (!last) return;
		if (last.status !== "rolled_back" && last.status !== "aborted") return;
		const cfg = this.#options.config();
		const currentBuild = this.#effectiveBuildNumber(cfg);
		if (last.targetBuildNumber === undefined || last.targetBuildNumber <= currentBuild) return;
		const eff = effectiveAutoUpgradeConfig(cfg);
		if (eff.lastFailedBuildNumber === last.targetBuildNumber) return;
		this.#persistFailedBuild(last.targetBuildNumber, last.reason ?? `supervisor reported ${last.status}`, last.at);
	}

	#persistFailedBuild(buildNumber: number, reason: string, at?: number): void {
		const cfg = this.#options.config();
		const prevRaw =
			cfg.autoUpgrade && typeof cfg.autoUpgrade === "object" && !Array.isArray(cfg.autoUpgrade)
				? { ...cfg.autoUpgrade }
				: {};
		prevRaw.lastFailedBuildNumber = buildNumber;
		prevRaw.lastFailedAt = at ?? this.#now();
		prevRaw.lastFailedError = reason.slice(0, 512);
		this.#options.saveConfig({ ...cfg, autoUpgrade: prevRaw });
	}

	#buildStatus(): NodeUpgradeStatusResult {
		const cfg = this.#options.config();
		const eff = effectiveAutoUpgradeConfig(cfg);
		const currentBuildNumber = this.#effectiveBuildNumber(cfg);
		const lastResult: NodeUpgradeLastResult | undefined = readUpgradeResult(this.#options.paths);

		const state: NodeUpgradeStatusResult["state"] = this.#options.isUpgradeInFlight()
			? "upgrading"
			: this.#state;

		const availableVersion =
			this.#availableManifest && this.#availableManifest.buildNumber > currentBuildNumber
				? this.#availableManifest.version
				: undefined;
		const availableBuildNumber =
			this.#availableManifest && this.#availableManifest.buildNumber > currentBuildNumber
				? this.#availableManifest.buildNumber
				: undefined;

		return {
			currentVersion: this.#currentVersion,
			currentBuildNumber,
			managedRuntime: this.managedRuntime,
			autoUpgradeEnabled: eff.enabled,
			checkIntervalMinutes: eff.checkIntervalMinutes,
			state,
			...(availableVersion ? { availableVersion } : {}),
			...(availableBuildNumber !== undefined ? { availableBuildNumber } : {}),
			...(this.#staged && this.#staged.buildNumber > currentBuildNumber
				? { stagedVersion: this.#staged.version, stagedBuildNumber: this.#staged.buildNumber }
				: {}),
			...(this.#lastCheckedAt !== undefined ? { lastCheckedAt: this.#lastCheckedAt } : {}),
			...(this.#lastError ? { lastError: this.#lastError } : {}),
			...(eff.lastFailedBuildNumber !== undefined && eff.lastFailedBuildNumber > currentBuildNumber
				? { lastFailedBuildNumber: eff.lastFailedBuildNumber }
				: {}),
			...(lastResult ? { lastResult } : {}),
		};
	}
}
