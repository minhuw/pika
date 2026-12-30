// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudBotRecord, UpdateBotRequest } from "../src/lib/api";
import { BOT_SOUL_MD_MAX_BYTES } from "../src/lib/types";
import { BotIdentityTab } from "../src/nodes/workspace/bots/BotIdentityTab";

beforeEach(() => {
	localStorage.clear();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const saveSoulButton = (container: HTMLElement) => {
	const buttons = [...container.querySelectorAll<HTMLButtonElement>("[data-bot-soul-savebar] button")];
	const button = buttons[buttons.length - 1];
	if (!button) throw new Error("Missing SOUL.md save button");
	return button;
};
const saveSettingsButton = (container: HTMLElement) => {
	const buttons = [...container.querySelectorAll<HTMLButtonElement>("[data-bot-settings-savebar] button")];
	const button = buttons[buttons.length - 1];
	if (!button) throw new Error("Missing settings save button");
	return button;
};

function makeBot(overrides: Partial<CloudBotRecord> = {}): CloudBotRecord {
	return {
		id: "b1",
		slug: "ops-bot",
		name: "Ops Bot",
		soulMd: "Initial soul",
		preset: "proposer",
		paused: false,
		botEpoch: 1,
		projectIds: [],
		enabled: true,
		revision: 1,
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function mountTab(
	initial: CloudBotRecord = makeBot(),
	onUpdateImpl?: (input: UpdateBotRequest, current: CloudBotRecord) => Promise<CloudBotRecord> | CloudBotRecord,
) {
	let setBotRef!: (next: CloudBotRecord | ((prev: CloudBotRecord) => CloudBotRecord)) => void;
	const onUpdateBot = vi.fn(async (input: UpdateBotRequest) => {
		let next!: CloudBotRecord;
		setBotRef((prev) => {
			next = {
				...prev,
				...(input.soulMd !== undefined && { soulMd: input.soulMd }),
				...(input.enabled !== undefined && { enabled: input.enabled }),
				...(input.name !== undefined && { name: input.name }),
				...(input.slug !== undefined && { slug: input.slug }),
				...(input.description !== undefined && { description: input.description }),
				...(input.preset !== undefined && { preset: input.preset }),
				revision: (prev.revision ?? 1) + 1,
			};
			return next;
		});
		if (onUpdateImpl) {
			const custom = await onUpdateImpl(input, next);
			setBotRef(custom);
		}
	});
	const onDeleteBot = vi.fn(async () => {});

	function Harness() {
		const [bot, setBot] = useState(initial);
		setBotRef = setBot;
		return <BotIdentityTab bot={bot} onUpdateBot={onUpdateBot} onDeleteBot={onDeleteBot} />;
	}

	const view = render(<Harness />);
	const soul = () => view.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!;
	const updateServer = (patch: Partial<CloudBotRecord>) =>
		act(() => {
			setBotRef((prev) => ({ ...prev, ...patch, revision: patch.revision ?? (prev.revision ?? 1) + 1 }));
		});
	return { view, soul, onUpdateBot, updateServer };
}

describe("BotIdentityTab preserves unsaved SOUL.md text and enforces 8,192-byte cap", () => {
	it("saves SOUL.md cleanly and refuses saves exceeding 8,192 UTF-8 bytes", async () => {
		const { view, soul, onUpdateBot } = mountTab();

		// Multi-byte UTF-8 string: 2,731 CJK chars = 8,193 UTF-8 bytes (exceeds 8,192 B cap despite < 8,192 chars)
		const tooLarge = "漢".repeat(2_731);
		fireEvent.change(soul(), { target: { value: tooLarge } });
		expect(view.container.querySelector("[data-bot-soul-bytes]")?.textContent).toContain(
			`8,193 / ${BOT_SOUL_MD_MAX_BYTES.toLocaleString("en")} B`,
		);
		expect(view.container.querySelector("[data-bot-soul-error]")?.textContent).toContain("8,192");

		await act(async () => {
			fireEvent.click(saveSoulButton(view.container));
		});
		expect(onUpdateBot).not.toHaveBeenCalled();

		// Valid persona within cap saves cleanly
		fireEvent.change(soul(), { target: { value: "Updated soul persona" } });
		await act(async () => {
			fireEvent.click(saveSoulButton(view.container));
		});
		expect(onUpdateBot).toHaveBeenCalledWith({ soulMd: "Updated soul persona" });
		expect(soul().value).toBe("Updated soul persona");
	});

	it("keeps unsaved SOUL.md across Enabled toggles and unrelated bot updates, and saves Enabled with the settings form only", async () => {
		const { view, soul, updateServer, onUpdateBot } = mountTab();
		fireEvent.change(soul(), { target: { value: "My soul draft" } });

		await act(async () => {
			fireEvent.click(view.container.querySelector("[data-bot-enabled-toggle]")!);
		});
		expect(onUpdateBot).not.toHaveBeenCalled();
		expect(soul().value).toBe("My soul draft");

		updateServer({ description: "Updated remotely", revision: 9 });
		expect(soul().value).toBe("My soul draft");
	});

	it("keeps unsaved SOUL.md when saved text changes elsewhere and lets the owner inspect, use saved, or save mine", async () => {
		const { view, soul, updateServer, onUpdateBot } = mountTab();
		fireEvent.change(soul(), { target: { value: "My local soul" } });

		updateServer({ soulMd: "Remote soul update" });
		expect(soul().value).toBe("My local soul");

		const soulConflict = view.container.querySelector<HTMLElement>("[data-bot-soul-conflict]");
		expect(soulConflict).not.toBeNull();
		expect(soulConflict?.getAttribute("role")).toBe("alert");

		// Inspect saved text before deciding
		fireEvent.click(soulConflict!.querySelector("[data-conflict-show-saved]")!);
		expect(soulConflict!.textContent).toContain("Remote soul update");

		// Choose "Use saved"
		fireEvent.click(soulConflict!.querySelector("[data-conflict-use-saved]")!);
		expect(soul().value).toBe("Remote soul update");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();

		// Trigger another conflict and choose "Save mine"
		fireEvent.change(soul(), { target: { value: "Second local soul" } });
		updateServer({ soulMd: "Another remote update" });
		const secondConflict = view.container.querySelector<HTMLElement>("[data-bot-soul-conflict]");
		expect(secondConflict).not.toBeNull();
		await act(async () => {
			fireEvent.click(secondConflict!.querySelector("[data-conflict-save-mine]")!);
		});
		expect(onUpdateBot).toHaveBeenLastCalledWith({ soulMd: "Second local soul" });
		expect(soul().value).toBe("Second local soul");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
	});

	it("keeps extra typing made while a save is in flight without a false conflict", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let current = makeBot();
		let setBotRef!: (next: CloudBotRecord) => void;
		const onUpdateBot = vi.fn(async (input: UpdateBotRequest) => {
			await gate;
			current = { ...current, ...(input.soulMd !== undefined && { soulMd: input.soulMd }), revision: (current.revision ?? 1) + 1 };
			setBotRef(current);
		});
		function Harness() {
			const [bot, setBot] = useState(current);
			setBotRef = setBot;
			return <BotIdentityTab bot={bot} onUpdateBot={onUpdateBot} onDeleteBot={async () => {}} />;
		}
		const view = render(<Harness />);
		const soul = () => view.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!;
		fireEvent.change(soul(), { target: { value: "First draft" } });
		fireEvent.click(saveSoulButton(view.container));
		fireEvent.change(soul(), { target: { value: "First draft + extra" } });
		await act(async () => {
			release();
			await Promise.resolve();
		});
		await waitFor(() => expect(saveSoulButton(view.container).textContent).toContain("Save"));
		expect(soul().value).toBe("First draft + extra");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
	});

	it("updates untouched fields silently and resets when switching to another bot", () => {
		const { view, soul, updateServer } = mountTab();
		updateServer({ soulMd: "Server updated soul" });
		expect(soul().value).toBe("Server updated soul");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();

		fireEvent.change(soul(), { target: { value: "Dirty on b1" } });
		updateServer({ id: "b2", slug: "two", name: "Two", soulMd: "Soul of b2", revision: 1 });
		expect(soul().value).toBe("Soul of b2");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
	});

	it("never puts the old saved text back when onUpdateBot resolves before the bot prop updates", async () => {
		let setBotRef!: (next: CloudBotRecord | ((prev: CloudBotRecord) => CloudBotRecord)) => void;
		const onUpdateBot = vi.fn(async () => {});
		function Harness() {
			const [bot, setBot] = useState(makeBot());
			setBotRef = setBot;
			return <BotIdentityTab bot={bot} onUpdateBot={onUpdateBot} onDeleteBot={async () => {}} />;
		}
		const view = render(<Harness />);
		const soul = () => view.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!;
		fireEvent.change(soul(), { target: { value: "Saved text" } });
		await act(async () => {
			fireEvent.click(saveSoulButton(view.container));
			await Promise.resolve();
		});
		expect(soul().value).toBe("Saved text");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();

		act(() => setBotRef((prev) => ({ ...prev, soulMd: "Saved text", revision: (prev.revision ?? 1) + 1 })));
		expect(soul().value).toBe("Saved text");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
		expect(saveSoulButton(view.container).disabled).toBe(true);
	});

	it("rebases untouched fields on remote bot updates and PATCHes only locally modified fields", async () => {
		const { view, updateServer, onUpdateBot } = mountTab(makeBot({ enabled: true, description: "Initial description" }));
		const nameInput = () => view.container.querySelector<HTMLInputElement>("[data-bot-settings-name]")!;
		const descriptionInput = () => view.container.querySelector<HTMLInputElement>("[data-bot-settings-description]")!;
		const enabledSwitch = () => view.container.querySelector<HTMLButtonElement>("[data-bot-enabled-toggle]")!;
		expect(enabledSwitch().getAttribute("aria-checked")).toBe("true");

		fireEvent.change(nameInput(), { target: { value: "Renamed Bot" } });
		updateServer({ enabled: false, description: "Remote description", soulMd: "Remote soul", revision: 4 });

		expect(nameInput().value).toBe("Renamed Bot");
		expect(descriptionInput().value).toBe("Remote description");
		expect(enabledSwitch().getAttribute("aria-checked")).toBe("false");
		expect(onUpdateBot).not.toHaveBeenCalled();

		await act(async () => {
			fireEvent.click(saveSettingsButton(view.container));
		});
		expect(onUpdateBot).toHaveBeenCalledTimes(1);
		expect(onUpdateBot).toHaveBeenCalledWith({ name: "Renamed Bot" });
	});

	it("keeps typing made during and after Save when onUpdateBot resolves before the bot prop updates, then detects a real remote edit", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let setBotRef!: (next: CloudBotRecord | ((prev: CloudBotRecord) => CloudBotRecord)) => void;
		const onUpdateBot = vi.fn(async () => {
			await gate;
		});
		function Harness() {
			const [bot, setBot] = useState(makeBot());
			setBotRef = setBot;
			return <BotIdentityTab bot={bot} onUpdateBot={onUpdateBot} onDeleteBot={async () => {}} />;
		}
		const view = render(<Harness />);
		const soul = () => view.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!;
		fireEvent.change(soul(), { target: { value: "Draft 1" } });
		fireEvent.click(saveSoulButton(view.container));
		fireEvent.change(soul(), { target: { value: "Draft 1 + during" } });
		await act(async () => {
			release();
			await Promise.resolve();
		});
		expect(soul().value).toBe("Draft 1 + during");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();

		fireEvent.change(soul(), { target: { value: "Draft 1 + during + after" } });
		expect(soul().value).toBe("Draft 1 + during + after");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();

		act(() => setBotRef((prev) => ({ ...prev, soulMd: "Draft 1", revision: (prev.revision ?? 1) + 1 })));
		expect(soul().value).toBe("Draft 1 + during + after");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
		expect(saveSoulButton(view.container).disabled).toBe(false);

		act(() => setBotRef((prev) => ({ ...prev, soulMd: "Edited elsewhere", revision: (prev.revision ?? 1) + 1 })));
		expect(soul().value).toBe("Draft 1 + during + after");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).not.toBeNull();
	});

	it("persists unsaved SOUL.md drafts across reload and isolates them by account/bot", async () => {
		const ALICE = "https://pika.test/u/alice/api/v1/";
		const BOB = "https://pika.test/u/bob/api/v1/";
		const bot = makeBot();
		const noop = async () => {};
		const first = render(<BotIdentityTab bot={bot} scope={ALICE} onUpdateBot={noop} onDeleteBot={noop} />);
		fireEvent.change(first.container.querySelector("[data-bot-soul-editor]")!, { target: { value: "Unsaved soul before reload" } });
		first.unmount();

		// Another account does not see Alice's b1 draft.
		const bobView = render(<BotIdentityTab bot={bot} scope={BOB} onUpdateBot={noop} onDeleteBot={noop} />);
		await act(() => new Promise((r) => setTimeout(r, 20)));
		expect(bobView.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!.value).toBe("Initial soul");
		bobView.unmount();

		// Reloading Alice's b1 restores the draft and detects a remote change if server text also changed.
		const reloaded = render(
			<BotIdentityTab bot={{ ...bot, soulMd: "Server changed while away" }} scope={ALICE} onUpdateBot={noop} onDeleteBot={noop} />,
		);
		await waitFor(() =>
			expect(reloaded.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!.value).toBe("Unsaved soul before reload"),
		);
		expect(reloaded.container.querySelector("[data-bot-soul-conflict]")).not.toBeNull();

		// Clicking "Use saved" clears the draft so a subsequent reload stays clean.
		fireEvent.click(reloaded.container.querySelector("[data-bot-soul-conflict] [data-conflict-use-saved]")!);
		expect(reloaded.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!.value).toBe("Server changed while away");
		reloaded.unmount();

		const afterUseSaved = render(
			<BotIdentityTab bot={{ ...bot, soulMd: "Server changed while away" }} scope={ALICE} onUpdateBot={noop} onDeleteBot={noop} />,
		);
		await act(() => new Promise((r) => setTimeout(r, 20)));
		expect(afterUseSaved.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!.value).toBe("Server changed while away");
	});
});
