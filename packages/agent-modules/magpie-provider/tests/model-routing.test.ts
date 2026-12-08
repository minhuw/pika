import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { resolveModelScopeWithDiagnostics } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import { createMagpieProvider, parseModels } from "../index.ts";
import * as ma from "../model-aliases.ts";
import { selectMagpiePickerModels } from "../model-picker.ts";
import { hasConfiguredModelScope } from "../picker-scope.ts";
import * as fx from "./helpers/fixtures.ts";

const env = { MAGPIE_BASE_URL: "http://127.0.0.1:3425", MAGPIE_API_KEY: "fixture-key" };
const name = "claude-opus-5-5";
const rawA = { owned_by: "claude1", native_endpoints: ["/v1/messages"], context_window: 100000 };
const raw = { ...rawA, modalities: { input: ["text", "image"] }, custom_metadata: { ordered: [1, 2], flag: true } };
const gptA = { owned_by: "codex", display_name: "Original GPT", native_endpoints: ["/v1/responses"] };
const gpt = { ...gptA, modalities: { input: ["text", "image"] } };
const claude = { owned_by: "contabo", display_name: "Original Claude", native_endpoints: ["/v1/messages"] };
const catA = [
	{ ...gpt, id: "codex/gpt-6-astra" },
	{ ...claude, id: `contabo/claude/${name}` },
];
const catalog = [...catA, { ...gpt, id: "gpt-6-astra" }, { ...claude, id: `claude/${name}` }];
const v1 = { id: "gpt-6-astra", name: "gpt-6-astra", api: "openai-responses" };
const visible = [v1, { id: name, name, api: "anthropic-messages", magpieAliasTarget: `contabo/claude/${name}` }];
const row = (id: string, extra?: Record<string, unknown>) => ({ ...raw, ...extra, id });
const parse = (data: unknown[], origin = "https://gateway.example") => parseModels({ data }, origin);
const aliases = (ms: ma.MagpieModel[]) => ms.filter((m) => m.magpieAliasTarget !== undefined);
const aliasOf = (ms: ma.MagpieModel[]) => aliases(ms)[0];
const check =
	(m: ma.MagpieModel, cat: ma.MagpieModel[], hist: unknown[] = []) =>
	() =>
		ma.assertMagpieAliasRoute(m, cat, hist);
const authContext = { env: async () => undefined, fileExists: async () => false };
const temp = fx.useTempAgentDir("magpie-routing-");

it("synthesizes source-aware catalog aliases, proves clones, enforces owner/name rules, and leaves inputs untouched", () => {
	const autoOnly = parse([row(`claude1/${name}`), row(`claude1/nested/${name}`), row(`auto/${name}`)]);
	expect(aliases(autoOnly).map((m) => m.magpieAliasTarget)).toEqual([`auto/${name}`]);
	const entries = [row(`claude1/nested/${name}`), row(`nested/${name}`), row(`auto/${name}`)];
	const actual = parse(entries);
	expect(fx.idsOf(actual)).toEqual([...fx.idsOf(entries), name]);
	expect(actual[0].magpieRoute).toEqual({ canonicalId: entries[0].id, owner: "claude1", group: false });
	expect(actual[1].magpieRoute).toEqual(actual[0].magpieRoute);
	expect(actual[2].magpieRoute).toEqual({ canonicalId: entries[2].id, owner: "claude1", group: true });
	expect([actual[3], "magpieRoute" in entries[0]]).toEqual([{ ...actual[2], id: name, name, magpieAliasTarget: entries[2].id }, false]);

	for (const root of ["auto", "group"]) {
		const m = parse([row(`${root}/${name}`), row(name), row(`claude1/${name}`)]);
		expect(m[1].magpieRoute).toEqual({ canonicalId: `${root}/${name}`, owner: "claude1", group: true });
		expect([m[2].magpieRoute?.group, aliases(m)]).toEqual([false, []]);
	}
	const grp = parse([row(`auto/${name}`), row(`group/${name}`)]);
	const gCan = grp.map((m) => m.magpieRoute?.canonicalId);
	expect([gCan, aliasOf(grp).magpieRoute?.group]).toEqual([[`auto/${name}`, `group/${name}`, `auto/${name}`], true]);
	for (const diff of [{ custom_metadata: { ordered: [2, 1], flag: true } }, { context_window: 200000 }, { extra: undefined }]) {
		const m = parse([row(`claude1/nested/${name}`), row(`nested/${name}`, diff)]);
		expect([m[1].magpieRoute?.canonicalId, aliases(m)]).toEqual([`nested/${name}`, []]);
	}
	const reord = parse([row(`claude1/nested/${name}`), row(`nested/${name}`, { custom_metadata: { flag: true, ordered: [1, 2] } })]);
	expect(aliasOf(reord).magpieAliasTarget).toBe(`claude1/nested/${name}`);
	const chain = ["nested", "claude1/nested", "claude1/claude1/nested"].map((p) => row(`${p}/${name}`));
	for (const order of [chain, [...chain].reverse()]) {
		const m = parse(order);
		expect([m.every((x) => x.magpieRoute?.canonicalId === chain[2].id), aliasOf(m).magpieAliasTarget]).toEqual([true, chain[2].id]);
	}
	const distinct = parse([row(`claude1/${name}`), row(`claude2/${name}`, { owned_by: "claude2" })]);
	expect([distinct.map((m) => m.magpieRoute?.canonicalId), aliases(distinct)]).toEqual([[`claude1/${name}`, `claude2/${name}`], []]);
	for (const owned_by of [undefined, null, "", "bad owner", "nested/owner", "*", "..", "claude1\n"]) {
		expect(aliases(parse([row(`claude1/${name}`, { owned_by })]))).toEqual([]);
		expect(aliases(parse([row(`claude1/${name}`), row(`unknown/${name}`, { owned_by })]))).toEqual([]);
	}
	expect(aliases(parse([row(`other/${name}`)]))).toEqual([]);
	const bare = parse([row(`claude1/${name}`), row(name)]);
	const gotBare = [bare.length, bare[1].magpieRoute?.canonicalId, bare[1].magpieAliasTarget, ma.resolveMagpieAlias(bare[1])];
	expect(gotBare).toEqual([2, `claude1/${name}`, undefined, bare[1]]);
	for (const id of [name, "claude-3-7-sonnet", "claude-new-family@500k-build-fast"])
		expect(aliasOf(parse([row(`claude1/${id}`)]))).toMatchObject({ id, name: id, magpieAliasTarget: `claude1/${id}` });
	for (const id of ["gpt-5.4", "opus-5-5", "Claude-opus-5-5", "claude-model bad", "claude-model*"])
		expect(aliases(parse([row(`claude1/${id}`)]))).toEqual([]);
	const [base] = parse([row(`claude1/${name}`)]);
	const plain = { ...base };
	delete plain.magpieRoute;
	expect(ma.addMagpieModelAliases([plain], [null, row(`claude1/${name}`), row(`claude2/${name}`)])).toHaveLength(2);
	expect(plain).not.toHaveProperty("magpieRoute");
});

it("resolves aliases, enforces dispatch/provenance guards, and validates auto group aliases", () => {
	const models = parse([row(`claude1/${name}`)]);
	const alias = aliasOf(models);
	const resolved = ma.resolveMagpieAlias(alias);
	expect([ma.resolveMagpieAlias(models[0]), alias.id, resolved === alias]).toEqual([models[0], name, false]);
	expect(resolved).toEqual({ ...alias, id: `claude1/${name}` });
	expect(check(alias, models)).not.toThrow();
	const chkErr = (code: ma.MagpieAliasFailure, next: ma.MagpieModel[], advice: RegExp) => {
		const err = fx.catchSync(check(alias, next));
		expect(err).toBeInstanceOf(ma.MagpieAliasRouteError);
		expect(err).toMatchObject({ code, message: expect.stringMatching(advice) });
	};
	const ambig = parse([row(`claude1/${name}`), row(`claude2/${name}`, { owned_by: "claude2" })]);
	chkErr("catalog_unavailable", [], /catalog is unavailable.*\/magpie-refresh/);
	chkErr("target_missing", [alias], /target is missing.*\/magpie-refresh/);
	chkErr("metadata_conflict", parse([row(`claude1/${name}`, { owned_by: "claude2" })]), /metadata conflicts.*reselect/);
	chkErr("metadata_conflict", [{ ...models[0], magpieRoute: { ...models[0].magpieRoute!, group: true } }], /metadata conflicts.*reselect/);
	chkErr("metadata_conflict", [{ ...models[0], magpieRoute: undefined }], /metadata conflicts.*reselect/);
	chkErr("ambiguous", ambig, /competing sources.*explicit provider route/);
	expect(check({ ...alias, magpieRoute: undefined }, models)).toThrow(/metadata conflicts/);

	const msg = (provider: string, model: string, extra?: Record<string, unknown>) => ({ role: "assistant", provider, model, ...extra });
	const okH1 = [msg("magpie", name, { magpiePhysicalModel: `claude1/${name}` })];
	const okH2 = [msg("magpie", `claude2/${name}`), msg("magpie", `claude1/${name}`)];
	const okH3 = [null, { role: "user", model: `claude2/${name}` }, msg("anthropic", `claude2/${name}`), msg("magpie", "claude-other")];
	for (const h of [okH1, okH2, okH3]) expect(check(alias, models, h)).not.toThrow();
	expect(check(models[0], [], [msg("magpie", `claude2/${name}`)])).not.toThrow();
	const badHist = [
		[msg("magpie", `claude2/${name}`), msg("magpie", "gpt-5.4")],
		[msg("magpie", name, { magpiePhysicalModel: `claude2/${name}` })],
	];
	for (const h of badHist) expect(check(alias, models, h)).toThrow();
	for (const stopReason of ["error", "aborted"]) {
		const fail = msg("magpie", name, { stopReason });
		const fails = [fail, { ...fail, stopReason: "error" }];
		const prior = msg("magpie", name, { magpiePhysicalModel: `claude1/${name}`, stopReason: "toolUse" });
		for (const h of [fails, [prior, ...fails]]) expect(check(alias, models, h)).not.toThrow();
		const b1 = [
			[{ ...prior, magpiePhysicalModel: `claude2/${name}` }, ...fails],
			[{ ...prior, magpiePhysicalModel: undefined }, ...fails],
		];
		const b2 = [[{ ...fail, magpiePhysicalModel: `claude2/${name}` }], [{ ...fail, model: `claude2/${name}` }]];
		for (const h of [...b1, ...b2]) expect(check(alias, models, h)).toThrow();
	}
	const exactErr =
		/^Magpie's short model alias conflicts with the physical source recorded in this session\. Start a new session or select the explicit provider route previously used by this session\.$/;
	expect(check(alias, models, [msg("magpie", `SECRET/${name}`, { content: "SECRET" })])).toThrow(exactErr);

	const gName = "gpt-6-astra";
	const route = { id: `auto/${gName}`, native_endpoints: ["/v1/responses"], context_window: 123456, max_output_tokens: 1234 };
	const gModels = parse([route, row(`codex/${gName}`)]);
	expect(aliasOf(gModels)).toEqual({ ...gModels[0], id: gName, name: gName, magpieAliasTarget: route.id });
	expect(check(aliasOf(gModels), gModels)).not.toThrow();
	for (const id of [`group/${gName}`, `auto/nested/${gName}`, "auto/bad*name", "auto/bad name"])
		expect(aliases(parse([{ ...route, id }]))).toEqual([]);
	for (const cw of [route.context_window, 999]) {
		const m = parse([route, { ...route, id: gName, context_window: cw }]);
		expect([m.length, m[1].magpieAliasTarget, m[1].magpieRoute?.canonicalId]).toEqual([2, undefined, cw === 999 ? gName : route.id]);
	}
	const solo = parse([route]);
	const gAlias = aliasOf(solo);
	expect(check(gAlias, parse([{ ...route, owned_by: "other" }, row(`codex/${gName}`)]))).not.toThrow();
	expect(check(gAlias, [gAlias])).toThrow(/target is missing/);
	const conflictCat = parse([route, { id: gName, owned_by: "codex" }, { id: `codex/${gName}`, owned_by: "codex" }]);
	expect(check(gAlias, conflictCat)).toThrow(/metadata conflicts/);
	const badAP = [
		{ id: `nested/${gName}` },
		{ magpieRoute: { ...gAlias.magpieRoute!, group: false } },
		{ magpieAliasTarget: `group/${gName}` },
	];
	for (const patch of badAP) expect(check({ ...gAlias, ...patch }, solo)).toThrow(/metadata conflicts/);
	const badTP = [{ magpieAliasTarget: route.id }, { magpieRoute: undefined }, { magpieRoute: { ...solo[0].magpieRoute!, group: false } }];
	for (const patch of badTP) expect(check(gAlias, [{ ...solo[0], ...patch }])).toThrow(/metadata conflicts/);
	const prior = { role: "assistant", provider: "magpie", model: gName, magpiePhysicalModel: route.id };
	expect(check(gAlias, solo, [prior])).not.toThrow();
	for (const p of [`codex/${gName}`, gName]) expect(check(gAlias, solo, [{ ...prior, magpiePhysicalModel: p }])).toThrow(/physical source/);
	expect(check(gAlias, solo, [{ ...prior, model: `codex/${gName}`, magpiePhysicalModel: undefined }])).toThrow(/physical source/);
});

it("selects source-aware picker models without mutating catalog entries", () => {
	const parseL = (data: unknown[]) => parse(data, env.MAGPIE_BASE_URL);
	const s1 = selectMagpiePickerModels(parseL([{ ...claude, id: `auto/${name}`, native_endpoints: undefined }, ...catalog]));
	expect(fx.idsOf(s1)).toEqual([name, "gpt-6-astra", `contabo/claude/${name}`]);
	expect(s1[0]).toMatchObject({ magpieRoute: { group: true }, magpieAliasTarget: `auto/${name}` });

	for (const advertised of [false, true]) {
		const auto = { ...gpt, id: "auto/gpt-6-astra", native_endpoints: undefined, context_window: 64000 };
		const zRow = { ...gpt, owned_by: "token-zhang-s-gateway", id: "token-zhang-s-gateway/codex/gpt-6-astra" };
		const rows = [auto, { ...gpt, id: "codex/gpt-6-astra" }, zRow, ...(advertised ? [{ ...auto, id: "gpt-6-astra" }] : [])];
		const ms = parseL(rows);
		const sel = selectMagpiePickerModels(ms);
		expect(fx.idsOf(sel)).toEqual(["gpt-6-astra", "codex/gpt-6-astra", "token-zhang-s-gateway/codex/gpt-6-astra"]);
		expect(sel[0]).toMatchObject({ api: "openai-responses", contextWindow: 64000 });
		expect([sel.slice(1).every((m) => m.api === "openai-responses"), selectMagpiePickerModels(ms, true)]).toEqual([true, ms]);
		expect(fx.idsOf(ms.slice(0, rows.length))).toEqual(fx.idsOf(rows));
	}
	const chkPick = (rows: unknown[], exp: string[], noAlias = false) => {
		const ms = parseL(rows);
		expect(fx.idsOf(selectMagpiePickerModels(ms))).toEqual(exp);
		if (noAlias) expect(ms.some((m) => m.magpieAliasTarget)).toBe(false);
	};
	const qA = [
		{ ...gpt, id: "auto/gpt-6-astra" },
		{ ...gpt, id: "gpt-6-astra", context_window: 999 },
	];
	const qRows = [...qA, { ...gpt, id: "group/gpt-6-astra" }, { ...gpt, id: "auto/nested/gpt-6-astra" }];
	chkPick(qRows, fx.idsOf(qRows));
	const cl = (owned_by: string | undefined, p: string) => ({ ...claude, owned_by, id: `${p}/${name}` });
	chkPick([cl("claude1", "claude1"), cl("claude2", "claude2")], [`claude1/${name}`, `claude2/${name}`], true);
	for (const ob of ["contabo", undefined])
		chkPick([cl(ob, "contabo/claude1"), cl(ob, "contabo/claude2")], [`contabo/claude1/${name}`, `contabo/claude2/${name}`], true);
	const mix1 = [
		{ ...gpt, id: "codex/gpt-6-astra" },
		{ ...gpt, id: "gpt-6-astra" },
	];
	chkPick([...mix1, { ...gpt, owned_by: "relay", id: "relay/gpt-6-astra" }], ["codex/gpt-6-astra", "relay/gpt-6-astra"]);
	chkPick([{ id: "a/model" }, { id: "b/model" }, { id: "model" }], ["a/model", "b/model", "model"]);
	const names = ["claude-model", "claude-Model", "claude-model-fast", "claude-model@500k"];
	chkPick(
		names.map((n) => ({ ...claude, id: `contabo/${n}` })),
		names,
	);

	const models = parseL(catalog);
	const before = structuredClone(models);
	for (const m of models) Object.freeze(m);
	Object.freeze(models);
	const sel = selectMagpiePickerModels(models);
	expect(sel).toMatchObject(visible);
	const got = [sel.length, models, fx.idsOf(models), selectMagpiePickerModels(models, true)];
	expect(got).toEqual([2, before, [...fx.idsOf(catalog), name], models]);
	for (const m of sel) {
		const orig = models.find((c) => c.id === m.id)!;
		expect([m, m.cost]).toEqual([{ ...orig, name: m.id }, orig.cost]);
	}
});

it("integrates picker filtering, scoped availability, diagnostics, refresh retention, and scope detection", async () => {
	const ids = ["auto/gpt-6-astra", "codex/gpt-6-astra", "token-zhang-s-gateway/codex/gpt-6-astra"];
	fx.stubJson({ data: ids.map((id) => ({ id, native_endpoints: ["/v1/responses"] })) });
	const m1 = createModels({ credentials: new InMemoryCredentialStore(), authContext });
	let scoped = false;
	m1.setProvider(createMagpieProvider(env, undefined, undefined, () => scoped));
	expect((await m1.refresh({ providers: ["magpie"], force: true })).errors.size).toBe(0);
	for (const id of [...ids, "gpt-6-astra"]) expect(m1.getModel("magpie", id)?.id).toBe(id);
	expect(fx.idsOf(await m1.getAvailable("magpie"))).toEqual(["gpt-6-astra", ...ids.slice(1)]);
	scoped = true;
	const allIds = [...ids, "gpt-6-astra"];
	expect([fx.idsOf(await m1.getAvailable("magpie")), fx.idsOf(await m1.getAllAvailable("magpie"))]).toEqual([allIds, allIds]);

	fx.stubJson({ data: catalog });
	const [m2, p2] = [createModels({ credentials: new InMemoryCredentialStore(), authContext }), createMagpieProvider(env)];
	m2.setProvider(p2);
	expect((await m2.refresh({ providers: ["magpie"], force: true })).errors.size).toBe(0);
	const [rawM, avail] = [p2.getModels(), await m2.getAvailable("magpie")];
	expect(avail).toMatchObject(visible);
	expect([rawM.length, m2.getModels("magpie"), avail.length, await m2.getAllAvailable("magpie")]).toEqual([5, rawM, 2, avail]);
	expect([m2.getModel("magpie", "codex/gpt-6-astra"), m2.getModel("magpie", `contabo/claude/${name}`)]).toEqual([rawM[0], rawM[1]]);
	expect(m2.getModel("magpie", name)).toMatchObject({ magpieAliasTarget: rawM[1].id });

	vi.stubEnv("PI_OFFLINE", "1");
	const [rt1, prov1] = [await fx.createRuntime(temp.dir), createMagpieProvider(env, undefined, undefined, () => scoped)];
	scoped = true;
	await fx.registerProviderAndSettle(rt1, prov1);
	await rt1.refresh({ providers: ["magpie"], allowNetwork: true, force: true });
	const res = await resolveModelScopeWithDiagnostics([`magpie/contabo/claude/${name}:low`, "magpie/codex/gpt-6-astra:high"], rt1);
	const pairs = res.scopedModels.map(({ model, thinkingLevel }) => [model.id, thinkingLevel]);
	expect(res.diagnostics).toEqual([]);
	expect(pairs).toEqual([
		[`contabo/claude/${name}`, "low"],
		["codex/gpt-6-astra", "high"],
	]);
	const availSet = new Set(fx.idsOf(rt1.getAvailableSnapshot()));
	expect([res.scopedModels.every(({ model }) => availSet.has(model.id)), availSet.has(name)]).toEqual([true, true]);
	const scopeIds = async (p: string) => (await resolveModelScopeWithDiagnostics([p], rt1)).scopedModels.map(({ model }) => model.id);
	const gotScopes = [await scopeIds(`magpie/${name}:high`), await scopeIds("magpie/codex/*:high"), await scopeIds("Original GPT:high")];
	expect(gotScopes).toEqual([[name], ["codex/gpt-6-astra"], ["gpt-6-astra"]]);
	scoped = false;
	await rt1.refresh({ providers: ["magpie"], allowNetwork: false, force: true });
	expect(rt1.getAvailableSnapshot()).toMatchObject(visible);
	expect(rt1.getAvailableSnapshot()).toHaveLength(2);

	const [rt2, p3] = [await fx.createRuntime(temp.dir), createMagpieProvider(env)];
	await fx.registerProviderAndSettle(rt2, p3);
	const reload = () => rt2.refresh({ providers: ["magpie"], allowNetwork: true, force: true });
	await reload(), expect(rt2.getAvailableSnapshot()).toMatchObject(visible);
	fx.stubJson({ data: [...catalog, { ...claude, owned_by: "claude2", id: `claude2/${name}` }] });
	const gotAmb = [(await reload()).errors.size, rt2.getModel("magpie", name), fx.idsOf(rt2.getAvailableSnapshot())];
	expect(gotAmb).toEqual([0, undefined, [`contabo/claude/${name}`, "gpt-6-astra", `claude2/${name}`]]);
	const [prevM, prevV] = [p3.getModels(), rt2.getAvailableSnapshot()];
	fx.stubReject("fixture offline");
	expect([(await reload()).errors.has("magpie"), p3.getModels(), rt2.getAvailableSnapshot()]).toEqual([true, prevM, prevV]);

	const [project, agent] = [join(temp.dir, "project"), join(temp.dir, "agent")];
	const [aPath, pPath] = [join(agent, "settings.json"), join(project, ".pi", "settings.json")];
	mkdirSync(join(project, ".pi"), { recursive: true }), mkdirSync(agent);
	const unavail = () => {
		throw new Error("Extension runtime is not initialized.");
	};
	const chk = (read: () => unknown = unavail, argv: string[] = []) => hasConfiguredModelScope(read, argv, project, agent);
	const cliGot = [chk(() => ({}), ["--models", "magpie/codex/*:high"]), chk(() => ({}), ["--", "--models", "prompt text"]), chk()];
	expect(cliGot).toEqual([true, false, false]);
	writeFileSync(aPath, '{"enabledModels":[]}'), writeFileSync(pPath, "{}");
	const setGot = [chk(), chk(() => ({ enabledModels: ["magpie/codex/gpt-6-astra"] })), chk(() => ({ enabledModels: [] })), chk(() => ({}))];
	expect(setGot).toEqual([false, true, false, false]);
	for (const p of [aPath, pPath]) {
		writeFileSync(aPath, '{"enabledModels":[]}'), writeFileSync(pPath, "{}");
		const contents = '\uFEFF{"enabledModels":["magpie/codex/gpt-6-astra:high"]}';
		writeFileSync(p, contents), expect([chk(), readFileSync(p, "utf8")]).toEqual([true, contents]);
	}
	writeFileSync(aPath, "{");
	expect([chk(), chk(() => ({ enabledModels: "malformed" }))]).toEqual([true, true]);
});
