use serde::{Deserialize, Serialize};

use crate::object_writer::BufferedObjectWriter;
use crate::pricing::{ESTIMATED, RECORDED, UNPRICED};
use crate::traits::{MaybeSend, Objects, UploadIdSink, ZstdCodec, ZstdStreamEncoder};
use crate::util::{cut_chars, one_line};
use crate::{CoreError, CoreResult, StoreError};

pub const PDX_MAGIC: [u8; 4] = *b"PDX1";
pub const PDX_VERSION: u16 = 1;
pub const PDX_HEADER_LEN: usize = 36;
pub const PDX_DIR_ENTRY_LEN: usize = 18;
pub const PDX_ZSTD_LEVEL: i32 = 3;
/// Raw decompressed section byte threshold above which callers should stream-decode `.pdx`
/// sections (`SectionTag::{ToolCalls, Turns, SpokesmanRewrites}`) over `ZstdStreamDecoder`
/// instead of materializing the full raw section (`RFC-009` §6.1 `4A.4`).
pub const MAX_PDX_SECTION_STREAM_THRESHOLD: usize = 2 * 1024 * 1024;
const PDX_STREAM_ENCODE_SCRATCH_BYTES: usize = 64 * 1024;
const PDX_TOOL_SUMMARY_CHARS: usize = 160;
const PDX_TOOL_SUMMARY_VAL_MAX_BYTES: usize = 2 * 1024;
const PDX_TOOL_SUMMARY_RAW_PREFIX_BYTES: usize = 1024;

/// Returns `true` when `entry.raw_len` exceeds [`MAX_PDX_SECTION_STREAM_THRESHOLD`] (`2 MiB`) and
/// should be decoded incrementally via the streaming section decoders.
#[inline]
pub fn should_stream_pdx_section(entry: &PdxSectionDirEntry) -> bool {
    (entry.raw_len as usize) > MAX_PDX_SECTION_STREAM_THRESHOLD
}

pub const PRICING_STATE_RECORDED: u8 = RECORDED as u8;
pub const PRICING_STATE_ESTIMATED: u8 = ESTIMATED as u8;
pub const PRICING_STATE_UNPRICED: u8 = UNPRICED as u8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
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
    OwnerTraceSummaries(PdxOwnerTraceSummaries),
    FoldCheckpoint(PdxFoldCheckpoint),
}

struct BinStreamSink<'a> {
    enc: Box<dyn ZstdStreamEncoder>,
    comp: &'a mut Vec<u8>,
    flushed_raw: u64,
}

struct BinWriter<'a> {
    buf: Vec<u8>,
    stream: Option<BinStreamSink<'a>>,
}

impl<'a> BinWriter<'a> {
    fn new() -> Self {
        Self {
            buf: Vec::new(),
            stream: None,
        }
    }

    fn new_streaming(enc: Box<dyn ZstdStreamEncoder>, comp: &'a mut Vec<u8>) -> Self {
        Self {
            buf: Vec::with_capacity(PDX_STREAM_ENCODE_SCRATCH_BYTES),
            stream: Some(BinStreamSink {
                enc,
                comp,
                flushed_raw: 0,
            }),
        }
    }

    fn flush_stream_buf(&mut self) -> CoreResult<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        if let Some(sink) = self.stream.as_mut() {
            let chunk = &self.buf;
            sink.enc
                .write_chunk(chunk, &mut |c| {
                    sink.comp.extend_from_slice(c);
                    Ok(())
                })
                .map_err(CoreError::Internal)?;
            sink.flushed_raw = sink
                .flushed_raw
                .checked_add(chunk.len() as u64)
                .ok_or_else(|| CoreError::PayloadTooLarge("pdx raw section overflow".to_owned()))?;
            self.buf.clear();
        }
        Ok(())
    }

    fn write_bytes(&mut self, bytes: &[u8]) -> CoreResult<()> {
        if self.stream.is_none() {
            self.buf.extend_from_slice(bytes);
            return Ok(());
        }
        if self.buf.len().saturating_add(bytes.len()) <= PDX_STREAM_ENCODE_SCRATCH_BYTES {
            self.buf.extend_from_slice(bytes);
            if self.buf.len() >= PDX_STREAM_ENCODE_SCRATCH_BYTES {
                self.flush_stream_buf()?;
            }
            return Ok(());
        }
        self.flush_stream_buf()?;
        if bytes.len() >= PDX_STREAM_ENCODE_SCRATCH_BYTES {
            if let Some(sink) = self.stream.as_mut() {
                for chunk in bytes.chunks(PDX_STREAM_ENCODE_SCRATCH_BYTES) {
                    sink.enc
                        .write_chunk(chunk, &mut |c| {
                            sink.comp.extend_from_slice(c);
                            Ok(())
                        })
                        .map_err(CoreError::Internal)?;
                    sink.flushed_raw = sink
                        .flushed_raw
                        .checked_add(chunk.len() as u64)
                        .ok_or_else(|| {
                            CoreError::PayloadTooLarge("pdx raw section overflow".to_owned())
                        })?;
                }
            }
        } else {
            self.buf.extend_from_slice(bytes);
        }
        Ok(())
    }

    fn finish_streaming(mut self) -> CoreResult<u32> {
        self.flush_stream_buf()?;
        let sink = self
            .stream
            .take()
            .ok_or_else(|| CoreError::BadRequest("BinWriter not in streaming mode".to_owned()))?;
        let comp = sink.comp;
        sink.enc
            .finish_into(&mut |c| {
                comp.extend_from_slice(c);
                Ok(())
            })
            .map_err(CoreError::Internal)?;
        u32::try_from(sink.flushed_raw)
            .map_err(|_| CoreError::PayloadTooLarge("pdx raw section exceeds u32".to_owned()))
    }

    fn write_u8(&mut self, v: u8) -> CoreResult<()> {
        self.write_bytes(&[v])
    }

    fn write_u32(&mut self, v: u32) -> CoreResult<()> {
        self.write_bytes(&v.to_le_bytes())
    }

    fn write_str(&mut self, s: &str) -> CoreResult<()> {
        let len = u32::try_from(s.len())
            .map_err(|_| CoreError::PayloadTooLarge("pdx string exceeds u32".to_owned()))?;
        self.write_u32(len)?;
        self.write_bytes(s.as_bytes())
    }

    fn write_vec_len(&mut self, len: usize) -> CoreResult<()> {
        let len = u32::try_from(len)
            .map_err(|_| CoreError::PayloadTooLarge("pdx vec exceeds u32".to_owned()))?;
        self.write_u32(len)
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
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()>;
}

trait BinDecode: Sized {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self>;
}

impl BinEncode for u8 {
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
        w.write_u8(*self)
    }
}
impl BinDecode for u8 {
    fn decode(r: &mut BinReader<'_>) -> CoreResult<Self> {
        Ok(r.take(1)?[0])
    }
}

impl BinEncode for bool {
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
        w.write_u8(u8::from(*self))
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
                fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
                    w.write_bytes(&self.to_le_bytes())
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
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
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
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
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
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
        match self {
            Some(v) => {
                w.write_u8(1)?;
                v.encode(w)
            }
            None => w.write_u8(0),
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
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
        w.write_vec_len(self.len())?;
        for item in self {
            item.encode(w)?;
        }
        Ok(())
    }
}
impl<T: BinEncode> BinEncode for Vec<T> {
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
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
            fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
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
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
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
        let kind = BinDecode::decode(r)?;
        let project_key = BinDecode::decode(r)?;
        let is_child_link = BinDecode::decode(r)?;
        let entry_kind = BinDecode::decode(r)?;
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
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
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
        let project_key = BinDecode::decode(r)?;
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
    fn encode(&self, w: &mut BinWriter<'_>) -> CoreResult<()> {
        match self {
            Self::Session(s) => {
                w.write_u8(0)?;
                s.encode(w)
            }
            Self::Herder(h) => {
                w.write_u8(1)?;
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
    Ok(w.buf)
}

fn encode_section_compressed<T: BinEncode + ?Sized>(
    codec: &dyn ZstdCodec,
    val: &T,
) -> CoreResult<(u32, Vec<u8>)> {
    let enc = codec
        .new_stream_encoder(PDX_ZSTD_LEVEL)
        .map_err(CoreError::Internal)?;
    let mut comp = Vec::new();
    let mut w = BinWriter::new_streaming(enc, &mut comp);
    val.encode(&mut w)?;
    let raw_len = w.finish_streaming()?;
    Ok((raw_len, comp))
}

fn write_pdx_header_and_dir(
    stream_kind: PdxStreamKind,
    start_off: u64,
    end_off: u64,
    start_seq: u32,
    end_seq: u32,
    dir: &[PdxSectionDirEntry],
    out: &mut Vec<u8>,
) -> CoreResult<()> {
    let section_count = u16::try_from(dir.len())
        .map_err(|_| CoreError::PayloadTooLarge("pdx section_count exceeds u16".to_owned()))?;
    out.extend_from_slice(&PDX_MAGIC);
    out.extend_from_slice(&PDX_VERSION.to_le_bytes());
    out.push(stream_kind as u8);
    out.push(0); // flags
    out.extend_from_slice(&start_off.to_le_bytes());
    out.extend_from_slice(&end_off.to_le_bytes());
    out.extend_from_slice(&start_seq.to_le_bytes());
    out.extend_from_slice(&end_seq.to_le_bytes());
    out.extend_from_slice(&section_count.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    for entry in dir {
        out.extend_from_slice(&(entry.tag as u16).to_le_bytes());
        out.extend_from_slice(&entry.comp_off.to_le_bytes());
        out.extend_from_slice(&entry.comp_len.to_le_bytes());
        out.extend_from_slice(&entry.raw_len.to_le_bytes());
    }
    Ok(())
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
        SectionTag::OwnerTraceSummaries => {
            PdxSection::OwnerTraceSummaries(BinDecode::decode(&mut r)?)
        }
        SectionTag::FoldCheckpoint => PdxSection::FoldCheckpoint(BinDecode::decode(&mut r)?),
    };
    r.finish()?;
    Ok(out)
}

/// Encodes `pdx` one section at a time (streaming each section through `ZstdStreamEncoder` with a
/// `64 KiB` scratch buffer rather than materializing all 9 raw sections simultaneously).
pub fn encode_pdx(codec: &dyn ZstdCodec, pdx: &PdxFile) -> CoreResult<Vec<u8>> {
    const SECTION_COUNT: u16 = 9;
    let payload_start = PdxHeader::dir_end_offset(SECTION_COUNT) as u64;
    let mut cur_off = payload_start;
    let mut dir = Vec::with_capacity(SECTION_COUNT as usize);
    let mut blobs = Vec::with_capacity(SECTION_COUNT as usize);

    macro_rules! push_section {
        ($tag:expr, $val:expr) => {{
            let (raw_len, comp) = encode_section_compressed(codec, $val)?;
            let comp_len = u32::try_from(comp.len()).map_err(|_| {
                CoreError::PayloadTooLarge("pdx compressed section exceeds u32".to_owned())
            })?;
            dir.push(PdxSectionDirEntry {
                tag: $tag,
                comp_off: cur_off,
                comp_len,
                raw_len,
            });
            cur_off = cur_off
                .checked_add(u64::from(comp_len))
                .ok_or_else(|| CoreError::PayloadTooLarge("pdx total size overflow".to_owned()))?;
            blobs.push(comp);
        }};
    }

    push_section!(SectionTag::Entries, &pdx.entries);
    push_section!(SectionTag::Turns, &pdx.turns);
    push_section!(SectionTag::ModelCalls, &pdx.model_calls);
    push_section!(SectionTag::ToolCalls, &pdx.tool_calls);
    push_section!(SectionTag::UsageEvents, &pdx.usage_events);
    push_section!(SectionTag::HerderEvents, &pdx.herder_events);
    push_section!(SectionTag::SpokesmanRewrites, &pdx.spokesman_rewrites);
    push_section!(SectionTag::OwnerTraceSummaries, &pdx.owner_trace_summaries);
    push_section!(SectionTag::FoldCheckpoint, &pdx.fold_checkpoint);

    let out_cap = usize::try_from(cur_off)
        .map_err(|_| CoreError::PayloadTooLarge("pdx output exceeds usize".to_owned()))?;
    let mut out = Vec::with_capacity(out_cap);
    write_pdx_header_and_dir(
        pdx.stream_kind,
        pdx.start_off,
        pdx.end_off,
        pdx.start_seq,
        pdx.end_seq,
        &dir,
        &mut out,
    )?;
    for blob in blobs {
        out.extend_from_slice(&blob);
    }
    Ok(out)
}

/// Consumes `pdx`, encodes and compresses one section at a time (dropping each source section
/// immediately after compression), and streams header + directory + compressed section blobs
/// directly into `writer` (dropping each compressed blob immediately after writing, eliminating
/// the `2×` `out: Vec<u8>` copy) (`RFC-009` §6.1 `4A.4`).
pub async fn encode_pdx_streaming<O, E, S>(
    codec: &dyn ZstdCodec,
    pdx: PdxFile,
    mut writer: BufferedObjectWriter,
    objs: &O,
    sink: &S,
) -> Result<u64, E>
where
    O: Objects,
    E: From<CoreError> + From<StoreError>,
    S: UploadIdSink<E>,
{
    let PdxFile {
        stream_kind,
        start_off,
        end_off,
        start_seq,
        end_seq,
        entries,
        turns,
        model_calls,
        tool_calls,
        usage_events,
        herder_events,
        spokesman_rewrites,
        owner_trace_summaries,
        fold_checkpoint,
    } = pdx;

    const SECTION_COUNT: u16 = 9;
    let payload_start = PdxHeader::dir_end_offset(SECTION_COUNT) as u64;
    let mut cur_off = payload_start;
    let mut dir = Vec::with_capacity(SECTION_COUNT as usize);
    let mut blobs = Vec::with_capacity(SECTION_COUNT as usize);

    let build_res: CoreResult<()> = (|| {
        macro_rules! push_owned_section {
            ($tag:expr, $val:expr) => {{
                let owned = $val;
                let (raw_len, comp) = encode_section_compressed(codec, &owned)?;
                drop(owned);
                let comp_len = u32::try_from(comp.len()).map_err(|_| {
                    CoreError::PayloadTooLarge("pdx compressed section exceeds u32".to_owned())
                })?;
                dir.push(PdxSectionDirEntry {
                    tag: $tag,
                    comp_off: cur_off,
                    comp_len,
                    raw_len,
                });
                cur_off = cur_off.checked_add(u64::from(comp_len)).ok_or_else(|| {
                    CoreError::PayloadTooLarge("pdx total size overflow".to_owned())
                })?;
                blobs.push(comp);
            }};
        }

        push_owned_section!(SectionTag::Entries, entries);
        push_owned_section!(SectionTag::Turns, turns);
        push_owned_section!(SectionTag::ModelCalls, model_calls);
        push_owned_section!(SectionTag::ToolCalls, tool_calls);
        push_owned_section!(SectionTag::UsageEvents, usage_events);
        push_owned_section!(SectionTag::HerderEvents, herder_events);
        push_owned_section!(SectionTag::SpokesmanRewrites, spokesman_rewrites);
        push_owned_section!(SectionTag::OwnerTraceSummaries, owner_trace_summaries);
        push_owned_section!(SectionTag::FoldCheckpoint, fold_checkpoint);
        Ok(())
    })();

    if let Err(err) = build_res {
        let _ = writer.abort(objs).await;
        return Err(E::from(err));
    }

    let mut header_buf = Vec::with_capacity(PdxHeader::dir_end_offset(SECTION_COUNT));
    if let Err(err) =
        write_pdx_header_and_dir(stream_kind, start_off, end_off, start_seq, end_seq, &dir, &mut header_buf)
    {
        let _ = writer.abort(objs).await;
        return Err(E::from(err));
    }
    if let Err(err) = writer.write(objs, &header_buf, sink).await {
        let _ = writer.abort(objs).await;
        return Err(err);
    }
    drop(header_buf);

    for blob in blobs {
        if let Err(err) = writer.write(objs, &blob, sink).await {
            let _ = writer.abort(objs).await;
            return Err(err);
        }
        drop(blob);
    }

    writer.finish(objs).await.map_err(E::from)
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
        let raw_tag = u16::from_le_bytes(bytes[pos..pos + 2].try_into().unwrap());
        let comp_off = u64::from_le_bytes(bytes[pos + 2..pos + 10].try_into().unwrap());
        let comp_len = u32::from_le_bytes(bytes[pos + 10..pos + 14].try_into().unwrap());
        let raw_len = u32::from_le_bytes(bytes[pos + 14..pos + 18].try_into().unwrap());
        pos += PDX_DIR_ENTRY_LEN;
        if comp_off < dir_end as u64 {
            return Err(CoreError::BadRequest(
                "pdx section comp_off overlaps directory".to_owned(),
            ));
        }
        if raw_tag == 8 {
            // Retired SectionTag::ContextSnapshots — skip cleanly for forward/backward tolerance.
            continue;
        }
        let tag = SectionTag::from_u16(raw_tag)?;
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
        return Err(CoreError::StorageInconsistency(format!(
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
        owner_trace_summaries: owner_trace_summaries.unwrap_or_default(),
        fold_checkpoint: fold_checkpoint
            .ok_or_else(|| CoreError::BadRequest("pdx missing FoldCheckpoint section".to_owned()))?,
    })
}

// ============================================================================
// Streaming `.pdx` section decoders (`RFC-009` §6.1 4A.4)
// ============================================================================

/// Streaming UTF-8 validator that handles multi-byte codepoints split across arbitrary chunk
/// boundaries and yields valid `&str` chunks to a caller sink in `O(1)` RAM.
#[derive(Default)]
struct Utf8StreamValidator {
    pending: [u8; 4],
    pending_len: usize,
}

impl Utf8StreamValidator {
    fn push(&mut self, mut bytes: &[u8], on_str: &mut impl FnMut(&str)) -> CoreResult<()> {
        if self.pending_len > 0 {
            let expected = match self.pending[0] {
                0xC2..=0xDF => 2,
                0xE0..=0xEF => 3,
                0xF0..=0xF4 => 4,
                _ => return Err(CoreError::BadRequest("invalid utf8 in pdx".to_owned())),
            };
            let need = expected - self.pending_len;
            let take = need.min(bytes.len());
            self.pending[self.pending_len..self.pending_len + take].copy_from_slice(&bytes[..take]);
            self.pending_len += take;
            bytes = &bytes[take..];
            if self.pending_len < expected {
                return Ok(());
            }
            let s = std::str::from_utf8(&self.pending[..expected])
                .map_err(|e| CoreError::BadRequest(format!("invalid utf8 in pdx: {e}")))?;
            on_str(s);
            self.pending_len = 0;
        }

        if !bytes.is_empty() {
            match std::str::from_utf8(bytes) {
                Ok(s) => {
                    on_str(s);
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    if valid > 0 {
                        let s = std::str::from_utf8(&bytes[..valid]).expect("valid utf8 prefix");
                        on_str(s);
                    }
                    if e.error_len().is_some() {
                        return Err(CoreError::BadRequest(format!("invalid utf8 in pdx: {e}")));
                    }
                    let tail = &bytes[valid..];
                    self.pending[..tail.len()].copy_from_slice(tail);
                    self.pending_len = tail.len();
                }
            }
        }
        Ok(())
    }

    fn finish(&self) -> CoreResult<()> {
        if self.pending_len != 0 {
            return Err(CoreError::BadRequest("invalid utf8 in pdx: truncated sequence".to_owned()));
        }
        Ok(())
    }
}

/// Zero-DOM streaming JSON scanner extracting the canonical 160-char tool argument summary
/// matching `fold::reducer::tool_summary_from_value` in `O(1)` RAM (`< 16 KiB`), even on
/// `10–30 MiB` `{"nums":[0,0,...]}` or huge string arguments.
#[derive(Default)]
pub struct StreamingToolArgsSummarizer {
    raw_prefix: String,
    root_state: JsonRootState,
    // Depth-1 object parser state
    depth: usize,
    obj_phase: JsonObjPhase,
    in_string: bool,
    escape: bool,
    unicode_digits: u8,
    unicode_acc: u16,
    high_surrogate: Option<u16>,
    cur_key: String,
    cur_key_overflow: bool,
    cur_val_kind: JsonValKind,
    cur_val_buf: String,
    cur_val_chars: usize,
    cur_val_has_non_ws: bool,
    cur_val_truncated: bool,
    // Captured top-level fields (last-duplicate-key wins)
    command: Option<String>,
    cmd: Option<String>,
    path: Option<String>,
    file_path: Option<String>,
    offset: Option<String>,
    limit: Option<String>,
    pattern: Option<String>,
    query: Option<String>,
    url: Option<String>,
    subagent_type: Option<String>,
    description: Option<String>,
    // Fallback string candidates
    first_short_str: Option<String>,
    first_any_str: Option<String>,
    saw_malformed: bool,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum JsonRootState {
    #[default]
    LeadingWs,
    Object,
    Null,
    Other,
    Done,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum JsonObjPhase {
    #[default]
    ExpectKeyOrEnd,
    InKey,
    ExpectColon,
    ExpectValue,
    InScalarVal,
    InNested,
    ExpectCommaOrEnd,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum JsonValKind {
    #[default]
    None,
    String,
    Number,
    OtherLiteral,
}

impl StreamingToolArgsSummarizer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push_str(&mut self, chunk: &str) {
        if self.raw_prefix.len() < PDX_TOOL_SUMMARY_RAW_PREFIX_BYTES {
            let rem = PDX_TOOL_SUMMARY_RAW_PREFIX_BYTES - self.raw_prefix.len();
            let mut take = rem.min(chunk.len());
            while take > 0 && !chunk.is_char_boundary(take) {
                take -= 1;
            }
            self.raw_prefix.push_str(&chunk[..take]);
        }
        if self.saw_malformed || matches!(self.root_state, JsonRootState::Other | JsonRootState::Done) {
            return;
        }
        for ch in chunk.chars() {
            self.step_char(ch);
            if self.saw_malformed || matches!(self.root_state, JsonRootState::Other | JsonRootState::Done) {
                break;
            }
        }
    }

    fn step_char(&mut self, ch: char) {
        match self.root_state {
            JsonRootState::LeadingWs => {
                if ch.is_ascii_whitespace() {
                    return;
                }
                match ch {
                    '{' => {
                        self.root_state = JsonRootState::Object;
                        self.depth = 1;
                        self.obj_phase = JsonObjPhase::ExpectKeyOrEnd;
                    }
                    'n' => {
                        self.root_state = JsonRootState::Null;
                    }
                    _ => {
                        self.root_state = JsonRootState::Other;
                    }
                }
            }
            JsonRootState::Null => {
                if !matches!(ch, 'u' | 'l') && !ch.is_ascii_whitespace() {
                    self.root_state = JsonRootState::Other;
                }
            }
            JsonRootState::Object => self.step_object_char(ch),
            JsonRootState::Other | JsonRootState::Done => {}
        }
    }

    fn flush_high_surrogate_to_val(&mut self) {
        if self.high_surrogate.take().is_some() {
            self.push_decoded_char('\u{FFFD}');
        }
    }

    fn push_decoded_char(&mut self, ch: char) {
        match self.obj_phase {
            JsonObjPhase::InKey => {
                if self.cur_key.len() < 64 {
                    self.cur_key.push(ch);
                } else {
                    self.cur_key_overflow = true;
                }
            }
            JsonObjPhase::InScalarVal if self.cur_val_kind == JsonValKind::String => {
                self.cur_val_chars += 1;
                if !ch.is_whitespace() {
                    self.cur_val_has_non_ws = true;
                }
                if self.cur_val_buf.len() + ch.len_utf8() <= PDX_TOOL_SUMMARY_VAL_MAX_BYTES {
                    self.cur_val_buf.push(ch);
                } else {
                    self.cur_val_truncated = true;
                }
            }
            _ => {}
        }
    }

    fn step_string_char(&mut self, ch: char) -> bool {
        if self.unicode_digits > 0 {
            let Some(d) = ch.to_digit(16) else {
                self.saw_malformed = true;
                return false;
            };
            self.unicode_acc = (self.unicode_acc << 4) | (d as u16);
            self.unicode_digits -= 1;
            if self.unicode_digits == 0 {
                let code = self.unicode_acc;
                if let Some(hi) = self.high_surrogate.take() {
                    if (0xDC00..=0xDFFF).contains(&code) {
                        let cp = 0x10000 + (((u32::from(hi) - 0xD800) << 10) | (u32::from(code) - 0xDC00));
                        let c = char::from_u32(cp).unwrap_or('\u{FFFD}');
                        self.push_decoded_char(c);
                    } else {
                        self.push_decoded_char('\u{FFFD}');
                        if (0xD800..=0xDBFF).contains(&code) {
                            self.high_surrogate = Some(code);
                        } else {
                            self.push_decoded_char(char::from_u32(u32::from(code)).unwrap_or('\u{FFFD}'));
                        }
                    }
                } else if (0xD800..=0xDBFF).contains(&code) {
                    self.high_surrogate = Some(code);
                } else {
                    self.push_decoded_char(char::from_u32(u32::from(code)).unwrap_or('\u{FFFD}'));
                }
            }
            return false;
        }
        if self.escape {
            self.escape = false;
            if ch == 'u' {
                self.unicode_digits = 4;
                self.unicode_acc = 0;
                return false;
            }
            self.flush_high_surrogate_to_val();
            let decoded = match ch {
                '"' => '"',
                '\\' => '\\',
                '/' => '/',
                'b' => '\u{0008}',
                'f' => '\u{000C}',
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                other => other,
            };
            self.push_decoded_char(decoded);
            return false;
        }
        if ch == '\\' {
            self.escape = true;
            return false;
        }
        self.flush_high_surrogate_to_val();
        if ch == '"' {
            self.in_string = false;
            return true;
        }
        self.push_decoded_char(ch);
        false
    }

    fn finish_scalar_value(&mut self) {
        let key = if self.cur_key_overflow { "" } else { self.cur_key.as_str() };
        match self.cur_val_kind {
            JsonValKind::String => {
                if self.cur_val_has_non_ws {
                    let val = std::mem::take(&mut self.cur_val_buf);
                    match key {
                        "command" => self.command = Some(val.clone()),
                        "cmd" => self.cmd = Some(val.clone()),
                        "path" => self.path = Some(val.clone()),
                        "file_path" => self.file_path = Some(val.clone()),
                        "offset" => self.offset = Some(val.trim().to_owned()),
                        "limit" => self.limit = Some(val.trim().to_owned()),
                        "pattern" => self.pattern = Some(val.clone()),
                        "query" => self.query = Some(val.clone()),
                        "url" => self.url = Some(val.clone()),
                        "subagent_type" => self.subagent_type = Some(val.clone()),
                        "description" => self.description = Some(val.clone()),
                        _ => {}
                    }
                    if self.first_short_str.is_none()
                        && !self.cur_val_truncated
                        && self.cur_val_chars <= PDX_TOOL_SUMMARY_CHARS
                    {
                        self.first_short_str = Some(val.clone());
                    }
                    if self.first_any_str.is_none() {
                        self.first_any_str = Some(val);
                    }
                }
            }
            JsonValKind::Number => {
                let val = std::mem::take(&mut self.cur_val_buf);
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    match key {
                        "offset" => self.offset = Some(trimmed.to_owned()),
                        "limit" => self.limit = Some(trimmed.to_owned()),
                        _ => {}
                    }
                }
            }
            JsonValKind::None | JsonValKind::OtherLiteral => {}
        }
        self.cur_key.clear();
        self.cur_key_overflow = false;
        self.cur_val_kind = JsonValKind::None;
        self.cur_val_buf.clear();
        self.cur_val_chars = 0;
        self.cur_val_has_non_ws = false;
        self.cur_val_truncated = false;
    }

    fn step_object_char(&mut self, ch: char) {
        match self.obj_phase {
            JsonObjPhase::ExpectKeyOrEnd => {
                if ch.is_ascii_whitespace() {
                    return;
                }
                match ch {
                    '}' => {
                        self.depth = 0;
                        self.root_state = JsonRootState::Done;
                    }
                    '"' => {
                        self.cur_key.clear();
                        self.cur_key_overflow = false;
                        self.in_string = true;
                        self.escape = false;
                        self.unicode_digits = 0;
                        self.high_surrogate = None;
                        self.obj_phase = JsonObjPhase::InKey;
                    }
                    _ => self.saw_malformed = true,
                }
            }
            JsonObjPhase::InKey => {
                if self.step_string_char(ch) {
                    self.obj_phase = JsonObjPhase::ExpectColon;
                }
            }
            JsonObjPhase::ExpectColon => {
                if ch.is_ascii_whitespace() {
                    return;
                }
                if ch == ':' {
                    self.obj_phase = JsonObjPhase::ExpectValue;
                } else {
                    self.saw_malformed = true;
                }
            }
            JsonObjPhase::ExpectValue => {
                if ch.is_ascii_whitespace() {
                    return;
                }
                self.cur_val_buf.clear();
                self.cur_val_chars = 0;
                self.cur_val_has_non_ws = false;
                self.cur_val_truncated = false;
                match ch {
                    '"' => {
                        self.cur_val_kind = JsonValKind::String;
                        self.in_string = true;
                        self.escape = false;
                        self.unicode_digits = 0;
                        self.high_surrogate = None;
                        self.obj_phase = JsonObjPhase::InScalarVal;
                    }
                    '{' | '[' => {
                        self.cur_val_kind = JsonValKind::None;
                        self.depth += 1;
                        self.in_string = false;
                        self.escape = false;
                        self.obj_phase = JsonObjPhase::InNested;
                    }
                    '-' | '0'..='9' => {
                        self.cur_val_kind = JsonValKind::Number;
                        self.cur_val_buf.push(ch);
                        self.obj_phase = JsonObjPhase::InScalarVal;
                    }
                    't' | 'f' | 'n' => {
                        self.cur_val_kind = JsonValKind::OtherLiteral;
                        self.obj_phase = JsonObjPhase::InScalarVal;
                    }
                    _ => self.saw_malformed = true,
                }
            }
            JsonObjPhase::InScalarVal => match self.cur_val_kind {
                JsonValKind::String => {
                    if self.step_string_char(ch) {
                        self.finish_scalar_value();
                        self.obj_phase = JsonObjPhase::ExpectCommaOrEnd;
                    }
                }
                JsonValKind::Number => {
                    if matches!(ch, '0'..='9' | '.' | 'e' | 'E' | '+' | '-') {
                        if self.cur_val_buf.len() < 64 {
                            self.cur_val_buf.push(ch);
                        }
                    } else {
                        self.finish_scalar_value();
                        self.obj_phase = JsonObjPhase::ExpectCommaOrEnd;
                        self.step_object_char(ch);
                    }
                }
                JsonValKind::OtherLiteral => {
                    if ch.is_ascii_alphabetic() {
                        // skip true/false/null letters
                    } else {
                        self.finish_scalar_value();
                        self.obj_phase = JsonObjPhase::ExpectCommaOrEnd;
                        self.step_object_char(ch);
                    }
                }
                JsonValKind::None => {}
            },
            JsonObjPhase::InNested => {
                if self.in_string {
                    if self.escape {
                        self.escape = false;
                    } else if ch == '\\' {
                        self.escape = true;
                    } else if ch == '"' {
                        self.in_string = false;
                    }
                    return;
                }
                match ch {
                    '"' => self.in_string = true,
                    '{' | '[' => self.depth += 1,
                    '}' | ']' => {
                        self.depth -= 1;
                        if self.depth == 1 {
                            self.cur_key.clear();
                            self.cur_key_overflow = false;
                            self.obj_phase = JsonObjPhase::ExpectCommaOrEnd;
                        }
                    }
                    _ => {}
                }
            }
            JsonObjPhase::ExpectCommaOrEnd => {
                if ch.is_ascii_whitespace() {
                    return;
                }
                match ch {
                    ',' => self.obj_phase = JsonObjPhase::ExpectKeyOrEnd,
                    '}' => {
                        self.depth = 0;
                        self.root_state = JsonRootState::Done;
                    }
                    _ => self.saw_malformed = true,
                }
            }
        }
    }

    pub fn finish(&self, tool_name: &str) -> String {
        fn first_line(s: &str) -> &str {
            let s = s.trim_start();
            s.split(['\n', '\r']).next().unwrap_or(s)
        }
        fn cut_to_chars(mut s: String, max: usize) -> String {
            let len = cut_chars(&s, max).len();
            s.truncate(len);
            s
        }

        if self.root_state == JsonRootState::Null && self.raw_prefix.trim() == "null" {
            return String::new();
        }
        if self.saw_malformed || self.root_state != JsonRootState::Done {
            return cut_chars(&one_line(&self.raw_prefix), PDX_TOOL_SUMMARY_CHARS).to_owned();
        }
        let path = || self.path.as_deref().or(self.file_path.as_deref());
        let text = match tool_name.to_ascii_lowercase().as_str() {
            "bash" | "shell" | "powershell" => self
                .command
                .as_deref()
                .or(self.cmd.as_deref())
                .map(|c| one_line(first_line(c))),
            "read" => path().map(|p| {
                let range = match (self.offset.as_deref(), self.limit.as_deref()) {
                    (Some(o), Some(l)) => format!(":{o}-{l}"),
                    (Some(o), None) => format!(":{o}"),
                    (None, Some(l)) => format!(":-{l}"),
                    (None, None) => String::new(),
                };
                one_line(&format!("{p}{range}"))
            }),
            "write" | "edit" => path().map(one_line),
            "grep" | "find" | "ls" | "glob" => match (self.pattern.as_deref(), path()) {
                (Some(pat), Some(p)) => Some(one_line(&format!("{pat} in {p}"))),
                (pat, p) => pat.or(p).map(one_line),
            },
            "web_search" => self.query.as_deref().map(one_line),
            "web_fetch" => self.url.as_deref().map(one_line),
            "agent" => match (self.subagent_type.as_deref(), self.description.as_deref()) {
                (Some(ty), Some(desc)) => Some(one_line(&format!("{ty}: {desc}"))),
                (ty, desc) => ty.or(desc).map(one_line),
            },
            _ => None,
        };
        let summary = text.unwrap_or_else(|| {
            if let Some(short) = &self.first_short_str {
                one_line(short)
            } else if let Some(any) = &self.first_any_str {
                one_line(first_line(any))
            } else {
                String::new()
            }
        });
        cut_to_chars(summary, PDX_TOOL_SUMMARY_CHARS)
    }
}

/// Push-fed binary input buffer shared by streaming `.pdx` section parsers.
#[derive(Default)]
struct StreamBinBuf {
    buf: Vec<u8>,
    pos: usize,
}

impl StreamBinBuf {
    fn push(&mut self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        if self.pos > 0 && (self.pos == self.buf.len() || self.buf.len() >= 64 * 1024) {
            self.compact();
        }
        self.buf.extend_from_slice(data);
    }

    fn compact(&mut self) {
        if self.pos == 0 {
            return;
        }
        if self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        } else {
            self.buf.copy_within(self.pos.., 0);
            self.buf.truncate(self.buf.len() - self.pos);
            self.pos = 0;
        }
    }

    #[inline]
    fn available(&self) -> usize {
        self.buf.len() - self.pos
    }

    fn try_read_u8(&mut self) -> Option<u8> {
        if self.available() < 1 {
            return None;
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Some(v)
    }

    fn try_read_u32(&mut self) -> Option<u32> {
        if self.available() < 4 {
            return None;
        }
        let v = u32::from_le_bytes(self.buf[self.pos..self.pos + 4].try_into().unwrap());
        self.pos += 4;
        Some(v)
    }

    fn try_read_i64(&mut self) -> Option<i64> {
        if self.available() < 8 {
            return None;
        }
        let v = i64::from_le_bytes(self.buf[self.pos..self.pos + 8].try_into().unwrap());
        self.pos += 8;
        Some(v)
    }

    fn try_read_opt_u32(&mut self) -> CoreResult<Option<Option<u32>>> {
        if self.available() < 1 {
            return Ok(None);
        }
        match self.buf[self.pos] {
            0 => {
                self.pos += 1;
                Ok(Some(None))
            }
            1 => {
                if self.available() < 5 {
                    return Ok(None);
                }
                let v = u32::from_le_bytes(self.buf[self.pos + 1..self.pos + 5].try_into().unwrap());
                self.pos += 5;
                Ok(Some(Some(v)))
            }
            other => Err(CoreError::BadRequest(format!("invalid option tag {other}"))),
        }
    }

    fn try_read_opt_i64(&mut self) -> CoreResult<Option<Option<i64>>> {
        if self.available() < 1 {
            return Ok(None);
        }
        match self.buf[self.pos] {
            0 => {
                self.pos += 1;
                Ok(Some(None))
            }
            1 => {
                if self.available() < 9 {
                    return Ok(None);
                }
                let v = i64::from_le_bytes(self.buf[self.pos + 1..self.pos + 9].try_into().unwrap());
                self.pos += 9;
                Ok(Some(Some(v)))
            }
            other => Err(CoreError::BadRequest(format!("invalid option tag {other}"))),
        }
    }

    fn try_read_opt_bool(&mut self) -> CoreResult<Option<Option<bool>>> {
        if self.available() < 1 {
            return Ok(None);
        }
        match self.buf[self.pos] {
            0 => {
                self.pos += 1;
                Ok(Some(None))
            }
            1 => {
                if self.available() < 2 {
                    return Ok(None);
                }
                let b = match self.buf[self.pos + 1] {
                    0 => false,
                    1 => true,
                    other => return Err(CoreError::BadRequest(format!("invalid bool tag {other}"))),
                };
                self.pos += 2;
                Ok(Some(Some(b)))
            }
            other => Err(CoreError::BadRequest(format!("invalid option tag {other}"))),
        }
    }

    fn try_read_opt_spill(&mut self) -> CoreResult<Option<Option<PdxSpillRef>>> {
        if self.available() < 1 {
            return Ok(None);
        }
        match self.buf[self.pos] {
            0 => {
                self.pos += 1;
                Ok(Some(None))
            }
            1 => {
                if self.available() < 17 {
                    return Ok(None);
                }
                let p = self.pos + 1;
                let seq = u32::from_le_bytes(self.buf[p..p + 4].try_into().unwrap());
                let offset = u64::from_le_bytes(self.buf[p + 4..p + 12].try_into().unwrap());
                let len = u32::from_le_bytes(self.buf[p + 12..p + 16].try_into().unwrap());
                self.pos += 17;
                Ok(Some(Some(PdxSpillRef { seq, offset, len })))
            }
            other => Err(CoreError::BadRequest(format!("invalid option tag {other}"))),
        }
    }
}

/// Incremental UTF-8 string reader that feeds decoded `&str` chunks to a sink without needing the
/// entire string contiguous in memory.
struct StreamStringReader {
    remaining: usize,
    utf8: Utf8StreamValidator,
}

impl StreamStringReader {
    fn new(len: usize) -> Self {
        Self {
            remaining: len,
            utf8: Utf8StreamValidator::default(),
        }
    }

    /// Consumes available bytes from `buf`, returning `Ok(true)` once all `len` bytes are read
    /// and UTF-8 validated.
    fn step(&mut self, buf: &mut StreamBinBuf, on_str: &mut impl FnMut(&str)) -> CoreResult<bool> {
        if self.remaining == 0 {
            self.utf8.finish()?;
            return Ok(true);
        }
        let take = buf.available().min(self.remaining);
        if take == 0 {
            return Ok(false);
        }
        let slice = &buf.buf[buf.pos..buf.pos + take];
        self.utf8.push(slice, on_str)?;
        buf.pos += take;
        self.remaining -= take;
        if self.remaining == 0 {
            self.utf8.finish()?;
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

trait SectionStreamParser {
    fn feed(&mut self, chunk: &[u8]) -> CoreResult<()>;
    fn finish(&mut self) -> CoreResult<()>;
}

fn stream_decode_section_from_slice<P: SectionStreamParser>(
    codec: &dyn ZstdCodec,
    entry: &PdxSectionDirEntry,
    compressed_slice: &[u8],
    parser: &mut P,
) -> CoreResult<()> {
    if compressed_slice.len() != entry.comp_len as usize {
        return Err(CoreError::BadRequest(format!(
            "pdx compressed section length {} != expected {}",
            compressed_slice.len(),
            entry.comp_len
        )));
    }
    let mut decoder = codec.new_stream_decoder().map_err(|e| {
        CoreError::StorageInconsistency(format!(
            "init pdx section {:?} zstd decoder: {e:#}",
            entry.tag
        ))
    })?;
    let expected_raw = u64::from(entry.raw_len);
    let mut total_decoded = 0u64;
    let mut parse_err: Option<CoreError> = None;

    for chunk in compressed_slice.chunks(64 * 1024) {
        let feed_res = decoder.feed(chunk, &mut |raw_chunk| {
            total_decoded = total_decoded.saturating_add(raw_chunk.len() as u64);
            if total_decoded > expected_raw {
                parse_err = Some(CoreError::StorageInconsistency(format!(
                    "pdx decompressed section length exceeds expected {}",
                    entry.raw_len
                )));
                return Err(anyhow::anyhow!("pdx raw_len overflow"));
            }
            if let Err(e) = parser.feed(raw_chunk) {
                parse_err = Some(e);
                return Err(anyhow::anyhow!("pdx parse error"));
            }
            Ok(())
        });
        if let Some(err) = parse_err {
            return Err(err);
        }
        feed_res.map_err(|e| {
            CoreError::StorageInconsistency(format!(
                "corrupt pdx section {:?} zstd payload: {e:#}",
                entry.tag
            ))
        })?;
    }

    let fin_res = decoder.finish(&mut |raw_chunk| {
        total_decoded = total_decoded.saturating_add(raw_chunk.len() as u64);
        if total_decoded > expected_raw {
            parse_err = Some(CoreError::StorageInconsistency(format!(
                "pdx decompressed section length exceeds expected {}",
                entry.raw_len
            )));
            return Err(anyhow::anyhow!("pdx raw_len overflow"));
        }
        if let Err(e) = parser.feed(raw_chunk) {
            parse_err = Some(e);
            return Err(anyhow::anyhow!("pdx parse error"));
        }
        Ok(())
    });
    if let Some(err) = parse_err {
        return Err(err);
    }
    fin_res.map_err(|e| {
        CoreError::StorageInconsistency(format!(
            "corrupt pdx section {:?} zstd payload: {e:#}",
            entry.tag
        ))
    })?;

    if total_decoded != expected_raw {
        return Err(CoreError::StorageInconsistency(format!(
            "pdx decompressed section length {total_decoded} != expected {}",
            entry.raw_len
        )));
    }
    parser.finish()
}

async fn stream_decode_section_from_objects<P: SectionStreamParser + MaybeSend>(
    codec: &dyn ZstdCodec,
    objs: &impl Objects,
    key: &str,
    entry: &PdxSectionDirEntry,
    parser: &mut P,
) -> CoreResult<()> {
    let end = entry
        .comp_off
        .checked_add(u64::from(entry.comp_len))
        .ok_or_else(|| CoreError::BadRequest("pdx range end overflow".to_owned()))?;
    let mut decoder = codec.new_stream_decoder().map_err(|e| {
        CoreError::StorageInconsistency(format!(
            "init pdx section {:?} zstd decoder: {e:#}",
            entry.tag
        ))
    })?;
    let expected_raw = u64::from(entry.raw_len);
    let mut total_decoded = 0u64;
    let mut decode_err: Option<CoreError> = None;

    let stream_res = objs
        .get_range_stream(key, entry.comp_off, end, &mut |comp_chunk| {
            let feed_res = decoder.feed(comp_chunk, &mut |raw_chunk| {
                total_decoded = total_decoded.saturating_add(raw_chunk.len() as u64);
                if total_decoded > expected_raw {
                    decode_err = Some(CoreError::StorageInconsistency(format!(
                        "pdx decompressed section length exceeds expected {}",
                        entry.raw_len
                    )));
                    return Err(anyhow::anyhow!("pdx raw_len overflow"));
                }
                if let Err(e) = parser.feed(raw_chunk) {
                    decode_err = Some(e);
                    return Err(anyhow::anyhow!("pdx parse error"));
                }
                Ok(())
            });
            if decode_err.is_some() {
                return Err(anyhow::anyhow!("pdx section decode aborted"));
            }
            if let Err(e) = feed_res {
                decode_err = Some(CoreError::StorageInconsistency(format!(
                    "corrupt pdx section {:?} zstd payload: {e:#}",
                    entry.tag
                )));
                return Err(anyhow::anyhow!("pdx section zstd decode aborted"));
            }
            Ok(())
        })
        .await;
    // Surface callback decode/parse errors ahead of `ObjectsError::Transient`.
    if let Some(err) = decode_err {
        return Err(err);
    }
    stream_res?;

    let fin_res = decoder.finish(&mut |raw_chunk| {
        total_decoded = total_decoded.saturating_add(raw_chunk.len() as u64);
        if total_decoded > expected_raw {
            decode_err = Some(CoreError::StorageInconsistency(format!(
                "pdx decompressed section length exceeds expected {}",
                entry.raw_len
            )));
            return Err(anyhow::anyhow!("pdx raw_len overflow"));
        }
        if let Err(e) = parser.feed(raw_chunk) {
            decode_err = Some(e);
            return Err(anyhow::anyhow!("pdx parse error"));
        }
        Ok(())
    });
    if let Some(err) = decode_err {
        return Err(err);
    }
    fin_res.map_err(|e| {
        CoreError::StorageInconsistency(format!(
            "corrupt pdx section {:?} zstd payload: {e:#}",
            entry.tag
        ))
    })?;

    if total_decoded != expected_raw {
        return Err(CoreError::StorageInconsistency(format!(
            "pdx decompressed section length {total_decoded} != expected {}",
            entry.raw_len
        )));
    }
    parser.finish()
}

// ----------------------------------------------------------------------------
// Streaming `SectionTag::ToolCalls` decoder
// ----------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolArgsMode {
    /// Retain `arguments` inline when its byte length is `<= max_bytes` (or unbounded when
    /// `None`); oversized arguments fall back to `DropAndSummarize` in `O(1)` RAM.
    KeepInline { max_bytes: Option<usize> },
    /// Always stream `arguments` through [`StreamingToolArgsSummarizer`] (when `want_summary`
    /// returns `true`) and store `arguments: None` in `O(1)` RAM.
    DropAndSummarize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamedPdxToolCall {
    pub tool_call: PdxToolCall,
    /// Zero-DOM 160-char tool summary computed when `arguments` was dropped and `want_summary`
    /// returned `true`.
    pub summary_160: Option<String>,
    /// True whenever a `Some(arguments)` field was dropped during streaming decode.
    pub arguments_dropped: bool,
}

enum ToolCallParseState {
    NeedCount,
    NextItem,
    CallIdLen,
    CallId(StreamStringReader),
    NameTag,
    NameLen,
    Name(StreamStringReader),
    ArgsTag,
    ArgsLen,
    ArgsKeep(StreamStringReader),
    ArgsSummarize(StreamStringReader, Box<StreamingToolArgsSummarizer>),
    ArgsSkip(StreamStringReader),
    Turn,
    CallSeq,
    ResultSeq,
    IsError,
    StartedAt,
    EndedAt,
    DurationMs,
    OutputSize,
    Done,
}

struct ToolCallsStreamParser<W, F> {
    buf: StreamBinBuf,
    state: ToolCallParseState,
    remaining_items: u32,
    mode: ToolArgsMode,
    want_summary: W,
    on_item: F,
    // Current item accumulators
    call_id: String,
    name: Option<String>,
    name_buf: String,
    arguments: Option<String>,
    args_buf: String,
    summary_160: Option<String>,
    arguments_dropped: bool,
    turn: Option<u32>,
    call_seq: Option<u32>,
    result_seq: Option<u32>,
    is_error: Option<bool>,
    started_at: Option<i64>,
    ended_at: Option<i64>,
    duration_ms: Option<i64>,
    output_size: Option<i64>,
}

impl<W, F> ToolCallsStreamParser<W, F>
where
    W: FnMut(&str) -> bool,
    F: FnMut(StreamedPdxToolCall) -> CoreResult<()>,
{
    fn new(mode: ToolArgsMode, want_summary: W, on_item: F) -> Self {
        Self {
            buf: StreamBinBuf::default(),
            state: ToolCallParseState::NeedCount,
            remaining_items: 0,
            mode,
            want_summary,
            on_item,
            call_id: String::new(),
            name: None,
            name_buf: String::new(),
            arguments: None,
            args_buf: String::new(),
            summary_160: None,
            arguments_dropped: false,
            turn: None,
            call_seq: None,
            result_seq: None,
            is_error: None,
            started_at: None,
            ended_at: None,
            duration_ms: None,
            output_size: None,
        }
    }

    fn reset_item(&mut self) {
        self.call_id.clear();
        self.name = None;
        self.name_buf.clear();
        self.arguments = None;
        self.args_buf.clear();
        self.summary_160 = None;
        self.arguments_dropped = false;
        self.turn = None;
        self.call_seq = None;
        self.result_seq = None;
        self.is_error = None;
        self.started_at = None;
        self.ended_at = None;
        self.duration_ms = None;
        self.output_size = None;
    }

    fn drive(&mut self) -> CoreResult<()> {
        loop {
            match &mut self.state {
                ToolCallParseState::NeedCount => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    self.remaining_items = n;
                    self.state = ToolCallParseState::NextItem;
                }
                ToolCallParseState::NextItem => {
                    if self.remaining_items == 0 {
                        self.state = ToolCallParseState::Done;
                        return Ok(());
                    }
                    self.remaining_items -= 1;
                    self.reset_item();
                    self.state = ToolCallParseState::CallIdLen;
                }
                ToolCallParseState::CallIdLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    self.state = ToolCallParseState::CallId(StreamStringReader::new(len));
                }
                ToolCallParseState::CallId(reader) => {
                    let done = reader.step(&mut self.buf, &mut |s| self.call_id.push_str(s))?;
                    if !done {
                        return Ok(());
                    }
                    self.state = ToolCallParseState::NameTag;
                }
                ToolCallParseState::NameTag => {
                    let Some(tag) = self.buf.try_read_u8() else {
                        return Ok(());
                    };
                    match tag {
                        0 => {
                            self.name = None;
                            self.state = ToolCallParseState::ArgsTag;
                        }
                        1 => self.state = ToolCallParseState::NameLen,
                        other => {
                            return Err(CoreError::BadRequest(format!("invalid option tag {other}")));
                        }
                    }
                }
                ToolCallParseState::NameLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    self.state = ToolCallParseState::Name(StreamStringReader::new(len));
                }
                ToolCallParseState::Name(reader) => {
                    let done = reader.step(&mut self.buf, &mut |s| self.name_buf.push_str(s))?;
                    if !done {
                        return Ok(());
                    }
                    self.name = Some(std::mem::take(&mut self.name_buf));
                    self.state = ToolCallParseState::ArgsTag;
                }
                ToolCallParseState::ArgsTag => {
                    let Some(tag) = self.buf.try_read_u8() else {
                        return Ok(());
                    };
                    match tag {
                        0 => {
                            self.arguments = None;
                            self.state = ToolCallParseState::Turn;
                        }
                        1 => self.state = ToolCallParseState::ArgsLen,
                        other => {
                            return Err(CoreError::BadRequest(format!("invalid option tag {other}")));
                        }
                    }
                }
                ToolCallParseState::ArgsLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    let keep_inline = match self.mode {
                        ToolArgsMode::KeepInline { max_bytes: None } => true,
                        ToolArgsMode::KeepInline { max_bytes: Some(max) } => len <= max,
                        ToolArgsMode::DropAndSummarize => false,
                    };
                    if keep_inline {
                        self.state = ToolCallParseState::ArgsKeep(StreamStringReader::new(len));
                    } else {
                        self.arguments_dropped = true;
                        if (self.want_summary)(&self.call_id) {
                            self.state = ToolCallParseState::ArgsSummarize(
                                StreamStringReader::new(len),
                                Box::new(StreamingToolArgsSummarizer::new()),
                            );
                        } else {
                            self.state = ToolCallParseState::ArgsSkip(StreamStringReader::new(len));
                        }
                    }
                }
                ToolCallParseState::ArgsKeep(reader) => {
                    let done = reader.step(&mut self.buf, &mut |s| self.args_buf.push_str(s))?;
                    if !done {
                        return Ok(());
                    }
                    self.arguments = Some(std::mem::take(&mut self.args_buf));
                    self.state = ToolCallParseState::Turn;
                }
                ToolCallParseState::ArgsSummarize(reader, summarizer) => {
                    let done = reader.step(&mut self.buf, &mut |s| summarizer.push_str(s))?;
                    if !done {
                        return Ok(());
                    }
                    let tool_name = self.name.as_deref().unwrap_or("");
                    self.summary_160 = Some(summarizer.finish(tool_name));
                    self.arguments = None;
                    self.state = ToolCallParseState::Turn;
                }
                ToolCallParseState::ArgsSkip(reader) => {
                    let done = reader.step(&mut self.buf, &mut |_| {})?;
                    if !done {
                        return Ok(());
                    }
                    self.arguments = None;
                    self.state = ToolCallParseState::Turn;
                }
                ToolCallParseState::Turn => {
                    let Some(v) = self.buf.try_read_opt_u32()? else {
                        return Ok(());
                    };
                    self.turn = v;
                    self.state = ToolCallParseState::CallSeq;
                }
                ToolCallParseState::CallSeq => {
                    let Some(v) = self.buf.try_read_opt_u32()? else {
                        return Ok(());
                    };
                    self.call_seq = v;
                    self.state = ToolCallParseState::ResultSeq;
                }
                ToolCallParseState::ResultSeq => {
                    let Some(v) = self.buf.try_read_opt_u32()? else {
                        return Ok(());
                    };
                    self.result_seq = v;
                    self.state = ToolCallParseState::IsError;
                }
                ToolCallParseState::IsError => {
                    let Some(v) = self.buf.try_read_opt_bool()? else {
                        return Ok(());
                    };
                    self.is_error = v;
                    self.state = ToolCallParseState::StartedAt;
                }
                ToolCallParseState::StartedAt => {
                    let Some(v) = self.buf.try_read_opt_i64()? else {
                        return Ok(());
                    };
                    self.started_at = v;
                    self.state = ToolCallParseState::EndedAt;
                }
                ToolCallParseState::EndedAt => {
                    let Some(v) = self.buf.try_read_opt_i64()? else {
                        return Ok(());
                    };
                    self.ended_at = v;
                    self.state = ToolCallParseState::DurationMs;
                }
                ToolCallParseState::DurationMs => {
                    let Some(v) = self.buf.try_read_opt_i64()? else {
                        return Ok(());
                    };
                    self.duration_ms = v;
                    self.state = ToolCallParseState::OutputSize;
                }
                ToolCallParseState::OutputSize => {
                    let Some(v) = self.buf.try_read_opt_i64()? else {
                        return Ok(());
                    };
                    self.output_size = v;
                    let item = StreamedPdxToolCall {
                        tool_call: PdxToolCall {
                            call_id: std::mem::take(&mut self.call_id),
                            name: self.name.take(),
                            arguments: self.arguments.take(),
                            turn: self.turn.take(),
                            call_seq: self.call_seq.take(),
                            result_seq: self.result_seq.take(),
                            is_error: self.is_error.take(),
                            started_at: self.started_at.take(),
                            ended_at: self.ended_at.take(),
                            duration_ms: self.duration_ms.take(),
                            output_size: self.output_size.take(),
                        },
                        summary_160: self.summary_160.take(),
                        arguments_dropped: self.arguments_dropped,
                    };
                    (self.on_item)(item)?;
                    self.state = ToolCallParseState::NextItem;
                }
                ToolCallParseState::Done => return Ok(()),
            }
        }
    }
}

impl<W, F> SectionStreamParser for ToolCallsStreamParser<W, F>
where
    W: FnMut(&str) -> bool,
    F: FnMut(StreamedPdxToolCall) -> CoreResult<()>,
{
    fn feed(&mut self, chunk: &[u8]) -> CoreResult<()> {
        self.buf.push(chunk);
        self.drive()
    }

    fn finish(&mut self) -> CoreResult<()> {
        self.drive()?;
        if !matches!(self.state, ToolCallParseState::Done) {
            return Err(CoreError::BadRequest("unexpected EOF in pdx section".to_owned()));
        }
        if self.buf.available() != 0 {
            return Err(CoreError::BadRequest(format!(
                "trailing {} bytes in pdx section",
                self.buf.available()
            )));
        }
        Ok(())
    }
}

/// Streams `SectionTag::ToolCalls` from a compressed byte slice over `ZstdStreamDecoder` in `O(1)`
/// RAM per item.
pub fn stream_decode_pdx_tool_calls_slice<W, F>(
    codec: &dyn ZstdCodec,
    entry: &PdxSectionDirEntry,
    compressed_slice: &[u8],
    mode: ToolArgsMode,
    want_summary: W,
    on_item: F,
) -> CoreResult<()>
where
    W: FnMut(&str) -> bool,
    F: FnMut(StreamedPdxToolCall) -> CoreResult<()>,
{
    if entry.tag != SectionTag::ToolCalls {
        return Err(CoreError::BadRequest(format!(
            "expected ToolCalls section, got {:?}",
            entry.tag
        )));
    }
    let mut parser = ToolCallsStreamParser::new(mode, want_summary, on_item);
    stream_decode_section_from_slice(codec, entry, compressed_slice, &mut parser)
}

/// Streams `SectionTag::ToolCalls` directly from object storage via `Objects::get_range_stream` +
/// `ZstdStreamDecoder` in `O(1)` RAM per item.
pub async fn read_pdx_tool_calls_streaming<W, F>(
    codec: &dyn ZstdCodec,
    objs: &impl Objects,
    key: &str,
    header: &PdxHeader,
    mode: ToolArgsMode,
    want_summary: W,
    on_item: F,
) -> CoreResult<()>
where
    W: FnMut(&str) -> bool + MaybeSend,
    F: FnMut(StreamedPdxToolCall) -> CoreResult<()> + MaybeSend,
{
    let Some(entry) = header.section(SectionTag::ToolCalls) else {
        return Ok(());
    };
    let mut parser = ToolCallsStreamParser::new(mode, want_summary, on_item);
    stream_decode_section_from_objects(codec, objs, key, entry, &mut parser).await
}

// ----------------------------------------------------------------------------
// Streaming `SectionTag::Turns` decoder
// ----------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnDecodeAction {
    /// Stream-skip the entire turn (still validating wire format & UTF-8 in `O(1)` RAM) and do
    /// not invoke `on_turn`.
    Skip,
    /// Retain full `user_text` and `final_text` verbatim.
    Full,
    /// Trim `user_text` to at most `max_user_text_chars` Unicode scalar values (setting
    /// `was_truncated_in_decode = true` whenever any chars were dropped) and optionally drop
    /// `final_text` in `O(1)` RAM.
    Bounded {
        max_user_text_chars: Option<usize>,
        drop_final_text: bool,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct StreamedPdxTurn {
    pub turn: PdxTurn,
    /// Set `true` whenever `user_text` was trimmed during streaming decode (so Public/Agent
    /// `/trace` knows NEVER to feed a pre-cut string to Pass-2 redaction!).
    pub was_truncated_in_decode: bool,
    /// Set `true` whenever a `Some(final_text)` field was dropped during streaming decode.
    pub final_text_dropped_in_decode: bool,
}

enum TurnParseState {
    NeedCount,
    NextItem,
    Header,
    UserTextLen,
    UserText(StreamStringReader),
    UserTextSpill,
    At,
    FixedScalars,
    FinalTextTag,
    FinalTextLen,
    FinalText(StreamStringReader),
    FinalTextSpill,
    StartCustomTypeTag,
    StartCustomTypeLen,
    StartCustomType(StreamStringReader),
    Done,
}

struct TurnsStreamParser<S, F> {
    buf: StreamBinBuf,
    state: TurnParseState,
    remaining_items: u32,
    select_action: S,
    on_turn: F,
    // Current turn fields
    action: TurnDecodeAction,
    idx: u32,
    start_seq: u32,
    end_seq: u32,
    user_text: String,
    user_text_chars: usize,
    was_truncated_in_decode: bool,
    user_text_spill: Option<PdxSpillRef>,
    at: Option<i64>,
    duration_ms: i64,
    model_calls: u32,
    tool_calls: u32,
    tool_errors: u32,
    tokens: [i64; 4],
    recorded_cost: f64,
    final_text: Option<String>,
    final_text_buf: String,
    final_text_dropped_in_decode: bool,
    final_text_spill: Option<PdxSpillRef>,
    start_custom_type: Option<String>,
    start_custom_type_buf: String,
}

impl<S, F> TurnsStreamParser<S, F>
where
    S: FnMut(u32, u32, u32) -> TurnDecodeAction,
    F: FnMut(StreamedPdxTurn) -> CoreResult<()>,
{
    fn new(select_action: S, on_turn: F) -> Self {
        Self {
            buf: StreamBinBuf::default(),
            state: TurnParseState::NeedCount,
            remaining_items: 0,
            select_action,
            on_turn,
            action: TurnDecodeAction::Full,
            idx: 0,
            start_seq: 0,
            end_seq: 0,
            user_text: String::new(),
            user_text_chars: 0,
            was_truncated_in_decode: false,
            user_text_spill: None,
            at: None,
            duration_ms: 0,
            model_calls: 0,
            tool_calls: 0,
            tool_errors: 0,
            tokens: [0; 4],
            recorded_cost: 0.0,
            final_text: None,
            final_text_buf: String::new(),
            final_text_dropped_in_decode: false,
            final_text_spill: None,
            start_custom_type: None,
            start_custom_type_buf: String::new(),
        }
    }

    fn reset_item(&mut self) {
        self.user_text.clear();
        self.user_text_chars = 0;
        self.was_truncated_in_decode = false;
        self.user_text_spill = None;
        self.at = None;
        self.duration_ms = 0;
        self.model_calls = 0;
        self.tool_calls = 0;
        self.tool_errors = 0;
        self.tokens = [0; 4];
        self.recorded_cost = 0.0;
        self.final_text = None;
        self.final_text_buf.clear();
        self.final_text_dropped_in_decode = false;
        self.final_text_spill = None;
        self.start_custom_type = None;
        self.start_custom_type_buf.clear();
    }

    fn drive(&mut self) -> CoreResult<()> {
        loop {
            match &mut self.state {
                TurnParseState::NeedCount => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    self.remaining_items = n;
                    self.state = TurnParseState::NextItem;
                }
                TurnParseState::NextItem => {
                    if self.remaining_items == 0 {
                        self.state = TurnParseState::Done;
                        return Ok(());
                    }
                    self.remaining_items -= 1;
                    self.reset_item();
                    self.state = TurnParseState::Header;
                }
                TurnParseState::Header => {
                    if self.buf.available() < 12 {
                        return Ok(());
                    }
                    self.idx = self.buf.try_read_u32().unwrap();
                    self.start_seq = self.buf.try_read_u32().unwrap();
                    self.end_seq = self.buf.try_read_u32().unwrap();
                    self.action = (self.select_action)(self.idx, self.start_seq, self.end_seq);
                    self.state = TurnParseState::UserTextLen;
                }
                TurnParseState::UserTextLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    self.state = TurnParseState::UserText(StreamStringReader::new(len));
                }
                TurnParseState::UserText(reader) => {
                    let action = self.action;
                    let user_text = &mut self.user_text;
                    let user_text_chars = &mut self.user_text_chars;
                    let truncated = &mut self.was_truncated_in_decode;
                    let done = reader.step(&mut self.buf, &mut |s| match action {
                        TurnDecodeAction::Skip => {}
                        TurnDecodeAction::Full => user_text.push_str(s),
                        TurnDecodeAction::Bounded {
                            max_user_text_chars: None,
                            ..
                        } => user_text.push_str(s),
                        TurnDecodeAction::Bounded {
                            max_user_text_chars: Some(max_chars),
                            ..
                        } => {
                            if *user_text_chars >= max_chars {
                                if !s.is_empty() {
                                    *truncated = true;
                                }
                                return;
                            }
                            for ch in s.chars() {
                                if *user_text_chars < max_chars {
                                    user_text.push(ch);
                                    *user_text_chars += 1;
                                } else {
                                    *truncated = true;
                                    break;
                                }
                            }
                        }
                    })?;
                    if !done {
                        return Ok(());
                    }
                    self.state = TurnParseState::UserTextSpill;
                }
                TurnParseState::UserTextSpill => {
                    let Some(v) = self.buf.try_read_opt_spill()? else {
                        return Ok(());
                    };
                    self.user_text_spill = v;
                    self.state = TurnParseState::At;
                }
                TurnParseState::At => {
                    let Some(v) = self.buf.try_read_opt_i64()? else {
                        return Ok(());
                    };
                    self.at = v;
                    self.state = TurnParseState::FixedScalars;
                }
                TurnParseState::FixedScalars => {
                    // duration_ms (8) + model_calls (4) + tool_calls (4) + tool_errors (4)
                    // + tokens ([i64; 4] = 32) + recorded_cost (8) = 60 bytes.
                    if self.buf.available() < 60 {
                        return Ok(());
                    }
                    self.duration_ms = self.buf.try_read_i64().unwrap();
                    self.model_calls = self.buf.try_read_u32().unwrap();
                    self.tool_calls = self.buf.try_read_u32().unwrap();
                    self.tool_errors = self.buf.try_read_u32().unwrap();
                    self.tokens = [
                        self.buf.try_read_i64().unwrap(),
                        self.buf.try_read_i64().unwrap(),
                        self.buf.try_read_i64().unwrap(),
                        self.buf.try_read_i64().unwrap(),
                    ];
                    let cost_bits = self.buf.try_read_i64().unwrap() as u64;
                    self.recorded_cost = f64::from_bits(cost_bits);
                    self.state = TurnParseState::FinalTextTag;
                }
                TurnParseState::FinalTextTag => {
                    let Some(tag) = self.buf.try_read_u8() else {
                        return Ok(());
                    };
                    match tag {
                        0 => {
                            self.final_text = None;
                            self.state = TurnParseState::FinalTextSpill;
                        }
                        1 => self.state = TurnParseState::FinalTextLen,
                        other => {
                            return Err(CoreError::BadRequest(format!("invalid option tag {other}")));
                        }
                    }
                }
                TurnParseState::FinalTextLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    if matches!(
                        self.action,
                        TurnDecodeAction::Bounded {
                            drop_final_text: true,
                            ..
                        }
                    ) {
                        self.final_text_dropped_in_decode = true;
                    }
                    self.state = TurnParseState::FinalText(StreamStringReader::new(len));
                }
                TurnParseState::FinalText(reader) => {
                    let keep = matches!(
                        self.action,
                        TurnDecodeAction::Full
                            | TurnDecodeAction::Bounded {
                                drop_final_text: false,
                                ..
                            }
                    );
                    let final_text_buf = &mut self.final_text_buf;
                    let done = reader.step(&mut self.buf, &mut |s| {
                        if keep {
                            final_text_buf.push_str(s);
                        }
                    })?;
                    if !done {
                        return Ok(());
                    }
                    self.final_text = if keep {
                        Some(std::mem::take(&mut self.final_text_buf))
                    } else {
                        None
                    };
                    self.state = TurnParseState::FinalTextSpill;
                }
                TurnParseState::FinalTextSpill => {
                    let Some(v) = self.buf.try_read_opt_spill()? else {
                        return Ok(());
                    };
                    self.final_text_spill = v;
                    self.state = TurnParseState::StartCustomTypeTag;
                }
                TurnParseState::StartCustomTypeTag => {
                    let Some(tag) = self.buf.try_read_u8() else {
                        return Ok(());
                    };
                    match tag {
                        0 => {
                            self.start_custom_type = None;
                            self.emit_turn_if_kept()?;
                            self.state = TurnParseState::NextItem;
                        }
                        1 => self.state = TurnParseState::StartCustomTypeLen,
                        other => {
                            return Err(CoreError::BadRequest(format!("invalid option tag {other}")));
                        }
                    }
                }
                TurnParseState::StartCustomTypeLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    self.state = TurnParseState::StartCustomType(StreamStringReader::new(len));
                }
                TurnParseState::StartCustomType(reader) => {
                    let keep = self.action != TurnDecodeAction::Skip;
                    let sct_buf = &mut self.start_custom_type_buf;
                    let done = reader.step(&mut self.buf, &mut |s| {
                        if keep {
                            sct_buf.push_str(s);
                        }
                    })?;
                    if !done {
                        return Ok(());
                    }
                    self.start_custom_type = if keep {
                        Some(std::mem::take(&mut self.start_custom_type_buf))
                    } else {
                        None
                    };
                    self.emit_turn_if_kept()?;
                    self.state = TurnParseState::NextItem;
                }
                TurnParseState::Done => return Ok(()),
            }
        }
    }

    fn emit_turn_if_kept(&mut self) -> CoreResult<()> {
        if self.action == TurnDecodeAction::Skip {
            return Ok(());
        }
        let item = StreamedPdxTurn {
            turn: PdxTurn {
                idx: self.idx,
                start_seq: self.start_seq,
                end_seq: self.end_seq,
                user_text: std::mem::take(&mut self.user_text),
                user_text_spill: self.user_text_spill.take(),
                at: self.at.take(),
                duration_ms: self.duration_ms,
                model_calls: self.model_calls,
                tool_calls: self.tool_calls,
                tool_errors: self.tool_errors,
                tokens: self.tokens,
                recorded_cost: self.recorded_cost,
                final_text: self.final_text.take(),
                final_text_spill: self.final_text_spill.take(),
                start_custom_type: self.start_custom_type.take(),
            },
            was_truncated_in_decode: self.was_truncated_in_decode,
            final_text_dropped_in_decode: self.final_text_dropped_in_decode,
        };
        (self.on_turn)(item)
    }
}

impl<S, F> SectionStreamParser for TurnsStreamParser<S, F>
where
    S: FnMut(u32, u32, u32) -> TurnDecodeAction,
    F: FnMut(StreamedPdxTurn) -> CoreResult<()>,
{
    fn feed(&mut self, chunk: &[u8]) -> CoreResult<()> {
        self.buf.push(chunk);
        self.drive()
    }

    fn finish(&mut self) -> CoreResult<()> {
        self.drive()?;
        if !matches!(self.state, TurnParseState::Done) {
            return Err(CoreError::BadRequest("unexpected EOF in pdx section".to_owned()));
        }
        if self.buf.available() != 0 {
            return Err(CoreError::BadRequest(format!(
                "trailing {} bytes in pdx section",
                self.buf.available()
            )));
        }
        Ok(())
    }
}

/// Streams `SectionTag::Turns` from a compressed byte slice over `ZstdStreamDecoder` in `O(1)`
/// RAM per turn, supporting per-turn `Skip` / `Full` / `Bounded` projection and tracking
/// `was_truncated_in_decode`.
pub fn stream_decode_pdx_turns_slice<S, F>(
    codec: &dyn ZstdCodec,
    entry: &PdxSectionDirEntry,
    compressed_slice: &[u8],
    select_action: S,
    on_turn: F,
) -> CoreResult<()>
where
    S: FnMut(u32, u32, u32) -> TurnDecodeAction,
    F: FnMut(StreamedPdxTurn) -> CoreResult<()>,
{
    if entry.tag != SectionTag::Turns {
        return Err(CoreError::BadRequest(format!(
            "expected Turns section, got {:?}",
            entry.tag
        )));
    }
    let mut parser = TurnsStreamParser::new(select_action, on_turn);
    stream_decode_section_from_slice(codec, entry, compressed_slice, &mut parser)
}

/// Streams `SectionTag::Turns` directly from object storage via `Objects::get_range_stream` +
/// `ZstdStreamDecoder` in `O(1)` RAM per turn.
pub async fn read_pdx_turns_streaming<S, F>(
    codec: &dyn ZstdCodec,
    objs: &impl Objects,
    key: &str,
    header: &PdxHeader,
    select_action: S,
    on_turn: F,
) -> CoreResult<()>
where
    S: FnMut(u32, u32, u32) -> TurnDecodeAction + MaybeSend,
    F: FnMut(StreamedPdxTurn) -> CoreResult<()> + MaybeSend,
{
    let Some(entry) = header.section(SectionTag::Turns) else {
        return Ok(());
    };
    let mut parser = TurnsStreamParser::new(select_action, on_turn);
    stream_decode_section_from_objects(codec, objs, key, entry, &mut parser).await
}

// ----------------------------------------------------------------------------
// Streaming `SectionTag::SpokesmanRewrites` decoder
// ----------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RewriteDecodeAction {
    /// Stream-skip the rewrite (still validating wire format & UTF-8 in `O(1)` RAM) and do not
    /// invoke `on_rewrite`.
    Skip,
    /// Retain full `original_text` and `rewritten_text` verbatim.
    Full,
    /// Stream-skip `original_text` and `rewritten_text` in `O(1)` RAM while tracking
    /// `is_empty_sentinel` (`"" && ""`) and `has_non_whitespace_rewritten` (`!trim().is_empty()`).
    MetadataOnly,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamedPdxSpokesmanRewrite {
    pub rewrite: PdxSpokesmanRewrite,
    /// True when both `original_text` and `rewritten_text` were `""` (spilled sentinel).
    pub is_empty_sentinel: bool,
    /// True when `rewritten_text` contained at least one non-whitespace char.
    pub has_non_whitespace_rewritten: bool,
    /// True when `original_text` and `rewritten_text` were dropped in `MetadataOnly` mode.
    pub text_dropped_in_decode: bool,
}

enum RewriteParseState {
    NeedCount,
    NextItem,
    Seq,
    TargetIdLen,
    TargetId(StreamStringReader),
    OrigLen,
    Orig(StreamStringReader),
    RewrittenLen,
    Rewritten(StreamStringReader),
    OrigModelTag,
    OrigModelLen,
    OrigModel(StreamStringReader),
    SpokesmanModelTag,
    SpokesmanModelLen,
    SpokesmanModel(StreamStringReader),
    Done,
}

struct SpokesmanRewritesStreamParser<S, F> {
    buf: StreamBinBuf,
    state: RewriteParseState,
    remaining_items: u32,
    select_action: S,
    on_rewrite: F,
    // Current rewrite fields
    action: RewriteDecodeAction,
    seq: u32,
    target_entry_id: String,
    orig_len: usize,
    rewritten_len: usize,
    original_text: String,
    rewritten_text: String,
    has_non_whitespace_rewritten: bool,
    original_model: Option<String>,
    orig_model_buf: String,
    spokesman_model: Option<String>,
    spokesman_model_buf: String,
}

impl<S, F> SpokesmanRewritesStreamParser<S, F>
where
    S: FnMut(u32, &str) -> RewriteDecodeAction,
    F: FnMut(StreamedPdxSpokesmanRewrite) -> CoreResult<()>,
{
    fn new(select_action: S, on_rewrite: F) -> Self {
        Self {
            buf: StreamBinBuf::default(),
            state: RewriteParseState::NeedCount,
            remaining_items: 0,
            select_action,
            on_rewrite,
            action: RewriteDecodeAction::Full,
            seq: 0,
            target_entry_id: String::new(),
            orig_len: 0,
            rewritten_len: 0,
            original_text: String::new(),
            rewritten_text: String::new(),
            has_non_whitespace_rewritten: false,
            original_model: None,
            orig_model_buf: String::new(),
            spokesman_model: None,
            spokesman_model_buf: String::new(),
        }
    }

    fn reset_item(&mut self) {
        self.seq = 0;
        self.target_entry_id.clear();
        self.orig_len = 0;
        self.rewritten_len = 0;
        self.original_text.clear();
        self.rewritten_text.clear();
        self.has_non_whitespace_rewritten = false;
        self.original_model = None;
        self.orig_model_buf.clear();
        self.spokesman_model = None;
        self.spokesman_model_buf.clear();
    }

    fn emit_if_kept(&mut self) -> CoreResult<()> {
        if self.action == RewriteDecodeAction::Skip {
            return Ok(());
        }
        let is_empty_sentinel = self.orig_len == 0 && self.rewritten_len == 0;
        let text_dropped_in_decode = self.action == RewriteDecodeAction::MetadataOnly;
        let item = StreamedPdxSpokesmanRewrite {
            rewrite: PdxSpokesmanRewrite {
                seq: self.seq,
                target_entry_id: std::mem::take(&mut self.target_entry_id),
                original_text: std::mem::take(&mut self.original_text),
                rewritten_text: std::mem::take(&mut self.rewritten_text),
                original_model: self.original_model.take(),
                spokesman_model: self.spokesman_model.take(),
            },
            is_empty_sentinel,
            has_non_whitespace_rewritten: self.has_non_whitespace_rewritten,
            text_dropped_in_decode,
        };
        (self.on_rewrite)(item)
    }

    fn drive(&mut self) -> CoreResult<()> {
        loop {
            match &mut self.state {
                RewriteParseState::NeedCount => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    self.remaining_items = n;
                    self.state = RewriteParseState::NextItem;
                }
                RewriteParseState::NextItem => {
                    if self.remaining_items == 0 {
                        self.state = RewriteParseState::Done;
                        return Ok(());
                    }
                    self.remaining_items -= 1;
                    self.reset_item();
                    self.state = RewriteParseState::Seq;
                }
                RewriteParseState::Seq => {
                    let Some(v) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    self.seq = v;
                    self.state = RewriteParseState::TargetIdLen;
                }
                RewriteParseState::TargetIdLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    self.state = RewriteParseState::TargetId(StreamStringReader::new(len));
                }
                RewriteParseState::TargetId(reader) => {
                    let done =
                        reader.step(&mut self.buf, &mut |s| self.target_entry_id.push_str(s))?;
                    if !done {
                        return Ok(());
                    }
                    self.action = (self.select_action)(self.seq, &self.target_entry_id);
                    self.state = RewriteParseState::OrigLen;
                }
                RewriteParseState::OrigLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    self.orig_len = len;
                    self.state = RewriteParseState::Orig(StreamStringReader::new(len));
                }
                RewriteParseState::Orig(reader) => {
                    let keep = self.action == RewriteDecodeAction::Full;
                    let orig = &mut self.original_text;
                    let done = reader.step(&mut self.buf, &mut |s| {
                        if keep {
                            orig.push_str(s);
                        }
                    })?;
                    if !done {
                        return Ok(());
                    }
                    self.state = RewriteParseState::RewrittenLen;
                }
                RewriteParseState::RewrittenLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    self.rewritten_len = len;
                    self.state = RewriteParseState::Rewritten(StreamStringReader::new(len));
                }
                RewriteParseState::Rewritten(reader) => {
                    let keep = self.action == RewriteDecodeAction::Full;
                    let rew = &mut self.rewritten_text;
                    let non_ws = &mut self.has_non_whitespace_rewritten;
                    let done = reader.step(&mut self.buf, &mut |s| {
                        if !*non_ws && !s.trim().is_empty() {
                            *non_ws = true;
                        }
                        if keep {
                            rew.push_str(s);
                        }
                    })?;
                    if !done {
                        return Ok(());
                    }
                    self.state = RewriteParseState::OrigModelTag;
                }
                RewriteParseState::OrigModelTag => {
                    let Some(tag) = self.buf.try_read_u8() else {
                        return Ok(());
                    };
                    match tag {
                        0 => {
                            self.original_model = None;
                            self.state = RewriteParseState::SpokesmanModelTag;
                        }
                        1 => self.state = RewriteParseState::OrigModelLen,
                        other => {
                            return Err(CoreError::BadRequest(format!("invalid option tag {other}")));
                        }
                    }
                }
                RewriteParseState::OrigModelLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    self.state = RewriteParseState::OrigModel(StreamStringReader::new(len));
                }
                RewriteParseState::OrigModel(reader) => {
                    let keep = self.action != RewriteDecodeAction::Skip;
                    let buf_s = &mut self.orig_model_buf;
                    let done = reader.step(&mut self.buf, &mut |s| {
                        if keep {
                            buf_s.push_str(s);
                        }
                    })?;
                    if !done {
                        return Ok(());
                    }
                    self.original_model = if keep {
                        Some(std::mem::take(&mut self.orig_model_buf))
                    } else {
                        None
                    };
                    self.state = RewriteParseState::SpokesmanModelTag;
                }
                RewriteParseState::SpokesmanModelTag => {
                    let Some(tag) = self.buf.try_read_u8() else {
                        return Ok(());
                    };
                    match tag {
                        0 => {
                            self.spokesman_model = None;
                            self.emit_if_kept()?;
                            self.state = RewriteParseState::NextItem;
                        }
                        1 => self.state = RewriteParseState::SpokesmanModelLen,
                        other => {
                            return Err(CoreError::BadRequest(format!("invalid option tag {other}")));
                        }
                    }
                }
                RewriteParseState::SpokesmanModelLen => {
                    let Some(n) = self.buf.try_read_u32() else {
                        return Ok(());
                    };
                    let len = usize::try_from(n)
                        .map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))?;
                    self.state = RewriteParseState::SpokesmanModel(StreamStringReader::new(len));
                }
                RewriteParseState::SpokesmanModel(reader) => {
                    let keep = self.action != RewriteDecodeAction::Skip;
                    let buf_s = &mut self.spokesman_model_buf;
                    let done = reader.step(&mut self.buf, &mut |s| {
                        if keep {
                            buf_s.push_str(s);
                        }
                    })?;
                    if !done {
                        return Ok(());
                    }
                    self.spokesman_model = if keep {
                        Some(std::mem::take(&mut self.spokesman_model_buf))
                    } else {
                        None
                    };
                    self.emit_if_kept()?;
                    self.state = RewriteParseState::NextItem;
                }
                RewriteParseState::Done => return Ok(()),
            }
        }
    }
}

impl<S, F> SectionStreamParser for SpokesmanRewritesStreamParser<S, F>
where
    S: FnMut(u32, &str) -> RewriteDecodeAction,
    F: FnMut(StreamedPdxSpokesmanRewrite) -> CoreResult<()>,
{
    fn feed(&mut self, chunk: &[u8]) -> CoreResult<()> {
        self.buf.push(chunk);
        self.drive()
    }

    fn finish(&mut self) -> CoreResult<()> {
        self.drive()?;
        if !matches!(self.state, RewriteParseState::Done) {
            return Err(CoreError::BadRequest("unexpected EOF in pdx section".to_owned()));
        }
        if self.buf.available() != 0 {
            return Err(CoreError::BadRequest(format!(
                "trailing {} bytes in pdx section",
                self.buf.available()
            )));
        }
        Ok(())
    }
}

/// Streams `SectionTag::SpokesmanRewrites` from a compressed byte slice over `ZstdStreamDecoder`
/// in `O(1)` RAM per rewrite.
pub fn stream_decode_pdx_spokesman_rewrites_slice<S, F>(
    codec: &dyn ZstdCodec,
    entry: &PdxSectionDirEntry,
    compressed_slice: &[u8],
    select_action: S,
    on_rewrite: F,
) -> CoreResult<()>
where
    S: FnMut(u32, &str) -> RewriteDecodeAction,
    F: FnMut(StreamedPdxSpokesmanRewrite) -> CoreResult<()>,
{
    if entry.tag != SectionTag::SpokesmanRewrites {
        return Err(CoreError::BadRequest(format!(
            "expected SpokesmanRewrites section, got {:?}",
            entry.tag
        )));
    }
    let mut parser = SpokesmanRewritesStreamParser::new(select_action, on_rewrite);
    stream_decode_section_from_slice(codec, entry, compressed_slice, &mut parser)
}

/// Streams `SectionTag::SpokesmanRewrites` directly from object storage via
/// `Objects::get_range_stream` + `ZstdStreamDecoder` in `O(1)` RAM per rewrite.
pub async fn read_pdx_spokesman_rewrites_streaming<S, F>(
    codec: &dyn ZstdCodec,
    objs: &impl Objects,
    key: &str,
    header: &PdxHeader,
    select_action: S,
    on_rewrite: F,
) -> CoreResult<()>
where
    S: FnMut(u32, &str) -> RewriteDecodeAction + MaybeSend,
    F: FnMut(StreamedPdxSpokesmanRewrite) -> CoreResult<()> + MaybeSend,
{
    let Some(entry) = header.section(SectionTag::SpokesmanRewrites) else {
        return Ok(());
    };
    let mut parser = SpokesmanRewritesStreamParser::new(select_action, on_rewrite);
    stream_decode_section_from_objects(codec, objs, key, entry, &mut parser).await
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
        assert_eq!(header.sections.len(), 9);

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

    #[tokio::test]
    async fn encode_pdx_streaming_and_streaming_section_decoders_roundtrip() {
        use crate::object_writer::SlabPool;

        let z = RealZstd;
        let mut pdx = sample_pdx();

        // Populate large ToolCalls, Turns (with multi-byte UTF-8 > 200 chars), and SpokesmanRewrites
        // (including both an empty spilled sentinel and a whitespace-only rewrite).
        let huge_nums: String = format!(
            "{{\"nums\":[{}],\"path\":\"src/lib.rs\",\"offset\":10,\"limit\":42}}",
            "0,".repeat(20_000) + "0"
        );
        pdx.tool_calls.push(PdxToolCall {
            call_id: "c-huge".into(),
            name: Some("read".into()),
            arguments: Some(huge_nums),
            turn: Some(2),
            call_seq: Some(10),
            result_seq: Some(11),
            is_error: Some(false),
            started_at: Some(200),
            ended_at: Some(250),
            duration_ms: Some(50),
            output_size: Some(1234),
        });
        let long_user_text = format!("{}🎉{}", "a".repeat(199), "b".repeat(500));
        pdx.turns.push(PdxTurn {
            idx: 2,
            start_seq: 9,
            end_seq: 12,
            user_text: long_user_text.clone(),
            user_text_spill: None,
            at: Some(1_700_000_000_900),
            duration_ms: 99,
            model_calls: 1,
            tool_calls: 2,
            tool_errors: 0,
            tokens: [1, 2, 3, 4],
            recorded_cost: 0.125,
            final_text: Some("long final answer".repeat(50)),
            final_text_spill: None,
            start_custom_type: Some("custom_start".into()),
        });
        pdx.spokesman_rewrites.push(PdxSpokesmanRewrite {
            seq: 12,
            target_entry_id: "e10".into(),
            original_text: String::new(),
            rewritten_text: String::new(),
            original_model: Some("m1".into()),
            spokesman_model: None,
        });
        pdx.spokesman_rewrites.push(PdxSpokesmanRewrite {
            seq: 13,
            target_entry_id: "e11".into(),
            original_text: "orig".into(),
            rewritten_text: "   \n\t  ".into(),
            original_model: None,
            spokesman_model: Some("m2".into()),
        });

        let pool = SlabPool::new(1);
        let objs = MemoryObjects::default();
        let writer = BufferedObjectWriter::new("stream.pdx", &pool);
        let noop_sink = |_: &str, _: &str| -> CoreResult<()> { Ok(()) };
        let written = encode_pdx_streaming::<_, CoreError, _>(
            &z,
            pdx.clone(),
            writer,
            &objs,
            &noop_sink,
        )
        .await
        .unwrap();

        let stored = objs.get_all("stream.pdx").await.unwrap();
        assert_eq!(stored.len() as u64, written);
        assert_eq!(decode_pdx(&z, &stored).unwrap(), pdx);

        let header = decode_pdx_header(&stored).unwrap();

        // 1. Streaming ToolCalls: Full round-trip AND DropAndSummarize (zero-DOM summary parity).
        let mut full_tcs = Vec::new();
        read_pdx_tool_calls_streaming(
            &z,
            &objs,
            "stream.pdx",
            &header,
            ToolArgsMode::KeepInline { max_bytes: None },
            |_| false,
            |item| {
                assert!(!item.arguments_dropped);
                full_tcs.push(item.tool_call);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(full_tcs, pdx.tool_calls);

        let mut dropped_tcs = Vec::new();
        read_pdx_tool_calls_streaming(
            &z,
            &objs,
            "stream.pdx",
            &header,
            ToolArgsMode::DropAndSummarize,
            |_| true,
            |item| {
                dropped_tcs.push(item);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(dropped_tcs.len(), 2);
        assert!(dropped_tcs[0].arguments_dropped);
        assert_eq!(dropped_tcs[0].tool_call.arguments, None);
        assert_eq!(dropped_tcs[0].summary_160.as_deref(), Some("ls"));
        assert!(dropped_tcs[1].arguments_dropped);
        assert_eq!(dropped_tcs[1].tool_call.arguments, None);
        assert_eq!(dropped_tcs[1].summary_160.as_deref(), Some("src/lib.rs:10-42"));
        assert_eq!(dropped_tcs[1].tool_call.output_size, Some(1234));

        // 2. Streaming Turns: Full round-trip AND Bounded (200 chars, drop_final_text, was_truncated_in_decode).
        let mut full_turns = Vec::new();
        read_pdx_turns_streaming(
            &z,
            &objs,
            "stream.pdx",
            &header,
            |_, _, _| TurnDecodeAction::Full,
            |t| {
                assert!(!t.was_truncated_in_decode);
                full_turns.push(t.turn);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(full_turns, pdx.turns);

        let mut bounded_turns = Vec::new();
        read_pdx_turns_streaming(
            &z,
            &objs,
            "stream.pdx",
            &header,
            |_, _, _| TurnDecodeAction::Bounded {
                max_user_text_chars: Some(200),
                drop_final_text: true,
            },
            |t| {
                bounded_turns.push(t);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(bounded_turns.len(), 2);
        assert!(!bounded_turns[0].was_truncated_in_decode);
        assert_eq!(bounded_turns[0].turn.user_text, "hello");
        assert!(bounded_turns[1].was_truncated_in_decode);
        assert!(bounded_turns[1].final_text_dropped_in_decode);
        assert_eq!(bounded_turns[1].turn.user_text.chars().count(), 200);
        assert!(bounded_turns[1].turn.user_text.ends_with('🎉'));
        assert_eq!(bounded_turns[1].turn.final_text, None);
        assert_eq!(
            bounded_turns[1].turn.start_custom_type.as_deref(),
            Some("custom_start")
        );

        // Windowed skip on Turns.
        let mut only_turn_2 = Vec::new();
        read_pdx_turns_streaming(
            &z,
            &objs,
            "stream.pdx",
            &header,
            |idx, _, _| {
                if idx == 2 {
                    TurnDecodeAction::Full
                } else {
                    TurnDecodeAction::Skip
                }
            },
            |t| {
                only_turn_2.push(t.turn);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(only_turn_2, vec![pdx.turns[1].clone()]);

        // 3. Streaming SpokesmanRewrites: Full round-trip AND MetadataOnly sentinel/whitespace tracking.
        let mut full_rewrites = Vec::new();
        read_pdx_spokesman_rewrites_streaming(
            &z,
            &objs,
            "stream.pdx",
            &header,
            |_, _| RewriteDecodeAction::Full,
            |r| {
                full_rewrites.push(r.rewrite);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(full_rewrites, pdx.spokesman_rewrites);

        let mut meta_rewrites = Vec::new();
        read_pdx_spokesman_rewrites_streaming(
            &z,
            &objs,
            "stream.pdx",
            &header,
            |_, _| RewriteDecodeAction::MetadataOnly,
            |r| {
                meta_rewrites.push(r);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(meta_rewrites.len(), 3);
        assert!(!meta_rewrites[0].is_empty_sentinel);
        assert!(meta_rewrites[0].has_non_whitespace_rewritten);
        assert!(meta_rewrites[0].text_dropped_in_decode);
        assert!(meta_rewrites[1].is_empty_sentinel);
        assert!(!meta_rewrites[1].has_non_whitespace_rewritten);
        assert!(!meta_rewrites[2].is_empty_sentinel);
        assert!(!meta_rewrites[2].has_non_whitespace_rewritten);
    }
}
