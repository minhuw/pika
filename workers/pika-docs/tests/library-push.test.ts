/** The list of documents hears of every change, whichever of the timer and the alarm tells it. */
import { runInDurableObject } from "cloudflare:test";
import type { DocumentCommand, DocumentSummary } from "@pika/documents";
import { expect, it } from "vitest";
import { create, evict, newTenant, objectOf, ownerOf, until } from "./people.ts";

interface Inside {
	env: Record<string, unknown>;
	alarm(): Promise<void>;
	execute(command: DocumentCommand): Promise<unknown>;
	markTrashed(at: number): Promise<unknown>;
	markRestored(): Promise<unknown>;
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs in the object of a new document, with a library that notes what it is told. */
async function inside(run: (world: {
	object: Inside;
	/** Titles, in the order of their arrival. */
	told: string[];
	rename(title: string): Promise<unknown>;
	isBehind(): boolean;
	alarmAt(): Promise<number | null>;
	/** The next call of the library takes until the returned function is called. With an error it fails. */
	hold(): (error?: Error) => void;
}) => Promise<void>): Promise<void> {
	const uid = newTenant();
	const { id } = await create(ownerOf(uid), "text");
	await runInDurableObject(await objectOf(uid, id), async (instance, state) => {
		const object = instance as unknown as Inside;
		const { env } = object;
		const told: string[] = [];
		const held: Promise<void>[] = [];
		const update = async ({ title }: DocumentSummary) => {
			await held.shift();
			told.push(title);
		};
		object.env = { ...env, LIBRARY_DO: { getByName: () => ({ update }) } };
		try {
			await run({
				object,
				told,
				rename: (title) => object.execute({ type: "rename", title }),
				isBehind: () => state.storage.sql.exec("SELECT 1 FROM records WHERE kind = 'host' AND id = 'library-behind'").toArray().length > 0,
				alarmAt: () => state.storage.getAlarm(),
				hold() {
					let settle!: (error?: Error) => void;
					held.push(new Promise((resolve, reject) => (settle = (error) => (error ? reject(error) : resolve()))));
					return settle;
				},
			});
		} finally {
			object.env = env;
		}
	});
}

it("hears of a change between an alarm and the timer that was running already", async () => {
	const uid = newTenant();
	const client = ownerOf(uid);
	const { id } = await create(client, "text");
	await runInDurableObject(await objectOf(uid, id), async (instance) => {
		const object = instance as unknown as Inside;
		await object.execute({ type: "rename", title: "First" });
		// The timer of "First" still runs when the alarm tells the library.
		await object.alarm();
		await object.execute({ type: "rename", title: "Second" });
	});
	await until(async () => (await client.list()).items[0]?.title === "Second", "the library has the second title");
});

it("is marked as behind in storage from each change until it was told, with an alarm for the case that the object stops", () =>
	inside(async ({ object, told, rename, isBehind, alarmAt }) => {
		await rename("First");
		await object.alarm();
		expect([told, isBehind()]).toEqual([["First"], false]);
		await rename("Second");
		expect([told, isBehind()]).toEqual([["First"], true]);
		expect(await alarmAt()).not.toBeNull();
		await until(() => told.length === 2, "the timer");
		await until(() => !isBehind(), "told");
		expect(told).toEqual(["First", "Second"]);
	}));

it("hears once of many changes, and nothing when nothing is new", () =>
	inside(async ({ object, told, rename }) => {
		for (let i = 0; i < 20; i++) await rename(`Title ${i}`);
		await until(() => told.length > 0, "the timer");
		await object.alarm();
		await wait(1_200);
		expect(told).toEqual(["Title 19"]);
	}));

it("hears of changes made while it is told, in their order, one call at a time", () =>
	inside(async ({ object, told, rename, isBehind, hold }) => {
		const release = hold();
		await rename("First");
		const alarm = object.alarm();
		await wait(20);
		await rename("Second");
		// The timer fires while the first call is still on its way.
		await wait(1_200);
		expect([told, isBehind()]).toEqual([[], true]);
		release();
		await alarm;
		expect([told, isBehind()]).toEqual([["First"], true]);
		await until(() => told.length === 2, "the second call");
		await until(() => !isBehind(), "told");
		expect(told).toEqual(["First", "Second"]);
	}));

it("is told again after a call that failed", () =>
	inside(async ({ object, told, rename, isBehind, alarmAt, hold }) => {
		const release = hold();
		await rename("First");
		const alarm = object.alarm();
		await wait(20);
		release(new Error("unreachable"));
		await alarm;
		expect([told, isBehind()]).toEqual([[], true]);
		expect(await alarmAt()).not.toBeNull();
		await object.alarm();
		expect([told, isBehind()]).toEqual([["First"], false]);
	}));

it("hears nothing from a document in Trash, and hears again after it is restored", () =>
	inside(async ({ object, told, rename, isBehind, hold }) => {
		await rename("Dropped");
		await object.markTrashed(1);
		await wait(1_200);
		await object.alarm();
		expect([told, isBehind()]).toEqual([[], false]);

		// A call that was on its way through Trash and back is followed by one with what changed since.
		await object.markRestored();
		const release = hold();
		await rename("Older");
		const alarm = object.alarm();
		await wait(20);
		await rename("Newer");
		await object.markTrashed(2);
		await object.markRestored();
		release();
		await alarm;
		await until(() => told.length === 2, "the newer title");
		expect(told).toEqual(["Older", "Newer"]);
	}));

it("hears of a change after the object stopped before the timer", async () => {
	const uid = newTenant();
	const client = ownerOf(uid);
	const { id } = await create(client, "text");
	await runInDurableObject(await objectOf(uid, id), (instance) => (instance as unknown as Inside).execute({ type: "rename", title: "Late" }));
	await evict(uid, id);
	expect((await client.list()).items[0]?.title).toBe("Plan");
	await runInDurableObject(await objectOf(uid, id), (instance) => (instance as unknown as Inside).alarm());
	expect((await client.list()).items[0]?.title).toBe("Late");
});
