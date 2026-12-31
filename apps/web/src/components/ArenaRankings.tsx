import { useId, useState } from "react";
import { arenaModelLabel } from "../lib/arena";
import { plural } from "../lib/format";
import { bareModel } from "../lib/model";
import type { ArenaRanking } from "../lib/types";
import { inferMaker, MakerLogo } from "../nodes/workspace/hud/modelIcons";
import { Icon } from "./icons";
import { hasModelMark, ModelMark, modelTextClass } from "./ModelName";
import { Button, cn, Pressable } from "./ui";

const PREVIEW_ROWS = 5;

const EXTRA_MAKER_TEXT: Readonly<Record<string, string>> = {
	qwen: "text-model-qwen",
	mistral: "text-model-mistral",
	minimax: "text-model-minimax",
};

/** Accessible maker text colour inferred strictly from the bare model name (never a gateway provider). */
export function arenaModelTextClass(modelId: string): string | undefined {
	const known = modelTextClass(modelId);
	if (known) return known;
	const inferred = inferMaker(undefined, bareModel(modelId));
	return EXTRA_MAKER_TEXT[inferred];
}

/**
 * Maker mark for an Arena model, inferred strictly from its bare model name so gateway routes show the model's own
 * maker. Uses `ModelMark` for the core Archive marks and falls back to `MakerLogo` for additional catalog makers
 * (`qwen`, `mistral`, `minimax`), rendering nothing for unknown models.
 */
export function ArenaModelMark({ modelId, size = 14, className }: { modelId: string; size?: number; className?: string }) {
	if (hasModelMark(modelId)) {
		return <ModelMark model={modelId} size={size} className={className} />;
	}
	const inferred = inferMaker(undefined, bareModel(modelId));
	if (inferred === "other") return null;
	return (
		<span className="inline-flex shrink-0 items-center" data-model-mark={inferred}>
			<MakerLogo maker={inferred} size={size} className={className} />
		</span>
	);
}

/** Equal displayed Elo shares a rank. The server supplies a stable order within each tie. */
export function ArenaRankings({ rankings }: { rankings: ArenaRanking[] }) {
	const [expanded, setExpanded] = useState(false);
	const [explain, setExplain] = useState(false);
	const infoId = useId();
	const heading = useId();
	const games = rankings.reduce((n, row) => n + row.wins + row.draws + row.losses, 0) / 2;
	const visible = expanded ? rankings : rankings.slice(0, PREVIEW_ROWS);
	const rows = visible.reduce<Array<{ row: ArenaRanking; rank: number }>>((acc, row, index) => {
		const prev = acc[index - 1];
		const rank = prev && prev.row.elo === row.elo ? prev.rank : index + 1;
		acc.push({ row, rank });
		return acc;
	}, []);

	return (
		<section aria-labelledby={heading} className="mt-5 rounded-md border border-line bg-raised" data-arena-rankings="">
			<div className="flex items-center justify-between gap-2 px-3 py-2 sm:px-4">
				<div className="flex flex-wrap items-baseline gap-x-2">
					<h2 id={heading} className="text-ui font-semibold text-ink">
						Overall rankings
					</h2>
					<span className="tnum text-meta text-muted">{plural(games, "rated match", "rated matches")}</span>
				</div>
				<Pressable
					aria-label="How Elo works"
					aria-expanded={explain}
					aria-controls={infoId}
					onClick={() => setExplain(!explain)}
					className="-my-1 -mr-1 h-6 gap-1 rounded-sm px-1.5 text-meta text-muted hover:bg-hover hover:text-ink"
				>
					<Icon name="info" size={14} />
					<span className="hidden sm:inline">How Elo works</span>
				</Pressable>
			</div>
			<p hidden={!explain} id={infoId} className="max-w-[90ch] px-3 pb-3 text-meta text-muted sm:px-4">
				Each model starts at 1500 Elo per provider (K = 32). Beating a stronger opponent earns more points. A draw scores half a point.
				Ratings use blind wins, draws and losses across all projects, regardless of adoption or list filters.
			</p>
			{rankings.length === 0 ? (
				<p className="px-3 pb-3 text-talk text-muted sm:px-4">Rankings appear after the first blind win or draw.</p>
			) : (
				<table aria-labelledby={heading} className="tnum w-full table-fixed text-right text-meta sm:text-ui">
					<thead className="border-y border-line bg-soft/60 text-meta text-muted [&_th]:py-1.5 [&_th]:font-medium">
						<tr>
							<th scope="col" className="w-8 text-center sm:w-12" aria-label="Rank">
								#
							</th>
							<th scope="col" className="text-left">
								Model
							</th>
							<th scope="col" className="w-11 sm:w-20">
								Elo
							</th>
							<th scope="col" className="w-12 sm:w-20">
								Games
							</th>
							<th scope="col" className="w-6 sm:w-16" aria-label="Wins">
								W<span className="max-sm:hidden">ins</span>
							</th>
							<th scope="col" className="w-6 sm:w-16" aria-label="Draws">
								D<span className="max-sm:hidden">raws</span>
							</th>
							<th scope="col" className="w-8 pr-3 sm:w-20 sm:pr-4" aria-label="Losses">
								L<span className="max-sm:hidden">osses</span>
							</th>
							<th scope="col" className="hidden w-1/5 px-4 text-left lg:table-cell">
								Results
							</th>
						</tr>
					</thead>
					<tbody>
						{rows.map(({ row: { provider, modelId, elo, wins, draws, losses }, rank }) => (
							<tr key={JSON.stringify([provider, modelId])} className="border-b border-line text-ink last:border-b-0 hover:bg-hover">
								<td className={cn("text-center", rank === 1 ? "font-semibold text-accent" : "text-subtle")}>{rank}</td>
								<th scope="row" className="py-1.5 text-left font-medium" title={`${provider}/${modelId}`}>
									<div className="flex items-center gap-1.5 pr-1">
										<span className="min-w-0 [overflow-wrap:anywhere]">{arenaModelLabel(modelId)}</span>
										<ArenaModelMark modelId={modelId} size={14} className="shrink-0" />
									</div>
								</th>
								<td className="font-semibold">{elo}</td>
								<td>{wins + draws + losses}</td>
								<td className={wins ? "text-green" : "text-subtle"}>{wins}</td>
								<td className="text-subtle">{draws}</td>
								<td className={cn("pr-3 sm:pr-4", losses ? "text-red" : "text-subtle")}>{losses}</td>
								<td className="hidden px-4 lg:table-cell">
									<div aria-hidden="true" className="flex h-1.5 overflow-hidden rounded-full">
										<span className="bg-green/75" style={{ flex: wins }} />
										<span className="bg-muted/40" style={{ flex: draws }} />
										<span className="bg-red/70" style={{ flex: losses }} />
									</div>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
			{rankings.length > PREVIEW_ROWS && (
				<Button
					type="button"
					variant="ghost"
					size="xs"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
					className="h-auto w-full rounded-t-none rounded-b-md border-t border-line py-1.5 text-meta font-medium text-accent hover:bg-hover"
				>
					{expanded ? "Show top 5" : `Show all ${rankings.length} models`}
				</Button>
			)}
		</section>
	);
}
