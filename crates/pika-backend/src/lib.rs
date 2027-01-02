//! Shared `wasm32`-clean Pika backend & domain layer above `pika-core`.
//!
//! Consumed by both Cloudflare `workers/pika-edge` (`EdgeWorker` + `PikaDO` + R2 + Queue)
//! and the thin native `crates/pika-server` wrapper (Axum + rusqlite + LocalObjects).

pub mod api_error;
pub mod auth;
pub mod bots;
pub mod client_addr;
pub mod cloud_auth;
pub mod crypto;
pub mod docs_auth;
pub mod handlers;
pub mod jobs;
pub mod maintenance;
pub mod memory;
pub mod model_catalog;
pub mod nodes_v2;
pub mod phone;
pub mod platform;
pub mod query;
pub mod questions;
pub mod read;
pub mod route_table;
pub mod routing;
pub mod split_rpc;
pub mod telemetry_api;
pub mod ui;
pub mod vault;
pub mod ws_hub;

pub use api_error::{ApiError, DoRpcError};
pub use serde;
