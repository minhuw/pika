use anyhow::{Result, bail};

use crate::catalog::{
    SETTING_TOMBSTONE_GEN, assert_row_bound, bump_u64_setting, chunk_params, tuple_placeholders,
};
use crate::traits::{MetaTx, SqlVal, assert_bind_limit};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct DocKey {
    pub at_ms: i64,
    pub sid: u32,
    pub seq: u32,
    pub part: u16,
}

impl DocKey {
    pub const BYTE_LEN: usize = 18;

    #[inline]
    pub fn to_be_bytes(self) -> [u8; Self::BYTE_LEN] {
        let mut out = [0u8; Self::BYTE_LEN];
        let flipped_ts = (self.at_ms as u64) ^ (1u64 << 63);
        out[0..8].copy_from_slice(&flipped_ts.to_be_bytes());
        out[8..12].copy_from_slice(&self.sid.to_be_bytes());
        out[12..16].copy_from_slice(&self.seq.to_be_bytes());
        out[16..18].copy_from_slice(&self.part.to_be_bytes());
        out
    }

    #[inline]
    pub fn from_be_bytes(b: &[u8; Self::BYTE_LEN]) -> Self {
        let flipped_ts = u64::from_be_bytes(b[0..8].try_into().unwrap());
        let at_ms = (flipped_ts ^ (1u64 << 63)) as i64;
        let sid = u32::from_be_bytes(b[8..12].try_into().unwrap());
        let seq = u32::from_be_bytes(b[12..16].try_into().unwrap());
        let part = u16::from_be_bytes(b[16..18].try_into().unwrap());
        Self {
            at_ms,
            sid,
            seq,
            part,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum SearchKind {
    User = 0,
    Assistant = 1,
    ToolCall = 2,
    ToolResult = 3,
    Title = 4,
}

impl SearchKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
            Self::ToolCall => "tool-call",
            Self::ToolResult => "tool-result",
            Self::Title => "title",
        }
    }

    pub const fn cap(self) -> usize {
        match self {
            Self::ToolCall => 4 * 1024,
            Self::ToolResult => 16 * 1024,
            Self::User | Self::Assistant | Self::Title => 64 * 1024,
        }
    }

    pub fn from_u8(v: u8) -> Result<Self> {
        match v {
            0 => Ok(Self::User),
            1 => Ok(Self::Assistant),
            2 => Ok(Self::ToolCall),
            3 => Ok(Self::ToolResult),
            4 => Ok(Self::Title),
            other => bail!("invalid SearchKind {other}"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocDraft {
    pub part: u16,
    pub call_id: Option<String>,
    pub kind: SearchKind,
    pub entry_id: Option<String>,
    pub ts_ms: Option<i64>,
    pub text_xxh3: u64,
    pub scrubbed_text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchDoc {
    pub key: DocKey,
    pub rules_ver: u32,
    pub kind: SearchKind,
    pub entry_id: Option<String>,
    pub text_xxh3: u64,
    pub scrubbed_text: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Retraction {
    /// INCLUSIVE (`doc.seq <= seq`). `seq == u32::MAX` is reserved EXCLUSIVELY for `DELETE`.
    UpTo { sid: u32, seq: u32 },
    /// Fine-grained retraction for late/duplicate `nested_memory` `toolResult`.
    Doc { sid: u32, seq: u32, part: u16 },
}

pub fn add_search_docs(tx: &mut dyn MetaTx, docs: &[SearchDoc]) -> Result<()> {
    if docs.is_empty() {
        return Ok(());
    }
    // 9 bind params per row -> max 10 rows per statement (90 bind params <= MAX_BIND_PARAMS).
    for chunk in chunk_params(docs, 0, 9) {
        let sql = format!(
            "INSERT INTO search_hot (sid, seq, part, at_ms, kind, entry_id, rules_ver, text_xxh3, text) VALUES {}",
            tuple_placeholders(1, chunk.len(), 9)
        );
        let mut params = Vec::with_capacity(chunk.len() * 9);
        for d in chunk {
            let approx = d.scrubbed_text.len() + d.entry_id.as_deref().map_or(0, str::len) + 96;
            assert_row_bound("search_hot", approx)?;
            params.push(SqlVal::Int(i64::from(d.key.sid)));
            params.push(SqlVal::Int(i64::from(d.key.seq)));
            params.push(SqlVal::Int(i64::from(d.key.part)));
            params.push(SqlVal::Int(d.key.at_ms));
            params.push(SqlVal::Int(i64::from(d.kind as u8)));
            params.push(d.entry_id.clone().into());
            params.push(SqlVal::Int(i64::from(d.rules_ver)));
            params.push(SqlVal::Blob(d.text_xxh3.to_be_bytes().to_vec()));
            params.push(SqlVal::Text(d.scrubbed_text.clone()));
        }
        assert_bind_limit(&params)?;
        tx.execute(&sql, &params)?;
    }
    Ok(())
}

pub fn retract_search(tx: &mut dyn MetaTx, r: Retraction, now_ms: i64) -> Result<u64> {
    let tombstone_gen = bump_u64_setting(tx, SETTING_TOMBSTONE_GEN)?;
    let gen_i64 = i64::try_from(tombstone_gen)?;
    match r {
        Retraction::UpTo { sid, seq } => {
            tx.execute(
                "INSERT INTO index_dead_upto (sid, upto_seq, gen, at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(sid) DO UPDATE SET
                     upto_seq = MAX(index_dead_upto.upto_seq, excluded.upto_seq),
                     gen = excluded.gen,
                     at = MIN(index_dead_upto.at, excluded.at)",
                &[
                    SqlVal::Int(i64::from(sid)),
                    SqlVal::Int(i64::from(seq)),
                    SqlVal::Int(gen_i64),
                    SqlVal::Int(now_ms),
                ],
            )?;
            tx.execute(
                "DELETE FROM search_hot WHERE sid = ?1 AND seq <= ?2",
                &[SqlVal::Int(i64::from(sid)), SqlVal::Int(i64::from(seq))],
            )?;
        }
        Retraction::Doc { sid, seq, part } => {
            tx.execute(
                "INSERT INTO index_dead_doc (sid, seq, part, gen, at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(sid, seq, part) DO UPDATE SET
                     gen = excluded.gen,
                     at = MIN(index_dead_doc.at, excluded.at)",
                &[
                    SqlVal::Int(i64::from(sid)),
                    SqlVal::Int(i64::from(seq)),
                    SqlVal::Int(i64::from(part)),
                    SqlVal::Int(gen_i64),
                    SqlVal::Int(now_ms),
                ],
            )?;
            tx.execute(
                "DELETE FROM search_hot WHERE sid = ?1 AND seq = ?2 AND part = ?3",
                &[
                    SqlVal::Int(i64::from(sid)),
                    SqlVal::Int(i64::from(seq)),
                    SqlVal::Int(i64::from(part)),
                ],
            )?;
        }
    }
    Ok(tombstone_gen)
}

pub fn retract_dream_upto(
    tx: &mut dyn MetaTx,
    sid: u32,
    last_seq: u32,
    now_ms: i64,
) -> Result<u64> {
    if last_seq == u32::MAX {
        bail!("u32::MAX upto_seq is reserved exclusively for DELETE");
    }
    retract_search(tx, Retraction::UpTo { sid, seq: last_seq }, now_ms)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::init_schema;
    use crate::traits::Meta;
    use crate::traits::test_support::RusqliteMeta;
    use crate::util::xxh3_64;

    #[test]
    fn dockey_be_ordering_and_roundtrip() {
        let keys = [
            DocKey { at_ms: i64::MIN, sid: 1, seq: 0, part: 0 },
            DocKey { at_ms: -1_000, sid: 1, seq: 0, part: 0 },
            DocKey { at_ms: -1, sid: 1, seq: 0, part: 0 },
            DocKey { at_ms: 0, sid: 1, seq: 0, part: 0 },
            DocKey { at_ms: 0, sid: 1, seq: 0, part: 1 },
            DocKey { at_ms: 0, sid: 1, seq: 1, part: 0 },
            DocKey { at_ms: 0, sid: 2, seq: 0, part: 0 },
            DocKey { at_ms: 1_700_000_000_000, sid: 1, seq: 0, part: 0 },
            DocKey { at_ms: i64::MAX, sid: u32::MAX, seq: u32::MAX, part: u16::MAX },
        ];
        for (i, k) in keys.iter().enumerate() {
            let encoded = k.to_be_bytes();
            assert_eq!(DocKey::from_be_bytes(&encoded), *k);
            if i > 0 {
                let prev = keys[i - 1].to_be_bytes();
                assert!(prev < encoded, "expected {:?} < {:?}", keys[i - 1], k);
            }
        }
    }

    #[test]
    fn add_search_docs_chunks_and_retract_search_enforces_invariants() {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| {
            init_schema(tx)?;

            let mut docs = Vec::new();
            for seq in 0..25u32 {
                let text = format!("doc {seq}");
                docs.push(SearchDoc {
                    key: DocKey {
                        at_ms: 1_000 + i64::from(seq),
                        sid: 7,
                        seq,
                        part: 0,
                    },
                    rules_ver: 15,
                    kind: SearchKind::Assistant,
                    entry_id: Some(format!("e{seq}")),
                    text_xxh3: xxh3_64(text.as_bytes()),
                    scrubbed_text: text,
                });
            }
            // Add tool call part 1 on seq 15
            docs.push(SearchDoc {
                key: DocKey {
                    at_ms: 1_015,
                    sid: 7,
                    seq: 15,
                    part: 1,
                },
                rules_ver: 15,
                kind: SearchKind::ToolCall,
                entry_id: Some("e15".into()),
                text_xxh3: xxh3_64(b"tool"),
                scrubbed_text: "tool".into(),
            });

            add_search_docs(tx, &docs)?;
            let count = tx
                .query_opt("SELECT COUNT(*) FROM search_hot", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(count, 26);

            // Dream guard rejects u32::MAX
            assert!(retract_dream_upto(tx, 7, u32::MAX, 2_000).is_err());

            // Inclusive UpTo retraction up to seq 10 deletes 0..=10 (11 docs), leaving 15
            let g1 = retract_dream_upto(tx, 7, 10, 2_000)?;
            assert_eq!(g1, 1);
            let count = tx
                .query_opt("SELECT COUNT(*) FROM search_hot", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(count, 15);

            // Smaller upto_seq keeps MAX(10, 5) == 10 while bumping tombstone_gen and preserving earliest `at`
            let g2 = retract_dream_upto(tx, 7, 5, 2_100)?;
            assert_eq!(g2, 2);
            let row = tx
                .query_opt(
                    "SELECT upto_seq, gen, at FROM index_dead_upto WHERE sid = 7",
                    &[],
                )?
                .unwrap();
            assert_eq!(row.get_i64(0)?, 10);
            assert_eq!(row.get_i64(1)?, 2);
            assert_eq!(row.get_i64(2)?, 2_000);

            // Fine-grained Doc retraction deletes (7, 15, 1) without deleting (7, 15, 0)
            let g3 = retract_search(tx, Retraction::Doc { sid: 7, seq: 15, part: 1 }, 2_200)?;
            assert_eq!(g3, 3);
            let count = tx
                .query_opt("SELECT COUNT(*) FROM search_hot", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(count, 14);
            assert!(
                tx.query_opt(
                    "SELECT 1 FROM search_hot WHERE sid = 7 AND seq = 15 AND part = 0",
                    &[]
                )?
                .is_some()
            );

            // DELETE uses Retraction::UpTo { sid: 7, seq: u32::MAX }
            let g4 = retract_search(tx, Retraction::UpTo { sid: 7, seq: u32::MAX }, 2_300)?;
            assert_eq!(g4, 4);
            let count = tx
                .query_opt("SELECT COUNT(*) FROM search_hot", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(count, 0);
            let upto = tx
                .query_opt("SELECT upto_seq FROM index_dead_upto WHERE sid = 7", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(upto, i64::from(u32::MAX));
            Ok(())
        })
        .unwrap();
    }
}
