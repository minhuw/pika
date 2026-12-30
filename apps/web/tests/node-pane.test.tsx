import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { homePath, paneLabel, paneSession } from "../src/nodes/client";
import type { TerminalInfo } from "../src/nodes/contract";
import { PaneHeading } from "../src/pages/Workspace";
import { DEFAULT_HOME as H, makeTerminal } from "./support/workspace";

const shell = makeTerminal("t1", { title: "", cwd: H, pid: 7, createdAt: 1, argv: [] });

describe("paneLabel", () => {
	it("prefers the user's label, then the terminal title, then argv[0], then Shell", () => {
		const titled = { title: "π - pika", argv: ["/bin/bash", "-l"] };
		for (const [term, want] of [
			[{ ...shell, ...titled, label: "My build" }, "My build"],
			[{ ...shell, ...titled }, "π - pika"],
			[{ ...shell, argv: ["/bin/bash", "-l"] }, "/bin/bash"],
			[shell, "Shell"],
		] as [TerminalInfo, string][])
			expect(paneLabel(term)).toBe(want);
	});
});

describe("homePath", () => {
	it("writes the node's home as ~, only on a path boundary", () => {
		for (const [p, h, want] of [
			["/home/me", "/home/me", "~"],
			["/home/me/code/pika", "/home/me", "~/code/pika"],
			["/home/merge", "/home/me", "/home/merge"],
			["/srv/data", "/home/me", "/srv/data"],
			["/etc", "/", "/etc"],
			["/home/me", undefined, "/home/me"],
		] as [string, string | undefined, string][])
			expect(homePath(p, h)).toBe(want);
	});
});

describe("paneSession", () => {
	it("returns the terminal's cwd", () => {
		expect(paneSession(shell)).toEqual({ cwd: H });
		expect(paneSession({ ...shell, cwd: `${H}/code/pika` })).toEqual({ cwd: `${H}/code/pika` });
	});
});

describe("PaneHeading", () => {
	const inspect = (terminal?: TerminalInfo) => {
		const c = render(<PaneHeading node="node01" terminal={terminal} home={H} />).container;
		const q = (a: string) => c.querySelector(`[data-${a}]`);
		return { c, cwd: q("pane-cwd")?.textContent ?? null, tip: q("pane-cwd")?.getAttribute("data-tip") ?? null };
	};
	it("is the node and the terminal's cwd under ~, and the node alone without a terminal", () => {
		expect(inspect({ ...shell, cwd: `${H}/code/pika` })).toMatchObject({ cwd: "~/code/pika", tip: `${H}/code/pika` });
		expect(inspect(shell)).toMatchObject({ cwd: "~" });
		expect(inspect().c.textContent).toBe("node01");
	});
});
