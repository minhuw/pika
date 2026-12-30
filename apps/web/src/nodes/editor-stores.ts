/**
 * The editor tabs of every node, one store for each. They belong to the app and not to the workspace page: who goes to
 * another page and back finds the text as it was, and what is not saved goes on being saved meanwhile.
 */
import type { NodesClient } from "./client";
import { EditorStore, isDirty } from "./editor";
import { createBrowserKeptStorage, createWebLocks, KeptTexts } from "./kept-text";

export class EditorStores {
	readonly #stores = new Map<string, EditorStore>();
	readonly #listeners = new Set<() => void>();
	readonly #makeKept: () => KeptTexts;
	readonly #account: { readonly scope: string };
	#kept: KeptTexts | undefined;
	#client: NodesClient | null = null;
	#dirty = false;

	/** `scope` names the server and the account in it: nothing that is kept for one shows in another. */
	constructor(scope: string, makeKept = () => new KeptTexts(createBrowserKeptStorage(scope), createWebLocks(scope))) {
		this.#makeKept = makeKept;
		this.#account = { scope };
	}

	get kept(): KeptTexts {
		this.#kept ??= this.#makeKept();
		return this.#kept;
	}

	subscribeKept = (listener: () => void): (() => void) => this.kept.subscribe(listener);
	getKept = () => this.kept.getSnapshot();

	/** Whether a file of any node has edits that are not in it. */
	subscribeDirty = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => void this.#listeners.delete(listener);
	};
	getDirty = (): boolean => this.#dirty;

	peek = (node: string): EditorStore | undefined => this.#stores.get(node);

	for = (node: string, client: NodesClient | null = this.#client): EditorStore => {
		let store = this.#stores.get(node);
		if (!store) {
			store = new EditorStore({
				place: { account: this.#account, node },
				kept: {
					texts: this.kept,
					node,
					nodeName: () => this.#client?.getSnapshot().nodes.find((view) => view.info.id === node)?.info.name,
				},
			});
			// A store first asked for on a route change has its files now, not with the next change of the client.
			void store.setFiles(client?.files(node));
			store.subscribe(this.#onChange);
			this.#stores.set(node, store);
		}
		return store;
	};

	entries(): Iterable<[string, EditorStore]> {
		return this.#stores;
	}

	/** Each store follows its node's channel until the returned function runs. */
	follow(client: NodesClient | null): () => void {
		this.#client = client;
		const update = () => {
			for (const [node, store] of this.#stores) void store.setFiles(client?.files(node));
		};
		update();
		return client?.subscribe(update) ?? (() => {});
	}

	/** Writes what is not saved, as the page may go. */
	save(): void {
		for (const store of this.#stores.values()) store.saveDocuments();
	}

	/** Every tab goes: what cannot be written any more is kept for the next time. */
	dispose(): void {
		for (const store of this.#stores.values()) store.dispose();
		this.#stores.clear();
		this.#kept?.dispose();
		this.#kept = undefined;
		this.#onChange();
	}

	#onChange = (): void => {
		const dirty = [...this.#stores.values()].some((store) => store.getSnapshot().tabs.some(isDirty));
		if (dirty === this.#dirty) return;
		this.#dirty = dirty;
		for (const listener of [...this.#listeners]) listener();
	};
}
