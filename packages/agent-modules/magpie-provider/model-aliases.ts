import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { isRecord } from "./http-stream.ts";
import { magpieModelName } from "./model-identity.ts";
import type { MagpieApi } from "./streams.ts";

export type MagpieRouteMetadata = {
	magpieRoute?: { canonicalId: string; owner?: string; group: boolean };
	magpieAliasTarget?: string;
	magpieServiceTiers?: string[];
};
export type MagpieModel = Model<MagpieApi> & MagpieRouteMetadata;
export type MagpieAliasMessageMetadata = { magpiePhysicalModel?: string };

/** Keep Pi's selection identity for recovery while recording the exact physical route. */
export function markMagpieAliasMessage(message: AssistantMessage, model: Model<any>): AssistantMessage & MagpieAliasMessageMetadata {
	const target = (model as MagpieRouteMetadata).magpieAliasTarget;
	return typeof target === "string" ? { ...message, model: model.id, magpiePhysicalModel: target } : message;
}
/** Restore physical IDs before SDK serialization so signed thinking and tool IDs replay unchanged. */
export function magpieRequestContext<T extends { messages: readonly unknown[] }>(context: T): T {
	let changed = false;
	const messages = context.messages.map((m) => {
		if (!isRecord(m) || m.role !== "assistant" || m.provider !== "magpie" || typeof m.magpiePhysicalModel !== "string") return m;
		changed = true;
		return { ...m, model: m.magpiePhysicalModel };
	});
	return changed ? ({ ...context, messages } as T) : context;
}

type RawRow = Record<string, unknown> & { id: string };
const owner = (v: unknown) => (typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(v) ? v : undefined);
const metadata = ({ id: _id, ...rest }: RawRow) => rest;
const knownGroup = (id: string) => /^(?:auto|group)\//.test(id);

/** Preserve advertised IDs; only exact raw metadata clones establish shortened routes. */
export function addMagpieModelAliases(models: readonly Model<MagpieApi>[], entries: readonly unknown[]): MagpieModel[] {
	const advertised = new Set(models.map((m) => m.id));
	const rows = new Map<string, RawRow>();
	for (const e of entries)
		if (isRecord(e) && typeof e.id === "string" && advertised.has(e.id) && !rows.has(e.id)) rows.set(e.id, e as RawRow);
	const groups = [...rows.values()].filter((r) => knownGroup(r.id));
	const routes = new Map<string, NonNullable<MagpieRouteMetadata["magpieRoute"]>>();
	for (const model of models) {
		const row = rows.get(model.id);
		const route = { canonicalId: model.id, owner: owner(row?.owned_by), group: knownGroup(model.id) };
		if (row && !route.group) {
			const matches = groups.filter((g) => g.id.endsWith(`/${row.id}`) && isDeepStrictEqual(metadata(g), metadata(row)));
			if (matches.length) Object.assign(route, { group: true, ...(matches.length === 1 ? { canonicalId: matches[0]!.id } : {}) });
		}
		routes.set(model.id, route);
	}
	const result: MagpieModel[] = models.map((model) => {
		const route = { ...routes.get(model.id)! };
		let row = rows.get(model.id);
		const visited = new Set<string>();
		while (row && !route.group && route.owner && !visited.has(row.id) && visited.size < rows.size) {
			visited.add(row.id);
			const target = rows.get(`${route.owner}/${row.id}`);
			if (!target || !isDeepStrictEqual(metadata(row), metadata(target))) break;
			const tr = routes.get(target.id)!;
			Object.assign(route, { canonicalId: tr.canonicalId, group: tr.group });
			row = target;
		}
		return { ...model, magpieRoute: route };
	});
	// Reserve exact auto shortcuts before concrete Claude aliases compete for names.
	for (const src of [...result]) {
		const name = magpieModelName(src.id);
		if (!name || src.id !== `auto/${name}` || advertised.has(name)) continue;
		result.push({ ...src, id: name, name, magpieRoute: { ...src.magpieRoute! }, magpieAliasTarget: src.id });
		advertised.add(name);
	}
	const families = new Map<string, MagpieModel[]>();
	for (const m of result) {
		const name = magpieModelName(m.id);
		if (name && /^claude-/.test(name) && !m.magpieRoute!.group) (families.get(name) ?? families.set(name, []).get(name)!).push(m);
	}
	for (const [name, family] of families) {
		if (advertised.has(name) || family.some((m) => !m.magpieRoute!.owner)) continue;
		const canonicalIds = new Set(family.map((m) => m.magpieRoute!.canonicalId));
		const canonicalId = canonicalIds.size === 1 ? family[0]?.magpieRoute?.canonicalId : undefined;
		const src = canonicalId ? result.find((m) => m.id === canonicalId) : undefined;
		const r = src?.magpieRoute;
		if (src && r && !r.group && r.owner && canonicalId!.startsWith(`${r.owner}/`) && family.every((m) => m.magpieRoute!.owner === r.owner))
			result.push({ ...src, id: name, name, magpieRoute: { ...r }, magpieAliasTarget: canonicalId });
	}
	return result;
}

export function resolveMagpieAlias<T extends Model<any>>(model: T): T {
	const target = (model as T & MagpieRouteMetadata).magpieAliasTarget;
	return typeof target === "string" ? { ...model, id: target } : model;
}

export type MagpieAliasFailure = "catalog_unavailable" | "target_missing" | "metadata_conflict" | "ambiguous" | "history_conflict";
const aliasErrors: Record<MagpieAliasFailure, string> = {
	catalog_unavailable:
		"Magpie's model catalog is unavailable, so the short model alias cannot be validated. Check the gateway and credentials, then run /magpie-refresh and retry.",
	target_missing:
		"Magpie's short model alias target is missing from the current model catalog. Run /magpie-refresh; if it remains missing, select an available explicit provider route.",
	metadata_conflict:
		"Magpie's short model alias route metadata conflicts with the selected source. Run /magpie-refresh and reselect the model, or select an explicit provider route.",
	ambiguous:
		"Magpie's short model alias has competing sources in the current model catalog. Select an explicit provider route to disambiguate the source.",
	history_conflict:
		"Magpie's short model alias conflicts with the physical source recorded in this session. Start a new session or select the explicit provider route previously used by this session.",
};
export class MagpieAliasRouteError extends Error {
	readonly code: MagpieAliasFailure;
	constructor(code: MagpieAliasFailure) {
		super(aliasErrors[code]);
		this.name = "MagpieAliasRouteError";
		this.code = code;
	}
}
function failAlias(code: MagpieAliasFailure): never {
	throw new MagpieAliasRouteError(code);
}

/** Fail closed when a saved local short selection would silently change its physical source. */
export function assertMagpieAliasRoute(model: Model<any>, catalog: readonly Model<any>[], messages: readonly unknown[]): void {
	const alias = model as Model<any> & MagpieRouteMetadata;
	const targetId = alias.magpieAliasTarget;
	if (typeof targetId !== "string") return;
	const name = magpieModelName(alias.id);
	const autoGroup = targetId === `auto/${name}`;
	const route = alias.magpieRoute;
	const routeOk = (r: MagpieRouteMetadata["magpieRoute"], expectedOwner?: string) =>
		Boolean(
			r && r.canonicalId === targetId && (autoGroup ? r.group : !r.group && (expectedOwner ? r.owner === expectedOwner : owner(r.owner))),
		);
	if (!name || alias.id !== name || !routeOk(route)) failAlias("metadata_conflict");
	if (!catalog.length) failAlias("catalog_unavailable");
	const target = catalog.find((r) => r.id === targetId) as MagpieModel | undefined;
	if (!target) failAlias("target_missing");
	if (target.magpieAliasTarget !== undefined || !routeOk(target.magpieRoute, route!.owner)) failAlias("metadata_conflict");
	if (autoGroup) {
		const cur = catalog.find((r) => r.id === name) as MagpieModel | undefined;
		const badCur =
			cur &&
			(!cur.magpieRoute?.group ||
				cur.magpieRoute.canonicalId !== targetId ||
				(cur.magpieAliasTarget !== undefined && cur.magpieAliasTarget !== targetId));
		if (badCur) failAlias("metadata_conflict");
	} else {
		for (const row of catalog as readonly MagpieModel[]) {
			if (row.magpieAliasTarget !== undefined || magpieModelName(row.id) !== name || row.magpieRoute?.group) continue;
			const rr = row.magpieRoute;
			if (!rr || !owner(rr.owner)) failAlias("metadata_conflict");
			if (rr.canonicalId !== targetId || rr.owner !== route!.owner) failAlias("ambiguous");
		}
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const p = messages[i];
		if (
			!isRecord(p) ||
			p.role !== "assistant" ||
			p.provider !== "magpie" ||
			typeof p.model !== "string" ||
			magpieModelName(p.model) !== name
		)
			continue;
		if (p.model === alias.id && typeof p.magpiePhysicalModel !== "string" && (p.stopReason === "error" || p.stopReason === "aborted"))
			continue;
		if ((typeof p.magpiePhysicalModel === "string" ? p.magpiePhysicalModel : p.model) !== targetId) failAlias("history_conflict");
		break;
	}
}
