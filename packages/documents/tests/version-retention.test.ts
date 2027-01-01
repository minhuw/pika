import { describe, expect, it } from "vitest";
import { cleanVersionSummary, droppableVersions, type RetentionVersion, selectVersionsToDrop, VERSION_SUMMARY_CHARS } from "../src/version-retention.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const START = Date.UTC(2024, 0, 1);

/** `perDay` saves each day, during `hoursPerDay` hours from 09:00 UTC. */
function saves(count: number, perDay: number, hoursPerDay: number, start = START): RetentionVersion[] {
	const gap = (hoursPerDay * HOUR) / perDay;
	return Array.from({ length: count }, (_, i) => ({
		id: `ver_${i}`,
		createdAt: start + Math.floor(i / perDay) * DAY + 9 * HOUR + (i % perDay) * gap,
		kind: "auto" as const,
		bytes: 100,
	}));
}

/** What the rule must keep, worked out directly from the timestamps. */
function expectedKept(versions: readonly RetentionVersion[], now: number): Set<string> {
	const kept = new Set<string>();
	const lastOfHour = new Map<number, string>();
	const lastOfDay = new Map<number, string>();
	for (const version of versions) {
		if (version.name) kept.add(version.id);
		else {
			const age = now - version.createdAt;
			if (age <= 48 * HOUR) kept.add(version.id);
			else if (age <= 30 * DAY) lastOfHour.set(Math.floor(version.createdAt / HOUR), version.id);
			else lastOfDay.set(Math.floor(version.createdAt / DAY), version.id);
		}
	}
	for (const id of lastOfHour.values()) kept.add(id);
	for (const id of lastOfDay.values()) kept.add(id);
	return kept;
}

describe("tiered automatic version retention", () => {
	it.each([
		{ saves: 1_000, perDay: 40, hours: 8, days: 25, expected: 264 },
		{ saves: 1_000, perDay: 100, hours: 10, days: 10, expected: 280 },
	])("keeps every save of the last 48 hours, the last of each hour to 30 days, and the last of each day after ($perDay a day)", ({ saves: count, perDay, hours, days, expected }) => {
		const versions = saves(count, perDay, hours);
		const now = START + days * DAY;
		const drop = selectVersionsToDrop(versions, { now });
		const dropped = new Set(drop);
		const kept = versions.filter((version) => !dropped.has(version.id)).map((version) => version.id);
		expect(kept).toHaveLength(expected);
		expect(new Set(kept)).toEqual(expectedKept(versions, now));
		// Every recent save survives, none of them is dropped.
		for (const version of versions) {
			if (now - version.createdAt <= 48 * HOUR) expect(dropped.has(version.id), version.id).toBe(false);
		}
		// In each older hour and day, only the last save stays.
		const lastOf = new Map<string, string>();
		for (const version of versions) {
			const age = now - version.createdAt;
			if (age <= 48 * HOUR) continue;
			const key = age <= 30 * DAY ? `h:${Math.floor(version.createdAt / HOUR)}` : `d:${Math.floor(version.createdAt / DAY)}`;
			lastOf.set(key, version.id);
		}
		for (const id of lastOf.values()) expect(dropped.has(id), id).toBe(false);
	});

	it("keeps about 640 versions of a year at 40 saves a day, covering every day back to the first", () => {
		const versions = saves(14_600, 40, 8);
		const now = START + 365 * DAY;
		const dropped = new Set(selectVersionsToDrop(versions, { now }));
		const kept = versions.filter((version) => !dropped.has(version.id));
		expect(kept).toHaveLength(639);
		expect(new Set(kept.map((version) => version.id))).toEqual(expectedKept(versions, now));
		expect(kept.length).toBeGreaterThanOrEqual(600);
		expect(kept.length).toBeLessThanOrEqual(700);
		const days = new Set(kept.map((version) => Math.floor((version.createdAt - START) / DAY)));
		expect(days.size).toBe(365);
		for (let day = 0; day < 365; day++) expect(days.has(day), `day ${day}`).toBe(true);
		expect(now - kept[0]!.createdAt).toBeGreaterThan(360 * DAY);
		expect(now - kept[0]!.createdAt).toBeLessThan(365 * DAY);
	});

	it("keeps only the last save of each day once every save is older than 30 days", () => {
		const versions = saves(1_000, 40, 8);
		const now = START + 100 * DAY;
		const dropped = new Set(selectVersionsToDrop(versions, { now }));
		const kept = versions.filter((version) => !dropped.has(version.id));
		expect(kept).toHaveLength(25);
		expect(new Set(kept.map((version) => version.id))).toEqual(expectedKept(versions, now));
	});

	it("never drops named versions or versions the revert log still needs", () => {
		const versions: RetentionVersion[] = [
			{ id: "named_old", createdAt: START, kind: "named", name: "Submitted to reviewers", bytes: 5_000 },
			{ id: "auto_old_1", createdAt: START + 1_000, kind: "auto", bytes: 1_000 },
			{ id: "auto_old_2", createdAt: START + 2_000, kind: "auto", bytes: 1_000 },
			{ id: "protected_old", createdAt: START + 3_000, kind: "auto", bytes: 1_000 },
			{ id: "named_mid", createdAt: START + 40 * DAY, kind: "named", name: "Camera ready", bytes: 5_000 },
			{ id: "auto_mid_1", createdAt: START + 40 * DAY + 1, kind: "auto", bytes: 1_000 },
			{ id: "auto_mid_2", createdAt: START + 40 * DAY + 2, kind: "auto", bytes: 1_000 },
			{ id: "auto_new", createdAt: START + 100 * DAY, kind: "auto", bytes: 1_000 },
		];
		const protectedIds = new Set(["protected_old"]);
		const drop = selectVersionsToDrop(versions, { now: START + 100 * DAY, protectedIds, byteBudget: 4_000 });
		expect(drop).not.toContain("named_old");
		expect(drop).not.toContain("named_mid");
		expect(drop).not.toContain("protected_old");
		expect(drop).not.toContain("auto_new");
		expect(drop).toContain("auto_old_1");
		expect(drop).toContain("auto_old_2");
		expect(drop).toContain("auto_mid_1");
		expect(drop).not.toContain("auto_mid_2");
	});

	it("evicts the oldest unprotected automatic snapshots first until the byte budget fits", () => {
		const versions: RetentionVersion[] = [
			{ id: "named", createdAt: START, kind: "named", name: "Named", bytes: 10_000 },
			{ id: "protected", createdAt: START + 1, kind: "auto", bytes: 2_000 },
			...Array.from({ length: 6 }, (_, i) => ({ id: `auto_${i}`, createdAt: START + 10 + i, kind: "auto" as const, bytes: 2_000 })),
		];
		const drop = selectVersionsToDrop(versions, { now: START + HOUR, protectedIds: new Set(["protected"]), byteBudget: 6_000 });
		expect(drop).toEqual(["auto_0", "auto_1", "auto_2", "auto_3"]);
		// The newest version always stays, even when its own bytes are over the budget.
		expect(selectVersionsToDrop([{ id: "only", createdAt: START, kind: "auto", bytes: 99_999 }], { now: START + HOUR, byteBudget: 1 })).toEqual([]);
		// Protected automatic snapshots stay even when they alone are over the budget.
		const kept = selectVersionsToDrop(
			[
				{ id: "protected", createdAt: START, kind: "auto", bytes: 10_000 },
				{ id: "old", createdAt: START + 1, kind: "auto", bytes: 10_000 },
				{ id: "new", createdAt: START + 2, kind: "auto", bytes: 10_000 },
			],
			{ now: START + HOUR, protectedIds: new Set(["protected"]), byteBudget: 5_000 },
		);
		expect(kept).toEqual(["old"]);
	});

	it("lists droppable versions oldest first, never the newest or a named or protected one", () => {
		const versions: RetentionVersion[] = [
			{ id: "old", createdAt: START, kind: "auto" },
			{ id: "named", createdAt: START + 1, kind: "auto", name: "Named" },
			{ id: "protected", createdAt: START + 2, kind: "auto" },
			{ id: "new", createdAt: START + 3, kind: "auto" },
		];
		expect(droppableVersions(versions, new Set(["protected"])).map((version) => version.id)).toEqual(["old"]);
	});
});

describe("version summaries", () => {
	it("makes one bounded line without credentials", () => {
		expect(cleanVersionSummary("  Renamed\n\trows  ")).toBe("Renamed rows");
		expect(cleanVersionSummary("")).toBeUndefined();
		expect(cleanVersionSummary(" \n\t ")).toBeUndefined();
		expect(cleanVersionSummary(undefined)).toBeUndefined();
		expect(cleanVersionSummary(42)).toBeUndefined();
		const long = cleanVersionSummary("x".repeat(500))!;
		expect(long.length).toBe(VERSION_SUMMARY_CHARS);
		expect(long.endsWith("…")).toBe(true);
		const secrets = cleanVersionSummary("Use Bearer abc.def-123 and pkn_abcdefghijklmnop and pko_abcdefghijklmnop and pkp_abcdefghijklmnop and sk-1234567890abcdef");
		expect(secrets).not.toContain("abc.def-123");
		expect(secrets).not.toContain("pkn_abcdefghijklmnop");
		expect(secrets).not.toContain("pko_abcdefghijklmnop");
		expect(secrets).not.toContain("pkp_abcdefghijklmnop");
		expect(secrets).not.toContain("sk-1234567890abcdef");
		expect(secrets).toContain("Bearer [redacted]");
		const assignments = cleanVersionSummary("DB_PASSWORD=supersecret, api_key: abc123, Authorization: Bearer tok.en and postgres://user:urlpass@db.example.com/app");
		expect(assignments).not.toContain("supersecret");
		expect(assignments).not.toContain("abc123");
		expect(assignments).not.toContain("tok.en");
		expect(assignments).not.toContain("urlpass");
		expect(assignments).toContain("[redacted]");
		expect(cleanVersionSummary("Author: Bob and password: supersecret")).toBe("Author: Bob and password: [redacted]");
		expect(cleanVersionSummary('"DB_PASSWORD": "supersecret"')).toBe('"DB_PASSWORD": [redacted]');
		for (const header of ["X-API-Key: xkey-secret", "API-KEY=apikey-secret", "ACCESS-KEY=access-secret", "PRIVATE-KEY=private-secret", "CLIENT-SECRET=client-secret"]) {
			const clean = cleanVersionSummary(header)!;
			expect(clean, header).toContain("[redacted]");
			expect(clean, header).not.toContain("secret");
		}
	});
});
