//! CLI entrypoint delegating admin subcommands to `pika_backend` and `pika_core`.

use std::io::{IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use clap::{Parser, Subcommand};
use pika_backend::auth::{
    self, MIN_PASSWORD_CHARS, clear_stored_password, create_device, delete_device, device_name,
    list_devices, patch_device, set_stored_password,
};
use pika_backend::platform::EdgeSemaphores;
use pika_backend::read::handle_session_export;
use pika_backend::ws_hub::{http_node_create, http_node_delete, http_node_rename};
use pika_core::catalog::get_published_projects;
use pika_core::gc::{DeleteOutcome, delete_project_tx, delete_session_tx, plan_project, plan_session};
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, Meta};
use pika_core::util::{base64_decode, format_iso_ms, sha256_hex, valid_project};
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
        #[arg(long, env = "PIKA_RELAY_TTL_SECS", hide = true, value_parser = clap::value_parser!(u64).range(1..))]
        relay_ttl_secs: Option<u64>,
        #[arg(long, env = "PIKA_RELAY_HEARTBEAT_SECS", hide = true, value_parser = clap::value_parser!(u64).range(1..))]
        relay_heartbeat_secs: Option<u64>,
    },
    /// Manage devices and their tokens.
    Token {
        #[command(subcommand)]
        action: TokenAction,
    },
    /// Manage pika-node credentials.
    Node {
        #[command(subcommand)]
        action: NodeAction,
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
enum TokenAction {
    Create {
        name: String,
        #[arg(long)]
        no_read_access: bool,
    },
    List,
    Revoke { device: String },
    Rename { device: String, name: String },
    ReadAccess { device: String, access: Switch },
}

#[derive(Subcommand)]
enum NodeAction {
    Create { name: String },
    List,
    Revoke { node: String },
    Rename { node: String, name: String },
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

fn resolve_device_id(store: &RusqliteMeta, selector: &str, action: &str) -> Result<(String, String)> {
    let devices = list_devices(store).map_err(auth_err)?;
    if let Some(d) = devices.iter().find(|d| d.id == selector) {
        return Ok((d.id.clone(), d.name.clone()));
    }
    let matches: Vec<_> = devices.iter().filter(|d| d.name == selector).collect();
    match matches.as_slice() {
        [only] => Ok((only.id.clone(), only.name.clone())),
        [] => bail!("no device {selector:?}"),
        many => {
            let ids = many.iter().map(|d| d.id.as_str()).collect::<Vec<_>>().join(", ");
            bail!("multiple devices named {selector:?}; pass an id to {action}: {ids}");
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
}

fn list_node_rows(store: &RusqliteMeta) -> Result<Vec<NodeRow>> {
    let mut rows = store.read(|r| {
        let raw = r.query(
            "SELECT id, name, created_at, last_seen_at, last_host, public_key FROM nodes",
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
    if let Some(n) = nodes.iter().find(|n| n.id == selector) {
        return Ok(n.id.clone());
    }
    let matches: Vec<_> = nodes.iter().filter(|n| n.name == selector).collect();
    match matches.as_slice() {
        [only] => Ok(only.id.clone()),
        [] => bail!("no node {selector:?}"),
        many => {
            let ids = many.iter().map(|n| n.id.as_str()).collect::<Vec<_>>().join(", ");
            bail!("multiple nodes named {selector:?}; pass an id to {action}: {ids}");
        }
    }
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
        Command::Token { action } => {
            let (_, store) = open_user_meta(&cli.data_dir, cli_user.as_deref())?;
            match action {
                TokenAction::Create { name, no_read_access } => {
                    let Some(valid_name) = device_name(&name) else {
                        bail!("device names use 1-64 characters, without control characters");
                    };
                    let device = create_device(&store, &SystemClock, &UlidIdGen, valid_name, !no_read_access)
                        .map_err(auth_err)?;
                    println!("{}", device.token);
                    eprintln!("created device {} ({})", device.id, device.label);
                }
                TokenAction::List => {
                    for d in list_devices(&store).map_err(auth_err)? {
                        let seen = d.last_seen_at.as_deref().unwrap_or("never");
                        let host = d.last_host.as_deref().unwrap_or("-");
                        let read = if d.read_access { "read" } else { "-" };
                        println!("{}\t{}\t{}\t{}\t{seen}\t{host}\t{read}", d.id, d.name, d.created_at, d.created_via);
                    }
                }
                TokenAction::Revoke { device } => {
                    let (id, name) = resolve_device_id(&store, &device, "revoke")?;
                    let revoked = delete_device(&store, &id).map_err(auth_err)?;
                    if revoked.is_empty() {
                        bail!("no device {device:?}");
                    }
                    eprintln!("revoked {name} ({id})");
                }
                TokenAction::Rename { device, name } => {
                    if device_name(&name).is_none() {
                        bail!("device names use 1-64 characters, without control characters");
                    }
                    let (id, _) = resolve_device_id(&store, &device, "rename")?;
                    let (updated, _) = patch_device(&store, &id, Some(&name), None).map_err(auth_err)?;
                    eprintln!("renamed {id} to {updated}");
                }
                TokenAction::ReadAccess { device, access } => {
                    let (id, _) = resolve_device_id(&store, &device, "read-access")?;
                    let on = matches!(access, Switch::On);
                    let (name, _) = patch_device(&store, &id, None, Some(on)).map_err(auth_err)?;
                    eprintln!("read access {} for {name} ({id})", if on { "on" } else { "off" });
                }
            }
        }
        Command::Node { action } => {
            let (_, store) = open_user_meta(&cli.data_dir, cli_user.as_deref())?;
            match action {
                NodeAction::Create { name } => {
                    let Some(valid_name) = device_name(&name) else {
                        bail!("node names use 1-64 characters, without control characters");
                    };
                    let val = http_node_create(&store, &SystemClock, &UlidIdGen, valid_name, None)
                        .map_err(|e| anyhow!("{}", e.error))?;
                    let id = val["id"].as_str().unwrap_or_default();
                    let label = val["name"].as_str().unwrap_or(valid_name);
                    let token = val["token"].as_str().unwrap_or_default();
                    println!("{token}");
                    eprintln!("created node {id} ({label})");
                }
                NodeAction::List => {
                    for n in list_node_rows(&store)? {
                        let seen = n.last_seen_at.map_or_else(|| "never".into(), format_iso_ms);
                        let created = format_iso_ms(n.created_at);
                        let host = n.last_host.as_deref().unwrap_or("-");
                        let fp = n
                            .public_key
                            .as_deref()
                            .and_then(display_node_fingerprint)
                            .unwrap_or_else(|| "-".into());
                        println!("{}\t{}\t{created}\t{seen}\t{host}\t{fp}", n.id, n.name);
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
                    if device_name(&name).is_none() {
                        bail!("node names use 1-64 characters, without control characters");
                    }
                    let id = resolve_node_id(&store, &node, "rename")?;
                    match http_node_rename(&store, &id, &name).map_err(|e| anyhow!("{}", e.error))? {
                        Some(updated) => eprintln!("renamed {id} to {updated}"),
                        None => bail!("no node {node:?}"),
                    }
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
            let sems = EdgeSemaphores::default();
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            match rt.block_on(handle_session_export(
                &cfg,
                &store,
                &objects,
                &RealZstd,
                &SystemClock,
                &sems,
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
            if !valid_project(&name) {
                bail!("{name:?} is not a project name");
            }
            let (plan, selected) = store.read(|r| {
                let plan = plan_project(r, &name)?;
                let selected = get_published_projects(r)?.contains(&name);
                Ok((plan, selected))
            })?;
            if plan.is_empty() && !selected {
                eprintln!("pika: no project {name:?}");
                return Ok(ExitCode::FAILURE);
            }
            let desc = format!(
                "project {name:?}: {}, {}{}{}",
                plural(plan.sessions.len(), "session"),
                plural(plan.herder_runs.len(), "Herder run"),
                if plan.memory_scopes.is_empty() { "" } else { ", its memory" },
                if selected { ", and its publication" } else { "" },
            );
            (
                yes,
                desc,
                Box::new(move || store.tx(|tx| Ok(delete_project_tx(tx, &cfg, uid, &name, now)?))),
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
