import { type MagpieQuotaCard, type MagpieQuotaGroup, type MagpieQuotaReport, type MagpieQuotaWindow, sanitize } from "../contract";

export type QuotaTone = "red" | "yellow" | "green" | "neutral";

export interface ModelQuotaSummary {
	/** Compact badge label for model picker rows (e.g. `"73%"`, `"0%"`, `"~67%"`, `"∞"`). */
	badgeText: string;
	/** Numeric remaining percentage of the binding window, when finite. */
	remaining?: number;
	/** True when the binding window is unlimited. */
	unlimited?: boolean;
	/** Relative reset text for the binding window (e.g. `"in 2h 14m"`). */
	resetsLabel?: string;
	/** Reset epoch timestamp in ms, when known and in the future. */
	resetsAt?: number;
	/** Semantic severity tone for Graphite UI styling. */
	tone: QuotaTone;
	/** True when the matched quota is provider-level only or applicability is unknown. */
	uncertain: boolean;
	/** True when quota is shared across models or multiple accounts. */
	shared: boolean;
	/** Plain-text multi-window breakdown for hover tooltips (no secrets/PII, no middle-dots in visible text). */
	tooltip: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function cleanText(value: unknown, maxLen: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = sanitize(value)
		.replace(/[\r\n\t]+/g, " ")
		.trim()
		.slice(0, maxLen);
	return cleaned.length > 0 ? cleaned : undefined;
}

function cleanPercent(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return undefined;
	return value;
}

function cleanUnixMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
	return value;
}

/**
 * Tolerant reader for `magpie.quota` wire replies (`COMPATIBILITY.md` §1.2):
 * ignores unknown future fields, sanitizes strings, and strips any non-whitelisted properties.
 */
export function normalizeMagpieQuotaReport(raw: unknown): MagpieQuotaReport | undefined {
	if (!isRecord(raw)) return undefined;
	const source = isRecord(raw.report) ? raw.report : raw;
	const fetchedAt = cleanUnixMs(source.fetchedAt);
	if (fetchedAt === undefined || !Array.isArray(source.groups)) return undefined;

	const groups: MagpieQuotaGroup[] = [];
	for (const rawGroup of source.groups.slice(0, 128)) {
		if (!isRecord(rawGroup)) continue;
		const provider = cleanText(rawGroup.provider, 256);
		if (!provider) continue;

		const models = Array.isArray(rawGroup.models)
			? rawGroup.models
					.map((m) => cleanText(m, 256))
					.filter((m): m is string => Boolean(m))
					.slice(0, 2_048)
			: [];
		const catalogModelIds = Array.isArray(rawGroup.catalogModelIds)
			? rawGroup.catalogModelIds
					.map((m) => cleanText(m, 256))
					.filter((m): m is string => Boolean(m))
					.slice(0, 2_048)
			: undefined;

		const cards: MagpieQuotaCard[] = [];
		if (Array.isArray(rawGroup.cards)) {
			for (const rawCard of rawGroup.cards.slice(0, 64)) {
				if (!isRecord(rawCard)) continue;
				const cardLabel = cleanText(rawCard.label, 256);
				if (!cardLabel) continue;
				const windows: MagpieQuotaWindow[] = [];
				if (Array.isArray(rawCard.windows)) {
					for (const rawWindow of rawCard.windows.slice(0, 32)) {
						if (!isRecord(rawWindow)) continue;
						const winLabel = cleanText(rawWindow.label, 256);
						if (!winLabel) continue;
						const remaining = cleanPercent(rawWindow.remaining);
						const resetsAt = cleanUnixMs(rawWindow.resetsAt);
						const unlimited = rawWindow.unlimited === true || winLabel.includes("Unlimited");
						windows.push({
							label: winLabel,
							...(remaining !== undefined ? { remaining } : {}),
							...(resetsAt !== undefined ? { resetsAt } : {}),
							...(rawWindow.credits === true ? { credits: true } : {}),
							...(unlimited ? { unlimited: true } : {}),
						});
					}
				}
				cards.push({ label: cardLabel, windows });
			}
		}

		const note =
			typeof rawGroup.note === "string"
				? sanitize(rawGroup.note)
						.replace(/[\r\n\t]+/g, " ")
						.trim()
						.slice(0, 512)
				: undefined;
		const shared = rawGroup.shared === true || Boolean(note && /shared across models/i.test(note));
		const hasReadableWindow = cards.some((card) => card.windows.some((w) => w.remaining !== undefined || w.unlimited === true));
		const uncertain =
			rawGroup.uncertain === true ||
			!hasReadableWindow ||
			Boolean(note && /(?:provider-level only|applicability unknown|quota unknown|unavailable)/i.test(note));

		groups.push({
			provider,
			models,
			...(catalogModelIds && catalogModelIds.length > 0 ? { catalogModelIds } : {}),
			...(rawGroup.selected === true ? { selected: true } : {}),
			...(note !== undefined ? { note } : {}),
			...(shared ? { shared: true } : {}),
			...(uncertain ? { uncertain: true } : {}),
			cards,
		});
	}

	return { fetchedAt, groups };
}

/** Formats a quota percentage cleanly for compact badges or detailed settings rows. */
export function formatQuotaPercent(remaining: number | undefined, unlimited?: boolean, compact = false): string {
	if (unlimited) return compact ? "∞" : "Unlimited";
	if (remaining === undefined || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) return "—";
	if (remaining === 0) return "0%";
	if (remaining > 0 && remaining < 0.1) return "<0.1%";
	if (remaining > 99.9 && remaining < 100) return ">99.9%";
	if (compact) return `${Math.round(remaining)}%`;
	const rounded = Math.round(remaining * 10) / 10;
	return `${rounded}%`;
}

/** Formats a future reset timestamp as a concise relative duration (`"in 2h 15m"`). */
export function formatQuotaReset(resetsAt: number | undefined, now = Date.now()): string | undefined {
	if (resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= now) return undefined;
	const diffMs = resetsAt - now;
	if (diffMs < 60_000) return "in <1m";
	const totalMinutes = Math.ceil(diffMs / 60_000);
	if (totalMinutes < 60) return `in ${totalMinutes}m`;
	const totalHours = Math.floor(totalMinutes / 60);
	const remMinutes = totalMinutes % 60;
	if (totalHours < 24) return remMinutes > 0 ? `in ${totalHours}h ${remMinutes}m` : `in ${totalHours}h`;
	const days = Math.floor(totalHours / 24);
	const remHours = totalHours % 24;
	return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`;
}

/** Maps a remaining quota reading to a semantic Graphite Flat Compact color tone. */
export function quotaSeverityTone(remaining: number | undefined, unlimited?: boolean, uncertain?: boolean): QuotaTone {
	if (unlimited) return "green";
	if (remaining === undefined || !Number.isFinite(remaining)) return "neutral";
	if (remaining <= 0) return "red";
	if (remaining <= 20) return "yellow";
	if (uncertain) return "neutral";
	return "green";
}

interface GroupBindingReading {
	group: MagpieQuotaGroup;
	remaining?: number;
	unlimited: boolean;
	resetsAt?: number;
}

interface CardBindingReading {
	remaining?: number;
	unlimited: boolean;
	resetsAt?: number;
}

function bindingReadingForCard(card: MagpieQuotaCard): CardBindingReading | undefined {
	let minRemaining: number | undefined;
	let minReset: number | undefined;
	let hasUnlimited = false;
	let unlimitedReset: number | undefined;

	for (const win of card.windows) {
		if (win.unlimited || win.label.includes("Unlimited")) {
			hasUnlimited = true;
			if (win.resetsAt !== undefined && (unlimitedReset === undefined || win.resetsAt < unlimitedReset)) {
				unlimitedReset = win.resetsAt;
			}
			continue;
		}
		if (typeof win.remaining !== "number" || !Number.isFinite(win.remaining)) continue;
		if (
			minRemaining === undefined ||
			win.remaining < minRemaining ||
			(win.remaining === minRemaining && win.resetsAt !== undefined && (minReset === undefined || win.resetsAt < minReset))
		) {
			minRemaining = win.remaining;
			minReset = win.resetsAt;
		}
	}

	if (minRemaining !== undefined) {
		return {
			remaining: minRemaining,
			unlimited: false,
			...(minReset !== undefined ? { resetsAt: minReset } : {}),
		};
	}
	if (hasUnlimited) {
		return {
			unlimited: true,
			...(unlimitedReset !== undefined ? { resetsAt: unlimitedReset } : {}),
		};
	}
	return undefined;
}

function bindingReadingForGroup(group: MagpieQuotaGroup): GroupBindingReading | undefined {
	// Within a single subscription/plan card, windows are AND-constrained (binding = min).
	// Across multiple subscription/plan cards in the same provider pool, available headroom is the
	// best card (max), matching how multiple active accounts serve the same model.
	let best: CardBindingReading | undefined;
	for (const card of group.cards) {
		const candidate = bindingReadingForCard(card);
		if (!candidate) continue;
		if (!best) {
			best = candidate;
			continue;
		}
		if (candidate.unlimited && !best.unlimited) {
			best = candidate;
			continue;
		}
		if (
			!best.unlimited &&
			candidate.remaining !== undefined &&
			(best.remaining === undefined ||
				candidate.remaining > best.remaining ||
				(candidate.remaining === best.remaining &&
					candidate.resetsAt !== undefined &&
					(best.resetsAt === undefined || candidate.resetsAt < best.resetsAt)))
		) {
			best = candidate;
		}
	}
	if (!best) return undefined;
	return {
		group,
		...(best.remaining !== undefined ? { remaining: best.remaining } : {}),
		unlimited: best.unlimited,
		...(best.resetsAt !== undefined ? { resetsAt: best.resetsAt } : {}),
	};
}

function buildTooltip(groups: readonly MagpieQuotaGroup[], now: number): string {
	const lines: string[] = [];
	for (const group of groups) {
		const multiCard = group.cards.length > 1;
		for (const card of group.cards) {
			const shortCardLabel = card.label
				.replace(/\s*\([^)]*\)\s*/g, "")
				.replace(/\s*·.*$/, "")
				.trim();
			for (const win of card.windows) {
				const pct = formatQuotaPercent(win.remaining, win.unlimited, false);
				const reset = formatQuotaReset(win.resetsAt, now);
				const cleanLabel = win.label.replace(/\s*·\s*/g, " ");
				const prefix = multiCard && shortCardLabel ? `${shortCardLabel} — ` : "";
				const parts = [`${prefix}${cleanLabel}: ${win.unlimited ? "Unlimited" : `${pct} remaining`}`];
				if (reset) parts.push(`resets ${reset}`);
				if (win.credits) parts.push("credits may apply");
				lines.push(parts.join(", "));
			}
		}
		if (group.note && !lines.includes(group.note)) {
			lines.push(group.note);
		}
	}
	return lines.join("\n");
}

/**
 * Matches a Magpie model ID (from `agent.models` under `providerId === "magpie"`) against a
 * `MagpieQuotaReport`, returning a compact badge summary and detailed tooltip when readable quota exists.
 */
export function resolveModelQuota(report: MagpieQuotaReport | undefined, modelId: string, now = Date.now()): ModelQuotaSummary | undefined {
	if (!report || !modelId.trim() || report.groups.length === 0) return undefined;
	const target = modelId.trim();

	// Track which providers claim a bare model name when `catalogModelIds` is not supplied.
	const bareProviders = new Map<string, Set<string>>();
	for (const group of report.groups) {
		if (group.provider === "Unassigned") continue;
		for (const m of group.models) {
			let set = bareProviders.get(m);
			if (!set) {
				set = new Set();
				bareProviders.set(m, set);
			}
			set.add(group.provider);
		}
	}

	const matchedGroups: MagpieQuotaGroup[] = [];
	for (const group of report.groups) {
		if (group.provider === "Unassigned") continue;
		if (group.catalogModelIds && group.catalogModelIds.length > 0) {
			if (group.catalogModelIds.includes(target)) matchedGroups.push(group);
			continue;
		}
		// Fallback matching for reports without daemon-populated `catalogModelIds`.
		if (group.models.some((m) => `${group.provider}/${m}` === target)) {
			matchedGroups.push(group);
			continue;
		}
		if (!target.includes("/") && group.models.includes(target) && bareProviders.get(target)?.size === 1) {
			matchedGroups.push(group);
		}
	}

	if (matchedGroups.length === 0) return undefined;
	const readings = matchedGroups.map((group) => bindingReadingForGroup(group)).filter((r): r is GroupBindingReading => r !== undefined);
	if (readings.length === 0) return undefined;

	// When multiple active accounts serve the same model, prefer the one with the highest remaining headroom.
	let best = readings[0]!;
	for (const candidate of readings.slice(1)) {
		if (candidate.unlimited && !best.unlimited) {
			best = candidate;
			continue;
		}
		if (!best.unlimited && candidate.remaining !== undefined && (best.remaining === undefined || candidate.remaining > best.remaining)) {
			best = candidate;
		}
	}

	const uncertain = readings.every((r) => Boolean(r.group.uncertain));
	const shared = readings.length > 1 || readings.some((r) => Boolean(r.group.shared) || r.group.cards.length > 1);
	const rawBadge = formatQuotaPercent(best.remaining, best.unlimited, true);
	const badgeText = uncertain ? `~${rawBadge}` : rawBadge;
	const resetsLabel = formatQuotaReset(best.resetsAt, now);
	const tone = quotaSeverityTone(best.remaining, best.unlimited, uncertain);
	const tooltip = buildTooltip(
		readings.map((r) => r.group),
		now,
	);

	return {
		badgeText,
		...(best.remaining !== undefined ? { remaining: best.remaining } : {}),
		...(best.unlimited ? { unlimited: true } : {}),
		...(resetsLabel ? { resetsLabel } : {}),
		...(best.resetsAt !== undefined ? { resetsAt: best.resetsAt } : {}),
		tone,
		uncertain,
		shared,
		tooltip,
	};
}
