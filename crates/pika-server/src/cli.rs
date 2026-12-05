//! CLI entrypoint delegating admin subcommands to `pika_backend` and `pika_core`.

use std::io::{IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use clap::{Parser, Subcommand};
use pika_backend::auth::{
    self, MIN_PASSWORD_CHARS, adopt_device, clear_stored_password, patch_node,
    set_stored_password, validate_node_name,
};
use pika_backend::platform::IsolateCaps;
use pika_backend::read::handle_session_export;
use pika_backend::ws_hub::{http_node_create, http_node_delete, http_node_rename};
use pika_core::catalog::get_published_projects;
use pika_core::gc::{
    DeleteOutcome, delete_project_by_name_or_key_tx, delete_session_tx,
    plan_project_by_name_or_key, plan_session,
};
use pika_core::mem_cap::IsolateRole;
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, Meta};
use pika_core::util::{
    base64_decode, format_iso_ms, sha256_hex, valid_project, valid_project_key,
};
use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};

use crate::NoPassword;
use crate::config::{self, AuthMode, CookieSecure, NodesConfig, RelayConfig, ServerConfig, VisitorAnalytics};
use crate::meta::RusqliteMeta;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock, UlidIdGen};

#[derive(Parser)]
#[command(name = "pika", version = env!("PIKA_BUILD"), about = "Stores and serves pi trajectories")]
struct Cli {
    /// Directory holding user databases and object store.
    #[arg(long, env = "PIKA_DATA_DIR", default_value = config::DEFAULT_DATA_DIR, global = true)]
    data_dir: PathBuf,
    /// User namespace (`default` when omitted).
    #[arg(long, global = true)]
    user: Option<String>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve ingest, the read API, and the web UI.
    Serve {
        #[arg(long, env = "PIKA_BIND", default_value = config::DEFAULT_BIND)]
        bind: String,
        #[arg(long, env = "PIKA_BASE_PATH", default_value = "/")]
        base_path: String,
        #[arg(long, env = "PIKA_AUTH", value_enum, default_value = "password")]
        auth: AuthMode,
        #[arg(long, env = "PIKA_PASSWORD_FILE")]
        password_file: Option<PathBuf>,
        #[arg(long, env = "PIKA_PASSWORD", hide_env_values = true)]
        password: Option<String>,
        #[arg(long, env = "PIKA_COOKIE_SECURE", value_enum, default_value = "auto")]
        cookie_secure: CookieSecure,
        #[arg(long, env = "PIKA_TRUST_PROXY", value_parser = parse_switch)]
        trust_proxy: bool,
        #[arg(long, env = "PIKA_VISITOR_ANALYTICS", value_enum, default_value = "auto")]
        visitor_analytics: VisitorAnalytics,
        #[arg(long, env = "PIKA_MAX_BODY", default_value = "32MiB")]
        max_body: String,
        #[arg(long, env = "PIKA_RELAY", default_value = "on", value_parser = parse_switch_on)]
        relay: bool,
        #[arg(long, env = "PIKA_NODES", value_parser = parse_switch)]
        nodes: bool,
        #[arg(long, env = "PIKA_NODES_INSECURE", value_parser = parse_switch)]
        nodes_insecure: bool,
        #[arg(long, env = "PIKA_PUBLIC_URL")]
        public_url: Option<String>,
        #[arg(long, env = "PIKA_PRICES", default_value = crate::pricing::DEFAULT_SOURCE)]
        prices: String,
        #[arg(long, env = "PIKA_CATALOG_TTL_HOURS", hide = true)]
        catalog_ttl_hours: Option<String>,
        #[arg(long, env = "PIKA_RELAY_TTL_SECS", hide = true, value_parser = clap::value_parser!(u64).range(1..))]
        relay_ttl_secs: Option<u64>,
        #[arg(long, env = "PIKA_RELAY_HEARTBEAT_SECS", hide = true, value_parser = clap::value_parser!(u64).range(1..))]
        relay_heartbeat_secs: Option<u64>,
    },
    /// Manage pika-node credentials.
    Node {
        #[command(subcommand)]
        action: NodeAction,
    },
    /// Migrate a legacy v26 SQLite database read-only into the v2 store.
    MigrateV2 {
        /// Path to the source v26 SQLite database (opened strictly read-only).
        source: PathBuf,
    },
    /// Manage the stored login password.
    Password {
        #[command(subcommand)]
        action: PasswordAction,
    },
    /// Rebuild every derived table from the stored lines.
    Reindex,
    /// Write a session's verbatim JSONL to stdout.
    Export { session_id: String },
    /// Delete a session or a project for good, with everything recorded under it.
    Delete {
        #[command(subcommand)]
        what: DeleteAction,
    },
}

#[derive(Subcommand)]
enum DeleteAction {
    Session {
        id: String,
        #[arg(long, short)]
        yes: bool,
    },
    Project {
        name: String,
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum NodeAction {
    Create {
        name: String,
        #[arg(long)]
        no_read_access: bool,
    },
    List,
    Revoke { node: String },
    Rename { node: String, name: String },
    ReadAccess { node: String, access: Switch },
    AdoptDevice { node: String, legacy_device_id: String },
}

#[derive(Clone, Copy, clap::ValueEnum)]
enum Switch {
    On,
    Off,
}

#[derive(Subcommand)]
enum PasswordAction {
    Set,
    Clear,
}

fn parse_switch(value: &str) -> Result<bool, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "" | "0" | "false" | "no" | "off" => Ok(false),
        _ => Err("expected 1, true, yes, or on, or 0, false, no, or off".into()),
    }
}

fn parse_switch_on(value: &str) -> Result<bool, String> {
    if value.trim().is_empty() { Ok(true) } else { parse_switch(value) }
}

pub fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli) {
        Ok(code) => code,
        Err(e) if e.downcast_ref::<NoPassword>().is_some() => {
            eprintln!("pika: {e}");
            ExitCode::from(2)
        }
        Err(e) => {
            eprintln!("pika: {e:#}");
            ExitCode::FAILURE
        }
    }
}

fn open_user_meta(data_dir: &Path, user: Option<&str>) -> Result<(String, RusqliteMeta)> {
    let uid = user.unwrap_or(DEFAULT_UID).to_owned();
    validate_uid(&uid).map_err(|e| anyhow!("invalid --user {uid:?}: {e}"))?;
    let path = data_dir.join("users").join(format!("{uid}.sqlite"));
    let meta = RusqliteMeta::open(&path)?;
    Ok((uid, meta))
}

fn auth_err(e: auth::AuthError) -> anyhow::Error {
    match e.message {
        Some(m) => anyhow!("{}: {m}", e.error),
        None => anyhow!("{}", e.error),
    }
}

fn resolve_named_id(
    kind: &str,
    items: &[(&str, &str)],
    selector: &str,
    action: &str,
) -> Result<(String, String)> {
    if let Some(&(id, name)) = items.iter().find(|&&(id, _)| id == selector) {
        return Ok((id.to_owned(), name.to_owned()));
    }
    let matches: Vec<_> = items.iter().filter(|&&(_, name)| name == selector).collect();
    match matches.as_slice() {
        [(id, name)] => Ok(((*id).to_owned(), (*name).to_owned())),
        [] => bail!("no {kind} {selector:?}"),
        many => {
            let ids = many.iter().map(|&&(id, _)| id).collect::<Vec<_>>().join(", ");
            bail!("multiple {kind}s named {selector:?}; pass an id to {action}: {ids}");
        }
    }
}

struct NodeRow {
    id: String,
    name: String,
    created_at: i64,
    last_seen_at: Option<i64>,
    last_host: Option<String>,
    public_key: Option<String>,
    read_access: bool,
}

fn list_node_rows(store: &RusqliteMeta) -> Result<Vec<NodeRow>> {
    let mut rows = store.read(|r| {
        let raw = r.query(
            "SELECT id, name, created_at, last_seen_at, last_host, public_key, read_access FROM nodes LIMIT 500",
            &[],
        )?;
        raw.into_iter()
            .map(|row| {
                Ok(NodeRow {
                    id: row.get_str(0)?.to_owned(),
                    name: row.get_str(1)?.to_owned(),
                    created_at: row.get_i64(2)?,
                    last_seen_at: row.get_opt_i64(3)?,
                    last_host: row.get_opt_str(4)?.map(str::to_owned),
                    public_key: row.get_opt_str(5)?.map(str::to_owned),
                    read_access: row.get_bool(6)?,
                })
            })
            .collect::<Result<Vec<_>>>()
    })?;
    rows.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(rows)
}

fn resolve_node_id(store: &RusqliteMeta, selector: &str, action: &str) -> Result<String> {
    let nodes = list_node_rows(store)?;
    let pairs: Vec<(&str, &str)> = nodes.iter().map(|n| (n.id.as_str(), n.name.as_str())).collect();
    Ok(resolve_named_id("node", &pairs, selector, action)?.0)
}

fn display_node_fingerprint(public_key: &str) -> Option<String> {
    let der = base64_decode(public_key)?;
    let hex = sha256_hex(&der);
    let head = &hex[..hex.len().min(32)];
    Some(
        head.as_bytes()
            .chunks(4)
            .map(|c| std::str::from_utf8(c).unwrap_or_default())
            .collect::<Vec<_>>()
            .join(" "),
    )
}

fn run(cli: Cli) -> Result<ExitCode> {
    let cli_user = cli.user;
    match cli.command {
        Command::Serve {
            bind,
            base_path,
            auth,
            password_file,
            password,
            cookie_secure,
            trust_proxy,
            visitor_analytics,
            max_body,
            relay,
            nodes,
            nodes_insecure,
            public_url,
            prices,
            catalog_ttl_hours,
            relay_ttl_secs,
            relay_heartbeat_secs,
        } => {
            let mut relay_config = RelayConfig { enabled: relay, ..RelayConfig::default() };
            if let Some(secs) = relay_ttl_secs {
                relay_config.ttl = Duration::from_secs(secs);
            }
            if let Some(secs) = relay_heartbeat_secs {
                relay_config.heartbeat = Duration::from_secs(secs);
            }
            let public_origin = match public_url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
                Some(url) => Some(config::origin_of(url).with_context(|| format!("invalid public URL {url:?}"))?),
                None => None,
            };
            let nodes_cfg = NodesConfig {
                enabled: nodes,
                insecure: nodes_insecure,
                public_origin,
                ..NodesConfig::default()
            };
            let vault_key = config::env_non_empty("PIKA_VAULT_KEY")
                .or_else(|| config::ensure_local_vault_key(&cli.data_dir));
            let config = ServerConfig {
                bind,
                base_path: config::normalize_base_path(&base_path)?,
                data_dir: cli.data_dir,
                auth,
                password_file,
                password: password.filter(|p| !p.is_empty()),
                cookie_secure,
                trust_proxy,
                visitor_analytics,
                max_body: config::parse_size(&max_body)?,
                relay: relay_config,
                nodes: nodes_cfg,
                prices: config::price_source(&prices),
                catalog_ttl: crate::model_catalog::parse_catalog_ttl_hours(
                    catalog_ttl_hours.as_deref(),
                ),
                turn_key_id: config::env_non_empty("PIKA_TURN_KEY_ID"),
                turn_api_token: config::env_non_empty("PIKA_TURN_API_TOKEN"),
                turn_urls: config::env_csv("PIKA_TURN_URLS"),
                turn_secret: config::env_non_empty("PIKA_TURN_SECRET"),
                tail_ingest_secret: config::env_non_empty("PIKA_TAIL_INGEST_SECRET"),
                vault_key,
                telemetry_net_usd_enabled: config::env_flag_enabled("PIKA_TELEMETRY_NET_USD"),
            };
            let level = if std::env::var_os("PIKA_DEBUG").is_some() {
                tracing::Level::DEBUG
            } else {
                tracing::Level::INFO
            };
            tracing_subscriber::fmt().with_max_level(level).with_target(false).init();
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?
                .block_on(crate::http::serve(config))?;
        }
        Command::MigrateV2 { source } => {
            let (uid, store) = open_user_meta(&cli.data_dir, cli_user.as_deref())?;
            let stats = crate::migrate::migrate_v2_db(&source, &store)?;
            eprintln!(
                "migrated into user {uid}: {} sessions, {} streams, {} memory scopes, {} memory notes, {} nodes, {} legacy devices",
                stats.sessions,
                stats.streams,
                stats.memory_scopes,
                stats.memory_notes,
                stats.nodes,
                stats.legacy_devices
            );
        }
        Command::Node { action } => {
            let (_, store) = open_user_meta(&cli.data_dir, cli_user.as_deref())?;
            match action {
                NodeAction::Create { name, no_read_access } => {
                    let Some(valid_name) = validate_node_name(&name) else {
                        bail!("node names use 1-64 characters, without control characters");
                    };
                    let val = http_node_create(&store, &SystemClock, &UlidIdGen, valid_name, None)
                        .map_err(|e| anyhow!("{}", e.error))?;
                    let id = val["id"].as_str().unwrap_or_default();
                    let label = val["name"].as_str().unwrap_or(valid_name);
                    let token = val["token"].as_str().unwrap_or_default();
                    if no_read_access {
                        let _ = patch_node(&store, id, None, Some(false)).map_err(auth_err)?;
                    }
                    println!("{token}");
                    eprintln!("created node {id} ({label})");
                }
                NodeAction::List => {
                    for n in list_node_rows(&store)? {
                        let seen = n.last_seen_at.map_or_else(|| "never".into(), format_iso_ms);
                        let created = format_iso_ms(n.created_at);
                        let host = n.last_host.as_deref().unwrap_or("-");
                        let read = if n.read_access { "read" } else { "-" };
                        let fp = n
                            .public_key
                            .as_deref()
                            .and_then(display_node_fingerprint)
                            .unwrap_or_else(|| "-".into());
                        println!("{}\t{}\t{created}\t{seen}\t{host}\t{read}\t{fp}", n.id, n.name);
                    }
                }
                NodeAction::Revoke { node } => {
                    let id = resolve_node_id(&store, &node, "revoke")?;
                    if http_node_delete(&store, &id).map_err(|e| anyhow!("{}", e.error))?.is_none() {
                        bail!("no node {node:?}");
                    }
                    eprintln!("revoked {id}");
                }
                NodeAction::Rename { node, name } => {
                    if validate_node_name(&name).is_none() {
                        bail!("node names use 1-64 characters, without control characters");
                    }
                    let id = resolve_node_id(&store, &node, "rename")?;
                    match http_node_rename(&store, &id, &name).map_err(|e| anyhow!("{}", e.error))? {
                        Some(updated) => eprintln!("renamed {id} to {updated}"),
                        None => bail!("no node {node:?}"),
                    }
                }
                NodeAction::ReadAccess { node, access } => {
                    let id = resolve_node_id(&store, &node, "read-access")?;
                    let on = matches!(access, Switch::On);
                    match patch_node(&store, &id, None, Some(on)).map_err(auth_err)? {
                        Some(res) => eprintln!(
                            "read access {} for {} ({})",
                            if res.read_access { "on" } else { "off" },
                            res.name,
                            res.id
                        ),
                        None => bail!("no node {node:?}"),
                    }
                }
                NodeAction::AdoptDevice { node, legacy_device_id } => {
                    let id = resolve_node_id(&store, &node, "adopt-device")?;
                    let res = adopt_device(&store, &id, &legacy_device_id).map_err(auth_err)?;
                    eprintln!(
                        "adopted {} onto {} (rebound {} sessions, {} memory scopes)",
                        res.legacy_device_id,
                        res.node_id,
                        res.rebound_sessions,
                        res.rebound_scopes
                    );
                }
            }
        }
        Command::Password { action } => {
            let (_, store) = open_user_meta(&cli.data_dir, cli_user.as_deref())?;
            match action {
                PasswordAction::Set => {
                    let password = read_new_password()?;
                    let revoked = set_stored_password(&store, &UlidIdGen, &password)?;
                    eprintln!("password set; signed out {revoked} browser sessions");
                    for var in ["PIKA_PASSWORD_FILE", "PIKA_PASSWORD"] {
                        if std::env::var_os(var).is_some_and(|v| !v.is_empty()) {
                            eprintln!("note: {var} is set and wins over the stored password");
                        }
                    }
                }
                PasswordAction::Clear => match clear_stored_password(&store)? {
                    Some(revoked) => {
                        eprintln!("stored password removed; signed out {revoked} browser sessions")
                    }
                    None => eprintln!("no stored password"),
                },
            }
        }
        Command::Reindex => {
            let prices_enabled =
                config::price_source(&std::env::var("PIKA_PRICES").unwrap_or_default()).is_some();
            let uids = match cli_user {
                Some(u) => {
                    validate_uid(&u).map_err(|e| anyhow!("invalid --user {u:?}: {e}"))?;
                    vec![u]
                }
                None => crate::discover_or_default_uids(&cli.data_dir)?,
            };
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            let mut total = crate::ReindexStats::default();
            for uid in uids {
                let s = rt.block_on(crate::reindex_user(cli.data_dir.clone(), &uid, prices_enabled))?;
                total.streams += s.streams;
                total.lines += s.lines;
            }
            eprintln!("reindexed {} streams, {} lines", total.streams, total.lines);
        }
        Command::Delete { what } => {
            let (uid, store) = open_user_meta(&cli.data_dir, cli_user.as_deref())?;
            return delete_target(&store, &uid, what);
        }
        Command::Export { session_id } => {
            let (_, store) = open_user_meta(&cli.data_dir, cli_user.as_deref())?;
            let objects = LocalObjects::new(cli.data_dir.join("objects"))?;
            let cfg = EngineConfig::default();
            let caps = IsolateCaps::for_role(IsolateRole::EdgeWorker);
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            match rt.block_on(handle_session_export(
                &cfg,
                &store,
                &objects,
                &RealZstd,
                &SystemClock,
                &caps,
                &session_id,
                ReadScope::Owner,
            )) {
                Ok(bytes) => {
                    let stdout = std::io::stdout();
                    let mut out = std::io::BufWriter::new(stdout.lock());
                    out.write_all(&bytes)?;
                    out.flush()?;
                }
                Err(e) if e.status == 404 => {
                    eprintln!("pika: no session {session_id:?}");
                    return Ok(ExitCode::FAILURE);
                }
                Err(e) => bail!("{}: {}", e.error, e.message.unwrap_or_default()),
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

fn delete_target(store: &RusqliteMeta, uid: &str, what: DeleteAction) -> Result<ExitCode> {
    let cfg = EngineConfig::default();
    let now = SystemClock.now_ms();
    type Run<'a> = Box<dyn FnOnce() -> Result<Option<DeleteOutcome>> + 'a>;
    let (yes, description, run): (bool, String, Run) = match what {
        DeleteAction::Session { id, yes } => {
            let Some(plan) = store.read(|r| Ok(plan_session(r, &id)?))? else {
                eprintln!("pika: no session {id:?}");
                return Ok(ExitCode::FAILURE);
            };
            let n = plan.sessions.len();
            let desc = if n == 1 {
                format!("session {id}")
            } else {
                format!("session {id} and its {} descendants", n - 1)
            };
            (
                yes,
                desc,
                Box::new(move || store.tx(|tx| Ok(delete_session_tx(tx, &cfg, uid, &id, now)?))),
            )
        }
        DeleteAction::Project { name, yes } => {
            if !(valid_project(&name) || valid_project_key(&name)) {
                bail!("{name:?} is not a valid project name or project key");
            }
            let preview = store.read(|r| {
                match plan_project_by_name_or_key(r, &name)? {
                    Err(candidates) => Ok(Err(candidates)),
                    Ok((resolved_key, plan)) => {
                        let published = get_published_projects(r)?;
                        let selected = published.contains(&name)
                            || resolved_key.as_ref().is_some_and(|k| published.contains(k));
                        Ok(Ok((plan, selected)))
                    }
                }
            })?;
            let (plan, selected) = match preview {
                Ok(v) => v,
                Err(candidates) => {
                    eprintln!(
                        "pika: ambiguous project {name:?} matches multiple project keys; re-run with an explicit project key:"
                    );
                    for c in candidates {
                        eprintln!("  {c}");
                    }
                    return Ok(ExitCode::FAILURE);
                }
            };
            if plan.is_empty() && !selected {
                eprintln!("pika: no project {name:?}");
                return Ok(ExitCode::FAILURE);
            }
            let cross_desc = if plan.cross_project_children.is_empty() {
                String::new()
            } else {
                format!(
                    " (including {} cross-project subagent {})",
                    plan.cross_project_children.len(),
                    if plan.cross_project_children.len() == 1 {
                        "child"
                    } else {
                        "children"
                    }
                )
            };
            let desc = format!(
                "project {name:?}: {}{cross_desc}, {}{}{}",
                plural(plan.sessions.len(), "session"),
                plural(plan.herder_runs.len(), "Herder run"),
                if plan.memory_scopes.is_empty() { "" } else { ", its memory" },
                if selected { ", and its publication" } else { "" },
            );
            (
                yes,
                desc,
                Box::new(move || {
                    store.tx(|tx| match delete_project_by_name_or_key_tx(tx, &cfg, uid, &name, now)? {
                        Ok(out) => Ok(out),
                        Err(candidates) => bail!(
                            "ambiguous project {name:?}: {}",
                            candidates.join(", ")
                        ),
                    })
                }),
            )
        }
    };
    eprintln!("This permanently deletes {description}. It cannot be undone.");
    let stdin = std::io::stdin();
    if !confirmed(yes, stdin.is_terminal(), &mut stdin.lock(), &mut std::io::stderr())? {
        return Ok(ExitCode::FAILURE);
    }
    match run()? {
        Some(d) => {
            eprintln!(
                "deleted {} and {}",
                plural(d.deleted_sessions as usize, "session"),
                plural(d.deleted_herder_runs as usize, "Herder run")
            );
            Ok(ExitCode::SUCCESS)
        }
        None => {
            eprintln!("pika: nothing to delete any more");
            Ok(ExitCode::FAILURE)
        }
    }
}

fn plural(n: usize, noun: &str) -> String {
    if n == 1 { format!("1 {noun}") } else { format!("{n} {noun}s") }
}

fn confirmed(
    yes: bool,
    terminal: bool,
    input: &mut impl std::io::BufRead,
    out: &mut impl std::io::Write,
) -> Result<bool> {
    if yes {
        return Ok(true);
    }
    if !terminal {
        writeln!(out, "pika: refusing to delete without --yes when stdin is not a terminal")?;
        return Ok(false);
    }
    write!(out, "Delete? [y/N] ")?;
    out.flush()?;
    let mut answer = String::new();
    input.read_line(&mut answer).context("reading the answer")?;
    let go = matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes");
    if !go {
        writeln!(out, "nothing deleted")?;
    }
    Ok(go)
}

fn read_new_password() -> Result<String> {
    if !std::io::stdin().is_terminal() {
        let mut text = String::new();
        std::io::stdin().read_to_string(&mut text).context("reading the password from stdin")?;
        let password = match text.strip_suffix('\n') {
            Some(rest) => rest.strip_suffix('\r').unwrap_or(rest),
            None => &text,
        };
        return Ok(password.to_owned());
    }
    let first = rpassword::prompt_password("New password: ").context("reading the password")?;
    if first.chars().count() < MIN_PASSWORD_CHARS {
        bail!("the password needs at least {MIN_PASSWORD_CHARS} characters");
    }
    let second = rpassword::prompt_password("Repeat it: ").context("reading the password")?;
    if first != second {
        bail!("the passwords differ");
    }
    Ok(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(yes: bool, terminal: bool, input: &str) -> (bool, String) {
        let mut out = Vec::new();
        let go = confirmed(yes, terminal, &mut input.as_bytes(), &mut out).unwrap();
        (go, String::from_utf8(out).unwrap())
    }

    #[test]
    fn deletion_asks_on_a_terminal_and_refuses_without_one() {
        assert_eq!(ask(true, false, ""), (true, String::new()));
        assert_eq!(ask(true, true, "n\n"), (true, String::new()));
        for answer in ["y\n", "YES\n", " yes \n"] {
            assert_eq!(ask(false, true, answer), (true, "Delete? [y/N] ".into()), "{answer:?}");
        }
        for answer in ["\n", "n\n", "no\n", "yeah\n", ""] {
            assert_eq!(
                ask(false, true, answer),
                (false, "Delete? [y/N] nothing deleted\n".into()),
                "{answer:?}"
            );
        }
        let (go, out) = ask(false, false, "y\n");
        assert!(!go && out.contains("--yes"), "{out}");
    }

    #[test]
    fn delete_subcommands_parse() {
        let cli = Cli::try_parse_from(["pika", "delete", "session", "abc", "--yes"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Delete { what: DeleteAction::Session { ref id, yes: true } } if id == "abc"
        ));
        let cli = Cli::try_parse_from(["pika", "delete", "project", "my widgets"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Delete { what: DeleteAction::Project { ref name, yes: false } } if name == "my widgets"
        ));
    }

    #[test]
    fn nodes_are_off_by_default() {
        let nodes = |extra: &[&str]| match Cli::try_parse_from([&["pika", "serve"][..], extra].concat()) {
            Ok(Cli { command: Command::Serve { nodes, nodes_insecure, .. }, .. }) => {
                Some((nodes, nodes_insecure))
            }
            _ => None,
        };
        assert_eq!(nodes(&[]), Some((false, false)));
        assert_eq!(nodes(&["--nodes"]), Some((true, false)));
        let cli = Cli::try_parse_from(["pika", "node", "rename", "node01", "build box"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Node { action: NodeAction::Rename { ref node, ref name } }
                if node == "node01" && name == "build box"
        ));
    }
}
