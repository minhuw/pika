use std::io::{IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use pika_core::traits::Meta;
use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};

use crate::auth::NoPassword;
use crate::config::{self, AuthMode, CookieSecure, NodesConfig, RelayConfig, ServerConfig, VisitorAnalytics};
use crate::meta::RusqliteMeta;
use crate::objects::LocalObjects;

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
        /// Path prefix for every route, such as /pika.
        #[arg(long, env = "PIKA_BASE_PATH", default_value = "/")]
        base_path: String,
        /// Who authenticates viewers: pika's password login, the reverse proxy, or nobody.
        #[arg(long, env = "PIKA_AUTH", value_enum, default_value = "password")]
        auth: AuthMode,
        /// Read the login password from this file (one trailing newline is removed); wins over --password.
        #[arg(long, env = "PIKA_PASSWORD_FILE")]
        password_file: Option<PathBuf>,
        /// The login password; wins over the one stored by `pika password set`.
        #[arg(long, env = "PIKA_PASSWORD", hide_env_values = true)]
        password: Option<String>,
        /// When the session cookie is Secure: auto (HTTPS reported by a trusted proxy), always, or never.
        #[arg(long, env = "PIKA_COOKIE_SECURE", value_enum, default_value = "auto")]
        cookie_secure: CookieSecure,
        /// Trust X-Forwarded-For and X-Forwarded-Proto from the reverse proxy.
        #[arg(long, env = "PIKA_TRUST_PROXY", value_parser = parse_switch)]
        trust_proxy: bool,
        /// Anonymous visitor analytics (on/auto detects direct and trusted proxy sources).
        #[arg(long, env = "PIKA_VISITOR_ANALYTICS", value_enum, default_value = "auto")]
        visitor_analytics: VisitorAnalytics,
        /// Maximum request body size, such as 32MiB.
        #[arg(long, env = "PIKA_MAX_BODY", default_value = "32MiB")]
        max_body: String,
        /// Relay messages between pi sessions: on or off.
        #[arg(long, env = "PIKA_RELAY", default_value = "on", value_parser = parse_switch_on)]
        relay: bool,
        /// Route terminals and files between the web UI and pika-node daemons: on or off (see docs/NODE.md).
        #[arg(long, env = "PIKA_NODES", value_parser = parse_switch)]
        nodes: bool,
        /// Allow the node browser socket with --auth none, where anyone who reaches pika can open it.
        #[arg(long, env = "PIKA_NODES_INSECURE", value_parser = parse_switch)]
        nodes_insecure: bool,
        /// The URL browsers use to reach pika, such as https://pika.example.com/; the node browser socket accepts its
        /// origin besides the request's own.
        #[arg(long, env = "PIKA_PUBLIC_URL")]
        public_url: Option<String>,
        /// Prices for Magpie calls that recorded no cost: a models.dev-format catalog URL or file, or off.
        #[arg(long, env = "PIKA_PRICES", default_value = crate::pricing::DEFAULT_SOURCE)]
        prices: String,
        /// For tests only: seconds an undelivered relay message is kept (default 300).
        #[arg(long, env = "PIKA_RELAY_TTL_SECS", hide = true, value_parser = clap::value_parser!(u64).range(1..))]
        relay_ttl_secs: Option<u64>,
        /// For tests only: seconds between relay heartbeats (default 20).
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
    /// Delete a session and every recorded descendant (subagents, Herder steps, tickets).
    Session {
        id: String,
        /// Do not ask for confirmation.
        #[arg(long, short)]
        yes: bool,
    },
    /// Delete every session of a project, their descendants, and the project's Herder runs, and unpublish it.
    Project {
        name: String,
        /// Do not ask for confirmation.
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum TokenAction {
    /// Create a new device named NAME (1-64 characters; quote it in the shell) and print its token once.
    Create {
        name: String,
        /// Create the device without agents' read access (pi agents on a device may search and read every
        /// trajectory, with credentials scrubbed, unless it is off).
        #[arg(long)]
        no_read_access: bool,
    },
    /// List devices with tokens: id, name, creation time, origin, last upload, last host, and read access.
    List,
    /// Revoke a device's token. DEVICE is a device id, or a name that only one device has.
    Revoke { device: String },
    /// Rename a device. DEVICE is a device id, or a name that only one device has.
    Rename { device: String, name: String },
    /// Grant or withdraw agents' read access on a device. DEVICE is a device id, or a name that only one device has.
    ReadAccess { device: String, access: Switch },
}

#[derive(Subcommand)]
enum NodeAction {
    /// Create a node named NAME (1-64 characters; quote it in the shell) and print its credential once.
    Create { name: String },
    /// List nodes: id, name, creation time, last seen, last host, and key fingerprint.
    List,
    /// Revoke a node's credential and forget the node. NODE is a node id, or a name that only one node has.
    Revoke { node: String },
    /// Rename a node. NODE is a node id, or a name that only one node has.
    Rename { node: String, name: String },
}

#[derive(Clone, Copy, clap::ValueEnum)]
enum Switch {
    On,
    Off,
}

#[derive(Subcommand)]
enum PasswordAction {
    /// Store a new password (at least 12 characters) and sign every browser out. Reads it twice from the terminal
    /// without echo, or once from stdin.
    Set,
    /// Remove the stored password and sign every browser out.
    Clear,
}

/// A switch from the environment: `1`, `true`, `yes`, or `on`, or `0`, `false`, `no`, or `off`, in any case; empty
/// means off. Anything else is an error, so a typo cannot turn a switch on.
fn parse_switch(value: &str) -> Result<bool, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "" | "0" | "false" | "no" | "off" => Ok(false),
        _ => Err("expected 1, true, yes, or on, or 0, false, no, or off".into()),
    }
}

/// Like `parse_switch`, for a switch that is on by default: empty means on.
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
    validate_uid(&uid).map_err(|e| anyhow::anyhow!("invalid --user {uid:?}: {e}"))?;
    let path = data_dir.join("users").join(format!("{uid}.sqlite"));
    let meta = RusqliteMeta::open(&path)?;
    Ok((uid, meta))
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
            let nodes = NodesConfig { enabled: nodes, insecure: nodes_insecure, public_origin, ..NodesConfig::default() };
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
                nodes,
                prices: config::price_source(&prices),
            };
            let level = if std::env::var_os("PIKA_DEBUG").is_some() { tracing::Level::DEBUG } else { tracing::Level::INFO };
            tracing_subscriber::fmt().with_max_level(level).with_target(false).init();
            tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(crate::http::serve(config))?;
        }
        Command::Token { action } => {
            let (_, store) = open_user_meta(&cli.data_dir, cli_user.as_deref())?;
            match action {
                TokenAction::Create { name, no_read_access } => {
                    let device = crate::auth::create_device(&store, &name, !no_read_access)?;
                    println!("{}", device.token);
                    eprintln!("created device {} ({})", device.id, device.name);
                }
                TokenAction::List => {
                    for d in crate::auth::list_devices(&store)? {
                        let seen = d.last_seen_at.map_or_else(|| "never".into(), crate::util::format_iso_ms);
                        let created = crate::util::format_iso_ms(d.created_at);
                        let host = d.last_host.as_deref().unwrap_or("-");
                        let read = if d.read_access { "read" } else { "-" };
                        println!("{}\t{}\t{created}\t{}\t{seen}\t{host}\t{read}", d.id, d.name, d.created_via);
                    }
                }
                TokenAction::Revoke { device } => {
                    let id = crate::auth::resolve_device(&store, &device, "revoke")?;
                    let name = store.with_reader(|conn| Ok(crate::auth::name_of(conn, &id)?))?.unwrap_or_else(|| id.clone());
                    if !crate::auth::revoke_token(&store, &id)? {
                        bail!("no device {device:?}");
                    }
                    eprintln!("revoked {name} ({id})");
                }
                TokenAction::Rename { device, name } => {
                    if crate::auth::device_name(&name).is_none() {
                        bail!("device names use 1-64 characters, without control characters");
                    }
                    let id = crate::auth::resolve_device(&store, &device, "rename")?;
                    match crate::auth::rename_device(&store, &id, &name)? {
                        Some(name) => eprintln!("renamed {id} to {name}"),
                        None => bail!("no device {device:?}"),
                    }
                }
                TokenAction::ReadAccess { device, access } => {
                    let id = crate::auth::resolve_device(&store, &device, "read-access")?;
                    let on = matches!(access, Switch::On);
                    match crate::auth::update_device(&store, &id, None, Some(on))? {
                        Some((name, _)) => eprintln!("read access {} for {name} ({id})", if on { "on" } else { "off" }),
                        None => bail!("no device {device:?}"),
                    }
                }
            }
        }
        Command::Node { action } => {
            let (_, store) = open_user_meta(&cli.data_dir, cli_user.as_deref())?;
            match action {
                NodeAction::Create { name } => {
                    let node = crate::nodes::create_node(&store, &name)?;
                    println!("{}", node.credential);
                    eprintln!("created node {} ({})", node.id, node.name);
                }
                NodeAction::List => {
                    for n in crate::nodes::list_nodes(&store)? {
                        let seen = n.last_seen_at.map_or_else(|| "never".into(), crate::util::format_iso_ms);
                        let created = crate::util::format_iso_ms(n.created_at);
                        let host = n.last_host.as_deref().unwrap_or("-");
                        let fingerprint = n.public_key.as_deref().and_then(crate::nodes::fingerprint);
                        let fingerprint = fingerprint.map_or_else(|| "-".into(), |f| crate::nodes::display_fingerprint(&f));
                        println!("{}\t{}\t{created}\t{seen}\t{host}\t{fingerprint}", n.id, n.name);
                    }
                }
                NodeAction::Revoke { node } => {
                    let id = crate::nodes::resolve_node(&store, &node, "revoke")?;
                    if !crate::nodes::revoke_node(&store, &id)? {
                        bail!("no node {node:?}");
                    }
                    eprintln!("revoked {id}");
                }
                NodeAction::Rename { node, name } => {
                    if crate::nodes::node_name(&name).is_none() {
                        bail!("node names use 1-64 characters, without control characters");
                    }
                    let id = crate::nodes::resolve_node(&store, &node, "rename")?;
                    match crate::nodes::rename_node(&store, &id, &name)? {
                        Some(name) => eprintln!("renamed {id} to {name}"),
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
                    let revoked = crate::auth::set_password(&store, &password)?;
                    eprintln!("password set; signed out {revoked} browser sessions");
                    for var in ["PIKA_PASSWORD_FILE", "PIKA_PASSWORD"] {
                        if std::env::var_os(var).is_some_and(|v| !v.is_empty()) {
                            eprintln!("note: {var} is set and wins over the stored password");
                        }
                    }
                }
                PasswordAction::Clear => match crate::auth::clear_password(&store)? {
                    Some(revoked) => eprintln!("stored password removed; signed out {revoked} browser sessions"),
                    None => eprintln!("no stored password"),
                },
            }
        }
        Command::Reindex => {
            let prices_enabled = config::price_source(&std::env::var("PIKA_PRICES").unwrap_or_default()).is_some();
            let uids = match cli_user {
                Some(u) => {
                    validate_uid(&u).map_err(|e| anyhow::anyhow!("invalid --user {u:?}: {e}"))?;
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
            let stream_key = format!("session:{session_id}");
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            match rt.block_on(crate::read::entries::export_stream_bytes(&cfg, &store, &objects, &stream_key)) {
                Ok(bytes) => {
                    let stdout = std::io::stdout();
                    let mut out = std::io::BufWriter::new(stdout.lock());
                    out.write_all(&bytes)?;
                    out.flush()?;
                }
                Err(crate::read::ApiReadError::NotFound) => {
                    eprintln!("pika: no session {session_id:?}");
                    return Ok(ExitCode::FAILURE);
                }
                Err(e) => bail!("{e:?}"),
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// `pika delete`: says what will be deleted, asks unless `--yes`, deletes via `pika_core::gc`, and prints counts.
fn delete_target(store: &RusqliteMeta, uid: &str, what: DeleteAction) -> Result<ExitCode> {
    use crate::delete::{Deleted, plan_project, plan_session};
    let cfg = EngineConfig::default();
    let now = crate::util::now_ms();
    type Run<'a> = Box<dyn FnOnce() -> Result<Option<Deleted>> + 'a>;
    let (yes, description, run): (bool, String, Run) = match what {
        DeleteAction::Session { id, yes } => {
            let Some(plan) = store.with_reader(|conn| Ok(plan_session(conn, &id)?))? else {
                eprintln!("pika: no session {id:?}");
                return Ok(ExitCode::FAILURE);
            };
            let n = plan.sessions.len();
            let what = if n == 1 { format!("session {id}") } else { format!("session {id} and its {} descendants", n - 1) };
            (
                yes,
                what,
                Box::new(move || {
                    store.tx(|tx| {
                        Ok(pika_core::gc::delete_session_tx(tx, &cfg, uid, &id, now)?
                            .map(|o| Deleted { deleted_sessions: o.deleted_sessions, deleted_herder_runs: o.deleted_herder_runs }))
                    })
                }),
            )
        }
        DeleteAction::Project { name, yes } => {
            if !crate::util::valid_project(&name) {
                bail!("{name:?} is not a project name");
            }
            let (plan, selected) = store.with_reader(|conn| {
                let plan = plan_project(conn, &name)?;
                Ok((plan, crate::read::publishing::is_selected(conn, &name).map_err(|e| anyhow::anyhow!("{e}"))?))
            })?;
            if plan.is_empty() && !selected {
                eprintln!("pika: no project {name:?}");
                return Ok(ExitCode::FAILURE);
            }
            let what = format!(
                "project {name:?}: {}, {}{}{}",
                plural(plan.sessions.len(), "session"),
                plural(plan.herder_runs.len(), "Herder run"),
                if plan.memory_scopes.is_empty() { "" } else { ", its memory" },
                if selected { ", and its publication" } else { "" },
            );
            (
                yes,
                what,
                Box::new(move || {
                    store.tx(|tx| {
                        Ok(pika_core::gc::delete_project_tx(tx, &cfg, uid, &name, now)?
                            .map(|o| Deleted { deleted_sessions: o.deleted_sessions, deleted_herder_runs: o.deleted_herder_runs }))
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

/// Whether to go ahead with a deletion: at once with `--yes`; on a terminal when the answer is `y` or `yes`; never
/// when stdin is not a terminal without `--yes`, so a script cannot delete by piping an answer in by mistake.
fn confirmed(yes: bool, terminal: bool, input: &mut impl std::io::BufRead, out: &mut impl std::io::Write) -> Result<bool> {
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

/// Reads a new password twice without echo from the terminal, or once from stdin with one trailing newline removed.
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
    if first.chars().count() < crate::auth::MIN_PASSWORD_CHARS {
        bail!("the password needs at least {} characters", crate::auth::MIN_PASSWORD_CHARS);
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
            assert_eq!(ask(false, true, answer), (false, "Delete? [y/N] nothing deleted\n".into()), "{answer:?}");
        }
        // A piped "y" does not count.
        let (go, out) = ask(false, false, "y\n");
        assert!(!go && out.contains("--yes"), "{out}");
    }

    #[test]
    fn delete_subcommands_parse() {
        let cli = Cli::try_parse_from(["pika", "delete", "session", "abc", "--yes"]).unwrap();
        assert!(matches!(cli.command, Command::Delete { what: DeleteAction::Session { ref id, yes: true } } if id == "abc"));
        let cli = Cli::try_parse_from(["pika", "delete", "project", "my widgets"]).unwrap();
        assert!(matches!(cli.command, Command::Delete { what: DeleteAction::Project { ref name, yes: false } } if name == "my widgets"));
    }

    #[test]
    fn nodes_are_off_by_default() {
        let nodes = |extra: &[&str]| match Cli::try_parse_from([&["pika", "serve"][..], extra].concat()) {
            Ok(Cli { command: Command::Serve { nodes, nodes_insecure, .. }, .. }) => Some((nodes, nodes_insecure)),
            _ => None,
        };
        assert_eq!(nodes(&[]), Some((false, false)));
        assert_eq!(nodes(&["--nodes"]), Some((true, false)));
        let cli = Cli::try_parse_from(["pika", "node", "rename", "node01", "build box"]).unwrap();
        assert!(matches!(cli.command, Command::Node { action: NodeAction::Rename { ref node, ref name } }
            if node == "node01" && name == "build box"));
    }
}
