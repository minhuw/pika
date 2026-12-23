import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import { registerHerder } from "../src/herder/index.ts";
import { OrchestrationKernel } from "../src/kernel.ts";
import { omitBlankOptionals } from "../src/optional-args.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import { clearSwarmBoardsForTests, registerSwarmBoard } from "../src/swarm/board.ts";
import { registerSwarmMode } from "../src/swarm/mode.ts";
import { registerWorkerTool } from "../src/worker-tool.ts";
import { createMockPiHarness } from "./support/git-fixture.ts";

const sampleParameters = Type.Object({
	count: Type.Integer(),
	write: Type.Optional(Type.Boolean()),
	timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
	ratio: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	runId: Type.Optional(Type.String({ pattern: "^run-" })),
	args: Type.Optional(Type.Unknown()),
	tags: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});

const prepareSample = (raw: Record<string, unknown>) => omitBlankOptionals(sampleParameters, { count: 0, ...raw });
const validateSample = (raw: Record<string, unknown>) =>
	validateToolArguments(
		{ name: "tool", description: "", parameters: sampleParameters },
		{ type: "toolCall", id: "call", name: "tool", arguments: prepareSample(raw) as JsonObject },
	);

describe("omitBlankOptionals (Tier 1 optional-args & boolean 0 preservation)", () => {
	it("drops 0 for optional integer/number and keeps required 0", () => {
		expect(prepareSample({ timeoutMs: 0, ratio: 0 })).toStrictEqual({ count: 0 });
		expect(validateSample({ timeoutMs: 0, ratio: 0 })).toStrictEqual({ count: 0 });
	});

	it("preserves explicit 0 for boolean fields so Pi validation coerces it to false", () => {
		expect(prepareSample({ write: 0 })).toStrictEqual({ count: 0, write: 0 });
		expect(validateSample({ write: 0 })).toStrictEqual({ count: 0, write: false });
	});

	it("keeps 0 for string (rejected by validation), unknown, and undeclared fields", () => {
		expect(prepareSample({ runId: 0 })).toStrictEqual({ count: 0, runId: 0 });
		expect(() => validateSample({ runId: 0 })).toThrow(/Validation failed for tool "tool"/);
		expect(prepareSample({ args: 0, other: 0 })).toStrictEqual({ count: 0, args: 0, other: 0 });
		expect(validateSample({ args: 0 })).toStrictEqual({ count: 0, args: 0 });
	});

	it("drops blank strings and blank-only arrays without mutating the raw input", () => {
		const raw = { count: 0, write: "", timeoutMs: " ", runId: "", args: "", tags: ["", "  "] };
		const snapshot = structuredClone(raw);
		expect(omitBlankOptionals(sampleParameters, raw)).toStrictEqual({ count: 0 });
		expect(raw).toStrictEqual(snapshot);
	});

	it("handles board (keeping blank note), worker, and herder nested steps/findings cleanly", () => {
		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(new WorkerRuntime({ host }), host);
		const h = createMockPiHarness({ sessionId: "opt-args-1" });
		const isOn = registerSwarmMode(h.pi, kernel);
		registerSwarmBoard(h.pi, kernel, isOn);
		registerWorkerTool(h.pi, kernel, isOn);
		registerHerder(h.pi, kernel);

		const validateTool = (name: string, raw: Record<string, unknown>) => {
			const tool = h.tools.get(name);
			return validateToolArguments(
				{ name, description: "", parameters: tool.parameters },
				{ type: "toolCall", id: `call-${name}`, name, arguments: tool.prepareArguments(raw) as JsonObject },
			);
		};

		// Board omits blank status/title/workerId but preserves blank note so coordinator can clear notes.
		expect(validateTool("board", { action: "update", id: "c1", status: "", title: " ", note: "", workerId: "" })).toEqual({
			action: "update",
			id: "c1",
			note: "",
		});
		expect(() => validateTool("board", { action: "update", id: "c1", status: "paused" })).toThrow(/Validation failed/);

		// Worker omits blank optionals & timeoutMs: 0 while preserving background: 0 -> false.
		expect(
			validateTool("worker", {
				action: "spawn",
				prompt: "do work",
				role: "",
				description: " ",
				background: 0,
				isolation: "",
				cardId: "",
				model: "",
				thinking: "",
				timeoutMs: 0,
			}),
		).toEqual({
			action: "spawn",
			prompt: "do work",
			background: false,
		});

		// Herder omits blank optionals on top-level and nested steps/findings while keeping boolean 0 -> false.
		expect(
			validateTool("herder", {
				action: "launch",
				runId: "",
				background: 0,
				verify: 0,
				resume: 0,
				concurrency: 0,
				checks: [""],
				steps: [
					{
						id: "T1",
						prompt: "implement",
						role: "",
						write: 0,
						integrate: 0,
						timeoutMs: 0,
						dependsOn: [""],
						effort: "",
					},
				],
			}),
		).toEqual({
			action: "launch",
			background: false,
			verify: false,
			steps: [{ id: "T1", prompt: "implement", write: false, integrate: false }],
		});

		clearSwarmBoardsForTests(host);
	});
});
