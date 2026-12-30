// Kill a real, isolated daemon at a precise I/O boundary. No crash hooks in the product.
import child from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const phase = process.env.REVIEW_KILL;
const die = () => process.kill(process.pid, "SIGKILL");
const exec = child.execFile;
child.execFile = (file, args, options, callback) => {
	if (file === "git" && phase === "half-remove" && args.includes("remove")) {
		fs.unlinkSync(args.at(-1) + "/Note.md");
		die();
	}
	if (file === "git" && phase === "hold" && args.includes("add")) {
		process.send("held");
		return setTimeout(() => callback(new Error("slow checkout"), Buffer.alloc(0),Buffer.alloc(0)), 11500);
	}
	if (file === "git" && phase && args.includes("worktree") && args.includes(phase)) {
		return exec(file, args, options, (error, out, err) => {
			if (!error) die();
			callback(error, out, err);
		});
	}
	return exec(file, args, options, callback);
};
const rename = fs.renameSync;
fs.renameSync = (a, b) => {
	rename(a, b);
	if (phase === "accept" && b.endsWith("/base") && (b.includes("/pika/worktrees/review/") || b.includes("/pika/review/"))) die();
};
const link = fs.promises.link;
fs.promises.link = async (from, to) => {
	await link(from,to);
	if (phase === "picture" && to.endsWith("/new.png")) die();
};
syncBuiltinESMExports();
const { runDaemon } = await import("../../src/run.ts");
const running = await runDaemon(undefined, { exitOnStop: true, daemonOptions: { enableLsp: false } });
if (!running) process.exit(2);
process.send("ready");
