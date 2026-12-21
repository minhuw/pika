/**
 * Zero-dependency Cron / Interval / Once scheduler for native Pika Bots (`docs/specs/BOTS.md` §4).
 *
 * Features:
 * - Standard 5-field POSIX/Vixie cron parser (`min hour dom mon dow`, supporting `*`, `*\/n`, `a-b`, `a-b/n`, `a,b`)
 *   evaluated in any IANA timezone via `Intl.DateTimeFormat` (DST-safe).
 * - Interval specs (`60s`, `30m`, `4h`, `1d`, compound `1h30m`) and one-shot ISO-8601 `once` timestamps.
 * - Missed-run grace window (`missedRunGraceMin`, default 60 min): catches up once after machine sleep.
 * - Built-in per-Bot jobs: `look_around` (strictly `permissionMode: "read-only"`, bounded by `maxProposalsPerDay`)
 *   and `memory_upkeep` (`triggerKind: "memory_upkeep"`, tool-locked to `bot_update_memory`).
 * - Overlap prevention per `(botId, jobKey)`, `pause`/`resume`, manual `Run now`, and clean abort/dispose
 *   on host reassignment or daemon shutdown.
 */
import {
	DEFAULT_BOT_LOOK_AROUND_CONFIG,
	DEFAULT_BOT_MEMORY_UPKEEP_CONFIG,
	type BotAutomation,
	type BotPermissionMode,
	type BotRecord,
} from "@pika/protocol/protocol";

export const LOOK_AROUND_JOB_KEY = "__look_around__";
export const MEMORY_UPKEEP_JOB_KEY = "__memory_upkeep__";

const DEFAULT_MISSED_RUN_GRACE_MIN = 60;
const DEFAULT_MAX_TURNS = 24;
const MAX_SET_TIMEOUT_MS = 2_147_000_000; // < 2^31 - 1 ms (~24.8 days) to avoid Node TimeoutOverflowWarning
const MAX_CRON_SEARCH_MINUTES = 5 * 366 * 24 * 60; // 5 years (covers Feb 29)
const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 366 * 24 * 60 * 60_000;

const MONTH_ALIASES: Readonly<Record<string, number>> = {
	jan: 1,
	feb: 2,
	mar: 3,
	apr: 4,
	may: 5,
	jun: 6,
	jul: 7,
	aug: 8,
	sep: 9,
	oct: 10,
	nov: 11,
	dec: 12,
};

const DOW_ALIASES: Readonly<Record<string, number>> = {
	sun: 0,
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6,
};

const WEEKDAY_SHORT_MAP: Readonly<Record<string, number>> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
	let fmt = formatterCache.get(timeZone);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			weekday: "short",
			hourCycle: "h23",
		});
		if (formatterCache.size >= 64) {
			const oldest = formatterCache.keys().next().value;
			if (oldest !== undefined) formatterCache.delete(oldest);
		}
		formatterCache.set(timeZone, fmt);
	}
	return fmt;
}

export function isValidTimezone(timeZone: string): boolean {
	if (typeof timeZone !== "string" || !timeZone.trim()) return false;
	try {
		getFormatter(timeZone.trim());
		return true;
	} catch {
		return false;
	}
}

export function normalizeTimezone(timeZone?: string): string {
	const trimmed = typeof timeZone === "string" ? timeZone.trim() : "";
	if (!trimmed) return "UTC";
	if (isValidTimezone(trimmed)) return trimmed;
	return "UTC";
}

export interface ZonedDateParts {
	year: number;
	month: number; // 1..12
	day: number; // 1..31
	hour: number; // 0..23
	minute: number; // 0..59
	weekday: number; // 0..6 (Sun..Sat)
}

export function getZonedDateParts(ms: number, timeZone = "UTC"): ZonedDateParts {
	const tz = normalizeTimezone(timeZone);
	const parts = getFormatter(tz).formatToParts(new Date(ms));
	let year = 0;
	let month = 0;
	let day = 0;
	let hour = 0;
	let minute = 0;
	let weekday = 0;
	for (const part of parts) {
		switch (part.type) {
			case "year":
				year = Number.parseInt(part.value, 10);
				break;
			case "month":
				month = Number.parseInt(part.value, 10);
				break;
			case "day":
				day = Number.parseInt(part.value, 10);
				break;
			case "hour": {
				const h = Number.parseInt(part.value, 10);
				hour = h === 24 ? 0 : h;
				break;
			}
			case "minute":
				minute = Number.parseInt(part.value, 10);
				break;
			case "weekday":
				weekday = WEEKDAY_SHORT_MAP[part.value] ?? 0;
				break;
		}
	}
	return { year, month, day, hour, minute, weekday };
}

/** Returns YYYY-MM-DD in `timeZone` for daily budget accounting (e.g. `look_around.maxProposalsPerDay`). */
export function zonedDateKey(ms: number, timeZone = "UTC"): string {
	const p = getZonedDateParts(ms, timeZone);
	return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export interface ParsedCronExpression {
	readonly raw: string;
	readonly minutes: ReadonlySet<number>;
	readonly hours: ReadonlySet<number>;
	readonly daysOfMonth: ReadonlySet<number>;
	readonly months: ReadonlySet<number>;
	readonly daysOfWeek: ReadonlySet<number>;
	readonly domRestricted: boolean;
	readonly dowRestricted: boolean;
}

function parseCronTokenValue(
	raw: string,
	min: number,
	max: number,
	aliases?: Readonly<Record<string, number>>,
	mapSevenToZero = false,
): number {
	const lower = raw.toLowerCase();
	if (aliases && Object.hasOwn(aliases, lower)) {
		return aliases[lower]!;
	}
	if (!/^\d+$/.test(raw)) {
		throw new Error(`invalid cron value "${raw}"`);
	}
	let n = Number.parseInt(raw, 10);
	if (mapSevenToZero && n === 7) n = 0;
	if (!Number.isSafeInteger(n) || n < min || n > max) {
		throw new Error(`cron value ${raw} out of range [${min}, ${max}]`);
	}
	return n;
}

function parseCronField(
	field: string,
	min: number,
	max: number,
	aliases?: Readonly<Record<string, number>>,
	mapSevenToZero = false,
): Set<number> {
	const trimmed = field.trim();
	if (!trimmed) throw new Error("empty cron field");
	const values = new Set<number>();
	for (const part of trimmed.split(",")) {
		if (!part) throw new Error(`empty list segment in cron field "${field}"`);
		const slashParts = part.split("/");
		if (slashParts.length > 2) throw new Error(`invalid step syntax in cron field "${part}"`);
		const rangeSpec = slashParts[0]!;
		const stepSpec = slashParts[1];
		let step = 1;
		if (stepSpec !== undefined) {
			if (!/^\d+$/.test(stepSpec)) throw new Error(`invalid cron step "${stepSpec}"`);
			step = Number.parseInt(stepSpec, 10);
			if (!Number.isSafeInteger(step) || step < 1) throw new Error(`cron step must be >= 1, got "${stepSpec}"`);
		}

		let start: number;
		let end: number;
		if (rangeSpec === "*") {
			start = min;
			end = mapSevenToZero ? 6 : max;
		} else if (rangeSpec.includes("-")) {
			const bounds = rangeSpec.split("-");
			if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
				throw new Error(`invalid cron range "${rangeSpec}"`);
			}
			const rawStart = parseCronTokenValue(bounds[0], min, max, aliases, false);
			const rawEnd = parseCronTokenValue(bounds[1], min, max, aliases, false);
			if (rawStart > rawEnd) {
				throw new Error(`cron range start > end in "${rangeSpec}"`);
			}
			start = rawStart;
			end = rawEnd;
		} else {
			start = parseCronTokenValue(rangeSpec, min, max, aliases, mapSevenToZero);
			end = stepSpec !== undefined ? (mapSevenToZero ? 6 : max) : start;
		}

		for (let v = start; v <= end; v += step) {
			values.add(mapSevenToZero && v === 7 ? 0 : v);
		}
	}
	if (values.size === 0) throw new Error(`cron field "${field}" produced no values`);
	return values;
}

/** Parses a standard 5-field cron expression (`min hour dom mon dow`). */
export function parseCronExpression(spec: string): ParsedCronExpression {
	const trimmed = spec.trim();
	const fields = trimmed.split(/\s+/);
	if (fields.length !== 5) {
		throw new Error(`cron expression must have 5 fields (min hour dom mon dow), got ${fields.length}: "${spec}"`);
	}
	const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = fields as [string, string, string, string, string];
	return {
		raw: trimmed,
		minutes: parseCronField(minRaw, 0, 59),
		hours: parseCronField(hourRaw, 0, 23),
		daysOfMonth: parseCronField(domRaw, 1, 31),
		months: parseCronField(monRaw, 1, 12, MONTH_ALIASES),
		daysOfWeek: parseCronField(dowRaw, 0, 7, DOW_ALIASES, true),
		domRestricted: domRaw !== "*",
		dowRestricted: dowRaw !== "*",
	};
}

function cronDayMatches(expr: ParsedCronExpression, day: number, weekday: number): boolean {
	if (expr.domRestricted && expr.dowRestricted) {
		return expr.daysOfMonth.has(day) || expr.daysOfWeek.has(weekday);
	}
	return expr.daysOfMonth.has(day) && expr.daysOfWeek.has(weekday);
}

/** Whether `ms` matches `expr` in `timeZone`. */
export function matchesCron(expr: ParsedCronExpression, ms: number, timeZone = "UTC"): boolean {
	const parts = getZonedDateParts(ms, timeZone);
	return (
		expr.months.has(parts.month) &&
		cronDayMatches(expr, parts.day, parts.weekday) &&
		expr.hours.has(parts.hour) &&
		expr.minutes.has(parts.minute)
	);
}

const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** O(1) feasibility check: rejects impossible fixed month/day combinations like Feb 30 or Apr 31 before looping. */
function hasValidCalendarDate(expr: ParsedCronExpression): boolean {
	if (!expr.domRestricted || expr.dowRestricted) return true;
	for (const month of expr.months) {
		const maxDay = MAX_DAYS_IN_MONTH[month] ?? 31;
		for (const day of expr.daysOfMonth) {
			if (day <= maxDay) return true;
		}
	}
	return false;
}

/** Advances `cursor` to the earliest valid minute of the next local calendar day in `tz` (DST-safe in 1–2 steps). */
function stepToNextLocalDay(cursor: number, p: ZonedDateParts, tz: string): number {
	const minsToMidnight = (24 - p.hour) * 60 - p.minute;
	const target = cursor + Math.max(1, minsToMidnight) * 60_000;
	const next = getZonedDateParts(target, tz);
	if (next.year === p.year && next.month === p.month && next.day === p.day) {
		// DST fall-back kept us on the same calendar day (e.g. 23:00); advance remaining minutes to midnight.
		const extraMins = (24 - next.hour) * 60 - next.minute;
		return target + Math.max(1, extraMins) * 60_000;
	}
	const overshootMins = next.hour * 60 + next.minute;
	if (overshootMins > 0) {
		// DST spring-forward pushed past 00:00 of the next day; step back if that earlier minute exists on `next.day`.
		const back = target - overshootMins * 60_000;
		if (back > cursor) {
			const bp = getZonedDateParts(back, tz);
			if (bp.year === next.year && bp.month === next.month && bp.day === next.day) {
				return back;
			}
		}
	}
	return target;
}

/** Steps `cursor` backward to the latest valid minute (23:59) of the previous local calendar day in `tz` (DST-safe). */
function stepToPrevLocalDay(cursor: number, p: ZonedDateParts, tz: string): number {
	const minsPastMidnight = p.hour * 60 + p.minute + 1;
	const target = cursor - Math.max(1, minsPastMidnight) * 60_000;
	const prev = getZonedDateParts(target, tz);
	if (prev.year === p.year && prev.month === p.month && prev.day === p.day) {
		// DST fall-back repeated hour kept us on the same calendar day; step back again.
		const extraMins = prev.hour * 60 + prev.minute + 1;
		return target - Math.max(1, extraMins) * 60_000;
	}
	const undershootMins = (23 - prev.hour) * 60 + (59 - prev.minute);
	if (undershootMins > 0) {
		// DST spring-forward pulled earlier than 23:59 of the previous day; step forward if that later minute exists on `prev.day`.
		const fwd = target + undershootMins * 60_000;
		if (fwd < cursor) {
			const fp = getZonedDateParts(fwd, tz);
			if (fp.year === prev.year && fp.month === prev.month && fp.day === prev.day) {
				return fwd;
			}
		}
	}
	return target;
}

/** Computes the next matching cron timestamp strictly after `afterMs`, or `undefined` if none within 5 years. */
export function nextCronOccurrence(
	input: ParsedCronExpression | string,
	afterMs: number,
	timeZone = "UTC",
): number | undefined {
	const expr = typeof input === "string" ? parseCronExpression(input) : input;
	if (!hasValidCalendarDate(expr)) return undefined;
	const tz = normalizeTimezone(timeZone);
	let cursor = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
	const limit = cursor + MAX_CRON_SEARCH_MINUTES * 60_000;

	while (cursor <= limit) {
		const p = getZonedDateParts(cursor, tz);
		if (!expr.months.has(p.month)) {
			// Skip straight to day 27 of a non-matching month in one jump (>= 24h margin before Feb 28 / month end), then step day-by-day.
			if (p.day < 27) {
				cursor += (27 - p.day) * 24 * 60 * 60_000;
			} else {
				cursor = stepToNextLocalDay(cursor, p, tz);
			}
			continue;
		}
		if (!cronDayMatches(expr, p.day, p.weekday)) {
			cursor = stepToNextLocalDay(cursor, p, tz);
			continue;
		}
		if (!expr.hours.has(p.hour)) {
			// Step to the next local hour boundary (30-min safe for half-hour DST zones like Australia/Lord_Howe).
			const stepMin = p.minute < 30 ? 30 - p.minute : 60 - p.minute;
			cursor += Math.max(1, stepMin) * 60_000;
			continue;
		}
		if (!expr.minutes.has(p.minute)) {
			cursor += 60_000;
			continue;
		}
		return cursor;
	}
	return undefined;
}

/** Computes the most recent matching cron timestamp at or before `atOrBeforeMs` within `lookbackMs`. */
export function prevCronOccurrence(
	input: ParsedCronExpression | string,
	atOrBeforeMs: number,
	timeZone = "UTC",
	lookbackMs = 48 * 60 * 60_000,
): number | undefined {
	const expr = typeof input === "string" ? parseCronExpression(input) : input;
	if (!hasValidCalendarDate(expr)) return undefined;
	const tz = normalizeTimezone(timeZone);
	let cursor = Math.floor(atOrBeforeMs / 60_000) * 60_000;
	const floor = Math.max(0, cursor - Math.max(0, lookbackMs));

	while (cursor >= floor) {
		const p = getZonedDateParts(cursor, tz);
		if (!expr.months.has(p.month)) {
			// Jump back to day 2 of a non-matching month (>= 24h margin before the 1st), then step day-by-day.
			if (p.day > 2) {
				cursor -= (p.day - 2) * 24 * 60 * 60_000;
			} else {
				cursor = stepToPrevLocalDay(cursor, p, tz);
			}
			continue;
		}
		if (!cronDayMatches(expr, p.day, p.weekday)) {
			cursor = stepToPrevLocalDay(cursor, p, tz);
			continue;
		}
		if (!expr.hours.has(p.hour)) {
			const stepMin = p.minute >= 30 ? p.minute - 29 : p.minute + 1;
			cursor -= Math.max(1, stepMin) * 60_000;
			continue;
		}
		if (!expr.minutes.has(p.minute)) {
			cursor -= 60_000;
			continue;
		}
		return cursor;
	}
	return undefined;
}

const INTERVAL_TOKEN_RE = /(\d+)\s*([smhd])/gi;

/** Parses an interval duration string like `30m`, `4h`, `60s`, `1d`, `1h30m`, or `every 4h` into milliseconds. */
export function parseIntervalMs(spec: string): number {
	const trimmed = spec.trim().replace(/^every\s+/i, "").trim();
	if (!trimmed) throw new Error("empty interval spec");
	let totalMs = 0;
	let consumed = 0;
	INTERVAL_TOKEN_RE.lastIndex = 0;
	for (const match of trimmed.matchAll(INTERVAL_TOKEN_RE)) {
		const gap = trimmed.slice(consumed, match.index);
		if (gap.trim().length > 0) {
			throw new Error(`invalid interval spec "${spec}"`);
		}
		consumed = (match.index ?? 0) + match[0].length;
		const qty = Number.parseInt(match[1]!, 10);
		const unit = match[2]!.toLowerCase();
		if (!Number.isSafeInteger(qty) || qty <= 0) {
			throw new Error(`interval quantity must be positive in "${spec}"`);
		}
		const mult = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
		totalMs += qty * mult;
	}
	if (consumed === 0 || consumed !== trimmed.length || totalMs < MIN_INTERVAL_MS || totalMs > MAX_INTERVAL_MS) {
		throw new Error(`invalid interval spec "${spec}" (must be between 1s and 366d)`);
	}
	return totalMs;
}

const ISO_ONCE_RE =
	/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** Parses an ISO-8601 `once` timestamp into UTC epoch ms. */
export function parseOnceMs(spec: string): number {
	const trimmed = spec.trim();
	if (!ISO_ONCE_RE.test(trimmed)) {
		throw new Error(`invalid ISO-8601 once timestamp "${spec}"`);
	}
	const ms = Date.parse(trimmed);
	if (!Number.isFinite(ms)) {
		throw new Error(`unparseable once timestamp "${spec}"`);
	}
	return ms;
}

export interface ScheduledBotJob {
	botId: string;
	jobKey: string;
	automationId?: string;
	name: string;
	triggerKind: "cron" | "interval" | "once" | "look_around" | "memory_upkeep";
	scheduleKind: "cron" | "interval" | "once";
	scheduleSpec: string;
	timezone: string;
	permissionMode: BotPermissionMode;
	prompt: string;
	cwd?: string;
	missedRunGraceMin: number;
	maxTurns: number;
	enabled: boolean;
	createdAtMs: number;
	lastRunAtMs?: number;
	maxProposalsPerDay?: number;
}

export interface JobScheduleEvaluation {
	dueNow: boolean;
	missedCatchUp: boolean;
	scheduledAtMs?: number;
	nextRunAtMs?: number;
}

/** Evaluates whether `job` is due now (including missed-run grace catch-up) and when it should run next. */
export function evaluateJobSchedule(job: ScheduledBotJob, nowMs: number): JobScheduleEvaluation {
	if (!job.enabled) {
		return { dueNow: false, missedCatchUp: false };
	}
	const graceMs = Math.max(0, job.missedRunGraceMin) * 60_000;

	if (job.scheduleKind === "cron") {
		const expr = parseCronExpression(job.scheduleSpec);
		const tz = normalizeTimezone(job.timezone);
		const prevMs = prevCronOccurrence(expr, nowMs, tz, graceMs + 60_000);
		const nextRunAtMs = nextCronOccurrence(expr, nowMs, tz);
		const anchorFloor = job.lastRunAtMs !== undefined ? job.lastRunAtMs : job.createdAtMs;
		if (
			prevMs !== undefined &&
			nowMs - prevMs <= graceMs &&
			prevMs >= anchorFloor &&
			(job.lastRunAtMs === undefined || prevMs > job.lastRunAtMs)
		) {
			return {
				dueNow: true,
				missedCatchUp: nowMs - prevMs >= 60_000,
				scheduledAtMs: prevMs,
				...(nextRunAtMs !== undefined ? { nextRunAtMs } : {}),
			};
		}
		return { dueNow: false, missedCatchUp: false, ...(nextRunAtMs !== undefined ? { nextRunAtMs } : {}) };
	}

	if (job.scheduleKind === "interval") {
		const intervalMs = parseIntervalMs(job.scheduleSpec);
		const anchorMs = job.lastRunAtMs !== undefined ? job.lastRunAtMs : job.createdAtMs;
		const dueAt = anchorMs + intervalMs;
		if (dueAt <= nowMs) {
			if (nowMs - dueAt <= graceMs) {
				return {
					dueNow: true,
					missedCatchUp: nowMs - dueAt >= 1_000,
					scheduledAtMs: dueAt,
					nextRunAtMs: nowMs + intervalMs,
				};
			}
			const elapsed = nowMs - anchorMs;
			const periods = Math.floor(elapsed / intervalMs) + 1;
			return {
				dueNow: false,
				missedCatchUp: false,
				nextRunAtMs: anchorMs + periods * intervalMs,
			};
		}
		return { dueNow: false, missedCatchUp: false, nextRunAtMs: dueAt };
	}

	// `once`
	const targetMs = parseOnceMs(job.scheduleSpec);
	if (job.lastRunAtMs !== undefined && job.lastRunAtMs >= targetMs) {
		return { dueNow: false, missedCatchUp: false };
	}
	if (targetMs <= nowMs) {
		if (nowMs - targetMs <= graceMs) {
			return {
				dueNow: true,
				missedCatchUp: nowMs - targetMs >= 1_000,
				scheduledAtMs: targetMs,
			};
		}
		return { dueNow: false, missedCatchUp: false };
	}
	return { dueNow: false, missedCatchUp: false, nextRunAtMs: targetMs };
}

function parseTimestampMs(raw: number | string | null | undefined, fallbackMs: number): number {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
	if (typeof raw !== "string" || !raw) return fallbackMs;
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function parseOptionalTimestampMs(raw: number | string | null | undefined): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
	if (typeof raw === "string" && raw) {
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
	}
	return undefined;
}

function buildLookAroundPrompt(bot: BotRecord): string {
	const custom = bot.lookAround?.prompt?.trim();
	const targets = bot.lookAround?.targets?.filter((t) => t.trim().length > 0) ?? [];
	const lines: string[] = [
		custom ||
			"Inspect the configured targets in read-only mode for noteworthy issues, regressions, or improvements.",
	];
	if (targets.length > 0) {
		lines.push(`Configured targets:\n${targets.map((t) => `- ${t}`).join("\n")}`);
	}
	if (typeof bot.lookAround?.maxProposalsPerDay === "number") {
		lines.push(
			`Report only high-signal findings via \`bot_report_need\` (daily proposal budget: ${bot.lookAround.maxProposalsPerDay}).`,
		);
	} else {
		lines.push("Report high-signal findings via `bot_report_need`.");
	}
	return lines.join("\n\n");
}

function buildMemoryUpkeepPrompt(bot: BotRecord): string {
	const custom = bot.memoryUpkeep?.prompt?.trim();
	const lines: string[] = [
		custom ||
			"Consolidate, deduplicate, and prune your durable notes in MEMORY.md. Keep only verified, reusable facts and context.",
		"Call `bot_update_memory` with the cleaned Markdown contents (never include secrets, API keys, tokens, or private keys).",
	];
	if (typeof bot.memoryUpkeep?.maxMemoryBytes === "number") {
		lines.push(`Target maximum size: ${bot.memoryUpkeep.maxMemoryBytes} bytes.`);
	}
	return lines.join("\n\n");
}

/** Builds the canonical set of `ScheduledBotJob`s for a materialized `BotRecord` + its `BotAutomation[]`. */
export function buildScheduledJobsForBot(
	bot: BotRecord,
	automations: readonly BotAutomation[],
	nowMs: number,
): ScheduledBotJob[] {
	const jobs: ScheduledBotJob[] = [];
	const botCreatedAt = parseTimestampMs(bot.createdAt, nowMs);

	for (const auto of automations) {
		if (auto.triggerKind !== "cron" && auto.triggerKind !== "interval" && auto.triggerKind !== "once") {
			continue;
		}
		const spec = auto.scheduleSpec?.trim() ?? "";
		if (!spec) continue;
		const lastRunAtMs = parseOptionalTimestampMs(auto.lastRunAt);
		jobs.push({
			botId: bot.id,
			jobKey: auto.id,
			automationId: auto.id,
			name: auto.name,
			triggerKind: auto.triggerKind,
			scheduleKind: auto.triggerKind,
			scheduleSpec: spec,
			timezone: normalizeTimezone(auto.timezone),
			permissionMode: auto.permissionMode ?? bot.permissionMode,
			prompt: auto.prompt,
			...(auto.cwd ? { cwd: auto.cwd } : {}),
			missedRunGraceMin: auto.missedRunGraceMin ?? DEFAULT_MISSED_RUN_GRACE_MIN,
			maxTurns: auto.maxTurns ?? DEFAULT_MAX_TURNS,
			enabled: bot.enabled && auto.enabled,
			createdAtMs: parseTimestampMs(auto.createdAt, botCreatedAt),
			...(lastRunAtMs !== undefined ? { lastRunAtMs } : {}),
		});
	}

	// Built-in `look_around`: off by default, strictly `read-only`, bounded by `maxProposalsPerDay`.
	if (bot.lookAround?.enabled === true) {
		const rawSpec = bot.lookAround.scheduleSpec?.trim();
		let scheduleKind: "cron" | "interval" = "interval";
		let scheduleSpec: string;
		if (rawSpec) {
			if (!/^every\s+/i.test(rawSpec) && rawSpec.split(/\s+/).length === 5) {
				scheduleKind = "cron";
				scheduleSpec = rawSpec;
			} else {
				scheduleKind = "interval";
				scheduleSpec = rawSpec;
			}
		} else {
			const mins = bot.lookAround.intervalMinutes ?? DEFAULT_BOT_LOOK_AROUND_CONFIG.intervalMinutes;
			scheduleKind = "interval";
			scheduleSpec = `${Math.max(1, Math.floor(mins))}m`;
		}
		const lastRunAtMs = parseOptionalTimestampMs(bot.lookAround.lastRunAt);
		jobs.push({
			botId: bot.id,
			jobKey: LOOK_AROUND_JOB_KEY,
			name: "Look around",
			triggerKind: "look_around",
			scheduleKind,
			scheduleSpec,
			timezone: normalizeTimezone(bot.lookAround.timezone),
			// Strictly read-only per `docs/specs/BOTS.md` regardless of bot default or config.
			permissionMode: "read-only",
			prompt: buildLookAroundPrompt(bot),
			missedRunGraceMin: DEFAULT_MISSED_RUN_GRACE_MIN,
			maxTurns: 12,
			enabled: bot.enabled,
			createdAtMs: botCreatedAt,
			...(lastRunAtMs !== undefined ? { lastRunAtMs } : {}),
			...(bot.lookAround.maxProposalsPerDay !== undefined
				? { maxProposalsPerDay: bot.lookAround.maxProposalsPerDay }
				: {}),
		});
	}

	// Built-in nightly `memory_upkeep`: strictly `triggerKind: "memory_upkeep"` (tool-locked to `bot_update_memory`).
	const memoryUpkeepEnabled =
		bot.memoryUpkeep?.enabled !== undefined ? bot.memoryUpkeep.enabled : DEFAULT_BOT_MEMORY_UPKEEP_CONFIG.enabled;
	if (memoryUpkeepEnabled) {
		const rawSpec = bot.memoryUpkeep?.scheduleSpec?.trim();
		const scheduleSpec =
			rawSpec ||
			(typeof bot.memoryUpkeep?.hourUtc === "number"
				? `0 ${bot.memoryUpkeep.hourUtc} * * *`
				: DEFAULT_BOT_MEMORY_UPKEEP_CONFIG.scheduleSpec);
		const timezone = normalizeTimezone(bot.memoryUpkeep?.timezone ?? DEFAULT_BOT_MEMORY_UPKEEP_CONFIG.timezone);
		const lastRunAtMs = parseOptionalTimestampMs(bot.memoryUpkeep?.lastRunAt);
		jobs.push({
			botId: bot.id,
			jobKey: MEMORY_UPKEEP_JOB_KEY,
			name: "Memory upkeep",
			triggerKind: "memory_upkeep",
			scheduleKind: "cron",
			scheduleSpec,
			timezone,
			permissionMode: bot.permissionMode,
			prompt: buildMemoryUpkeepPrompt(bot),
			missedRunGraceMin: DEFAULT_MISSED_RUN_GRACE_MIN,
			maxTurns: 6,
			enabled: bot.enabled,
			createdAtMs: botCreatedAt,
			...(lastRunAtMs !== undefined ? { lastRunAtMs } : {}),
		});
	}

	return jobs;
}

export interface BotSchedulerExecuteContext {
	manual: boolean;
	missedCatchUp: boolean;
	scheduledAtMs?: number;
	signal: AbortSignal;
}

export interface BotSchedulerOptions {
	executeJob: (job: ScheduledBotJob, ctx: BotSchedulerExecuteContext) => Promise<void>;
	/** Optional gate checked before firing a scheduled run (e.g. `look_around.maxProposalsPerDay`). */
	canRunJob?: (job: ScheduledBotJob) => boolean;
	now?: () => number;
	log?: (line: string) => void;
	maxTimerDelayMs?: number;
}

interface ManagedJobEntry {
	id: string;
	job: ScheduledBotJob;
	paused: boolean;
	timer?: NodeJS.Timeout;
	nextRunAtMs?: number;
	inFlight?: {
		controller: AbortController;
		promise: Promise<void>;
	};
}

const fullJobId = (botId: string, jobKey: string): string => `${botId}\0${jobKey}`;

export class BotScheduler {
	#options: BotSchedulerOptions;
	#now: () => number;
	#log: (line: string) => void;
	#maxTimerDelayMs: number;
	#entries = new Map<string, ManagedJobEntry>();
	#disposed = false;

	constructor(options: BotSchedulerOptions) {
		this.#options = options;
		this.#now = options.now ?? (() => Date.now());
		this.#log = options.log ?? (() => {});
		this.#maxTimerDelayMs = Math.min(options.maxTimerDelayMs ?? MAX_SET_TIMEOUT_MS, MAX_SET_TIMEOUT_MS);
	}

	/** Synchronizes all scheduled jobs for `bot`, stopping removed/disabled jobs and arming active timers. */
	syncBot(bot: BotRecord, automations: readonly BotAutomation[]): void {
		if (this.#disposed) return;
		const nowMs = this.#now();
		const nextJobs = buildScheduledJobsForBot(bot, automations, nowMs);
		const nextIds = new Set<string>();

		for (const job of nextJobs) {
			const id = fullJobId(job.botId, job.jobKey);
			nextIds.add(id);
			const existing = this.#entries.get(id);
			if (existing) {
				if (existing.timer) {
					clearTimeout(existing.timer);
					existing.timer = undefined;
				}
				// Preserve fresher local lastRunAtMs if server snapshot hasn't caught up yet.
				const mergedLastRun =
					existing.job.lastRunAtMs !== undefined &&
					(job.lastRunAtMs === undefined || existing.job.lastRunAtMs > job.lastRunAtMs)
						? existing.job.lastRunAtMs
						: job.lastRunAtMs;
				existing.job = { ...job, ...(mergedLastRun !== undefined ? { lastRunAtMs: mergedLastRun } : {}) };
				if (!job.enabled && existing.inFlight) {
					existing.inFlight.controller.abort(new Error("bot or automation disabled"));
				}
				this.#armEntry(existing, true);
			} else {
				const entry: ManagedJobEntry = { id, job, paused: false };
				this.#entries.set(id, entry);
				this.#armEntry(entry, true);
			}
		}

		// Remove stale jobs for this bot
		for (const [id, entry] of [...this.#entries.entries()]) {
			if (entry.job.botId !== bot.id || nextIds.has(id)) continue;
			this.#teardownEntry(entry, "automation removed");
			this.#entries.delete(id);
		}
	}

	/** Stops all timers and aborts all in-flight scheduled jobs for `botId` (e.g. after host move or delete). */
	removeBot(botId: string): void {
		for (const [id, entry] of [...this.#entries.entries()]) {
			if (entry.job.botId !== botId) continue;
			this.#teardownEntry(entry, "bot unassigned from node");
			this.#entries.delete(id);
		}
	}

	/** Pauses one job or all jobs for `botId`. */
	pause(botId: string, jobKey?: string): boolean {
		let changed = false;
		for (const entry of this.#entries.values()) {
			if (entry.job.botId !== botId) continue;
			if (jobKey !== undefined && entry.job.jobKey !== jobKey) continue;
			if (!entry.paused) {
				entry.paused = true;
				if (entry.timer) {
					clearTimeout(entry.timer);
					entry.timer = undefined;
				}
				entry.nextRunAtMs = undefined;
				changed = true;
			}
		}
		return changed;
	}

	/** Resumes one job or all jobs for `botId`. */
	resume(botId: string, jobKey?: string): boolean {
		if (this.#disposed) return false;
		let changed = false;
		for (const entry of this.#entries.values()) {
			if (entry.job.botId !== botId) continue;
			if (jobKey !== undefined && entry.job.jobKey !== jobKey) continue;
			if (entry.paused) {
				entry.paused = false;
				this.#armEntry(entry, false);
				changed = true;
			}
		}
		return changed;
	}

	/** Manually triggers a registered job immediately (`Run now`), returning false if missing or already running. */
	triggerNow(botId: string, jobKey: string): boolean {
		if (this.#disposed) return false;
		const entry = this.#entries.get(fullJobId(botId, jobKey));
		if (!entry || entry.inFlight) return false;
		this.#launch(entry, { manual: true, missedCatchUp: false });
		return true;
	}

	/** Records that a job ran externally (e.g. via `bot.run.trigger`) so missed-run grace stays accurate. */
	markJobRan(botId: string, jobKey: string, ranAtMs = this.#now()): void {
		const entry = this.#entries.get(fullJobId(botId, jobKey));
		if (!entry) return;
		entry.job.lastRunAtMs = Math.max(entry.job.lastRunAtMs ?? 0, ranAtMs);
		if (!entry.paused && entry.job.enabled && !entry.inFlight) {
			if (entry.timer) {
				clearTimeout(entry.timer);
				entry.timer = undefined;
			}
			this.#armEntry(entry, false);
		}
	}

	/** Re-evaluates all enabled, unpaused jobs against current clock (useful for sleep recovery or tests). */
	tick(): void {
		if (this.#disposed) return;
		for (const entry of [...this.#entries.values()]) {
			if (entry.paused || !entry.job.enabled || entry.inFlight) continue;
			if (entry.timer) {
				clearTimeout(entry.timer);
				entry.timer = undefined;
			}
			this.#armEntry(entry, true);
		}
	}

	isRunning(botId: string, jobKey?: string): boolean {
		for (const entry of this.#entries.values()) {
			if (entry.job.botId !== botId) continue;
			if (jobKey !== undefined && entry.job.jobKey !== jobKey) continue;
			if (entry.inFlight) return true;
		}
		return false;
	}

	hasTimers(botId?: string): boolean {
		for (const entry of this.#entries.values()) {
			if (botId !== undefined && entry.job.botId !== botId) continue;
			if (entry.timer) return true;
		}
		return false;
	}

	getNextRunAt(botId: string, jobKey: string): number | undefined {
		return this.#entries.get(fullJobId(botId, jobKey))?.nextRunAtMs;
	}

	listJobs(botId?: string): ScheduledBotJob[] {
		const out: ScheduledBotJob[] = [];
		for (const entry of this.#entries.values()) {
			if (botId !== undefined && entry.job.botId !== botId) continue;
			out.push({ ...entry.job });
		}
		return out;
	}

	#teardownEntry(entry: ManagedJobEntry, reason: string): void {
		if (entry.timer) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		entry.nextRunAtMs = undefined;
		if (entry.inFlight) {
			entry.inFlight.controller.abort(new Error(reason));
		}
	}

	#armEntry(entry: ManagedJobEntry, allowMissedCatchUp: boolean): void {
		if (this.#disposed || entry.paused || !entry.job.enabled) {
			entry.nextRunAtMs = undefined;
			return;
		}
		let evaluation: JobScheduleEvaluation;
		try {
			evaluation = evaluateJobSchedule(entry.job, this.#now());
		} catch (error) {
			this.#log(
				`bot-scheduler: invalid schedule "${entry.job.scheduleSpec}" for ${entry.job.botId}/${entry.job.jobKey}: ${error instanceof Error ? error.message : String(error)}`,
			);
			entry.nextRunAtMs = undefined;
			return;
		}

		if (allowMissedCatchUp && evaluation.dueNow) {
			if (!entry.inFlight) {
				if (this.#options.canRunJob && !this.#options.canRunJob(entry.job)) {
					// Daily budget exhausted; record slot as handled and arm next occurrence.
					entry.job.lastRunAtMs = Math.max(entry.job.lastRunAtMs ?? 0, evaluation.scheduledAtMs ?? this.#now());
					this.#scheduleNext(entry, evaluation.nextRunAtMs);
					return;
				}
				this.#launch(entry, {
					manual: false,
					missedCatchUp: evaluation.missedCatchUp,
					...(evaluation.scheduledAtMs !== undefined ? { scheduledAtMs: evaluation.scheduledAtMs } : {}),
				});
				return;
			}
		}

		this.#scheduleNext(entry, evaluation.nextRunAtMs);
	}

	#scheduleNext(entry: ManagedJobEntry, targetMs: number | undefined): void {
		if (entry.timer) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		if (this.#disposed || entry.paused || !entry.job.enabled || targetMs === undefined) {
			entry.nextRunAtMs = undefined;
			return;
		}
		entry.nextRunAtMs = targetMs;
		const delay = Math.max(0, targetMs - this.#now());
		const clampedDelay = Math.min(delay, this.#maxTimerDelayMs);
		const timer = setTimeout(() => {
			if (entry.timer === timer) entry.timer = undefined;
			if (this.#disposed || this.#entries.get(entry.id) !== entry || entry.paused || !entry.job.enabled) return;
			const nowMs = this.#now();
			if (nowMs + 50 < targetMs) {
				// Long delay exceeded 32-bit timer ceiling or fired early; re-arm until targetMs.
				this.#scheduleNext(entry, targetMs);
				return;
			}
			if (entry.inFlight) {
				// Prevent overlapping duplicate runs for the same automation; skip this tick and arm next.
				entry.job.lastRunAtMs = Math.max(entry.job.lastRunAtMs ?? 0, targetMs);
				this.#armEntry(entry, false);
				return;
			}
			if (this.#options.canRunJob && !this.#options.canRunJob(entry.job)) {
				entry.job.lastRunAtMs = Math.max(entry.job.lastRunAtMs ?? 0, targetMs);
				this.#armEntry(entry, false);
				return;
			}
			this.#launch(entry, { manual: false, missedCatchUp: false, scheduledAtMs: targetMs });
		}, clampedDelay);
		timer.unref();
		entry.timer = timer;
	}

	#launch(
		entry: ManagedJobEntry,
		opts: { manual: boolean; missedCatchUp: boolean; scheduledAtMs?: number },
	): void {
		if (this.#disposed || entry.inFlight) return;
		const startedAt = this.#now();
		entry.job.lastRunAtMs = Math.max(entry.job.lastRunAtMs ?? 0, opts.scheduledAtMs ?? startedAt, startedAt);
		if (entry.timer) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		const controller = new AbortController();
		const snapshotJob: ScheduledBotJob = { ...entry.job };
		const promise = this.#options
			.executeJob(snapshotJob, {
				manual: opts.manual,
				missedCatchUp: opts.missedCatchUp,
				...(opts.scheduledAtMs !== undefined ? { scheduledAtMs: opts.scheduledAtMs } : {}),
				signal: controller.signal,
			})
			.catch((error) => {
				if (!controller.signal.aborted) {
					this.#log(
						`bot-scheduler: job ${snapshotJob.botId}/${snapshotJob.jobKey} failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			})
			.finally(() => {
				if (entry.inFlight?.controller === controller) {
					entry.inFlight = undefined;
				}
				entry.job.lastRunAtMs = Math.max(entry.job.lastRunAtMs ?? 0, this.#now());
				if (!this.#disposed && this.#entries.get(entry.id) === entry && !entry.paused && entry.job.enabled) {
					this.#armEntry(entry, false);
				}
			});
		entry.inFlight = { controller, promise };
	}

	async dispose(): Promise<void> {
		this.#disposed = true;
		const running: Promise<void>[] = [];
		for (const entry of this.#entries.values()) {
			if (entry.timer) {
				clearTimeout(entry.timer);
				entry.timer = undefined;
			}
			entry.nextRunAtMs = undefined;
			if (entry.inFlight) {
				entry.inFlight.controller.abort(new Error("daemon shutting down"));
				running.push(entry.inFlight.promise);
			}
		}
		this.#entries.clear();
		await Promise.allSettled(running);
	}
}
