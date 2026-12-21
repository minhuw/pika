use std::collections::{BTreeMap, HashSet};
use std::sync::Mutex;

use pika_core::traits::{IdGen, Meta, MetaRead, MetaTx, SqlRow, SqlVal};
use serde_json::{Value, json};

use super::nodes::handle_node_ws_frame;
use super::*;

struct StubMeta {
    channels: Vec<(String, String, String)>,
    node_ids: Vec<String>,
}

struct StubTx<'a> {
    channels: &'a Vec<(String, String, String)>,
    node_ids: &'a Vec<String>,
}

impl MetaRead for StubTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("FROM node_channels") {
            let cid = match params.first() {
                Some(SqlVal::Text(s)) => s.as_str(),
                _ => "",
            };
            return Ok(self
                .channels
                .iter()
                .filter(|(_, n, c)| n == cid || c == cid)
                .map(|(ch, n, c)| {
                    SqlRow(vec![
                        SqlVal::Text(ch.clone()),
                        SqlVal::Text(n.clone()),
                        SqlVal::Text(c.clone()),
                    ])
                })
                .collect());
        }
        Ok(Vec::new())
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        if sql.contains("FROM nodes WHERE id") {
            let nid = match params.first() {
                Some(SqlVal::Text(s)) => s.as_str(),
                _ => "",
            };
            if self.node_ids.iter().any(|id| id == nid) {
                return Ok(Some(SqlRow(vec![SqlVal::Int(1)])));
            }
        }
        if sql.contains("SELECT COUNT(*) FROM node_channels") {
            return Ok(Some(SqlRow(vec![SqlVal::Int(0)])));
        }
        if sql.contains("SELECT channel, node_id, node_conn_id, client_conn_id") {
            let ch_id = match params.first() {
                Some(SqlVal::Text(s)) => s.as_str(),
                _ => "",
            };
            if let Some((ch, n_cid, c_cid)) = self.channels.iter().find(|(ch, _, _)| ch == ch_id) {
                return Ok(Some(SqlRow(vec![
                    SqlVal::Text(ch.clone()),
                    SqlVal::Text("node-1".to_owned()),
                    SqlVal::Text(n_cid.clone()),
                    SqlVal::Text(c_cid.clone()),
                    SqlVal::Null,
                    SqlVal::Null,
                    SqlVal::Int(1),
                    SqlVal::Int(1),
                ])));
            }
        }
        Ok(None)
    }
}

impl MetaTx for StubTx<'_> {
    fn execute(&mut self, _sql: &str, _params: &[SqlVal]) -> anyhow::Result<usize> {
        Ok(0)
    }

    fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

impl Meta for StubMeta {
    fn read<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
    {
        let tx = StubTx {
            channels: &self.channels,
            node_ids: &self.node_ids,
        };
        f(&tx)
    }

    fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
    {
        let mut tx = StubTx {
            channels: &self.channels,
            node_ids: &self.node_ids,
        };
        f(&mut tx)
    }
}

struct FixedIdGen;
impl IdGen for FixedIdGen {
    fn random_u128(&self) -> u128 {
        0x0123_4567_89ab_cdef_fedc_ba98_7654_3210
    }
}

#[derive(Default)]
struct RecordingTransport {
    atts: Mutex<BTreeMap<String, WsAttachment>>,
    sent: Mutex<Vec<(String, String)>>,
    closed: Mutex<Vec<(String, u16, String)>>,
    dead_conns: Mutex<HashSet<String>>,
}

impl WsTransport for RecordingTransport {
    fn send_text(&self, conn_id: &str, text: &str) -> bool {
        if self.dead_conns.lock().unwrap().contains(conn_id) {
            return false;
        }
        self.sent
            .lock()
            .unwrap()
            .push((conn_id.to_owned(), text.to_owned()));
        true
    }

    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
        self.closed
            .lock()
            .unwrap()
            .push((conn_id.to_owned(), code, reason.to_owned()));
        true
    }

    fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
        self.atts
            .lock()
            .unwrap()
            .insert(conn_id.to_owned(), att.clone());
    }

    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
        self.atts.lock().unwrap().get(conn_id).cloned()
    }

    fn list_conns(&self) -> Vec<(String, WsAttachment)> {
        self.atts
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
        self.atts
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, v)| v.tags().iter().any(|t| t == tag))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
}

fn make_att(conn_id: &str, kind: WsKind) -> WsAttachment {
    WsAttachment {
        conn_id: conn_id.to_owned(),
        kind,
        accepted_at_ms: 1,
        last_seen_ms: 1,
        hello_done: true,
        node_id: None,
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
    }
}

#[test]
fn on_ws_close_emits_string_channel_close_codes() {
    let meta = StubMeta {
        channels: vec![
            (
                "ch-1".to_owned(),
                "node-1".to_owned(),
                "browser-1".to_owned(),
            ),
            (
                "ch-2".to_owned(),
                "node-2".to_owned(),
                "browser-2".to_owned(),
            ),
        ],
        node_ids: vec![],
    };
    let transport = RecordingTransport::default();
    transport.update_attachment("node-1", &make_att("node-1", WsKind::Node));
    transport.update_attachment("browser-2", &make_att("browser-2", WsKind::NodeBrowser));

    on_ws_close(&meta, &transport, "node-1").unwrap();
    on_ws_close(&meta, &transport, "browser-2").unwrap();

    let sent = transport.sent.lock().unwrap();
    let close_frames: Vec<(String, Value)> = sent
        .iter()
        .filter_map(|(peer, raw)| {
            let v: Value = serde_json::from_str(raw).ok()?;
            (v["type"] == "close").then(|| (peer.clone(), v))
        })
        .collect();

    assert_eq!(close_frames.len(), 2);
    assert_eq!(close_frames[0].0, "browser-1");
    assert_eq!(close_frames[0].1["channel"], "ch-1");
    assert_eq!(
        close_frames[0].1["code"],
        Value::String("node_offline".to_owned())
    );

    assert_eq!(close_frames[1].0, "node-2");
    assert_eq!(close_frames[1].1["channel"], "ch-2");
    assert_eq!(
        close_frames[1].1["code"],
        Value::String("client_gone".to_owned())
    );
}

#[test]
fn open_prefers_newest_node_agent_and_refuses_when_all_sockets_dead() {
    let meta = StubMeta {
        channels: vec![],
        node_ids: vec!["node-1".to_owned()],
    };
    let transport = RecordingTransport::default();
    let mut old_agent = make_att("agent-old", WsKind::Node);
    old_agent.node_id = Some("node-1".to_owned());
    old_agent.accepted_at_ms = 100;
    let mut new_agent = make_att("agent-new", WsKind::Node);
    new_agent.node_id = Some("node-1".to_owned());
    new_agent.accepted_at_ms = 200;
    let browser = make_att("browser-1", WsKind::NodeBrowser);

    transport.update_attachment("agent-old", &old_agent);
    transport.update_attachment("agent-new", &new_agent);
    transport.update_attachment("browser-1", &browser);

    handle_node_ws_frame(
        &meta,
        &transport,
        &FixedIdGen,
        &browser,
        "open",
        &json!({"type": "open", "ref": "open-1", "node": "node-1"}),
        300,
    )
    .unwrap();

    {
        let sent = transport.sent.lock().unwrap();
        assert_eq!(sent.len(), 2);
        // Node receives `open` on the newest socket BEFORE browser receives `opened`.
        assert_eq!(sent[0].0, "agent-new");
        let node_frame: Value = serde_json::from_str(&sent[0].1).unwrap();
        assert_eq!(node_frame["type"], "open");
        assert_eq!(sent[1].0, "browser-1");
        let browser_frame: Value = serde_json::from_str(&sent[1].1).unwrap();
        assert_eq!(browser_frame["type"], "opened");
    }

    // When all candidate node sockets fail `send_text`, browser gets `refused` (`node_offline`), never `opened`.
    transport.sent.lock().unwrap().clear();
    transport
        .dead_conns
        .lock()
        .unwrap()
        .insert("agent-old".to_owned());
    transport
        .dead_conns
        .lock()
        .unwrap()
        .insert("agent-new".to_owned());

    handle_node_ws_frame(
        &meta,
        &transport,
        &FixedIdGen,
        &browser,
        "open",
        &json!({"type": "open", "ref": "open-2", "node": "node-1"}),
        400,
    )
    .unwrap();

    let sent = transport.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "browser-1");
    let browser_frame: Value = serde_json::from_str(&sent[0].1).unwrap();
    assert_eq!(browser_frame["type"], "refused");
    assert_eq!(browser_frame["code"], "node_offline");
}

#[test]
fn frame_closes_channel_immediately_when_peer_socket_send_fails() {
    let meta = StubMeta {
        channels: vec![(
            "ch-live".to_owned(),
            "agent-dead".to_owned(),
            "browser-1".to_owned(),
        )],
        node_ids: vec!["node-1".to_owned()],
    };
    let transport = RecordingTransport::default();
    let browser = make_att("browser-1", WsKind::NodeBrowser);
    transport.update_attachment("browser-1", &browser);
    transport
        .dead_conns
        .lock()
        .unwrap()
        .insert("agent-dead".to_owned());

    handle_node_ws_frame(
        &meta,
        &transport,
        &FixedIdGen,
        &browser,
        "frame",
        &json!({"type": "frame", "channel": "ch-live", "body": {"t": "hs1"}}),
        500,
    )
    .unwrap();

    let sent = transport.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "browser-1");
    let close_frame: Value = serde_json::from_str(&sent[0].1).unwrap();
    assert_eq!(close_frame["type"], "close");
    assert_eq!(close_frame["channel"], "ch-live");
    assert_eq!(close_frame["code"], "node_offline");
}

#[test]
fn fast_ws_envelope_tolerates_non_string_channel_and_type_fields() {
    struct FixedClock(i64);
    impl pika_core::traits::Clock for FixedClock {
        fn now_ms(&self) -> i64 {
            self.0
        }
    }

    let meta = StubMeta {
        channels: vec![],
        node_ids: vec!["node-1".to_owned()],
    };
    let transport = RecordingTransport::default();
    let browser = make_att("browser-tol", WsKind::NodeBrowser);
    transport.update_attachment("browser-tol", &browser);

    // Valid JSON frames with non-string `channel` or `type` must NOT disconnect with 4400.
    for frame in [
        r#"{"type":"future_event","channel":{"nested":1},"extra":true}"#,
        r#"{"type":42,"channel":[1,2,3]}"#,
        r#"{"type":"frame","channel":123,"body":{"cipher":"x"}}"#,
    ] {
        on_ws_message(
            &meta,
            &transport,
            &FixedClock(200),
            &FixedIdGen,
            "browser-tol",
            frame,
        )
        .unwrap();
        assert!(
            transport.closed.lock().unwrap().is_empty(),
            "tolerant reader must not close socket on valid JSON frame: {frame}"
        );
    }

    // Genuine invalid JSON still closes the socket with 4400 invalid_json.
    on_ws_message(
        &meta,
        &transport,
        &FixedClock(200),
        &FixedIdGen,
        "browser-tol",
        "{not-json",
    )
    .unwrap();
    assert_eq!(
        *transport.closed.lock().unwrap(),
        vec![("browser-tol".to_owned(), WS_CLOSE_BAD_FRAME, "invalid_json".to_owned())]
    );
}
