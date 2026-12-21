import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
	Combobox,
	ComboboxCollection,
	ComboboxContent,
	ComboboxEmpty,
	ComboboxGroup,
	ComboboxGroupLabel,
	ComboboxInput,
	ComboboxItem,
	ComboboxItemIndicator,
	ComboboxList,
	ComboboxSeparator,
	ComboboxTrigger,
} from "../src/components/ui-shadcn/combobox";
import { Drawer, DrawerClose, DrawerContent, DrawerDescription, DrawerTitle, DrawerTrigger } from "../src/components/ui-shadcn/drawer";
import { PortalContainer } from "../src/components/ui-shadcn/portal";
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from "../src/components/ui-shadcn/preview-card";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
} from "../src/components/ui-shadcn/select";
import { Tabs, TabsIndicator, TabsList, TabsPanel, TabsTab } from "../src/components/ui-shadcn/tabs";

const TRIGGER_ITEMS = {
	cron: "Cron schedule",
	interval: "Interval",
	once: "Run once",
};

function SelectHarness({ portalRoot, onValueChange }: { portalRoot: HTMLElement; onValueChange: (value: string | null) => void }) {
	const [value, setValue] = useState<string | null>(null);
	return (
		<PortalContainer.Provider value={portalRoot}>
			<Select
				items={TRIGGER_ITEMS}
				value={value}
				onValueChange={(next) => {
					setValue(next);
					onValueChange(next);
				}}
			>
				<SelectTrigger id="trigger-select" aria-label="Trigger type" data-automation-trigger="" size="md">
					<SelectValue placeholder="Choose trigger…" />
				</SelectTrigger>
				<SelectContent>
					<SelectGroup>
						<SelectLabel>Recurring</SelectLabel>
						<SelectItem value="cron">Cron schedule</SelectItem>
						<SelectItem value="interval">Interval</SelectItem>
					</SelectGroup>
					<SelectSeparator />
					<SelectItem value="once">Run once</SelectItem>
				</SelectContent>
			</Select>
		</PortalContainer.Provider>
	);
}

function TabsHarness({ onValueChange }: { onValueChange: (value: unknown) => void }) {
	const [tab, setTab] = useState("overview");
	return (
		<Tabs
			value={tab}
			onValueChange={(next) => {
				setTab(String(next));
				onValueChange(next);
			}}
		>
			<TabsList variant="underline" activateOnFocus aria-label="Bot sections">
				<TabsTab value="overview">Overview</TabsTab>
				<TabsTab value="chat">Chat</TabsTab>
				<TabsTab value="automations">Automations</TabsTab>
				<TabsIndicator />
			</TabsList>
			<TabsPanel value="overview">Overview body</TabsPanel>
			<TabsPanel value="chat">Chat body</TabsPanel>
			<TabsPanel value="automations">Automations body</TabsPanel>
		</Tabs>
	);
}

function ModalDrawerHarness() {
	const [open, setOpen] = useState(false);
	return (
		<Drawer open={open} onOpenChange={setOpen}>
			<DrawerTrigger>Open drawer</DrawerTrigger>
			<DrawerContent side="right" data-test-drawer="inspector">
				<DrawerTitle>Details</DrawerTitle>
				<DrawerDescription>Inspect payload fields.</DrawerDescription>
				<DrawerClose>Close</DrawerClose>
			</DrawerContent>
		</Drawer>
	);
}

function NonModalDrawerHarness({ onClose }: { onClose: () => void }) {
	const [open, setOpen] = useState(true);
	return (
		<Drawer
			open={open}
			modal={false}
			disablePointerDismissal
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) onClose();
			}}
		>
			<DrawerContent side="right" showBackdrop={false} aria-label="What the model saw" data-context-drawer="42">
				<div>Context body</div>
			</DrawerContent>
		</Drawer>
	);
}

const MODELS = ["Claude Sonnet", "Gemini Pro", "GPT-5"];

function PopupComboboxHarness({ onValueChange }: { onValueChange: (value: string | null) => void }) {
	const [value, setValue] = useState<string | null>(null);
	return (
		<Combobox
			items={MODELS}
			value={value}
			onValueChange={(next) => {
				setValue(next);
				onValueChange(next);
			}}
		>
			<ComboboxInput aria-label="Search models" placeholder="Filter models…" />
			<ComboboxTrigger aria-label="Toggle models">▼</ComboboxTrigger>
			<ComboboxContent>
				<ComboboxEmpty>No matching models</ComboboxEmpty>
				<ComboboxList>
					{(model: string) => (
						<ComboboxItem key={model} value={model}>
							<ComboboxItemIndicator />
							<span>{model}</span>
						</ComboboxItem>
					)}
				</ComboboxList>
			</ComboboxContent>
		</Combobox>
	);
}

function PreviewCardHarness({ portalRoot }: { portalRoot: HTMLElement }) {
	const [open, setOpen] = useState(false);
	return (
		<PortalContainer.Provider value={portalRoot}>
			<button type="button" onClick={() => setOpen(true)}>
				Reveal preview
			</button>
			<PreviewCard open={open} onOpenChange={setOpen}>
				<PreviewCardTrigger href="#metrics">Telemetry</PreviewCardTrigger>
				<PreviewCardContent data-preview-panel="telemetry">
					<div>Context usage: 42%</div>
				</PreviewCardContent>
			</PreviewCard>
		</PortalContainer.Provider>
	);
}

describe("ui-shadcn primitives", () => {
	describe("Select", () => {
		it("opens, renders grouped options into PortalContainer, picks an item, and calls onValueChange", async () => {
			const onValueChange = vi.fn();
			const portalRoot = document.createElement("div");
			document.body.appendChild(portalRoot);

			try {
				render(<SelectHarness portalRoot={portalRoot} onValueChange={onValueChange} />);
				const trigger = screen.getByRole("combobox", { name: "Trigger type" });
				expect(trigger.id).toBe("trigger-select");
				expect(trigger.hasAttribute("data-automation-trigger")).toBe(true);
				expect(trigger.className).toContain("h-8");
				expect(trigger.textContent).toContain("Choose trigger…");

				fireEvent.click(trigger);

				const intervalOption = await screen.findByRole("option", { name: "Interval" });
				expect(portalRoot.contains(intervalOption)).toBe(true);
				expect(screen.getByText("Recurring")).toBeTruthy();

				fireEvent.pointerDown(intervalOption);
				fireEvent.click(intervalOption);

				await waitFor(() => {
					expect(onValueChange).toHaveBeenCalledWith("interval");
					expect(trigger.textContent).toContain("Interval");
				});
			} finally {
				portalRoot.remove();
			}
		});
	});

	describe("Tabs", () => {
		it("switches tabs on click and supports keyboard arrow navigation across variants", async () => {
			const onValueChange = vi.fn();

			render(<TabsHarness onValueChange={onValueChange} />);
			const overviewTab = screen.getByRole("tab", { name: "Overview" });
			const chatTab = screen.getByRole("tab", { name: "Chat" });
			const automationsTab = screen.getByRole("tab", { name: "Automations" });

			expect(overviewTab.getAttribute("aria-selected")).toBe("true");
			expect(overviewTab.getAttribute("data-variant")).toBe("underline");
			expect(screen.getByText("Overview body")).toBeTruthy();
			expect(screen.queryByText("Chat body")).toBeNull();

			fireEvent.click(chatTab);
			await waitFor(() => {
				expect(chatTab.getAttribute("aria-selected")).toBe("true");
				expect(screen.getByText("Chat body")).toBeTruthy();
			});

			chatTab.focus();
			fireEvent.keyDown(chatTab, { key: "ArrowRight" });
			await waitFor(() => {
				expect(document.activeElement).toBe(automationsTab);
				expect(automationsTab.getAttribute("aria-selected")).toBe("true");
				expect(screen.getByText("Automations body")).toBeTruthy();
			});
			expect(onValueChange).toHaveBeenCalledWith("automations");
		});

		it("supports pill and bare variants cleanly", () => {
			render(
				<Tabs defaultValue="a">
					<TabsList variant="pill" aria-label="Pill tabs">
						<TabsTab value="a">Tab A</TabsTab>
						<TabsTab value="b" variant="bare">
							Tab B
						</TabsTab>
					</TabsList>
				</Tabs>,
			);
			expect(screen.getByRole("tab", { name: "Tab A" }).getAttribute("data-variant")).toBe("pill");
			expect(screen.getByRole("tab", { name: "Tab B" }).getAttribute("data-variant")).toBe("bare");
		});
	});

	describe("Drawer", () => {
		it("opens with role='dialog', renders title/backdrop, and closes on Escape", async () => {
			render(<ModalDrawerHarness />);
			expect(screen.queryByRole("dialog")).toBeNull();

			fireEvent.click(screen.getByRole("button", { name: "Open drawer" }));

			const dialog = await screen.findByRole("dialog", { name: "Details" });
			expect(dialog.getAttribute("data-test-drawer")).toBe("inspector");
			expect(dialog.getAttribute("data-side")).toBe("right");
			expect(document.querySelector('[data-slot="drawer-backdrop"]')).not.toBeNull();

			fireEvent.keyDown(dialog, { key: "Escape" });
			await waitFor(() => {
				expect(screen.queryByRole("dialog")).toBeNull();
			});
		});

		it("supports non-modal side drawer without backdrop while still dismissing on Escape", async () => {
			const onClose = vi.fn();

			render(<NonModalDrawerHarness onClose={onClose} />);
			const dialog = await screen.findByRole("dialog", { name: "What the model saw" });
			expect(dialog.getAttribute("data-context-drawer")).toBe("42");
			expect(document.querySelector('[data-slot="drawer-backdrop"]')).toBeNull();

			fireEvent.keyDown(dialog, { key: "Escape" });
			await waitFor(() => {
				expect(onClose).toHaveBeenCalledTimes(1);
				expect(screen.queryByRole("dialog")).toBeNull();
			});
		});
	});

	describe("Combobox", () => {
		it("filters items and selects an option in popup mode", async () => {
			const onValueChange = vi.fn();

			render(<PopupComboboxHarness onValueChange={onValueChange} />);
			const input = screen.getByRole("combobox", { name: "Search models" });
			fireEvent.mouseDown(input);
			fireEvent.click(input);
			fireEvent.change(input, { target: { value: "Gem" } });

			const geminiOption = await screen.findByRole("option", { name: "Gemini Pro" });
			expect(screen.queryByRole("option", { name: "Claude Sonnet" })).toBeNull();

			fireEvent.click(geminiOption);
			await waitFor(() => {
				expect(onValueChange).toHaveBeenCalledWith("Gemini Pro");
				expect((input as HTMLInputElement).value).toBe("Gemini Pro");
			});
		});

		it("supports inline listbox mode with groups and collection inside a container", async () => {
			const onValueChange = vi.fn();
			const groups = [
				{ value: "Files", items: ["src/app.tsx", "src/main.tsx"] },
				{ value: "Docs", items: ["docs/readme.md"] },
			];

			render(
				<div data-testid="inline-host">
					<Combobox inline open items={groups} onValueChange={(next) => onValueChange(next)}>
						<ComboboxInput aria-label="Quick open" placeholder="Jump to…" />
						<ComboboxEmpty>Nothing found</ComboboxEmpty>
						<ComboboxList>
							{(group: (typeof groups)[number]) => (
								<ComboboxGroup key={group.value} items={group.items}>
									<ComboboxGroupLabel>{group.value}</ComboboxGroupLabel>
									<ComboboxCollection>
										{(item: string) => (
											<ComboboxItem key={item} value={item}>
												{item}
											</ComboboxItem>
										)}
									</ComboboxCollection>
									<ComboboxSeparator />
								</ComboboxGroup>
							)}
						</ComboboxList>
					</Combobox>
				</div>,
			);

			const host = screen.getByTestId("inline-host");
			const input = screen.getByRole("combobox", { name: "Quick open" });
			const optionBefore = screen.getByRole("option", { name: "src/app.tsx" });
			expect(host.contains(optionBefore)).toBe(true);

			fireEvent.change(input, { target: { value: "readme" } });
			await waitFor(() => {
				expect(screen.queryByRole("option", { name: "src/app.tsx" })).toBeNull();
				expect(screen.getByRole("option", { name: "docs/readme.md" })).toBeTruthy();
			});

			fireEvent.click(screen.getByRole("option", { name: "docs/readme.md" }));
			expect(onValueChange).toHaveBeenCalledWith("docs/readme.md");

			fireEvent.change(input, { target: { value: "zzzz-no-match" } });
			await waitFor(() => {
				expect(screen.getByText("Nothing found")).toBeTruthy();
			});
		});
	});

	describe("PreviewCard", () => {
		it("opens and renders portaled content inside PortalContainer", async () => {
			const portalRoot = document.createElement("div");
			document.body.appendChild(portalRoot);

			try {
				render(<PreviewCardHarness portalRoot={portalRoot} />);
				expect(screen.queryByText("Context usage: 42%")).toBeNull();

				fireEvent.click(screen.getByRole("button", { name: "Reveal preview" }));

				const content = await screen.findByText("Context usage: 42%");
				expect(portalRoot.contains(content)).toBe(true);
				expect(portalRoot.querySelector('[data-preview-panel="telemetry"]')).not.toBeNull();
			} finally {
				portalRoot.remove();
			}
		});
	});
});
