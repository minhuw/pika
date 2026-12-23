import type { ForemanPool, ForemanQuotaSlot } from "../../../host-context.ts";
import { type ForemanCandidate, foremanCandidates } from "./foreman-quota.ts";

export { type ForemanQuota as ArenaQuota, readForemanQuota as readArenaQuota } from "./foreman-quota.ts";

export type ArenaPair = { slots: [number, number]; key: string; reset: boolean };
type Candidate = ForemanCandidate & { priority: number; counts: number[] };

// Prefer verified quota, then idle models, then distinct known quota groups. One verified
// model outweighs both idle bonuses. Five possible priority indices (0..4).
const PRIORITIES = 5;
const emptyCounts = () => Array<number>(4 * (PRIORITIES - 1) + 2).fill(0);

function tier(a: Candidate, b: Candidate): number {
	return 2 * (a.priority + b.priority) + Number(!!a.group && !!b.group && a.group !== b.group);
}

// JSON escapes tabs inside either exact provider/model tuple, including slash-containing IDs.
const pairKey = (a: Candidate, b: Candidate): string => (a.id < b.id ? `${a.id}\t${b.id}` : `${b.id}\t${a.id}`);

/** Count each unordered pair at its later slot (linear time & space in pool and history). */
function countPartners(models: Map<string, Candidate>, drawn: Set<string>): boolean {
	let used = 0;
	for (const key of drawn) {
		const [first, second, extra] = key.split("\t");
		const a = first !== undefined ? models.get(first) : undefined;
		const b = second !== undefined ? models.get(second) : undefined;
		if (!a || !b || !first || !second || first >= second || extra !== undefined) continue;
		const later = a.slot > b.slot ? a : b;
		later.counts[tier(a, b)]!--;
		used++;
	}
	const reset = used === (models.size * (models.size - 1)) / 2;
	if (reset) drawn.clear();

	const earlier = Array.from({ length: PRIORITIES }, () => ({
		total: 0,
		grouped: 0,
		groups: new Map<string, number>(),
	}));
	for (const model of models.values()) {
		if (reset) model.counts.fill(0);
		for (const [priority, bucket] of earlier.entries()) {
			const base = 2 * (model.priority + priority);
			const distinct = model.group ? bucket.grouped - (bucket.groups.get(model.group) ?? 0) : 0;
			model.counts[base] = (model.counts[base] ?? 0) + (bucket.total - distinct);
			model.counts[base + 1] = (model.counts[base + 1] ?? 0) + distinct;
		}
		const bucket = earlier[model.priority]!;
		bucket.total++;
		if (model.group) {
			bucket.grouped++;
			bucket.groups.set(model.group, (bucket.groups.get(model.group) ?? 0) + 1);
		}
	}
	return reset;
}

function drawPair(models: Map<string, Candidate>, used: readonly string[], random: () => number): ArenaPair {
	const drawn = new Set(used);
	const reset = countPartners(models, drawn);
	const totals = emptyCounts();
	for (const model of models.values()) {
		model.counts.forEach((count, i) => {
			totals[i] = (totals[i] ?? 0) + count;
		});
	}
	const best = totals.findLastIndex((count) => count > 0);
	// One uniform rank among the best remaining pairs; lower tiers get their turn before reset.
	let rank = Math.floor(random() * totals[best]!);
	for (const b of models.values()) {
		if (rank >= b.counts[best]!) {
			rank -= b.counts[best]!;
			continue;
		}
		for (const a of models.values()) {
			if (a === b) break;
			if (tier(a, b) !== best) continue;
			const key = pairKey(a, b);
			if (!drawn.has(key) && rank-- === 0) return { slots: [a.slot, b.slot], key, reset };
		}
		break;
	}
	throw new Error("Arena pair rank is outside the remaining pool.");
}

/** Check fallback before Git I/O; draw synchronously with fresh history after the last await. */
export function prepareArenaPair(pool: ForemanPool, rows: readonly ForemanQuotaSlot[]) {
	const models = foremanCandidates(pool, rows);
	if (!models.size) return { kind: "none" } as const;
	if (models.size === 1) return { kind: "single", slot: models.values().next().value!.slot } as const;
	return {
		kind: "pair" as const,
		draw(used: readonly string[], running: readonly string[], random = Math.random): ArenaPair {
			const busy = new Set(running.flatMap((key) => key.split("\t")));
			const ranked = new Map<string, Candidate>();
			for (const model of models.values()) {
				const priority = 3 * Number(model.verified) + Number(!busy.has(model.id));
				ranked.set(model.id, { ...model, priority, counts: emptyCounts() });
			}
			return drawPair(ranked, used, random);
		},
	};
}
