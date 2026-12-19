//! Suite 3 / `RFC-003` §5 verification suite:
//! - Full `1,114,112`-codepoint (`1,112,064` scalar) parity sweep vs SQLite `pika_cjk` + `unicode61`
//! - Unlimited `(sid, seq, part)` match-set parity against an instrumented `SqliteFts5` oracle
//! - Layout invariance across hot-only, flushed multi-split, and merged-split layouts
//! - `sort=newest` `cur:` cursor pagination & early-stop Range-GET bounds, `sort=relevance` over `RELEVANCE_WINDOW = 20_000`
//! - Zero `.ppos` Range GETs on single-token / empty-intersection queries
//! - `group=session` + `R(pub) -> C(priv) -> G(pub)` `exclude=R` visibility-stopped `root_of`
//! - Tombstone purge (`index_dead_upto` / `index_dead_doc`) to `0` rows with zero R2 reads during GC check
//! - All-caller `.pdc` sibling-scope query-time scrubbing & `MAX_PDC_FETCHES` `503`
//! - In-memory `memory/search` BM25, fallback modes, validation parity, and `SqliteFts5` parity

mod common;

use std::collections::BTreeSet;
use std::ffi::{CStr, c_char, c_int, c_void};
use std::ops::Range;
use std::ptr;

use rusqlite::{Connection, ffi};

use common::{CoreHarness, RusqliteMeta, make_search_doc, seed_session};
use pika_core::catalog::{self, list_dead_doc, list_dead_upto, list_index_segments};
use pika_core::fold::extract_line;
use pika_core::gc::{delete_project_by_key_tx, delete_session_tx};
use pika_core::memory_search::{
    MemoryNote, MemoryScope, MemorySearchQuery, load_memory_search_inputs, search_memory,
    search_memory_in_ram,
};
use pika_core::pdx::PdxStreamKind;
use pika_core::search_index::codec::{
    PIX_TRAILER_LEN, PIX_VERSION, PixFooter, PixReader, TermMeta, finalize_pix_after_postings,
};
use pika_core::search_index::{
    GROUP_HITS, RELEVANCE_WINDOW, ReadScope, SearchRequestParams, plan_tombstone_rewrites,
    purge_eligible_tombstones, sweep_search_tombstones, tombstone_gc_status,
};
use pika_core::search_seam::{
    Retraction, SearchDoc, SearchKind, add_search_docs, retract_dream_upto, retract_search,
};
use pika_core::tokenizer::{
    Piece, is_cjk, parse_search_query, parsed_query_matches_text, pieces, tokenize,
};
use pika_core::traits::{Meta, SqlVal, ZstdCodec};
use pika_core::index_triplet_keys;

// ============================================================================
// SQLite FTS5 `pika_cjk` oracle registration (ported from `services/pika/src/tokenizer.rs`)
// ============================================================================

const BASE_TOK: &CStr = c"unicode61";
const PIKA_CJK_TOK: &CStr = c"pika_cjk";

type TokenCallback =
    unsafe extern "C" fn(*mut c_void, c_int, *const c_char, c_int, c_int, c_int) -> c_int;

struct BaseTok {
    user_data: *mut c_void,
    methods: ffi::fts5_tokenizer,
}

struct PikaCjkInstance {
    base: *mut ffi::Fts5Tokenizer,
    methods: ffi::fts5_tokenizer,
}

struct ShiftCtx {
    ctx: *mut c_void,
    token: TokenCallback,
    offset: c_int,
}

unsafe fn fts5_api(db: *mut ffi::sqlite3) -> rusqlite::Result<*mut ffi::fts5_api> {
    let mut stmt = ptr::null_mut();
    let mut api: *mut ffi::fts5_api = ptr::null_mut();
    unsafe {
        let rc = ffi::sqlite3_prepare_v2(
            db,
            c"SELECT fts5(?1)".as_ptr(),
            -1,
            &mut stmt,
            ptr::null_mut(),
        );
        if rc != ffi::SQLITE_OK {
            return Err(rusqlite::Error::SqliteFailure(ffi::Error::new(rc), None));
        }
        ffi::sqlite3_bind_pointer(
            stmt,
            1,
            (&mut api as *mut *mut ffi::fts5_api).cast(),
            c"fts5_api_ptr".as_ptr(),
            None,
        );
        ffi::sqlite3_step(stmt);
        ffi::sqlite3_finalize(stmt);
    }
    Ok(api)
}

unsafe extern "C" fn tok_destroy(base: *mut c_void) {
    drop(unsafe { Box::from_raw(base.cast::<BaseTok>()) });
}

unsafe extern "C" fn tok_create(
    base: *mut c_void,
    args: *mut *const c_char,
    n: c_int,
    out: *mut *mut ffi::Fts5Tokenizer,
) -> c_int {
    unsafe {
        let base = &*base.cast::<BaseTok>();
        let Some(base_create) = base.methods.xCreate else {
            return ffi::SQLITE_ERROR;
        };
        let mut instance = ptr::null_mut();
        let rc = base_create(base.user_data, args, n, &mut instance);
        if rc != ffi::SQLITE_OK {
            return rc;
        }
        *out = Box::into_raw(Box::new(PikaCjkInstance {
            base: instance,
            methods: base.methods,
        }))
        .cast();
    }
    ffi::SQLITE_OK
}

unsafe extern "C" fn tok_delete(instance: *mut ffi::Fts5Tokenizer) {
    unsafe {
        let instance = Box::from_raw(instance.cast::<PikaCjkInstance>());
        if let Some(base_delete) = instance.methods.xDelete {
            base_delete(instance.base);
        }
    }
}

unsafe extern "C" fn tok_shifted(
    ctx: *mut c_void,
    flags: c_int,
    token: *const c_char,
    n: c_int,
    start: c_int,
    end: c_int,
) -> c_int {
    unsafe {
        let shift = &*ctx.cast::<ShiftCtx>();
        (shift.token)(
            shift.ctx,
            flags,
            token,
            n,
            start + shift.offset,
            end + shift.offset,
        )
    }
}

unsafe extern "C" fn tok_tokenize(
    instance: *mut ffi::Fts5Tokenizer,
    ctx: *mut c_void,
    flags: c_int,
    text: *const c_char,
    n: c_int,
    token: Option<TokenCallback>,
) -> c_int {
    let instance = unsafe { &*instance.cast::<PikaCjkInstance>() };
    let (Some(token), Some(base_tokenize)) = (token, instance.methods.xTokenize) else {
        return ffi::SQLITE_ERROR;
    };
    let bytes: &[u8] = if text.is_null() || n <= 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(text.cast(), n as usize) }
    };
    let base = |range: Range<usize>| {
        let mut shift = ShiftCtx {
            ctx,
            token,
            offset: range.start as c_int,
        };
        let rc = unsafe {
            base_tokenize(
                instance.base,
                (&mut shift as *mut ShiftCtx).cast(),
                flags,
                text.add(range.start),
                range.len() as c_int,
                Some(tok_shifted),
            )
        };
        if rc == ffi::SQLITE_OK { Ok(()) } else { Err(rc) }
    };
    let Ok(text_str) = std::str::from_utf8(bytes) else {
        return base(0..bytes.len()).err().unwrap_or(ffi::SQLITE_OK);
    };
    let result = pieces(text_str, |piece| match piece {
        Piece::Base(range) => base(range),
        Piece::Token(range) => {
            let rc = unsafe {
                token(
                    ctx,
                    0,
                    text.add(range.start),
                    range.len() as c_int,
                    range.start as c_int,
                    range.end as c_int,
                )
            };
            if rc == ffi::SQLITE_OK { Ok(()) } else { Err(rc) }
        }
    });
    result.err().unwrap_or(ffi::SQLITE_OK)
}

fn register_pika_cjk(conn: &Connection) -> rusqlite::Result<()> {
    unsafe {
        let db = conn.handle();
        let api = fts5_api(db)?;
        let (Some(find), Some(create_tokenizer)) = ((*api).xFindTokenizer, (*api).xCreateTokenizer)
        else {
            return Err(rusqlite::Error::InvalidQuery);
        };
        let mut base = BaseTok {
            user_data: ptr::null_mut(),
            methods: ffi::fts5_tokenizer {
                xCreate: None,
                xDelete: None,
                xTokenize: None,
            },
        };
        let rc = find(api, BASE_TOK.as_ptr(), &mut base.user_data, &mut base.methods);
        assert_eq!(rc, ffi::SQLITE_OK);
        let mut methods = ffi::fts5_tokenizer {
            xCreate: Some(tok_create),
            xDelete: Some(tok_delete),
            xTokenize: Some(tok_tokenize),
        };
        let base = Box::into_raw(Box::new(base));
        let rc = create_tokenizer(
            api,
            PIKA_CJK_TOK.as_ptr(),
            base.cast(),
            &mut methods,
            Some(tok_destroy),
        );
        assert_eq!(rc, ffi::SQLITE_OK);
    }
    Ok(())
}

// Direct FTS5 tokenizer harness for the 1,114,112-codepoint parity sweep.
struct SqliteTokenizerHandle {
    instance: *mut ffi::Fts5Tokenizer,
    methods: ffi::fts5_tokenizer,
}

impl Drop for SqliteTokenizerHandle {
    fn drop(&mut self) {
        unsafe {
            if let Some(del) = self.methods.xDelete {
                del(self.instance);
            }
        }
    }
}

impl SqliteTokenizerHandle {
    fn open(conn: &Connection) -> Self {
        unsafe {
            let api = fts5_api(conn.handle()).unwrap();
            let find = (*api).xFindTokenizer.unwrap();
            let mut ud = ptr::null_mut();
            let mut methods = ffi::fts5_tokenizer {
                xCreate: None,
                xDelete: None,
                xTokenize: None,
            };
            let rc = find(api, PIKA_CJK_TOK.as_ptr(), &mut ud, &mut methods);
            assert_eq!(rc, ffi::SQLITE_OK);
            let args = [
                c"remove_diacritics".as_ptr(),
                c"2".as_ptr(),
                c"categories".as_ptr(),
                c"L* N* Co So".as_ptr(),
            ];
            let mut instance = ptr::null_mut();
            let rc = (methods.xCreate.unwrap())(
                ud,
                args.as_ptr().cast_mut(),
                args.len() as c_int,
                &mut instance,
            );
            assert_eq!(rc, ffi::SQLITE_OK);
            Self { instance, methods }
        }
    }

    fn tokenize(&self, text: &str) -> Vec<(Vec<u8>, u32, u32)> {
        unsafe extern "C" fn cb(
            ctx: *mut c_void,
            _flags: c_int,
            tok: *const c_char,
            n: c_int,
            start: c_int,
            end: c_int,
        ) -> c_int {
            let out = unsafe { &mut *ctx.cast::<Vec<(Vec<u8>, u32, u32)>>() };
            let slice = if tok.is_null() || n <= 0 {
                &[]
            } else {
                unsafe { std::slice::from_raw_parts(tok.cast::<u8>(), n as usize) }
            };
            out.push((slice.to_vec(), start as u32, end as u32));
            ffi::SQLITE_OK
        }
        let mut out = Vec::new();
        let rc = unsafe {
            (self.methods.xTokenize.unwrap())(
                self.instance,
                (&mut out as *mut Vec<(Vec<u8>, u32, u32)>).cast(),
                ffi::FTS5_TOKENIZE_DOCUMENT as c_int,
                text.as_ptr().cast(),
                text.len() as c_int,
                Some(cb),
            )
        };
        assert_eq!(rc, ffi::SQLITE_OK);
        out
    }
}

fn s3_harness() -> CoreHarness {
    CoreHarness::with_clock(1_000_000)
}

fn stale_doc(at_ms: i64, sid: u32, seq: u32, part: u16, kind: SearchKind, eid: Option<&str>, text: &str) -> SearchDoc {
    let mut d = make_search_doc(at_ms, sid, seq, part, kind, eid, text);
    d.rules_ver = 1;
    d
}

fn patch_pix_footer(orig: &[u8], mutate: impl FnOnce(&mut PixFooter)) -> Vec<u8> {
    let size = orig.len();
    let tr = &orig[size - PIX_TRAILER_LEN..];
    let footer_start = u64::from_le_bytes(tr[0..8].try_into().unwrap()) as usize;
    let mut footer = PixFooter::decode(&orig[footer_start..size - PIX_TRAILER_LEN]).unwrap();
    mutate(&mut footer);
    let mut out = orig[..footer_start].to_vec();
    out.extend_from_slice(&footer.encode_with_trailer().unwrap());
    out.extend_from_slice(&(footer_start as u64).to_le_bytes());
    out.extend_from_slice(&PIX_VERSION.to_le_bytes());
    out.extend_from_slice(&orig[size - 4..]);
    out
}

async fn rebuild_pix(
    orig_pix: &[u8],
    reader: &PixReader,
    objs: &common::MemoryObjects,
    entries: &[(Vec<u8>, TermMeta)],
) -> Vec<u8> {
    let mut metas = Vec::with_capacity(reader.footer.doc_count as usize);
    for ord in 0..reader.footer.doc_count {
        let mut r = reader.clone();
        metas.push(r.get_doc_meta(objs, ord).await.unwrap());
    }
    let mut out = orig_pix[..reader.footer.post_end as usize].to_vec();
    finalize_pix_after_postings(
        &mut out,
        &metas,
        entries,
        reader.footer.doc_count,
        reader.footer.total_tokens,
        reader.footer.min_key,
        reader.footer.max_key,
    )
    .unwrap();
    out
}

// ============================================================================
// Test 1: Full 1,114,112 Unicode codepoint parity sweep & cross-script `*` rules
// ============================================================================

#[test]
fn suite3_unicode_scalar_1114112_parity_against_sqlite_pika_cjk_and_unicode61() {
    let conn = Connection::open_in_memory().unwrap();
    register_pika_cjk(&conn).unwrap();
    let sqlite_tok = SqliteTokenizerHandle::open(&conn);

    let mut tested_codepoints = 0u32;
    let mut tested_scalars = 0u32;
    let mut s_lone = String::with_capacity(8);
    let mut s_sand = String::with_capacity(16);
    let mut s_diac = String::with_capacity(16);

    for cp in 0u32..=0x10_FFFF {
        tested_codepoints += 1;
        let Some(ch) = char::from_u32(cp) else {
            // Surrogate code points 0xD800..=0xDFFF have no valid UTF-8 scalar representation.
            assert!((0xD800..=0xDFFF).contains(&cp));
            continue;
        };
        tested_scalars += 1;

        s_lone.clear();
        s_lone.push(ch);

        s_sand.clear();
        s_sand.push('a');
        s_sand.push(ch);
        s_sand.push('b');

        for sample in [&s_lone, &s_sand] {
            let rust_toks: Vec<(Vec<u8>, u32, u32)> = tokenize(sample)
                .into_iter()
                .map(|t| (t.term, t.byte_range.start, t.byte_range.end))
                .collect();
            let c_toks = sqlite_tok.tokenize(sample);
            assert_eq!(
                rust_toks, c_toks,
                "parity mismatch at U+{cp:04X} ({ch:?}) on sample {sample:?}"
            );
        }

        // Also sweep diacritic combining mark behavior across the entire BMP + representative astral.
        if cp <= 0xFFFF || cp % 17 == 0 {
            s_diac.clear();
            s_diac.push('a');
            s_diac.push(ch);
            s_diac.push('\u{0301}');
            s_diac.push('b');
            let rust_toks: Vec<(Vec<u8>, u32, u32)> = tokenize(&s_diac)
                .into_iter()
                .map(|t| (t.term, t.byte_range.start, t.byte_range.end))
                .collect();
            let c_toks = sqlite_tok.tokenize(&s_diac);
            assert_eq!(
                rust_toks, c_toks,
                "combining diacritic parity mismatch at U+{cp:04X}"
            );
        }
    }

    assert_eq!(tested_codepoints, 1_114_112);
    assert_eq!(tested_scalars, 1_112_064);

    // Cross-script & prefix `*` parity cases from RFC-003 §4.1.
    let mixed_samples = [
        "中文a",
        "test_wid",
        "test_wi",
        "数据库",
        "缓",
        "cafe\u{0301} ・ 🚀",
        "refac.",
        "\"pinned the ",
        "Re\u{0301}sume\u{0301} αβγ ΑΒΓ ß ς Σ İ ı",
    ];
    for sample in mixed_samples {
        let rust_toks: Vec<(Vec<u8>, u32, u32)> = tokenize(sample)
            .into_iter()
            .map(|t| (t.term, t.byte_range.start, t.byte_range.end))
            .collect();
        let c_toks = sqlite_tok.tokenize(sample);
        assert_eq!(rust_toks, c_toks, "mixed parity mismatch on {sample:?}");
    }

    // Check RFC-003 §4.1 prefix `*` gating edge cases:
    assert!(!is_cjk('a') && is_cjk('中'));
    // Unclosed typing "中文a" -> last token "a" is 1 char -> NO prefix `*`!
    let q_cjk_a = parse_search_query("中文a", true).unwrap();
    assert_eq!(q_cjk_a.clauses[0].tokens.len(), 2);
    assert!(!q_cjk_a.clauses[0].tokens[1].is_prefix);
    assert!(parsed_query_matches_text(&q_cjk_a, "中文a"));
    assert!(!parsed_query_matches_text(&q_cjk_a, "中文alpha"));

    // Closed phrase `"test_wi"` (with trailing quote) vs open `"test_wi`:
    let q_closed = parse_search_query("\"test_wi\"", true).unwrap();
    assert!(!q_closed.clauses[0].tokens.last().unwrap().is_prefix);
    let q_open = parse_search_query("test_wid", true).unwrap();
    assert!(q_open.clauses[0].tokens[1].is_prefix);
    assert!(parsed_query_matches_text(&q_open, "test_widget"));
    let q_short = parse_search_query("test_wi", true).unwrap();
    assert!(!q_short.clauses[0].tokens[1].is_prefix);
    assert!(!parsed_query_matches_text(&q_short, "test_widget"));

    // Punctuation boundary "refac." removes trailing `*`:
    let q_punct = parse_search_query("refac.", true).unwrap();
    assert!(!q_punct.clauses[0].tokens[0].is_prefix);
    // Single CJK char "缓" emits unigram token without `*` -> matches standalone "缓", not "缓存".
    let q_cjk_single = parse_search_query("缓", true).unwrap();
    assert!(!q_cjk_single.clauses[0].tokens[0].is_prefix);
    assert!(parsed_query_matches_text(&q_cjk_single, "单独 缓 字符"));
    assert!(!parsed_query_matches_text(&q_cjk_single, "缓存"));
    // Non-whitespace punctuation "(" emits 0 tokens -> unsatisfiable clause (even alongside "alpha").
    let q_punct_unsat = parse_search_query("(", true).unwrap();
    assert!(q_punct_unsat.has_unsatisfiable());
    assert!(!parsed_query_matches_text(&q_punct_unsat, "alpha ( beta )"));
    let q_mixed_unsat = parse_search_query("alpha (", true).unwrap();
    assert!(q_mixed_unsat.has_unsatisfiable());
    assert!(!parsed_query_matches_text(&q_mixed_unsat, "alpha beta"));
    // CJK bigram "数据库" in typing position gets `is_prefix = true` (matches exact term).
    let q_cjk_bi = parse_search_query("数据", true).unwrap();
    assert!(q_cjk_bi.clauses[0].tokens[0].is_prefix);
    assert!(parsed_query_matches_text(&q_cjk_bi, "数据库"));
}

// ============================================================================
// Test 2: Unlimited `(sid, seq, part)` match-set parity vs SQLite FTS5 oracle
// ============================================================================

#[tokio::test]
async fn suite3_unlimited_match_set_parity_vs_sqlite_fts5_oracle() {
    let h = s3_harness();

    let oracle = Connection::open_in_memory().unwrap();
    register_pika_cjk(&oracle).unwrap();
    oracle
        .execute_batch(
            "CREATE TABLE oracle_docs (
                sid INTEGER NOT NULL, seq INTEGER NOT NULL, part INTEGER NOT NULL,
                at_ms INTEGER NOT NULL, project TEXT, device TEXT NOT NULL,
                hidden INTEGER NOT NULL, pub_proj INTEGER NOT NULL, text TEXT NOT NULL,
                PRIMARY KEY (sid, seq, part)
            );
            CREATE VIRTUAL TABLE oracle_fts USING fts5(
                text, tokenize = 'pika_cjk remove_diacritics 2 categories ''L* N* Co So'''
            );",
        )
        .unwrap();

    h.meta
        .tx(|tx| {
            seed_session(tx, 1, "s1", Some("alpha-proj"), Some("Alpha Title"), None, 20_000, 10)?;
            seed_session(tx, 2, "s2", Some("beta-proj"), Some("Beta Title"), None, 30_000, 10)?;
            seed_session(tx, 3, "s3", Some("priv-proj"), Some("Hidden Title"), None, 40_000, 10)?;
            catalog::set_published_projects(
                tx,
                &[
                    "repo:https://github.com/org/alpha-proj".into(),
                    "repo:https://github.com/org/beta-proj".into(),
                ]
                .into_iter()
                .collect(),
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO hidden_sessions (id, hidden_at) VALUES (?1, ?2)",
                &[SqlVal::Text("s3".into()), SqlVal::Int(1_000)],
            )?;
            Ok(())
        })
        .unwrap();

    let mut docs = Vec::new();
    #[allow(clippy::type_complexity)]
    let mut all_oracle_docs: Vec<(u32, u32, u16, i64, &'static str, bool, bool, String)> = Vec::new();
    let texts = [
        "database migration alpha test_widget 中文a",
        "数据库索引优化 alpha beta test_width",
        "café naïve résumé beta gamma 中文beta",
        "pinned the compiler warning inside search_hot",
        "error handling latency spike telemetry alpha",
        "unrelated filler text foo bar baz",
    ];
    for seq in 0..45u32 {
        let sid = (seq % 3) + 1;
        let part = (seq % 4) as u16;
        let text = format!("{} item_{seq}", texts[(seq as usize) % texts.len()]);
        let at_ms = 10_000 + i64::from(seq) * 100;
        let (proj, hidden, pub_proj) = match sid {
            1 => ("alpha-proj", false, true),
            2 => ("beta-proj", false, true),
            _ => ("priv-proj", true, false),
        };
        let kind = if part == 0 { SearchKind::User } else { SearchKind::Assistant };
        docs.push(make_search_doc(at_ms, sid, seq, part, kind, Some(&format!("e_{sid}_{seq}_{part}")), &text));
        all_oracle_docs.push((sid, seq, part, at_ms, proj, hidden, pub_proj, text));
    }

    // Verify extract_line preserves large sibling parts up to >1 MiB line budget and caps SearchDoc part <= u16::MAX.
    let mut big_parts = String::new();
    for i in 0..70_000 {
        big_parts.push_str(&format!("tok_{} ", i % 20));
    }
    let long_assistant = serde_json::json!({
        "type": "message", "id": "e_big", "timestamp": "2025-01-01T00:00:00Z",
        "message": { "role": "assistant", "content": [{"type": "text", "text": big_parts}] }
    })
    .to_string();
    assert!(!extract_line(PdxStreamKind::Session, 50, 0, &long_assistant, &h.cfg).doc_drafts.is_empty());

    for (slice, flush) in [(&docs[..20], true), (&docs[20..35], true), (&docs[35..], false)] {
        h.meta.tx(|tx| { add_search_docs(tx, slice)?; Ok(()) }).unwrap();
        if flush {
            h.flush_hot(true).await;
        }
    }

    for (sid, seq, part, at_ms, proj, hidden, pub_proj, text) in &all_oracle_docs {
        oracle
            .execute(
                "INSERT INTO oracle_docs (sid, seq, part, at_ms, project, device, hidden, pub_proj, text)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'dev-1', ?6, ?7, ?8)",
                rusqlite::params![sid, seq, part, at_ms, proj, *hidden as i32, *pub_proj as i32, text],
            )
            .unwrap();
        let rowid = oracle.last_insert_rowid();
        oracle.execute("INSERT INTO oracle_fts (rowid, text) VALUES (?1, ?2)", rusqlite::params![rowid, text]).unwrap();
    }

    for (q_str, prefix, scope, proj_filter) in [
        ("alpha", false, ReadScope::Owner, None),
        ("数据库", false, ReadScope::Owner, None),
        ("test_wid", true, ReadScope::Owner, None),
        ("\"pinned the \"", true, ReadScope::Owner, None),
        ("cafe", false, ReadScope::Public, None),
        ("alpha", false, ReadScope::Public, Some("alpha-proj")),
        ("中文a", true, ReadScope::Agent, None),
    ] {
        let mut got_set: BTreeSet<(u32, u32, u16)> = BTreeSet::new();
        let mut cursor_str: Option<String> = None;
        loop {
            let page = h
                .search_entries(&SearchRequestParams {
                    q: Some(q_str),
                    prefix: Some(if prefix { "true" } else { "false" }),
                    project: proj_filter,
                    limit: Some(5),
                    cursor: cursor_str.as_deref(),
                    scope,
                    ..Default::default()
                })
                .await;
            for hit in &page.items {
                assert!(got_set.insert((hit.key.sid, hit.key.seq, hit.key.part)));
            }
            if page.next_cursor.is_none() {
                break;
            }
            cursor_str = page.next_cursor;
        }

        let parsed = parse_search_query(q_str, prefix).unwrap();
        let fts_match: String = parsed
            .clauses
            .iter()
            .map(|c| {
                let words = c
                    .tokens
                    .iter()
                    .map(|t| std::str::from_utf8(&t.term).unwrap().replace('"', "\"\""))
                    .collect::<Vec<_>>()
                    .join(" ");
                if c.tokens.last().is_some_and(|t| t.is_prefix) {
                    format!("\"{words}\" *")
                } else {
                    format!("\"{words}\"")
                }
            })
            .collect::<Vec<_>>()
            .join(" ");

        let mut sql = "SELECT d.sid, d.seq, d.part FROM oracle_fts f JOIN oracle_docs d ON d.rowid = f.rowid WHERE oracle_fts MATCH ?1".to_owned();
        if matches!(scope, ReadScope::Public) {
            sql.push_str(" AND d.hidden = 0 AND d.pub_proj = 1");
        }
        if proj_filter.is_some() {
            sql.push_str(" AND d.project = ?2");
        }
        let mut stmt = oracle.prepare(&sql).unwrap();
        let map_row = |r: &rusqlite::Row<'_>| Ok((r.get::<_, u32>(0)?, r.get::<_, u32>(1)?, r.get::<_, u16>(2)?));
        let expected_set: BTreeSet<_> = if let Some(p) = proj_filter {
            stmt.query_map(rusqlite::params![fts_match, p], map_row).unwrap().map(Result::unwrap).collect()
        } else {
            stmt.query_map(rusqlite::params![fts_match], map_row).unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(
            got_set, expected_set,
            "match-set parity failure for q={q_str:?} prefix={prefix} scope={scope:?} project={proj_filter:?}"
        );
    }
}

// ============================================================================
// Test 3: Layout invariance (hot vs flushed vs merged), .ppos 0-GET, early stop,
// and RELEVANCE_WINDOW = 20_000
// ============================================================================

async fn collect_layout_snapshot(
    h: &CoreHarness,
) -> (Vec<(u32, u32, u16, String)>, Vec<(u32, u32, u16, String)>, Vec<(String, i64)>) {
    let newest = h
        .search_entries(&SearchRequestParams { q: Some("alpha"), sort: Some("newest"), limit: Some(50), ..Default::default() })
        .await
        .items
        .into_iter()
        .map(|hit| (hit.key.sid, hit.key.seq, hit.key.part, hit.snippet))
        .collect();
    let rel = h
        .search_entries(&SearchRequestParams { q: Some("alpha"), sort: Some("relevance"), limit: Some(50), ..Default::default() })
        .await
        .items
        .into_iter()
        .map(|hit| (hit.key.sid, hit.key.seq, hit.key.part, hit.snippet))
        .collect();
    let grouped = h
        .search_sessions(&SearchRequestParams { q: Some("alpha"), sort: Some("relevance"), group: Some("session"), limit: Some(20), ..Default::default() })
        .await
        .items
        .into_iter()
        .map(|g| (g.session_id, g.matches))
        .collect();
    (newest, rel, grouped)
}

#[tokio::test]
async fn suite3_layout_invariance_ppos_zero_reads_early_stop_and_relevance_window() {
    let mut h = s3_harness();
    h.cfg.hot_scan_budget_bytes = 4 * 1024 * 1024;

    h.meta
        .tx(|tx| {
            for sid in 1..=4u32 {
                seed_session(tx, sid, &format!("s{sid}"), Some("p"), Some("Title"), None, 50_000, 20)?;
            }
            Ok(())
        })
        .unwrap();

    let (mut batch1, mut batch2) = (Vec::new(), Vec::new());
    for i in 0..16u32 {
        let sid = (i % 4) + 1;
        let text = match i % 3 {
            0 => "alpha alpha unique_x",
            1 => "alpha beta shared",
            _ => "alpha beta alpha delta",
        };
        batch1.push(make_search_doc(10_000 + i64::from(i) * 10, sid, i, 0, SearchKind::Assistant, Some(&format!("b1_{i}")), text));
        batch2.push(make_search_doc(100_000 + i64::from(i) * 10, sid, 100 + i, 0, SearchKind::Assistant, Some(&format!("b2_{i}")), text));
    }
    h.meta.tx(|tx| { add_search_docs(tx, &batch1)?; add_search_docs(tx, &batch2)?; Ok(()) }).unwrap();

    // Layout 1: Hot-only.
    let hot_snap = collect_layout_snapshot(&h).await;
    assert_eq!(hot_snap.0.len(), 32);

    // Flush into 2 separate splits.
    h.meta
        .tx(|tx| {
            catalog::delete_search_hot_upto(tx, 10_000)?;
            catalog::set_u64_setting(tx, catalog::SETTING_FLUSHED_HOT_SEQ, 0)?;
            add_search_docs(tx, &batch1)?;
            Ok(())
        })
        .unwrap();
    let seg1 = h.flush_hot(true).await.unwrap();
    h.meta.tx(|tx| { add_search_docs(tx, &batch2)?; Ok(()) }).unwrap();
    let seg2 = h.flush_hot(true).await.unwrap();

    // Layout 2: Multi-split flushed.
    let split_snap = collect_layout_snapshot(&h).await;
    assert_eq!(hot_snap, split_snap, "hot vs multi-split layout mismatch");

    // Check early-stop on sort=newest limit=5: seg1 (older) must have ZERO Range GETs & 0 .ppos reads!
    h.objs.clear_stats();
    let early_page = h
        .search_entries(&SearchRequestParams { q: Some("alpha"), sort: Some("newest"), limit: Some(5), ..Default::default() })
        .await;
    assert_eq!(early_page.items.len(), 5);
    assert!(early_page.next_cursor.is_some());
    assert!(
        h.objs.range_gets.lock().unwrap().iter().all(|(k, _, _)| !k.contains(&seg1.id)),
        "older split {} was read despite newest split {} satisfying cutoff!",
        seg1.id, seg2.id
    );
    assert!(h.objs.range_gets_ending(".ppos").is_empty(), "single-token query unexpectedly read .ppos");

    // Empty-intersection phrase -> 0 `.ppos` reads; hitting phrase -> >=1 `.ppos` read.
    h.objs.clear_stats();
    let ep = h.search_entries(&SearchRequestParams { q: Some("\"alpha nonexistentterm\""), limit: Some(10), ..Default::default() }).await;
    assert!(ep.items.is_empty());
    assert!(h.objs.range_gets_ending(".ppos").is_empty(), "empty-intersection phrase unexpectedly read .ppos");

    h.objs.clear_stats();
    let hp = h.search_entries(&SearchRequestParams { q: Some("\"alpha beta\""), limit: Some(10), ..Default::default() }).await;
    assert!(!hp.items.is_empty());
    assert!(!h.objs.range_gets_ending(".ppos").is_empty());

    // Layout 3: Merged single split.
    h.merge_segments(&[seg1.id, seg2.id]).await.unwrap().unwrap();
    assert_eq!(hot_snap, collect_layout_snapshot(&h).await, "hot vs merged layout mismatch");

    // Verify RELEVANCE_WINDOW = 20_000 truncates older matches even if they have higher TF!
    let mut h2 = CoreHarness::with_clock(2_000_000);
    h2.cfg.max_split_docs = 30_000;
    let mut big_docs = Vec::with_capacity(RELEVANCE_WINDOW + 5);
    big_docs.push(make_search_doc(1, 1, 0, 0, SearchKind::Assistant, Some("old_high_tf"), &"needle ".repeat(15)));
    for i in 1..=(RELEVANCE_WINDOW as u32 + 2) {
        big_docs.push(make_search_doc(1000 + i64::from(i), 1, i, 0, SearchKind::User, None, "needle filler"));
    }
    h2.meta
        .tx(|tx| {
            seed_session(tx, 1, "big", Some("p"), None, None, 100_000, 21_000)?;
            add_search_docs(tx, &big_docs)?;
            Ok(())
        })
        .unwrap();
    h2.flush_hot(true).await;
    let rel_page = h2
        .search_entries(&SearchRequestParams { q: Some("needle"), sort: Some("relevance"), limit: Some(10), ..Default::default() })
        .await;
    assert_eq!(rel_page.next_cursor, None, "sort=relevance must always return next_cursor: None");
    assert!(
        rel_page.items.iter().all(|hit| hit.key.seq > 2),
        "RELEVANCE_WINDOW must keep only the newest 20_000 live matches, saw seq <= 2"
    );
}

// ============================================================================
// Test 4: `group=session`, `R(pub)->C(priv)->G(pub)` `exclude=R`, & 400 validation
// ============================================================================

#[tokio::test]
async fn suite3_group_session_visibility_stopped_root_of_exclude_and_400_validation() {
    let h = s3_harness();
    h.meta
        .tx(|tx| {
            catalog::set_published_projects(
                tx,
                &["repo:https://github.com/org/pub".to_owned()].into_iter().collect(),
            )?;
            seed_session(tx, 1, "R", Some("pub"), Some("Root"), None, 10_000, 2)?;
            seed_session(tx, 2, "C", Some("priv"), Some("Child"), Some("R"), 20_000, 2)?;
            seed_session(tx, 3, "G", Some("pub"), Some("Grandchild"), Some("C"), 30_000, 5)?;
            let mut docs: Vec<_> = (0..5u32)
                .map(|seq| make_search_doc(30_000 + i64::from(seq), 3, seq, 0, SearchKind::Assistant, None, "visibility boundary token"))
                .collect();
            docs.push(make_search_doc(10_000, 1, 0, 0, SearchKind::User, None, "visibility boundary token"));
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();
    h.flush_hot(true).await;

    // Owner scope: R -> C -> G resolves root R, so `exclude=R` excludes BOTH R and G!
    let owner_groups = h
        .search_sessions(&SearchRequestParams { q: Some("visibility"), group: Some("session"), exclude: Some("R"), scope: ReadScope::Owner, ..Default::default() })
        .await;
    assert!(owner_groups.items.is_empty());

    // Public scope: C is private & hidden, so `root_of(G)` stops at G!
    let pub_groups = h
        .search_sessions(&SearchRequestParams { q: Some("visibility"), group: Some("session"), exclude: Some("R"), scope: ReadScope::Public, ..Default::default() })
        .await;
    assert_eq!(pub_groups.items.len(), 1);
    assert_eq!((pub_groups.items[0].session_id.as_str(), pub_groups.items[0].matches, pub_groups.items[0].hits.len()), ("G", 5, GROUP_HITS));

    // 400 validation errors:
    for bad in [
        SearchRequestParams { q: Some("a"), sort: Some("relevance"), cursor: Some("cur:AAAAAAAAAAAAAAAAAAAAAAAA"), ..Default::default() },
        SearchRequestParams { q: Some("a"), group: Some("session"), cursor: Some("cur:AAAAAAAAAAAAAAAAAAAAAAAA"), ..Default::default() },
        SearchRequestParams { q: Some("a"), group: Some("entry"), exclude: Some("R"), ..Default::default() },
        SearchRequestParams { q: Some("a"), cursor: Some("bad_cursor"), ..Default::default() },
    ] {
        let err = h.search(&bad).await.unwrap_err();
        assert_eq!(err.http_status(), 400, "expected 400 for {bad:?}, got {err:?}");
    }
}

// ============================================================================
// Test 5: Tombstone purge to 0 rows with 0 R2 reads, inclusive seq==0 / u32::MAX,
// 18h rewrite & 22h alert, flush_leases guard, & catalog_rev retry
// ============================================================================

#[tokio::test]
async fn suite3_tombstone_purge_to_zero_rows_with_zero_r2_reads_and_sla() {
    let h = CoreHarness::with_clock(100_000);
    h.meta
        .tx(|tx| {
            for sid in 1..=3u32 {
                seed_session(tx, sid, &format!("s{sid}"), Some("p"), None, None, 10_000, 5)?;
            }
            add_search_docs(
                tx,
                &[
                    make_search_doc(1000, 1, 0, 0, SearchKind::User, None, "keep_or_retract"),
                    make_search_doc(1001, 1, 1, 0, SearchKind::Assistant, None, "keep_or_retract"),
                    make_search_doc(1002, 2, 0, 0, SearchKind::User, None, "part_retract"),
                    make_search_doc(1003, 2, 0, 1, SearchKind::ToolResult, None, "part_retract"),
                    make_search_doc(1004, 3, 0, 0, SearchKind::User, None, "delete_session_target"),
                ],
            )?;
            Ok(())
        })
        .unwrap();
    let seg = h.flush_hot(true).await.unwrap();
    assert_eq!(seg.built_gen, 0);

    h.meta
        .tx(|tx| {
            retract_search(tx, Retraction::UpTo { sid: 1, seq: 0 }, 200_000)?;
            retract_search(tx, Retraction::Doc { sid: 2, seq: 0, part: 1 }, 200_000)?;
            retract_dream_upto(tx, 1, 0, 200_000)?;
            delete_session_tx(tx, &h.cfg, "default", "s3", 200_000)?;
            Ok(())
        })
        .unwrap();

    let s1_page = h.search_entries(&SearchRequestParams { q: Some("keep_or_retract"), ..Default::default() }).await;
    assert_eq!((s1_page.items.len(), s1_page.items[0].key.seq), (1, 1));
    let s2_page = h.search_entries(&SearchRequestParams { q: Some("part_retract"), ..Default::default() }).await;
    assert_eq!((s2_page.items.len(), s2_page.items[0].key.part), (1, 0));

    h.objs.clear_stats();
    assert_eq!(h.meta.tx(|tx| Ok(purge_eligible_tombstones(tx, 200_000)?)).unwrap(), 0);
    assert_eq!(h.objs.total_r2_reads(), 0);

    let at_18h = 200_000 + h.cfg.tombstone_rewrite_age_ms;
    assert_eq!(plan_tombstone_rewrites(&h.cfg, &h.meta, &h.objs, "default", at_18h).await.unwrap(), vec![seg.id.clone()]);
    assert_eq!(h.objs.total_r2_reads(), 0);

    let at_22h = 200_000 + h.cfg.tombstone_alert_age_ms;
    assert!(h.meta.read(|r| Ok(tombstone_gc_status(&h.cfg, r, at_22h)?)).unwrap().alert_over_22h);
    assert_eq!(h.objs.total_r2_reads(), 0);

    h.meta
        .tx(|tx| {
            assert!(catalog::try_acquire_flush_lease(tx, "blocker", 0, 0, 0, at_22h + 60_000, at_22h)?);
            Ok(())
        })
        .unwrap();
    h.clock.set(at_22h);
    let _ = h.merge_segments(&[seg.id]).await.unwrap();
    h.meta
        .read(|r| {
            assert!(!list_dead_upto(r)?.is_empty() || !list_dead_doc(r)?.is_empty());
            Ok(())
        })
        .unwrap();

    h.meta.tx(|tx| { catalog::delete_flush_lease(tx, "blocker")?; Ok(()) }).unwrap();
    h.objs.clear_stats();
    let purged = sweep_search_tombstones(&h.cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.ids, "default").await.unwrap();
    assert!(purged >= 3);
    assert_eq!(h.objs.total_r2_reads(), 0);
    h.meta
        .read(|r| {
            assert_eq!(list_dead_upto(r)?.len(), 0);
            assert_eq!(list_dead_doc(r)?.len(), 0);
            Ok(())
        })
        .unwrap();

    h.meta
        .tx(|tx| {
            seed_session(tx, 4, "s4", Some("gone-proj"), None, None, 10_000, 1)?;
            delete_project_by_key_tx(
                tx,
                &h.cfg,
                "default",
                "repo:https://github.com/org/gone-proj",
                at_22h,
            )?;
            let segs = list_index_segments(tx)?;
            assert!(segs.iter().all(|s| !roaring::RoaringBitmap::deserialize_from(&s.sid_bitmap[..]).unwrap().contains(4)));
            assert!(purge_eligible_tombstones(tx, at_22h)? >= 1);
            assert_eq!(list_dead_upto(tx)?.len(), 0);
            Ok(())
        })
        .unwrap();
}

// ============================================================================
// Test 6: All-caller `.pdc` sibling-scope scrubbing (`rules_ver < RULES_VERSION`),
// drop/backfill, and `MAX_PDC_FETCHES` `503`
// ============================================================================

#[tokio::test]
async fn suite3_stale_rules_ver_pdc_sibling_scope_scrubbing_and_503() {
    let mut h = s3_harness();
    let secret = format!("pko_{}", "0123456789abcdef0123456789abcdef0123456789A");
    let secret_query_tok = format!("pko_{}", "matchsecret00000000000000000000000000000000");

    h.meta
        .tx(|tx| {
            catalog::set_published_projects(
                tx,
                &["repo:https://github.com/org/p".to_owned()].into_iter().collect(),
            )?;
            seed_session(tx, 1, "s1", Some("p"), Some("Title"), None, 20_000, 10)?;
            let mut docs = vec![
                stale_doc(20_000, 1, 1, 0, SearchKind::ToolCall, Some("e1"), &format!("part0 prefix {secret} matchme")),
                stale_doc(20_000, 1, 1, 1, SearchKind::Assistant, Some("e1"), &format!("part1 {secret} surviving_term")),
                stale_doc(25_000, 1, 5, 0, SearchKind::User, Some("e5"), "clean hit visible_marker"),
            ];
            let padded = format!("{} {secret}", "x ".repeat((SearchKind::ToolCall.cap() / 2).saturating_sub(40)));
            for seq in 10..16u32 {
                docs.push(stale_doc(30_000 + i64::from(seq), 1, seq, 0, SearchKind::ToolCall, Some(&format!("e{seq}")), &format!("{padded} {secret_query_tok}")));
            }
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();
    h.flush_hot(true).await;

    for scope in [ReadScope::Owner, ReadScope::Public, ReadScope::Agent] {
        let page = h.search_entries(&SearchRequestParams { q: Some("surviving_term"), scope, ..Default::default() }).await;
        assert_eq!(page.items.len(), 1);
        assert!(!page.items[0].snippet.contains("pko_"), "leaked secret in {scope:?}: {}", page.items[0].snippet);
    }

    let zp = h.search_entries(&SearchRequestParams { q: Some(&secret_query_tok), limit: Some(2), ..Default::default() }).await;
    assert!(zp.items.is_empty());

    h.cfg.max_pdc_fetches = 3;
    let err = h.search(&SearchRequestParams { q: Some(&secret_query_tok), limit: Some(2), ..Default::default() }).await.unwrap_err();
    assert_eq!(err.http_status(), 503);
}

// ============================================================================
// Test 7: `memory/search` unit & SQLite FTS5 parity (`<= 1,400` notes)
// ============================================================================

#[test]
fn suite3_memory_search_bm25_and_sqlite_fts5_parity() {
    let conn = Connection::open_in_memory().unwrap();
    register_pika_cjk(&conn).unwrap();
    conn.execute_batch(
        "CREATE VIRTUAL TABLE mem_fts USING fts5(
            id UNINDEXED, title, hook, body,
            tokenize = 'pika_cjk remove_diacritics 2 categories ''L* N* Co So'''
        );",
    )
    .unwrap();

    let mut notes = Vec::new();
    let mut push_note = |id: String, cat: &str, tier: &str, prov: &str, title: String, hook: String, body: String, ts: i64| {
        conn.execute("INSERT INTO mem_fts (id, title, hook, body) VALUES (?1, ?2, ?3, ?4)", rusqlite::params![id, title, hook, body]).unwrap();
        notes.push(MemoryNote {
            id, scope: MemoryScope::user(), category: cat.into(), tier: tier.into(),
            title, hook, body, provenance: prov.into(), sources: Vec::new(), revision: 1,
            created_at: ts, updated_at: ts, deleted_at: None, device_id: None, session_id: None, last_used_at: None,
        });
    };
    for (id, title, hook, body, ts) in [
        ("m1", "Alpha Compiler Bug", "when building release", "cargo test fails in optimizer", 1000),
        ("m2", "Database Pool Tuning", "sqlite wal settings", "alpha connection pool limit", 2000),
        ("m3", "数据库分片策略", "缓存一致性", "读写分离方案 alpha", 3000),
        ("m4", "CamelCaseFooBar", "special token note", "contains SpecialCamelCaseSubstring inside", 4000),
    ] {
        push_note(id.into(), "reference", "pinned", "manual", title.into(), hook.into(), body.into(), ts);
    }
    for i in 0..1350 {
        push_note(format!("z_bg_{i:04}"), "project", "archival", "dream", format!("Background note {i}"), "routine checkpoint".into(), format!("filler note index {i}"), 5000 + i64::from(i));
    }

    for (q, fts_q) in [
        ("alpha optimizer", "\"alpha\" \"optimizer\""),
        ("alpha zzznonexistent", "\"alpha\" OR \"zzznonexistent\""),
    ] {
        let res = search_memory_in_ram(vec![MemoryScope::user()], notes.clone(), &MemorySearchQuery { q, ..Default::default() }).unwrap();
        assert_eq!(res.mode, "lexical");
        let sqlite_ids: Vec<String> = conn
            .prepare(&format!("SELECT id FROM mem_fts WHERE mem_fts MATCH '{fts_q}' ORDER BY bm25(mem_fts, 1.0, 1.0, 1.0) ASC, id ASC"))
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(res.notes.iter().map(|n| n.id.clone()).collect::<Vec<_>>(), sqlite_ids);
    }

    let sub_res = search_memory_in_ram(vec![MemoryScope::user()], notes, &MemorySearchQuery { q: "camelcasesub", ..Default::default() }).unwrap();
    assert_eq!(sub_res.mode, "substring");
    assert_eq!(sub_res.notes.len(), 1);
    assert_eq!(sub_res.notes[0].id, "m4");

    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    assert!(meta.read(|r| Ok(load_memory_search_inputs(r, None, None)?)).unwrap().1.is_empty());
    let bad_limit = meta
        .read(|r| Ok(search_memory(r, &MemorySearchQuery { q: "x", limit: Some(0), ..Default::default() })))
        .unwrap()
        .unwrap_err();
    assert_eq!(bad_limit.http_status(), 400);
}

// ============================================================================
// Test 8 (Regression): Hot stale-`rules_ver` sibling-scope scrub across cur: cursor
// ============================================================================

#[tokio::test]
async fn suite3_hot_stale_rules_ver_cursor_sibling_scope_no_leak() {
    let h = s3_harness();
    let secret = "HOTSECRETVALUE999";

    h.meta
        .tx(|tx| {
            catalog::set_published_projects(
                tx,
                &["repo:https://github.com/org/p".to_owned()].into_iter().collect(),
            )?;
            seed_session(tx, 1, "s1", Some("p"), Some("Hot Cursor"), None, 90_000, 10)?;
            add_search_docs(
                tx,
                &[
                    stale_doc(90_000, 1, 9, 0, SearchKind::Assistant, Some("e9"), &format!("hot_cursor_probe {secret}")),
                    stale_doc(90_000, 1, 9, 1, SearchKind::ToolCall, Some("e9"), &format!("hot_cursor_probe\napi_key: {secret}")),
                    make_search_doc(80_000, 1, 8, 0, SearchKind::User, Some("e8"), "hot_cursor_probe clean_tail"),
                ],
            )?;
            Ok(())
        })
        .unwrap();

    for scope in [ReadScope::Owner, ReadScope::Public, ReadScope::Agent] {
        let page1 = h.search_entries(&SearchRequestParams { q: Some("hot_cursor_probe"), limit: Some(1), scope, ..Default::default() }).await;
        assert_eq!((page1.items.len(), page1.items[0].key.seq, page1.items[0].key.part), (1, 9, 1));
        assert!(!page1.items[0].snippet.contains(secret), "page 1 leaked raw secret in {scope:?}: {}", page1.items[0].snippet);
        let c1 = page1.next_cursor.expect("expected next_cursor after part=1");

        let page2 = h.search_entries(&SearchRequestParams { q: Some("hot_cursor_probe"), limit: Some(1), cursor: Some(&c1), scope, ..Default::default() }).await;
        assert_eq!((page2.items.len(), page2.items[0].key.seq, page2.items[0].key.part), (1, 9, 0));
        assert!(!page2.items[0].snippet.contains(secret), "page 2 leaked sibling echo in {scope:?}: {}", page2.items[0].snippet);
        assert!(page2.items[0].snippet.contains("[REDACTED"), "expected [REDACTED...] marker in page 2 snippet for {scope:?}");

        for cur in [None, Some(c1.as_str())] {
            let sp = h.search_entries(&SearchRequestParams { q: Some(secret), limit: Some(1), cursor: cur, scope, ..Default::default() }).await;
            assert!(sp.items.is_empty(), "stale hot secret matched in {scope:?} (cursor={cur:?}): {:?}", sp.items);
        }
    }
}

// ============================================================================
// Test 9 (Regression): Tombstone rewrite > 20% ratio (skewed, partial, combined)
// ============================================================================

#[tokio::test]
async fn suite3_tombstone_rewrite_ratio_skewed_partial_and_combined() {
    let now_ms = 200_000;

    // 1. Skewed split: sid=1 has 80 docs, sids 2..=10 have 1 doc each (80/89 = 89.9% > 20%).
    {
        let h = CoreHarness::with_clock(100_000);
        h.meta
            .tx(|tx| {
                let mut docs: Vec<_> = (0..80u32)
                    .map(|seq| make_search_doc(10_000 + i64::from(seq), 1, seq, 0, SearchKind::Assistant, None, &format!("skewed dominant doc {seq}")))
                    .collect();
                seed_session(tx, 1, "s1", Some("p"), None, None, 20_000, 80)?;
                for sid in 2..=10u32 {
                    seed_session(tx, sid, &format!("s{sid}"), Some("p"), None, None, 20_000, 1)?;
                    docs.push(make_search_doc(20_000 + i64::from(sid), sid, 0, 0, SearchKind::User, None, &format!("minority sid {sid}")));
                }
                add_search_docs(tx, &docs)?;
                Ok(())
            })
            .unwrap();
        let seg = h.flush_hot(true).await.unwrap();
        assert_eq!(seg.docs, 89);
        h.meta.tx(|tx| { delete_session_tx(tx, &h.cfg, "default", "s1", now_ms)?; Ok(()) }).unwrap();
        assert_eq!(plan_tombstone_rewrites(&h.cfg, &h.meta, &h.objs, "default", now_ms).await.unwrap(), vec![seg.id]);
    }

    // 2. Non-spurious partial dream retraction + combined dead_upto & dead_doc without double-counting.
    {
        let h = CoreHarness::with_clock(100_000);
        h.meta
            .tx(|tx| {
                seed_session(tx, 1, "s1", Some("p"), None, None, 20_000, 100)?;
                let docs: Vec<_> = (0..100u32)
                    .map(|seq| make_search_doc(10_000 + i64::from(seq), 1, seq, 0, SearchKind::Assistant, None, &format!("dream partial doc {seq}")))
                    .collect();
                add_search_docs(tx, &docs)?;
                Ok(())
            })
            .unwrap();
        let seg = h.flush_hot(true).await.unwrap();
        assert_eq!(seg.docs, 100);

        h.meta.tx(|tx| { retract_dream_upto(tx, 1, 0, now_ms)?; Ok(()) }).unwrap();
        assert!(plan_tombstone_rewrites(&h.cfg, &h.meta, &h.objs, "default", now_ms).await.unwrap().is_empty());

        h.meta
            .tx(|tx| {
                retract_dream_upto(tx, 1, 19, now_ms)?;
                retract_search(tx, Retraction::Doc { sid: 1, seq: 5, part: 0 }, now_ms)?;
                Ok(())
            })
            .unwrap();
        assert!(plan_tombstone_rewrites(&h.cfg, &h.meta, &h.objs, "default", now_ms).await.unwrap().is_empty());

        h.meta.tx(|tx| { retract_search(tx, Retraction::Doc { sid: 1, seq: 50, part: 0 }, now_ms)?; Ok(()) }).unwrap();
        assert_eq!(plan_tombstone_rewrites(&h.cfg, &h.meta, &h.objs, "default", now_ms).await.unwrap(), vec![seg.id]);
    }

    // 3. Zero-R2-read checks: unrelated or clean splits & sole-sid full delete make 0 R2 reads.
    {
        let h = CoreHarness::with_clock(100_000);
        h.meta
            .tx(|tx| {
                seed_session(tx, 1, "s1", Some("p"), None, None, 10_000, 10)?;
                seed_session(tx, 2, "s2", Some("p"), None, None, 20_000, 10)?;
                let d1: Vec<_> = (0..10u32).map(|seq| make_search_doc(10_000 + i64::from(seq), 1, seq, 0, SearchKind::User, None, &format!("s1 doc {seq}"))).collect();
                add_search_docs(tx, &d1)?;
                Ok(())
            })
            .unwrap();
        let seg1 = h.flush_hot(true).await.unwrap();
        h.meta
            .tx(|tx| {
                let d2: Vec<_> = (0..10u32).map(|seq| make_search_doc(20_000 + i64::from(seq), 2, seq, 0, SearchKind::User, None, &format!("s2 doc {seq}"))).collect();
                add_search_docs(tx, &d2)?;
                Ok(())
            })
            .unwrap();
        let _seg2 = h.flush_hot(true).await.unwrap();

        h.meta.tx(|tx| { retract_dream_upto(tx, 3, 5, now_ms)?; Ok(()) }).unwrap();
        h.objs.clear_stats();
        assert!(plan_tombstone_rewrites(&h.cfg, &h.meta, &h.objs, "default", now_ms).await.unwrap().is_empty());
        assert_eq!(h.objs.total_r2_reads(), 0);

        h.meta.tx(|tx| { delete_session_tx(tx, &h.cfg, "default", "s1", now_ms)?; Ok(()) }).unwrap();
        h.objs.clear_stats();
        let status = h.meta.read(|r| Ok(tombstone_gc_status(&h.cfg, r, now_ms)?)).unwrap();
        assert_eq!(h.objs.total_r2_reads(), 0);
        assert_eq!(status.rewrite_needed_ids, vec![seg1.id.clone()]);
        assert_eq!(plan_tombstone_rewrites(&h.cfg, &h.meta, &h.objs, "default", now_ms).await.unwrap(), vec![seg1.id]);
        assert_eq!(h.objs.total_r2_reads(), 0);
    }
}

// ============================================================================
// Test 10 (Regression): `sort=relevance` never returns `next_cursor` &
// missing/corrupt `.pix`/`.ppos`/`.pdc` objects return `503 ServiceUnavailable`
// ============================================================================

#[tokio::test]
async fn suite3_sort_relevance_never_returns_cursor() {
    let h = s3_harness();
    h.meta
        .tx(|tx| {
            seed_session(tx, 1, "s1", Some("p"), Some("Rel Cursor"), None, 50_000, 30)?;
            let docs: Vec<_> = (0..30u32)
                .map(|seq| {
                    let text = if seq == 15 { "rel_cursor_tok rel_cursor_tok rel_cursor_tok".into() } else { format!("rel_cursor_tok filler_{seq}") };
                    make_search_doc(10_000 + i64::from(seq), 1, seq, 0, SearchKind::User, Some(&format!("e{seq}")), &text)
                })
                .collect();
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();

    for flush in [false, true] {
        if flush {
            h.flush_hot(true).await;
        }
        let page = h.search_entries(&SearchRequestParams { q: Some("rel_cursor_tok"), sort: Some("relevance"), limit: Some(5), ..Default::default() }).await;
        assert_eq!((page.items.len(), page.items[0].key.seq, page.next_cursor), (5, 15, None));
    }
}

#[tokio::test]
async fn suite3_missing_and_corrupt_index_objects_return_503() {
    let h = s3_harness();
    h.meta
        .tx(|tx| {
            seed_session(tx, 1, "s1", Some("p"), Some("Fault Split"), None, 50_000, 2)?;
            add_search_docs(
                tx,
                &[
                    make_search_doc(10_000, 1, 0, 0, SearchKind::User, Some("e0"), "alpha_fault_probe alpha beta"),
                    stale_doc(10_001, 1, 1, 0, SearchKind::Assistant, Some("e1"), "beta_stale_probe gamma"),
                ],
            )?;
            Ok(())
        })
        .unwrap();

    let seg = h.flush_hot(true).await.unwrap();
    let (pix_key, ppos_key, pdc_key) = index_triplet_keys("default", &seg.id);
    let (orig_pix, orig_ppos, orig_pdc) = (h.objs.get_clone(&pix_key), h.objs.get_clone(&ppos_key), h.objs.get_clone(&pdc_key));

    for (key, orig, bad, checks) in [
        (&pdc_key, &orig_pdc, Some(b"corrupt_pdc".as_slice()), vec![("alpha_fault_probe", Some("newest")), ("beta_stale_probe", Some("relevance"))]),
        (&pdc_key, &orig_pdc, None, vec![("alpha_fault_probe", Some("newest")), ("beta_stale_probe", Some("relevance"))]),
        (&ppos_key, &orig_ppos, None, vec![("\"alpha beta\"", None)]),
        (&pix_key, &orig_pix, Some(b"corrupt_pix_bytes".as_slice()), vec![("alpha_fault_probe", Some("newest")), ("alpha_fault_probe", Some("relevance"))]),
        (&pix_key, &orig_pix, None, vec![("alpha_fault_probe", Some("newest")), ("alpha_fault_probe", Some("relevance"))]),
    ] {
        match bad {
            Some(bytes) => h.objs.insert(key.clone(), bytes.to_vec()),
            None => { h.objs.map.lock().unwrap().remove(key); }
        }
        for (q, sort) in checks {
            let err = h.search(&SearchRequestParams { q: Some(q), sort, ..Default::default() }).await.unwrap_err();
            assert_eq!(err.http_status(), 503, "expected 503 for key={key} q={q} sort={sort:?}, got {err:?}");
        }
        h.objs.insert(key.clone(), orig.clone());
    }

    let ok = h.search_entries(&SearchRequestParams { q: Some("alpha_fault_probe"), ..Default::default() }).await;
    assert_eq!(ok.items.len(), 1);
}

#[tokio::test]
async fn suite3_phrase_ppos_block_caching_and_newest_early_stop() {
    let h = s3_harness();
    h.meta
        .tx(|tx| {
            seed_session(tx, 1, "s1", Some("p"), Some("Title"), None, 50_000, 300)?;
            let docs: Vec<_> = (0..300u32)
                .map(|seq| make_search_doc(10_000 + i64::from(seq), 1, seq, 0, SearchKind::Assistant, Some(&format!("e{seq}")), &format!("doc {seq} alpha beta gamma")))
                .collect();
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();
    h.flush_hot(true).await;

    h.objs.clear_stats();
    let rel_page = h.search_entries(&SearchRequestParams { q: Some("\"alpha beta\""), sort: Some("relevance"), limit: Some(50), ..Default::default() }).await;
    assert_eq!(rel_page.items.len(), 50);
    assert!(h.objs.range_gets_ending(".ppos").len() <= 6);
    assert!(h.objs.range_gets_ending(".pix").len() <= 8);

    h.objs.clear_stats();
    let newest_page = h.search_entries(&SearchRequestParams { q: Some("\"alpha beta\""), sort: Some("newest"), limit: Some(5), ..Default::default() }).await;
    assert_eq!((newest_page.items.len(), newest_page.items[0].key.seq), (5, 299));
    assert_eq!(h.objs.range_gets_ending(".ppos").len(), 2);
}

#[tokio::test]
async fn suite3_merge_buffered_sequential_reader_and_search_parity() {
    let h = s3_harness();
    let mut seg_ids = Vec::new();
    for split_i in 0..3u32 {
        let sid = split_i + 1;
        h.meta
            .tx(|tx| {
                seed_session(tx, sid, &format!("s{sid}"), Some("p"), Some("Title"), None, 50_000, 150)?;
                let docs: Vec<_> = (0..150u32)
                    .map(|seq| make_search_doc(10_000 + i64::from(split_i) * 1_000 + i64::from(seq), sid, seq, 0, SearchKind::User, Some(&format!("e{sid}-{seq}")), &format!("mergeword_{seq} shared_phrase alpha_tok")))
                    .collect();
                add_search_docs(tx, &docs)?;
                Ok(())
            })
            .unwrap();
        seg_ids.push(h.flush_hot(true).await.unwrap().id);
    }

    h.objs.clear_stats();
    let merged = h.merge_segments(&seg_ids).await.unwrap().unwrap();
    assert_eq!(merged.docs, 450);
    assert!(h.objs.range_gets_ending(".ppos").len() <= 6);
    assert!(h.objs.range_gets_ending(".pix").len() <= 15);

    let page = h.search_entries(&SearchRequestParams { q: Some("\"shared_phrase alpha_tok\""), sort: Some("newest"), limit: Some(10), ..Default::default() }).await;
    assert_eq!((page.items.len(), page.items[0].key.seq), (10, 149));
}

#[tokio::test]
async fn suite3_adversarial_corrupt_pix_pdc_prefix_and_skip_bounds_never_panic() {
    use pika_core::search_index::codec::{
        FOOTER_TAIL_READ_BYTES, PDC_MAGIC, PDC_TRAILER_LEN, PdcReader, TermMetaSSTable,
        decode_all_postings,
    };
    use tantivy_sstable::Dictionary;

    let h = s3_harness();
    h.meta
        .tx(|tx| {
            seed_session(tx, 1, "s1", Some("p"), Some("Adversarial"), None, 50_000, 140)?;
            let docs: Vec<_> = (0..140u32)
                .map(|seq| {
                    let text = if seq == 0 { "alpha alps phrasefoo phrasebar".into() } else { format!("alpha phrasefoo phrasebar filler_{seq}") };
                    make_search_doc(10_000 + i64::from(seq), 1, seq, 0, SearchKind::User, Some(&format!("e{seq}")), &text)
                })
                .collect();
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();

    let seg = h.flush_hot(true).await.unwrap();
    let (pix_key, _ppos_key, pdc_key) = index_triplet_keys("default", &seg.id);
    let orig_pix = h.objs.get_clone(&pix_key);
    let orig_pdc = h.objs.get_clone(&pdc_key);

    // G1.1: Corrupt .pix dict offsets -> Err / 503, 0 panics
    h.objs.insert("bad_pix_a.pix", patch_pix_footer(&orig_pix, |f| f.dict_index_rel_off = f.dict_len + 10));
    assert_eq!(pika_core::CoreError::from(PixReader::open(&h.objs, "bad_pix_a.pix").await.err().unwrap()).http_status(), 400);

    let mut padded_pix = vec![0u8; FOOTER_TAIL_READ_BYTES + 4096];
    let tail_copy_start = padded_pix.len() - orig_pix.len();
    padded_pix[tail_copy_start..].copy_from_slice(&orig_pix);
    let pix_g11_b = {
        let size = orig_pix.len();
        let footer_start = u64::from_le_bytes(orig_pix[size - PIX_TRAILER_LEN..size - PIX_TRAILER_LEN + 8].try_into().unwrap()) as usize;
        let mut footer = PixFooter::decode(&orig_pix[footer_start..size - PIX_TRAILER_LEN]).unwrap();
        footer.dict_start = 100;
        footer.dict_index_rel_off = 200;
        footer.dict_len = (padded_pix.len() as u64) + 5_000;
        let abs_fs = tail_copy_start + footer_start;
        let mut out = padded_pix[..abs_fs].to_vec();
        out.extend_from_slice(&footer.encode_with_trailer().unwrap());
        out.extend_from_slice(&(abs_fs as u64).to_le_bytes());
        out.extend_from_slice(&PIX_VERSION.to_le_bytes());
        out.extend_from_slice(&orig_pix[size - 4..]);
        out
    };
    h.objs.insert("bad_pix_b.pix", pix_g11_b);
    assert_eq!(pika_core::CoreError::from(PixReader::open(&h.objs, "bad_pix_b.pix").await.err().unwrap()).http_status(), 400);

    h.objs.insert(pix_key.clone(), patch_pix_footer(&orig_pix, |f| { f.dict_start = u64::MAX - 4; f.dict_index_rel_off = 100; f.dict_len = 200; }));
    assert_eq!(pika_core::CoreError::from(PixReader::open(&h.objs, &pix_key).await.err().unwrap()).http_status(), 400);
    assert_eq!(h.search(&SearchRequestParams { q: Some("alpha"), ..Default::default() }).await.unwrap_err().http_status(), 503);
    h.objs.insert(pix_key.clone(), orig_pix.clone());

    // G1.2: Corrupt .pdc frame_offsets (non-monotonic, out-of-bounds, u32::MAX frame_count)
    let pdc_tr = &orig_pdc[orig_pdc.len() - PDC_TRAILER_LEN..];
    let pdc_fs = u64::from_le_bytes(pdc_tr[0..8].try_into().unwrap()) as usize;
    assert!(u32::from_le_bytes(pdc_tr[8..12].try_into().unwrap()) >= 1);

    let make_bad_pdc = |off0: u64, off1: u64| {
        let mut out = orig_pdc[..pdc_fs].to_vec();
        let fs = out.len() as u64;
        for w in [off0, off1, fs] {
            out.extend_from_slice(&w.to_le_bytes());
        }
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&PDC_MAGIC);
        out
    };
    h.objs.insert("bad_pdc_nonmono.pdc", make_bad_pdc(37, 10));
    assert_eq!(pika_core::CoreError::from(PdcReader::open(&h.objs, "bad_pdc_nonmono.pdc").await.err().unwrap()).http_status(), 400);

    h.objs.insert(pdc_key.clone(), make_bad_pdc(0, pdc_fs as u64 + 5000));
    assert_eq!(pika_core::CoreError::from(PdcReader::open(&h.objs, &pdc_key).await.err().unwrap()).http_status(), 400);
    assert_eq!(h.search(&SearchRequestParams { q: Some("alpha"), ..Default::default() }).await.unwrap_err().http_status(), 503);

    let mut bad_pdc_u32max = vec![0u8; 32];
    let len_m16 = (bad_pdc_u32max.len() - PDC_TRAILER_LEN) as u64;
    bad_pdc_u32max[16..24].copy_from_slice(&len_m16.to_le_bytes());
    bad_pdc_u32max[24..28].copy_from_slice(&u32::MAX.to_le_bytes());
    bad_pdc_u32max[28..32].copy_from_slice(&PDC_MAGIC);
    h.objs.insert("bad_pdc_u32max.pdc", bad_pdc_u32max);
    assert_eq!(pika_core::CoreError::from(PdcReader::open(&h.objs, "bad_pdc_u32max.pdc").await.err().unwrap()).http_status(), 400);
    h.objs.insert(pdc_key, orig_pdc);

    // G1.3: Disordered / non-contiguous / out-of-bounds prefix TermMeta.post_range
    let reader = PixReader::open(&h.objs, &pix_key).await.unwrap();
    let tm_alpha = reader.lookup_term(&h.objs, b"alpha").await.unwrap().unwrap();
    let tm_alps = reader.lookup_term(&h.objs, b"alps").await.unwrap().unwrap();
    let tm_pfoo = reader.lookup_term(&h.objs, b"phrasefoo").await.unwrap().unwrap();
    let tm_pbar = reader.lookup_term(&h.objs, b"phrasebar").await.unwrap().unwrap();

    let mut empty_after = tm_alps.clone();
    empty_after.post_range = tm_alps.post_range.start..tm_alps.post_range.start;
    let swapped_pix = rebuild_pix(&orig_pix, &reader, &h.objs, &[(b"alpha".to_vec(), tm_alps.clone()), (b"alps".to_vec(), empty_after)]).await;
    h.objs.insert(pix_key.clone(), swapped_pix);
    assert_eq!(h.search(&SearchRequestParams { q: Some("alp"), prefix: Some("true"), ..Default::default() }).await.unwrap_err().http_status(), 503);

    let gap_pix = rebuild_pix(&orig_pix, &reader, &h.objs, &[(b"alpha".to_vec(), tm_alpha.clone()), (b"alps".to_vec(), tm_alps.clone())]).await;
    h.objs.insert(pix_key.clone(), gap_pix);
    assert!(!h.search_entries(&SearchRequestParams { q: Some("alp"), prefix: Some("true"), ..Default::default() }).await.items.is_empty());

    let mut bad_tm = tm_alpha.clone();
    bad_tm.post_range = bad_tm.post_range.start..(reader.footer.post_end + 500);
    let oob_pix = rebuild_pix(&orig_pix, &reader, &h.objs, &[(b"alpha".to_vec(), bad_tm), (b"alps".to_vec(), tm_alps)]).await;
    h.objs.insert(pix_key.clone(), oob_pix);
    assert_eq!(h.search(&SearchRequestParams { q: Some("alp"), prefix: Some("true"), ..Default::default() }).await.unwrap_err().http_status(), 503);
    h.objs.insert(pix_key.clone(), orig_pix.clone());

    // G1.4: u32::MAX skip last_ord & corrupt ppos_block_rel_off -> Err / 503
    let mut raw_pfoo = orig_pix[tm_pfoo.post_range.start as usize..tm_pfoo.post_range.end as usize].to_vec();
    assert!(u32::from_le_bytes(raw_pfoo[0..4].try_into().unwrap()) >= 2, "need >= 2 blocks to test skip[0].last_ord");
    raw_pfoo[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
    assert_eq!(pika_core::CoreError::from(decode_all_postings(&raw_pfoo).err().unwrap()).http_status(), 400);

    for (offset, bytes) in [
        (tm_pfoo.post_range.start as usize + 4, u32::MAX.to_le_bytes().as_slice()),
        (tm_pfoo.post_range.start as usize + 12, &(u64::MAX - 10).to_le_bytes()[..]),
    ] {
        let mut patched = orig_pix.clone();
        patched[offset..offset + bytes.len()].copy_from_slice(bytes);
        h.objs.insert(pix_key.clone(), patched);
        assert_eq!(h.search(&SearchRequestParams { q: Some("\"phrasefoo phrasebar\""), ..Default::default() }).await.unwrap_err().http_status(), 503);
    }

    let _ = (tm_pbar, Dictionary::<TermMetaSSTable>::builder(Vec::new()));
    h.objs.insert(pix_key, orig_pix);
}

#[tokio::test]
async fn suite3_adversarial_ppos_pdc_and_dict_cursor_bounds() {
    use pika_core::search_index::ValidatedPdcReader;
    use pika_core::search_index::codec::{DictStreamCursor, decode_ppos_block, decode_ppos_doc};

    // Gap 1a & 1b
    assert_eq!(pika_core::CoreError::from(decode_ppos_doc(&[0], 0, u32::MAX).unwrap_err()).http_status(), 400);
    assert_eq!(pika_core::CoreError::from(decode_ppos_doc(&[0], 0, 2).unwrap_err()).http_status(), 400);
    assert_eq!(pika_core::CoreError::from(decode_ppos_block(&[0], &[10_000_000]).unwrap_err()).http_status(), 400);
    assert_eq!(pika_core::CoreError::from(decode_ppos_block(&[0], &vec![1; 1_000]).unwrap_err()).http_status(), 400);
    assert_eq!(decode_ppos_doc(&[0], 0, 1).unwrap(), vec![0]);
    if usize::BITS > 32 {
        assert_eq!(pika_core::CoreError::from(decode_ppos_doc(&[0], (u32::MAX as usize) + 1, 1).unwrap_err()).http_status(), 400);
    }

    // Gap 1c: Legitimate repeated term at positions [0, 1]
    let h = s3_harness();
    h.meta
        .tx(|tx| {
            seed_session(tx, 1, "s-repeat", Some("p"), Some("Repeat"), None, 50_000, 1)?;
            add_search_docs(tx, &[make_search_doc(10_000, 1, 0, 0, SearchKind::User, Some("e0"), "alpha alpha")])?;
            Ok(())
        })
        .unwrap();
    h.flush_hot(true).await.unwrap();
    assert_eq!(h.search_entries(&SearchRequestParams { q: Some("\"alpha alpha\""), ..Default::default() }).await.items.len(), 1);

    // Gap 1d & 1e
    let compressed = h.codec.compress(&[1u8, 0, 0, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF], 3).unwrap();
    assert_eq!(ValidatedPdcReader::decode_frame(&h.codec, &compressed).unwrap_err().http_status(), 400);
    assert_eq!(pika_core::CoreError::from(DictStreamCursor::new("k.pix".into(), u64::MAX, 1).err().unwrap()).http_status(), 400);
}

#[tokio::test]
async fn suite3_adversarial_merge_index_segments_corrupt_inputs_never_panic_or_oom() {
    use pika_core::search_index::codec::TermPostingWriter;

    let h = s3_harness();
    h.meta
        .tx(|tx| {
            seed_session(tx, 1, "s1", Some("p"), Some("M1"), None, 50_000, 140)?;
            let docs: Vec<_> = (0..140u32)
                .map(|seq| make_search_doc(10_000 + i64::from(seq), 1, seq, 0, SearchKind::User, Some(&format!("e1_{seq}")), &format!("alpha seg1_{seq}")))
                .collect();
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();
    let seg1 = h.flush_hot(true).await.unwrap();

    h.meta
        .tx(|tx| {
            seed_session(tx, 2, "s2", Some("p"), Some("M2"), None, 60_000, 2)?;
            add_search_docs(
                tx,
                &[
                    make_search_doc(20_000, 2, 0, 0, SearchKind::User, Some("e2_0"), "alpha beta seg2"),
                    make_search_doc(20_001, 2, 1, 0, SearchKind::User, Some("e2_1"), "alpha gamma seg2"),
                ],
            )?;
            Ok(())
        })
        .unwrap();
    let seg2 = h.flush_hot(true).await.unwrap();

    let (pix1_key, ppos1_key, _) = index_triplet_keys("default", &seg1.id);
    let orig_pix1 = h.objs.get_clone(&pix1_key);
    let orig_ppos1 = h.objs.get_clone(&ppos1_key);
    let seg1_reader = PixReader::open(&h.objs, &pix1_key).await.unwrap();
    let tm_alpha = seg1_reader.lookup_term(&h.objs, b"alpha").await.unwrap().unwrap();
    assert_eq!(tm_alpha.df, 140);
    let seg_ids = vec![seg1.id.clone(), seg2.id.clone()];

    // (a)-(d) corrupt `.pix` header/skip-table cases
    let patch_bytes = |off: usize, bytes: &[u8]| {
        let mut p = orig_pix1.clone();
        p[off..off + bytes.len()].copy_from_slice(bytes);
        p
    };
    let post_start = tm_alpha.post_range.start as usize;
    for bad_pix in [
        patch_pix_footer(&orig_pix1, |f| f.doc_count = u32::MAX),
        patch_bytes(post_start + 8, &(u32::MAX - 5).to_le_bytes()),
        patch_bytes(post_start + 4, &u32::MAX.to_le_bytes()),
        patch_bytes(post_start + 12, &(u64::MAX - 5).to_le_bytes()),
    ] {
        h.objs.insert(pix1_key.clone(), bad_pix);
        assert_eq!(h.merge_segments(&seg_ids).await.err().unwrap().http_status(), 400);
    }

    // (e) old_ord >= doc_count (local_ord = 200 while doc_count = 140)
    let mut oob_ord_pix = orig_pix1[..seg1_reader.footer.post_end as usize].to_vec();
    let mut oob_ord_ppos = orig_ppos1.clone();
    let mut pw = TermPostingWriter::begin(&mut oob_ord_pix, &mut oob_ord_ppos, 1).unwrap();
    pw.push_doc(200, &[0]).unwrap();
    let oob_tm = pw.finish().unwrap();
    let oob_ord_pix = rebuild_pix(&orig_pix1, &seg1_reader, &h.objs, &[(b"alpha".to_vec(), oob_tm)]).await;
    h.objs.insert(pix1_key.clone(), oob_ord_pix);
    h.objs.insert(ppos1_key.clone(), oob_ord_ppos);
    assert_eq!(h.merge_segments(&seg_ids).await.err().unwrap().http_status(), 400);

    // Restore valid segment 1 and verify clean merge succeeds afterwards.
    h.objs.insert(pix1_key, orig_pix1);
    h.objs.insert(ppos1_key, orig_ppos1);
    let merged = h.merge_segments(&seg_ids).await.unwrap().unwrap();
    assert_eq!(merged.docs, 142);
}

/// RFC-009 §3.2 seam 5 / §8 Step 1 mandatory test:
/// Inject invalid `.pdc` `kind` bytes (`5` and `255`) across ALL 3 production `ValidatedPdcReader`
/// sites (`ops.rs:1032` compaction, `pipeline.rs:2147` stale-rules sibling re-redaction, and
/// `pipeline.rs:2222` current-rules candidate fetch), verifying fail-closed rejection and zero
/// corrupt segments published.
#[tokio::test]
async fn suite3_invalid_pdc_kind_rejected_across_all_three_production_paths() {
    use pika_core::catalog::list_index_segments;
    use pika_core::index_triplet_keys;
    use pika_core::redact::RULES_VERSION;
    use pika_core::search_index::codec::{PdcDoc, PdcWriter};
    use pika_core::search_seam::SearchDoc;

    for bad_kind in [5u8, 255u8] {
        // --- Path 1: ops.rs:1032 (merge_index_segments / execute_compact_splits) ---
        {
            let h = s3_harness();
            h.meta
                .tx(|tx| {
                    seed_session(tx, 1, "s-m1", Some("p"), Some("M1"), None, 50_000, 1)?;
                    add_search_docs(
                        tx,
                        &[make_search_doc(
                            10_000,
                            1,
                            0,
                            0,
                            SearchKind::User,
                            Some("e0"),
                            "cobalt merge one",
                        )],
                    )?;
                    Ok(())
                })
                .unwrap();
            let seg1 = h.flush_hot(true).await.unwrap();

            h.meta
                .tx(|tx| {
                    seed_session(tx, 2, "s-m2", Some("p"), Some("M2"), None, 51_000, 1)?;
                    add_search_docs(
                        tx,
                        &[make_search_doc(
                            11_000,
                            2,
                            0,
                            0,
                            SearchKind::User,
                            Some("e1"),
                            "cobalt merge two",
                        )],
                    )?;
                    Ok(())
                })
                .unwrap();
            let seg2 = h.flush_hot(true).await.unwrap();

            let (_, _, pdc1_key) = index_triplet_keys("default", &seg1.id);
            let mut w = PdcWriter::new(&h.codec);
            w.push(&PdcDoc::<u8> {
                part: 0,
                kind: bad_kind,
                entry_id: Some("e0".into()),
                text: "cobalt merge one".into(),
            })
            .unwrap();
            h.objs.insert(pdc1_key, w.finish().unwrap());

            let seg_ids = vec![seg1.id.clone(), seg2.id.clone()];
            let err = h
                .merge_segments(&seg_ids)
                .await
                .expect_err("invalid pdc kind must fail compaction");
            assert_eq!(err.http_status(), 400);
            assert!(err.to_string().contains("invalid pdc kind"), "{err}");

            // Zero corrupt merged segment published: catalog still holds only the 2 original segments.
            let remaining: Vec<String> = h
                .meta
                .read(|r| Ok(list_index_segments(r)?.into_iter().map(|s| s.id).collect()))
                .unwrap();
            assert_eq!(remaining.len(), 2);
            assert!(remaining.contains(&seg1.id));
            assert!(remaining.contains(&seg2.id));
        }

        // --- Path 2: pipeline.rs:2147 (stale rules_ver < RULES_VERSION sibling re-redaction) ---
        {
            let h = s3_harness();
            let mut stale_doc: SearchDoc = make_search_doc(
                20_000,
                1,
                0,
                0,
                SearchKind::Assistant,
                Some("e-stale"),
                "quartz stale candidate",
            );
            stale_doc.rules_ver = RULES_VERSION.saturating_sub(1);
            h.meta
                .tx(|tx| {
                    seed_session(tx, 1, "s-stale", Some("p"), Some("Stale"), None, 50_000, 1)?;
                    add_search_docs(tx, &[stale_doc])?;
                    Ok(())
                })
                .unwrap();
            let seg = h.flush_hot(true).await.unwrap();

            let (_, _, pdc_key) = index_triplet_keys("default", &seg.id);
            let mut w = PdcWriter::new(&h.codec);
            w.push(&PdcDoc::<u8> {
                part: 0,
                kind: bad_kind,
                entry_id: Some("e-stale".into()),
                text: "quartz stale candidate".into(),
            })
            .unwrap();
            h.objs.insert(pdc_key, w.finish().unwrap());

            let err = h
                .search(&SearchRequestParams {
                    q: Some("quartz"),
                    ..Default::default()
                })
                .await
                .unwrap_err();
            assert_eq!(err.http_status(), 503);
            assert!(err.to_string().contains("invalid pdc kind"), "{err}");
        }

        // --- Path 3: pipeline.rs:2222 (current rules_ver == RULES_VERSION candidate fetch) ---
        {
            let h = s3_harness();
            h.meta
                .tx(|tx| {
                    seed_session(tx, 1, "s-cur", Some("p"), Some("Cur"), None, 50_000, 1)?;
                    add_search_docs(
                        tx,
                        &[make_search_doc(
                            30_000,
                            1,
                            0,
                            0,
                            SearchKind::User,
                            Some("e-cur"),
                            "amber current candidate",
                        )],
                    )?;
                    Ok(())
                })
                .unwrap();
            let seg = h.flush_hot(true).await.unwrap();

            let (_, _, pdc_key) = index_triplet_keys("default", &seg.id);
            let mut w = PdcWriter::new(&h.codec);
            w.push(&PdcDoc::<u8> {
                part: 0,
                kind: bad_kind,
                entry_id: Some("e-cur".into()),
                text: "amber current candidate".into(),
            })
            .unwrap();
            h.objs.insert(pdc_key, w.finish().unwrap());

            let err = h
                .search(&SearchRequestParams {
                    q: Some("amber"),
                    ..Default::default()
                })
                .await
                .unwrap_err();
            assert_eq!(err.http_status(), 503);
            assert!(err.to_string().contains("invalid pdc kind"), "{err}");
        }
    }
}
