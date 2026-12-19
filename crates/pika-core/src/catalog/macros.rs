//! Internal declarative `sql_table_row!` macro and SQLite parameter/statement helpers for
//! `pika-core::catalog`.

use anyhow::Result;

use crate::traits::SqlVal;

use super::placeholders;

/// Converts a catalog struct field reference into a bound [`SqlVal`] parameter.
///
/// Intentionally does **not** implement for `u64` or fixed-size `[u8; N]` arrays so every
/// write-enabled table explicitly selects checked `i64::try_from`, infallible `as i64`, or
/// `.as_slice()` encoding.
pub(super) trait ToSqlParam {
    fn to_sql_param(&self) -> SqlVal;
}

impl ToSqlParam for i64 {
    #[inline]
    fn to_sql_param(&self) -> SqlVal {
        SqlVal::Int(*self)
    }
}

impl ToSqlParam for i32 {
    #[inline]
    fn to_sql_param(&self) -> SqlVal {
        SqlVal::Int(i64::from(*self))
    }
}

impl ToSqlParam for u16 {
    #[inline]
    fn to_sql_param(&self) -> SqlVal {
        SqlVal::Int(i64::from(*self))
    }
}

impl ToSqlParam for u32 {
    #[inline]
    fn to_sql_param(&self) -> SqlVal {
        SqlVal::Int(i64::from(*self))
    }
}

impl ToSqlParam for bool {
    #[inline]
    fn to_sql_param(&self) -> SqlVal {
        SqlVal::Int(i64::from(*self))
    }
}

impl ToSqlParam for f64 {
    #[inline]
    fn to_sql_param(&self) -> SqlVal {
        SqlVal::Real(*self)
    }
}

impl ToSqlParam for String {
    #[inline]
    fn to_sql_param(&self) -> SqlVal {
        SqlVal::Text(self.clone())
    }
}

impl ToSqlParam for Vec<u8> {
    #[inline]
    fn to_sql_param(&self) -> SqlVal {
        SqlVal::Blob(self.clone())
    }
}

impl<T: ToSqlParam> ToSqlParam for Option<T> {
    #[inline]
    fn to_sql_param(&self) -> SqlVal {
        match self {
            Some(v) => v.to_sql_param(),
            None => SqlVal::Null,
        }
    }
}

#[inline]
pub(super) fn encode_field<T>(v: &T, f: impl FnOnce(&T) -> Result<SqlVal>) -> Result<SqlVal> {
    f(v)
}

#[inline]
pub(super) fn encode_u64_checked(v: &u64) -> Result<SqlVal> {
    Ok(SqlVal::Int(i64::try_from(*v)?))
}

#[inline]
pub(super) fn encode_u64_as_i64(v: &u64) -> Result<SqlVal> {
    Ok(SqlVal::Int(*v as i64))
}

pub(super) fn build_cols_as(col_names: &[&str], alias: &str) -> String {
    col_names
        .iter()
        .map(|c| format!("{alias}.{c}"))
        .collect::<Vec<_>>()
        .join(", ")
}

pub(super) fn build_insert_sql(table: &str, cols: &str, col_count: usize) -> String {
    format!(
        "INSERT INTO {table} ({cols}) VALUES ({})",
        placeholders(1, col_count)
    )
}

pub(super) fn build_upsert_sql(
    table: &str,
    cols: &str,
    col_names: &[&str],
    conflict_cols: &[&str],
    immutable_flags: &[bool],
) -> String {
    debug_assert_eq!(col_names.len(), immutable_flags.len());
    debug_assert!(
        conflict_cols.iter().all(|c| col_names.contains(c)),
        "conflict column not present in table {table}"
    );
    let conflict = conflict_cols.join(", ");
    let sets: Vec<String> = col_names
        .iter()
        .zip(immutable_flags.iter())
        .filter(|&(c, &imm)| !imm && !conflict_cols.contains(c))
        .map(|(c, _)| format!("{c} = excluded.{c}"))
        .collect();
    debug_assert!(
        !sets.is_empty(),
        "ON CONFLICT DO UPDATE SET has no updatable columns for table {table}"
    );
    format!(
        "INSERT INTO {table} ({cols}) VALUES ({}) ON CONFLICT({conflict}) DO UPDATE SET {}",
        placeholders(1, col_names.len()),
        sets.join(", ")
    )
}

macro_rules! sql_table_row {
    (
        $(#[$sattr:meta])*
        $svis:vis struct $Struct:ident => $table:literal $(($($mode:tt)*))? {
            $(
                $(#[$fattr:meta])*
                $fvis:vis $field:ident : $ty:ty $({ $($opts:tt)* })?
            ),* $(,)?
        }
    ) => {
        $(#[$sattr])*
        $svis struct $Struct {
            $(
                $(#[$fattr])*
                $fvis $field: $ty,
            )*
        }

        sql_table_row!(@impl_body $Struct => $table $(($($mode)*))? {
            $(($field { $($($opts)*)? })),*
        });
    };

    (
        impl $Struct:ident => $table:literal $(($($mode:tt)*))? {
            $(
                $field:ident $({ $($opts:tt)* })?
            ),* $(,)?
        }
    ) => {
        sql_table_row!(@impl_body $Struct => $table $(($($mode)*))? {
            $(($field { $($($opts)*)? })),*
        });
    };

    (
        @impl_body $Struct:ident => $table:literal $(($($mode:tt)*))? {
            $(($field:ident { $($opts:tt)* })),*
        }
    ) => {
        impl $Struct {
            #[allow(dead_code)]
            pub(crate) const TABLE: &'static str = $table;

            #[allow(dead_code)]
            pub(crate) const COLS: &'static str =
                sql_table_row!(@cols_const [] ; $(($field { $($opts)* }))*);

            #[allow(dead_code)]
            pub(crate) const COL_NAMES: &'static [&'static str] = &[
                $(sql_table_row!(@col_name $field, $($opts)*)),*
            ];

            #[allow(dead_code)]
            pub(crate) fn cols_as(alias: &str) -> String {
                $crate::catalog::macros::build_cols_as(Self::COL_NAMES, alias)
            }

            pub(crate) fn from_row(row: &$crate::traits::SqlRow) -> ::anyhow::Result<Self> {
                let mut _c = row.cursor();
                Ok(Self {
                    $($field: sql_table_row!(@decode_field _c, $($opts)*),)*
                })
            }

            sql_table_row!(@write_methods $(($($mode)*))? ; $(($field { $($opts)* })),*);
        }
    };

    (@write_methods ; $(($field:ident { $($opts:tt)* })),*) => {};

    (@write_methods (insert) ; $(($field:ident { $($opts:tt)* })),*) => {
        #[allow(dead_code)]
        pub(crate) fn insert_sql() -> String {
            $crate::catalog::macros::build_insert_sql(
                Self::TABLE,
                Self::COLS,
                Self::COL_NAMES.len(),
            )
        }

        pub(crate) fn to_params(&self) -> ::anyhow::Result<Vec<$crate::traits::SqlVal>> {
            Ok(vec![
                $(sql_table_row!(@encode_field &self.$field, $($opts)*)),*
            ])
        }

        pub(crate) fn insert(&self, tx: &mut dyn $crate::traits::MetaTx) -> ::anyhow::Result<()> {
            let params = self.to_params()?;
            $crate::traits::assert_bind_limit(&params)?;
            tx.execute(&Self::insert_sql(), &params)?;
            Ok(())
        }
    };

    (@write_methods (upsert($($conflict:ident),+ $(,)?)) ; $(($field:ident { $($opts:tt)* })),*) => {
        #[allow(dead_code)]
        pub(crate) fn upsert_sql() -> String {
            $crate::catalog::macros::build_upsert_sql(
                Self::TABLE,
                Self::COLS,
                Self::COL_NAMES,
                &[$(stringify!($conflict)),+],
                &[$(sql_table_row!(@is_immutable $($opts)*)),*],
            )
        }

        pub(crate) fn to_params(&self) -> ::anyhow::Result<Vec<$crate::traits::SqlVal>> {
            Ok(vec![
                $(sql_table_row!(@encode_field &self.$field, $($opts)*)),*
            ])
        }

        pub(crate) fn upsert(&self, tx: &mut dyn $crate::traits::MetaTx) -> ::anyhow::Result<()> {
            let params = self.to_params()?;
            $crate::traits::assert_bind_limit(&params)?;
            tx.execute(&Self::upsert_sql(), &params)?;
            Ok(())
        }
    };

    // Compile-time column list builder (`COLS: &'static str`)
    (@cols_const [] ; ) => { "" };
    (@cols_const [$($acc:tt)+] ; ) => { concat!($($acc)+) };
    (@cols_const [] ; ($field:ident { $($opts:tt)* }) $($rest:tt)*) => {
        sql_table_row!(@cols_push_first [$field] [$($opts)*] ; $($rest)*)
    };
    (@cols_const [$($acc:tt)+] ; ($field:ident { $($opts:tt)* }) $($rest:tt)*) => {
        sql_table_row!(@cols_push_next [$($acc)+] [$field] [$($opts)*] ; $($rest)*)
    };
    (@cols_push_first [$field:ident] [] ; $($rest:tt)*) => {
        sql_table_row!(@cols_const [stringify!($field)] ; $($rest)*)
    };
    (@cols_push_first [$field:ident] [col = $col:literal $(, $($more:tt)*)?] ; $($rest:tt)*) => {
        sql_table_row!(@cols_const [$col] ; $($rest)*)
    };
    (@cols_push_first [$field:ident] [decode = $e:expr $(, $($more:tt)*)?] ; $($rest:tt)*) => {
        sql_table_row!(@cols_push_first [$field] [$($($more)*)?] ; $($rest)*)
    };
    (@cols_push_first [$field:ident] [encode = $e:expr $(, $($more:tt)*)?] ; $($rest:tt)*) => {
        sql_table_row!(@cols_push_first [$field] [$($($more)*)?] ; $($rest)*)
    };
    (@cols_push_first [$field:ident] [immutable $(, $($more:tt)*)?] ; $($rest:tt)*) => {
        sql_table_row!(@cols_push_first [$field] [$($($more)*)?] ; $($rest)*)
    };
    (@cols_push_next [$($acc:tt)+] [$field:ident] [] ; $($rest:tt)*) => {
        sql_table_row!(@cols_const [$($acc)+ , ", " , stringify!($field)] ; $($rest)*)
    };
    (@cols_push_next [$($acc:tt)+] [$field:ident] [col = $col:literal $(, $($more:tt)*)?] ; $($rest:tt)*) => {
        sql_table_row!(@cols_const [$($acc)+ , ", " , $col] ; $($rest)*)
    };
    (@cols_push_next [$($acc:tt)+] [$field:ident] [decode = $e:expr $(, $($more:tt)*)?] ; $($rest:tt)*) => {
        sql_table_row!(@cols_push_next [$($acc)+] [$field] [$($($more)*)?] ; $($rest)*)
    };
    (@cols_push_next [$($acc:tt)+] [$field:ident] [encode = $e:expr $(, $($more:tt)*)?] ; $($rest:tt)*) => {
        sql_table_row!(@cols_push_next [$($acc)+] [$field] [$($($more)*)?] ; $($rest)*)
    };
    (@cols_push_next [$($acc:tt)+] [$field:ident] [immutable $(, $($more:tt)*)?] ; $($rest:tt)*) => {
        sql_table_row!(@cols_push_next [$($acc)+] [$field] [$($($more)*)?] ; $($rest)*)
    };

    // Individual column name extractor (`COL_NAMES`)
    (@col_name $field:ident,) => { stringify!($field) };
    (@col_name $field:ident, col = $col:literal $(, $($rest:tt)*)?) => { $col };
    (@col_name $field:ident, decode = $e:expr $(, $($rest:tt)*)?) => {
        sql_table_row!(@col_name $field, $($($rest)*)?)
    };
    (@col_name $field:ident, encode = $e:expr $(, $($rest:tt)*)?) => {
        sql_table_row!(@col_name $field, $($($rest)*)?)
    };
    (@col_name $field:ident, immutable $(, $($rest:tt)*)?) => {
        sql_table_row!(@col_name $field, $($($rest)*)?)
    };

    // Per-field read decoder
    (@decode_field $c:ident,) => { $c.take()? };
    (@decode_field $c:ident, decode = $e:expr $(, $($rest:tt)*)?) => { $c.map($e)? };
    (@decode_field $c:ident, col = $col:literal $(, $($rest:tt)*)?) => {
        sql_table_row!(@decode_field $c, $($($rest)*)?)
    };
    (@decode_field $c:ident, encode = $e:expr $(, $($rest:tt)*)?) => {
        sql_table_row!(@decode_field $c, $($($rest)*)?)
    };
    (@decode_field $c:ident, immutable $(, $($rest:tt)*)?) => {
        sql_table_row!(@decode_field $c, $($($rest)*)?)
    };

    // Per-field write encoder
    (@encode_field $val:expr,) => { $crate::catalog::macros::ToSqlParam::to_sql_param($val) };
    (@encode_field $val:expr, encode = $e:expr $(, $($rest:tt)*)?) => {
        $crate::catalog::macros::encode_field($val, $e)?
    };
    (@encode_field $val:expr, col = $col:literal $(, $($rest:tt)*)?) => {
        sql_table_row!(@encode_field $val, $($($rest)*)?)
    };
    (@encode_field $val:expr, decode = $e:expr $(, $($rest:tt)*)?) => {
        sql_table_row!(@encode_field $val, $($($rest)*)?)
    };
    (@encode_field $val:expr, immutable $(, $($rest:tt)*)?) => {
        sql_table_row!(@encode_field $val, $($($rest)*)?)
    };

    // Per-field immutable flag for `ON CONFLICT DO UPDATE SET`
    (@is_immutable) => { false };
    (@is_immutable immutable $(, $($rest:tt)*)?) => { true };
    (@is_immutable col = $col:literal $(, $($rest:tt)*)?) => {
        sql_table_row!(@is_immutable $($($rest)*)?)
    };
    (@is_immutable decode = $e:expr $(, $($rest:tt)*)?) => {
        sql_table_row!(@is_immutable $($($rest)*)?)
    };
    (@is_immutable encode = $e:expr $(, $($rest:tt)*)?) => {
        sql_table_row!(@is_immutable $($($rest)*)?)
    };
}
