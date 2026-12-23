import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MagpieModel } from "./model-aliases.ts";
import {
	fetchMagpieQuotaAccounts,
	fetchMagpieQuotaCards,
	type MagpieConnection,
	type MagpieQuotaAccountIndex,
	type MagpieQuotaCardsSnapshot,
	magpieConnection,
	magpieProviderConnection,
	providerFor,
	QuotaLookupError,
	quotaModelRoute,
	quotaWindowReading,
	validQuotaId,
} from "./quota.ts";

export interface QuotaWindow {
	label: string;
	remaining?: number;
	resetsAt?: number;
	credits?: boolean;
}

export interface QuotaCardReport {
	label: string;
	windows: QuotaWindow[];
}

export interface QuotaGroup {
	provider: string;
	models: string[];
	selected?: boolean;
	note?: string;
	cards: QuotaCardReport[];
}

export interface QuotaReport {
	fetchedAt: number;
	groups: QuotaGroup[];
}

export interface BuildMagpieQuotaReportParams {
	catalog: readonly MagpieModel[];
	snapshot: MagpieQuotaCardsSnapshot;
	accounts?: MagpieQuotaAccountIndex;
	selectedModelId?: string;
	now?: number;
}

export interface FetchMagpieQuotaReportParams {
	connection: MagpieConnection;
	catalog?: readonly MagpieModel[];
	selectedModelId?: string;
	signal?: AbortSignal;
}

// Window names can be user-supplied. Only render local names for known periods and model families.
const periods = new Map([
	["5h", "5 hours"],
	["5hour", "5 hours"],
	["5hours", "5 hours"],
	["fivehour", "5 hours"],
	["daily", "Daily"],
	["1day", "Daily"],
	["24hours", "Daily"],
	["24h", "Daily"],
	["week", "Weekly"],
	["weekly", "Weekly"],
	["7d", "Weekly"],
	["7days", "Weekly"],
	["sevenday", "Weekly"],
	["month", "Monthly"],
	["monthly", "Monthly"],
	["allowance", "Allowance"],
	["spendinglimit", "Spending limit"],
]);
const families = ["Opus", "Sonnet", "Haiku", "Claude", "GPT", "Gemini", "Claude & GPT", "All models"];

function nameKey(value: unknown): string {
	return typeof value === "string" && value.length <= 64 ? value.toLowerCase().replace(/[ _·()-]/g, "") : "";
}

function windowLabel(value: unknown, index: number): string {
	const fallback = `Window ${index + 1}`;
	if (!value || typeof value !== "object") return fallback;
	const { name, pool, group } = value as Record<string, unknown>;
	if (group) return fallback;
	const key = nameKey(name);
	const period = periods.get(key);
	for (const family of families) {
		const part = nameKey(family);
		if (key === part) return family;
		if (period && nameKey(pool) === part) return `${family} · ${period}`;
		const other = key.startsWith(part) ? key.slice(part.length) : key.endsWith(part) ? key.slice(0, -part.length) : "";
		const duration = periods.get(other);
		if (duration) return `${family} · ${duration}`;
	}
	return period ?? fallback;
}

function reportWindow(raw: unknown, index: number, now: number): QuotaWindow | undefined {
	const reading = quotaWindowReading(raw, now);
	if (!reading) return undefined;
	const label = windowLabel(raw, index);
	const window: QuotaWindow = { label };
	if (reading.unlimited) window.label = `${label} · Unlimited`;
	else window.remaining = reading.remaining ?? 100 - reading.used!;
	if (reading.resetsAt !== undefined) window.resetsAt = reading.resetsAt;
	if (reading.credits) window.credits = true;
	return window;
}

function displayProvider(id: string): boolean {
	return validQuotaId(id) && !/[:@]|^(?:auto|group)(?:\/|$)/.test(id);
}

interface ProviderData {
	models: Map<string, boolean>; // true only for a direct route with matching owned_by
	selected?: string;
	pinned: boolean;
	unverified: Set<QuotaCardReport>;
	assigned: Set<string>;
}

function displayCard(card: MagpieQuotaCardsSnapshot["cards"][number], index: number, now: number): QuotaCardReport {
	const kind = card.kind === "plan" ? "Plan" : "Subscription";
	let label = `${kind} ${index + 1}${card.info}`;
	const windows: QuotaWindow[] = [];
	for (const [position, raw] of card.windows.entries()) {
		const window = reportWindow(raw, position, now);
		if (window) windows.push(window);
	}
	if (windows.length < card.windows.length) label += windows.length ? " · other windows unavailable" : " · no current reading";
	return { label, windows };
}

/** Pure, headless report builder combining gateway quota cards, optional account memberships, and the Magpie catalog. */
export function buildMagpieQuotaReport(params: BuildMagpieQuotaReportParams): QuotaReport {
	const { catalog, selectedModelId, snapshot, accounts } = params;
	const { cards, providers, fetchedAt } = snapshot;
	const data = new Map<string | undefined, ProviderData>();
	function dataFor(provider?: string): ProviderData {
		let entry = data.get(provider);
		if (!entry) {
			entry = { models: new Map(), pinned: false, unverified: new Set(), assigned: new Set() };
			data.set(provider, entry);
		}
		return entry;
	}
	for (const model of catalog) {
		const route = quotaModelRoute(model);
		// Keep @ parameters such as @500k but withhold addresses and unsupported identifiers.
		if (!validQuotaId(route.id) || /@[^/]*\./.test(route.id)) continue;
		const provider = route.concrete ? providerFor(route.id, providers) : undefined;
		if (provider && !displayProvider(provider)) continue;
		const entry = dataFor(provider);
		const id = provider ? route.id.slice(provider.length + 1) : route.id;
		const owned = provider !== undefined && model.magpieRoute?.owner === provider && model.magpieRoute.canonicalId === route.id;
		entry.models.set(id, owned && entry.models.get(id) !== false);
		if (model.id === selectedModelId) entry.selected = id;
	}

	const now = params.now ?? Date.now(); // A reset may have passed during the optional accounts request.
	const byPin = new Map<string, QuotaCardReport | undefined>();
	for (const card of cards) {
		if (!displayProvider(card.provider)) continue;
		const entry = dataFor(card.provider);
		if (card.pin) entry.pinned = true;
		if (card.pin && accounts?.get(card.pin)?.on === false) continue;
		const display = displayCard(card, entry.unverified.size, now);
		entry.unverified.add(display);
		if (card.pin) byPin.set(card.pin, byPin.has(card.pin) ? undefined : display);
	}

	const groups: QuotaGroup[] = [];
	function add(provider: string | undefined, entry: ProviderData, models: string[], groupCards: QuotaCardReport[], note: string) {
		const group: QuotaGroup = { provider: provider ?? "Unassigned", models: models.sort(), cards: groupCards, note };
		if (entry.selected && models.includes(entry.selected)) group.selected = true;
		groups.push(group);
	}
	// One group per active account. A model served by two accounts appears twice, with independent readings.
	for (const [pin, account] of accounts ?? []) {
		if (!account?.on) continue;
		const entry = data.get(account.provider);
		if (!entry?.pinned) continue;
		const models = [...new Set(account.models.filter((id) => entry.models.get(id)))];
		if (!models.length) continue;
		const card = byPin.get(pin);
		if (card) entry.unverified.delete(card);
		for (const id of models) entry.assigned.add(id);
		add(
			account.provider,
			entry,
			models,
			card ? [card] : [],
			card
				? "Account quota shared across models. Individual windows may apply to different models."
				: "Quota unknown. No unique reading for this active account.",
		);
	}
	for (const [provider, entry] of data) {
		const models = [...entry.models.keys()].filter((id) => !entry.assigned.has(id));
		const fallback = [...entry.unverified];
		if (fallback.length) {
			// If membership was checked, keep unmatched cards separate even from the provider's unmatched models.
			const checked = Boolean(accounts && entry.pinned);
			const reason = !catalog.length
				? " Run /magpie-refresh for the model catalog."
				: entry.pinned && !accounts
					? " Account lookup unavailable."
					: "";
			add(provider, entry, checked ? [] : models, fallback, `Provider-level only. Model applicability unknown.${reason}`);
			if (!checked) continue;
		}
		if (models.length) {
			add(
				provider,
				entry,
				models,
				[],
				provider ? "Quota unknown. No verified account reading." : "Quota unknown for automatic, group and unmatched routes.",
			);
		}
	}
	return {
		fetchedAt,
		groups: groups.sort((a, b) => Number(!!b.selected) - Number(!!a.selected) || a.provider.localeCompare(b.provider)),
	};
}

/** Direct connection-based quota report fetcher for headless hosts such as `pika-node`. */
export async function fetchMagpieQuotaReport(params: FetchMagpieQuotaReportParams): Promise<QuotaReport> {
	const { connection, catalog = [], selectedModelId, signal } = params;
	try {
		if (signal?.aborted) throw new QuotaLookupError("Magpie quota lookup cancelled.");
		const snapshot = await fetchMagpieQuotaCards(connection, signal);
		let accounts: MagpieQuotaAccountIndex | undefined;
		if (snapshot.cards.some((card) => card.pin)) {
			try {
				accounts = await fetchMagpieQuotaAccounts(connection, signal);
			} catch (error) {
				// Earlier gateways may lack account listings. Preserve the explicitly provider-level snapshot.
				if (signal?.aborted || !(error instanceof QuotaLookupError)) throw error;
			}
		}
		if (signal?.aborted) throw new QuotaLookupError("Magpie quota lookup cancelled.");
		return buildMagpieQuotaReport({ catalog, selectedModelId, snapshot, accounts });
	} catch (error) {
		if (signal?.aborted) throw new QuotaLookupError("Magpie quota lookup cancelled.");
		if (error instanceof QuotaLookupError) throw error;
		throw new QuotaLookupError("Magpie quota lookup failed. Check /login magpie and run /magpie-refresh.");
	}
}

/** One explicitly requested snapshot from a Pi session. The registered catalog is local, even for non-Magpie sessions. */
export async function loadQuotaReport(ctx: ExtensionContext, signal?: AbortSignal): Promise<QuotaReport> {
	const cancel = ctx.signal && signal ? AbortSignal.any([ctx.signal, signal]) : (ctx.signal ?? signal);
	try {
		if (cancel?.aborted) throw new QuotaLookupError("Magpie quota lookup cancelled.");
		const catalog = ctx.modelRegistry.getAll().filter((model) => model.provider === "magpie") as MagpieModel[];
		const selectedModelId = ctx.model?.provider === "magpie" ? ctx.model.id : undefined;
		const connection = catalog.length ? await magpieConnection(ctx, catalog[0], cancel) : await magpieProviderConnection(ctx, cancel);
		return await fetchMagpieQuotaReport({ connection, catalog, selectedModelId, signal: cancel });
	} catch (error) {
		if (cancel?.aborted) throw new QuotaLookupError("Magpie quota lookup cancelled.");
		if (error instanceof QuotaLookupError) throw error;
		throw new QuotaLookupError("Magpie quota lookup failed. Check /login magpie and run /magpie-refresh.");
	}
}

function sanitizeQuotaText(text: string): string {
	return text
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g, "")
		.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "");
}

/** Local case-insensitive filter by provider, model, or `provider/model` route, sanitizing all labels. */
export function filterQuotaReport(report: QuotaReport, filter = ""): QuotaReport {
	const query = sanitizeQuotaText(filter).trim().toLowerCase();
	const groups: QuotaGroup[] = [];
	for (const group of report.groups) {
		const provider = sanitizeQuotaText(group.provider);
		const match = !query || provider.toLowerCase().includes(query);
		const models = group.models.map(sanitizeQuotaText).filter((id) => match || `${provider}/${id}`.toLowerCase().includes(query));
		if (!match && !models.length) continue;
		groups.push({
			...group,
			provider,
			models,
			...(group.note !== undefined ? { note: sanitizeQuotaText(group.note) } : {}),
			cards: group.cards.map((card) => ({
				label: sanitizeQuotaText(card.label),
				windows: card.windows.map((w) => ({ ...w, label: sanitizeQuotaText(w.label) })),
			})),
		});
	}
	return { fetchedAt: report.fetchedAt, groups };
}

function formatRemaining(window: QuotaWindow): string {
	const { remaining } = window;
	if (remaining === undefined || !(remaining >= 0 && remaining <= 100)) {
		return window.label.includes("Unlimited") ? "" : "percentage unknown";
	}
	if (remaining === 0) return "0% remaining (exhausted)";
	const percent =
		remaining > 0 && remaining < 0.1
			? "<0.1"
			: remaining > 99.9 && remaining < 100
				? ">99.9"
				: Math.round(remaining * 10) / 10;
	return `${percent}% remaining`;
}

/** Plain-text headless renderer for `/quota` without TUI components or ANSI sequences. */
export function formatQuotaReportText(report: QuotaReport, filter = ""): string {
	const query = sanitizeQuotaText(filter).trim();
	const filtered = filterQuotaReport(report, query);
	const header = `Magpie quota (fetched ${new Date(filtered.fetchedAt).toISOString()})${query ? ` · filter: ${query}` : ""}`;
	if (!filtered.groups.length) {
		const empty = report.groups.length ? "No matching providers or models." : "No quota data available.";
		return `${header}\n${empty}`;
	}
	const lines: string[] = [header];
	for (const group of filtered.groups) {
		lines.push("");
		lines.push(`${group.provider}${group.selected ? " (selected)" : ""}`);
		if (group.note) lines.push(`  ${group.note}`);
		else if (!group.cards.length) lines.push("  Quota unknown");
		for (const card of group.cards) {
			lines.push(`  ${card.label}`);
			if (!card.windows.length) {
				lines.push("    Remaining unknown");
				continue;
			}
			for (const window of card.windows) {
				const parts: string[] = [];
				const remaining = formatRemaining(window);
				if (remaining) parts.push(remaining);
				parts.push(window.resetsAt === undefined ? "reset unknown" : `resets ${new Date(window.resetsAt).toISOString()}`);
				if (window.credits) parts.push("credits may apply");
				lines.push(`    ${window.label}: ${parts.join(" · ")}`);
			}
		}
		if (group.models.length) lines.push(`  Models: ${group.models.join(", ")}`);
	}
	return lines.join("\n");
}
