import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

async function versionLine(): Promise<HTMLElement> {
	const footer = await screen.findByRole("contentinfo", {}, firstRender);
	await waitFor(() => expect(footer.querySelector("[data-server-version]")).not.toBeNull());
	return footer.querySelector<HTMLElement>("[data-server-version]")!;
}

describe("server version", () => {
	it("shows the server's version and the commit it was built from in the footer, not the band", async () => {
		renderApp("/", createFakeServer({ revision: "56b7f44" }).fetch);
		const line = await versionLine();
		expect([
			line.textContent,
			line.title,
			screen.getByRole("contentinfo").previousElementSibling?.tagName,
			screen.getByRole("banner").querySelector("[data-server-version]"),
		]).toEqual(["pika 0.4.0 (56b7f44)", "pika 0.4.0, built from commit 56b7f44", "MAIN", null]);
	});
	it("shows only the version when the server's build recorded no commit", async () => {
		renderApp("/", createFakeServer({}).fetch);
		expect((await versionLine()).textContent).toBe("pika 0.4.0");
	});
	it("shows nothing while health is failing", async () => {
		const server = createFakeServer({ revision: "56b7f44" });
		server.state.healthFailures = 100;
		renderApp("/", server.fetch);
		await within(await screen.findByRole("banner", {}, firstRender)).findByRole("link", { name: "Sessions" });
		await waitFor(() => expect(server.calls.some((call) => call.endsWith("/api/health"))).toBe(true));
		expect(document.querySelector("[data-server-version]")).toBeNull();
	});
});
