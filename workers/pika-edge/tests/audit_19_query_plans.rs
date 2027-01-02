//! The plans of the hot queries. The public handlers run on a store that records what they send, and
//! every statement is explained as it was sent. A step that walks a table or an index, builds an index
//! for one statement, or sorts in a temporary B-tree fails the test, unless the list of its query
//! allows it and says why. The plans do not depend on the rows, because nothing runs `ANALYZE`.
//!
//! Facets and statistics are left out: they read many rows by design.

mod common;

use std::collections::{BTreeMap, BTreeSet};

use common::{
    Recorded, RecordingMeta, SeqIdGen, SqliteTestMeta, WorkerHarness, body_str, raw_connection,
    run_steps, session_hdr, user_msg,
};
use pika_backend::handlers::{HandlerContext, HttpRequest, handle_http_request_with_ctx};
use pika_backend::jobs::{JobMessage, JobRunOutcome};
use pika_backend::maintenance::{plan_alarm_jobs, restore_dropped_links, run_alarm_tick};
use pika_backend::memory::handle_acquire_dream_lease;
use pika_backend::read::{
    SearchQuery, SessionListQuery, collect_trace_plan_snapshot, handle_list_sessions, handle_search,
    handle_session_updates_bytes, handle_tree, load_session_summary_for_updates,
};
use pika_backend::split_rpc::{
    CommitBatchRpc, CommitBatchRpcResp, IngestHeadsReq, RegisterIntentsReq, do_commit_batch,
    do_ingest_heads, do_register_intents, worker_prepare_ingest,
};
use pika_core::catalog::{self, HIDDEN_SESSION_IDS_SQL, ObjectIntentRow, SETTING_PRICE_GEN};
use pika_core::fold::{PricedCallTuple, SessionDayAgg, pack_priced_calls_chunks};
use pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS;
use pika_core::ingest::{Batch, PrepareOutcome};
use pika_core::pricing::{ESTIMATED, Price, PriceTable, Rates};
use pika_core::read_pin::ReadScope;
use pika_core::redact::RULES_VERSION;
use pika_core::reprice::reprice_chunk;
use pika_core::seal::plan_seal;
use pika_core::search_seam::{
    DocKey, Retraction, SearchDoc, SearchKind, add_search_docs, retract_search,
};
use pika_core::staging_key;
use pika_core::traits::{Clock, IdGen, Meta, MetaReadExt, Objects, SqlVal};
use pika_core::util::{local_project_key, xxh3_64};
use rusqlite::Connection;
use serde_json::{Value, json};

const UID: &str = "default";
const TS: &str = "2026-06-01T10:00:00Z";
/// 2026-06-01T12:00:00Z, the day of the sessions.
const NOW_MS: i64 = 1_780_315_200_000;
const MINUTE_MS: i64 = 60_000;
const CWD: &str = "/w/plans";
const REPO: &str = "https://example.com/team/repo";
const SCOPES: [ReadScope; 3] = [ReadScope::Owner, ReadScope::Agent, ReadScope::Public];

// =========================================================================
// What a plan may do
// =========================================================================

/// A step that a plan may have although it reads or sorts more than it returns.
#[derive(Clone, Copy)]
struct Allowed {
    /// A part of the statement, with single spaces.
    query: &'static str,
    /// The step as `EXPLAIN QUERY PLAN` names it, behind the name of the view that it belongs to.
    step: &'static str,
    why: &'static str,
}

const fn allow(query: &'static str, step: &'static str, why: &'static str) -> Allowed {
    Allowed { query, step, why }
}

/// The statements of one call, and what their plans must and may do.
struct Case {
    what: String,
    queries: Vec<Recorded>,
    /// A part of a statement, and a step that its plan must have.
    uses: Vec<(&'static str, &'static str)>,
    allowed: Vec<Allowed>,
}

fn case(
    what: impl Into<String>,
    queries: Vec<Recorded>,
    uses: &[(&'static str, &'static str)],
    allowed: &[&[Allowed]],
) -> Case {
    Case { what: what.into(), queries, uses: uses.to_vec(), allowed: allowed.concat() }
}

fn one_line(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The steps of a plan. One inside a common table expression has its name in front: `_hs: SCAN h`.
fn plan_of(meta: &SqliteTestMeta, query: &Recorded) -> Vec<String> {
    let rows: Vec<(i64, i64, String)> = meta
        .read(|r| {
            r.query_map(&format!("EXPLAIN QUERY PLAN {}", query.sql), &query.params, |row| {
                Ok((row.col(0)?, row.col(1)?, row.col(3)?))
            })
        })
        .unwrap_or_else(|e| panic!("{e:#}: {}", query.sql));
    let mut views: BTreeMap<i64, String> = BTreeMap::new();
    let mut steps = Vec::new();
    // A step comes after its parent.
    for (id, parent, detail) in rows {
        let outer = views.get(&parent).cloned();
        let view = detail.strip_prefix("CO-ROUTINE ").or_else(|| detail.strip_prefix("MATERIALIZE "));
        if let Some(view) = view.map(str::to_owned).or_else(|| outer.clone()) {
            views.insert(id, view);
        }
        steps.push(outer.map_or(detail.clone(), |outer| format!("{outer}: {detail}")));
    }
    steps
}

/// Whether a step may read or sort more rows than the query asks for. An automatic index is built
/// from the whole table, although its step begins with `SEARCH`. A `SEARCH` without a range, as `MIN`
/// gives it, walks the index too, unless the order of the index lets it stop at the first row.
fn is_costly(step: &str) -> bool {
    let is_scan = step.starts_with("SCAN ") || step.contains(": SCAN ");
    let is_search = step.starts_with("SEARCH ") || step.contains(": SEARCH ");
    is_scan || (is_search && !step.contains('(')) || step.contains("TEMP B-TREE") || step.contains("AUTOMATIC")
}

impl Case {
    fn problems(&self, meta: &SqliteTestMeta) -> Vec<String> {
        let mut problems = BTreeSet::new();
        if self.queries.is_empty() {
            problems.insert(format!("{}: no statement was recorded", self.what));
        }
        let mut allowed_used = vec![false; self.allowed.len()];
        let mut uses_seen = vec![false; self.uses.len()];
        for query in &self.queries {
            let sql = one_line(&query.sql);
            let steps = plan_of(meta, query);
            for step in steps.iter().filter(|s| is_costly(s)) {
                match self.allowed.iter().position(|a| a.step == step && sql.contains(a.query)) {
                    Some(i) => allowed_used[i] = true,
                    None => {
                        problems.insert(format!("{}: {step:?} is not allowed in {sql}", self.what));
                    }
                }
            }
            for (i, (part, step)) in self.uses.iter().enumerate() {
                if sql.contains(part) {
                    uses_seen[i] = true;
                    if !steps.iter().any(|s| s == step) {
                        problems.insert(format!("{}: no {step:?} in {steps:?} of {sql}", self.what));
                    }
                }
            }
        }
        for (entry, _) in self.allowed.iter().zip(&allowed_used).filter(|(_, used)| !**used) {
            let Allowed { query, step, why } = entry;
            problems.insert(format!("{}: {step:?} of {query:?} ({why}) is never used", self.what));
        }
        for ((part, _), _) in self.uses.iter().zip(&uses_seen).filter(|(_, seen)| !**seen) {
            problems.insert(format!("{}: no statement has {part:?}", self.what));
        }
        problems.into_iter().collect()
    }

    /// `meta` is the store on which the statements ran.
    fn check(&self, meta: &SqliteTestMeta) {
        assert!(self.allowed.iter().all(|a| !a.why.is_empty()), "{}: a reason is missing", self.what);
        let problems = self.problems(meta);
        assert!(problems.is_empty(), "{}", problems.join("\n"));
        assert!(refusal(meta, &union_of(6), &[]).is_some(), "{} ran without the limits", self.what);
    }
}

/// Everything here runs under the limits of a Durable Object, so that it takes each statement too.
fn limited_harness() -> WorkerHarness {
    let h = WorkerHarness::none_auth();
    h.meta.set_durable_object_limits();
    h
}

/// A compound SELECT; a Durable Object takes five terms.
fn union_of(terms: usize) -> String {
    vec!["SELECT id FROM streams"; terms].join(" UNION ")
}

/// Why the store does not run a statement.
fn refusal(meta: &SqliteTestMeta, sql: &str, params: &[SqlVal]) -> Option<String> {
    meta.read(|r| r.query(sql, params)).err().map(|e| format!("{e:#}"))
}

/// The recorded statements that contain `part`.
fn only(queries: Vec<Recorded>, part: &str) -> Vec<Recorded> {
    queries.into_iter().filter(|q| one_line(&q.sql).contains(part)).collect()
}

// =========================================================================
// Data
// =========================================================================

fn text(v: &str) -> SqlVal {
    SqlVal::Text(v.to_owned())
}

fn link_line(id: &str, parent: &str, agent_type: &str) -> String {
    json!({
        "type": "custom", "id": format!("lnk-{id}"), "timestamp": TS,
        "customType": "pi-extensions.session-link",
        "data": { "kind": "subagent", "parentSessionId": parent, "agentType": agent_type },
    })
    .to_string()
}

fn assistant(n: usize) -> String {
    json!({
        "type": "message", "id": format!("a{n}"), "timestamp": TS,
        "message": {
            "role": "assistant", "provider": "anthropic", "model": "claude-sonnet-4", "stopReason": "stop",
            "content": [
                { "type": "text", "text": format!("hello answer {n}") },
                { "type": "toolCall", "id": format!("call{n}"), "name": "bash", "arguments": { "command": "ls" } },
            ],
            "usage": { "input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0 },
        },
    })
    .to_string()
}

fn tool_result(n: usize) -> String {
    json!({
        "type": "message", "id": format!("r{n}"), "timestamp": TS,
        "message": {
            "role": "toolResult", "toolCallId": format!("call{n}"), "toolName": "bash", "isError": false,
            "content": [{ "type": "text", "text": "ok" }],
        },
    })
    .to_string()
}

/// A question, an answer that calls a tool, and its result.
fn turn(n: usize) -> Vec<String> {
    vec![user_msg(&format!("u{n}"), TS, format!("hello {n}")), assistant(n), tool_result(n)]
}

fn run_started() -> String {
    json!({ "t": "run.started", "at": TS, "runId": "run-1", "title": "a run" }).to_string()
}

struct Fixture {
    h: WorkerHarness,
    node_id: String,
    auth: String,
    /// Bytes sent of every stream.
    offsets: BTreeMap<String, usize>,
}

impl Fixture {
    /// A published project with a root, its child, a private child, and a session that the owner hid.
    async fn new() -> Self {
        let mut h = limited_harness();
        h.clock.set(NOW_MS);
        let (node_id, token) = h.create_node("plans", true, None).await;
        let mut f = Self { h, node_id, auth: format!("Bearer {token}"), offsets: BTreeMap::new() };
        let mut root = vec![session_hdr("root", TS, CWD)];
        root.extend(turn(0));
        f.append("session:root", root).await;
        for (id, agent_type) in [("child", "worker"), ("dream", "memory-dream")] {
            let lines = vec![session_hdr(id, TS, CWD), link_line(id, "root", agent_type), user_msg("u0", TS, "hello")];
            f.append(&format!("session:{id}"), lines).await;
        }
        for id in ["other", "hidden"] {
            f.append(&format!("session:{id}"), vec![session_hdr(id, TS, CWD), user_msg("u0", TS, "hello")]).await;
        }
        let resp = f.h.patch_json("/api/v1/sessions/hidden", vec![], json!({ "hidden": true })).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
        let publish = json!({ "projectKey": f.project_key(), "published": true });
        let resp = f.h.patch_json("/api/v1/settings/publishing", vec![], publish).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
        f.h.queued.clear();
        f
    }

    fn project_key(&self) -> String {
        local_project_key(&self.node_id, CWD)
    }

    fn meta(&self) -> &SqliteTestMeta {
        &self.h.meta
    }

    fn batch(&mut self, streams: Vec<(&str, Vec<String>)>) -> Value {
        let streams: Vec<Value> = streams
            .into_iter()
            .map(|(key, lines)| {
                let offset = self.offsets.entry(key.to_owned()).or_default();
                let kind = if key.starts_with("herder:") { "herder-journal" } else { "session" };
                let stream = json!({ "key": key, "kind": kind, "offset": *offset, "lines": lines });
                *offset += lines.iter().map(|l| l.len() + 1).sum::<usize>();
                stream
            })
            .collect();
        json!({ "streams": streams })
    }

    async fn append(&mut self, key: &str, lines: Vec<String>) {
        let body = self.batch(vec![(key, lines)]);
        let auth = self.auth.clone();
        let resp = self.h.ingest_batch(&auth, body).await;
        assert_eq!(resp.status, 200, "{key}: {}", body_str(&resp));
    }

    /// What an ingest of `streams` sends.
    async fn recorded_ingest(&mut self, streams: Vec<(&str, Vec<String>)>) -> Vec<Recorded> {
        let body = self.batch(streams);
        let h = &self.h;
        let rec = RecordingMeta::new(&h.meta);
        let req = HttpRequest {
            method: "POST".to_owned(),
            rel_path: "/api/node/ingest/batch".to_owned(),
            query: String::new(),
            headers: vec![("authorization".to_owned(), self.auth.clone())],
            body: body.to_string().into_bytes(),
            url_scheme: "https".to_owned(),
            explicit_user_mount: false,
            peer_ip: None,
        };
        let (resp, effects) = handle_http_request_with_ctx(
            &h.worker_cfg, &h.engine_cfg, &rec, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices,
            &h.ws, None, &HandlerContext::default(), UID, &req,
        )
        .await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
        assert!(effects.warnings.is_empty(), "{:?}", effects.warnings);
        rec.take()
    }
}

/// Adds `n` documents of session `sid` to the search backlog.
fn add_docs(h: &WorkerHarness, sid: u32, n: u32) {
    let docs: Vec<SearchDoc> = (0..n)
        .map(|seq| {
            let body = format!("document {seq} of {sid}");
            SearchDoc {
                key: DocKey { at_ms: NOW_MS + i64::from(sid), sid, seq, part: 0 },
                rules_ver: RULES_VERSION,
                kind: SearchKind::User,
                entry_id: None,
                text_xxh3: xxh3_64(body.as_bytes()),
                scrubbed_text: body,
            }
        })
        .collect();
    h.meta.tx(|tx| add_search_docs(tx, &docs)).unwrap();
}

/// A database in which every step of maintenance has work.
async fn busy_fixture() -> Fixture {
    let mut f = Fixture::new().await;
    // Four splits of one size are a group to merge, and two of them have tombstones.
    for sid in 901..905 {
        add_docs(&f.h, sid, 2);
        let flush = JobMessage::FlushHot { uid: UID.to_owned(), force_all: true, req_id: None };
        let out = f.h.run_job_now(&flush).await;
        assert!(matches!(out, JobRunOutcome::FlushHot { flushed: true, .. }), "{out:?}");
    }
    f.append("session:root", turn(1)).await;
    f.append("herder:run-1", vec![run_started()]).await;
    let now = f.h.clock.advance(35 * MINUTE_MS);
    let stale = staging_key(UID, "never-committed");
    let old_ms = now - f.h.engine_cfg.intent_ttl_ms - MINUTE_MS;
    let orphan = staging_key(UID, &f.h.id_gen.next_ulid(old_ms));
    for key in [&stale, &orphan] {
        f.h.objs.put(key, b"stale".to_vec()).await.unwrap();
    }
    let intent = |key: &str, expires_at| ObjectIntentRow { key: key.to_owned(), upload_id: None, expires_at };
    f.h.meta
        .tx(|tx| {
            retract_search(tx, Retraction::Doc { sid: 901, seq: 0, part: 0 }, NOW_MS)?;
            retract_search(tx, Retraction::UpTo { sid: 902, seq: 0 }, NOW_MS)?;
            // The link that an earlier build dropped.
            tx.execute("UPDATE sessions SET link = NULL WHERE id = 'child'", &[])?;
            catalog::insert_object_intents(tx, &[intent(&stale, now), intent("u/default/staging/open", now + MINUTE_MS)])?;
            catalog::insert_retired_object(tx, "u/default/staging/old", None, false, now)?;
            catalog::insert_retired_object(tx, "u/default/s/00000063/", None, true, now)?;
            tx.execute(
                "INSERT INTO relay_rooms (name, created_at, updated_at, next_seq, kind, archived_at)
                 VALUES ('proj-old', 0, 0, 1, 'project', ?1)",
                &[SqlVal::Int(now - ARCHIVED_PROJECT_ROOM_TTL_MS)],
            )?;
            tx.execute(
                "INSERT INTO cloud_idempotency_keys (scope, key, req_hash, resource_id, created_at, expires_at)
                 VALUES ('scope', 'key', 'hash', 'resource', 0, ?1)",
                &[SqlVal::Int(now)],
            )?;
            catalog::set_u64_setting(tx, SETTING_PRICE_GEN, 1)
        })
        .unwrap();
    f
}

// =========================================================================
// Reasons that several queries share
// =========================================================================

const PUBLISHED: Allowed = allow(
    "FROM project_repos pr JOIN projects p ON p.id = pr.project_id WHERE p.published = 1",
    "SCAN pr USING INDEX idx_project_repos_repo_key",
    "scans project_repos by repo_key to collect published physical keys",
);
const REBOUND_REPO: Allowed = allow(
    "FROM project_repos WHERE repo_key = ?1 AND rebound_to IS NOT NULL",
    "USE TEMP B-TREE FOR ORDER BY",
    "sorts at most the few project_repos links for one repo_key",
);
const NODES: Allowed = allow("FROM nodes", "SCAN nodes", "a user has a handful of nodes, and at most 500 are read");
const RELAY_HANDLES: Allowed = allow(
    "SELECT session_id, handle FROM relay_handles",
    "SCAN relay_handles",
    "one row for each session handle, bounded by the session limit",
);

/// The hidden set reads the partial indexes of the private links and follows the forks from there. It
/// never walks `sessions`.
const HIDDEN_SET: &[Allowed] = &[
    allow("_hs(id)", "_hs: SCAN hidden_sessions", "every row is a session that the owner hid"),
    allow("_hs(id)", "_hs: SCAN l USING COVERING INDEX session_links_dream", "has only dreams"),
    allow("_hs(id)", "_hs: SCAN l USING COVERING INDEX session_links_arena", "has only arena sessions"),
    allow("_hs(id)", "_hs: SCAN l USING INDEX session_links_arena_flag", "has only flagged sessions"),
    allow("_hs(id)", "_hs: USE TEMP B-TREE FOR ORDER BY", "merges the private roots of the three indexes"),
    allow("_hs(id)", "_hs: SCAN h", "the queue of the recursion"),
    allow("_hs(id)", "SCAN _hs", "the hidden ids themselves"),
];
const HIDDEN_SET_USES: (&str, &str) = ("_hs(id)", "_hs: SEARCH c USING INDEX sessions_parent (parent_session_id=?)");

/// The walk from one session up to its root, by its row id or by its id.
const ANCESTORS: &[Allowed] = &[
    allow("anc(id)", "anc: SCAN a", "the queue of the recursion"),
    allow("anc(id)", "SCAN anc", "the ancestors of one session"),
];
const ANCESTORS_BY_ID: &[Allowed] = &[
    ANCESTORS[0],
    ANCESTORS[1],
    allow("anc(id) AS ( SELECT ?1", "anc: SCAN CONSTANT ROW", "the id of the session, no table"),
];

const SPLITS: &[Allowed] = &[
    allow("FROM index_dead_upto", "SCAN index_dead_upto", "all tombstones count, and merges purge them"),
    allow("FROM index_dead_doc", "SCAN index_dead_doc", "all tombstones count, and merges purge them"),
    allow("FROM index_segments", "SCAN index_segments", "all splits count, and merges keep them few"),
    allow("FROM index_segments", "USE TEMP B-TREE FOR ORDER BY", "sorts the few splits"),
];

fn hidden_set_of(scope: ReadScope) -> &'static [Allowed] {
    if scope == ReadScope::Owner { &[] } else { HIDDEN_SET }
}

// =========================================================================
// Session lists
// =========================================================================

/// The query of the list itself, among the others that a list sends.
const LIST: &str = "FROM sessions s WHERE 1=1";
const WALK: &str = "SCAN s USING INDEX sessions_last";
const PAGE_WALK: &[Allowed] = &[allow(LIST, WALK, "walks the sessions in the order of the list up to its LIMIT")];
const MERGED_PROJECTS: &[Allowed] = &[allow(
    LIST,
    "USE TEMP B-TREE FOR ORDER BY",
    "merges the published projects, and grows with all of their sessions",
)];
const BY_PUBLISHED_PROJECT: &str = "SEARCH s USING INDEX sessions_project_key (project_key=?)";

fn some(v: &str) -> Option<String> {
    Some(v.to_owned())
}

fn list_case(f: &Fixture, scope: ReadScope, by: &str, query: SessionListQuery, step: &'static str, allowed: &[Allowed]) -> Case {
    let rec = RecordingMeta::new(f.meta());
    let page = handle_list_sessions(&rec, scope, query).unwrap();
    assert!(!page.items.is_empty(), "{scope:?} list {by} finds nothing");
    let uses = [(LIST, step), HIDDEN_SET_USES];
    case(format!("{scope:?} list {by}"), rec.take(), &uses, &[&[PUBLISHED, NODES], HIDDEN_SET, allowed])
}

/// Every filter with the step that finds its sessions: for the owner and agents, and for the public,
/// whose lists have the published projects as one more filter.
fn list_cases(f: &Fixture) -> Vec<Case> {
    f.h.exec("UPDATE sessions SET repository = ?1", &[text(REPO)]);
    let project = f.h.query_opt_str("SELECT project FROM sessions WHERE id = 'root'", &[]).unwrap();
    let mut cases = Vec::new();
    for scope in SCOPES {
        let all = SessionListQuery::default;
        let first = handle_list_sessions(f.meta(), scope, SessionListQuery { limit: Some(1), ..all() }).unwrap();
        let cursor = first.next_cursor;
        assert!(cursor.is_some(), "{scope:?}: one page only");
        let table = [
            ("by kind", SessionListQuery { kind: some("agent"), ..all() },
             "SEARCH s USING INDEX sessions_kind_last (kind=?)",
             "SEARCH s USING INDEX sessions_kind_last (kind=?)"),
            ("by project", SessionListQuery { project: some(&project), ..all() },
             "SEARCH s USING INDEX sessions_project (project=?)", BY_PUBLISHED_PROJECT),
            ("by key of a project", SessionListQuery { project_key: some(&f.project_key()), ..all() },
             BY_PUBLISHED_PROJECT, BY_PUBLISHED_PROJECT),
            ("by repository", SessionListQuery { repository: some(REPO), ..all() },
             "SEARCH s USING INDEX sessions_repo_last (repository=?)", BY_PUBLISHED_PROJECT),
            ("by node", SessionListQuery { device: some(&f.node_id), ..all() },
             "SEARCH s USING INDEX sessions_node (node_id=?)", BY_PUBLISHED_PROJECT),
            ("by node and project",
             SessionListQuery { device: some(&f.node_id), project: some(&project), ..all() },
             "SEARCH s USING INDEX sessions_node_project (node_id=? AND project=?)",
             "SEARCH s USING INDEX sessions_node_project (node_id=? AND project=?)"),
            ("by time", SessionListQuery { from: Some(1), to: Some(NOW_MS), ..all() },
             "SEARCH s USING INDEX sessions_last (last_at>? AND last_at<?)",
             "SEARCH s USING INDEX sessions_project_key (project_key=? AND last_at>? AND last_at<?)"),
            ("after a cursor", SessionListQuery { cursor: cursor.clone(), ..all() },
             "SEARCH s USING INDEX sessions_last (last_at<?)",
             "SEARCH s USING INDEX sessions_project_key (project_key=? AND last_at<?)"),
            ("by kind after a cursor", SessionListQuery { kind: some("agent"), cursor, ..all() },
             "SEARCH s USING INDEX sessions_kind_last (kind=? AND last_at<?)",
             "SEARCH s USING INDEX sessions_kind_last (kind=? AND last_at<?)"),
            ("without a filter", all(), WALK, BY_PUBLISHED_PROJECT),
            ("by model", SessionListQuery { model: some("claude-sonnet-4"), ..all() }, WALK, BY_PUBLISHED_PROJECT),
            ("by text", SessionListQuery { q: some("plans"), ..all() }, WALK, BY_PUBLISHED_PROJECT),
            ("of roots", SessionListQuery { root: true, ..all() }, WALK, BY_PUBLISHED_PROJECT),
        ];
        for (by, query, step, public_step) in table {
            let step = if scope == ReadScope::Public { public_step } else { step };
            let allowed = if step == WALK { PAGE_WALK } else { &[] };
            cases.push(list_case(f, scope, by, query, step, allowed));
        }
    }
    let second = local_project_key(&f.node_id, "/w/second");
    let second_pid = catalog::deterministic_legacy_project_id(&second);
    f.h.exec(
        "INSERT INTO projects (id, published, created_at, updated_at) VALUES (?1, 1, 1, 1)",
        &[text(&second_pid)],
    );
    f.h.exec(
        "INSERT INTO project_repos (project_id, repo_key, is_legacy_default, created_at, updated_at) VALUES (?1, ?2, 1, 1, 1)",
        &[text(&second_pid), text(&second)],
    );
    let query = SessionListQuery::default();
    cases.push(list_case(f, ReadScope::Public, "of two projects", query, BY_PUBLISHED_PROJECT, MERGED_PROJECTS));
    f.h.exec("DELETE FROM project_repos WHERE project_id = ?1", &[text(&second_pid)]);
    f.h.exec("DELETE FROM projects WHERE id = ?1", &[text(&second_pid)]);
    cases
}

#[tokio::test]
async fn audit_19_session_lists() {
    let f = Fixture::new().await;
    for case in list_cases(&f) {
        case.check(f.meta());
    }
}

// =========================================================================
// The hidden set
// =========================================================================

fn lease_case(f: &Fixture, scope_key: &str, what: &str, uses: (&'static str, &'static str), allowed: &[Allowed]) -> Case {
    let rec = RecordingMeta::new(f.meta());
    let req = serde_json::from_value(json!({ "scopeKey": scope_key, "mode": "auto" })).unwrap();
    let granted = handle_acquire_dream_lease(&rec, &f.h.clock, &SeqIdGen::new(), &f.node_id, req)
        .unwrap_or_else(|_| panic!("lease of {what}"));
    assert!(!granted["sessions"].as_array().unwrap().is_empty(), "{what}: {granted}");
    f.h.exec("DELETE FROM memory_dream_leases", &[]);
    case(format!("lease of {what}"), rec.take(), &[uses, HIDDEN_SET_USES], &[HIDDEN_SET, allowed])
}

/// The set alone and in every lease; `list_cases` and `search_cases` have it too.
fn hidden_set_cases(f: &Fixture) -> Vec<Case> {
    const SPELLINGS: &[Allowed] = &[
        REBOUND_REPO,
        allow("repos(repository)", "repos: SCAN repos", "the queue of the recursion"),
        allow("repos(repository)", "SCAN repos", "one row for each repository, found by a search"),
    ];
    const SEVERAL: &[Allowed] = &[
        allow("json_each(?2)", "SCAN json_each VIRTUAL TABLE INDEX 1:", "the spellings of one repository"),
        allow("json_each(?2)", "USE TEMP B-TREE FOR ORDER BY", "merges the sessions of the spellings"),
    ];
    let rec = RecordingMeta::new(f.meta());
    let hidden: Vec<String> = rec.read(|r| r.query_col(HIDDEN_SESSION_IDS_SQL, &[])).unwrap();
    assert_eq!(hidden.iter().map(String::as_str).collect::<BTreeSet<_>>(), BTreeSet::from(["dream", "hidden"]));
    let mut cases = vec![case("the hidden set", rec.take(), &[HIDDEN_SET_USES], &[HIDDEN_SET])];

    let by_key = ("s.project_key = ?2", "SEARCH s USING INDEX sessions_project_key (project_key=?)");
    cases.push(lease_case(f, &f.project_key(), "a local project", by_key, &[REBOUND_REPO]));
    // A repository also finds the sessions of a build that stored no key.
    f.h.exec("UPDATE sessions SET project_key = NULL, repository = ?1", &[text(REPO)]);
    let repo_key = format!("repo:{REPO}");
    let by_repo = ("s.repository IS NOT NULL AND s.repository", "SEARCH s USING INDEX sessions_repo_last (repository=?)");
    cases.push(lease_case(f, &repo_key, "a repository", by_repo, SPELLINGS));
    f.h.exec("UPDATE sessions SET repository = ?1 WHERE id = 'other'", &[text(&format!("{REPO}.git"))]);
    cases.push(lease_case(f, &repo_key, "a repository in two spellings", by_repo, &[SPELLINGS, SEVERAL].concat()));
    cases
}

#[tokio::test]
async fn audit_19_hidden_set() {
    let f = Fixture::new().await;
    for case in hidden_set_cases(&f) {
        case.check(f.meta());
    }
}

// =========================================================================
// Trees, the children of a trace, and polls
// =========================================================================

const ROOTS: &str = "WHERE +parent_session_id IS NULL";

fn roots_case(f: &Fixture, scope: ReadScope) -> Case {
    const ROOT_WALK: &[Allowed] = &[allow(
        ROOTS,
        "SCAN sessions USING INDEX sessions_last",
        "walks the sessions in the order of the roots up to its LIMIT",
    )];
    let rec = RecordingMeta::new(f.meta());
    let tree = handle_tree(&rec, scope, None).unwrap();
    assert!(!tree["roots"].as_array().unwrap().is_empty(), "{tree}");
    let children = ("FROM session_links sl JOIN sessions s", "SEARCH sl USING INDEX session_links_parent (parent_session_id=?)");
    let allowed = [&[PUBLISHED], hidden_set_of(scope), ROOT_WALK];
    case(format!("{scope:?} tree without a session"), rec.take(), &[children], &allowed)
}

async fn tree_cases(f: &Fixture) -> Vec<Case> {
    const TREE_ORDER: Allowed =
        allow("WHERE s.parent_session_id IN (", "USE TEMP B-TREE FOR ORDER BY", "sorts the children of one level");
    const TRACE_ORDER: Allowed =
        allow("WHERE sl.parent_session_id = ?1", "USE TEMP B-TREE FOR ORDER BY", "sorts the children of one session");
    let (h, mut cases) = (&f.h, Vec::new());
    for scope in SCOPES {
        let hidden_set = hidden_set_of(scope);
        cases.push(roots_case(f, scope));

        let rec = RecordingMeta::new(f.meta());
        let tree = handle_tree(&rec, scope, Some("child")).unwrap();
        assert_eq!(tree["rootId"], "root");
        let children = ("WHERE s.parent_session_id IN (", "SEARCH s USING INDEX sessions_parent (parent_session_id=?)");
        let allowed = [&[PUBLISHED, NODES, TREE_ORDER], hidden_set];
        cases.push(case(format!("{scope:?} tree of a session"), rec.take(), &[children], &allowed));

        // Only what other scopes may read is checked for hidden ancestors.
        let ancestors = if scope == ReadScope::Owner { &[] } else { ANCESTORS_BY_ID };
        let rec = RecordingMeta::new(f.meta());
        let trace = collect_trace_plan_snapshot(&h.engine_cfg, &rec, &h.clock, "root", scope).unwrap();
        assert!(!trace.children.is_empty());
        let children = ("WHERE sl.parent_session_id = ?1", "SEARCH sl USING INDEX session_links_parent (parent_session_id=?)");
        let allowed = [&[PUBLISHED, TRACE_ORDER], hidden_set, ancestors];
        cases.push(case(format!("{scope:?} trace"), rec.take(), &[children], &allowed));

        let rec = RecordingMeta::new(f.meta());
        let (last_seq, ..) = load_session_summary_for_updates(f.meta(), "root", scope).unwrap();
        let body = handle_session_updates_bytes(
            &h.engine_cfg, &rec, &h.objs, &h.codec, &h.clock, &h.sems, "root", scope, last_seq,
        )
        .await
        .unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert!(body["lastSeq"] == last_seq && body.get("turns").is_none(), "there is news: {body}");
        let by_id = ("FROM sessions s WHERE s.id = ?1", "SEARCH s USING INDEX sqlite_autoindex_sessions_1 (id=?)");
        let published: &[Allowed] = if scope == ReadScope::Owner { &[] } else { &[PUBLISHED] };
        cases.push(case(format!("{scope:?} updates"), rec.take(), &[by_id], &[&[NODES], published, HIDDEN_SET, ancestors]));
    }
    cases
}

#[tokio::test]
async fn audit_19_trees_traces_and_updates() {
    let f = Fixture::new().await;
    for case in tree_cases(&f).await {
        case.check(f.meta());
    }
}

/// The query of the roots as it was before it walked `sessions_last`.
const OLD_ROOTS_SQL: &str = "SELECT id, project, project_key, title, started_at FROM sessions
 WHERE parent_session_id IS NULL ORDER BY last_at DESC LIMIT 200";

/// splitmix64, so that every run builds the same databases.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> i64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) % n) as i64
    }
}

#[test]
fn audit_19_tree_without_a_session_has_the_same_roots_as_before() {
    let mut rng = Rng(0x19_19);
    let (mut cut, mut tied) = (0, 0);
    for round in 0..24 {
        let distinct = round % 2 == 0;
        let count = [0, 40, 199, 500, 600, 900][round / 2 % 6];
        let meta = SqliteTestMeta::in_memory().unwrap();
        // The newest first, and among equal times the greatest id.
        let mut roots: Vec<(i64, String)> = Vec::new();
        meta.tx(|tx| {
            for sid in 1..=count {
                let id = format!("s{:04}", rng.below(10) * 1_000 + sid);
                let last_at = if distinct { (sid * 7_919) % 10_007 } else { rng.below(12) };
                let parent = match rng.below(6) {
                    0 => text("s0001"),
                    1 => text("no such session"),
                    2 => text(""),
                    _ => SqlVal::Null,
                };
                if parent == SqlVal::Null {
                    roots.push((last_at, id.clone()));
                }
                tx.execute(
                    "INSERT INTO sessions (sid, id, node_id, title, last_at, parent_session_id)
                     VALUES (?1, ?2, 'n1', ?2, ?3, ?4)",
                    &[SqlVal::Int(sid), text(&id), SqlVal::Int(last_at), parent],
                )?;
            }
            Ok(())
        })
        .unwrap();
        roots.sort_by(|a, b| b.cmp(a));
        let times: BTreeMap<String, i64> = roots.iter().map(|(at, id)| (id.clone(), *at)).collect();
        assert_eq!(times.len(), roots.len(), "the ids are distinct");
        cut += usize::from(roots.len() > 200);
        tied += usize::from(!distinct && roots.len() > 12);

        let before: Vec<String> = meta.read(|r| r.query_col(OLD_ROOTS_SQL, &[])).unwrap();
        let tree = handle_tree(&meta, ReadScope::Owner, None).unwrap();
        let now: Vec<&str> = tree["roots"].as_array().unwrap().iter().map(|r| r["session_id"].as_str().unwrap()).collect();
        let expected: Vec<&str> = roots.iter().take(200).map(|(_, id)| id.as_str()).collect();
        assert_eq!(now, expected, "round {round}");
        if distinct {
            assert_eq!(now, before, "round {round}");
        }
        let times_of = |ids: &[&str]| ids.iter().map(|id| times[*id]).collect::<Vec<_>>();
        let before: Vec<&str> = before.iter().map(String::as_str).collect();
        assert_eq!(times_of(&now), times_of(&before), "round {round}");
        // Where the limit cuts through equal times, either choice is right.
        let last = now.last().map(|id| times[*id]);
        let above = |ids: &[&str]| -> BTreeSet<String> {
            ids.iter().filter(|id| Some(times[**id]) != last).map(|id| (*id).to_owned()).collect()
        };
        assert_eq!(above(&now), above(&before), "round {round}");
    }
    assert!(cut >= 6 && tied >= 6, "{cut} databases with more than 200 roots, {tied} with equal times");
}

/// `n` sessions of which each tenth waits to be repriced.
fn insert_sessions_sql(n: i64) -> String {
    format!(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {n})
         INSERT INTO sessions (sid, id, node_id, last_at, price_gen)
         SELECT i, 's' || i, 'n1', i, CASE WHEN i % 10 = 0 THEN i % 3 ELSE 3 END FROM n"
    )
}

fn connection_with_sessions(n: i64) -> Connection {
    let conn = raw_connection(|_| {});
    conn.execute_batch(&insert_sessions_sql(n)).unwrap();
    conn
}

#[tokio::test]
async fn audit_19_cost_of_the_tree_does_not_grow_with_the_roots() {
    let f = Fixture::new().await;
    let roots = only(roots_case(&f, ReadScope::Owner).queries, "parent_session_id IS NULL ORDER BY");
    assert_eq!(roots.len(), 1);
    let steps = |n| run_steps(&connection_with_sessions(n), &roots[0].sql, &roots[0].params).unwrap();
    let (few, many) = (steps(300), steps(7_000));
    assert_eq!(few.0, 200, "rows");
    assert_eq!(few, many, "rows, scan steps, and VM steps");
}

// =========================================================================
// Repricing
// =========================================================================

const DUE: &str = "SELECT 1 FROM sessions WHERE price_gen < ?1";
const CHOSEN: &str = "SELECT sid FROM sessions WHERE price_gen < ?1";
const BY_PRICE_GEN: &str = "SEARCH sessions USING COVERING INDEX sessions_price_gen (price_gen<?)";

/// 50 of 1,000 waiting sessions among 10,000, chosen by a run of maintenance.
fn reprice_case(h: &WorkerHarness) -> Case {
    h.exec(&insert_sessions_sql(10_000), &[]);
    let rec = RecordingMeta::new(&h.meta);
    let limit = h.engine_cfg.reprice_batch_limit;
    let done = rec.tx(|tx| Ok(reprice_chunk(tx, &h.codec, &h.prices, 3, limit)?)).unwrap();
    assert_eq!((done.processed, done.has_more), (50, true));
    case("repricing", rec.take(), &[(CHOSEN, BY_PRICE_GEN), (DUE, BY_PRICE_GEN)], &[])
}

#[test]
fn audit_19_repricing() {
    let h = limited_harness();
    let case = reprice_case(&h);
    case.check(&h.meta);

    let chosen = only(case.queries, CHOSEN);
    assert_eq!(chosen.len(), 1);
    let (rows, _, vm_steps) = run_steps(&connection_with_sessions(10_000), &chosen[0].sql, &chosen[0].params).unwrap();
    assert_eq!(rows, 50);
    // The walk through `sessions` took 27,318.
    assert!(vm_steps < 1_000, "{vm_steps} steps to choose 50 sessions");
}

/// A Durable Object reads every row that a statement returns.
#[test]
fn audit_19_repricing_asks_with_one_row_whether_more_sessions_wait() {
    let h = limited_harness();
    let asked = only(reprice_case(&h).queries, DUE);
    assert_eq!(asked.len(), 1);
    let steps = |n| run_steps(&connection_with_sessions(n), &asked[0].sql, &asked[0].params).unwrap();
    let (few, many) = (steps(100), steps(10_000));
    assert_eq!(many.0, 1, "rows for 1,000 waiting sessions");
    assert_eq!(few, many, "rows, scan steps, and VM steps");
}

#[test]
fn audit_19_repricing_in_chunks_handles_every_session_once() {
    const WAITING: i64 = 120;
    let h = limited_harness();
    let rates = Rates { input: 3.0, output: 15.0, cache_read: 0.0, cache_write: 0.0 };
    let prices = PriceTable::new([("claude-sonnet".to_owned(), Price { rates, tiers: vec![] })]);
    let call = PricedCallTuple {
        seq: 1,
        turn_idx: Some(0),
        day: NOW_MS,
        model: Some("claude-sonnet".into()),
        tokens: [1_000_000, 500_000, 0, 0],
        prev_cost: 0.0,
        pricing_state: ESTIMATED as u8,
    };
    let packed = pack_priced_calls_chunks(&h.codec, 0, &[call]).unwrap();
    h.meta
        .tx(|tx| {
            for sid in 1..=WAITING + 10 {
                // Generations that do not ascend with the sessions; the last ten are up to date.
                let price_gen = if sid > WAITING { 7 } else { (sid * 5) % 7 };
                tx.execute(
                    "INSERT INTO sessions (sid, id, node_id, last_at, price_gen) VALUES (?1, 's' || ?1, 'n1', 1, ?2)",
                    &[SqlVal::Int(sid), SqlVal::Int(price_gen)],
                )?;
                for (chunk_idx, zst) in &packed {
                    catalog::upsert_session_priced_calls_chunk(tx, sid, *chunk_idx, zst)?;
                }
                catalog::upsert_session_day_agg(tx, NOW_MS, sid, 1, "claude-sonnet", &SessionDayAgg::default().encode())?;
            }
            Ok(())
        })
        .unwrap();

    let rec = RecordingMeta::new(&h.meta);
    let mut handled = Vec::new();
    for expected in [(50, 50, true), (50, 50, true), (20, 20, false), (0, 0, false)] {
        let done = rec.tx(|tx| Ok(reprice_chunk(tx, &h.codec, &prices, 7, 50)?)).unwrap();
        assert_eq!((done.processed, done.changed_calls, done.has_more), expected);
        let moved = only(rec.take(), "UPDATE sessions SET price_gen = ?2");
        assert_eq!(moved.len(), expected.0);
        handled.extend(moved.into_iter().map(|q| match q.params[0] {
            SqlVal::Int(sid) => sid,
            ref other => panic!("sid {other:?}"),
        }));
    }
    handled.sort_unstable();
    assert_eq!(handled, (1..=WAITING).collect::<Vec<_>>());
    // $3.00 for the input and $7.50 for the output, and nothing for the sessions that did not wait.
    let priced = "SELECT COUNT(*) FROM sessions WHERE (sid <= ?1 AND ABS(cost - 10.5) < 1e-9) OR (sid > ?1 AND cost = 0)";
    assert_eq!(h.query_i64(priced, &[SqlVal::Int(WAITING)]), WAITING + 10);
}

// =========================================================================
// Seals, and the pass that restores links
// =========================================================================

/// A session with a segment and a new tail.
async fn seal_cases(f: &mut Fixture) -> Vec<Case> {
    const LAST_SEGMENT: (&str, &str) =
        ("FROM segments", "SEARCH segments USING PRIMARY KEY (stream_id=? AND start_off<?)");
    let id = f.h.query_i64("SELECT id FROM streams WHERE key = 'session:root'", &[]);
    f.h.run_job_now(&JobMessage::Seal { uid: UID.to_owned(), stream_id: id, req_id: None }).await;
    f.append("session:root", turn(1)).await;
    let sealed_len = f.h.query_i64("SELECT sealed_len FROM streams WHERE id = ?1", &[SqlVal::Int(id)]);
    let later = NOW_MS + 60 * MINUTE_MS;

    let rec = RecordingMeta::new(f.meta());
    rec.read(|r| {
        assert!(catalog::list_seal_due_streams(r, later, 8)?.contains(&id));
        assert!(catalog::next_seal_due_ms(r, NOW_MS)?.is_some());
        Ok(())
    })
    .unwrap();
    let due = case(
        "due streams",
        rec.take(),
        &[
            ("seal_due_ms IS NULL", "SEARCH streams USING INDEX streams_seal_due (seal_due_ms=?)"),
            ("seal_due_ms <= ?1", "SEARCH streams USING INDEX streams_seal_due (seal_due_ms<?)"),
            ("seal_due_ms > ?1 ORDER BY", "SEARCH streams USING INDEX streams_seal_due (seal_due_ms>?)"),
            ("MIN(seal_due_ms)", "SEARCH streams USING INDEX streams_seal_due (seal_due_ms>?)"),
        ],
        &[],
    );
    rec.read(|r| {
        assert!(catalog::min_tail_chunk_seq(r, id)?.is_some() && catalog::max_tail_chunk_seq(r, id)?.is_some());
        assert!(catalog::last_segment_before(r, id, sealed_len)?.is_some());
        Ok(())
    })
    .unwrap();
    let bounds = case(
        "chunks and the previous sidecar",
        rec.take(),
        &[
            ("FROM tail_chunks", "SEARCH tail_chunks USING PRIMARY KEY (stream_id=?)"),
            LAST_SEGMENT,
        ],
        &[],
    );
    for inline in [true, false] {
        let plan = rec.read(|r| Ok(plan_seal(r, id, usize::MAX, usize::MAX, 500, inline)?)).unwrap().unwrap();
        assert!(plan.prev_sidecar.is_some());
    }
    let plan = case("plan of a seal", rec.take(), &[LAST_SEGMENT], &[]);
    vec![due, bounds, plan]
}

fn link_cases(f: &Fixture) -> Vec<Case> {
    let rec = RecordingMeta::new(f.meta());
    assert!(!restore_dropped_links(&rec).unwrap().has_more);
    let page = ("FROM sessions WHERE sid > ?1", "SEARCH sessions USING INTEGER PRIMARY KEY (rowid>?)");
    let pass = case("pass that restores links", rec.take(), &[page], &[]);
    restore_dropped_links(&rec).unwrap();
    let queries = rec.take();
    assert_eq!(queries.len(), 1, "once the pass is done, a run reads its cursor only");
    let cursor = ("FROM settings", "SEARCH settings USING PRIMARY KEY (key=?)");
    vec![pass, case("finished pass that restores links", queries, &[cursor], &[])]
}

#[tokio::test]
async fn audit_19_seals_and_restored_links() {
    let mut f = Fixture::new().await;
    let mut cases = seal_cases(&mut f).await;
    cases.extend(link_cases(&f));
    for case in cases {
        case.check(f.meta());
    }
}

// =========================================================================
// Hot search
// =========================================================================

async fn search_cases(f: &mut Fixture) -> Vec<Case> {
    const HOT_PAGE: Allowed = allow(
        "FROM search_hot ORDER BY hot_seq DESC LIMIT ?1",
        "SCAN search_hot",
        "a page of 16 in the order of the primary key",
    );
    const ANY_SESSION: Allowed =
        allow("SELECT 1 FROM sessions LIMIT 1", "SCAN sessions USING COVERING INDEX sessions_price_gen", "stops at the first row");
    const VISIBLE_SESSIONS: Allowed = allow(
        "SELECT s.sid, s.project, s.project_key FROM sessions s WHERE 1=1",
        "SCAN s",
        "collects the visible sessions, and grows with all of them",
    );
    // More than one page.
    let lines = (1..=20).map(|n| user_msg(&format!("m{n}"), TS, format!("hello {n}"))).collect();
    f.append("session:other", lines).await;
    let next_page = ("FROM search_hot WHERE hot_seq < ?1", "SEARCH search_hot USING INTEGER PRIMARY KEY (rowid<?)");
    let (h, mut cases) = (&f.h, Vec::new());
    for scope in SCOPES {
        let plain = SearchQuery { q: some("hello"), ..Default::default() };
        // Groups look up the parents of the hits, and `exclude` a single session.
        let groups = SearchQuery { group: some("session"), exclude: some("other"), ..plain.clone() };
        for (what, query) in [("", plain), (" by session", groups)] {
            let rec = RecordingMeta::new(&h.meta);
            let page =
                handle_search(&h.engine_cfg, &rec, &h.objs, &h.codec, &h.clock, &h.sems, UID, scope, query)
                    .await
                    .unwrap();
            assert!(!page["items"].as_array().unwrap().is_empty(), "{scope:?}{what}: {page}");
            let sessions: &[Allowed] = match scope {
                ReadScope::Owner => &[ANY_SESSION],
                ReadScope::Agent => &[VISIBLE_SESSIONS],
                ReadScope::Public => &[VISIBLE_SESSIONS, PUBLISHED],
            };
            let allowed = [&[HOT_PAGE], sessions, SPLITS, hidden_set_of(scope)];
            cases.push(case(format!("{scope:?} search{what}"), rec.take(), &[next_page], &allowed));
        }
    }
    cases
}

#[tokio::test]
async fn audit_19_hot_search() {
    let mut f = Fixture::new().await;
    for case in search_cases(&mut f).await {
        case.check(f.meta());
    }
}

// =========================================================================
// Maintenance and ingest
// =========================================================================

/// What the plan of the alarm and the tick have in common.
const MAINTENANCE: &[Allowed] = &[
    allow("DELETE FROM auth_sessions", "SCAN auth_sessions", "one row for each login that has not expired"),
    allow("DELETE FROM join_tickets", "SCAN join_tickets", "one row for each open invitation of a node"),
    allow("UPDATE join_tickets", "SCAN join_tickets", "one row for each open invitation of a node"),
    allow(
        "DELETE FROM bot_webhook_outbox",
        "SCAN bot_webhook_outbox",
        "grows with the terminal webhook outbox rows of the last week",
    ),
    allow("FROM node_channels WHERE last_seen_at <= ?1", "SCAN node_channels", "one row for each open channel"),
    allow(
        "SELECT COUNT(*) FROM node_channels",
        "SCAN node_channels USING COVERING INDEX node_channels_node",
        "one row for each open channel",
    ),
    allow("SELECT COUNT(*), MAX(at_ms)", "SCAN search_hot", "sums up the backlog, which a flush keeps short"),
    allow("FROM flush_leases ORDER BY lease_gen", "SCAN flush_leases", "one row for each running job"),
    allow("FROM flush_leases ORDER BY lease_gen", "USE TEMP B-TREE FOR ORDER BY", "sorts the few running jobs"),
    allow("SELECT 1 FROM object_intents", "SCAN object_intents", "one row for each upload that is not committed"),
    allow("SELECT MIN(expires_at) FROM object_intents", "SEARCH object_intents USING PRIMARY KEY", "one row for each upload that is not committed"),
    allow(
        "SELECT MIN(created_at) FROM bot_webhook_outbox",
        "SEARCH bot_webhook_outbox USING PRIMARY KEY",
        "grows with the terminal webhook outbox rows of the last week, as the DELETE before it",
    ),
    allow(
        "FROM cloud_conversations WHERE lifecycle_state = 'released' AND archive_expires_at_ms <= ?1",
        "USE TEMP B-TREE FOR ORDER BY",
        "searches idx_cloud_conversations_released_expiry, then tie-breaks by id",
    ),
    allow("SELECT MIN(claimed_at) FROM join_tickets", "SEARCH join_tickets USING PRIMARY KEY", "one row for each open invitation of a node"),
    allow("SELECT MIN(expires_at) FROM flush_leases WHERE expires_at", "SEARCH flush_leases USING PRIMARY KEY", "one row for each running job"),
    allow("SELECT MIN(at) FROM index_dead_upto", "SEARCH index_dead_upto USING PRIMARY KEY", "grows with the tombstones, which compaction purges"),
    allow("SELECT MIN(at) FROM index_dead_doc", "SEARCH index_dead_doc USING PRIMARY KEY", "grows with the tombstones, which compaction purges"),
    allow("c.status = 'claimed' WHERE c.retry_until_ms <= ?1", "SCAN b", "one row for each Bot"),
    allow("SELECT MIN(c.retry_until_ms) FROM bots b", "SEARCH b USING PRIMARY KEY", "one row for each Bot"),
    allow("SELECT MIN(day) FROM visitor_views", "SEARCH visitor_views USING PRIMARY KEY", "stops at the first row, because the key begins with the day"),
    allow("SELECT storage_key FROM relay_room_message_deletes", "SCAN relay_room_message_deletes", "the few deleted rooms waiting for cleanup"),
    allow("SELECT storage_key FROM relay_room_message_deletes", "USE TEMP B-TREE FOR ORDER BY", "sorts the few deleted rooms"),
    allow("SELECT 1 FROM relay_room_message_deletes", "SCAN relay_room_message_deletes", "checks whether any deleted room is queued"),
];

/// An archived project room that retention removes takes its notes with it.
const MEMORY_NOTES_ARCHIVED: Allowed =
    allow("UPDATE memory_notes SET sources", "SCAN memory_notes", "only when an archived project goes; grows with the notes");

/// The daily pruning, which only the first run of a day has.
const DAILY_PRUNING: &[Allowed] = &[
    allow("DELETE FROM bot_schedule_claims", "SCAN b", "one row for each Bot"),
    allow(
        "DELETE FROM bot_node_epoch_acks",
        "SCAN bot_node_epoch_acks USING INDEX idx_bot_node_epoch_acks_bot",
        "one row for each Bot and node",
    ),
];

const PLAN_WAKING_WAITS: Allowed = allow(
    "FROM waits WHERE state IN ('waking_event', 'waking_deadline')",
    "USE TEMP B-TREE FOR ORDER BY",
    "searches idx_waits_state_deadline on waking states, sorts by updated_at",
);

/// The purge of tombstones, which an idle tick leaves out.
const OLDEST_LEASE: Allowed =
    allow("SELECT MIN(lease_gen) FROM flush_leases", "SEARCH flush_leases USING PRIMARY KEY", "one row for each running job");

/// What only the tick asks: whether another run merges.
const MERGE_LEASE: Allowed = allow(
    "SELECT MIN(expires_at) FROM flush_leases WHERE kind = ?1",
    "SEARCH flush_leases USING PRIMARY KEY",
    "one row for each running job",
);

fn plan_case(f: &Fixture, what: &str) -> Case {
    let rec = RecordingMeta::new(f.meta());
    let plan = plan_alarm_jobs(&f.h.engine_cfg, &rec, f.h.clock.now_ms(), UID).unwrap();
    assert!(plan.link_failures.is_empty(), "{:?}", plan.link_failures);
    assert_eq!(plan.jobs.iter().any(|j| matches!(j, JobMessage::RepriceChunk { .. })), what == "busy");
    // A check of the garbage ends at the first thing that is due, so only an idle alarm sends the last.
    let rooms = (
        "FROM relay_rooms WHERE kind = 'project' AND archived_at IS NOT NULL",
        "SEARCH relay_rooms USING COVERING INDEX idx_relay_rooms_kind_archived (kind=? AND archived_at>? AND archived_at<?)",
    );
    let uses = [(DUE, BY_PRICE_GEN), rooms];
    let uses = if what == "idle" { &uses[..] } else { &uses[..1] };
    let busy_rebind: &[Allowed] = if what == "busy" { &[REBOUND_REPO] } else { &[] };
    case(
        format!("plan of a {what} alarm"),
        rec.take(),
        uses,
        &[MAINTENANCE, SPLITS, &[OLDEST_LEASE, PLAN_WAKING_WAITS], DAILY_PRUNING, busy_rebind],
    )
}

async fn tick_case(f: &Fixture, what: &str, allowed: &[Allowed]) -> Case {
    let (h, rec) = (&f.h, RecordingMeta::new(f.meta()));
    let report = run_alarm_tick(&h.engine_cfg, &rec, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID)
        .await
        .unwrap();
    assert!(report.failures.is_empty() && report.deferred.is_empty(), "{report:?}");
    let busy = report.sealed_count > 0
        && report.flushed_hot
        && report.compact.is_some()
        && report.repriced.is_some()
        && report.gc.is_some()
        && report.reconciled_orphans > 0;
    assert_eq!(busy, what == "busy", "{report:?}");
    let uses = [(DUE, BY_PRICE_GEN)];
    case(format!("{what} tick"), rec.take(), &uses, &[MAINTENANCE, SPLITS, &[MERGE_LEASE], allowed])
}

#[tokio::test]
async fn audit_19_alarm_plan() {
    let idle = Fixture::new().await;
    plan_case(&idle, "idle").check(idle.meta());
    let busy = busy_fixture().await;
    plan_case(&busy, "busy").check(busy.meta());
}

#[tokio::test]
async fn audit_19_mailbox_expiry() {
    let h = limited_harness();
    h.clock.set(NOW_MS);
    let now = h.clock.now_ms();
    let old = now - pika_core::ws_state::RELAY_TTL_MS - 1;
    let from = json!({ "sessionId": "s-sender" }).to_string();
    let to = json!({ "sessionId": "s-target" }).to_string();
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO relay_events (id, at, from_json, to_json, mentions_json, status, urgent, hops, text) \
                 VALUES (?1, ?2, ?3, ?4, '[]', 'queued', 0, 0, 'old')",
                &[text("m-old"), SqlVal::Int(old), text(&from), text(&to)],
            )?;
            tx.execute(
                "INSERT INTO relay_mailbox (id, session_id, from_json, to_json, mentions_json, text, urgent, hops, sent_at) \
                 VALUES (?1, ?2, ?3, ?4, '[]', 'old', 0, 0, ?5)",
                &[text("m-old"), text("s-target"), text(&from), text(&to), SqlVal::Int(old)],
            )?;
            Ok(())
        })
        .unwrap();
    let rec = RecordingMeta::new(&h.meta);
    let expired = pika_backend::ws_hub::expire_relay_mailbox(
        &rec,
        Some(&h.ws),
        now,
        pika_core::ws_state::RELAY_TTL_MS,
    )
    .unwrap();
    assert_eq!(expired, 1);
    case(
        "mailbox expiry",
        rec.take(),
        &[(
            "SELECT id FROM relay_mailbox WHERE sent_at <= ?1",
            "SEARCH relay_mailbox USING INDEX idx_relay_mailbox_sent_at (sent_at<?)",
        )],
        &[&[NODES, RELAY_HANDLES]],
    )
    .check(&h.meta);
}

#[tokio::test]
async fn audit_19_alarm_tick() {
    let mut f = busy_fixture().await;
    tick_case(&f, "busy", BUSY_TICK).await.check(f.meta());
    // Until nothing is left over.
    for _ in 0..3 {
        f.h.clock.advance(MINUTE_MS);
        f.h.run_alarm(UID).await;
    }
    tick_case(&f, "idle", &[]).await.check(f.meta());
}

const BUSY_TICK: &[Allowed] = &[
    DAILY_PRUNING[0],
    DAILY_PRUNING[1],
    OLDEST_LEASE,
    REBOUND_REPO,
    allow("INSERT OR REPLACE INTO object_intents", "SCAN 2-ROW VALUES CLAUSE", "the rows of the statement, no table"),
    allow("INSERT OR REPLACE INTO object_intents", "SCAN 3-ROW VALUES CLAUSE", "the rows of the statement, no table"),
    allow("DELETE FROM flush_leases WHERE expires_at", "SCAN flush_leases", "one row for each running job"),
    allow("FROM flush_leases WHERE kind = 'flush'", "SCAN flush_leases", "one row for each running job"),
    allow("FROM flush_leases WHERE kind = 'merge'", "SCAN flush_leases", "one row for each running job"),
    allow("SELECT key, upload_id FROM object_intents", "SCAN object_intents", "one row for each upload that is not committed"),
    allow("SELECT key, upload_id FROM object_intents", "USE TEMP B-TREE FOR ORDER BY", "sorts the expired uploads"),
    MEMORY_NOTES_ARCHIVED,
    allow("UPDATE cloud_conversations SET logical_key", "SCAN cloud_conversations", "clears room keys of the few Bot conversations"),
];

const BY_STREAM_KEY: (&str, &str) =
    ("FROM streams WHERE key = ?1", "SEARCH streams USING INDEX sqlite_autoindex_streams_1 (key=?)");

const INGEST: &[Allowed] = &[
    allow("INSERT INTO search_hot", "SCAN 4-ROW VALUES CLAUSE", "the rows of the statement, no table"),
    allow("SELECT EXISTS(SELECT 1 FROM sessions s WHERE s.id = ?1", "SCAN CONSTANT ROW", "holds the subqueries, no table"),
];

async fn ingest_case(f: &mut Fixture) -> Case {
    f.append("herder:run-1", vec![run_started()]).await;
    let mut new = vec![session_hdr("new", TS, CWD), link_line("new", "root", "worker")];
    new.extend(turn(0));
    let queries = f
        .recorded_ingest(vec![("session:root", turn(1)), ("session:new", new), ("herder:run-1", vec![run_started()])])
        .await;
    case("ingest of one more batch", queries, &[BY_STREAM_KEY], &[INGEST, &[REBOUND_REPO], ANCESTORS_BY_ID])
}

/// The same on the Edge, where the Durable Object answers one call after the other.
async fn edge_ingest_case(f: &mut Fixture) -> Case {
    let batch: Batch = serde_json::from_value(f.batch(vec![("session:root", turn(2))])).unwrap();
    let (h, rec) = (&f.h, RecordingMeta::new(&f.h.meta));
    let heads = do_ingest_heads(&rec, &IngestHeadsReq::from_batch(&batch)).unwrap();
    let on_intents =
        |rows: &[ObjectIntentRow]| do_register_intents(&rec, RegisterIntentsReq { intents: rows.to_vec() });
    let prepared = worker_prepare_ingest(
        &h.engine_cfg, UID, &heads, &h.objs, &h.codec, &h.clock, &h.id_gen, batch, &on_intents, None,
    )
    .await
    .unwrap();
    let PrepareOutcome::Prepared(prepared) = prepared else { panic!("{prepared:?}") };
    let rpc = CommitBatchRpc::from_prepared(UID.into(), f.node_id.clone(), "plans".into(), None, prepared);
    let body = serde_json::to_vec(&rpc).unwrap();
    let (resp, _) = do_commit_batch(&h.engine_cfg, &rec, &h.codec, &h.clock, &h.prices, &h.sems, &body).await.unwrap();
    assert!(matches!(resp, CommitBatchRpcResp::Committed { .. }), "{resp:?}");
    case("ingest on the Edge", rec.take(), &[BY_STREAM_KEY], &[INGEST, &[REBOUND_REPO], ANCESTORS])
}

#[tokio::test]
async fn audit_19_ingest_of_one_more_batch() {
    let mut f = Fixture::new().await;
    ingest_case(&mut f).await.check(f.meta());
    edge_ingest_case(&mut f).await.check(f.meta());
}

// =========================================================================
// The tests notice a regression
// =========================================================================

/// The cases named in `expected` fail without `index`, and none fails with it. The plans are those of
/// an empty database, which shows that they do not depend on the rows.
fn assert_broken_without(index: &str, cases: &[Case], expected: &[&str]) {
    let meta = SqliteTestMeta::in_memory().unwrap();
    let intact: Vec<String> = cases.iter().flat_map(|c| c.problems(&meta)).collect();
    assert!(intact.is_empty(), "{}", intact.join("\n"));
    meta.tx(|tx| tx.execute_batch(&format!("DROP INDEX {index}"))).unwrap();
    for what in expected {
        let case = cases.iter().find(|c| c.what == *what).unwrap_or_else(|| panic!("no case {what:?}"));
        assert!(!case.problems(&meta).is_empty(), "{what} passes without {index}");
    }
}

#[tokio::test]
async fn audit_19_missing_index_fails_the_queries_that_need_it() {
    let f = Fixture::new().await;
    let cases = list_cases(&f);
    for (index, expected) in [
        ("sessions_kind_last", &["Owner list by kind", "Agent list by kind", "Public list by kind"][..]),
        ("sessions_project", &["Owner list by project", "Agent list by project"]),
        ("sessions_project_key", &["Owner list by key of a project", "Public list without a filter"]),
        ("sessions_repo_last", &["Owner list by repository"]),
        ("sessions_node", &["Owner list by node"]),
        ("sessions_node_project", &["Owner list by node and project"]),
        ("sessions_last", &["Owner list without a filter", "Agent list of roots", "Owner list by time", "Owner list after a cursor"]),
        ("session_links_dream", &["Agent list without a filter"]),
    ] {
        assert_broken_without(index, &cases, expected);
    }

    let cases = tree_cases(&f).await;
    for (index, expected) in [
        ("sessions_last", &["Owner tree without a session", "Public tree without a session"][..]),
        ("sessions_parent", &["Owner tree of a session", "Agent updates"]),
        ("session_links_parent", &["Owner trace", "Owner tree without a session"]),
    ] {
        assert_broken_without(index, &cases, expected);
    }

    let cases = hidden_set_cases(&f);
    for index in ["session_links_dream", "session_links_arena", "session_links_arena_flag", "sessions_parent"] {
        assert_broken_without(index, &cases, &["the hidden set", "lease of a local project"]);
    }
    assert_broken_without("sessions_repo_last", &cases, &["lease of a repository", "lease of a repository in two spellings"]);

    let mut f = Fixture::new().await;
    let cases = seal_cases(&mut f).await;
    assert_broken_without("streams_seal_due", &cases, &["due streams"]);
    let cases = search_cases(&mut f).await;
    assert_broken_without("session_links_dream", &cases, &["Agent search", "Public search by session"]);

    // The plan hands out what is due, so that the tick needs a database of its own.
    let cases =
        [plan_case(&busy_fixture().await, "busy"), tick_case(&busy_fixture().await, "busy", BUSY_TICK).await];
    for index in ["sessions_price_gen", "streams_seal_due", "idx_relay_mailbox_sent_at"] {
        assert_broken_without(index, &cases, &["plan of a busy alarm", "busy tick"]);
    }

    let h = limited_harness();
    let cases = [reprice_case(&h)];
    assert_broken_without("sessions_price_gen", &cases, &["repricing"]);
}

#[test]
fn audit_19_allowlist_cannot_become_empty_or_stale() {
    let meta = SqliteTestMeta::in_memory().unwrap();
    let query = |sql: &str| vec![Recorded { sql: sql.to_owned(), params: vec![], rows: vec![] }];
    let problem = |case: Case| match &case.problems(&meta)[..] {
        [one] => one.clone(),
        other => panic!("{other:?}"),
    };
    const SCAN: &[Allowed] = &[allow("FROM streams", "SCAN streams", "a test")];

    assert!(problem(case("nothing", vec![], &[], &[])).contains("no statement was recorded"));
    let walk = "SELECT meta FROM streams";
    assert!(problem(case("walk", query(walk), &[], &[])).contains("\"SCAN streams\" is not allowed"));
    assert!(case("walk", query(walk), &[], &[SCAN]).problems(&meta).is_empty());
    let search = "SELECT meta FROM streams WHERE id = 1";
    assert!(problem(case("search", query(search), &[], &[SCAN])).contains("is never used"));
    // An entry counts for its own query only.
    let other = case("other", query("SELECT meta FROM (streams)"), &[], &[SCAN]).problems(&meta);
    assert!(other.len() == 2 && other.iter().all(|p| p.contains("SCAN streams")), "{other:?}");
    // The first shortest stream: a `SEARCH` that looks at every one.
    let least = "SELECT MIN(length) FROM streams WHERE kind = 'session'";
    assert!(problem(case("least", query(least), &[], &[])).contains("\"SEARCH streams\" is not allowed"));
    let sort = "SELECT id FROM streams WHERE id < 9 ORDER BY meta";
    assert!(problem(case("sort", query(sort), &[], &[])).contains("USE TEMP B-TREE FOR ORDER BY"));
    let uses = [("FROM streams", "SEARCH streams USING INTEGER PRIMARY KEY (rowid=?)")];
    assert!(case("uses", query(search), &uses, &[]).problems(&meta).is_empty());
    assert!(problem(case("uses", query("SELECT 1 FROM streams WHERE key = 'k'"), &uses, &[])).contains("no \"SEARCH streams"));
    assert!(problem(case("uses", query(search), &[("FROM nodes", "SCAN nodes")], &[])).contains("no statement has"));
}

#[test]
fn audit_19_limits_of_durable_objects_are_in_force() {
    let h = limited_harness();
    h.exec("INSERT INTO sessions (sid, id, node_id) VALUES (1, 's', 'n')", &[]);
    let like = |bytes| refusal(&h.meta, "SELECT 1 FROM sessions WHERE id LIKE ?1", &[text(&"x".repeat(bytes))]);
    assert_eq!((refusal(&h.meta, &union_of(5), &[]), like(50)), (None, None));
    let compound = refusal(&h.meta, &union_of(6), &[]).expect("a sixth term");
    assert!(compound.contains("too many terms in compound SELECT"), "{compound}");
    let pattern = like(51).expect("a pattern of 51 bytes");
    assert!(pattern.contains("pattern too complex"), "{pattern}");
}

// =========================================================================
// 0.11.0 Control-Plane Tables & Indexes (`RFC-016` Phase A)
// =========================================================================

#[test]
fn audit_19_v011_control_plane_query_plans() {
    let h = limited_harness();
    let rec = RecordingMeta::new(&h.meta);

    // 1. Logical projects + M:N project_repos lookups use partial/secondary indexes.
    rec.read(|r| {
        let _ = catalog::resolve_legacy_physical_project_id(r, "repo:https://example.com/team/repo")?;
        let _ = catalog::resolve_project_key_rebind(r, "repo:https://example.com/team/repo")?;
        Ok(())
    })
    .unwrap();
    let proj_case = case(
        "0.11.0 project_repos lookups",
        rec.take(),
        &[
            (
                "FROM project_repos WHERE repo_key = ?1 AND is_legacy_default = 1",
                "SEARCH project_repos USING INDEX idx_project_repos_legacy_default (repo_key=?)",
            ),
            (
                "FROM project_repos WHERE repo_key = ?1 AND rebound_to IS NOT NULL",
                "SEARCH project_repos USING INDEX idx_project_repos_repo_key (repo_key=?)",
            ),
        ],
        &[&[REBOUND_REPO]],
    );
    proj_case.check(&h.meta);
    assert_broken_without("idx_project_repos_legacy_default", &[proj_case], &["0.11.0 project_repos lookups"]);

    // 2. Bot v2 control plane: due automations, due cloud aborts, waking waits, wait deadlines,
    //    webhook outbox expiry, bot conversations, and attention items.
    rec.read(|r| {
        let _ = catalog::list_bot_slugs(r, "bot_1")?;
        let _ = catalog::list_due_bot_automations(r, NOW_MS, 16)?;
        let _ = catalog::list_due_cloud_aborts(r, NOW_MS, 16)?;
        let _ = catalog::list_waking_waits(r, NOW_MS, 16)?;
        let _ = catalog::next_wait_deadline_ms(r)?;
        let _ = catalog::list_bot_conversations(r, "bot_1", true, 16)?;
        Ok(())
    })
    .unwrap();
    let bot_reads = case(
        "0.11.0 bot & waits indexed reads",
        rec.take(),
        &[
            ("FROM bot_slugs WHERE bot_id = ?1", "SEARCH bot_slugs USING INDEX idx_bot_slugs_bot_status (bot_id=?)"),
            (
                "FROM bot_automations a JOIN bots b ON b.bot_id = a.bot_id",
                "SEARCH a USING INDEX idx_bot_automations_next_run (next_run_at>? AND next_run_at<?)",
            ),
            (
                "FROM cloud_abort_outbox WHERE status = 'pending' AND next_retry_at <= ?1",
                "SEARCH cloud_abort_outbox USING INDEX idx_cloud_abort_outbox_pending_retry (next_retry_at<?)",
            ),
            (
                "FROM waits WHERE state IN ('waking_event', 'waking_deadline')",
                "SEARCH waits USING INDEX idx_waits_state_deadline (state=?)",
            ),
            (
                "SELECT MIN(deadline_ms) FROM waits WHERE state = 'active'",
                "SEARCH waits USING COVERING INDEX idx_waits_state_deadline (state=?)",
            ),
            (
                "FROM cloud_conversations WHERE bot_id = ?1",
                "SEARCH cloud_conversations USING INDEX idx_cloud_conversations_bot_active (bot_id=? AND lifecycle_state=?)",
            ),
        ],
        &[&[
            PLAN_WAKING_WAITS,
            allow(
                "FROM cloud_conversations WHERE bot_id = ?1",
                "USE TEMP B-TREE FOR ORDER BY",
                "sorts one bot's conversations by updated_at after idx_cloud_conversations_bot_active",
            ),
        ]],
    );
    bot_reads.check(&h.meta);
    for idx in [
        "idx_bot_slugs_bot_status",
        "idx_bot_automations_next_run",
        "idx_cloud_abort_outbox_pending_retry",
        "idx_waits_state_deadline",
        "idx_cloud_conversations_bot_active",
    ] {
        assert_broken_without(idx, std::slice::from_ref(&bot_reads), &["0.11.0 bot & waits indexed reads"]);
    }

    // 3. Write/maintenance queries on webhook outbox expiry, released archive sweep, and waits.
    rec.tx(|tx| {
        let _ = catalog::expire_bot_webhook_outbox(tx, NOW_MS)?;
        let _ = catalog::expire_released_cloud_archives_tx(tx, &h.engine_cfg, UID, NOW_MS, 16)?;
        Ok(())
    })
    .unwrap();
    let bot_maint = case(
        "0.11.0 outbox & released archive maintenance",
        rec.take(),
        &[
            (
                "UPDATE bot_webhook_outbox SET status = 'expired'",
                "SEARCH bot_webhook_outbox USING INDEX idx_bot_webhook_outbox_pending (expires_at<?)",
            ),
            (
                "FROM cloud_conversations WHERE lifecycle_state = 'released' AND archive_expires_at_ms <= ?1",
                "SEARCH cloud_conversations USING INDEX idx_cloud_conversations_list (lifecycle_state=?)",
            ),
        ],
        &[&[allow(
            "FROM cloud_conversations WHERE lifecycle_state = 'released' AND archive_expires_at_ms <= ?1",
            "USE TEMP B-TREE FOR ORDER BY",
            "searches idx_cloud_conversations_list on lifecycle_state = 'released', then sorts due rows",
        )]],
    );
    bot_maint.check(&h.meta);
    assert_broken_without(
        "idx_bot_webhook_outbox_pending",
        std::slice::from_ref(&bot_maint),
        &["0.11.0 outbox & released archive maintenance"],
    );
    assert_broken_without(
        "idx_cloud_conversations_list",
        &[bot_maint],
        &["0.11.0 outbox & released archive maintenance"],
    );

    // 4. `#room` delivery retry alarm & admission-bound hop reads (P1-6 / P1-8).
    rec.read(|r| {
        let _ = catalog::get_relay_cloud_delivery(r, "rcd_1")?;
        let _ = catalog::get_cloud_agent_turn_binding_by_admission(r, "adm_room_rcd_1")?;
        let _ = catalog::count_recent_bot_room_deliveries(r, "bot_1", "eng", 0)?;
        let _ = catalog::next_relay_cloud_delivery_retry_at(r)?;
        let _ = catalog::next_relay_cloud_delivery_retry_after(r, NOW_MS)?;
        let _ = catalog::next_cloud_abort_retry_after(r, NOW_MS)?;
        let _ = catalog::next_bot_automation_run_after(r, NOW_MS)?;
        Ok(())
    })
    .unwrap();
    let room_retry_reads = case(
        "0.11.0 room admission-hop & retry alarm reads",
        rec.take(),
        &[
            (
                "FROM relay_cloud_deliveries WHERE delivery_id = ?1",
                "SEARCH relay_cloud_deliveries USING PRIMARY KEY (delivery_id=?)",
            ),
            (
                "FROM cloud_agent_turn_bindings WHERE issuing_admission_id = ?1",
                "SEARCH cloud_agent_turn_bindings USING INDEX idx_cloud_agent_turn_bindings_admission (issuing_admission_id=?)",
            ),
            (
                "SELECT COUNT(*) FROM relay_cloud_deliveries WHERE bot_id = ?1 AND room = ?2 AND created_at > ?3",
                "SEARCH relay_cloud_deliveries USING COVERING INDEX idx_relay_cloud_deliveries_rate (bot_id=? AND room=? AND created_at>?)",
            ),
            (
                "SELECT MIN(next_retry_at) FROM relay_cloud_deliveries WHERE status IN ('pending', 'dispatched') AND next_retry_at >= ?1",
                "SEARCH relay_cloud_deliveries USING INDEX idx_relay_cloud_deliveries_due (next_retry_at>?)",
            ),
            (
                "SELECT MIN(next_retry_at) FROM relay_cloud_deliveries WHERE status IN ('pending', 'dispatched') AND next_retry_at > ?1",
                "SEARCH relay_cloud_deliveries USING INDEX idx_relay_cloud_deliveries_due (next_retry_at>?)",
            ),
            (
                "SELECT MIN(next_retry_at) FROM cloud_abort_outbox WHERE status = 'pending' AND next_retry_at > ?1",
                "SEARCH cloud_abort_outbox USING COVERING INDEX idx_cloud_abort_outbox_pending_retry (next_retry_at>?)",
            ),
            (
                "SELECT MIN(next_run_at) FROM bot_automations WHERE enabled = 1 AND revoked = 0 AND next_run_at IS NOT NULL AND next_run_at > ?1",
                "SEARCH bot_automations USING INDEX idx_bot_automations_next_run (next_run_at>?)",
            ),
        ],
        &[&[allow(
            "FROM cloud_agent_turn_bindings WHERE issuing_admission_id = ?1",
            "USE TEMP B-TREE FOR ORDER BY",
            "searches idx_cloud_agent_turn_bindings_admission for one admissionId (1-2 rows), then picks newest",
        )]],
    );
    room_retry_reads.check(&h.meta);
    for idx in [
        "idx_cloud_agent_turn_bindings_admission",
        "idx_relay_cloud_deliveries_rate",
        "idx_relay_cloud_deliveries_due",
        "idx_cloud_abort_outbox_pending_retry",
        "idx_bot_automations_next_run",
    ] {
        assert_broken_without(
            idx,
            std::slice::from_ref(&room_retry_reads),
            &["0.11.0 room admission-hop & retry alarm reads"],
        );
    }

    // 4b. Agent wake queue reads/claims use the partial wake index, never a full scan.
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_agent_inbox ( \
                    node_id, session_id, controller_gen, event_seq, conversation_id, bot_id, bot_epoch, \
                    human_hinted, handed_off, summary, payload_json, catalog_status, wake_status, \
                    occurrence_id, usage_recorded, created_at, updated_at, last_attempt_at, event_type \
                 ) VALUES ('node_plan','sess_plan',1,1,'cc_plan_wake','bot_1',1,0,0,'done','{}', \
                    'applied','pending','agent_ev:node_plan:sess_plan:1:1',0,?1,?1,NULL,'turn_settled')",
                &[SqlVal::Int(NOW_MS - 20_000)],
            )?;
            Ok(())
        })
        .unwrap();
    rec.read(|r| {
        let _ = catalog::list_pending_cloud_agent_wakes(r, NOW_MS, 16)?;
        let _ = catalog::next_delivery_retry_after_ms(r, NOW_MS)?;
        Ok(())
    })
    .unwrap();
    rec.tx(|tx| {
        let _ = catalog::claim_agent_wake_group_tx(tx, NOW_MS)?;
        Ok(())
    })
    .unwrap();
    let wake_reads = case(
        "agent wake queue partial-index reads and claims",
        rec.take(),
        &[],
        &[&[
            allow(
                "WHERE conversation_id IS ?1 AND wake_status IN ('pending', 'wake_in_flight')",
                "USE TEMP B-TREE FOR ORDER BY",
                "orders one conversation's waiting results by created_at after the conversation wake index",
            ),
            allow(
                "FROM cloud_agent_inbox WHERE wake_status IN ('pending', 'wake_in_flight') AND (CASE",
                "USE TEMP B-TREE FOR ORDER BY",
                "orders due wakes by last_attempt_at, created_at over the partial wake index",
            ),
        ]],
    );
    wake_reads.check(&h.meta);

    // 5. Unified `attention_items` & `attention_closed` monotonic cursor queries (`RFC-016` Phase C).
    h.meta
        .tx(|tx| {
            let open_item = catalog::AttentionItemRow {
                item_id: "att_plan_1".into(),
                kind: "bot_question".into(),
                conv_id: Some("cc_plan_1".into()),
                bot_id: Some("bot_1".into()),
                state: "open".into(),
                tool_name: None,
                frozen_policy_target_json: None,
                target_summary: Some("Pick env".into()),
                expires_at: None,
                proj_rev: 1,
                created_at: NOW_MS,
                updated_at: NOW_MS,
                source: "conv".into(),
                title: Some("Pick env".into()),
                body: None,
                metadata_json: None,
                resolution: None,
                resolved_at: None,
                node_id: None,
                doc_id: None,
                priority: "normal".into(),
                attention_seq: 0,
            };
            let _ = catalog::upsert_attention_item_monotone_tx(tx, &open_item)?;
            let closed_item = catalog::AttentionItemRow {
                item_id: "att_plan_2".into(),
                state: "resolved".into(),
                ..open_item
            };
            let _ = catalog::upsert_attention_item_monotone_tx(tx, &closed_item)?;
            Ok(())
        })
        .unwrap();

    rec.read(|r| {
        let delta_items = catalog::list_attention_items_filtered(
            r,
            &catalog::AttentionListFilter {
                since_seq: Some(0),
                limit: 50,
                ..Default::default()
            },
        )?;
        assert_eq!(delta_items.len(), 2);

        let all_items = catalog::list_attention_items_filtered(
            r,
            &catalog::AttentionListFilter {
                since_seq: None,
                limit: 50,
                ..Default::default()
            },
        )?;
        assert_eq!(all_items.len(), 2);

        let closed = catalog::list_attention_closed_since(r, 0, 50)?;
        assert_eq!(closed.len(), 1);
        Ok(())
    })
    .unwrap();

    let attention_reads = case(
        "0.11.0 attention_items & attention_closed seq delta reads",
        rec.take(),
        &[
            (
                "FROM attention_items WHERE attention_seq > ?1 ORDER BY attention_seq ASC, item_id ASC",
                "SEARCH attention_items USING INDEX idx_attention_items_seq (attention_seq>?)",
            ),
            (
                "FROM attention_items WHERE attention_seq > 0 ORDER BY attention_seq DESC, item_id DESC",
                "SEARCH attention_items USING INDEX idx_attention_items_seq (attention_seq>?)",
            ),
            (
                "FROM attention_closed WHERE attention_seq > ?1 ORDER BY attention_seq ASC, item_id ASC",
                "SEARCH attention_closed USING INDEX idx_attention_closed_seq (attention_seq>?)",
            ),
        ],
        &[],
    );
    attention_reads.check(&h.meta);
    for idx in ["idx_attention_items_seq", "idx_attention_closed_seq"] {
        assert_broken_without(
            idx,
            std::slice::from_ref(&attention_reads),
            &["0.11.0 attention_items & attention_closed seq delta reads"],
        );
    }

    // 6. Conversation-delete bounded attention close uses `idx_attention_items_conv` with zero TEMP B-TREE.
    rec.tx(|tx| {
        let closed = catalog::close_attention_items_for_conv_tx(
            tx,
            "cc_plan_1",
            "cancelled",
            Some("conversation_deleted"),
            NOW_MS + 100,
        )?;
        assert_eq!(closed.len(), 1);
        Ok(())
    })
    .unwrap();
    let attention_close = case(
        "0.11.0 attention_items close for deleted conversation",
        rec.take(),
        &[
            (
                "FROM attention_items WHERE conv_id = ?1",
                "SEARCH attention_items USING INDEX idx_attention_items_conv (conv_id=?)",
            ),
            (
                "FROM attention_items WHERE kind = 'agent_question' AND conv_id = ?1",
                "SEARCH attention_items USING INDEX idx_attention_items_conv (conv_id=?)",
            ),
        ],
        &[],
    );
    attention_close.check(&h.meta);
    assert_broken_without(
        "idx_attention_items_conv",
        &[attention_close],
        &["0.11.0 attention_items close for deleted conversation"],
    );

    // 7. `attention_closed` maintenance pruning & next-expiry lookup strictly use
    //    `idx_attention_closed_seq` (zero full scans or TEMP B-TREE, `RFC-017` Phase 2).
    rec.read(|r| {
        let next =
            catalog::next_attention_closed_prune_ms(r, catalog::ATTENTION_CLOSED_RETENTION_MS)?;
        assert!(next.is_some());
        Ok(())
    })
    .unwrap();
    rec.tx(|tx| {
        // `max_rows = 1` with 2 tombstones exercises both the count-cap (`cutoff_seq` + `excess_ids`)
        // and age-expiry (`old_rows`) queries in `prune_attention_closed_tx`.
        let pruned = catalog::prune_attention_closed_tx(
            tx,
            NOW_MS + catalog::ATTENTION_CLOSED_RETENTION_MS + 1_000,
            1,
            catalog::ATTENTION_CLOSED_RETENTION_MS,
        )?;
        assert_eq!(pruned, 2);
        Ok(())
    })
    .unwrap();
    let attention_prune = case(
        "0.11.0 attention_closed prune & next-deadline queries",
        rec.take(),
        &[
            (
                "SELECT closed_at FROM attention_closed WHERE attention_seq > 0 ORDER BY attention_seq ASC, item_id ASC LIMIT 1",
                "SEARCH attention_closed USING INDEX idx_attention_closed_seq (attention_seq>?)",
            ),
            (
                "SELECT attention_seq FROM attention_closed WHERE attention_seq > 0 ORDER BY attention_seq DESC, item_id DESC LIMIT 1 OFFSET ?1",
                "SEARCH attention_closed USING COVERING INDEX idx_attention_closed_seq (attention_seq>?)",
            ),
            (
                "SELECT item_id FROM attention_closed WHERE attention_seq <= ?1 ORDER BY attention_seq ASC, item_id ASC LIMIT ?2",
                "SEARCH attention_closed USING COVERING INDEX idx_attention_closed_seq (attention_seq<?)",
            ),
            (
                "SELECT item_id, closed_at FROM attention_closed WHERE attention_seq > 0 ORDER BY attention_seq ASC, item_id ASC LIMIT ?1",
                "SEARCH attention_closed USING INDEX idx_attention_closed_seq (attention_seq>?)",
            ),
        ],
        &[],
    );
    attention_prune.check(&h.meta);
    assert_broken_without(
        "idx_attention_closed_seq",
        &[attention_prune],
        &["0.11.0 attention_closed prune & next-deadline queries"],
    );

    // 8. Bot item questions (commit 9) and Agent question reads/writes (commit 16) use their
    //    indexes and never sort in a temporary B-tree.
    h.meta
        .tx(|tx| {
            let item_question = catalog::AttentionItemRow {
                item_id: "att_item_q_1".into(),
                kind: "bot_question".into(),
                conv_id: Some("cc_plan_1".into()),
                bot_id: Some("bot_1".into()),
                state: "open".into(),
                tool_name: Some("bot_ask".into()),
                frozen_policy_target_json: None,
                target_summary: None,
                expires_at: None,
                proj_rev: 1,
                created_at: NOW_MS,
                updated_at: NOW_MS,
                source: "conv".into(),
                title: Some("Which branch?".into()),
                body: None,
                metadata_json: Some(
                    json!({
                        "questions": [{"question": "Which branch?", "options": [{"label": "main"}, {"label": "feature"}]}],
                        "itemNo": 1
                    })
                    .to_string(),
                ),
                resolution: None,
                resolved_at: None,
                node_id: None,
                doc_id: None,
                priority: "normal".into(),
                attention_seq: 0,
            };
            let _ = catalog::upsert_attention_item_monotone_tx(tx, &item_question)?;
            let waiting = catalog::AttentionItemRow {
                item_id: "agentq_plan_wait".into(),
                kind: "agent_question".into(),
                conv_id: Some("cc_plan_1".into()),
                bot_id: Some("bot_1".into()),
                state: "with_bot".into(),
                tool_name: Some("ask_user".into()),
                frozen_policy_target_json: None,
                target_summary: None,
                expires_at: None,
                proj_rev: 1,
                created_at: NOW_MS - catalog::AGENT_QUESTION_OWNER_AFTER_MS - 1,
                updated_at: NOW_MS - catalog::AGENT_QUESTION_OWNER_AFTER_MS - 1,
                source: "node".into(),
                title: Some("Which branch?".into()),
                body: None,
                metadata_json: Some(
                    json!({
                        "questions": [{"question": "Which branch?", "options": [{"label": "main"}, {"label": "feature"}]}],
                        "agentId": "agent_plan",
                        "sessionId": "sess_q",
                        "requestId": "req_plan",
                        "controllerGen": 1,
                        "eventSeq": 7
                    })
                    .to_string(),
                ),
                resolution: None,
                resolved_at: None,
                node_id: Some("node_plan".into()),
                doc_id: None,
                priority: "normal".into(),
                attention_seq: 0,
            };
            let _ = catalog::upsert_attention_item_monotone_tx(tx, &waiting)?;
            let answered = catalog::AttentionItemRow {
                item_id: "agentq_plan_answered".into(),
                state: "answered".into(),
                metadata_json: Some(
                    json!({
                        "questions": [{"question": "Which branch?", "options": [{"label": "main"}, {"label": "feature"}]}],
                        "agentId": "agent_plan",
                        "sessionId": "sess_q",
                        "requestId": "req_plan_answered",
                        "controllerGen": 1,
                        "eventSeq": 8
                    })
                    .to_string(),
                ),
                ..waiting
            };
            let _ = catalog::upsert_attention_item_monotone_tx(tx, &answered)?;
            tx.execute(
                "INSERT INTO cloud_agent_inbox ( \
                    node_id, session_id, controller_gen, event_seq, conversation_id, bot_id, bot_epoch, \
                    human_hinted, handed_off, summary, payload_json, catalog_status, wake_status, \
                    occurrence_id, usage_recorded, created_at, updated_at, last_attempt_at, event_type, agent_id \
                 ) VALUES ('node_plan','sess_q',1,7,'cc_plan_1','bot_1',1,0,0,'question','{}', \
                    'applied','pending','agent_ev:node_plan:sess_q:1:7',0,?1,?1,NULL,'question_asked','agent_plan')",
                &[SqlVal::Int(NOW_MS)],
            )?;
            Ok(())
        })
        .unwrap();

    rec.read(|r| {
        let _ = catalog::questions_of_bot_item(r, "bot_1", 1, 20)?;
        let _ = catalog::list_open_bot_questions(r, "bot_1")?;
        let _ = catalog::with_bot_agent_questions_of_chat(r, "cc_plan_1")?;
        let _ = catalog::due_agent_questions(r, NOW_MS)?;
        let _ = catalog::next_agent_question_due_ms(r, NOW_MS)?;
        let _ = catalog::answered_agent_questions(r, "node_plan")?;
        let wake_row = catalog::get_cloud_agent_inbox_row(r, "node_plan", "sess_q", 1, 7)?
            .expect("seeded question wake");
        let question = catalog::get_attention_item(r, "agentq_plan_wait")?
            .expect("seeded agent question");
        let _ = catalog::agent_question_wake(r, &question)?;
        let _ = catalog::agent_question_for_wake(r, &wake_row)?;
        Ok(())
    })
    .unwrap();
    let agent_question_reads = case(
        "agent questions & Bot item questions reads",
        rec.take(),
        &[
            (
                "FROM attention_items WHERE bot_id = ?1 AND kind = 'bot_question'",
                "SEARCH attention_items USING INDEX idx_attention_items_bot_question (bot_id=?)",
            ),
            (
                "FROM attention_items INDEXED BY idx_attention_items_conv WHERE kind = 'agent_question' AND conv_id = ?1 AND state = 'with_bot'",
                "SEARCH attention_items USING INDEX idx_attention_items_conv (conv_id=?)",
            ),
            (
                "FROM attention_items WHERE kind = 'agent_question' AND state = 'with_bot' AND created_at <= ?1",
                "SEARCH attention_items USING INDEX idx_attention_items_agent_question_due (state=? AND created_at<?)",
            ),
            (
                "SELECT created_at FROM attention_items WHERE kind = 'agent_question' AND state = 'with_bot'",
                "SEARCH attention_items USING COVERING INDEX idx_attention_items_agent_question_due (state=?)",
            ),
            (
                "FROM attention_items WHERE kind = 'agent_question' AND node_id = ?1 AND state = 'answered'",
                "SEARCH attention_items USING INDEX idx_attention_items_agent_question_node (node_id=? AND state=?)",
            ),
            (
                "FROM attention_items INDEXED BY idx_attention_items_conv WHERE kind = 'agent_question' AND conv_id = ?1 AND node_id = ?2",
                "SEARCH attention_items USING INDEX idx_attention_items_conv (conv_id=?)",
            ),
            (
                "FROM cloud_agent_inbox WHERE node_id = ?1 AND session_id = ?2 AND controller_gen = ?3 AND event_seq = ?4",
                "SEARCH cloud_agent_inbox USING PRIMARY KEY (node_id=? AND session_id=? AND controller_gen=? AND event_seq=?)",
            ),
        ],
        &[],
    );
    agent_question_reads.check(&h.meta);
    for idx in [
        "idx_attention_items_bot_question",
        "idx_attention_items_agent_question_due",
        "idx_attention_items_agent_question_node",
    ] {
        assert_broken_without(
            idx,
            std::slice::from_ref(&agent_question_reads),
            &["agent questions & Bot item questions reads"],
        );
    }

    rec.tx(|tx| {
        let _ = catalog::hand_question_to_owner_tx(tx, "agentq_plan_wait", NOW_MS)?;
        Ok(())
    })
    .unwrap();
    let agent_question_hand = case(
        "agent question hand-over",
        rec.take(),
        &[
            (
                "FROM attention_items WHERE item_id = ?1",
                "SEARCH attention_items USING PRIMARY KEY (item_id=?)",
            ),
            (
                "UPDATE attention_items SET state = ?2, resolution = ?3",
                "SEARCH attention_items USING PRIMARY KEY (item_id=?)",
            ),
        ],
        &[],
    );
    agent_question_hand.check(&h.meta);

    rec.tx(|tx| {
        let _ = catalog::cancel_agent_questions_of_node_tx(tx, "node_plan", NOW_MS)?;
        Ok(())
    })
    .unwrap();
    let agent_question_cancel = case(
        "agent questions cancel for a removed node",
        rec.take(),
        &[
            (
                "FROM attention_items WHERE kind = 'agent_question' AND node_id = ?1",
                "SEARCH attention_items USING INDEX idx_attention_items_agent_question_node (node_id=?)",
            ),
            (
                "UPDATE attention_items SET state = ?2, resolution = ?3",
                "SEARCH attention_items USING PRIMARY KEY (item_id=?)",
            ),
        ],
        &[],
    );
    agent_question_cancel.check(&h.meta);
    assert_broken_without(
        "idx_attention_items_agent_question_node",
        &[agent_question_cancel],
        &["agent questions cancel for a removed node"],
    );

    rec.tx(|tx| {
        let _ = catalog::detach_agent_questions_tx(tx, None, Some("cc_plan_1"), NOW_MS)?;
        Ok(())
    })
    .unwrap();
    let agent_question_detach_chat = case(
        "agent questions detach for a deleted chat",
        rec.take(),
        &[
            (
                "FROM attention_items WHERE kind = 'agent_question' AND conv_id = ?1",
                "SEARCH attention_items USING INDEX idx_attention_items_conv (conv_id=?)",
            ),
            (
                "UPDATE attention_items SET conv_id = ?2, bot_id = ?3, state = ?4",
                "SEARCH attention_items USING PRIMARY KEY (item_id=?)",
            ),
        ],
        &[],
    );
    agent_question_detach_chat.check(&h.meta);

    rec.tx(|tx| {
        let _ = catalog::detach_agent_questions_tx(tx, Some("bot_1"), None, NOW_MS)?;
        Ok(())
    })
    .unwrap();
    let agent_question_detach_bot = case(
        "agent questions detach for a deleted Bot",
        rec.take(),
        &[
            (
                "FROM attention_items WHERE kind = 'agent_question' AND bot_id = ?1",
                "SEARCH attention_items USING INDEX idx_attention_items_bot_state (bot_id=?)",
            ),
            (
                "UPDATE attention_items SET conv_id = ?2, bot_id = ?3, state = ?4",
                "SEARCH attention_items USING PRIMARY KEY (item_id=?)",
            ),
        ],
        &[],
    );
    agent_question_detach_bot.check(&h.meta);
}
