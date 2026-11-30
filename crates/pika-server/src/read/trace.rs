//! `GET sessions/:id/trace`: one compact, session-wide list of records for the trajectory view, built from `.pdx`
//! segments and unsealed tail lines via `ReadPin`.

use std::collections::HashSet;
use pika_core::EngineConfig;
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{ReadPin, ReadScope, read_pinned_lines};
use super::sessions::build_spokesman_map;
use super::stream_data::{SessionAssembly, load_session_assembly, resolve_seq_byte_range};
use crate::meta::RusqliteMeta;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock};

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt::Write as _;
use std::sync::LazyLock;

use rusqlite::Row;
use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};

use super::sessions::Tokens;
use super::{ReadError, ApiReadResult, redaction};
use pika_core::requests::{FIRST_TOKEN_KINDS, MAX_TIME_MS};
use crate::util::{cut_chars, parse_json_lenient};

/// `userText` is cut to this many characters.
pub const USER_TEXT_CHARS: usize = 200;
/// `text` and `summary` are cut to this many characters.
pub const SUMMARY_CHARS: usize = 160;
/// A request's timing is left out more than this long before its model call's start ...
const TIMING_BEFORE_MS: i64 = 60_000;
/// ... or after its end.
const TIMING_AFTER_MS: i64 = 1_000;
/// A model call's `durationMs` over a week is left out.
const MAX_DURATION_MS: f64 = 7.0 * 24.0 * 3600.0 * 1000.0;

/// Random per server process, so a new build, whose trace may differ for the same rows, never matches an old tag.
pub(crate) static INSTANCE: LazyLock<[u8; 8]> = LazyLock::new(crate::util::random_bytes);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trace {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_at: Option<i64>,
    pub turns: Vec<TraceTurn>,
    pub records: Vec<Record>,
    pub children: Vec<TraceChild>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceTurn {
    pub index: i64,
    pub start_seq: i64,
    pub end_seq: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    pub duration_ms: i64,
    pub user_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_type: Option<String>,
    pub model_calls: i64,
    pub tool_calls: i64,
    pub tool_errors: i64,
    pub cost: f64,
    pub tokens: Tokens,
    /// For a `superagent-report` turn: each report's header line, read from the whole prompt before it is cut.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reports: Option<Vec<TurnReport>>,
}

/// The `#<ticketId> <kind> · <title>` line that starts each report of a `superagent-report` message.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnReport {
    pub ticket_id: i64,
    pub kind: String,
    pub title: String,
}

/// The custom message type of superagent's ticket reports.
pub const REPORT_TYPE: &str = "superagent-report";
/// At most this many reports are read from one message.
pub const MAX_REPORTS: usize = 50;
/// A report kind is at most this long.
const REPORT_KIND_CHARS: usize = 32;

/// The reports of a `superagent-report` message's text: each line `#<ticketId> <kind> · <title>` that starts the text
/// or follows a blank line, with an id from 1 to `TICKET_ID_MAX` and a kind of lowercase letters and `-`. Titles are
/// cut to `TICKET_TITLE_CHARS`.
pub fn reports_of(text: &str) -> Vec<TurnReport> {
    let mut reports = Vec::new();
    let mut starts = true;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            starts = true;
            continue;
        }
        if std::mem::take(&mut starts) {
            if let Some(report) = report_line(line) {
                reports.push(report);
                if reports.len() == MAX_REPORTS {
                    break;
                }
            }
        }
    }
    reports
}

fn report_line(line: &str) -> Option<TurnReport> {
    let rest = line.strip_prefix('#')?;
    let (id, rest) = rest.split_once(' ')?;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let ticket_id = id.parse::<i64>().ok().filter(|id| (1..=TICKET_ID_MAX).contains(id))?;
    let (kind, title) = rest.split_once(" · ").map_or((rest.trim_end_matches(" ·"), ""), |(k, t)| (k, t));
    let valid = |c: char| c.is_ascii_lowercase() || c == '-';
    if kind.is_empty() || kind.chars().count() > REPORT_KIND_CHARS || !kind.chars().all(valid) {
        return None;
    }
    let mut title = one_line(title);
    cut_to(&mut title, TICKET_TITLE_CHARS);
    Some(TurnReport { ticket_id, kind: kind.to_owned(), title })
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Record {
    Llm(LlmRecord),
    Tool(ToolRecord),
    Compaction(SummaryRecord),
    BranchSummary(SummaryRecord),
}

impl Record {
    pub(crate) fn seq(&self) -> i64 {
        match self {
            Record::Llm(r) => r.seq,
            Record::Tool(r) => r.seq,
            Record::Compaction(r) | Record::BranchSummary(r) => r.seq,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmRecord {
    pub seq: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_token_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub cost: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<bool>,
    pub tool_calls: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spokesman_seq: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRecord {
    pub seq: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<i64>,
    pub call_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    pub is_error: bool,
    pub summary: String,
    /// Original public arguments live only until response redaction, before summary selection and formatting.
    #[serde(skip)]
    pub(crate) arguments: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_size: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_session_id: Option<String>,
}

/// A `compaction` or `branch_summary` entry.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryRecord {
    pub seq: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens_before: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceChild {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_at: Option<i64>,
    pub entry_count: i64,
    pub tokens: Tokens,
    pub cost: f64,
    pub title: String,
    /// The link's `superagent` data, validated; owner namespace only (a public trace never has it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ticket: Option<TraceTicket>,
}

/// A superagent ticket child's metadata, from its link's `superagent: { ticketId, branch, title }`.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TraceTicket {
    pub id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// The highest ticket id taken; a larger or non-integer `ticketId` gives no ticket.
pub const TICKET_ID_MAX: i64 = 1_000_000_000;
/// A longer branch name is left out (a cut one would name another branch).
pub const TICKET_BRANCH_CHARS: usize = 255;
/// A ticket title is cut to this many characters.
pub const TICKET_TITLE_CHARS: usize = 200;

/// The ticket of a link's data: `superagent.ticketId` must be an integer from 1 to `TICKET_ID_MAX`; `branch` and
/// `title` are kept when they are strings, non-blank after `one_line`, the branch at most `TICKET_BRANCH_CHARS`
/// characters and the title cut to `TICKET_TITLE_CHARS`. Anything else is ignored.
pub fn ticket_of(data: &str) -> Option<TraceTicket> {
    let value: Value = serde_json::from_str(data).ok()?;
    let sa = value.get("superagent")?.as_object()?;
    let id = sa.get("ticketId")?.as_i64().filter(|id| (1..=TICKET_ID_MAX).contains(id))?;
    let text = |key: &str| sa.get(key).and_then(Value::as_str).map(one_line).filter(|s| !s.is_empty());
    let branch = text("branch").filter(|b| b.chars().count() <= TICKET_BRANCH_CHARS);
    let title = text("title").map(|mut t| {
        cut_to(&mut t, TICKET_TITLE_CHARS);
        t
    });
    Some(TraceTicket { id, branch, title })
}

pub(crate) const CHILDREN_SQL: &str = "SELECT s.id, s.started_at, s.last_at, s.entry_count, s.input, s.output, s.cache_read,
         s.cache_write, s.cost, s.title, s.herder_run_id, l.parent_tool_call_id, l.agent_type, l.description, l.kind, l.data
     FROM sessions s LEFT JOIN session_links l USING (sid)
     WHERE s.parent_session_id = ?1 ORDER BY s.started_at IS NULL, s.started_at, s.id";

/// A session's start and end, as `SessionSummary` reports them: none without entries or times.
pub(crate) fn times(started_at: Option<i64>, last_at: i64, entry_count: i64) -> (Option<i64>, Option<i64>) {
    let has_time = entry_count > 0 && (started_at.is_some() || last_at != 0);
    let last = has_time.then_some(last_at);
    (if has_time { started_at.or(last) } else { None }, last)
}

/// Trims blanks and control characters and replaces the control characters left with spaces. It does not cut: `cut`
/// does, after a published trace is scrubbed, since a credential cut in two is no longer recognised.
pub(crate) fn one_line(s: &str) -> String {
    let blank = |c: char| c.is_whitespace() || c.is_control();
    s.trim_matches(blank).chars().map(|c| if c.is_control() { ' ' } else { c }).collect()
}

fn cut_to(s: &mut String, max: usize) {
    let len = cut_chars(s, max).len();
    s.truncate(len);
}

/// Cuts `userText` to `USER_TEXT_CHARS` characters and `text` and `summary` to `SUMMARY_CHARS`. A text trimmed by
/// `one_line` ends in a non-blank, so cutting it keeps what cutting before trimming would.
pub(crate) fn cut(trace: &mut Trace) {
    for turn in &mut trace.turns {
        if turn.custom_type.as_deref() == Some(REPORT_TYPE) {
            turn.reports = Some(reports_of(&turn.user_text));
        }
        cut_to(&mut turn.user_text, USER_TEXT_CHARS);
    }
    for record in &mut trace.records {
        match record {
            Record::Llm(LlmRecord { text: Some(text), .. }) => cut_to(text, SUMMARY_CHARS),
            Record::Tool(record) => cut_to(&mut record.summary, SUMMARY_CHARS),
            _ => {}
        }
    }
}

/// Finishes a public trace after its original text and arguments have been scrubbed together. Formatting is last:
/// collapsing newlines or selecting a command's first line earlier can hide an unterminated PEM from the rules.
pub(super) fn finish_public(trace: &mut Trace) {
    for record in &mut trace.records {
        match record {
            Record::Llm(LlmRecord { text: Some(text), .. }) => *text = one_line(text),
            Record::Tool(record) => {
                if let Some(args) = record.arguments.take() {
                    record.summary = tool_summary(record.name.as_deref().unwrap_or(""), &args);
                }
            }
            _ => {}
        }
    }
    cut(trace);
}

fn first_line(s: &str) -> &str {
    let s = s.trim_start();
    s.split(['\n', '\r']).next().unwrap_or(s)
}

/// A string borrowed from the JSON text unless it has escapes.
#[derive(Deserialize)]
struct Text<'a>(#[serde(borrow)] Cow<'a, str>);

/// A tool call's arguments: each top-level key with its raw value, in order, so a summary decodes only the strings it
/// uses.
struct Args<'a>(Vec<(Cow<'a, str>, &'a RawValue)>);

impl<'de: 'a, 'a> Deserialize<'de> for Args<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ArgsVisitor<'a>(std::marker::PhantomData<&'a ()>);
        impl<'de: 'a, 'a> Visitor<'de> for ArgsVisitor<'a> {
            type Value = Args<'a>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Args<'a>, M::Error> {
                let mut fields = Vec::new();
                while let Some((Text(key), value)) = map.next_entry::<Text<'de>, &'de RawValue>()? {
                    fields.push((key, value));
                }
                Ok(Args(fields))
            }
        }
        deserializer.deserialize_map(ArgsVisitor(std::marker::PhantomData))
    }
}

/// What a summary reads from a tool call's arguments.
trait ArgSource {
    /// The value of `key`, if it is a string.
    fn string(&self, key: &str) -> Option<Cow<'_, str>>;
    /// The value of `key`, if it is a number, or else a non-blank string, trimmed.
    fn number(&self, key: &str) -> Option<String>;
    /// The string values with their keys, in order.
    fn strings(&self) -> impl Iterator<Item = (&str, Cow<'_, str>)>;
}

/// Lenient parses of arguments that the borrowed parse rejects, and tests.
impl ArgSource for Value {
    fn string(&self, key: &str) -> Option<Cow<'_, str>> {
        self.get(key).and_then(Value::as_str).map(Cow::Borrowed)
    }

    fn number(&self, key: &str) -> Option<String> {
        match self.get(key)? {
            Value::Number(n) => Some(n.to_string()),
            Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
            _ => None,
        }
    }

    fn strings(&self) -> impl Iterator<Item = (&str, Cow<'_, str>)> {
        self.as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.as_str(), Cow::Borrowed(v.as_str()?))))
    }
}

fn raw_string(raw: &RawValue) -> Option<Cow<'_, str>> {
    let raw = raw.get();
    if !raw.starts_with('"') {
        return None;
    }
    match serde_json::from_str::<Text>(raw) {
        Ok(Text(s)) => Some(s),
        // A lone surrogate escape, which only the lenient parse accepts.
        Err(_) => match parse_json_lenient(raw) {
            Ok(Value::String(s)) => Some(Cow::Owned(s)),
            _ => None,
        },
    }
}

impl ArgSource for Args<'_> {
    fn string(&self, key: &str) -> Option<Cow<'_, str>> {
        // The last of duplicate keys wins, as in a parsed object.
        self.0.iter().rfind(|(k, _)| k == key).and_then(|(_, v)| raw_string(v))
    }

    fn number(&self, key: &str) -> Option<String> {
        let (_, raw) = self.0.iter().rfind(|(k, _)| k == key)?;
        match raw_string(raw) {
            Some(s) => Some(s.trim().to_owned()).filter(|s| !s.is_empty()),
            None => serde_json::from_str::<serde_json::Number>(raw.get()).ok().map(|n| n.to_string()),
        }
    }

    fn strings(&self) -> impl Iterator<Item = (&str, Cow<'_, str>)> {
        self.0.iter().filter_map(|(k, v)| Some((k.as_ref(), raw_string(v)?)))
    }
}

fn arg_str<'a>(args: &'a impl ArgSource, keys: &[&str]) -> Option<Cow<'a, str>> {
    keys.iter().find_map(|k| args.string(k)).filter(|s| !s.trim().is_empty())
}

/// The first string argument of at most `SUMMARY_CHARS` characters, or else the first line of the first string
/// argument.
fn first_string(args: &impl ArgSource) -> Option<String> {
    let mut first = None;
    for (_, s) in args.strings().filter(|(_, s)| !s.trim().is_empty()) {
        if s.chars().nth(SUMMARY_CHARS).is_none() {
            return Some(one_line(&s));
        }
        first.get_or_insert(s);
    }
    first.map(|s| one_line(first_line(&s)))
}

/// A tool call's one-line summary from its name and arguments (see the spec's `trace` route).
fn tool_summary(name: &str, args: &impl ArgSource) -> String {
    let path = || arg_str(args, &["path", "file_path"]);
    let text = match name.to_ascii_lowercase().as_str() {
        "bash" | "shell" | "powershell" => arg_str(args, &["command", "cmd"]).map(|c| one_line(first_line(&c))),
        "read" => path().map(|p| {
            let range = match (args.number("offset"), args.number("limit")) {
                (Some(offset), Some(limit)) => format!(":{offset}-{limit}"),
                (Some(offset), None) => format!(":{offset}"),
                (None, Some(limit)) => format!(":-{limit}"),
                (None, None) => String::new(),
            };
            one_line(&format!("{p}{range}"))
        }),
        "write" | "edit" => path().map(|p| one_line(&p)),
        "grep" | "find" | "ls" | "glob" => match (arg_str(args, &["pattern"]), path()) {
            (Some(pattern), Some(path)) => Some(one_line(&format!("{pattern} in {path}"))),
            (pattern, path) => pattern.or(path).map(|s| one_line(&s)),
        },
        "web_search" => arg_str(args, &["query"]).map(|s| one_line(&s)),
        "web_fetch" => arg_str(args, &["url"]).map(|s| one_line(&s)),
        "agent" => match (arg_str(args, &["subagent_type"]), arg_str(args, &["description"])) {
            (Some(ty), Some(description)) => Some(one_line(&format!("{ty}: {description}"))),
            (ty, description) => ty.or(description).map(|s| one_line(&s)),
        },
        _ => None,
    };
    text.or_else(|| first_string(args)).unwrap_or_default()
}

/// The owner's summary from stored arguments, which are JSON; anything but an object summarizes as empty.
pub(crate) fn arguments_summary(name: &str, arguments: &str) -> String {
    match serde_json::from_str::<Args>(arguments) {
        Ok(args) => tool_summary(name, &args),
        // A lone surrogate escape, which only the lenient parse accepts.
        Err(_) if arguments.trim_start().starts_with('{') => {
            parse_json_lenient(arguments).map(|v| tool_summary(name, &v)).unwrap_or_default()
        }
        Err(_) => String::new(),
    }
}

#[derive(Deserialize)]
struct AssistantLine<'a> {
    #[serde(borrow)]
    message: Option<AssistantMessage<'a>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssistantMessage<'a> {
    #[serde(borrow, default)]
    content: Option<Vec<Block<'a>>>,
    duration_ms: Option<f64>,
}

#[derive(Deserialize)]
struct Block<'a> {
    #[serde(rename = "type", borrow)]
    ty: Option<Cow<'a, str>>,
    #[serde(borrow)]
    text: Option<Cow<'a, str>>,
}

/// What the trace shows of an assistant line: its first non-empty text, whether it has a thinking block, and its
/// `durationMs`.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct AssistantFacts {
    pub(crate) text: Option<String>,
    pub(crate) thinking: bool,
    pub(crate) duration_ms: Option<f64>,
}

pub(crate) fn assistant_facts(line: &str, public: bool) -> AssistantFacts {
    let from_blocks = |types: &mut dyn Iterator<Item = (Option<&str>, Option<&str>)>, duration_ms| {
        let mut facts = AssistantFacts { duration_ms, ..AssistantFacts::default() };
        for (ty, text) in types {
            match ty {
                Some("thinking") => facts.thinking = true,
                Some("text") if facts.text.is_none() => {
                    facts.text = text
                        .map(super::spokesman::strip_marker)
                        .filter(|t| !t.trim().is_empty())
                        .map(|t| if public { t.to_owned() } else { one_line(t) });
                }
                _ => {}
            }
        }
        facts
    };
    // Typed parsing skips the tool arguments and thinking text without building values for them.
    if let Ok(parsed) = serde_json::from_str::<AssistantLine>(line) {
        let Some(message) = parsed.message else { return AssistantFacts::default() };
        let blocks = message.content.unwrap_or_default();
        return from_blocks(&mut blocks.iter().map(|b| (b.ty.as_deref(), b.text.as_deref())), message.duration_ms);
    }
    let Ok(v) = parse_json_lenient(line) else { return AssistantFacts::default() };
    let message = &v["message"];
    let blocks = message["content"].as_array().map(Vec::as_slice).unwrap_or_default();
    from_blocks(&mut blocks.iter().map(|b| (b["type"].as_str(), b["text"].as_str())), message["durationMs"].as_f64())
}

/// A model call's start and end: pi's `timestamp` is when the request started, and `durationMs` runs from it to the end
/// of the response; the entry is appended after the response, so its time is the end when `durationMs` is absent.
/// Implausible times and durations are left out.
pub(crate) fn llm_times(ts: Option<i64>, at: Option<i64>, duration_ms: Option<f64>) -> (Option<i64>, Option<i64>) {
    let plausible = |t: &i64| (0..=MAX_TIME_MS).contains(t);
    let (start, at) = (ts.filter(plausible), at.filter(plausible));
    let end = match (start, duration_ms) {
        (Some(start), Some(ms)) if (0.0..=MAX_DURATION_MS).contains(&ms) => start.checked_add(ms.round() as i64).or(at),
        _ => at,
    };
    (start, end)
}

/// A request's stored `timing` (see `requests::timing`).
#[derive(Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Timing {
    pub(crate) sent_at: Option<i64>,
    pub(crate) response_at: Option<i64>,
    pub(crate) first_token_at: Option<i64>,
    pub(crate) first_token: Option<String>,
}

/// The timing of a model call's request, without times implausible for the call: those more than `TIMING_BEFORE_MS`
/// before its start or `TIMING_AFTER_MS` after its end, when known. `firstToken` goes with `firstTokenAt`.
pub(crate) fn llm_timing(timing: Option<&str>, start: Option<i64>, end: Option<i64>) -> Timing {
    let Some(t) = timing.and_then(|t| serde_json::from_str::<Timing>(t).ok()) else { return Timing::default() };
    let plausible = |t: &i64| {
        (0..=MAX_TIME_MS).contains(t)
            && start.is_none_or(|start| *t >= start.saturating_sub(TIMING_BEFORE_MS))
            && end.is_none_or(|end| *t <= end.saturating_add(TIMING_AFTER_MS))
    };
    let first_token_at = t.first_token_at.filter(plausible);
    Timing {
        sent_at: t.sent_at.filter(plausible),
        response_at: t.response_at.filter(plausible),
        first_token_at,
        first_token: t.first_token.filter(|k| first_token_at.is_some() && FIRST_TOKEN_KINDS.contains(&k.as_str())),
    }
}

pub(crate) fn tokens_before(line: &str) -> Option<i64> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Summary {
        tokens_before: Option<Value>,
    }
    let value = match serde_json::from_str::<Summary>(line) {
        Ok(s) => s.tokens_before,
        Err(_) => parse_json_lenient(line).ok().and_then(|v| v.get("tokensBefore").cloned()),
    }?;
    value.as_i64().or_else(|| value.as_f64().map(|f| f.round() as i64))
}

pub(crate) fn child_row(r: &Row) -> rusqlite::Result<TraceChild> {
    let (started_at, last_at) = times(r.get(1)?, r.get(2)?, r.get(3)?);
    let herder_run: Option<String> = r.get(10)?;
    let kind: Option<String> = r.get(14)?;
    Ok(TraceChild {
        session_id: r.get(0)?,
        parent_tool_call_id: r.get(11)?,
        agent_type: r.get(12)?,
        description: r.get(13)?,
        kind: if kind.as_deref() == Some("herder-step") || herder_run.is_some() { "herder-step" } else { "subagent" },
        started_at,
        last_at,
        entry_count: r.get(3)?,
        tokens: Tokens { input: r.get(4)?, output: r.get(5)?, cache_read: r.get(6)?, cache_write: r.get(7)? },
        cost: r.get(8)?,
        title: r.get::<_, Option<String>>(9)?.unwrap_or_default(),
        ticket: text_ref(r, 15)?.and_then(ticket_of),
    })
}

/// A text column without copying it.
fn text_ref<'a>(r: &'a Row, i: usize) -> rusqlite::Result<Option<&'a str>> {
    Ok(r.get_ref(i)?.as_str_or_null()?)
}


const FINGERPRINT_SQL: &str = "SELECT s.sid, s.entry_count, s.last_at,
         c.n, c.entries, c.last_at,
         (SELECT value FROM settings WHERE key = 'derived_generation')
     FROM sessions s,
         (SELECT COUNT(*) AS n, COALESCE(SUM(entry_count), 0) AS entries, MAX(last_at) AS last_at
          FROM sessions WHERE parent_session_id = ?1) c
     WHERE s.id = ?1";

pub fn fingerprint(meta: &RusqliteMeta, id: &str) -> ApiReadResult<String> {
    let raw = meta.with_reader(|conn| {
        let row = conn
            .prepare_cached(FINGERPRINT_SQL)?
            .query_row([id], |r| {
                let mut key = hex::encode(*INSTANCE);
                for i in 0..6 {
                    write!(key, ".{:?}", r.get::<_, Option<i64>>(i)?).expect("writing to string");
                }
                if let Some(generation) = r.get::<_, Option<Vec<u8>>>(6)? {
                    write!(key, ".{}", hex::encode(generation)).expect("writing to string");
                }
                Ok(key)
            })
            .map_err(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => ReadError::NotFound,
                other => other.into(),
            })?;
        Ok(row)
    })?;
    Ok(hex::encode(&Sha256::digest(raw.as_bytes())[..16]))
}

pub async fn trace_if_changed(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    prices: &PriceTable,
    id: &str,
    unchanged: impl FnOnce(&str) -> bool,
) -> ApiReadResult<(String, Option<Trace>)> {
    let fp = fingerprint(meta, id)?;
    if unchanged(&fp) {
        return Ok((fp, None));
    }
    let trace = trace_scoped(cfg, meta, objs, prices, id, ReadScope::Owner).await?;
    Ok((fp, Some(trace)))
}

pub async fn trace_scoped(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    prices: &PriceTable,
    id: &str,
    scope: ReadScope,
) -> ApiReadResult<Trace> {
    let redact = scope != ReadScope::Owner;
    let assembly = load_session_assembly(cfg, meta, objs, prices, id, scope).await?;

    let (started_at, last_at, mut children) = meta.with_reader(|conn| {
        let (started_at, last_at, entry_count): (Option<i64>, i64, i64) = conn
            .prepare_cached("SELECT started_at, last_at, entry_count FROM sessions WHERE id = ?1")?
            .query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => ReadError::NotFound,
                other => other.into(),
            })?;
        let (started_at, last_at) = times(started_at, last_at, entry_count);
        let children = conn
            .prepare_cached(CHILDREN_SQL)?
            .query_map([id], child_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((started_at, last_at, children))
    })?;

    if redact {
        children.iter_mut().for_each(|c| c.ticket = None);
    }

    let mut child_of: HashMap<&str, &str> = HashMap::new();
    for child in &children {
        if let Some(call_id) = &child.parent_tool_call_id {
            child_of.entry(call_id.as_str()).or_insert(child.session_id.as_str());
        }
    }

    let (rewrites_by_target, _) = build_spokesman_map(&assembly);
    let model_seq_set: HashSet<u32> = assembly.model_calls.iter().map(|m| m.seq).collect();

    // Build turns using priced call costs.
    let turns: Vec<TraceTurn> = assembly
        .turns
        .iter()
        .map(|pt| {
            let mut cost = 0.0_f64;
            for mc in assembly
                .model_calls
                .iter()
                .filter(|m| m.seq >= pt.start_seq && m.seq <= pt.end_seq)
            {
                cost += assembly.call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
            }
            for ue in assembly
                .usage_events
                .iter()
                .filter(|u| u.seq >= pt.start_seq && u.seq <= pt.end_seq && !model_seq_set.contains(&u.seq))
            {
                cost += ue.recorded_cost;
            }
            TraceTurn {
                index: i64::from(pt.idx),
                start_seq: i64::from(pt.start_seq),
                end_seq: i64::from(pt.end_seq),
                at: pt.at,
                duration_ms: pt.duration_ms,
                user_text: pt.user_text.clone(),
                custom_type: pt.start_custom_type.clone(),
                model_calls: i64::from(pt.model_calls),
                tool_calls: i64::from(pt.tool_calls),
                tool_errors: i64::from(pt.tool_errors),
                cost,
                tokens: Tokens {
                    input: pt.tokens[0],
                    output: pt.tokens[1],
                    cache_read: pt.tokens[2],
                    cache_write: pt.tokens[3],
                },
                reports: None,
            }
        })
        .collect();

    // Collect full line texts when `redact` is true (so `redaction::trace` scrubs full lines before formatting/cutting)
    // or for compaction `tokens_before`.
    let raw_lines_by_seq = load_trace_raw_lines(&assembly, meta, objs, redact).await?;

    let mut records = Vec::new();
    let mut calls_per_seq: HashMap<u32, i64> = HashMap::new();
    let mut tool_summary_map: HashMap<&str, &str> = HashMap::new();
    for ts in &assembly.owner_trace.tool_summaries {
        tool_summary_map.insert(ts.call_id.as_str(), ts.summary_160.as_str());
    }

    for tc in &assembly.tool_calls {
        let Some(seq) = tc.call_seq.or(tc.result_seq) else {
            continue;
        };
        if let Some(call_seq) = tc.call_seq {
            *calls_per_seq.entry(call_seq).or_default() += 1;
        }
        let summary = if redact {
            String::new()
        } else if let Some(s) = tool_summary_map.get(tc.call_id.as_str()) {
            (*s).to_owned()
        } else {
            tc.arguments
                .as_deref()
                .map(|args| arguments_summary(tc.name.as_deref().unwrap_or(""), args))
                .unwrap_or_default()
        };
        let is_memory = tc
            .name
            .as_deref()
            .is_some_and(pika_core::fold::is_memory_tool)
            || assembly.pin.memory_calls.contains(&tc.call_id);
        let arguments = if redact && !is_memory {
            tc.arguments
                .as_deref()
                .and_then(|args| parse_json_lenient(args).ok())
        } else {
            None
        };
        records.push(Record::Tool(ToolRecord {
            seq: i64::from(seq),
            result_seq: tc.result_seq.map(i64::from),
            turn: tc.turn.map(i64::from),
            summary,
            arguments,
            child_session_id: child_of.get(tc.call_id.as_str()).map(|s| (*s).to_owned()),
            call_id: tc.call_id.clone(),
            name: tc.name.clone(),
            start: tc.started_at,
            end: tc.ended_at,
            duration_ms: if tc.started_at.is_some() { tc.duration_ms } else { None },
            is_error: tc.is_error.unwrap_or(false),
            output_size: tc.output_size,
        }));
    }

    let owner_facts_map: HashMap<u32, _> = assembly
        .owner_trace
        .assistant_facts
        .iter()
        .map(|af| (af.seq, af))
        .collect();
    let compaction_tokens_map: HashMap<u32, Option<i64>> = assembly
        .owner_trace
        .compaction_tokens
        .iter()
        .map(|ct| (ct.seq, ct.tokens_before))
        .collect();

    let mut position: HashMap<String, usize> = HashMap::new();
    for e in &assembly.entries {
        if !e.tool_call_ids.is_empty() {
            for (idx, call_id) in e.tool_call_ids.iter().enumerate() {
                position.insert(call_id.clone(), idx + 1);
            }
        }
    }

    for mc in &assembly.model_calls {
        let (text, thinking, duration_ms) = if redact {
            let facts = raw_lines_by_seq
                .get(&mc.seq)
                .map(|line| assistant_facts(line, true))
                .unwrap_or_default();
            (facts.text, facts.thinking, facts.duration_ms)
        } else if let Some(af) = owner_facts_map.get(&mc.seq) {
            (af.summary_160.clone(), af.thinking, af.duration_ms)
        } else {
            (None, false, None)
        };
        let (start, end) = llm_times(mc.ts, mc.at, duration_ms);
        let timing = llm_timing(mc.timing.as_deref(), start, end);
        let cost = assembly.call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
        records.push(Record::Llm(LlmRecord {
            seq: i64::from(mc.seq),
            turn: mc.turn.map(i64::from),
            start,
            end,
            sent_at: timing.sent_at,
            response_at: timing.response_at,
            first_token_at: timing.first_token_at,
            first_token: timing.first_token,
            model: mc.model.clone(),
            stop_reason: mc.stop_reason.clone(),
            error: mc.error_message.clone(),
            input: mc.tokens[0],
            output: mc.tokens[1],
            cache_read: mc.tokens[2],
            cache_write: mc.tokens[3],
            cost,
            request_id: if redact { None } else { mc.request_id.clone() },
            text,
            spokesman_seq: rewrites_by_target.get(&mc.seq).map(|r| r.seq),
            thinking: thinking.then_some(true),
            tool_calls: calls_per_seq.get(&mc.seq).copied().unwrap_or(0),
        }));
    }

    for e in &assembly.entries {
        if e.entry_type == "compaction" {
            let tb = compaction_tokens_map
                .get(&e.seq)
                .copied()
                .flatten()
                .or_else(|| raw_lines_by_seq.get(&e.seq).and_then(|l| tokens_before(l)));
            records.push(Record::Compaction(SummaryRecord {
                seq: i64::from(e.seq),
                turn: e.turn.map(i64::from),
                at: e.ts,
                tokens_before: tb,
            }));
        } else if e.entry_type == "branch_summary" {
            records.push(Record::BranchSummary(SummaryRecord {
                seq: i64::from(e.seq),
                turn: e.turn.map(i64::from),
                at: e.ts,
                tokens_before: None,
            }));
        }
    }

    records.sort_by_cached_key(|r| {
        let rank = match r {
            Record::Tool(t) => position.get(&t.call_id).copied().unwrap_or(usize::MAX),
            _ => 0,
        };
        (r.seq(), rank)
    });

    let mut trace = Trace {
        session_id: id.to_owned(),
        started_at,
        last_at,
        turns,
        records,
        children,
    };

    if scope == ReadScope::Public {
        meta.with_reader(|conn| {
            let tx = conn.unchecked_transaction()?;
            crate::read::publishing::require(&tx, id)?;
            crate::read::publishing::trace(&tx, &mut trace)?;
            Ok(())
        })?;
    }

    if redact {
        redaction::trace(&mut trace);
    } else {
        cut(&mut trace);
    }
    Ok(trace)
}

async fn load_trace_raw_lines(
    assembly: &SessionAssembly,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    redact: bool,
) -> ApiReadResult<HashMap<u32, String>> {
    if !redact {
        return Ok(HashMap::new());
    }
    let mut wanted: HashSet<u32> = HashSet::new();
    for mc in &assembly.model_calls {
        wanted.insert(mc.seq);
    }
    for e in &assembly.entries {
        if e.entry_type == "compaction" {
            wanted.insert(e.seq);
        }
    }
    if wanted.is_empty() {
        return Ok(HashMap::new());
    }

    let pin: &ReadPin = &assembly.pin;
    let lines = if let (Some(&min_s), Some(&max_s)) = (wanted.iter().min(), wanted.iter().max()) {
        if let Some((start_off, end_off)) = resolve_seq_byte_range(
            pin,
            meta,
            objs,
            u64::from(min_s),
            u64::from(max_s),
            usize::try_from(max_s - min_s + 1).unwrap_or(usize::MAX),
        )
        .await?
        {
            read_pinned_lines(
                pin,
                meta,
                objs,
                &RealZstd,
                &SystemClock,
                start_off,
                end_off,
            )
            .await?
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    let mut out = HashMap::new();
    for line in lines {
        if wanted.contains(&line.seq)
            && let Ok(text) = std::str::from_utf8(&line.bytes)
        {
            out.insert(line.seq, text.to_owned());
        }
    }
    Ok(out)
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn report_headers_and_ticket_data() {
        let r = |id, kind: &str, title: &str| TurnReport { ticket_id: id, kind: kind.into(), title: title.into() };
        let text = "#3 ready · Fix the parser\nTests pass.\n#9 failed · not a header, inside a report\n\n  #4 merge-refused · Bump deps  \n\n#x ready · bad id\n\n#0 ready · zero\n\n#5 Ready · upper\n\n#6 waiting";
        assert_eq!(reports_of(text), [r(3, "ready", "Fix the parser"), r(4, "merge-refused", "Bump deps"), r(6, "waiting", "")]);
        assert_eq!(reports_of(&"#1 ready · t\n\n".repeat(80)).len(), MAX_REPORTS);
        assert_eq!(reports_of(&format!("#2 ready · {}", "y".repeat(300)))[0].title.chars().count(), TICKET_TITLE_CHARS);
        assert!(reports_of("plain text").is_empty());

        assert_eq!(ticket_of(r#"{"superagent":{"ticketId":2,"branch":"pi/2-x","title":"X"}}"#), Some(TraceTicket { id: 2, branch: Some("pi/2-x".into()), title: Some("X".into()) }));
        assert_eq!(ticket_of(r#"{"superagent":{"ticketId":2000000000}}"#), None);
        assert_eq!(ticket_of(r#"{"superagent":null}"#), None);
        assert_eq!(ticket_of("not json"), None);
        assert_eq!(ticket_of(r#"{"superagent":{"ticketId":2,"branch":"  "}}"#), Some(TraceTicket { id: 2, branch: None, title: None }));
    }

    #[test]
    fn summaries_by_tool_family() {
        let s = |name: &str, args: Value| {
            let mut summary = tool_summary(name, &args);
            cut_to(&mut summary, SUMMARY_CHARS);
            summary
        };
        assert_eq!(s("bash", json!({ "command": "\n  cargo test\n--locked", "timeout": 60 })), "cargo test");
        assert_eq!(s("read", json!({ "path": "src/a.rs", "offset": 10, "limit": 40 })), "src/a.rs:10-40");
        assert_eq!(s("read", json!({ "path": "src/a.rs", "offset": 10 })), "src/a.rs:10");
        assert_eq!(s("read", json!({ "path": "src/a.rs" })), "src/a.rs");
        assert_eq!(s("edit", json!({ "path": "b.rs", "oldText": "x", "newText": "y" })), "b.rs");
        assert_eq!(s("grep", json!({ "pattern": "fn main", "path": "src" })), "fn main in src");
        assert_eq!(s("ls", json!({ "path": "src" })), "src");
        assert_eq!(s("web_search", json!({ "query": "rust gzip" })), "rust gzip");
        assert_eq!(s("web_fetch", json!({ "url": "https://example.com/a" })), "https://example.com/a");
        assert_eq!(s("Agent", json!({ "subagent_type": "recon", "description": "Map it", "prompt": "..." })), "recon: Map it");
        assert_eq!(s("mcp__rea__decompile", json!({ "n": 3, "target": "libfoo.so" })), "libfoo.so");
        assert_eq!(s("codemode", json!({ "code": format!("const a = 1;\n{}", "x".repeat(300)) })), "const a = 1;");
        assert_eq!(s("other", json!({ "a": 1 })), "");
        assert_eq!(s("bash", json!({ "command": format!("echo\t{}", "é".repeat(400)) })).chars().count(), SUMMARY_CHARS);
        assert_eq!(s("bash", json!({ "command": "a\u{7}b" })), "a b");
    }

    #[test]
    fn assistant_lines() {
        let line = json!({ "type": "message", "message": { "role": "assistant", "durationMs": 1500,
            "content": [{ "type": "thinking", "thinking": "hm" }, { "type": "text", "text": "  " },
                        { "type": "text", "text": "Done.\nNext" }, { "type": "toolCall", "arguments": { "x": [1] } }] } });
        assert_eq!(
            assistant_facts(&line.to_string(), false),
            AssistantFacts { text: Some("Done. Next".into()), thinking: true, duration_ms: Some(1500.0) }
        );
        // A lone surrogate escape falls back to lenient parsing.
        let lenient = r#"{"message":{"content":[{"type":"text","text":"a\ud83d"}]}}"#;
        assert_eq!(assistant_facts(lenient, false).text.as_deref(), Some("a\u{fffd}"));
        assert_eq!(assistant_facts("not json", false), AssistantFacts::default());
    }

    #[test]
    fn stored_arguments_summarize_as_parsed_ones() {
        let cases = [
            ("bash", json!({ "command": "\n  cargo test\n--locked", "timeout": 60 })),
            ("Bash", json!({ "cmd": "echo \"hi\"\tthere" })),
            ("READ", json!({ "file_path": "src/a.rs", "offset": 1e2, "limit": " 40 " })),
            ("read", json!({ "path": "src/a.rs", "limit": -3 })),
            ("Grep", json!({ "pattern": "\u{1}fn", "path": "src" })),
            ("edit", json!({ "path": "  ", "oldText": "x" })),
            ("codemode", json!({ "code": format!("const a = 1;\n{}", "x".repeat(300)) })),
            ("mcp__rea__decompile", json!({ "n": 3, "nested": { "s": "no" }, "target": "libfoo.so" })),
            ("other", json!({ "a": format!("{}  \u{7}", "é".repeat(158)), "b": "short" })),
            ("other", json!({ "a": format!("{} \u{7}z", "é".repeat(159)) })),
        ];
        for (name, args) in cases {
            assert_eq!(arguments_summary(name, &args.to_string()), tool_summary(name, &args), "{name} {args}");
        }
        // Tool names match case-insensitively for every family.
        assert_eq!(arguments_summary("Bash", r#"{"command":"ls -la\nwc"}"#), "ls -la");
        assert_eq!(arguments_summary("READ", r#"{"path":"a.rs","offset":3}"#), "a.rs:3");
        assert_eq!(arguments_summary("WebFetch", r#"{"url":"u"}"#), "u");
        // Anything but an object summarizes as empty.
        for arguments in ["{not json", r#""rm -rf /""#, r#"["a", "b"]"#, "null", "3", ""] {
            assert_eq!(arguments_summary("bash", arguments), "", "{arguments}");
            assert_eq!(arguments_summary("mcp__x__y", arguments), "", "{arguments}");
        }
        // A lone surrogate escape falls back to lenient parsing.
        assert_eq!(arguments_summary("bash", r#"{"command":"a\ud83d"}"#), "a\u{fffd}");
    }

    #[test]
    fn published_summaries_replace_secret_named_arguments() {
        let summary = |name, mut args: Value| {
            crate::redact::scrub_content(&mut args);
            tool_summary(name, &args)
        };
        let arguments = r#"{"api_key":"FAKElettersOnly","region":"eu"}"#;
        assert_eq!(arguments_summary("configure", arguments), "FAKElettersOnly");
        // Redact the displayed value to its placeholder rather than dropping the field or choosing the next argument.
        assert_eq!(summary("configure", serde_json::from_str(arguments).unwrap()), "[REDACTED]");
        assert_eq!(summary("login", json!({ "password": "FAKEloginPhrase" })), "[REDACTED]");
        assert_eq!(summary("bash", json!({ "command": "ls", "token": "x" })), "ls");
        assert_eq!(summary("read", json!({ "path": "a.rs", "offset": 3 })), "a.rs:3");
    }

    #[test]
    fn one_line_replaces_control_characters_before_trimming() {
        assert_eq!(one_line("\u{1}\u{7f} abc\u{1b}"), "abc");
        assert_eq!(one_line("a\u{0}b"), "a b");
        // A blank at the cut stays unless only blanks follow it.
        let cut = |s: String| {
            let mut s = one_line(&s);
            cut_to(&mut s, SUMMARY_CHARS);
            s
        };
        assert_eq!(cut(format!("{} b", "a".repeat(SUMMARY_CHARS - 1))), format!("{} ", "a".repeat(SUMMARY_CHARS - 1)));
        assert_eq!(cut(format!("{} \u{1}\t ", "a".repeat(SUMMARY_CHARS - 1))), "a".repeat(SUMMARY_CHARS - 1));
    }

    #[test]
    fn implausible_request_times_are_left_out() {
        let all = r#"{"sentAt":1010,"responseAt":1400,"firstTokenAt":2000,"firstToken":"text"}"#;
        let full = Timing { sent_at: Some(1010), response_at: Some(1400), first_token_at: Some(2000), first_token: Some("text".into()) };
        assert_eq!(llm_timing(Some(all), Some(1_000), Some(3_000)), full);
        assert_eq!(llm_timing(Some(all), None, None), full);
        // Up to a minute before the start and a second after the end are kept.
        let (start, end) = (Some(100_000), Some(103_000));
        let edges = r#"{"sentAt":40000,"responseAt":39999,"firstTokenAt":104000,"firstToken":"toolCall"}"#;
        assert_eq!(
            llm_timing(Some(edges), start, end),
            Timing { sent_at: Some(40_000), first_token_at: Some(104_000), first_token: Some("toolCall".into()), ..Timing::default() }
        );
        let late = r#"{"sentAt":100005,"firstTokenAt":104001,"firstToken":"thinking"}"#;
        assert_eq!(llm_timing(Some(late), start, end), Timing { sent_at: Some(100_005), ..Timing::default() });
        // Without an end, only the start bounds them.
        assert_eq!(llm_timing(Some(late), start, None).first_token.as_deref(), Some("thinking"));
        // Only a known kind, and only with its time.
        assert_eq!(llm_timing(Some(r#"{"firstToken":"text"}"#), None, None), Timing::default());
        assert_eq!(llm_timing(Some(r#"{"firstTokenAt":5,"firstToken":"image"}"#), None, None).first_token, None);
        assert_eq!(llm_timing(None, Some(1), Some(2)), Timing::default());
        assert_eq!(llm_timing(Some("not json"), None, None), Timing::default());
    }

    #[test]
    fn implausible_llm_times_are_left_out() {
        let (start, at) = (Some(1_000), Some(5_000));
        assert_eq!(llm_times(start, at, Some(1500.4)), (start, Some(2_500)));
        assert_eq!(llm_times(start, at, None), (start, at));
        for duration in [-1.0, f64::NAN, f64::INFINITY, 1e300, MAX_DURATION_MS + 1.0] {
            assert_eq!(llm_times(start, at, Some(duration)), (start, at), "{duration}");
        }
        assert_eq!(llm_times(Some(i64::MAX), at, Some(10.0)), (None, at));
        assert_eq!(llm_times(Some(-1), Some(i64::MIN), Some(10.0)), (None, None));
        assert_eq!(llm_times(Some(MAX_TIME_MS), None, Some(MAX_DURATION_MS)), (Some(MAX_TIME_MS), Some(MAX_TIME_MS + MAX_DURATION_MS as i64)));
    }
}
