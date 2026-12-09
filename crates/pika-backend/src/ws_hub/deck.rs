use pika_core::memory_search::normalize_repository;
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta};
use pika_core::util::{format_iso_ms, valid_project};
use serde::Deserialize;
use serde_json::{Value, json};

use super::HubHttpError;
use super::helpers::{json_opt_str_strict, valid_node_id};

pub fn deck_project_key(
    repository: Option<&str>,
    project: Option<&str>,
    node: &str,
) -> Option<String> {
    if !valid_node_id(node) {
        return None;
    }
    if let Some(repo) = repository.filter(|r| !r.is_empty()) {
        return normalize_repository(repo).map(|url| format!("repo:{url}"));
    }
    project
        .filter(|p| valid_project(p))
        .map(|p| format!("local:{p}@node:{node}"))
}

pub fn valid_deck_key(key: &str) -> bool {
    if let Some(url) = key.strip_prefix("repo:") {
        return normalize_repository(url).as_deref() == Some(url);
    }
    key.strip_prefix("local:")
        .and_then(|rest| rest.rsplit_once("@node:"))
        .is_some_and(|(project, node)| valid_project(project) && valid_node_id(node))
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeckProjectInput {
    pub key: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub collapsed: bool,
}

pub fn http_deck_projects_list<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|tx| {
        let rows = tx.query(
            "SELECT key, name, collapsed, updated_at FROM projects WHERE in_workspace = 1 ORDER BY key ASC",
            &[],
        )?;
        let projects: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                json!({
                    "key": r.get_str(0).unwrap_or(""),
                    "name": r.get_opt_str(1).ok().flatten(),
                    "collapsed": r.get_i64(2).unwrap_or(0) != 0,
                    "updatedAt": format_iso_ms(r.get_i64(3).unwrap_or(0)),
                })
            })
            .collect();
        Ok(json!({ "projects": projects }))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_deck_project_keys(body: &Value) -> Result<Value, HubHttpError> {
    const MAX_KEY_ITEMS: usize = 1024;
    let Some(items) = body.get("items").and_then(Value::as_array) else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    if items.is_empty() || items.len() > MAX_KEY_ITEMS {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let mut keys = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            return Err(HubHttpError::new(400, "invalid"));
        };
        let key = match (
            json_opt_str_strict(obj, "repository"),
            json_opt_str_strict(obj, "project"),
            json_opt_str_strict(obj, "node"),
        ) {
            (Ok(repo), Ok(proj), Ok(Some(node))) => deck_project_key(repo, proj, node),
            _ => None,
        };
        keys.push(key);
    }
    Ok(json!({ "keys": keys }))
}

pub fn http_deck_project_create<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    input: DeckProjectInput,
) -> Result<Value, HubHttpError> {
    let key = input.key.trim().to_owned();
    if !valid_deck_key(&key) {
        return Err(HubHttpError::new(400, "invalid_key"));
    }
    let name = match input.name {
        Some(ref raw) => {
            if !valid_project(raw) {
                return Err(HubHttpError::new(400, "invalid_project"));
            }
            Some(raw.clone())
        }
        None => None,
    };
    let now = clock.now_ms();
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO projects (key, name, collapsed, in_workspace, published, updated_at) \
             VALUES (?1, ?2, ?3, 1, 0, ?4) \
             ON CONFLICT(key) DO UPDATE SET name = excluded.name, collapsed = excluded.collapsed, in_workspace = 1, updated_at = excluded.updated_at",
            sql_params!(&key, name.as_deref(), i64::from(input.collapsed), now),
        )?;
        Ok(())
    })
    .map_err(HubHttpError::from_err)?;
    Ok(json!({
        "key": key,
        "name": name,
        "collapsed": input.collapsed,
        "updatedAt": format_iso_ms(now),
    }))
}

pub fn http_deck_project_patch<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    key: &str,
    body: &Value,
) -> Result<Value, HubHttpError> {
    if !valid_deck_key(key) {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let Some(obj) = body.as_object() else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    let name_upd: Option<Option<String>> = match obj.get("name") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if valid_project(s) => Some(Some(s.clone())),
        Some(_) => return Err(HubHttpError::new(400, "invalid")),
    };
    let collapsed_upd: Option<bool> = match obj.get("collapsed") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(HubHttpError::new(400, "invalid")),
    };
    let now = clock.now_ms();
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO projects (key, name, collapsed, in_workspace, published, updated_at) \
             VALUES (?1, NULL, 0, 1, 0, ?2) \
             ON CONFLICT(key) DO UPDATE SET in_workspace = 1, updated_at = excluded.updated_at",
            sql_params!(key, now),
        )?;
        if let Some(ref name_val) = name_upd {
            tx.execute(
                "UPDATE projects SET name = ?1 WHERE key = ?2",
                sql_params!(name_val.as_deref(), key),
            )?;
        }
        if let Some(c) = collapsed_upd {
            tx.execute(
                "UPDATE projects SET collapsed = ?1 WHERE key = ?2",
                sql_params!(i64::from(c), key),
            )?;
        }
        let row = tx
            .query_opt(
                "SELECT key, name, collapsed, updated_at FROM projects WHERE key = ?1",
                sql_params!(key),
            )?
            .ok_or_else(|| anyhow::anyhow!("missing projects row after upsert"))?;
        Ok(json!({
            "key": row.get_str(0)?,
            "name": row.get_opt_str(1)?,
            "collapsed": row.get_i64(2).unwrap_or(0) != 0,
            "updatedAt": format_iso_ms(row.get_i64(3)?),
        }))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_deck_project_delete<M: Meta>(meta: &M, key: &str) -> Result<bool, HubHttpError> {
    if !valid_deck_key(key) {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let n = meta
        .tx(|tx| {
            let cleared = tx.execute(
                "UPDATE projects SET in_workspace = 0, name = NULL, collapsed = 0 WHERE key = ?1 AND in_workspace = 1",
                sql_params!(key),
            )?;
            tx.execute(
                "DELETE FROM projects WHERE key = ?1 AND in_workspace = 0 AND published = 0 AND rebound_to IS NULL",
                sql_params!(key),
            )?;
            Ok(cleared)
        })
        .map_err(HubHttpError::from_err)?;
    Ok(n > 0)
}
