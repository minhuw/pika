use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use pika_core::catalog::{chunk_params, placeholders};
use pika_core::fold::TITLE_CHARS;
use pika_core::read_pin::ReadScope;
use pika_core::redact::{PikaScope, scrub_cut_text};
use pika_core::sql_params;
use pika_core::traits::{Meta, MetaRead, SqlRow, SqlVal};
use pika_core::util::cut_chars;
use serde::Serialize;
use serde_json::{Value, json};

use super::sessions::{
    SUMMARY_AFTER_IDX, SUMMARY_COLUMNS, SessionSummary, populate_cloud_conversation_ids_tx,
    summary_from_row_inner,
};
use super::{
    ReadError, is_row_visible_in_scope_fast, load_device_names_tx, load_hidden_session_ids_tx,
    load_published_projects_tx, map_mem_pool_err,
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
    hidden_ids: &HashSet<String>,
    published: &BTreeSet<String>,
    names: &HashMap<String, String>,
    scope: ReadScope,
    id: &str,
    depth: usize,
) -> anyhow::Result<Option<TreeNodeInternal>> {
    let Some(r) = tx.query_opt(
        &format!(
            "SELECT {SUMMARY_COLUMNS}, l.parent_tool_call_id \
             FROM sessions s LEFT JOIN session_links l ON l.sid = s.sid \
             WHERE s.id = ?1"
        ),
        sql_params!(id),
    )?
    else {
        return Ok(None);
    };
    if !is_row_visible_in_scope_fast(hidden_ids, published, r.get_str(0)?, r.get_opt_str(20)?, scope)
    {
        return Ok(None);
    }
    Ok(Some(tree_node_from_row(&r, names, depth)?))
}

#[allow(clippy::too_many_arguments)]
fn batch_fetch_tree_children(
    tx: &dyn MetaRead,
    hidden_ids: &HashSet<String>,
    published: &BTreeSet<String>,
    names: &HashMap<String, String>,
    scope: ReadScope,
    parent_ids: &[String],
    child_depth: usize,
    children_by_parent: &mut HashMap<String, Vec<TreeNodeInternal>>,
) -> anyhow::Result<()> {
    for pid in parent_ids {
        children_by_parent.entry(pid.clone()).or_default();
    }
    for chunk in chunk_params(parent_ids, 0, 1) {
        let ph = placeholders(1, chunk.len());
        let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
        let sql = format!(
            "SELECT {SUMMARY_COLUMNS}, l.parent_tool_call_id \
             FROM sessions s LEFT JOIN session_links l ON l.sid = s.sid \
             WHERE s.parent_session_id IN ({ph}) \
             ORDER BY s.started_at IS NULL, s.started_at, s.id"
        );
        for r in tx.query(&sql, &params)? {
            let cid = r.get_str(0)?;
            let pkey = r.get_opt_str(20)?;
            if !is_row_visible_in_scope_fast(hidden_ids, published, cid, pkey, scope) {
                continue;
            }
            let node = tree_node_from_row(&r, names, child_depth)?;
            if let Some(pid) = node.summary.parent_session_id.clone() {
                children_by_parent.entry(pid).or_default().push(node);
            }
        }
    }
    Ok(())
}

struct TreeWalker<'a> {
    tx: &'a dyn MetaRead,
    hidden_ids: &'a HashSet<String>,
    published: &'a BTreeSet<String>,
    names: &'a HashMap<String, String>,
    scope: ReadScope,
    path: &'a HashSet<String>,
    children_by_parent: HashMap<String, Vec<TreeNodeInternal>>,
    visited: HashSet<String>,
    nodes: Vec<TreeNodeInternal>,
    truncated: bool,
}

impl TreeWalker<'_> {
    fn prefetch_levels(&mut self, root_id: &str) -> anyhow::Result<()> {
        let mut fetched_parents: HashSet<String> = HashSet::new();
        let mut frontier: Vec<String> = vec![root_id.to_owned()];
        let mut depth = 0usize;
        let max_bfs_depth = MAX_TREE_DEPTH.saturating_add(self.path.len()).saturating_add(1);
        while !frontier.is_empty() && depth <= max_bfs_depth {
            let to_fetch: Vec<String> = frontier
                .into_iter()
                .filter(|id| fetched_parents.insert(id.clone()))
                .collect();
            if to_fetch.is_empty() {
                break;
            }
            batch_fetch_tree_children(
                self.tx,
                self.hidden_ids,
                self.published,
                self.names,
                self.scope,
                &to_fetch,
                depth + 1,
                &mut self.children_by_parent,
            )?;
            let mut next_frontier = Vec::new();
            let mut non_path_queued = 0usize;
            for pid in &to_fetch {
                if let Some(children) = self.children_by_parent.get(pid) {
                    for child in children {
                        if fetched_parents.contains(&child.summary.id) {
                            continue;
                        }
                        if self.path.contains(&child.summary.id) {
                            next_frontier.push(child.summary.id.clone());
                        } else if depth < MAX_TREE_DEPTH && non_path_queued < MAX_TREE_NODES {
                            non_path_queued += 1;
                            next_frontier.push(child.summary.id.clone());
                        }
                    }
                }
            }
            frontier = next_frontier;
            depth += 1;
        }
        Ok(())
    }

    fn visit(&mut self, node: TreeNodeInternal) -> anyhow::Result<()> {
        let id = node.summary.id.clone();
        let depth = node.depth;
        self.visited.insert(id.clone());
        let idx = self.nodes.len();
        self.nodes.push(node);
        let visible_children = match self.children_by_parent.remove(&id) {
            Some(mut list) => {
                for ch in &mut list {
                    ch.depth = depth + 1;
                }
                list
            }
            None => {
                let mut fallback = HashMap::new();
                batch_fetch_tree_children(
                    self.tx,
                    self.hidden_ids,
                    self.published,
                    self.names,
                    self.scope,
                    std::slice::from_ref(&id),
                    depth + 1,
                    &mut fallback,
                )?;
                fallback.remove(&id).unwrap_or_default()
            }
        };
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
        let hidden_ids = if scope != ReadScope::Owner {
            load_hidden_session_ids_tx(tx)?
        } else {
            HashSet::new()
        };
        if let Some(ref target_id) = root_filter {
            let names = load_device_names_tx(tx)?;
            let Some(mut root) = query_tree_node_by_id(
                tx,
                &hidden_ids,
                &published,
                &names,
                scope,
                target_id,
                0,
            )?
            else {
                return Ok(None);
            };
            let mut path: HashSet<String> = HashSet::from([root.summary.id.clone()]);
            let mut truncated = false;
            while let Some(parent_id) = root.summary.parent_session_id.clone() {
                if path.contains(&parent_id) {
                    break;
                }
                let Some(parent_node) = query_tree_node_by_id(
                    tx,
                    &hidden_ids,
                    &published,
                    &names,
                    scope,
                    &parent_id,
                    0,
                )?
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
                hidden_ids: &hidden_ids,
                published: &published,
                names: &names,
                scope,
                path: &path,
                children_by_parent: HashMap::new(),
                visited: HashSet::new(),
                nodes: Vec::new(),
                truncated,
            };
            walker.prefetch_levels(&root_id)?;
            walker.visit(root)?;
            let mut nodes = walker.nodes;
            let truncated = walker.truncated;

            if scope != ReadScope::Public {
                populate_cloud_conversation_ids_tx(tx, nodes.iter_mut().map(|n| &mut n.summary))?;
            }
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

        let rows = tx.query(
            "SELECT id, project, project_key, title, started_at FROM sessions WHERE parent_session_id IS NULL ORDER BY last_at DESC LIMIT 200",
            &[],
        )?;
        let mut visible_roots = Vec::with_capacity(rows.len());
        let mut root_ids = Vec::with_capacity(rows.len());
        for r in rows {
            let ext_id = r.get_str(0)?.to_owned();
            let proj = r.get_opt_str(1)?.map(str::to_owned);
            let pkey = r.get_opt_str(2)?.map(str::to_owned);
            if !is_row_visible_in_scope_fast(&hidden_ids, &published, &ext_id, pkey.as_deref(), scope)
            {
                continue;
            }
            let title = r.get_opt_str(3)?.map(|t| scrub_cut_for_scope(t, scope, 256));
            let started_at = r.get_opt_i64(4)?;
            root_ids.push(ext_id.clone());
            visible_roots.push((ext_id, proj, pkey, title, started_at));
        }

        let mut children_map: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for chunk in chunk_params(&root_ids, 0, 1) {
            let ph = placeholders(1, chunk.len());
            let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
            let link_rows = tx.query(
                &format!(
                    "SELECT sl.parent_session_id, s.id, sl.kind, s.project_key \
                     FROM session_links sl JOIN sessions s ON s.sid = sl.sid \
                     WHERE sl.parent_session_id IN ({ph})"
                ),
                &params,
            )?;
            for r in link_rows {
                let p = r.get_str(0)?.to_owned();
                let c_id = r.get_str(1)?.to_owned();
                let kind = r.get_opt_str(2)?.map(str::to_owned);
                let c_pkey = r.get_opt_str(3)?;
                if !is_row_visible_in_scope_fast(&hidden_ids, &published, &c_id, c_pkey, scope) {
                    continue;
                }
                children_map.entry(p).or_default().push(json!({
                    "session_id": c_id,
                    "kind": kind,
                }));
            }
        }

        let mut roots = Vec::with_capacity(visible_roots.len());
        for (ext_id, proj, pkey, title, started_at) in visible_roots {
            let children = children_map.remove(&ext_id).unwrap_or_default();
            roots.push(json!({
                "session_id": ext_id,
                "project": proj,
                "projectKey": pkey,
                "title": title,
                "started_at": started_at,
                "children": children,
            }));
        }
        Ok(Some(Ok(json!({ "roots": roots }))))
    })
    .map_err(ReadError::from_err)?
    .ok_or_else(ReadError::not_found)?
}
