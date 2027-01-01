import type { CloudConversationUsage, CloudUsageBucket } from "../lib/cloud";
import type { HudTelemetrySnapshot, HudUsageCostBreakdown } from "../nodes/workspace/hud/types";

const finiteNonNegative = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * One Cloud usage adapter: the server forwards pi-durable's `UsageDoc` (`{ models, tools }`), whose model buckets
 * accumulate input/output/cache tokens and their reported cost. Totals span the whole conversation.
 */
export function cloudUsageTelemetry(usage: CloudConversationUsage | undefined): HudTelemetrySnapshot | undefined {
	if (!usage || typeof usage !== "object") return undefined;
	const buckets = Object.values(usage.models ?? {}).filter(
		(bucket): bucket is CloudUsageBucket => Boolean(bucket) && typeof bucket === "object",
	);
	if (buckets.length === 0) return undefined;
	let input = 0;
	let output = 0;
	let thinking = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let reportedTotalTokens = 0;
	let costInput = 0;
	let costOutput = 0;
	let costCacheRead = 0;
	let costCacheWrite = 0;
	let reportedCostTotal = 0;
	let hasReportedCostTotal = false;
	for (const bucket of buckets) {
		input += finiteNonNegative(bucket.input) ?? 0;
		// `reasoning` is part of `output`; the strip lists the two apart, as the node's telemetry does.
		const bucketOutput = finiteNonNegative(bucket.output) ?? 0;
		const bucketThinking = Math.min(bucketOutput, finiteNonNegative(bucket.reasoning) ?? 0);
		output += bucketOutput - bucketThinking;
		thinking += bucketThinking;
		cacheRead += finiteNonNegative(bucket.cacheRead) ?? 0;
		cacheWrite += finiteNonNegative(bucket.cacheWrite) ?? 0;
		reportedTotalTokens += finiteNonNegative(bucket.totalTokens) ?? 0;
		const cost = bucket.cost;
		if (cost && typeof cost === "object") {
			const cInput = finiteNonNegative(cost.input);
			const cOutput = finiteNonNegative(cost.output);
			const cCacheRead = finiteNonNegative(cost.cacheRead);
			const cCacheWrite = finiteNonNegative(cost.cacheWrite);
			const cTotal = finiteNonNegative(cost.total);
			if (cInput !== undefined) costInput += cInput;
			if (cOutput !== undefined) costOutput += cOutput;
			if (cCacheRead !== undefined) costCacheRead += cCacheRead;
			if (cCacheWrite !== undefined) costCacheWrite += cCacheWrite;
			if (cTotal !== undefined && cTotal > 0) {
				reportedCostTotal += cTotal;
				hasReportedCostTotal = true;
			}
		}
	}
	const partsSum = input + output + thinking + cacheRead + cacheWrite;
	const totalTokens = reportedTotalTokens > 0 ? reportedTotalTokens : partsSum;
	if (totalTokens <= 0 && !hasReportedCostTotal) return undefined;
	const costUsd = hasReportedCostTotal ? reportedCostTotal : undefined;
	const costBreakdown: HudUsageCostBreakdown | undefined =
		costUsd !== undefined
			? {
					...(costInput > 0 ? { input: costInput } : {}),
					...(costOutput > 0 ? { output: costOutput } : {}),
					...(costCacheRead > 0 ? { cacheRead: costCacheRead } : {}),
					...(costCacheWrite > 0 ? { cacheWrite: costCacheWrite } : {}),
					total: costUsd,
				}
			: undefined;
	return {
		usage: {
			input,
			output,
			thinking,
			cacheRead,
			cacheWrite,
			totalTokens,
			...(costUsd !== undefined ? { costUsd } : {}),
			...(costBreakdown ? { costBreakdown } : {}),
			scope: "conversation",
		},
	};
}
