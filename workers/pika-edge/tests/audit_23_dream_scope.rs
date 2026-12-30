//! A dream leases only sessions that it can read in the agent scope, and a commit moves no
//! checkpoint of a session that was hidden after the grant.

mod common;

use std::collections::{BTreeMap, BTreeSet};

use common::{WorkerHarness, body_str, json_body, user_msg};
use pika_backend::handlers::HttpResponse;
use pika_backend::memory::DREAM_SESSION_LIMIT;
use pika_core::catalog;
use pika_core::traits::{Meta, SqlVal};
use pika_core::util::local_project_key;
use serde_json::{Value, json};

const CWD: &str = "/w/dreamt";
const OTHER_CWD: &str = "/w/other";
const LEASE: &str = "/api/node/agent/memory/dream/lease";

// =========================================================================
// Helpers
// =========================================================================

/// One node with read access, and the scope of its project in `CWD`.
struct Fixture {
    h: WorkerHarness,
    node: String,
    token: String,
    auth: String,
    scope: String,
}

/// A granted lease: its id, and the id, `fromSeq`, and `toSeq` of each session in order.
struct Granted {
    id: String,
    sessions: Vec<(String, i64, i64)>,
}

impl Granted {
    fn ids(&self) -> Vec<&str> {
        self.sessions.iter().map(|(id, _, _)| id.as_str()).collect()
    }
}

fn text(v: &str) -> SqlVal {
    SqlVal::Text(v.to_owned())
}

fn opt_text(v: Option<&str>) -> SqlVal {
    v.map_or(SqlVal::Null, text)
}

fn session(id: &str, from_seq: i64, to_seq: i64) -> (String, i64, i64) {
    (id.to_owned(), from_seq, to_seq)
}

impl Fixture {
    async fn new() -> Self {
        let mut h = WorkerHarness::none_auth();
        // 2026-06-01T12:00:00Z, the day of the ingested sessions.
        h.clock.set(1_780_315_200_000);
        let (node, token) = h.create_node("dream-dev", true, None).await;
        let (auth, scope) = (format!("Bearer {token}"), local_project_key(&node, CWD));
        Self { h, node, token, auth, scope }
    }

    async fn post(&mut self, path: &str, body: Value) -> HttpResponse {
        self.h.post_json(path, vec![("authorization", &self.auth)], body).await
    }

    /// Records a session with two entries.
    async fn ingest(&mut self, id: &str, cwd: &str, parent: Option<&str>) {
        self.h.ingest_session(&self.token, id, cwd, parent, None, vec![]).await;
    }

    /// Records one more entry of a session.
    async fn append(&mut self, id: &str) {
        let key = format!("session:{id}");
        let offset = self.h.query_i64("SELECT length FROM streams WHERE key = ?1", &[text(&key)]);
        let line = user_msg(&format!("more-{id}"), "2026-06-01T11:00:00Z", "more");
        let stream = json!({ "key": key, "kind": "session", "offset": offset, "lines": [line] });
        let resp = self.h.ingest_batch(&self.auth, json!({ "streams": [stream] })).await;
        assert_eq!(resp.status, 200, "append to {id}: {}", body_str(&resp));
    }

    /// A row of `sessions` without a transcript, for shapes that ingest does not write.
    fn insert_row(&self, sid: i64, id: &str, parent: Option<&str>, entries: i64) {
        self.h.exec(
            "INSERT INTO sessions (sid, id, node_id, kind, last_at, entry_count, parent_session_id)
             VALUES (?1, ?2, ?3, 'agent', ?4, ?5, ?6)",
            &[
                SqlVal::Int(sid),
                text(id),
                text(&self.node),
                SqlVal::Int(1_000 + sid),
                SqlVal::Int(entries),
                opt_text(parent),
            ],
        );
    }

    async fn set_hidden(&mut self, id: &str, hidden: bool) {
        let path = format!("/api/v1/sessions/{id}");
        let resp = self.h.patch_json(&path, vec![], json!({ "hidden": hidden })).await;
        assert_eq!(resp.status, 200, "hidden={hidden} of {id}: {}", body_str(&resp));
    }

    async fn lease_of(&mut self, scope: &str) -> Granted {
        let resp = self.post(LEASE, json!({ "scopeKey": scope, "mode": "manual" })).await;
        assert_eq!(resp.status, 200, "lease of {scope}: {}", body_str(&resp));
        let granted = json_body(&resp);
        let sessions = granted["sessions"].as_array().unwrap().iter().map(|s| {
            let seq = |key: &str| s[key].as_i64().unwrap();
            session(s["id"].as_str().unwrap(), seq("fromSeq"), seq("toSeq"))
        });
        Granted {
            id: granted["lease"]["id"].as_str().unwrap().to_owned(),
            sessions: sessions.collect(),
        }
    }

    async fn lease(&mut self) -> Granted {
        let scope = self.scope.clone();
        self.lease_of(&scope).await
    }

    async fn release(&mut self, lease: Granted) {
        let path = format!("/api/node/agent/memory/dream/{}/release", lease.id);
        let resp = self.post(&path, json!({ "outcome": "aborted" })).await;
        assert_eq!(resp.status, 200, "release: {}", body_str(&resp));
    }

    /// Commits, and returns the batch, which must be the one that the owner then sees.
    async fn commit(&mut self, lease: &Granted, body: Value) -> Value {
        let path = format!("/api/node/agent/memory/dream/{}/commit", lease.id);
        let resp = self.post(&path, body).await;
        assert_eq!(resp.status, 200, "commit: {}", body_str(&resp));
        let batch = json_body(&resp)["batch"].clone();
        let path = format!("/api/v1/memory/batches?scope={}", self.scope);
        let batches = json_body(&self.h.get(&path).await)["batches"].clone();
        let stored = batches.as_array().unwrap().iter().find(|b| b["id"] == batch["id"]);
        assert_eq!(stored, Some(&batch), "the stored batch");
        batch
    }

    fn checkpoint(&self, id: &str) -> Option<i64> {
        let sql = "SELECT seq FROM memory_checkpoints WHERE scope_key = ?1 AND session_id = ?2";
        self.h
            .meta
            .read(|r| r.query_opt(sql, &[text(&self.scope), text(id)])?.map(|row| row.get_i64(0)).transpose())
            .unwrap()
    }

    /// Whether the agent scope reads the session.
    async fn readable(&mut self, id: &str) -> bool {
        let path = format!("/api/node/agent/sessions/{id}");
        let resp = self.h.get_auth(&path, &self.auth).await;
        match resp.status {
            200 => true,
            404 => false,
            status => panic!("{id}: {status} {}", body_str(&resp)),
        }
    }
}

// =========================================================================
// The lease
// =========================================================================

/// How a scope finds its sessions. Each case reaches one of the four lease statements, because no
/// other statement finds these sessions.
struct ScopeCase {
    what: &'static str,
    /// The key that the dream asks for.
    key: String,
    /// What the sessions have; the repositories by turns.
    project_key: Option<String>,
    project: Option<&'static str>,
    repositories: &'static [&'static str],
}

fn scope_cases(f: &Fixture) -> [ScopeCase; 4] {
    const REPO_KEY: &str = "repo:https://example.com/team/repo";
    let case = |what, key: &str| ScopeCase {
        what,
        key: key.to_owned(),
        project_key: None,
        project: None,
        repositories: &[],
    };
    let rebound = local_project_key(&f.node, OTHER_CWD);
    [
        ScopeCase {
            project_key: Some(f.scope.clone()),
            ..case("by project key", &f.scope)
        },
        // Only a key that was rebound leads to a scope of this older form.
        ScopeCase { project: Some("dreamt"), ..case("by local project and device", &rebound) },
        ScopeCase {
            repositories: &["https://example.com/team/repo.git"],
            ..case("by one spelling of the repository", REPO_KEY)
        },
        ScopeCase {
            repositories: &["https://example.com/team/repo", "https://example.com/team/repo.git"],
            ..case("by several spellings of the repository", REPO_KEY)
        },
    ]
}

impl ScopeCase {
    /// Inserts the sessions with their parents, the oldest first, each with one entry.
    fn insert(&self, f: &Fixture, sessions: &[(&str, Option<&str>)]) {
        if self.project.is_some() {
            let scope = format!("local:dreamt@{}", f.node);
            f.h.meta
                .tx(|tx| {
                    catalog::upsert_project_key_rebind(tx, &self.key, &scope, 1)?;
                    // Seed legacy physical scope row so `stored_scope` resolves to the legacy
                    // `local:<project>@<device>` key instead of a fresh logical `project:<id>`.
                    tx.execute(
                        "INSERT OR IGNORE INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, 'project', 'dreamt', 1, 1)",
                        &[text(&scope)],
                    )?;
                    Ok(())
                })
                .unwrap();
        }
        for (i, (id, parent)) in sessions.iter().enumerate() {
            let sid = i as i64 + 1;
            f.insert_row(sid, id, *parent, 1);
            let repository = self.repositories.get(i % self.repositories.len().max(1));
            f.h.exec(
                "UPDATE sessions SET project_key = ?2, project = ?3, repository = ?4 WHERE sid = ?1",
                &[
                    SqlVal::Int(sid),
                    opt_text(self.project_key.as_deref()),
                    opt_text(self.project),
                    opt_text(repository.copied()),
                ],
            );
        }
    }
}

#[tokio::test]
async fn audit_23_every_lease_statement_leaves_out_hidden_sessions_and_their_forks() {
    for i in 0..4 {
        let mut f = Fixture::new().await;
        let case = &scope_cases(&f)[i];
        let sessions = [("a", None), ("gone", None), ("gone-fork", Some("gone")), ("z", None)];
        case.insert(&f, &sessions);

        let lease = f.lease_of(&case.key).await;
        assert_eq!(lease.ids(), ["a", "gone", "gone-fork", "z"], "{}: nothing is hidden", case.what);
        f.release(lease).await;

        f.set_hidden("gone", true).await;
        assert!(!f.readable("gone").await && !f.readable("gone-fork").await);
        let lease = f.lease_of(&case.key).await;
        assert_eq!(lease.ids(), ["a", "z"], "{}: `gone` is hidden", case.what);
    }
}

#[tokio::test]
async fn audit_23_hidden_sessions_take_no_place_in_a_lease() {
    for i in 0..4 {
        let mut f = Fixture::new().await;
        let case = &scope_cases(&f)[i];
        let hidden: Vec<String> = (0..25).map(|i| format!("hidden-{i:02}")).collect();
        let visible: Vec<String> = (0..25).map(|i| format!("visible-{i:02}")).collect();
        let sessions: Vec<(&str, Option<&str>)> =
            hidden.iter().chain(&visible).map(|id| (id.as_str(), None)).collect();
        case.insert(&f, &sessions);
        for id in &hidden {
            f.set_hidden(id, true).await;
        }
        let lease = f.lease_of(&case.key).await;
        assert_eq!(lease.ids(), visible[..DREAM_SESSION_LIMIT], "{}", case.what);
    }
}

#[tokio::test]
async fn audit_23_auto_lease_with_only_hidden_activity_is_not_due() {
    let mut f = Fixture::new().await;
    f.ingest("gone", CWD, None).await;
    f.ingest("gone-fork", CWD, Some("gone")).await;
    f.set_hidden("gone", true).await;

    let auto = json!({ "scopeKey": f.scope, "mode": "auto" });
    let resp = f.post(LEASE, auto.clone()).await;
    assert_eq!(resp.status, 409, "{}", body_str(&resp));
    let refused = json_body(&resp);
    assert_eq!(refused["error"], "dream_not_due");
    assert_eq!(refused["details"], json!({ "reason": "no_activity", "retryAt": null }));
    assert_eq!(f.h.query_i64("SELECT COUNT(*) FROM memory_dream_leases", &[]), 0);

    // The refusal is only about the hidden sessions.
    f.set_hidden("gone", false).await;
    let resp = f.post(LEASE, auto).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    assert_eq!(json_body(&resp)["sessions"].as_array().unwrap().len(), 2);
}

// =========================================================================
// Generated families
// =========================================================================

/// splitmix64, so that every run builds the same families.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }
}

struct Member {
    id: String,
    parent: Option<String>,
    /// The agent type of its session link, and whether the link has the Arena flag.
    link: Option<(&'static str, bool)>,
    hidden_by_owner: bool,
    entries: i64,
    checkpoint: Option<i64>,
}

impl Member {
    fn generate(rng: &mut Rng, id: &str, ids: &[String]) -> Self {
        // Any session can be the parent, itself and later ones included, so cycles occur.
        let parent = match rng.below(10) {
            0 | 1 => None,
            2 => Some("unrecorded".to_owned()),
            _ => Some(rng.pick(ids).clone()),
        };
        let link = match rng.below(12) {
            0 | 1 => Some(("memory-dream", false)),
            2 => Some(("foreman-arena", false)),
            3 => Some(("worker", true)),
            4 => Some(("worker", false)),
            _ => None,
        };
        let entries = rng.below(5) as i64;
        let checkpoint = rng.chance(40).then(|| rng.below(5) as i64);
        Self { id: id.to_owned(), parent, link, hidden_by_owner: rng.chance(12), entries, checkpoint }
    }

    async fn insert(&self, f: &mut Fixture, sid: i64) {
        f.insert_row(sid, &self.id, self.parent.as_deref(), self.entries);
        let link = self.link.map(|(agent_type, arena)| {
            json!({ "agentType": agent_type, "parentSessionId": self.parent, "foremanArena": arena })
                .to_string()
        });
        f.h.exec(
            "UPDATE sessions SET project_key = ?2, link = ?3 WHERE sid = ?1",
            &[SqlVal::Int(sid), text(&f.scope), opt_text(link.as_deref())],
        );
        if let Some((agent_type, _)) = self.link {
            f.h.exec(
                "INSERT INTO session_links (sid, source, agent_type, data) VALUES (?1, 'entry', ?2, ?3)",
                &[SqlVal::Int(sid), text(agent_type), opt_text(link.as_deref())],
            );
        }
        if let Some(seq) = self.checkpoint {
            f.h.exec(
                "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, ?2, ?3)",
                &[text(&f.scope), text(&self.id), SqlVal::Int(seq)],
            );
        }
        if self.hidden_by_owner {
            f.set_hidden(&self.id, true).await;
        }
    }

    fn has_new_entries(&self) -> bool {
        self.entries > 0 && self.entries - 1 > self.checkpoint.unwrap_or(-1)
    }

    /// A child is a session whose link names its parent; a fork has a parent but no link.
    fn is_child(&self) -> bool {
        self.parent.is_some() && self.link.is_some()
    }

    fn is_dream(&self) -> bool {
        self.link.is_some_and(|(agent_type, _)| agent_type == "memory-dream")
    }

    fn is_arena(&self) -> bool {
        self.link.is_some_and(|(agent_type, flag)| flag || agent_type == "foreman-arena")
    }

    fn hides_itself(&self) -> bool {
        self.hidden_by_owner || self.is_dream() || self.is_arena()
    }

    fn is_on_a_cycle(&self, family: &[Member]) -> bool {
        let parent_of = |id: &str| family.iter().find(|m| m.id == id).and_then(|m| m.parent.as_deref());
        let mut current = self.parent.as_deref();
        for _ in family {
            match current {
                Some(id) if id == self.id => return true,
                Some(id) => current = parent_of(id),
                None => return false,
            }
        }
        false
    }
}

#[tokio::test]
async fn audit_23_leases_hold_what_the_agent_scope_reads_in_generated_families() {
    let mut rng = Rng(0x23_23_23);
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for case in 0..200 {
        let mut f = Fixture::new().await;
        // At most as many as fit into one lease.
        let ids: Vec<String> = (0..1 + rng.below(14)).map(|i| format!("s{:02}", i * 5 % 17)).collect();
        let family: Vec<Member> = ids.iter().map(|id| Member::generate(&mut rng, id, &ids)).collect();
        for (i, member) in family.iter().enumerate() {
            member.insert(&mut f, i as i64 + 1).await;
        }

        let lease = f.lease().await;
        let leased: BTreeSet<&str> = lease.ids().into_iter().collect();
        assert_eq!(leased.len(), lease.sessions.len(), "case {case}: no session twice");
        for member in &family {
            let id = member.id.as_str();
            let readable = f.readable(id).await;
            if leased.contains(id) {
                assert!(readable, "case {case}: {id} is leased, but answers 404");
                assert!(member.has_new_entries(), "case {case}: {id} is leased without new entries");
            } else if readable && !member.is_child() {
                assert!(!member.has_new_entries(), "case {case}: {id} is missing in the lease");
            }

            let unread = !readable && member.has_new_entries() && !member.is_child();
            for (what, holds) in [
                ("leased", leased.contains(id)),
                ("leased fork", leased.contains(id) && member.parent.is_some()),
                ("leased on a cycle", leased.contains(id) && member.is_on_a_cycle(&family)),
                ("hidden by the owner", unread && member.hidden_by_owner),
                ("dream", unread && member.is_dream()),
                ("Arena session", unread && member.is_arena()),
                ("descendant of a hidden session", unread && !member.hides_itself()),
                ("hidden on a cycle", unread && member.is_on_a_cycle(&family)),
            ] {
                *counts.entry(what).or_default() += usize::from(holds);
            }
        }
    }
    for (what, count) in &counts {
        assert!(*count >= 10, "only {count} generated sessions are: {what}, of {counts:?}");
    }
}

// =========================================================================
// The commit
// =========================================================================

#[tokio::test]
async fn audit_23_commit_keeps_the_checkpoint_of_a_session_hidden_after_the_grant() {
    for (hide_parent, earlier) in [(false, false), (false, true), (true, false), (true, true)] {
        let what = format!("hide the parent: {hide_parent}, an earlier checkpoint: {earlier}");
        let mut f = Fixture::new().await;
        // The parent is in another project, so that the lease holds only its fork.
        f.ingest("root", OTHER_CWD, None).await;
        f.ingest("gone", CWD, hide_parent.then_some("root")).await;
        f.ingest("kept", CWD, None).await;
        let (mut from, mut to) = (0, 1);
        if earlier {
            let lease = f.lease().await;
            f.commit(&lease, json!({ "sessions": ["gone", "kept"] })).await;
            f.release(lease).await;
            for id in ["gone", "kept"] {
                f.append(id).await;
            }
            (from, to) = (2, 2);
        }
        let before = f.checkpoint("gone");
        assert_eq!(before, earlier.then_some(1), "{what}");

        let lease = f.lease().await;
        assert_eq!(lease.sessions, [session("gone", from, to), session("kept", from, to)], "{what}");
        assert!(f.readable("gone").await, "{what}");
        let hidden = if hide_parent { "root" } else { "gone" };
        f.set_hidden(hidden, true).await;
        assert!(!f.readable("gone").await, "{what}");

        let batch = f.commit(&lease, json!({ "sessions": ["gone", "kept"] })).await;
        assert_eq!(batch["sessions"], json!(["kept"]), "{what}");
        assert_eq!(f.checkpoint("gone"), before, "{what}");
        assert_eq!(f.checkpoint("kept"), Some(to), "{what}");
        f.release(lease).await;

        let lease = f.lease().await;
        assert_eq!(lease.sessions, [], "{what}: a hidden session is not offered");
        f.release(lease).await;
        f.set_hidden(hidden, false).await;
        let lease = f.lease().await;
        assert_eq!(lease.sessions, [session("gone", from, to)], "{what}: offered again");
    }
}

#[tokio::test]
async fn audit_23_commit_stores_changes_when_every_leased_session_was_hidden() {
    let mut f = Fixture::new().await;
    f.ingest("one", CWD, None).await;
    f.ingest("two", CWD, None).await;
    let lease = f.lease().await;
    assert_eq!(lease.ids(), ["one", "two"]);
    for id in ["one", "two"] {
        f.set_hidden(id, true).await;
    }

    let change = json!({
        "op": "save", "expectedRevision": 0, "scope": "project", "category": "project",
        "title": "Kept note", "hook": "kept_hook", "body": "Read before the owner hid the session",
        "sources": [{ "sessionId": "one", "seq": 1 }],
    });
    let batch = f.commit(&lease, json!({ "sessions": ["one", "two"], "changes": [change] })).await;
    assert_eq!(batch["sessions"], json!([]));
    assert_eq!(batch["changes"].as_array().unwrap().len(), 1, "{batch}");
    assert_eq!((f.checkpoint("one"), f.checkpoint("two")), (None, None));

    let path = format!("/api/v1/memory/notes?scope={}", f.scope);
    let notes = json_body(&f.h.get(&path).await)["notes"].clone();
    assert_eq!(notes.as_array().unwrap().len(), 1, "{notes}");
    assert_eq!(notes[0]["id"], batch["changes"][0]["noteId"]);
    assert_eq!(notes[0]["title"], "Kept note");
    assert_eq!(notes[0]["sources"], json!([{ "sessionId": "one", "seq": 1 }]));
}

#[tokio::test]
async fn audit_23_repeated_commit_returns_the_stored_batch_after_a_session_was_hidden() {
    let mut f = Fixture::new().await;
    f.ingest("gone", CWD, None).await;
    f.ingest("kept", CWD, None).await;
    let lease = f.lease().await;
    let body = json!({ "commitId": "c1", "summary": "Both read", "sessions": ["gone", "kept"] });
    let batch = f.commit(&lease, body.clone()).await;
    assert_eq!(batch["sessions"], json!(["gone", "kept"]));

    f.set_hidden("gone", true).await;
    assert_eq!(f.commit(&lease, body).await, batch, "the batch as it was stored");
    assert_eq!((f.checkpoint("gone"), f.checkpoint("kept")), (Some(1), Some(1)));
    assert_eq!(f.h.query_i64("SELECT COUNT(*) FROM memory_dream_batches", &[]), 1);
}

#[tokio::test]
async fn audit_23_mn_project_dream_isolates_explicit_unscoped_and_other_project_transcripts() {
    let mut f = Fixture::new().await;
    let shared_repo = "https://github.com/acme/shared-core";
    let shared_repo_key = format!("repo:{shared_repo}");

    // Create two logical Projects sharing the same physical M:N Git repo:
    // Project A is the legacy default (`isLegacyDefault = true`), Project B is secondary (`false`).
    let proj_a_resp = f
        .h
        .post_json(
            "/api/v1/projects",
            vec![],
            json!({ "name": "Project A", "repos": [shared_repo_key] }),
        )
        .await;
    assert_eq!(proj_a_resp.status, 201, "{}", body_str(&proj_a_resp));
    let proj_a_id = json_body(&proj_a_resp)["id"].as_str().unwrap().to_owned();

    let proj_b_resp = f
        .h
        .post_json(
            "/api/v1/projects",
            vec![],
            json!({ "name": "Project B", "repos": [] }),
        )
        .await;
    assert_eq!(proj_b_resp.status, 201, "{}", body_str(&proj_b_resp));
    let proj_b_id = json_body(&proj_b_resp)["id"].as_str().unwrap().to_owned();

    let link_b = f
        .h
        .post_json(
            &format!("/api/v1/projects/{proj_b_id}/repos"),
            vec![],
            json!({ "repoKey": shared_repo_key, "isLegacyDefault": false }),
        )
        .await;
    assert_eq!(link_b.status, 200, "{}", body_str(&link_b));

    async fn ingest_with_meta(f: &mut Fixture, id: &str, cwd: &str, meta: Value) {
        let auth = f.auth.clone();
        let header = json!({
            "type": "session",
            "version": 3,
            "id": id,
            "timestamp": "2026-06-01T10:00:00Z",
            "cwd": cwd,
        })
        .to_string();
        let msg = user_msg(&format!("m-{id}"), "2026-06-01T10:01:00Z", format!("hello {id}"));
        let batch = json!({
            "streams": [{
                "key": format!("session:{id}"),
                "kind": "session",
                "offset": 0,
                "lines": [header, msg],
                "meta": meta,
            }]
        });
        let resp = f.h.ingest_batch(&auth, batch).await;
        assert_eq!(resp.status, 200, "ingest {id}: {}", body_str(&resp));
    }

    // 1. Explicitly bound to Project A in shared repo.
    ingest_with_meta(
        &mut f,
        "sess-a",
        CWD,
        json!({ "project": "shared-core", "repository": shared_repo, "projectId": proj_a_id }),
    )
    .await;
    // 2. Explicitly bound to Project B in shared repo.
    ingest_with_meta(
        &mut f,
        "sess-b",
        CWD,
        json!({ "project": "shared-core", "repository": shared_repo, "projectId": proj_b_id }),
    )
    .await;
    // 3. Explicitly Unscoped (`projectId: null`) in shared repo.
    ingest_with_meta(
        &mut f,
        "sess-unscoped",
        CWD,
        json!({ "project": "shared-core", "repository": shared_repo, "projectId": Value::Null }),
    )
    .await;
    // 4. Legacy unbound (`projectId` omitted) in shared repo.
    ingest_with_meta(
        &mut f,
        "sess-legacy",
        CWD,
        json!({ "project": "shared-core", "repository": shared_repo }),
    )
    .await;
    // 5. Explicitly bound to Project B from a non-Git folder outside `project_repos`.
    ingest_with_meta(
        &mut f,
        "sess-b-nongit",
        "/tmp/plain-docs",
        json!({ "projectId": proj_b_id }),
    )
    .await;

    // Dream for Project B MUST see ONLY Project B transcripts — never Project A, Unscoped, or legacy default!
    let lease_b = f.lease_of(&format!("project:{proj_b_id}")).await;
    let ids_b: BTreeSet<&str> = lease_b.ids().into_iter().collect();
    assert_eq!(ids_b, BTreeSet::from(["sess-b", "sess-b-nongit"]));
    f.release(lease_b).await;

    // Dream for Project A (`is_legacy_default = 1`) preserves legacy unbound rows while strictly
    // excluding Project B and explicitly Unscoped transcripts!
    let lease_a = f.lease_of(&format!("project:{proj_a_id}")).await;
    let ids_a: BTreeSet<&str> = lease_a.ids().into_iter().collect();
    assert_eq!(ids_a, BTreeSet::from(["sess-a", "sess-legacy"]));
    f.release(lease_a).await;

    // Metadata-only update (simulating Assign rebinding `sess-a` -> `proj_b`, then -> `null` Unscoped).
    let sess_a_len = f.h.query_i64("SELECT length FROM streams WHERE key = 'session:sess-a'", &[]);
    let rebind_b = f
        .h
        .ingest_batch(
            &f.auth,
            json!({
                "streams": [{
                    "key": "session:sess-a",
                    "kind": "session",
                    "offset": sess_a_len,
                    "lines": [],
                    "meta": { "project": "shared-core", "repository": shared_repo, "projectId": proj_b_id },
                }]
            }),
        )
        .await;
    assert_eq!(rebind_b.status, 200, "{}", body_str(&rebind_b));

    let lease_b2 = f.lease_of(&format!("project:{proj_b_id}")).await;
    assert_eq!(
        lease_b2.ids().into_iter().collect::<BTreeSet<_>>(),
        BTreeSet::from(["sess-a", "sess-b", "sess-b-nongit"])
    );
    f.release(lease_b2).await;
    let lease_a2 = f.lease_of(&format!("project:{proj_a_id}")).await;
    assert_eq!(lease_a2.ids(), vec!["sess-legacy"]);
    f.release(lease_a2).await;

    let rebind_unscoped = f
        .h
        .ingest_batch(
            &f.auth,
            json!({
                "streams": [{
                    "key": "session:sess-a",
                    "kind": "session",
                    "offset": sess_a_len,
                    "lines": [],
                    "meta": { "project": "shared-core", "repository": shared_repo, "projectId": Value::Null },
                }]
            }),
        )
        .await;
    assert_eq!(rebind_unscoped.status, 200, "{}", body_str(&rebind_unscoped));

    let lease_b3 = f.lease_of(&format!("project:{proj_b_id}")).await;
    assert_eq!(
        lease_b3.ids().into_iter().collect::<BTreeSet<_>>(),
        BTreeSet::from(["sess-b", "sess-b-nongit"])
    );
    f.release(lease_b3).await;
    let lease_a3 = f.lease_of(&format!("project:{proj_a_id}")).await;
    assert_eq!(lease_a3.ids(), vec!["sess-legacy"]);
    f.release(lease_a3).await;
}
