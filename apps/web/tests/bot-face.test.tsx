import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttentionCount, Row, Section } from "../src/components/ui";
import { resetAvatarPackStoreForTests, selectAvatarPack } from "../src/lib/avatarPacks";
import { BotFace } from "../src/nodes/workspace/bots/BotFace";

class FakeImage {
	src = "";
	decode(): Promise<void> {
		return Promise.resolve();
	}
}

beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal("Image", FakeImage);
	resetAvatarPackStoreForTests();
});
afterEach(() => {
	cleanup();
	localStorage.clear();
	resetAvatarPackStoreForTests();
	vi.unstubAllGlobals();
});

const q = (root: ParentNode, selector: string) => root.querySelector<HTMLElement>(selector);

describe("BotFace", () => {
	it("shows a desk-bot with the pack `model`, and the owner's pack otherwise", async () => {
		const { container } = render(<BotFace botId="bot-a" name="Pika Dev" slotIndex={7} state="idle" />);
		const art = () => q(container, ".agent-face-art")!;
		expect([art().dataset.avatarPack, art().dataset.avatarSlot]).toEqual(["desk-bots", "7"]);
		expect(art().style.backgroundImage).toContain("pack-bots");
		await act(() => selectAvatarPack("animals"));
		expect([art().dataset.avatarPack, art().dataset.avatarSlot]).toEqual(["animals", "7"]);
	});

	it("has a ring only while something works, and an outline of its own at rest", () => {
		const { container, rerender } = render(<BotFace botId="b" name="B" slotIndex={0} state="delegating" workingAgentCount={2} dim={32} />);
		const face = () => q(container, "[data-bot-face]")!;
		expect([face().dataset.ring, face().dataset.size]).toEqual(["delegate", "32"]);
		expect(container.querySelectorAll(".agent-face-ring.m circle")).toHaveLength(2);
		rerender(<BotFace botId="b" name="B" slotIndex={0} state="delegating" workingAgentCount={9} />);
		expect(container.querySelectorAll(".agent-face-ring.m circle")).toHaveLength(3);
		rerender(<BotFace botId="b" name="B" slotIndex={0} state="working" />);
		expect(face().dataset.ring).toBe("think");
		expect(q(container, "[data-bot-face-outline]")).toBeNull();
		for (const state of ["idle", "paused"] as const) {
			rerender(<BotFace botId="b" name="B" slotIndex={0} state={state} />);
			expect([face().dataset.ring, face().dataset.botState]).toEqual(["rest", state]);
			expect(q(container, "[data-bot-face-outline]")).not.toBeNull();
		}
	});
});

describe("compact parts of Bot Home", () => {
	it("shows a count only while something waits", () => {
		const { container, rerender } = render(<AttentionCount count={0} />);
		expect(container.childElementCount).toBe(0);
		rerender(<AttentionCount count={3} label="3 need you" />);
		expect(q(container, '[role="img"]')?.getAttribute("aria-label")).toBe("3 need you");
		expect(container.textContent).toBe("3");
	});

	it("names a section by its title alone and keeps what stands below a row", () => {
		const { container, getByRole } = render(
			<Section density="compact" title="Needs you" count={<AttentionCount count={2} />}>
				<Row density="compact" leading={<i />} title="Open a pull request" right="19m">
					<p>More</p>
				</Row>
			</Section>,
		);
		expect(getByRole("region", { name: "Needs you" }).textContent).toBe("Needs you2Open a pull request19mMore");
		expect(q(container, '[data-slot="row"] p')?.textContent).toBe("More");
	});

	it("stacks a form row by its own width", () => {
		const { container } = render(<Row layout="form" title="Name" htmlFor="x" right={<b />} data-mine="" />);
		const row = q(container, "[data-mine]")!;
		expect(row.className).toContain("@container");
		expect(row.firstElementChild?.className).toContain("@max-[559px]:grid-cols-1");
	});
});
