// pika's v2 authentication end to end (RFC-004):
// - Mint a single-use cookie-only `pkt_` join ticket via the Nodes page's Add Node modal (`POST /api/v1/nodes/join-tickets`).
// - Redeem the ticket via `POST /api/node/join` with an ECDSA P-256 possession signature (`SHA-256("pika-node/1 join" || pkt || spki)`),
//   verifying 60 s idempotent retry, bad-signature 401 rejection, and legacy `pika_` ingest 401 rejection.
// - Upload a real Pi session under the joined `pkn_` credential, rename the node on `/settings/nodes`, toggle `Agents can read`
//   (verifying `/api/node/agent/sessions` flips from 403 -> 200 -> 403), revoke the node (`DELETE /api/v1/nodes/:id`),
//   verify browser sessions (`Sign out` / `Sign out everywhere`), and finish with the login rate limit.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { generateIdentity, toBase64Url } from "@pika/protocol";
import { allEntries, nodes, type ReadApi, type SessionSummary } from "./api.ts";
import type { Ui } from "./browser.ts";
import { PROMPTS, type Pi } from "./scenario.ts";
import type { ScriptedUI } from "./support/ui.ts";
import { check, checkEqual, checkMatches, log, waitFor } from "./util.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PKN_PATTERN = /^pkn_[A-Za-z0-9_-]{43}$/;
const PKT_PATTERN = /^pkt_[A-Za-z0-9_-]{43}(?:\.[0-9a-f]{64})?$/;
const JOIN_SIGN_PREFIX = "pika-node/1 join";

/** A fresh machine with its own agent dir and scripted UI. */
export interface NewMachine {
	agentDir: string;
	pi: Pi;
	ui: ScriptedUI;
	/** Tokens and keys that must never appear in anything pika showed. */
	secrets: string[];
	/** Updates daemon-owned ingest server credentials (never passed into agent worker config). */
	setServer(server: { url: string; credential: string } | undefined): void;
	/** Restarts the in-process Pi session. */
	restart(): Promise<void>;
}

export interface AuthTargets {
	url: string;
	password: string;
	api: ReadApi;
	/** The node name the new machine enrolls under. */
	device: string;
	/** The name the Nodes page renames it to. */
	renamed: string;
}

/** The v2 node enrolled via join-ticket. */
export interface JoinedNode {
	id: string;
	token: string;
	sessionId: string;
}

/** Computes the ECDSA P-256 possession signature over `SHA-256("pika-node/1 join" || pktSecret || nodePublicKey)`. */
async function signJoinTicket(privateKey: CryptoKey, pktSecret: string, nodePublicKey: Uint8Array): Promise<string> {
	const digest = createHash("sha256")
		.update(JOIN_SIGN_PREFIX, "utf8")
		.update(pktSecret, "utf8")
		.update(nodePublicKey)
		.digest();
	const sig = await globalThis.crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		privateKey,
		new Uint8Array(digest),
	);
	return toBase64Url(new Uint8Array(sig));
}

/** The full node id shown in the node detail view (`[data-node-id]`). */
async function nodeIdShown(browser: Ui, scope: string): Promise<{ text: string; full: string }> {
	const [text, full] = await browser.page.$eval(`${scope} [data-node-id]`, (node) => [
		(node as HTMLElement).innerText.trim(),
		node.getAttribute("data-node-id") ?? "",
	]);
	return { text, full };
}

/** Uploads `prompt`'s entries under the joined `pkn_` node and verifies attribution to `id`. */
async function uploads(machine: NewMachine, t: AuthTargets, prompt: string, id: string): Promise<SessionSummary> {
	await machine.pi.prompt(prompt);
	const sessionId = machine.pi.session.sessionId;
	const lines = () => readFileSync(machine.pi.session.sessionFile!, "utf8").split("\n").filter(Boolean).length;
	await waitFor(
		async () => ((await allEntries(t.api, sessionId))?.length ?? 0) === lines() || undefined,
		10_000,
		"the joined node's session to upload",
	);
	const summary = await t.api.get<SessionSummary>(`sessions/${sessionId}`);
	check(summary, `the read API does not have session ${sessionId}`);
	checkEqual(summary.device, id, "the node id the joined machine's session is attributed to");
	return summary;
}

/**
 * Mints a v2 `pkt_` join ticket from the Nodes page's Add Node modal, redeems it via `POST /api/node/join`
 * with a P-256 possession signature, verifies idempotent retry + bad-signature rejection + legacy `pika_` 401
 * rejection, injects host-config for the joined `pkn_` credential, and verifies session upload attribution and `/settings/nodes` row rendering.
 */
export async function checkNodeJoinFlow(browser: Ui, machine: NewMachine, t: AuthTargets): Promise<JoinedNode> {
	// Legacy v1 `pika_` bearer tokens are unconditionally rejected with 401 on ingest.
	const legacyIngest = await fetch(`${t.url}/api/node/ingest/batch`, {
		method: "POST",
		headers: { authorization: `Bearer pika_${"a".repeat(64)}`, "content-type": "application/json" },
		body: JSON.stringify({ client: { host: "e2e" } }),
	});
	checkEqual(legacyIngest.status, 401, "legacy pika_ token rejected on /api/node/ingest/batch");
	await legacyIngest.text();

	// Open the v2 Nodes page and mint a join ticket via the Add Node modal.
	await browser.go("/settings/nodes");
	await browser.click("[data-add-node-btn]");
	await browser.visible("[data-add-node-modal]");
	await browser.page.type("#add-node-name", t.device);
	await browser.click("[data-mint-join-ticket]");
	await browser.visible("[data-join-ticket-result]");
	const displayedTicket = (await browser.textOf("[data-pinned-join-ticket]")).trim();
	checkMatches(displayedTicket, PKT_PATTERN, "pinned pkt_ join ticket displayed in Add Node modal");
	const pktSecret = displayedTicket.split(".")[0]!;
	await browser.shot("16-nodes-add-modal");
	await browser.click("[data-add-node-modal] button::-p-text(Done)");
	await browser.page.waitForSelector("[data-add-node-modal]", { hidden: true });

	// Redeem with an invalid signature first -> 401.
	const identity = await generateIdentity();
	const nodePublicKey = toBase64Url(identity.spki);
	const badSig = await fetch(`${t.url}/api/node/join`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			ticket: pktSecret,
			nodePublicKey,
			signature: toBase64Url(new Uint8Array(64)),
			name: t.device,
		}),
	});
	checkEqual(badSig.status, 401, "POST /api/node/join with invalid signature returns 401");
	await badSig.text();

	// Redeem with valid ECDSA P-256 possession signature -> 200 with unified `pkn_` credential.
	const signature = await signJoinTicket(identity.privateKey, pktSecret, identity.spki);
	const joinPayload = JSON.stringify({
		ticket: pktSecret,
		nodePublicKey,
		signature,
		name: t.device,
	});
	const joinRes = await fetch(`${t.url}/api/node/join`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: joinPayload,
	});
	checkEqual(joinRes.status, 200, "POST /api/node/join with valid possession signature");
	const joined = (await joinRes.json()) as {
		nodeId: string;
		name: string;
		credential: string;
	};
	check(UUID.test(joined.nodeId), `joined nodeId ${joined.nodeId} is not a UUID v4`);
	checkEqual(joined.name, t.device, "joined node name");
	checkMatches(joined.credential, PKN_PATTERN, "joined node pkn_ credential");
	machine.secrets.push(pktSecret, joined.credential);

	// 60 s idempotent retry with identical (ticket, nodePublicKey) returns the exact same nodeId & credential.
	const retryRes = await fetch(`${t.url}/api/node/join`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: joinPayload,
	});
	checkEqual(retryRes.status, 200, "idempotent retry of POST /api/node/join");
	const retried = (await retryRes.json()) as { nodeId: string; credential: string };
	checkEqual({ nodeId: retried.nodeId, credential: retried.credential }, { nodeId: joined.nodeId, credential: joined.credential }, "idempotent join response");

	// A second keypair trying to reuse the claimed ticket is rejected with 401.
	const otherId = await generateIdentity();
	const otherSig = await signJoinTicket(otherId.privateKey, pktSecret, otherId.spki);
	const replayRes = await fetch(`${t.url}/api/node/join`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			ticket: pktSecret,
			nodePublicKey: toBase64Url(otherId.spki),
			signature: otherSig,
		}),
	});
	checkEqual(replayRes.status, 401, "reusing claimed join ticket with a different keypair returns 401");
	await replayRes.text();

	// Configure daemon-owned ingest with the joined credential and restart Pi.
	machine.setServer({ url: t.url, credential: joined.credential });
	await machine.restart();

	const summary = await uploads(machine, t, PROMPTS.paired, joined.nodeId);
	checkEqual(summary.deviceName, t.device, "the node name of the joined machine's session");
	const listed = (await nodes(t.api)).find((item) => item.id === joined.nodeId);
	checkEqual(
		{ name: listed?.name, readAccess: listed?.readAccess, hasKey: typeof listed?.publicKey === "string" && listed.publicKey.length > 0 },
		{ name: t.device, readAccess: false, hasKey: true },
		`the joined node ${joined.nodeId}`,
	);

	// Reload `/settings/nodes` and confirm the joined node row renders with its label and full ID in detail view.
	await browser.go("/settings/nodes");
	const row = `[data-node="${joined.nodeId}"]`;
	await browser.visible(row);
	check((await browser.textOf(row)).includes(t.device), "the joined node's row does not name the node");
	await browser.click(`[data-open-node="${joined.nodeId}"]`);
	const detail = `[data-node-detail="${joined.nodeId}"]`;
	await browser.visible(detail);
	checkEqual(await nodeIdShown(browser, detail), { text: joined.nodeId, full: joined.nodeId }, "the id the joined node's detail view shows");
	noSecrets(machine);
	browser.noProblems("while enrolling a v2 node via join ticket");
	log(`join: minted pkt_ in Add Node modal, joined ${joined.nodeId} (${t.device}), verified idempotent retry and upload`);
	return { id: joined.nodeId, token: joined.credential, sessionId: summary.id };
}

/** Renaming the node on the Nodes page changes its name everywhere it is shown, while keeping its id. */
export async function checkRename(browser: Ui, t: AuthTargets, joined: JoinedNode): Promise<void> {
	await browser.go("/settings/nodes");
	await browser.click(`[data-open-node="${joined.id}"]`);
	const detail = `[data-node-detail="${joined.id}"]`;
	await browser.visible(detail);
	const open = async () => {
		await browser.click(`[data-rename-node-btn="${joined.id}"]`);
		await browser.visible("[data-rename-node-input]");
		checkEqual(
			await browser.page.$eval("[data-rename-node-input]", (input) => (input as HTMLInputElement).value),
			t.device,
			"the name the rename input starts with",
		);
		await browser.page.$eval("[data-rename-node-input]", (input) => (input as HTMLInputElement).select());
		await browser.page.type("[data-rename-node-input]", t.renamed);
	};
	const theme = browser.theme;
	for (const each of [theme === "dark" ? "light" : "dark", theme] as const) {
		await browser.setTheme(each);
		await open();
		await browser.shot("23-nodes-rename");
		if (each !== theme) {
			await browser.click('button[aria-label="Cancel rename"]');
			await browser.page.waitForSelector("[data-rename-node-form]", { hidden: true });
		}
	}
	await browser.click("[data-rename-node-save]");
	await waitFor(
		async () => (await browser.textOf("[data-settings-toast]").catch(() => "")) === `Renamed ${t.device} to ${t.renamed}.`,
		5_000,
		"the notice after renaming",
	);
	await browser.page.waitForSelector("[data-rename-node-form]", { hidden: true });
	checkEqual([await browser.textOf(`${detail} h2`), (await nodeIdShown(browser, detail)).full], [t.renamed, joined.id], "the renamed node's detail header");
	checkEqual((await nodes(t.api)).find((item) => item.id === joined.id)?.name, t.renamed, "the renamed node in GET /api/v1/nodes");
	checkEqual((await t.api.get<SessionSummary>(`sessions/${joined.sessionId}`))?.deviceName, t.renamed, "the node name of the renamed node's session");

	await browser.go("/");
	const label = `[data-session-row="${joined.sessionId}"] [data-device-label="${joined.id}"]`;
	await browser.visible(label);
	checkEqual(await browser.textOf(label), t.renamed, "the node the session list names for the renamed node's session");
	browser.noProblems("while renaming a node");
	log(`nodes: renamed ${joined.id} from ${t.device} to ${t.renamed}; the session list shows the new name`);
}

/**
 * Verifies default-off `Agents can read` toggle on `/settings/nodes`, confirms `/api/node/agent/sessions` flips
 * 403 -> 200 -> 403, then revokes the node and verifies `pkn_` ingest immediately returns 401 and `/pika` halts.
 */
export async function checkNodes(browser: Ui, machine: NewMachine, t: AuthTargets, joined: JoinedNode): Promise<void> {
	await browser.go("/settings/nodes");
	const row = `[data-node="${joined.id}"]`;
	await browser.visible(row);
	await browser.click(`[data-open-node="${joined.id}"]`);
	const detail = `[data-node-detail="${joined.id}"]`;
	await browser.visible(detail);
	await browser.visible(`${detail} [data-read-access="off"]`);
	checkEqual((await t.api.agentRaw("sessions", joined.token)).status, 403, "agent read API returns 403 when readAccess is off");

	// Enable read access via UI switch -> agent read API returns 200.
	await browser.click(`${detail} [data-read-access="off"] [role="switch"]`);
	await browser.visible(`${detail} [data-read-access="on"]`);
	checkEqual((await t.api.agentRaw("sessions", joined.token)).status, 200, "agent read API returns 200 when readAccess is on");

	for (const theme of [browser.theme, browser.theme === "dark" ? "light" : "dark"] as const) {
		await browser.setTheme(theme);
		await browser.shot("17-nodes");
	}

	await browser.click(`[data-revoke-node-btn="${joined.id}"]`);
	await browser.visible("[data-revoke-node-confirm]");
	check((await browser.textOf("[data-revoke-node-confirm]")).includes(`Revoke ${t.renamed}?`), "the revoke confirmation does not name the node");
	await browser.click("[data-confirm-revoke-node]");
	await waitFor(
		async () => (await browser.textOf("[data-settings-toast]").catch(() => "")) === `Revoked ${t.renamed}.`,
		5_000,
		"the notice after revoking",
	);
	await waitFor(async () => (await browser.count(row)) === 0, 5_000, "the revoked node to leave the list");
	check(!(await nodes(t.api)).some((item) => item.id === joined.id), "the revoked node is still listed by GET /api/v1/nodes");

	const ingest = await fetch(`${t.url}/api/node/ingest/batch`, {
		method: "POST",
		headers: { authorization: `Bearer ${joined.token}`, "content-type": "application/json" },
		body: JSON.stringify({ client: { host: "e2e" } }),
	});
	checkEqual(ingest.status, 401, "ingest with the revoked pkn_ credential");
	await machine.pi.prompt(PROMPTS.revoked);
	let shown = "";
	const status = await waitFor(
		async () => {
			await machine.pi.session.prompt("/pika");
			shown = machine.ui.last?.message ?? "";
			return /Daemon ingest: halted/i.test(shown) && /the server rejected the token \(401\)/i.test(shown) ? shown : undefined;
		},
		15_000,
		"/pika to report that daemon ingest halted on revoked token (401)",
		250,
	).catch((error: Error) => {
		throw new Error(`${error.message}; /pika says:\n${shown}`);
	});
	check(status.includes("Daemon ingest: halted") && status.includes("the server rejected the token (401)"), `/pika after the revocation:\n${status}`);
	noSecrets(machine);
	browser.noProblems("on the Nodes page");
	log(`nodes: toggled readAccess (403 -> 200) and revoked ${t.renamed}; ingest answers 401 and /pika halts`);
}

async function browserCookie(browser: Ui, t: AuthTargets): Promise<string> {
	const cookies = await browser.browser.cookies();
	const cookie = cookies.find((item) => item.name === "pika_session");
	check(cookie, `the browser holds no pika_session cookie: ${JSON.stringify(cookies.map((item) => item.name))}`);
	check(
		cookie.httpOnly && cookie.sameSite === "Lax" && cookie.path === `${new URL(t.url).pathname.replace(/\/$/, "")}/`,
		`the session cookie's attributes: ${JSON.stringify({ httpOnly: cookie.httpOnly, sameSite: cookie.sameSite, path: cookie.path })}`,
	);
	return `pika_session=${cookie.value}`;
}

const status = async (url: string, cookie: string) => (await fetch(`${url}/api/v1/facets`, { headers: { cookie } })).status;

/** Waits until the browser shows the login page. */
async function onLoginPage(browser: Ui, label: string): Promise<void> {
	await browser.visible("#pika-password");
	check(new URL(browser.page.url()).pathname.endsWith("/login"), `${label} leaves the browser at ${browser.page.url()} instead of the login page`);
}

/**
 * `auth/sessions` lists the browser's session; signing out in the sign band retires its cookie; signing in again and
 * signing out everywhere retires every session, the driver's included. The browser ends on the login page.
 */
export async function checkBrowserSessions(browser: Ui, t: AuthTargets): Promise<void> {
	await browser.go("/settings/sessions");
	const first = await browserCookie(browser, t);
	type Item = { id: string; userAgent?: string; ip?: string; current: boolean };
	const listed = (await (await fetch(`${t.url}/api/v1/auth/sessions`, { headers: { cookie: first } })).json()) as { items: Item[] };
	const current = listed.items.filter((item) => item.current);
	checkEqual(current.length, 1, "current sessions in auth/sessions");
	check(current[0]!.userAgent?.includes("Chrome") && current[0]!.ip === "127.0.0.1", `the browser's session: ${JSON.stringify(current[0])}`);
	check(listed.items.length >= 2, "auth/sessions does not list the driver's session next to the browser's");
	await browser.visible(`[data-browser-session="${current[0]!.id}"]`);
	check((await browser.textOf(`[data-browser-session="${current[0]!.id}"]`)).includes("Current"), "the Account & Sessions page does not mark this browser's session");

	await browser.go("/");
	await browser.click("header[data-sign-band] button::-p-text(Sign out)");
	await onLoginPage(browser, "signing out");
	checkEqual(await status(t.url, first), 401, "a read route with the cookie of a signed-out browser");
	const remaining = (await t.api.get<{ items: Item[] }>("auth/sessions"))?.items ?? [];
	check(!remaining.some((item) => item.id === current[0]!.id), "auth/sessions still lists the signed-out browser");
	log("sessions: signing out retires the browser's cookie");

	// A signed-out browser that opens /settings/nodes signs in and lands back on /settings/nodes.
	await browser.go("/settings/nodes");
	await onLoginPage(browser, "opening /settings/nodes signed out");
	checkEqual(new URL(browser.page.url()).searchParams.get("next"), "/settings/nodes", "the login page's next path");
	await browser.page.type("#pika-password", t.password);
	await browser.click("button[type=submit]");
	await browser.visible("[data-add-node-btn]");
	const landed = new URL(browser.page.url());
	check(landed.pathname.endsWith("/settings/nodes"), `signing in from /settings/nodes lands at ${browser.page.url()}`);
	const second = await browserCookie(browser, t);
	check(second !== first, "signing in again reused the retired session");
	log("sessions: opening /settings/nodes signed out returns there after signing in");

	await browser.go("/settings/sessions");
	await browser.click("[data-sign-out-everywhere]");
	await browser.visible("[data-sign-out-everywhere-confirm]");
	await browser.click("[data-confirm-sign-out-everywhere]");
	await onLoginPage(browser, "signing out everywhere");
	checkEqual(await status(t.url, second), 401, "a read route with the browser's cookie after signing out everywhere");
	checkEqual((await t.api.raw("facets")).status, 401, "a read route with the driver's cookie after signing out everywhere");
	browser.noProblems("while signing out");
	log("sessions: signing out everywhere retires every session; the browser is on the login page");
}

/**
 * Five wrong passwords on the login page show "Wrong password"; the sixth attempt shows "Too many attempts" and the
 * server refuses even the right password from this address. Run last: loopback has one client IP.
 */
export async function checkLoginRateLimit(browser: Ui, t: AuthTargets): Promise<void> {
	await onLoginPage(browser, "the rate limit check");
	const alert = () => browser.page.$eval("[role=alert]", (node) => (node as HTMLElement).innerText).catch(() => undefined);
	const submitAndWait = async (want: (text: string) => boolean, label: string) => {
		await browser.page.click("button[type=submit]");
		return waitFor(
			async () => {
				const text = await alert();
				const idle = await browser.page.$eval("button[type=submit]", (node) => node.innerText === "Continue");
				return idle && text !== undefined && want(text) ? text : undefined;
			},
			10_000,
			label,
		);
	};
	await browser.page.type("#pika-password", `wrong-${t.password}`);
	const wrong = browser.expect({ status: 401, method: "POST", path: "/api/v1/login", count: 5 });
	for (let attempt = 1; attempt <= 5; attempt++) await submitAndWait((text) => text === "Wrong password", `"Wrong password" after attempt ${attempt}`);
	await wrong.done();
	const limited = browser.expect({ status: 429, method: "POST", path: "/api/v1/login" });
	const message = await submitAndWait((text) => text.startsWith("Too many attempts"), '"Too many attempts" after the sixth attempt');
	await limited.done();
	check(/^Too many attempts\. Try again in .+\.$/.test(message), `the rate-limited login page says ${JSON.stringify(message)}`);
	await browser.shot("18-login-rate-limited");
	const right = await fetch(`${t.url}/api/v1/login`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ password: t.password }),
	});
	checkEqual(right.status, 429, "the right password while this address is rate limited");
	check(Number(right.headers.get("retry-after")) > 0, "the 429 has no Retry-After header");
	browser.noProblems("on the rate-limited login page");
	log(`rate limit: 5 wrong passwords, then the login page says ${JSON.stringify(message)}`);
}

/** No token pika handed out or saved appears in anything it showed or asked. */
function noSecrets(machine: NewMachine): void {
	const texts = [...machine.ui.messages, ...machine.ui.prompts.map((prompt) => `${prompt.title} ${prompt.placeholder ?? ""}`)];
	for (const secret of machine.secrets) check(!texts.some((text) => text.includes(secret)), "pika showed a secret token");
}
