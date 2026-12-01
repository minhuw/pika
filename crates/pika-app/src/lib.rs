//! Shared `wasm32`-clean Pika application & domain layer above `pika-core`.
//!
//! Consumed by both native `crates/pika-server` (Axum + rusqlite + LocalObjects)
//! and Cloudflare `workers/pika-edge` (`EdgeWorker` + `PikaDO` + R2 + Queue).

pub mod auth;
pub mod handlers;
pub mod jobs;
pub mod maintenance;
pub mod memory;
pub mod platform;
pub mod read;
pub mod ui;
pub mod ws_hub;
