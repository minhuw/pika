import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { magpieModelName } from "./model-identity.ts";
import type { MagpieApi } from "./streams.ts";

export interface MagpieRouteMetadata {
	magpieRoute?: { canonicalId: string; owner?: string; group: boolean };
	magpieAliasTarget?: string;
	magpieServiceTiers?: string[];
}
export type MagpieModel = Model<MagpieApi> & MagpieRouteMetadata;
export interface MagpieAliasMessageMetadata { magpiePhysicalModel?: string }

/** Keep Pi's selection identity for recovery while recording the exact physical route. */
export function markMagpieAliasMessage(message: AssistantMessage, model: Model<any>): AssistantMessage & MagpieAliasMessageMetadata {
	const target = (model as MagpieRouteMetadata).magpieAliasTarget;
	return typeof target === "string" ? { ...message, model: model.id, magpiePhysicalModel: target } : message;
}

/** Restore physical IDs before SDK serialization so signed thinking and tool IDs replay unchanged. */
export function magpieRequestContext<T extends { messages: readonly unknown[] }>(context: T): T {
	let changed = false;
	const messages = context.messages.map(message => {
		if (!message || typeof message !== "object") return message;
		const row = message as Record<string, unknown>;
		if (row.role !== "assistant" || row.provider !== "magpie" || typeof row.magpiePhysicalModel !== "string") return message;
		changed = true;
		return { ...row, model: row.magpiePhysicalModel };
	});
	return changed ? { ...context, messages } as T : context;
}

type RawRow = Record<string, unknown> & { id: string };
function owner(value: unknown): string | undefined {
	return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) ? value : undefined;
}
function metadata({ id: _id, ...rest }: RawRow): Record<string, unknown> { return rest; }
function knownGroup(id: string): boolean { return /^(?:auto|group)\//.test(id); }

/** Preserve advertised IDs; only exact raw metadata clones establish shortened routes. */
export function addMagpieModelAliases(models: readonly Model<MagpieApi>[], entries: readonly unknown[]): MagpieModel[] {
	const advertised = new Set(models.map(model => model.id));
	const rows = new Map<string, RawRow>();
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
		const row = entry as RawRow;
		if (typeof row.id === "string" && advertised.has(row.id) && !rows.has(row.id)) rows.set(row.id, row);
	}
	const groups = [...rows.values()].filter(row => knownGroup(row.id));
	const routes = new Map<string, NonNullable<MagpieRouteMetadata["magpieRoute"]>>();
	for (const model of models) {
		const row = rows.get(model.id);
		const route = { canonicalId: model.id, owner: owner(row?.owned_by), group: knownGroup(model.id) };
		if (row && !route.group) {
			// A group's owned_by describes its first member, not its routing identity.
			const matches = groups.filter(group => group.id.endsWith(`/${row.id}`) && isDeepStrictEqual(metadata(group), metadata(row)));
			if (matches.length) {
				route.group = true;
				const onlyMatch = matches.length === 1 ? matches[0] : undefined;
				if (onlyMatch) route.canonicalId = onlyMatch.id;
			}
		}
		routes.set(model.id, route);
	}
	const result: MagpieModel[] = models.map(model => {
		const route = { ...routes.get(model.id)! };
		let row = rows.get(model.id);
		const visited = new Set<string>();
		while (row && !route.group && route.owner && !visited.has(row.id) && visited.size < rows.size) {
			visited.add(row.id);
			const target = rows.get(`${route.owner}/${row.id}`);
			if (!target || !isDeepStrictEqual(metadata(row), metadata(target))) break;
			const targetRoute = routes.get(target.id)!;
			route.canonicalId = targetRoute.canonicalId;
			route.group = targetRoute.group;
			row = target;
		}
		return { ...model, magpieRoute: route };
	});
	// Reserve exact auto shortcuts before concrete Claude aliases compete for names.
	for (const source of [...result]) {
		const name = magpieModelName(source.id);
		if (!name || source.id !== `auto/${name}` || advertised.has(name)) continue;
		result.push({ ...source, id: name, name, magpieRoute: { ...source.magpieRoute! }, magpieAliasTarget: source.id });
		advertised.add(name);
	}
	const families = new Map<string, MagpieModel[]>();
	for (const model of result) {
		const name = magpieModelName(model.id);
		if (!name || !/^claude-/.test(name) || model.magpieRoute!.group) continue;
		const family = families.get(name) ?? [];
		family.push(model);
		families.set(name, family);
	}
	for (const [name, family] of families) {
		if (advertised.has(name) || family.some(model => !model.magpieRoute!.owner)) continue;
		const canonicalIds = new Set(family.map(model => model.magpieRoute!.canonicalId));
		if (canonicalIds.size !== 1) continue;
		const canonicalId = family[0]?.magpieRoute?.canonicalId;
		if (!canonicalId) continue;
		const source = result.find(model => model.id === canonicalId);
		const route = source?.magpieRoute;
		if (!source || !route || route.group || !route.owner || !canonicalId.startsWith(`${route.owner}/`) ||
			family.some(model => model.magpieRoute!.owner !== route.owner)) continue;
		result.push({ ...source, id: name, name, magpieRoute: { ...route }, magpieAliasTarget: canonicalId });
	}
	return result;
}

export function resolveMagpieAlias<T extends Model<any>>(model: T): T {
	const target = (model as T & MagpieRouteMetadata).magpieAliasTarget;
	return typeof target === "string" ? { ...model, id: target } : model;
}

export type MagpieAliasFailure = "catalog_unavailable" | "target_missing" | "metadata_conflict" | "ambiguous" | "history_conflict";
const aliasErrors: Record<MagpieAliasFailure, string> = {
	catalog_unavailable: "Magpie's model catalog is unavailable, so the short model alias cannot be validated. Check the gateway and credentials, then run /magpie-refresh and retry.",
	target_missing: "Magpie's short model alias target is missing from the current model catalog. Run /magpie-refresh; if it remains missing, select an available explicit provider route.",
	metadata_conflict: "Magpie's short model alias route metadata conflicts with the selected source. Run /magpie-refresh and reselect the model, or select an explicit provider route.",
	ambiguous: "Magpie's short model alias has competing sources in the current model catalog. Select an explicit provider route to disambiguate the source.",
	history_conflict: "Magpie's short model alias conflicts with the physical source recorded in this session. Start a new session or select the explicit provider route previously used by this session.",
};
export class MagpieAliasRouteError extends Error {
	readonly code: MagpieAliasFailure;
	constructor(code: MagpieAliasFailure) {
		super(aliasErrors[code]);
		this.name = "MagpieAliasRouteError";
		this.code = code;
	}
}

/** Fail closed when a saved local short selection would silently change its physical source. */
export function assertMagpieAliasRoute(model: Model<any>, catalog: readonly Model<any>[], messages: readonly unknown[]): void {
	const alias = model as Model<any> & MagpieRouteMetadata;
	if (typeof alias.magpieAliasTarget !== "string") return;
	const targetId = alias.magpieAliasTarget;
	const fail: (code: MagpieAliasFailure) => never = code => { throw new MagpieAliasRouteError(code); };
	const name = magpieModelName(alias.id);
	const autoGroup = targetId === `auto/${name}`;
	if (!name || alias.id !== name || !alias.magpieRoute || alias.magpieRoute.canonicalId !== targetId ||
		(autoGroup ? alias.magpieRoute.group !== true : alias.magpieRoute.group || !owner(alias.magpieRoute.owner))) fail("metadata_conflict");
	if (!catalog.length) fail("catalog_unavailable");
	const target = catalog.find(row => row.id === targetId) as MagpieModel | undefined;
	if (!target) fail("target_missing");
	if (target.magpieAliasTarget !== undefined || !target.magpieRoute ||
		target.magpieRoute.canonicalId !== targetId || (autoGroup ? target.magpieRoute.group !== true :
			target.magpieRoute.group || target.magpieRoute.owner !== alias.magpieRoute.owner)) fail("metadata_conflict");
	if (autoGroup) {
		const current = catalog.find(row => row.id === name) as MagpieModel | undefined;
		if (current && (!current.magpieRoute?.group || current.magpieRoute.canonicalId !== targetId ||
			(current.magpieAliasTarget !== undefined && current.magpieAliasTarget !== targetId))) fail("metadata_conflict");
	} else {
		for (const row of catalog as readonly MagpieModel[]) {
			if (row.magpieAliasTarget !== undefined || magpieModelName(row.id) !== name || row.magpieRoute?.group) continue;
			if (!row.magpieRoute || !owner(row.magpieRoute.owner)) fail("metadata_conflict");
			if (row.magpieRoute.canonicalId !== targetId || row.magpieRoute.owner !== alias.magpieRoute.owner) fail("ambiguous");
		}
	}
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (typeof message !== "object" || message === null) continue;
		const prior = message as Record<string, unknown>;
		if (prior.role !== "assistant" || prior.provider !== "magpie" || typeof prior.model !== "string" || magpieModelName(prior.model) !== name) continue;
		// Pi can synthesize failures before the provider records a physical route.
		// These short-ID entries carry no source evidence; keep looking backwards.
		if (prior.model === alias.id && typeof prior.magpiePhysicalModel !== "string" &&
			(prior.stopReason === "error" || prior.stopReason === "aborted")) continue;
		const physicalId = typeof prior.magpiePhysicalModel === "string" ? prior.magpiePhysicalModel : prior.model;
		if (physicalId !== targetId) fail("history_conflict");
		break;
	}
}
