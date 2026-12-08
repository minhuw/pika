import type { MagpieRouteMetadata } from "./model-aliases.ts";
import { magpieModelName } from "./model-identity.ts";

interface PickerModel extends MagpieRouteMetadata {
	id: string;
	name: string;
	api: string;
}
const nativeApi = (api: string) => api === "openai-responses" || api === "anthropic-messages";
const compareRoutes = (a: PickerModel, b: PickerModel) =>
	a.id.split("/").length - b.id.split("/").length || Number(nativeApi(b.api)) - Number(nativeApi(a.api)) || a.id.length - b.id.length;

/** Collapse proven aliases of one source; equally named sources and groups remain distinct. */
export function selectMagpiePickerModels<T extends PickerModel>(models: readonly T[], preserveScope = false): T[] {
	if (preserveScope) return [...models];
	const autoNames = new Set(
		models.flatMap((m) => (m.magpieRoute?.group && m.id === `auto/${magpieModelName(m.id)}` ? [magpieModelName(m.id)] : [])),
	);
	const sources = new Map<string, Set<string>>();
	for (const m of models) {
		if (m.magpieRoute?.group) continue;
		const name = magpieModelName(m.id) ?? m.id;
		(sources.get(name) ?? sources.set(name, new Set()).get(name)!).add(m.magpieRoute?.canonicalId ?? m.id);
	}
	const isQualified = (m: PickerModel, name: string) =>
		Boolean(m.magpieRoute?.group || autoNames.has(name) || (sources.get(name)?.size ?? 0) > 1);
	const selected = new Map<string, T>();
	for (const m of models) {
		const name = magpieModelName(m.id) ?? m.id;
		const canonicalId = m.magpieRoute?.canonicalId ?? m.id;
		const qualified = !(m.magpieRoute?.group && canonicalId === `auto/${name}`) && isQualified(m, name);
		const prev = selected.get(canonicalId);
		const pref = qualified && prev ? Number(prev.id === canonicalId) - Number(m.id === canonicalId) : 0;
		if (!prev || (pref || compareRoutes(m, prev)) < 0) selected.set(canonicalId, m);
	}
	return Array.from(selected.values(), (m) => {
		const name = magpieModelName(m.id) ?? m.id;
		return { ...m, name: isQualified(m, name) ? m.id : name };
	});
}
