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

    fn write_bool(&mut self, v: bool) {
        self.write_u8(u8::from(v));
    }

    fn write_u32(&mut self, v: u32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }

    fn write_u64(&mut self, v: u64) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }

    fn write_i64(&mut self, v: i64) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }

    fn write_f64(&mut self, v: f64) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }

    fn write_str(&mut self, s: &str) -> CoreResult<()> {
        let len = u32::try_from(s.len())
            .map_err(|_| CoreError::PayloadTooLarge("pdx string exceeds u32".to_owned()))?;
        self.write_u32(len);
        self.0.extend_from_slice(s.as_bytes());
        Ok(())
    }

    fn write_opt_str(&mut self, s: Option<&str>) -> CoreResult<()> {
        match s {
            Some(v) => {
                self.write_u8(1);
                self.write_str(v)?;
            }
            None => self.write_u8(0),
        }
        Ok(())
    }

    fn write_opt_u32(&mut self, v: Option<u32>) {
        match v {
            Some(n) => {
                self.write_u8(1);
                self.write_u32(n);
            }
            None => self.write_u8(0),
        }
    }

    fn write_opt_i64(&mut self, v: Option<i64>) {
        match v {
            Some(n) => {
                self.write_u8(1);
                self.write_i64(n);
            }
            None => self.write_u8(0),
        }
    }

    fn write_opt_f64(&mut self, v: Option<f64>) {
        match v {
            Some(n) => {
                self.write_u8(1);
                self.write_f64(n);
            }
            None => self.write_u8(0),
        }
    }

    fn write_opt_bool(&mut self, v: Option<bool>) {
        match v {
            Some(b) => {
                self.write_u8(1);
                self.write_bool(b);
            }
            None => self.write_u8(0),
        }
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

    fn read_u8(&mut self) -> CoreResult<u8> {
        Ok(self.take(1)?[0])
    }

    fn read_bool(&mut self) -> CoreResult<bool> {
        match self.read_u8()? {
            0 => Ok(false),
            1 => Ok(true),
            other => Err(CoreError::BadRequest(format!("invalid bool tag {other}"))),
        }
    }

    fn read_u32(&mut self) -> CoreResult<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }

    fn read_len(&mut self) -> CoreResult<usize> {
        let n = self.read_u32()?;
        usize::try_from(n).map_err(|_| CoreError::BadRequest("pdx len exceeds usize".to_owned()))
    }

    fn read_u64(&mut self) -> CoreResult<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }

    fn read_i64(&mut self) -> CoreResult<i64> {
        Ok(i64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }

    fn read_f64(&mut self) -> CoreResult<f64> {
        Ok(f64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }

    fn read_str(&mut self) -> CoreResult<String> {
        let len = self.read_len()?;
        let bytes = self.take(len)?;
        std::str::from_utf8(bytes)
            .map(str::to_owned)
            .map_err(|e| CoreError::BadRequest(format!("invalid utf8 in pdx: {e}")))
    }

    fn read_opt<T>(&mut self, mut f: impl FnMut(&mut Self) -> CoreResult<T>) -> CoreResult<Option<T>> {
        match self.read_u8()? {
            0 => Ok(None),
            1 => Ok(Some(f(self)?)),
            other => Err(CoreError::BadRequest(format!("invalid option tag {other}"))),
        }
    }
}

fn write_spill_ref(w: &mut BinWriter, s: Option<PdxSpillRef>) {
    match s {
        Some(spill) => {
            w.write_u8(1);
            w.write_u32(spill.seq);
            w.write_u64(spill.offset);
            w.write_u32(spill.len);
        }
        None => w.write_u8(0),
    }
}

fn read_spill_ref(r: &mut BinReader<'_>) -> CoreResult<Option<PdxSpillRef>> {
    r.read_opt(|r| {
        Ok(PdxSpillRef {
            seq: r.read_u32()?,
            offset: r.read_u64()?,
            len: r.read_u32()?,
        })
    })
}

fn write_turn(w: &mut BinWriter, t: &PdxTurn) -> CoreResult<()> {
    w.write_u32(t.idx);
    w.write_u32(t.start_seq);
    w.write_u32(t.end_seq);
    w.write_str(&t.user_text)?;
    write_spill_ref(w, t.user_text_spill);
    w.write_opt_i64(t.at);
    w.write_i64(t.duration_ms);
    w.write_u32(t.model_calls);
    w.write_u32(t.tool_calls);
    w.write_u32(t.tool_errors);
    for tok in t.tokens {
        w.write_i64(tok);
    }
    w.write_f64(t.recorded_cost);
    w.write_opt_str(t.final_text.as_deref())?;
    write_spill_ref(w, t.final_text_spill);
    w.write_opt_str(t.start_custom_type.as_deref())?;
    Ok(())
}

fn read_turn(r: &mut BinReader<'_>) -> CoreResult<PdxTurn> {
    let idx = r.read_u32()?;
    let start_seq = r.read_u32()?;
    let end_seq = r.read_u32()?;
    let user_text = r.read_str()?;
    let user_text_spill = read_spill_ref(r)?;
    let at = r.read_opt(BinReader::read_i64)?;
    let duration_ms = r.read_i64()?;
    let model_calls = r.read_u32()?;
    let tool_calls = r.read_u32()?;
    let tool_errors = r.read_u32()?;
    let tokens = [r.read_i64()?, r.read_i64()?, r.read_i64()?, r.read_i64()?];
    let recorded_cost = r.read_f64()?;
    let final_text = r.read_opt(BinReader::read_str)?;
    let final_text_spill = read_spill_ref(r)?;
    let start_custom_type = r.read_opt(BinReader::read_str)?;
    Ok(PdxTurn {
        idx,
        start_seq,
        end_seq,
        user_text,
        user_text_spill,
        at,
        duration_ms,
        model_calls,
        tool_calls,
        tool_errors,
        tokens,
        recorded_cost,
        final_text,
        final_text_spill,
        start_custom_type,
    })
}

pub fn encode_section_payload(section: &PdxSection) -> CoreResult<Vec<u8>> {
    let mut w = BinWriter::new();
    match section {
        PdxSection::Entries(items) => {
            w.write_vec_len(items.len())?;
            for e in items {
                w.write_u32(e.seq);
                w.write_u64(e.offset);
                w.write_opt_str(e.entry_id.as_deref())?;
                w.write_opt_str(e.parent_id.as_deref())?;
                w.write_str(&e.entry_type)?;
                w.write_opt_str(e.role.as_deref())?;
                w.write_opt_str(e.custom_type.as_deref())?;
                w.write_opt_i64(e.ts);
                w.write_vec_len(e.tool_call_ids.len())?;
                for id in &e.tool_call_ids {
                    w.write_str(id)?;
                }
                w.write_opt_u32(e.turn);
            }
        }
        PdxSection::Turns(items) => {
            w.write_vec_len(items.len())?;
            for t in items {
                write_turn(&mut w, t)?;
            }
        }
        PdxSection::ModelCalls(items) => {
            w.write_vec_len(items.len())?;
            for m in items {
                w.write_u32(m.seq);
                w.write_opt_str(m.entry_id.as_deref())?;
                w.write_opt_u32(m.turn);
                w.write_opt_i64(m.ts);
                w.write_opt_i64(m.at);
                w.write_opt_str(m.provider.as_deref())?;
                w.write_opt_str(m.model.as_deref())?;
                w.write_opt_str(m.api.as_deref())?;
                w.write_opt_str(m.stop_reason.as_deref())?;
                for tok in m.tokens {
                    w.write_i64(tok);
                }
                w.write_i64(m.total_tokens);
                w.write_f64(m.recorded_cost);
                w.write_u8(m.pricing_state);
                w.write_opt_str(m.response_id.as_deref())?;
                w.write_opt_str(m.error_message.as_deref())?;
                w.write_opt_str(m.request_id.as_deref())?;
                w.write_opt_str(m.timing.as_deref())?;
            }
        }
        PdxSection::ToolCalls(items) => {
            w.write_vec_len(items.len())?;
            for tc in items {
                w.write_str(&tc.call_id)?;
                w.write_opt_str(tc.name.as_deref())?;
                w.write_opt_str(tc.arguments.as_deref())?;
                w.write_opt_u32(tc.turn);
                w.write_opt_u32(tc.call_seq);
                w.write_opt_u32(tc.result_seq);
                w.write_opt_bool(tc.is_error);
                w.write_opt_i64(tc.started_at);
                w.write_opt_i64(tc.ended_at);
                w.write_opt_i64(tc.duration_ms);
                w.write_opt_i64(tc.output_size);
            }
        }
        PdxSection::UsageEvents(items) => {
            w.write_vec_len(items.len())?;
            for u in items {
                w.write_u32(u.seq);
                w.write_opt_i64(u.at);
                w.write_i64(u.requests);
                for tok in u.tokens {
                    w.write_i64(tok);
                }
                w.write_f64(u.recorded_cost);
                w.write_u8(u.pricing_state);
            }
        }
        PdxSection::HerderEvents(items) => {
            w.write_vec_len(items.len())?;
            for h in items {
                w.write_u32(h.seq);
                w.write_u64(h.offset);
                w.write_opt_str(h.t.as_deref())?;
                w.write_opt_i64(h.at);
            }
        }
        PdxSection::SpokesmanRewrites(items) => {
            w.write_vec_len(items.len())?;
            for s in items {
                w.write_u32(s.seq);
                w.write_str(&s.target_entry_id)?;
                w.write_str(&s.original_text)?;
                w.write_str(&s.rewritten_text)?;
                w.write_opt_str(s.original_model.as_deref())?;
                w.write_opt_str(s.spokesman_model.as_deref())?;
            }
        }
        PdxSection::ContextSnapshots(items) => {
            w.write_vec_len(items.len())?;
            for c in items {
                w.write_u32(c.seq);
                w.write_u64(c.offset);
                w.write_str(&c.hash)?;
            }
        }
        PdxSection::OwnerTraceSummaries(sum) => {
            w.write_vec_len(sum.assistant_facts.len())?;
            for a in &sum.assistant_facts {
                w.write_u32(a.seq);
                w.write_opt_str(a.summary_160.as_deref())?;
                w.write_bool(a.thinking);
                w.write_opt_f64(a.duration_ms);
            }
            w.write_vec_len(sum.compaction_tokens.len())?;
            for c in &sum.compaction_tokens {
                w.write_u32(c.seq);
                w.write_opt_i64(c.tokens_before);
            }
            w.write_vec_len(sum.tool_summaries.len())?;
            for t in &sum.tool_summaries {
                w.write_str(&t.call_id)?;
                w.write_str(&t.summary_160)?;
            }
        }
        PdxSection::FoldCheckpoint(cp) => match cp {
            PdxFoldCheckpoint::Session(s) => {
                w.write_u8(0);
                w.write_str(&s.session_id)?;
                w.write_str(&s.device)?;
                w.write_opt_str(s.project.as_deref())?;
                w.write_opt_str(s.cwd.as_deref())?;
                w.write_opt_str(s.name.as_deref())?;
                w.write_opt_str(s.title.as_deref())?;
                w.write_opt_str(s.first_prompt.as_deref())?;
                w.write_opt_i64(s.version);
                w.write_opt_str(s.header_parent.as_deref())?;
                w.write_opt_i64(s.started_at);
                w.write_i64(s.last_at);
                w.write_u32(s.entry_count);
                w.write_u32(s.turn_count);
                w.write_vec_len(s.models.len())?;
                for m in &s.models {
                    w.write_str(m)?;
                }
                for tok in s.tokens {
                    w.write_i64(tok);
                }
                w.write_f64(s.recorded_cost);
                w.write_opt_str(s.parent_session_id.as_deref())?;
                w.write_opt_str(s.link.as_deref())?;
                w.write_u32(s.child_count);
                w.write_opt_str(s.herder_run_id.as_deref())?;
                w.write_opt_str(s.repository.as_deref())?;
                match &s.open_turn {
                    Some(t) => {
                        w.write_u8(1);
                        write_turn(&mut w, t)?;
                    }
                    None => w.write_u8(0),
                }
                w.write_bool(s.run_in_progress);
                w.write_bool(s.run_progress.turn_start_is_user);
                w.write_bool(s.run_progress.has_model_call);
                w.write_opt_str(s.run_progress.last_stop_reason.as_deref())?;
                w.write_bool(s.run_progress.last_has_tool_calls);
                w.write_bool(s.run_progress.recovery_after_last_call);
                match &s.last_llm_timing {
                    Some(l) => {
                        w.write_u8(1);
                        w.write_u32(l.seq);
                        w.write_opt_str(l.entry_id.as_deref())?;
                        w.write_opt_i64(l.at);
                        w.write_opt_i64(l.ts);
                        w.write_opt_str(l.model.as_deref())?;
                        w.write_i64(l.output);
                        w.write_u8(l.outcome);
                        w.write_opt_f64(l.applied_ttft_ms);
                        w.write_f64(l.applied_rate_output);
                        w.write_f64(l.applied_rate_elapsed);
                        w.write_i64(l.applied_rate_calls);
                    }
                    None => w.write_u8(0),
                }
                w.write_str(&s.kind)?;
                w.write_opt_str(s.project_key.as_deref())?;
                w.write_bool(s.is_child_link);
                w.write_opt_str(s.entry_kind.as_deref())?;
            }
            PdxFoldCheckpoint::Herder(h) => {
                w.write_u8(1);
                w.write_str(&h.run_id)?;
                w.write_str(&h.device)?;
                w.write_opt_str(h.repo.as_deref())?;
                w.write_opt_str(h.repo_path.as_deref())?;
                w.write_opt_str(h.title.as_deref())?;
                w.write_opt_str(h.base.as_deref())?;
                w.write_opt_str(h.session_id.as_deref())?;
                w.write_str(&h.status)?;
                w.write_opt_str(h.verdict.as_deref())?;
                w.write_opt_str(h.goal_sha256.as_deref())?;
                w.write_opt_str(h.plan_sha256.as_deref())?;
                w.write_bool(h.goal_approved);
                w.write_bool(h.delivered);
                w.write_opt_str(h.finished_status.as_deref())?;
                w.write_opt_i64(h.started_at);
                w.write_i64(h.last_at);
                w.write_u32(h.event_count);
                w.write_u32(h.step_count);
                w.write_vec_len(h.open_steps.len())?;
                for st in &h.open_steps {
                    w.write_str(&st.key)?;
                    w.write_opt_str(st.id.as_deref())?;
                    w.write_opt_str(st.task.as_deref())?;
                    w.write_opt_str(st.role.as_deref())?;
                    w.write_opt_str(st.label.as_deref())?;
                    w.write_opt_str(st.phase.as_deref())?;
                    w.write_str(&st.status)?;
                    w.write_i64(st.attempts);
                    w.write_opt_i64(st.launch);
                    w.write_opt_str(st.session_id.as_deref())?;
                    w.write_opt_str(st.session_file.as_deref())?;
                    w.write_opt_str(st.commit_sha.as_deref())?;
                    w.write_opt_str(st.error.as_deref())?;
                    w.write_opt_i64(st.started_at);
                    w.write_opt_i64(st.ended_at);
                    w.write_u32(st.first_seq);
                }
                w.write_opt_str(h.project_key.as_deref())?;
            }
        },
    }
    Ok(w.0)
}

pub fn decode_section_payload(tag: SectionTag, raw: &[u8]) -> CoreResult<PdxSection> {
    let mut r = BinReader::new(raw);
    let out = match tag {
        SectionTag::Entries => {
            let n = r.read_len()?;
            let mut items = Vec::with_capacity(n.min(r.remaining()));
            for _ in 0..n {
                let seq = r.read_u32()?;
                let offset = r.read_u64()?;
                let entry_id = r.read_opt(BinReader::read_str)?;
                let parent_id = r.read_opt(BinReader::read_str)?;
                let entry_type = r.read_str()?;
                let role = r.read_opt(BinReader::read_str)?;
                let custom_type = r.read_opt(BinReader::read_str)?;
                let ts = r.read_opt(BinReader::read_i64)?;
                let tc_len = r.read_len()?;
                let mut tool_call_ids = Vec::with_capacity(tc_len.min(r.remaining()));
                for _ in 0..tc_len {
                    tool_call_ids.push(r.read_str()?);
                }
                let turn = r.read_opt(BinReader::read_u32)?;
                items.push(PdxEntryMeta {
                    seq,
                    offset,
                    entry_id,
                    parent_id,
                    entry_type,
                    role,
                    custom_type,
                    ts,
                    tool_call_ids,
                    turn,
                });
            }
            PdxSection::Entries(items)
        }
        SectionTag::Turns => {
            let n = r.read_len()?;
            let mut items = Vec::with_capacity(n.min(r.remaining()));
            for _ in 0..n {
                items.push(read_turn(&mut r)?);
            }
            PdxSection::Turns(items)
        }
        SectionTag::ModelCalls => {
            let n = r.read_len()?;
            let mut items = Vec::with_capacity(n.min(r.remaining()));
            for _ in 0..n {
                items.push(PdxModelCall {
                    seq: r.read_u32()?,
                    entry_id: r.read_opt(BinReader::read_str)?,
                    turn: r.read_opt(BinReader::read_u32)?,
                    ts: r.read_opt(BinReader::read_i64)?,
                    at: r.read_opt(BinReader::read_i64)?,
                    provider: r.read_opt(BinReader::read_str)?,
                    model: r.read_opt(BinReader::read_str)?,
                    api: r.read_opt(BinReader::read_str)?,
                    stop_reason: r.read_opt(BinReader::read_str)?,
                    tokens: [r.read_i64()?, r.read_i64()?, r.read_i64()?, r.read_i64()?],
                    total_tokens: r.read_i64()?,
                    recorded_cost: r.read_f64()?,
                    pricing_state: r.read_u8()?,
                    response_id: r.read_opt(BinReader::read_str)?,
                    error_message: r.read_opt(BinReader::read_str)?,
                    request_id: r.read_opt(BinReader::read_str)?,
                    timing: r.read_opt(BinReader::read_str)?,
                });
            }
            PdxSection::ModelCalls(items)
        }
        SectionTag::ToolCalls => {
            let n = r.read_len()?;
            let mut items = Vec::with_capacity(n.min(r.remaining()));
            for _ in 0..n {
                items.push(PdxToolCall {
                    call_id: r.read_str()?,
                    name: r.read_opt(BinReader::read_str)?,
                    arguments: r.read_opt(BinReader::read_str)?,
                    turn: r.read_opt(BinReader::read_u32)?,
                    call_seq: r.read_opt(BinReader::read_u32)?,
                    result_seq: r.read_opt(BinReader::read_u32)?,
                    is_error: r.read_opt(BinReader::read_bool)?,
                    started_at: r.read_opt(BinReader::read_i64)?,
                    ended_at: r.read_opt(BinReader::read_i64)?,
                    duration_ms: r.read_opt(BinReader::read_i64)?,
                    output_size: r.read_opt(BinReader::read_i64)?,
                });
            }
            PdxSection::ToolCalls(items)
        }
        SectionTag::UsageEvents => {
            let n = r.read_len()?;
            let mut items = Vec::with_capacity(n.min(r.remaining()));
            for _ in 0..n {
                items.push(PdxUsageEvent {
                    seq: r.read_u32()?,
                    at: r.read_opt(BinReader::read_i64)?,
                    requests: r.read_i64()?,
                    tokens: [r.read_i64()?, r.read_i64()?, r.read_i64()?, r.read_i64()?],
                    recorded_cost: r.read_f64()?,
                    pricing_state: r.read_u8()?,
                });
            }
            PdxSection::UsageEvents(items)
        }
        SectionTag::HerderEvents => {
            let n = r.read_len()?;
            let mut items = Vec::with_capacity(n.min(r.remaining()));
            for _ in 0..n {
                items.push(PdxHerderEvent {
                    seq: r.read_u32()?,
                    offset: r.read_u64()?,
                    t: r.read_opt(BinReader::read_str)?,
                    at: r.read_opt(BinReader::read_i64)?,
                });
            }
            PdxSection::HerderEvents(items)
        }
        SectionTag::SpokesmanRewrites => {
            let n = r.read_len()?;
            let mut items = Vec::with_capacity(n.min(r.remaining()));
            for _ in 0..n {
                items.push(PdxSpokesmanRewrite {
                    seq: r.read_u32()?,
                    target_entry_id: r.read_str()?,
                    original_text: r.read_str()?,
                    rewritten_text: r.read_str()?,
                    original_model: r.read_opt(BinReader::read_str)?,
                    spokesman_model: r.read_opt(BinReader::read_str)?,
                });
            }
            PdxSection::SpokesmanRewrites(items)
        }
        SectionTag::ContextSnapshots => {
            let n = r.read_len()?;
            let mut items = Vec::with_capacity(n.min(r.remaining()));
            for _ in 0..n {
                items.push(PdxContextSnapshotPtr {
                    seq: r.read_u32()?,
                    offset: r.read_u64()?,
                    hash: r.read_str()?,
                });
            }
            PdxSection::ContextSnapshots(items)
        }
        SectionTag::OwnerTraceSummaries => {
            let af_n = r.read_len()?;
            let mut assistant_facts = Vec::with_capacity(af_n.min(r.remaining()));
            for _ in 0..af_n {
                assistant_facts.push(PdxAssistantFact {
                    seq: r.read_u32()?,
                    summary_160: r.read_opt(BinReader::read_str)?,
                    thinking: r.read_bool()?,
                    duration_ms: r.read_opt(BinReader::read_f64)?,
                });
            }
            let ct_n = r.read_len()?;
            let mut compaction_tokens = Vec::with_capacity(ct_n.min(r.remaining()));
            for _ in 0..ct_n {
                compaction_tokens.push(PdxCompactionTokens {
                    seq: r.read_u32()?,
                    tokens_before: r.read_opt(BinReader::read_i64)?,
                });
            }
            let ts_n = r.read_len()?;
            let mut tool_summaries = Vec::with_capacity(ts_n.min(r.remaining()));
            for _ in 0..ts_n {
                tool_summaries.push(PdxToolSummary {
                    call_id: r.read_str()?,
                    summary_160: r.read_str()?,
                });
            }
            PdxSection::OwnerTraceSummaries(PdxOwnerTraceSummaries {
                assistant_facts,
                compaction_tokens,
                tool_summaries,
            })
        }
        SectionTag::FoldCheckpoint => {
            let kind = r.read_u8()?;
            let cp = match kind {
                0 => {
                    let session_id = r.read_str()?;
                    let device = r.read_str()?;
                    let project = r.read_opt(BinReader::read_str)?;
                    let cwd = r.read_opt(BinReader::read_str)?;
                    let name = r.read_opt(BinReader::read_str)?;
                    let title = r.read_opt(BinReader::read_str)?;
                    let first_prompt = r.read_opt(BinReader::read_str)?;
                    let version = r.read_opt(BinReader::read_i64)?;
                    let header_parent = r.read_opt(BinReader::read_str)?;
                    let started_at = r.read_opt(BinReader::read_i64)?;
                    let last_at = r.read_i64()?;
                    let entry_count = r.read_u32()?;
                    let turn_count = r.read_u32()?;
                    let m_n = r.read_len()?;
                    let mut models = Vec::with_capacity(m_n.min(r.remaining()));
                    for _ in 0..m_n {
                        models.push(r.read_str()?);
                    }
                    let tokens = [r.read_i64()?, r.read_i64()?, r.read_i64()?, r.read_i64()?];
                    let recorded_cost = r.read_f64()?;
                    let parent_session_id = r.read_opt(BinReader::read_str)?;
                    let link = r.read_opt(BinReader::read_str)?;
                    let child_count = r.read_u32()?;
                    let herder_run_id = r.read_opt(BinReader::read_str)?;
                    let repository = r.read_opt(BinReader::read_str)?;
                    let open_turn = r.read_opt(read_turn)?;
                    let run_in_progress = r.read_bool()?;
                    let run_progress = RunProgressState {
                        turn_start_is_user: r.read_bool()?,
                        has_model_call: r.read_bool()?,
                        last_stop_reason: r.read_opt(BinReader::read_str)?,
                        last_has_tool_calls: r.read_bool()?,
                        recovery_after_last_call: r.read_bool()?,
                    };
                    let last_llm_timing = r.read_opt(|r| {
                        Ok(LastLlmTiming {
                            seq: r.read_u32()?,
                            entry_id: r.read_opt(BinReader::read_str)?,
                            at: r.read_opt(BinReader::read_i64)?,
                            ts: r.read_opt(BinReader::read_i64)?,
                            model: r.read_opt(BinReader::read_str)?,
                            output: r.read_i64()?,
                            outcome: r.read_u8()?,
                            applied_ttft_ms: r.read_opt(BinReader::read_f64)?,
                            applied_rate_output: r.read_f64()?,
                            applied_rate_elapsed: r.read_f64()?,
                            applied_rate_calls: r.read_i64()?,
                        })
                    })?;
                    let (kind, project_key, is_child_link, entry_kind) = if r.remaining() > 0 {
                        (
                            r.read_str()?,
                            r.read_opt(BinReader::read_str)?,
                            r.read_bool()?,
                            r.read_opt(BinReader::read_str)?,
                        )
                    } else {
                        ("agent".to_owned(), None, link.is_some(), None)
                    };
                    PdxFoldCheckpoint::Session(SessionFoldCheckpoint {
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
                1 => {
                    let run_id = r.read_str()?;
                    let device = r.read_str()?;
                    let repo = r.read_opt(BinReader::read_str)?;
                    let repo_path = r.read_opt(BinReader::read_str)?;
                    let title = r.read_opt(BinReader::read_str)?;
                    let base = r.read_opt(BinReader::read_str)?;
                    let session_id = r.read_opt(BinReader::read_str)?;
                    let status = r.read_str()?;
                    let verdict = r.read_opt(BinReader::read_str)?;
                    let goal_sha256 = r.read_opt(BinReader::read_str)?;
                    let plan_sha256 = r.read_opt(BinReader::read_str)?;
                    let goal_approved = r.read_bool()?;
                    let delivered = r.read_bool()?;
                    let finished_status = r.read_opt(BinReader::read_str)?;
                    let started_at = r.read_opt(BinReader::read_i64)?;
                    let last_at = r.read_i64()?;
                    let event_count = r.read_u32()?;
                    let step_count = r.read_u32()?;
                    let s_n = r.read_len()?;
                    let mut open_steps = Vec::with_capacity(s_n.min(r.remaining()));
                    for _ in 0..s_n {
                        open_steps.push(HerderStepCheckpoint {
                            key: r.read_str()?,
                            id: r.read_opt(BinReader::read_str)?,
                            task: r.read_opt(BinReader::read_str)?,
                            role: r.read_opt(BinReader::read_str)?,
                            label: r.read_opt(BinReader::read_str)?,
                            phase: r.read_opt(BinReader::read_str)?,
                            status: r.read_str()?,
                            attempts: r.read_i64()?,
                            launch: r.read_opt(BinReader::read_i64)?,
                            session_id: r.read_opt(BinReader::read_str)?,
                            session_file: r.read_opt(BinReader::read_str)?,
                            commit_sha: r.read_opt(BinReader::read_str)?,
                            error: r.read_opt(BinReader::read_str)?,
                            started_at: r.read_opt(BinReader::read_i64)?,
                            ended_at: r.read_opt(BinReader::read_i64)?,
                            first_seq: r.read_u32()?,
                        });
                    }
                    let project_key = if r.remaining() > 0 {
                        r.read_opt(BinReader::read_str)?
                    } else {
                        None
                    };
                    PdxFoldCheckpoint::Herder(HerderFoldCheckpoint {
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
                other => {
                    return Err(CoreError::BadRequest(format!(
                        "unknown fold checkpoint kind {other}"
                    )));
                }
            };
            PdxSection::FoldCheckpoint(cp)
        }
    };
    r.finish()?;
    Ok(out)
}

pub fn encode_pdx(codec: &dyn ZstdCodec, pdx: &PdxFile) -> CoreResult<Vec<u8>> {
    let sections = [
        (SectionTag::Entries, PdxSection::Entries(pdx.entries.clone())),
        (SectionTag::Turns, PdxSection::Turns(pdx.turns.clone())),
        (SectionTag::ModelCalls, PdxSection::ModelCalls(pdx.model_calls.clone())),
        (SectionTag::ToolCalls, PdxSection::ToolCalls(pdx.tool_calls.clone())),
        (SectionTag::UsageEvents, PdxSection::UsageEvents(pdx.usage_events.clone())),
        (SectionTag::HerderEvents, PdxSection::HerderEvents(pdx.herder_events.clone())),
        (
            SectionTag::SpokesmanRewrites,
            PdxSection::SpokesmanRewrites(pdx.spokesman_rewrites.clone()),
        ),
        (
            SectionTag::ContextSnapshots,
            PdxSection::ContextSnapshots(pdx.context_snapshots.clone()),
        ),
        (
            SectionTag::OwnerTraceSummaries,
            PdxSection::OwnerTraceSummaries(pdx.owner_trace_summaries.clone()),
        ),
        (
            SectionTag::FoldCheckpoint,
            PdxSection::FoldCheckpoint(pdx.fold_checkpoint.clone()),
        ),
    ];

    let section_count = sections.len() as u16;
    let payload_start = PdxHeader::dir_end_offset(section_count) as u64;
    let mut cur_off = payload_start;
    let mut dir = Vec::with_capacity(sections.len());
    let mut blobs = Vec::with_capacity(sections.len());

    for (tag, sec) in &sections {
        let raw = encode_section_payload(sec)?;
        let raw_len = u32::try_from(raw.len())
            .map_err(|_| CoreError::PayloadTooLarge("pdx raw section exceeds u32".to_owned()))?;
        let comp = codec.compress(&raw, PDX_ZSTD_LEVEL)?;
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

pub fn decode_pdx_section_from_bytes(
    codec: &dyn ZstdCodec,
    header: &PdxHeader,
    tag: SectionTag,
    pdx_bytes: &[u8],
) -> CoreResult<Option<PdxSection>> {
    let Some(entry) = header.section(tag) else {
        return Ok(None);
    };
    let start = usize::try_from(entry.comp_off)
        .map_err(|_| CoreError::BadRequest("pdx comp_off overflow".to_owned()))?;
    let comp_len = usize::try_from(entry.comp_len)
        .map_err(|_| CoreError::BadRequest("pdx comp_len overflow".to_owned()))?;
    let end = start
        .checked_add(comp_len)
        .ok_or_else(|| CoreError::BadRequest("pdx section end overflow".to_owned()))?;
    if end > pdx_bytes.len() {
        return Err(CoreError::BadRequest(
            "pdx object truncated before section end".to_owned(),
        ));
    }
    Ok(Some(decode_pdx_section_slice(
        codec,
        entry,
        &pdx_bytes[start..end],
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
    encode_section_payload(&PdxSection::FoldCheckpoint(cp.clone()))
}

pub fn decode_fold_checkpoint(raw: &[u8]) -> CoreResult<PdxFoldCheckpoint> {
    match decode_section_payload(SectionTag::FoldCheckpoint, raw)? {
        PdxSection::FoldCheckpoint(cp) => Ok(cp),
        _ => unreachable!(),
    }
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
        let start = usize::try_from(dir_entry.comp_off)
            .map_err(|_| CoreError::BadRequest("pdx comp_off overflow".to_owned()))?;
        let comp_len = usize::try_from(dir_entry.comp_len)
            .map_err(|_| CoreError::BadRequest("pdx comp_len overflow".to_owned()))?;
        let end = start
            .checked_add(comp_len)
            .ok_or_else(|| CoreError::BadRequest("pdx section end overflow".to_owned()))?;
        if end > bytes.len() {
            return Err(CoreError::BadRequest("pdx section out of bounds".to_owned()));
        }
        match decode_pdx_section_slice(codec, dir_entry, &bytes[start..end])? {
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
