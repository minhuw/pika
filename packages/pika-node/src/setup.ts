/**
 * Zero-native-dependency node setup, OS-service supervision, state store, join, and fail-closed
 * daemon idle-probe entry point (`@pika/node/setup`).
 *
 * Shared by `pika-node` CLI, Electron Desktop (`apps/desktop/src/main/localNode.ts`), and the
 * macOS installer (`apps/desktop/scripts/install-mac.mjs`).
 *
 * INVARIANT: This module and its entire transitive import graph MUST NEVER import native addons
 * or heavy daemon runtime packages (`node-pty`, `@xterm/headless`, `@xterm/addon-serialize`,
 * `@earendil-works/*`, `@pika/agent-modules`, `ws`).
 */
export * from "./drain-probe.ts";
export * from "./errors.ts";
export * from "./join.ts";
export * from "./node-db.ts";
export * from "./paths.ts";
export * from "./service.ts";
export * from "./store.ts";
