import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileReview } from "@pika/protocol/protocol";
import { expect, it } from "vitest";
import { cleanups, decision, fixture, git, hash, read } from "./review-setup.ts";
import { socketClient } from "./support.ts";

async function launch(f: ReturnType<typeof fixture>, kill = "") {
	const child = fork(new URL("./fixtures/review-daemon.mjs", import.meta.url), [], {
		cwd: f.dir, execArgv: [], silent: true,
		env: { ...process.env, PIKA_NODE_HOME: f.home.home, PIKA_NODE_DISABLE_AUTO_UPGRADE: "1", REVIEW_KILL: kill },
	});
	const exited = once(child, "exit");
	let log = "";
	child.stderr?.on("data", data => { log += data; });
	cleanups.push(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		await exited;
	});
	const ready = await Promise.race([once(child, "message").then(() => true), exited.then(() => false)]);
	if (!ready) throw new Error(`Test daemon failed: ${log}`);
	const client = await socketClient(f.home);
	cleanups.push(() => client.close());
	return { client, exited, child };
}

for (const phase of ["add", "accept", "remove"]) {
	it(`survives SIGKILL immediately after ${phase} and completes cleanup on the next socket owner`, async () => {
		const f = fixture();
		const { path } = f;
		const { client, exited } = await launch(f, phase);
		await client.request("review.set", { path, change: { kind: "mode", mode: "review" } });
		const change = { kind: "prepare", agentId: "x" };
		if (phase === "add") client.send({ type: "review.set", id: "create", path, change });
		else {
			const copy = (await client.request<FileReview>("review.set", { path, change })).proposals[0]!;
			writeFileSync(copy.copyPath, "new");
			await client.request("fs.write", { path, encoding: "utf8", data: "new", expected: { hash: hash(read(path)) } });
			client.send({ type: "review.set", id: "finish", path, change: { kind: "accept", ...decision(copy, "new"), savedHash: hash("new") } });
		}
		expect(await exited).toEqual([null, "SIGKILL"]);
		const registry = () => JSON.parse(readFileSync(join(f.home.home, "file-review.json"), "utf8"));
		const interrupted = registry().copies[0];
		const again = await launch(f);
		const state = await again.client.request<FileReview>("review.list", { path });
		expect(state.mode).toBe("review");
		expect(state.proposals).toEqual([]);
		expect(read(path)).toBe(phase === "add" ? "one\ntwo\nthree\n" : "new");
		expect(readdirSync(join(f.dir, ".git/pika/worktrees/review"))).toEqual([]);
		expect(git(f.dir, "worktree", "list", "--porcelain").toString().match(/^worktree /gm)).toHaveLength(1);
		expect(registry().copies).toEqual([]);
		if (phase !== "accept") expect(interrupted?.phase).toBe(phase === "add" ? "creating" : "removing");
	}, 60_000);
}

it("leaves a prepared copy alone if a second daemon fails its socket bind", async () => {
	const f = fixture();
	const { client } = await launch(f);
	await client.request("review.set", { path: f.path, change: { kind: "mode", mode: "review" } });
	const p = (await client.request<FileReview>("review.set", { path: f.path, change: { kind: "prepare", agentId: "x" } })).proposals[0]!;
	await expect(launch(f)).rejects.toThrow(/another daemon answers/);
	expect(existsSync(p.tree)).toBe(true);
	expect(JSON.parse(read(join(f.home.home, "file-review.json"))).copies[0].id).toBe(p.id);
}, 60_000);

it("leaves a recoverable receipt and exits within the supervisor deadline during a slow checkout",async()=>{
	const f=fixture();
	const {client,child,exited}=await launch(f,"hold");
	await client.request("review.set",{path:f.path,change:{kind:"mode",mode:"review"}});
	const stalled=once(child,"message");
	client.send({type:"review.set",id:"slow",path:f.path,change:{kind:"prepare",agentId:"x"}});
	await stalled;
	const start=Date.now();
	child.kill("SIGTERM");
	await exited;
	expect(Date.now()-start).toBeLessThan(9500);
	const again=await launch(f);
	const list=await again.client.request<FileReview>("review.list",{path:f.path});
	expect(list.proposals).toEqual([]);
});

it.each(["half-remove", "picture"])("recovers after SIGKILL during %s with an accepted picture",async phase=>{
	const f=fixture();
	const {path}=f;
	const {client,exited}=await launch(f,phase);
	await client.request("review.set",{path,change:{kind:"mode",mode:"review"}});
	const p=(await client.request<FileReview>("review.set",{path,change:{kind:"prepare",agentId:"x"}})).proposals[0]!;
	const data="![](new.png)";
	writeFileSync(p.copyPath,data);
	writeFileSync(join(p.tree,"new.png"),"photo");
	writeFileSync(path,data);
	const accept={path,change:{kind:"accept",...decision(p,data),savedHash:hash(data)}};
	client.send({type:"review.set",id:"accept",...accept});
	expect(await Promise.race([exited,client.inbox.waitFor(m=>m.type==="reply"&&m.id==="accept")])).toEqual([null,"SIGKILL"]);
	const again=await launch(f);
	if(phase==="picture"){
		const answer=await again.client.request<FileReview>("review.set",accept);
		expect(answer.pictureIssues).toBeUndefined();
	}
	const list=await again.client.request<FileReview>("review.list",{path});
	expect(list.proposals).toEqual([]);
	expect(read(join(f.dir,"new.png"))).toBe("photo");
	expect(readdirSync(f.dir).filter(n=>n.startsWith(".pika-"))).toEqual([]);
});
