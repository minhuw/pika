//! Chatroom handles: the short first name ("Milo") that a session gets when it first becomes a
//! member of a room, by which the user and other sessions address it. A handle is unique ignoring
//! case and belongs to its session permanently: neither leaving/deleting a room nor deleting the
//! session frees it.

use std::collections::{HashMap, HashSet};

use pika_core::sql_params;
use pika_core::traits::{IdGen, Meta, MetaRead, MetaReadExt, MetaTx};

/// The curated short first names handles are picked from: common first names of several languages
/// that are easy to say and to tell apart. None is an ordinary word, a month, a well-known tool or
/// model, or one of this project's own names. Unit tests enforce all form & distance invariants.
pub(super) const NAMES: &[&str] = &[
    "Aaron", "Abel", "Adele", "Adrian", "Agata", "Ahmed", "Aiko", "Akira", "Alan", "Alba", "Aldo",
    "Alec", "Alfred", "Amara", "Amina", "Amos", "Anders", "Andrei", "Anika", "Anja", "Anton",
    "Arlo", "Armin", "Arnold", "Asher", "Astrid", "Ayla", "Aziz", "Bashir", "Bela", "Belen",
    "Benno", "Beth", "Betty", "Bianca", "Bjorn", "Bogdan", "Boris", "Bram", "Brenda", "Brian",
    "Brigit", "Bruce", "Callum", "Calvin", "Camila", "Carlos", "Carmen", "Cecil", "Cedric",
    "Cesar", "Chiara", "Chloe", "Chris", "Clara", "Clive", "Colin", "Conor", "Cosima", "Cyril",
    "Cyrus", "Dagmar", "Damian", "Dana", "Daniel", "Daphne", "Dario", "David", "Debora", "Delia",
    "Denis", "Derek", "Diego", "Dieter", "Dmitri", "Dorota", "Duncan", "Dustin", "Edgar", "Edith",
    "Edmund", "Edwin", "Egon", "Elena", "Elias", "Elio", "Elke", "Emil", "Emre", "Enid", "Enrico",
    "Enzo", "Erica", "Erik", "Ernst", "Esme", "Estela", "Esther", "Ethan", "Etta", "Eva", "Evelyn",
    "Ezra", "Fabian", "Fabio", "Faisal", "Farah", "Fatima", "Felipe", "Felix", "Femke", "Fergus",
    "Fiona", "Floris", "Floyd", "Franka", "Freddy", "Freya", "Fritz", "Gabor", "Galina", "Gareth",
    "Gavin", "George", "Gerald", "Gideon", "Gino", "Gisela", "Giulia", "Gleb", "Goran", "Gordon",
    "Graham", "Gregor", "Greta", "Gunnar", "Gustav", "Hakim", "Hamid", "Hamza", "Hannes", "Harold",
    "Haruki", "Hassan", "Heidi", "Helga", "Helmut", "Henrik", "Henry", "Herman", "Hilda", "Hiro",
    "Hubert", "Hugo", "Ian", "Igor", "Ilona", "Ilse", "Imani", "Imogen", "Imran", "Indira", "Ines",
    "Inga", "Ingrid", "Irena", "Irma", "Isaac", "Isabel", "Isla", "Ismael", "Ivar", "Ivo", "Izumi",
    "Jacob", "James", "Jamil", "Javier", "Jenna", "Jeremy", "Joel", "Jonas", "Jordi", "Jorge",
    "Josef", "Joshua", "Junko", "Kaito", "Kamal", "Karim", "Karl", "Kasia", "Katrin", "Keiko",
    "Keith", "Kenji", "Kevin", "Khalid", "Kiran", "Kofi", "Konrad", "Krista", "Kumar", "Kyle",
    "Kyra", "Laila", "Lars", "Laura", "Lazar", "Leif", "Leona", "Leslie", "Levi", "Lidia",
    "Lionel", "Lorna", "Lotte", "Louis", "Lucas", "Lucia", "Ludwig", "Luigi", "Magnus", "Maja",
    "Malik", "Manuel", "Marcel", "Marco", "Marek", "Marius", "Marlon", "Marta", "Martin", "Masha",
    "Matias", "Matteo", "Megan", "Mehmet", "Mia", "Miguel", "Mikael", "Milena", "Milo", "Minna",
    "Miriam", "Moira", "Nabil", "Nadia", "Nadine", "Naomi", "Nathan", "Neil", "Nelson", "Nico",
    "Nicole", "Niels", "Nigel", "Nikita", "Nina", "Noah", "Nora", "Noriko", "Oda", "Odette",
    "Olaf", "Oleg", "Omar", "Oona", "Oriana", "Orla", "Oscar", "Osman", "Otis", "Otto", "Owen",
    "Pablo", "Paloma", "Pamela", "Patrik", "Paul", "Pavel", "Pedro", "Perla", "Petra", "Philip",
    "Phoebe", "Pierre", "Pilar", "Pippa", "Quincy", "Rafael", "Ragnar", "Rahul", "Ralf", "Ramiro",
    "Ramon", "Raquel", "Rashid", "Rasmus", "Remy", "Renata", "Rene", "Reza", "Robert", "Rohan",
    "Roland", "Rosa", "Roxana", "Ruben", "Rudolf", "Rufus", "Rupert", "Ruth", "Sabine", "Salma",
    "Samir", "Samuel", "Sandra", "Sanjay", "Saskia", "Sean", "Serena", "Sergio", "Shane", "Shirin",
    "Silas", "Silvia", "Simon", "Sofia", "Stefan", "Stella", "Steven", "Sunil", "Sven", "Tadeo",
    "Takumi", "Talia", "Tariq", "Teodor", "Teresa", "Tessa", "Thea", "Thelma", "Thomas", "Tiago",
    "Tibor", "Timo", "Timur", "Tobias", "Tomoko", "Toni", "Trudy", "Udo", "Ulla", "Ulrich", "Uma",
    "Ursula", "Vasco", "Vera", "Vesna", "Vidar", "Vijay", "Vikram", "Viktor", "Vilma", "Virgil",
    "Vito", "Vivek", "Vivian", "Walter", "Wanda", "Werner", "Wesley", "Wilbur", "Willem", "Winnie",
    "Xander", "Xavi", "Xenia", "Ximena", "Yael", "Yannis", "Yasmin", "Yoshi", "Yuki", "Yusuf",
    "Yvette", "Yvonne", "Zadie", "Zahra", "Zelda", "Zenon", "Zoltan",
];

/// Picks a random name from `names` that is not `taken` (which receives lower-case candidates).
/// When every base name is taken, tries `-2`, `-3`, and so on.
fn pick(names: &[&str], taken: impl Fn(&str) -> bool, mut next_u64: impl FnMut() -> u64) -> String {
    let mut suffix = String::new();
    let mut next = 2u32;
    loop {
        let mut free: Vec<String> = names
            .iter()
            .map(|name| format!("{name}{suffix}"))
            .filter(|candidate| !taken(&candidate.to_ascii_lowercase()))
            .collect();
        if !free.is_empty() {
            let idx = (next_u64() % free.len() as u64) as usize;
            return free.swap_remove(idx);
        }
        suffix = format!("-{next}");
        next += 1;
    }
}

/// Loads all assigned `session_id -> handle` pairs.
pub(super) fn load_session_handles_tx(tx: &dyn MetaRead) -> anyhow::Result<HashMap<String, String>> {
    let rows = tx.query("SELECT session_id, handle FROM relay_handles", &[])?;
    let mut map = HashMap::with_capacity(rows.len());
    for r in rows {
        map.insert(r.get_str(0)?.to_owned(), r.get_str(1)?.to_owned());
    }
    Ok(map)
}

/// Looks up the handle of a single session.
pub(super) fn handle_of_tx(tx: &dyn MetaRead, session_id: &str) -> anyhow::Result<Option<String>> {
    tx.query_scalar(
        "SELECT handle FROM relay_handles WHERE session_id = ?1",
        sql_params!(session_id),
    )
}

/// Looks up the session id owning `handle` (case-insensitive via `COLLATE NOCASE`).
pub(super) fn session_by_handle_tx(
    tx: &dyn MetaRead,
    handle: &str,
) -> anyhow::Result<Option<String>> {
    tx.query_scalar(
        "SELECT session_id FROM relay_handles WHERE handle = ?1",
        sql_params!(handle),
    )
}

/// Loads lower-case names of all nodes, room members' projects, and online sessions' projects so
/// newly picked handles never collide with them.
fn load_known_names_tx(tx: &dyn MetaRead) -> anyhow::Result<HashSet<String>> {
    let mut avoid = HashSet::new();
    for name in tx.query_col::<String>("SELECT name FROM nodes LIMIT 500", &[])? {
        avoid.insert(name.to_ascii_lowercase());
    }
    for proj in tx.query_col::<String>(
        "SELECT DISTINCT project FROM relay_room_members WHERE project IS NOT NULL AND project != ''",
        &[],
    )? {
        avoid.insert(proj.to_ascii_lowercase());
    }
    for proj in tx.query_col::<String>(
        "SELECT DISTINCT project FROM relay_presence WHERE conn_id IS NOT NULL AND project != ''",
        &[],
    )? {
        avoid.insert(proj.to_ascii_lowercase());
    }
    Ok(avoid)
}

/// Gives each session in `sessions` that does not already have a handle a unique permanent short
/// name, in order. Call AFTER inserting the session(s) into `relay_room_members` so `known_names`
/// includes the new members' own projects.
pub(super) fn assign_handles_tx<'a>(
    tx: &mut dyn MetaTx,
    id_gen: &dyn IdGen,
    sessions: impl IntoIterator<Item = &'a str>,
    now_ms: i64,
) -> anyhow::Result<usize> {
    let mut missing: Vec<String> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for sid in sessions {
        if sid.is_empty() || !seen.insert(sid) {
            continue;
        }
        if !tx.exists(
            "SELECT 1 FROM relay_handles WHERE session_id = ?1",
            sql_params!(sid),
        )? {
            missing.push(sid.to_owned());
        }
    }
    if missing.is_empty() {
        return Ok(0);
    }

    let mut taken: HashSet<String> = tx
        .query_col::<String>("SELECT handle FROM relay_handles", &[])?
        .into_iter()
        .map(|h| h.to_ascii_lowercase())
        .collect();
    let avoid = load_known_names_tx(tx)?;

    let mut inserted = 0usize;
    for sid in missing {
        let handle = pick(
            NAMES,
            |candidate| taken.contains(candidate) || avoid.contains(candidate),
            || id_gen.random_u128() as u64,
        );
        taken.insert(handle.to_ascii_lowercase());
        inserted += tx.execute(
            "INSERT OR IGNORE INTO relay_handles (handle, session_id, assigned_at) VALUES (?1, ?2, ?3)",
            sql_params!(&handle, &sid, now_ms),
        )?;
    }
    Ok(inserted)
}

/// Assigns handles to any existing `relay_room_members` rows that predate `relay_handles`,
/// ordered by earliest `joined_at` then `session_id` (bounded to 500 sessions per batch).
pub(super) fn backfill_missing_room_handles_tx(
    tx: &mut dyn MetaTx,
    id_gen: &dyn IdGen,
    now_ms: i64,
) -> anyhow::Result<usize> {
    let missing: Vec<String> = tx.query_col(
        "SELECT m.session_id \
         FROM relay_room_members m \
         LEFT JOIN relay_handles h ON h.session_id = m.session_id \
         WHERE h.session_id IS NULL \
         GROUP BY m.session_id \
         ORDER BY MIN(m.joined_at) ASC, m.session_id ASC \
         LIMIT 500",
        &[],
    )?;
    if missing.is_empty() {
        return Ok(0);
    }
    assign_handles_tx(tx, id_gen, missing.iter().map(String::as_str), now_ms)
}

/// Cheap steady-state read check followed by idempotent bounded backfill for legacy room members
/// created before `relay_handles` existed.
pub fn backfill_relay_handles<M: Meta>(
    meta: &M,
    id_gen: &dyn IdGen,
    now_ms: i64,
) -> anyhow::Result<usize> {
    let has_missing = meta.read(|r| {
        r.exists(
            "SELECT 1 FROM relay_room_members m \
             LEFT JOIN relay_handles h ON h.session_id = m.session_id \
             WHERE h.session_id IS NULL LIMIT 1",
            &[],
        )
    })?;
    if !has_missing {
        return Ok(0);
    }
    let mut total = 0usize;
    loop {
        let n = meta.tx(|tx| backfill_missing_room_handles_tx(tx, id_gen, now_ms))?;
        total += n;
        if n < 500 {
            break;
        }
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skeleton(name: &str) -> (char, String) {
        let lower = name.to_ascii_lowercase();
        let mut consonants: Vec<char> = lower.chars().filter(|c| !"aeiouy".contains(*c)).collect();
        consonants.dedup();
        (
            lower.chars().next().unwrap(),
            consonants.into_iter().collect(),
        )
    }

    fn levenshtein(a: &str, b: &str) -> usize {
        let (a, b) = (a.to_ascii_lowercase(), b.to_ascii_lowercase());
        let mut row: Vec<usize> = (0..=b.len()).collect();
        for (i, x) in a.bytes().enumerate() {
            let mut diagonal = row[0];
            row[0] = i + 1;
            for (j, y) in b.bytes().enumerate() {
                let above = row[j + 1];
                row[j + 1] = (above + 1)
                    .min(row[j] + 1)
                    .min(diagonal + usize::from(x != y));
                diagonal = above;
            }
        }
        row[b.len()]
    }

    #[test]
    fn names_are_short_and_easy_to_tell_apart() {
        assert_eq!(
            (
                levenshtein("Milo", "mila"),
                levenshtein("Jan", "Janek"),
                levenshtein("Otto", "Hugo")
            ),
            (1, 2, 3)
        );
        assert_eq!(
            (skeleton("Maya"), skeleton("Hanna")),
            (skeleton("Mia"), skeleton("Hana"))
        );

        assert!(NAMES.len() >= 300, "{}", NAMES.len());
        for name in ["Milo", "Nora", "Hugo", "Vera", "Otto"] {
            assert!(NAMES.contains(&name), "{name}");
        }
        for (i, name) in NAMES.iter().enumerate() {
            assert!((3..=6).contains(&name.len()), "{name}");
            assert!(name.starts_with(|c: char| c.is_ascii_uppercase()), "{name}");
            assert!(name[1..].bytes().all(|b| b.is_ascii_lowercase()), "{name}");
            for other in &NAMES[i + 1..] {
                assert!(
                    levenshtein(name, other) >= 2,
                    "{name} and {other} differ in one letter"
                );
                assert_ne!(
                    skeleton(name),
                    skeleton(other),
                    "{name} and {other} sound alike"
                );
            }
        }
    }

    #[test]
    fn picks_skip_taken_names_and_fall_back_to_a_number() {
        let names = ["Milo", "Nora", "Otto"];
        let mut taken = HashSet::from(["nora".to_owned()]);
        let mut picked = Vec::new();
        let mut seed = 1u64;
        for _ in 0..7 {
            let handle = pick(&names, |candidate| taken.contains(candidate), || {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                seed
            });
            assert!(taken.insert(handle.to_ascii_lowercase()), "{handle} twice");
            picked.push(handle);
        }
        for (round, expected) in [
            (0..2, vec!["Milo", "Otto"]),
            (2..5, vec!["Milo-2", "Nora-2", "Otto-2"]),
        ] {
            let mut round = picked[round].to_vec();
            round.sort();
            assert_eq!(round, expected);
        }
        assert!(
            picked[5..].iter().all(|handle| handle.ends_with("-3")),
            "{picked:?}"
        );
    }
}
