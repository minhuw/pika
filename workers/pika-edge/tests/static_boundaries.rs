//! CI static boundary gates for `workers/pika-edge` (`RFC-007` Phase 2 + `RFC-006` Phase 1).
//!
//! Fails CI if:
//! 1. `workers/pika-edge/src/durable_object.rs` references `PIKA_OBJECTS` or `R2Objects`.
//! 2. `workers/pika-edge/src/durable_object.rs` contains any SQLite `SELECT` without `LIMIT`.
//! 3. Any Worker source file under `workers/pika-edge/src/` calls `.bytes().await`,
//!    `Response::from_bytes`, or `.clone_mut()` on bulk routes.
//! 4. `PikaDO` omits `set_websocket_auto_response` or `lib.rs` omits `CapAlloc`.

use std::fs;
use std::path::Path;

fn read_worker_src(rel: &str) -> String {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let path = manifest_dir.join("src").join(rel);
    fs::read_to_string(&path).unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()))
}

#[test]
fn durable_object_has_zero_r2_references() {
    let src = read_worker_src("durable_object.rs");
    assert!(
        !src.contains("PIKA_OBJECTS"),
        "durable_object.rs must NEVER reference PIKA_OBJECTS (RFC-007 Zero-Bulk-I/O DO)"
    );
    assert!(
        !src.contains("R2Objects"),
        "durable_object.rs must NEVER reference R2Objects (RFC-007 Zero-Bulk-I/O DO)"
    );
    assert!(
        src.contains("NoObjects"),
        "durable_object.rs must pass NoObjects into PikaDO handlers"
    );
}

#[test]
fn durable_object_select_queries_require_limit() {
    let src = read_worker_src("durable_object.rs");
    // Scan every double-quoted string literal for SQL `SELECT ... FROM` and verify `LIMIT`.
    let bytes = src.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            let start = i + 1;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'"' {
                    break;
                }
                i += 1;
            }
            let lit = &src[start..i.min(src.len())];
            let upper = lit.to_ascii_uppercase();
            if upper.contains("SELECT ") && upper.contains(" FROM ") {
                assert!(
                    upper.contains(" LIMIT "),
                    "unbounded SQLite SELECT without LIMIT in durable_object.rs: {lit:?}"
                );
            }
        }
        i += 1;
    }
}

#[test]
fn worker_bulk_routes_forbid_whole_body_ffi_calls() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let src_dir = manifest_dir.join("src");
    for entry in fs::read_dir(&src_dir).expect("read workers/pika-edge/src") {
        let entry = entry.expect("dir entry");
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("rs") {
            continue;
        }
        let name = path.file_name().unwrap().to_string_lossy();
        let src = fs::read_to_string(&path).expect("read worker source");
        for forbidden in [".bytes().await", "Response::from_bytes", ".clone_mut()"] {
            assert!(
                !src.contains(forbidden),
                "workers/pika-edge/src/{name} must not call `{forbidden}` (RFC-007 streaming FFI boundary)"
            );
        }
    }
}

#[test]
fn worker_wires_cap_alloc_and_ws_auto_response() {
    let lib_src = read_worker_src("lib.rs");
    assert!(
        lib_src.contains("#[global_allocator]") && lib_src.contains("CapAlloc"),
        "workers/pika-edge/src/lib.rs must register pika_core::mem_cap::CapAlloc as #[global_allocator]"
    );

    let do_src = read_worker_src("durable_object.rs");
    assert!(
        do_src.contains("set_websocket_auto_response"),
        "workers/pika-edge/src/durable_object.rs must configure set_websocket_auto_response for ?v=2 zero-wake pings"
    );

    // Ensure EdgeWorker & QueueWorker reuse shared thread-local IsolateMemoryPool reservoirs
    // rather than allocating fresh per-request pools.
    let for_role_count = lib_src.matches("IsolateCaps::for_role").count();
    assert_eq!(
        for_role_count, 2,
        "workers/pika-edge/src/lib.rs must construct IsolateCaps::for_role ONLY in thread_local! EDGE_CAPS & QUEUE_CAPS (found {for_role_count})"
    );
}

#[test]
fn worker_forbids_sqlite_pragma_statements_on_do_sql_storage() {
    // Cloudflare Durable Objects SqlStorage rejects PRAGMA statements with `SQLITE_AUTH`.
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let src_dir = manifest_dir.join("src");
    for entry in fs::read_dir(&src_dir).expect("read workers/pika-edge/src") {
        let path = entry.expect("dir entry").path();
        if path.extension().and_then(|s| s.to_str()) != Some("rs") {
            continue;
        }
        let name = path.file_name().unwrap().to_string_lossy();
        let src = fs::read_to_string(&path).expect("read worker source");
        assert!(
            !src.to_ascii_uppercase().contains("PRAGMA "),
            "workers/pika-edge/src/{name} must not execute SQLite PRAGMA statements (Cloudflare DO throws SQLITE_AUTH)"
        );
    }

    let schema_path = manifest_dir.join("../../crates/pika-core/src/catalog/schema.rs");
    let schema_src = fs::read_to_string(&schema_path).expect("read catalog/schema.rs");
    assert!(
        schema_src.contains("#[cfg(not(target_arch = \"wasm32\"))]\n    tx.execute_batch(\"PRAGMA user_version = 1;\")"),
        "crates/pika-core/src/catalog/schema.rs must gate PRAGMA user_version with #[cfg(not(target_arch = \"wasm32\"))]"
    );
}
