use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use pika_core::fold::TITLE_CHARS;
use pika_core::read_pin::ReadScope;
use pika_core::redact::{PikaScope, scrub_cut_text};
use pika_core::sql_params;
use pika_core::traits::{Meta, MetaRead, SqlRow};
use pika_core::util::cut_chars;
use serde::Serialize;
use serde_json::{Value, json};

use super::sessions::{SUMMARY_AFTER_IDX, SUMMARY_COLUMNS, SessionSummary, summary_from_row_inner};
use super::{
    ReadError, is_row_visible_in_scope, load_device_names_tx, load_published_projects_tx,
    map_mem_pool_err,
};

const MAX_TREE_NODES: usize = 2000;
const MAX_TREE_DEPTH: usize = 32;

fn scrub_cut_for_scope(s: &str, scope: ReadScope, max_chars: usize) -> String {
    let clipped = cut_chars(s, max_chars);
    if scope == ReadScope::Owner {
        clipped.to_owned()
    } else {
        scrub_cut_text(clipped).into_owned()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TreeNodeInternal {
    #[serde(flatten)]
    summary: SessionSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_tool_call_id: Option<String>,
    depth: usize,
}

fn tree_node_from_row(
    r: &SqlRow,
    names: &HashMap<String, String>,
    depth: usize,
) -> anyhow::Result<TreeNodeInternal> {
    Ok(TreeNodeInternal {
        summary: summary_from_row_inner(r, names, true)?,
        parent_tool_call_id: r.get_opt_str(SUMMARY_AFTER_IDX)?.map(str::to_owned),
        depth,
    })
}

fn query_tree_node_by_id(
    tx: &dyn MetaRead,
    published: &BTreeSet<String>,
    names: &HashMap<String, String>,
    scope: ReadScope,
    id: &str,
    depth: usize,
) -> anyhow::Result<Option<TreeNodeInternal>> {
    let Some(r) = tx.query_opt(
        &format!(
            "SELECT {SUMMARY_COLUMNS}, l.parent_tool_call_id, s.sid \
             FROM sessions s LEFT JOIN session_links l ON l.sid = s.sid \
             WHERE s.id = ?1"
        ),
        sql_params!(id),
    )?
    else {
        return Ok(None);
    };
    if !is_row_visible_in_scope(
        tx,
        published,
        r.get_i64(SUMMARY_AFTER_IDX + 1)?,
        r.get_str(0)?,
        r.get_opt_str(20)?,
        scope,
    )? {
        return Ok(None);
    }
    Ok(Some(tree_node_from_row(&r, names, depth)?))
}

struct TreeWalker<'a> {
    tx: &'a dyn MetaRead,
    published: &'a BTreeSet<String>,
    names: &'a HashMap<String, String>,
    scope: ReadScope,
    path: &'a HashSet<String>,
    visited: HashSet<String>,
    nodes: Vec<TreeNodeInternal>,
    truncated: bool,
}

impl TreeWalker<'_> {
    fn visit(&mut self, node: TreeNodeInternal) -> anyhow::Result<()> {
        let id = node.summary.id.clone();
        let depth = node.depth;
        self.visited.insert(id.clone());
        let idx = self.nodes.len();
        self.nodes.push(node);
        let child_rows = self.tx.query(
            &format!(
                "SELECT {SUMMARY_COLUMNS}, l.parent_tool_call_id, s.sid \
                 FROM sessions s LEFT JOIN session_links l ON l.sid = s.sid \
                 WHERE s.parent_session_id = ?1 \
                 ORDER BY s.started_at IS NULL, s.started_at, s.id"
            ),
            sql_params!(&id),
        )?;
        let mut visible_children = Vec::new();
        for r in child_rows {
            if !is_row_visible_in_scope(
                self.tx,
                self.published,
                r.get_i64(SUMMARY_AFTER_IDX + 1)?,
                r.get_str(0)?,
                r.get_opt_str(20)?,
                self.scope,
            )? {
                continue;
            }
            visible_children.push(tree_node_from_row(&r, self.names, depth + 1)?);
        }
        if self.scope != ReadScope::Owner {
            self.nodes[idx].summary.child_count = visible_children.len() as i64;
        }
        for child in visible_children {
            if self.visited.contains(&child.summary.id) {
                continue;
            }
            if !self.path.contains(&child.summary.id)
                && (child.depth > MAX_TREE_DEPTH || self.nodes.len() >= MAX_TREE_NODES)
            {
                self.truncated = true;
                continue;
            }
            self.visit(child)?;
        }
        Ok(())
    }
}

pub fn handle_tree<M: Meta>(
    meta: &M,
    scope: ReadScope,
    session_id: Option<&str>,
) -> Result<Value, ReadError> {
    let root_filter = session_id.map(str::to_owned);
    meta.read(|tx| {
        let published = load_published_projects_tx(tx)?;
        if let Some(ref target_id) = root_filter {
            let names = load_device_names_tx(tx)?;
            let Some(mut root) =
                query_tree_node_by_id(tx, &published, &names, scope, target_id, 0)?
            else {
                return Ok(None);
            };
            let mut path: HashSet<String> = HashSet::from([root.summary.id.clone()]);
            let mut truncated = false;
            while let Some(parent_id) = root.summary.parent_session_id.clone() {
                if path.contains(&parent_id) {
                    break;
                }
                let Some(parent_node) =
                    query_tree_node_by_id(tx, &published, &names, scope, &parent_id, 0)?
                else {
                    break;
                };
                if path.len() > MAX_TREE_DEPTH {
                    truncated = true;
                    break;
                }
                path.insert(parent_id);
                root = parent_node;
            }
            let root_id = root.summary.id.clone();
            let mut walker = TreeWalker {
                tx,
                published: &published,
                names: &names,
                scope,
                path: &path,
                visited: HashSet::new(),
                nodes: Vec::new(),
                truncated,
            };
            walker.visit(root)?;
            let mut nodes = walker.nodes;
            let truncated = walker.truncated;

            if scope != ReadScope::Owner {
                let visible_ids: HashSet<String> =
                    nodes.iter().map(|n| n.summary.id.clone()).collect();
                if scope == ReadScope::Public {
                    for node in &mut nodes {
                        node.summary.link = None;
                    }
                }
                let mut s = PikaScope::new();
                for node in &mut nodes {
                    s.cut_text(&mut node.summary.title, TITLE_CHARS);
                    if let Some(ref mut link) = node.summary.link {
                        s.content(link);
                    }
                }
                // Response-scoped, fail-closed (`RFC-009` §3.3): lifted out of `meta.read` as a
                // `ReadError` so overflow is `503 scope_limit_exceeded`, never `500`.
                if let Err(e) = s.finish() {
                    return Ok(Some(Err(map_mem_pool_err(e))));
                }
                for node in &mut nodes {
                    if let Some(ref pid) = node.summary.parent_session_id
                        && !visible_ids.contains(pid)
                    {
                        node.summary.parent_session_id = None;
                        node.parent_tool_call_id = None;
                    }
                    node.summary.herder_run_id = None;
                }
            }

            let mut out = json!({
                "rootId": root_id,
                "nodes": nodes,
            });
            if truncated {
                out["truncated"] = json!(true);
            }
            return Ok(Some(Ok(out)));
        }

        let link_rows = tx.query(
            "SELECT sl.parent_session_id, s.sid, s.id, sl.kind, s.project, s.project_key \
             FROM session_links sl JOIN sessions s ON s.sid = sl.sid \
             WHERE sl.parent_session_id IS NOT NULL",
            &[],
        )?;
        let mut children_map: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for r in link_rows {
            let p = r.get_str(0)?.to_owned();
            let c_sid = r.get_i64(1)?;
            let c_id = r.get_str(2)?.to_owned();
            let kind = r.get_opt_str(3)?.map(str::to_owned);
            let c_pkey = r.get_opt_str(5)?;
            if !is_row_visible_in_scope(tx, &published, c_sid, &c_id, c_pkey, scope)? {
                continue;
            }
            children_map.entry(p).or_default().push(json!({
                "session_id": c_id,
                "kind": kind,
            }));
        }
        let rows = tx.query(
            "SELECT sid, id, project, project_key, title, started_at FROM sessions WHERE parent_session_id IS NULL ORDER BY last_at DESC LIMIT 200",
            &[],
        )?;
        let mut roots = Vec::new();
        for r in rows {
            let sid = r.get_i64(0)?;
            let ext_id = r.get_str(1)?.to_owned();
            let proj = r.get_opt_str(2)?;
            let pkey = r.get_opt_str(3)?;
            if !is_row_visible_in_scope(tx, &published, sid, &ext_id, pkey, scope)? {
                continue;
            }
            roots.push(json!({
                "session_id": ext_id,
                "project": proj,
                "projectKey": pkey,
                "title": r.get_opt_str(4)?.map(|t| scrub_cut_for_scope(t, scope, 256)),
                "started_at": r.get_opt_i64(5)?,
                "children": children_map.get(&ext_id).cloned().unwrap_or_default(),
            }));
        }
        Ok(Some(Ok(json!({ "roots": roots }))))
    })
    .map_err(ReadError::from_err)?
    .ok_or_else(ReadError::not_found)?
}
