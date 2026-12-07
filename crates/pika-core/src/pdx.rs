use crate::pricing::{ESTIMATED, RECORDED, UNPRICED};
use crate::traits::{Objects, ZstdCodec};
use crate::{CoreError, CoreResult};

pub const PDX_MAGIC: [u8; 4] = *b"PDX1";
pub const PDX_VERSION: u16 = 1;
pub const PDX_HEADER_LEN: usize = 36;
pub const PDX_DIR_ENTRY_LEN: usize = 18;
pub const PDX_ZSTD_LEVEL: i32 = 3;

pub const PRICING_STATE_RECORDED: u8 = RECORDED as u8;
pub const PRICING_STATE_ESTIMATED: u8 = ESTIMATED as u8;
pub const PRICING_STATE_UNPRICED: u8 = UNPRICED as u8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum PdxStreamKind {
    Session = 0,
    HerderJournal = 1,
}

impl PdxStreamKind {
    fn from_u8(v: u8) -> CoreResult<Self> {
        match v {
            0 => Ok(Self::Session),
            1 => Ok(Self::HerderJournal),
            other => Err(CoreError::BadRequest(format!("invalid pdx stream_kind {other}"))),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u16)]
pub enum SectionTag {
    Entries = 1,
    Turns = 2,
    ModelCalls = 3,
    ToolCalls = 4,
    UsageEvents = 5,
    HerderEvents = 6,
    SpokesmanRewrites = 7,
    ContextSnapshots = 8,
    OwnerTraceSummaries = 9,
    FoldCheckpoint = 10,
}

impl SectionTag {
    pub fn from_u16(v: u16) -> CoreResult<Self> {
        match v {
            1 => Ok(Self::Entries),
            2 => Ok(Self::Turns),
            3 => Ok(Self::ModelCalls),
            4 => Ok(Self::ToolCalls),
            5 => Ok(Self::UsageEvents),
            6 => Ok(Self::HerderEvents),
            7 => Ok(Self::SpokesmanRewrites),
            8 => Ok(Self::ContextSnapshots),
            9 => Ok(Self::OwnerTraceSummaries),
            10 => Ok(Self::FoldCheckpoint),
            other => Err(CoreError::BadRequest(format!("unknown pdx section tag {other}"))),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PdxSectionDirEntry {
    pub tag: SectionTag,
    pub comp_off: u64,
    pub comp_len: u32,
    pub raw_len: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdxHeader {
    pub version: u16,
    pub stream_kind: PdxStreamKind,
    pub flags: u8,
    pub start_off: u64,
    pub end_off: u64,
    pub start_seq: u32,
    pub end_seq: u32,
    pub sections: Vec<PdxSectionDirEntry>,
}

impl PdxHeader {
    pub fn section(&self, tag: SectionTag) -> Option<&PdxSectionDirEntry> {
        self.sections.iter().find(|s| s.tag == tag)
    }

    pub fn dir_end_offset(section_count: u16) -> usize {
        PDX_HEADER_LEN + usize::from(section_count) * PDX_DIR_ENTRY_LEN
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdxEntryMeta {
    pub seq: u32,
    pub offset: u64,
    pub entry_id: Option<String>,
    pub parent_id: Option<String>,
    pub entry_type: String,
    pub role: Option<String>,
    pub custom_type: Option<String>,
    pub ts: Option<i64>,
    pub tool_call_ids: Vec<String>,
    pub turn: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PdxSpillRef {
    pub seq: u32,
    pub offset: u64,
    pub len: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PdxTurn {
    pub idx: u32,
    pub start_seq: u32,
    pub end_seq: u32,
    pub user_text: String,
    pub user_text_spill: Option<PdxSpillRef>,
    pub at: Option<i64>,
    pub duration_ms: i64,
    pub model_calls: u32,
    pub tool_calls: u32,
    pub tool_errors: u32,
    pub tokens: [i64; 4],
    pub recorded_cost: f64,
    pub final_text: Option<String>,
    pub final_text_spill: Option<PdxSpillRef>,
    pub start_custom_type: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PdxModelCall {
    pub seq: u32,
    pub entry_id: Option<String>,
    pub turn: Option<u32>,
    pub ts: Option<i64>,
    pub at: Option<i64>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub api: Option<String>,
    pub stop_reason: Option<String>,
    pub tokens: [i64; 4],
    pub total_tokens: i64,
    pub recorded_cost: f64,
    pub pricing_state: u8,
    pub response_id: Option<String>,
    pub error_message: Option<String>,
    pub request_id: Option<String>,
    pub timing: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdxToolCall {
    pub call_id: String,
    pub name: Option<String>,
    pub arguments: Option<String>,
    pub turn: Option<u32>,
    pub call_seq: Option<u32>,
    pub result_seq: Option<u32>,
    pub is_error: Option<bool>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub duration_ms: Option<i64>,
    pub output_size: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PdxUsageEvent {
    pub seq: u32,
    pub at: Option<i64>,
    pub requests: i64,
    pub tokens: [i64; 4],
    pub recorded_cost: f64,
    pub pricing_state: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdxHerderEvent {
    pub seq: u32,
    pub offset: u64,
    pub t: Option<String>,
    pub at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdxSpokesmanRewrite {
    pub seq: u32,
    pub target_entry_id: String,
    pub original_text: String,
    pub rewritten_text: String,
    pub original_model: Option<String>,
    pub spokesman_model: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdxContextSnapshotPtr {
    pub seq: u32,
    pub offset: u64,
    pub hash: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PdxAssistantFact {
    pub seq: u32,
    pub summary_160: Option<String>,
    pub thinking: bool,
    pub duration_ms: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PdxCompactionTokens {
    pub seq: u32,
    pub tokens_before: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PdxToolSummary {
    pub call_id: String,
    pub summary_160: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PdxOwnerTraceSummaries {
    pub assistant_facts: Vec<PdxAssistantFact>,
    pub compaction_tokens: Vec<PdxCompactionTokens>,
    pub tool_summaries: Vec<PdxToolSummary>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LastLlmTiming {
    pub seq: u32,
    pub entry_id: Option<String>,
    pub at: Option<i64>,
    pub ts: Option<i64>,
    pub model: Option<String>,
    pub output: i64,
    pub outcome: u8,
    pub applied_ttft_ms: Option<f64>,
    pub applied_rate_output: f64,
    pub applied_rate_elapsed: f64,
    pub applied_rate_calls: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RunProgressState {
    pub turn_start_is_user: bool,
    pub has_model_call: bool,
    pub last_stop_reason: Option<String>,
    pub last_has_tool_calls: bool,
    pub recovery_after_last_call: bool,
}

impl RunProgressState {
    pub fn is_in_progress(&self, has_open_turn: bool) -> bool {
        if !has_open_turn {
            return false;
        }
        if !self.has_model_call {
            return self.turn_start_is_user;
        }
        match self.last_stop_reason.as_deref() {
            Some("toolUse") => true,
            Some("aborted") => false,
            Some("error") => self.recovery_after_last_call,
            Some("length") => self.recovery_after_last_call || self.last_has_tool_calls,
            _ => self.last_has_tool_calls,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionFoldCheckpoint {
    pub session_id: String,
    pub device: String,
    pub kind: String,
    pub project: Option<String>,
    pub project_key: Option<String>,
    pub is_child_link: bool,
    pub entry_kind: Option<String>,
    pub cwd: Option<String>,
    pub name: Option<String>,
    pub title: Option<String>,
    pub first_prompt: Option<String>,
    pub version: Option<i64>,
    pub header_parent: Option<String>,
    pub started_at: Option<i64>,
    pub last_at: i64,
    pub entry_count: u32,
    pub turn_count: u32,
    pub models: Vec<String>,
    pub tokens: [i64; 4],
    pub recorded_cost: f64,
    pub parent_session_id: Option<String>,
    pub link: Option<String>,
    pub child_count: u32,
    pub herder_run_id: Option<String>,
    pub repository: Option<String>,
    pub open_turn: Option<PdxTurn>,
    pub run_in_progress: bool,
    pub run_progress: RunProgressState,
    pub last_llm_timing: Option<LastLlmTiming>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HerderStepCheckpoint {
    pub key: String,
    pub id: Option<String>,
    pub task: Option<String>,
    pub role: Option<String>,
    pub label: Option<String>,
    pub phase: Option<String>,
    pub status: String,
    pub attempts: i64,
    pub launch: Option<i64>,
    pub session_id: Option<String>,
    pub session_file: Option<String>,
    pub commit_sha: Option<String>,
    pub error: Option<String>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub first_seq: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HerderFoldCheckpoint {
    pub run_id: String,
    pub device: String,
    pub repo: Option<String>,
    pub project_key: Option<String>,
    pub repo_path: Option<String>,
    pub title: Option<String>,
    pub base: Option<String>,
    pub session_id: Option<String>,
    pub status: String,
    pub verdict: Option<String>,
    pub goal_sha256: Option<String>,
    pub plan_sha256: Option<String>,
    pub goal_approved: bool,
    pub delivered: bool,
    pub finished_status: Option<String>,
    pub started_at: Option<i64>,
    pub last_at: i64,
    pub event_count: u32,
    pub step_count: u32,
    pub open_steps: Vec<HerderStepCheckpoint>,
}

#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq)]
pub enum PdxFoldCheckpoint {
    Session(SessionFoldCheckpoint),
    Herder(HerderFoldCheckpoint),
}

#[derive(Clone, Debug, PartialEq)]
pub struct PdxFile {
    pub stream_kind: PdxStreamKind,
    pub start_off: u64,
    pub end_off: u64,
    pub start_seq: u32,
    pub end_seq: u32,
    pub entries: Vec<PdxEntryMeta>,
    pub turns: Vec<PdxTurn>,
    pub model_calls: Vec<PdxModelCall>,
    pub tool_calls: Vec<PdxToolCall>,
    pub usage_events: Vec<PdxUsageEvent>,
    pub herder_events: Vec<PdxHerderEvent>,
    pub spokesman_rewrites: Vec<PdxSpokesmanRewrite>,
    pub context_snapshots: Vec<PdxContextSnapshotPtr>,
    pub owner_trace_summaries: PdxOwnerTraceSummaries,
    pub fold_checkpoint: PdxFoldCheckpoint,
}

#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq)]
pub enum PdxSection {
    Entries(Vec<PdxEntryMeta>),
    Turns(Vec<PdxTurn>),
    ModelCalls(Vec<PdxModelCall>),
    ToolCalls(Vec<PdxToolCall>),
    UsageEvents(Vec<PdxUsageEvent>),
    HerderEvents(Vec<PdxHerderEvent>),
    SpokesmanRewrites(Vec<PdxSpokesmanRewrite>),
    ContextSnapshots(Vec<PdxContextSnapshotPtr>),
    OwnerTraceSummaries(PdxOwnerTraceSummaries),
    FoldCheckpoint(PdxFoldCheckpoint),
}

struct BinWriter(Vec<u8>);

impl BinWriter {
    fn new() -> Self {
        Self(Vec::new())
    }

    fn write_u8(&mut self, v: u8) {
        self.0.push(v);
    }

    fn write_u32(&mut self, v: u32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }

    fn write_str(&mut self, s: &str) -> CoreResult<()> {
        let len = u32::try_from(s.len())
            .map_err(|_| CoreError::PayloadTooLarge("pdx string exceeds u32".to_owned()))?;
        self.write_u32(len);
        self.0.extend_from_slice(s.as_bytes());
        Ok(())
    }

    fn write_vec_len(&mut self, len: usize) -> CoreResult<()> {
        let len = u32::try_from(len)
            .map_err(|_| CoreError::PayloadTooLarge("pdx vec exceeds u32".to_owned()))?;
        self.write_u32(len);
        Ok(())
    }
}

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    fn take(&mut self, n: usize) -> CoreResult<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|&e| e <= self.buf.len())
            .ok_or_else(|| CoreError::BadRequest("unexpected EOF in pdx section".to_owned()))?;
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn finish(&self) -> CoreResult<()> {
        if self.pos != self.buf.len() {
            return Err(CoreError::BadRequest(format!(
                "trailing {} bytes in pdx section",
                self.buf.len() - self.pos
            )));
        }
        Ok(())
    }

    fn read_len(&mut self) -> CoreResult<usize> {
        let n = u32::decode(self)?;
        usize::try_from(n).map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))
    }
}

trait BinEncode {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()>;
}

trait BinDecode: Sized {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self>;
}

impl BinEncode for u8 {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        w.write_u8(*self);
        Ok(())
    }
}
impl BinDecode for u8 {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        Ok(r.take(1)?[0])
    }
}

impl BinEncode for bool {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        w.write_u8(u8::from(*self));
        Ok(())
    }
}
impl BinDecode for bool {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        match u8::decode(r)? {
            0 => Ok(false),
            1 => Ok(true),
            other => Err(CoreError::BadRequest(format!("invalid bool tag {other}"))),
        }
    }
}

macro_rules! impl_le_codec {
    ($($ty:ty => $size:literal),* $(,)?) => {
        $(
            impl BinEncode for $ty {
                fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
                    w.0.extend_from_slice(&self.to_le_bytes());
                    Ok(())
                }
            }
            impl BinDecode for $ty {
                fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
                    Ok(<$ty>::from_le_bytes(r.take($size)?.try_into().unwrap()))
                }
            }
        )*
    };
}

impl_le_codec!(u32 => 4, u64 => 8, i64 => 8, f64 => 8);

impl BinEncode for String {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        w.write_str(self)
    }
}
impl BinDecode for String {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        let len = r.read_len()?;
        let bytes = r.take(len)?;
        std::str::from_utf8(bytes)
            .map(str::to_owned)
            .map_err(|e| CoreError::BadRequest(format!("invalid utf8 in pdx: {e}")))
    }
}

impl BinEncode for [i64; 4] {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        for v in self {
            v.encode(w)?;
        }
        Ok(())
    }
}
impl BinDecode for [i64; 4] {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        Ok([i64::decode(r)?, i64::decode(r)?, i64::decode(r)?, i64::decode(r)?])
    }
}

impl<T: BinEncode> BinEncode for Option<T> {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        match self {
            Some(v) => {
                w.write_u8(1);
                v.encode(w)
            }
            None => {
                w.write_u8(0);
                Ok(())
            }
        }
    }
}
impl<T: BinDecode> BinDecode for Option<T> {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        match u8::decode(r)? {
            0 => Ok(None),
            1 => Ok(Some(T::decode(r)?)),
            other => Err(CoreError::BadRequest(format!("invalid option tag {other}"))),
        }
    }
}

impl<T: BinEncode> BinEncode for [T] {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        w.write_vec_len(self.len())?;
        for item in self {
            item.encode(w)?;
        }
        Ok(())
    }
}
impl<T: BinEncode> BinEncode for Vec<T> {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        self.as_slice().encode(w)
    }
}
impl<T: BinDecode> BinDecode for Vec<T> {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        let n = r.read_len()?;
        let mut items = Vec::with_capacity(n.min(r.remaining()));
        for _ in 0..n {
            items.push(T::decode(r)?);
        }
        Ok(items)
    }
}

macro_rules! pdx_codec {
    ($ty:ident { $($field:ident),* $(,)? }) => {
        impl BinEncode for $ty {
            fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
                $(self.$field.encode(w)?;)*
                Ok(())
            }
        }
        impl BinDecode for $ty {
            fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
                Ok(Self { $($field: BinDecode::decode(r)?,)* })
            }
        }
    };
}

pdx_codec!(PdxSpillRef { seq, offset, len });
pdx_codec!(PdxEntryMeta {
    seq, offset, entry_id, parent_id, entry_type, role, custom_type, ts, tool_call_ids, turn,
});
pdx_codec!(PdxTurn {
    idx, start_seq, end_seq, user_text, user_text_spill, at, duration_ms, model_calls, tool_calls,
    tool_errors, tokens, recorded_cost, final_text, final_text_spill, start_custom_type,
});
pdx_codec!(PdxModelCall {
    seq, entry_id, turn, ts, at, provider, model, api, stop_reason, tokens, total_tokens,
    recorded_cost, pricing_state, response_id, error_message, request_id, timing,
});
pdx_codec!(PdxToolCall {
    call_id, name, arguments, turn, call_seq, result_seq, is_error, started_at, ended_at,
    duration_ms, output_size,
});
pdx_codec!(PdxUsageEvent { seq, at, requests, tokens, recorded_cost, pricing_state });
pdx_codec!(PdxHerderEvent { seq, offset, t, at });
pdx_codec!(PdxSpokesmanRewrite {
    seq, target_entry_id, original_text, rewritten_text, original_model, spokesman_model,
});
pdx_codec!(PdxContextSnapshotPtr { seq, offset, hash });
pdx_codec!(PdxAssistantFact { seq, summary_160, thinking, duration_ms });
pdx_codec!(PdxCompactionTokens { seq, tokens_before });
pdx_codec!(PdxToolSummary { call_id, summary_160 });
pdx_codec!(PdxOwnerTraceSummaries { assistant_facts, compaction_tokens, tool_summaries });
pdx_codec!(RunProgressState {
    turn_start_is_user, has_model_call, last_stop_reason, last_has_tool_calls,
    recovery_after_last_call,
});
pdx_codec!(LastLlmTiming {
    seq, entry_id, at, ts, model, output, outcome, applied_ttft_ms, applied_rate_output,
    applied_rate_elapsed, applied_rate_calls,
});
pdx_codec!(HerderStepCheckpoint {
    key, id, task, role, label, phase, status, attempts, launch, session_id, session_file,
    commit_sha, error, started_at, ended_at, first_seq,
});

impl BinEncode for SessionFoldCheckpoint {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        self.session_id.encode(w)?;
        self.device.encode(w)?;
        self.project.encode(w)?;
        self.cwd.encode(w)?;
        self.name.encode(w)?;
        self.title.encode(w)?;
        self.first_prompt.encode(w)?;
        self.version.encode(w)?;
        self.header_parent.encode(w)?;
        self.started_at.encode(w)?;
        self.last_at.encode(w)?;
        self.entry_count.encode(w)?;
        self.turn_count.encode(w)?;
        self.models.encode(w)?;
        self.tokens.encode(w)?;
        self.recorded_cost.encode(w)?;
        self.parent_session_id.encode(w)?;
        self.link.encode(w)?;
        self.child_count.encode(w)?;
        self.herder_run_id.encode(w)?;
        self.repository.encode(w)?;
        self.open_turn.encode(w)?;
        self.run_in_progress.encode(w)?;
        self.run_progress.encode(w)?;
        self.last_llm_timing.encode(w)?;
        self.kind.encode(w)?;
        self.project_key.encode(w)?;
        self.is_child_link.encode(w)?;
        self.entry_kind.encode(w)?;
        Ok(())
    }
}

impl BinDecode for SessionFoldCheckpoint {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        let session_id = BinDecode::decode(r)?;
        let device = BinDecode::decode(r)?;
        let project = BinDecode::decode(r)?;
        let cwd = BinDecode::decode(r)?;
        let name = BinDecode::decode(r)?;
        let title = BinDecode::decode(r)?;
        let first_prompt = BinDecode::decode(r)?;
        let version = BinDecode::decode(r)?;
        let header_parent = BinDecode::decode(r)?;
        let started_at = BinDecode::decode(r)?;
        let last_at = BinDecode::decode(r)?;
        let entry_count = BinDecode::decode(r)?;
        let turn_count = BinDecode::decode(r)?;
        let models = BinDecode::decode(r)?;
        let tokens = BinDecode::decode(r)?;
        let recorded_cost = BinDecode::decode(r)?;
        let parent_session_id = BinDecode::decode(r)?;
        let link: Option<String> = BinDecode::decode(r)?;
        let child_count = BinDecode::decode(r)?;
        let herder_run_id = BinDecode::decode(r)?;
        let repository = BinDecode::decode(r)?;
        let open_turn = BinDecode::decode(r)?;
        let run_in_progress = BinDecode::decode(r)?;
        let run_progress = BinDecode::decode(r)?;
        let last_llm_timing = BinDecode::decode(r)?;
        let (kind, project_key, is_child_link, entry_kind) = if r.remaining() > 0 {
            (
                BinDecode::decode(r)?,
                BinDecode::decode(r)?,
                BinDecode::decode(r)?,
                BinDecode::decode(r)?,
            )
        } else {
            ("agent".to_owned(), None, link.is_some(), None)
        };
        Ok(Self {
            session_id,
            device,
            kind,
            project,
            project_key,
            is_child_link,
            entry_kind,
            cwd,
            name,
            title,
            first_prompt,
            version,
            header_parent,
            started_at,
            last_at,
            entry_count,
            turn_count,
            models,
            tokens,
            recorded_cost,
            parent_session_id,
            link,
            child_count,
            herder_run_id,
            repository,
            open_turn,
            run_in_progress,
            run_progress,
            last_llm_timing,
        })
    }
}

impl BinEncode for HerderFoldCheckpoint {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        self.run_id.encode(w)?;
        self.device.encode(w)?;
        self.repo.encode(w)?;
        self.repo_path.encode(w)?;
        self.title.encode(w)?;
        self.base.encode(w)?;
        self.session_id.encode(w)?;
        self.status.encode(w)?;
        self.verdict.encode(w)?;
        self.goal_sha256.encode(w)?;
        self.plan_sha256.encode(w)?;
        self.goal_approved.encode(w)?;
        self.delivered.encode(w)?;
        self.finished_status.encode(w)?;
        self.started_at.encode(w)?;
        self.last_at.encode(w)?;
        self.event_count.encode(w)?;
        self.step_count.encode(w)?;
        self.open_steps.encode(w)?;
        self.project_key.encode(w)?;
        Ok(())
    }
}

impl BinDecode for HerderFoldCheckpoint {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        let run_id = BinDecode::decode(r)?;
        let device = BinDecode::decode(r)?;
        let repo = BinDecode::decode(r)?;
        let repo_path = BinDecode::decode(r)?;
        let title = BinDecode::decode(r)?;
        let base = BinDecode::decode(r)?;
        let session_id = BinDecode::decode(r)?;
        let status = BinDecode::decode(r)?;
        let verdict = BinDecode::decode(r)?;
        let goal_sha256 = BinDecode::decode(r)?;
        let plan_sha256 = BinDecode::decode(r)?;
        let goal_approved = BinDecode::decode(r)?;
        let delivered = BinDecode::decode(r)?;
        let finished_status = BinDecode::decode(r)?;
        let started_at = BinDecode::decode(r)?;
        let last_at = BinDecode::decode(r)?;
        let event_count = BinDecode::decode(r)?;
        let step_count = BinDecode::decode(r)?;
        let open_steps = BinDecode::decode(r)?;
        let project_key = if r.remaining() > 0 {
            BinDecode::decode(r)?
        } else {
            None
        };
        Ok(Self {
            run_id,
            device,
            repo,
            project_key,
            repo_path,
            title,
            base,
            session_id,
            status,
            verdict,
            goal_sha256,
            plan_sha256,
            goal_approved,
            delivered,
            finished_status,
            started_at,
            last_at,
            event_count,
            step_count,
            open_steps,
        })
    }
}

impl BinEncode for PdxFoldCheckpoint {
    fn encode(&self, w: &mut BinWriter) -> CoreResult<()> {
        match self {
            Self::Session(s) => {
                w.write_u8(0);
                s.encode(w)
            }
            Self::Herder(h) => {
                w.write_u8(1);
                h.encode(w)
            }
        }
    }
}

impl BinDecode for PdxFoldCheckpoint {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        match u8::decode(r)? {
            0 => Ok(Self::Session(BinDecode::decode(r)?)),
            1 => Ok(Self::Herder(BinDecode::decode(r)?)),
            other => Err(CoreError::BadRequest(format!(
                "unknown fold checkpoint kind {other}"
            ))),
        }
    }
}

fn encode_bin<T: BinEncode + ?Sized>(val: &T) -> CoreResult<Vec<u8>> {
    let mut w = BinWriter::new();
    val.encode(&mut w)?;
    Ok(w.0)
}

pub fn encode_section_payload(section: &PdxSection) -> CoreResult<Vec<u8>> {
    match section {
        PdxSection::Entries(v) => encode_bin(v),
        PdxSection::Turns(v) => encode_bin(v),
        PdxSection::ModelCalls(v) => encode_bin(v),
        PdxSection::ToolCalls(v) => encode_bin(v),
        PdxSection::UsageEvents(v) => encode_bin(v),
        PdxSection::HerderEvents(v) => encode_bin(v),
        PdxSection::SpokesmanRewrites(v) => encode_bin(v),
        PdxSection::ContextSnapshots(v) => encode_bin(v),
        PdxSection::OwnerTraceSummaries(v) => encode_bin(v),
        PdxSection::FoldCheckpoint(v) => encode_bin(v),
    }
}

pub fn decode_section_payload(tag: SectionTag, raw: &[u8]) -> CoreResult<PdxSection> {
    let mut r = BinReader::new(raw);
    let out = match tag {
        SectionTag::Entries => PdxSection::Entries(BinDecode::decode(&mut r)?),
        SectionTag::Turns => PdxSection::Turns(BinDecode::decode(&mut r)?),
        SectionTag::ModelCalls => PdxSection::ModelCalls(BinDecode::decode(&mut r)?),
        SectionTag::ToolCalls => PdxSection::ToolCalls(BinDecode::decode(&mut r)?),
        SectionTag::UsageEvents => PdxSection::UsageEvents(BinDecode::decode(&mut r)?),
        SectionTag::HerderEvents => PdxSection::HerderEvents(BinDecode::decode(&mut r)?),
        SectionTag::SpokesmanRewrites => PdxSection::SpokesmanRewrites(BinDecode::decode(&mut r)?),
        SectionTag::ContextSnapshots => PdxSection::ContextSnapshots(BinDecode::decode(&mut r)?),
        SectionTag::OwnerTraceSummaries => {
            PdxSection::OwnerTraceSummaries(BinDecode::decode(&mut r)?)
        }
        SectionTag::FoldCheckpoint => PdxSection::FoldCheckpoint(BinDecode::decode(&mut r)?),
    };
    r.finish()?;
    Ok(out)
}

pub fn encode_pdx(codec: &dyn ZstdCodec, pdx: &PdxFile) -> CoreResult<Vec<u8>> {
    let raw_sections: [(SectionTag, Vec<u8>); 10] = [
        (SectionTag::Entries, encode_bin(&pdx.entries)?),
        (SectionTag::Turns, encode_bin(&pdx.turns)?),
        (SectionTag::ModelCalls, encode_bin(&pdx.model_calls)?),
        (SectionTag::ToolCalls, encode_bin(&pdx.tool_calls)?),
        (SectionTag::UsageEvents, encode_bin(&pdx.usage_events)?),
        (SectionTag::HerderEvents, encode_bin(&pdx.herder_events)?),
        (SectionTag::SpokesmanRewrites, encode_bin(&pdx.spokesman_rewrites)?),
        (SectionTag::ContextSnapshots, encode_bin(&pdx.context_snapshots)?),
        (SectionTag::OwnerTraceSummaries, encode_bin(&pdx.owner_trace_summaries)?),
        (SectionTag::FoldCheckpoint, encode_bin(&pdx.fold_checkpoint)?),
    ];

    let section_count = raw_sections.len() as u16;
    let payload_start = PdxHeader::dir_end_offset(section_count) as u64;
    let mut cur_off = payload_start;
    let mut dir = Vec::with_capacity(raw_sections.len());
    let mut blobs = Vec::with_capacity(raw_sections.len());

    for (tag, raw) in &raw_sections {
        let raw_len = u32::try_from(raw.len())
            .map_err(|_| CoreError::PayloadTooLarge("pdx raw section exceeds u32".to_owned()))?;
        let comp = codec.compress(raw, PDX_ZSTD_LEVEL)?;
        let comp_len = u32::try_from(comp.len())
            .map_err(|_| CoreError::PayloadTooLarge("pdx compressed section exceeds u32".to_owned()))?;
        dir.push(PdxSectionDirEntry {
            tag: *tag,
            comp_off: cur_off,
            comp_len,
            raw_len,
        });
        cur_off = cur_off
            .checked_add(u64::from(comp_len))
            .ok_or_else(|| CoreError::PayloadTooLarge("pdx total size overflow".to_owned()))?;
        blobs.push(comp);
    }

    let out_cap = usize::try_from(cur_off)
        .map_err(|_| CoreError::PayloadTooLarge("pdx output exceeds usize".to_owned()))?;
    let mut out = Vec::with_capacity(out_cap);
    out.extend_from_slice(&PDX_MAGIC);
    out.extend_from_slice(&PDX_VERSION.to_le_bytes());
    out.push(pdx.stream_kind as u8);
    out.push(0); // flags
    out.extend_from_slice(&pdx.start_off.to_le_bytes());
    out.extend_from_slice(&pdx.end_off.to_le_bytes());
    out.extend_from_slice(&pdx.start_seq.to_le_bytes());
    out.extend_from_slice(&pdx.end_seq.to_le_bytes());
    out.extend_from_slice(&section_count.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());

    for entry in &dir {
        out.extend_from_slice(&(entry.tag as u16).to_le_bytes());
        out.extend_from_slice(&entry.comp_off.to_le_bytes());
        out.extend_from_slice(&entry.comp_len.to_le_bytes());
        out.extend_from_slice(&entry.raw_len.to_le_bytes());
    }
    for blob in blobs {
        out.extend_from_slice(&blob);
    }
    Ok(out)
}

pub fn decode_pdx_header(bytes: &[u8]) -> CoreResult<PdxHeader> {
    if bytes.len() < PDX_HEADER_LEN {
        return Err(CoreError::BadRequest("pdx header too short".to_owned()));
    }
    if bytes[0..4] != PDX_MAGIC {
        return Err(CoreError::BadRequest("invalid pdx magic".to_owned()));
    }
    let version = u16::from_le_bytes(bytes[4..6].try_into().unwrap());
    if version != PDX_VERSION {
        return Err(CoreError::BadRequest(format!("unsupported pdx version {version}")));
    }
    let stream_kind = PdxStreamKind::from_u8(bytes[6])?;
    let flags = bytes[7];
    let start_off = u64::from_le_bytes(bytes[8..16].try_into().unwrap());
    let end_off = u64::from_le_bytes(bytes[16..24].try_into().unwrap());
    let start_seq = u32::from_le_bytes(bytes[24..28].try_into().unwrap());
    let end_seq = u32::from_le_bytes(bytes[28..32].try_into().unwrap());
    let section_count = u16::from_le_bytes(bytes[32..34].try_into().unwrap());

    let dir_end = PdxHeader::dir_end_offset(section_count);
    if bytes.len() < dir_end {
        return Err(CoreError::BadRequest(format!(
            "pdx buffer {} bytes shorter than directory end {dir_end}",
            bytes.len()
        )));
    }

    let mut sections = Vec::with_capacity(section_count as usize);
    let mut pos = PDX_HEADER_LEN;
    for _ in 0..section_count {
        let tag = SectionTag::from_u16(u16::from_le_bytes(bytes[pos..pos + 2].try_into().unwrap()))?;
        let comp_off = u64::from_le_bytes(bytes[pos + 2..pos + 10].try_into().unwrap());
        let comp_len = u32::from_le_bytes(bytes[pos + 10..pos + 14].try_into().unwrap());
        let raw_len = u32::from_le_bytes(bytes[pos + 14..pos + 18].try_into().unwrap());
        pos += PDX_DIR_ENTRY_LEN;
        if comp_off < dir_end as u64 {
            return Err(CoreError::BadRequest(
                "pdx section comp_off overlaps directory".to_owned(),
            ));
        }
        sections.push(PdxSectionDirEntry {
            tag,
            comp_off,
            comp_len,
            raw_len,
        });
    }

    Ok(PdxHeader {
        version,
        stream_kind,
        flags,
        start_off,
        end_off,
        start_seq,
        end_seq,
        sections,
    })
}

pub fn decode_pdx_section_slice(
    codec: &dyn ZstdCodec,
    entry: &PdxSectionDirEntry,
    compressed_slice: &[u8],
) -> CoreResult<PdxSection> {
    if compressed_slice.len() != entry.comp_len as usize {
        return Err(CoreError::BadRequest(format!(
            "pdx compressed section length {} != expected {}",
            compressed_slice.len(),
            entry.comp_len
        )));
    }
    let raw = codec.decompress(compressed_slice)?;
    if raw.len() != entry.raw_len as usize {
        return Err(CoreError::Conflict(format!(
            "pdx decompressed section length {} != expected {}",
            raw.len(),
            entry.raw_len
        )));
    }
    decode_section_payload(entry.tag, &raw)
}

fn section_slice<'a>(entry: &PdxSectionDirEntry, bytes: &'a [u8]) -> CoreResult<&'a [u8]> {
    let start = usize::try_from(entry.comp_off)
        .map_err(|_| CoreError::BadRequest("pdx comp_off overflow".to_owned()))?;
    let comp_len = usize::try_from(entry.comp_len)
        .map_err(|_| CoreError::BadRequest("pdx comp_len overflow".to_owned()))?;
    let end = start
        .checked_add(comp_len)
        .ok_or_else(|| CoreError::BadRequest("pdx section end overflow".to_owned()))?;
    bytes
        .get(start..end)
        .ok_or_else(|| CoreError::BadRequest("pdx section out of bounds".to_owned()))
}

pub fn decode_pdx_section_from_bytes(
    codec: &dyn ZstdCodec,
    header: &PdxHeader,
    tag: SectionTag,
    pdx_bytes: &[u8],
) -> CoreResult<Option<PdxSection>> {
    let Some(entry) = header.section(tag) else {
        return Ok(None);
    };
    Ok(Some(decode_pdx_section_slice(
        codec,
        entry,
        section_slice(entry, pdx_bytes)?,
    )?))
}

pub async fn read_pdx_section(
    codec: &dyn ZstdCodec,
    objs: &impl Objects,
    key: &str,
    header: &PdxHeader,
    tag: SectionTag,
) -> CoreResult<Option<PdxSection>> {
    let Some(entry) = header.section(tag) else {
        return Ok(None);
    };
    let end = entry
        .comp_off
        .checked_add(u64::from(entry.comp_len))
        .ok_or_else(|| CoreError::BadRequest("pdx range end overflow".to_owned()))?;
    let slice = objs.get_range(key, entry.comp_off, end).await?;
    Ok(Some(decode_pdx_section_slice(codec, entry, &slice)?))
}

pub fn encode_fold_checkpoint(cp: &PdxFoldCheckpoint) -> CoreResult<Vec<u8>> {
    encode_bin(cp)
}

pub fn decode_fold_checkpoint(raw: &[u8]) -> CoreResult<PdxFoldCheckpoint> {
    let mut r = BinReader::new(raw);
    let cp = PdxFoldCheckpoint::decode(&mut r)?;
    r.finish()?;
    Ok(cp)
}

pub fn decode_pdx(codec: &dyn ZstdCodec, bytes: &[u8]) -> CoreResult<PdxFile> {
    let header = decode_pdx_header(bytes)?;
    let mut entries = None;
    let mut turns = None;
    let mut model_calls = None;
    let mut tool_calls = None;
    let mut usage_events = None;
    let mut herder_events = None;
    let mut spokesman_rewrites = None;
    let mut context_snapshots = None;
    let mut owner_trace_summaries = None;
    let mut fold_checkpoint = None;

    for dir_entry in &header.sections {
        match decode_pdx_section_slice(codec, dir_entry, section_slice(dir_entry, bytes)?)? {
            PdxSection::Entries(v) => entries = Some(v),
            PdxSection::Turns(v) => turns = Some(v),
            PdxSection::ModelCalls(v) => model_calls = Some(v),
            PdxSection::ToolCalls(v) => tool_calls = Some(v),
            PdxSection::UsageEvents(v) => usage_events = Some(v),
            PdxSection::HerderEvents(v) => herder_events = Some(v),
            PdxSection::SpokesmanRewrites(v) => spokesman_rewrites = Some(v),
            PdxSection::ContextSnapshots(v) => context_snapshots = Some(v),
            PdxSection::OwnerTraceSummaries(v) => owner_trace_summaries = Some(v),
            PdxSection::FoldCheckpoint(v) => fold_checkpoint = Some(v),
        }
    }

    Ok(PdxFile {
        stream_kind: header.stream_kind,
        start_off: header.start_off,
        end_off: header.end_off,
        start_seq: header.start_seq,
        end_seq: header.end_seq,
        entries: entries.unwrap_or_default(),
        turns: turns.unwrap_or_default(),
        model_calls: model_calls.unwrap_or_default(),
        tool_calls: tool_calls.unwrap_or_default(),
        usage_events: usage_events.unwrap_or_default(),
        herder_events: herder_events.unwrap_or_default(),
        spokesman_rewrites: spokesman_rewrites.unwrap_or_default(),
        context_snapshots: context_snapshots.unwrap_or_default(),
        owner_trace_summaries: owner_trace_summaries.unwrap_or_default(),
        fold_checkpoint: fold_checkpoint
            .ok_or_else(|| CoreError::BadRequest("pdx missing FoldCheckpoint section".to_owned()))?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::test_support::{MemoryObjects, RealZstd};

    fn sample_pdx() -> PdxFile {
        let open_turn = PdxTurn {
            idx: 1,
            start_seq: 5,
            end_seq: 8,
            user_text: "hello".into(),
            user_text_spill: None,
            at: Some(1_700_000_000_100),
            duration_ms: 420,
            model_calls: 1,
            tool_calls: 1,
            tool_errors: 0,
            tokens: [100, 50, 200, 10],
            recorded_cost: 0.0,
            final_text: None,
            final_text_spill: Some(PdxSpillRef {
                seq: 8,
                offset: 4096,
                len: 20_000,
            }),
            start_custom_type: None,
        };
        PdxFile {
            stream_kind: PdxStreamKind::Session,
            start_off: 0,
            end_off: 8192,
            start_seq: 0,
            end_seq: 9,
            entries: vec![PdxEntryMeta {
                seq: 0,
                offset: 0,
                entry_id: Some("e0".into()),
                parent_id: None,
                entry_type: "session".into(),
                role: None,
                custom_type: None,
                ts: Some(1_700_000_000_000),
                tool_call_ids: vec!["c1".into()],
                turn: Some(0),
            }],
            turns: vec![open_turn.clone()],
            model_calls: vec![PdxModelCall {
                seq: 6,
                entry_id: Some("e6".into()),
                turn: Some(1),
                ts: Some(1_700_000_000_200),
                at: Some(1_700_000_000_201),
                provider: Some("magpie".into()),
                model: Some("gpt-6.1-sol".into()),
                api: Some("responses".into()),
                stop_reason: Some("stop".into()),
                tokens: [100, 50, 200, 10],
                total_tokens: 360,
                recorded_cost: 0.0,
                pricing_state: PRICING_STATE_UNPRICED,
                response_id: Some("resp_1".into()),
                error_message: None,
                request_id: Some("req_1".into()),
                timing: Some(r#"{"sentAt":1}"#.into()),
            }],
            tool_calls: vec![PdxToolCall {
                call_id: "c1".into(),
                name: Some("bash".into()),
                arguments: Some(r#"{"cmd":"ls"}"#.into()),
                turn: Some(1),
                call_seq: Some(6),
                result_seq: Some(7),
                is_error: Some(false),
                started_at: Some(100),
                ended_at: Some(150),
                duration_ms: Some(50),
                output_size: Some(42),
            }],
            usage_events: vec![PdxUsageEvent {
                seq: 6,
                at: Some(1_700_000_000_201),
                requests: 1,
                tokens: [100, 50, 200, 10],
                recorded_cost: 0.0,
                pricing_state: PRICING_STATE_UNPRICED,
            }],
            herder_events: vec![PdxHerderEvent {
                seq: 0,
                offset: 0,
                t: Some("run.created".into()),
                at: Some(10),
            }],
            spokesman_rewrites: vec![PdxSpokesmanRewrite {
                seq: 8,
                target_entry_id: "e6".into(),
                original_text: "orig".into(),
                rewritten_text: "rewritten".into(),
                original_model: Some("m1".into()),
                spokesman_model: Some("m2".into()),
            }],
            context_snapshots: vec![PdxContextSnapshotPtr {
                seq: 5,
                offset: 1024,
                hash: "deadbeef".into(),
            }],
            owner_trace_summaries: PdxOwnerTraceSummaries {
                assistant_facts: vec![PdxAssistantFact {
                    seq: 6,
                    summary_160: Some("short summary".into()),
                    thinking: true,
                    duration_ms: Some(123.5),
                }],
                compaction_tokens: vec![PdxCompactionTokens {
                    seq: 4,
                    tokens_before: Some(12_345),
                }],
                tool_summaries: vec![PdxToolSummary {
                    call_id: "c1".into(),
                    summary_160: "ls".into(),
                }],
            },
            fold_checkpoint: PdxFoldCheckpoint::Session(SessionFoldCheckpoint {
                session_id: "s1".into(),
                device: "dev1".into(),
                kind: "agent".into(),
                project: Some("pi-extensions".into()),
                project_key: Some("repo:https://github.com/minhuw/pi-extensions".into()),
                is_child_link: false,
                entry_kind: None,
                cwd: Some("/code".into()),
                name: None,
                title: Some("Title".into()),
                first_prompt: Some("hello".into()),
                version: Some(3),
                header_parent: None,
                started_at: Some(1_700_000_000_000),
                last_at: 1_700_000_000_500,
                entry_count: 9,
                turn_count: 2,
                models: vec!["gpt-6.1-sol".into()],
                tokens: [100, 50, 200, 10],
                recorded_cost: 0.0,
                parent_session_id: None,
                link: None,
                child_count: 0,
                herder_run_id: None,
                repository: Some("https://github.com/minhuw/pi-extensions".into()),
                open_turn: Some(open_turn),
                run_in_progress: false,
                run_progress: RunProgressState::default(),
                last_llm_timing: Some(LastLlmTiming {
                    seq: 6,
                    entry_id: Some("e6".into()),
                    at: Some(1_700_000_000_201),
                    ts: Some(1_700_000_000_200),
                    model: Some("gpt-6.1-sol".into()),
                    output: 50,
                    outcome: 1,
                    applied_ttft_ms: None,
                    applied_rate_output: 0.0,
                    applied_rate_elapsed: 0.0,
                    applied_rate_calls: 0,
                }),
            }),
        }
    }

    #[tokio::test]
    async fn pdx_full_roundtrip_and_selective_section_range_read() {
        let z = RealZstd;
        let pdx = sample_pdx();
        let bytes = encode_pdx(&z, &pdx).unwrap();
        let decoded = decode_pdx(&z, &bytes).unwrap();
        assert_eq!(decoded, pdx);

        let header = decode_pdx_header(&bytes).unwrap();
        assert_eq!(header.sections.len(), 10);

        let objs = MemoryObjects::default();
        objs.put("seg.pdx", bytes).await.unwrap();

        let mc = read_pdx_section(&z, &objs, "seg.pdx", &header, SectionTag::ModelCalls)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mc, PdxSection::ModelCalls(pdx.model_calls.clone()));

        let cp = read_pdx_section(&z, &objs, "seg.pdx", &header, SectionTag::FoldCheckpoint)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cp, PdxSection::FoldCheckpoint(pdx.fold_checkpoint.clone()));
    }

    #[test]
    fn pdx_herder_checkpoint_roundtrip() {
        let z = RealZstd;
        let pdx = PdxFile {
            stream_kind: PdxStreamKind::HerderJournal,
            start_off: 0,
            end_off: 512,
            start_seq: 0,
            end_seq: 4,
            entries: vec![],
            turns: vec![],
            model_calls: vec![],
            tool_calls: vec![],
            usage_events: vec![],
            herder_events: vec![PdxHerderEvent {
                seq: 0,
                offset: 0,
                t: Some("run.created".into()),
                at: Some(42),
            }],
            spokesman_rewrites: vec![],
            context_snapshots: vec![],
            owner_trace_summaries: PdxOwnerTraceSummaries::default(),
            fold_checkpoint: PdxFoldCheckpoint::Herder(HerderFoldCheckpoint {
                run_id: "r1".into(),
                device: "d1".into(),
                repo: Some("pi-extensions".into()),
                project_key: Some("local:d1:0123456789abcdef".into()),
                repo_path: Some("/repo".into()),
                title: Some("Run 1".into()),
                base: Some("main".into()),
                session_id: Some("s1".into()),
                status: "running".into(),
                verdict: None,
                goal_sha256: Some("abc".into()),
                plan_sha256: None,
                goal_approved: true,
                delivered: false,
                finished_status: None,
                started_at: Some(10),
                last_at: 42,
                event_count: 4,
                step_count: 1,
                open_steps: vec![HerderStepCheckpoint {
                    key: "step-1".into(),
                    id: Some("1".into()),
                    task: Some("build".into()),
                    role: Some("worker".into()),
                    label: None,
                    phase: Some("exec".into()),
                    status: "running".into(),
                    attempts: 1,
                    launch: Some(1),
                    session_id: Some("s2".into()),
                    session_file: None,
                    commit_sha: None,
                    error: None,
                    started_at: Some(20),
                    ended_at: None,
                    first_seq: 2,
                }],
            }),
        };
        let bytes = encode_pdx(&z, &pdx).unwrap();
        assert_eq!(decode_pdx(&z, &bytes).unwrap(), pdx);

        let bytes = encode_fold_checkpoint(&pdx.fold_checkpoint).unwrap();
        assert_eq!(decode_fold_checkpoint(&bytes).unwrap(), pdx.fold_checkpoint);

        // Corrupt huge vec length prefix -> BadRequest, no OOM panic.
        let mut corrupt_entries = vec![0u8; 8];
        corrupt_entries[0..4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(decode_section_payload(SectionTag::Entries, &corrupt_entries).is_err());
    }
}
