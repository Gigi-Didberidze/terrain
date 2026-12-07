//! Fuzzy search over file and symbol names. Budget: < 30 ms per keystroke on linux.
//! A 64-bit character mask rejects most entries before any scoring; scoring rewards matches at
//! word boundaries and runs of consecutive characters. Ties are broken by a per-node boost
//! (load-bearing score once metrics exist).
//!
//! Memory (D51): entries hold no names; the caller supplies each node's name (the graph's copy)
//! and matching ignores case on the fly. Every entry points at one shared lowercase copy of its
//! file's path. Paths are matched for files always, and for symbols only when the query contains a "/"
//! ("vs/base/arr"): a plain query then never builds a "path/name" string per candidate.

use rayon::prelude::*;
use std::collections::HashMap;

struct Entry {
    slot: u32,
    /// Index into `SearchIndex::paths`: the lowercased file path (the file itself for files).
    path: u32,
    /// A file: its path ends with its name, so path matching needs no extra string.
    is_file: bool,
    /// Characters of the name, and of the name plus path.
    name_mask: u64,
    full_mask: u64,
}

/// The name of an indexed node, as the graph holds it.
pub type Names<'a> = dyn Fn(u32) -> &'a str + Sync + 'a;

/// An entry built off the lock; its path is interned when it is added.
struct Pending {
    entry: Entry,
    path: Box<str>,
}

/// Search entries built off the lock.
pub struct Prepared(Vec<Pending>);

#[derive(Default)]
pub struct SearchIndex {
    entries: Vec<Entry>,
    /// Position in `entries` by slot (NO_ENTRY when absent): slots are dense.
    pos: Vec<u32>,
    /// Lowercased paths, shared by a file's entry and its symbols' entries. Paths of deleted
    /// files stay until the next full index: a few bytes per rename, not worth reference counts.
    paths: Vec<Box<[u8]>>,
    path_ids: HashMap<Box<str>, u32>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Hit {
    pub slot: u32,
    pub score: f32,
}

fn char_mask(s: &[u8]) -> u64 {
    let mut m = 0u64;
    for &b in s {
        m |= 1 << bit(b);
    }
    m
}

fn bit(b: u8) -> u32 {
    match b.to_ascii_lowercase() {
        c @ b'a'..=b'z' => (c - b'a') as u32,
        c @ b'0'..=b'9' => 26 + (c - b'0') as u32,
        b'_' => 36,
        b'.' => 37,
        b'/' => 38,
        b'-' => 39,
        _ => 40 + (b as u32 % 24),
    }
}

impl SearchIndex {
    /// Approximate heap use (see terrain_core::heap).
    pub fn heap_bytes(&self) -> usize {
        use terrain_core::heap::{map, vec};
        vec(&self.entries)
            + vec(&self.pos)
            + vec(&self.paths)
            + self.paths.iter().map(|p| p.len()).sum::<usize>()
            + map(&self.path_ids)
            + self.path_ids.keys().map(|k| k.len()).sum::<usize>()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn pending(slot: u32, name: &str, path: &str) -> Pending {
        let name_mask = char_mask(name.as_bytes());
        Pending {
            entry: Entry {
                slot,
                path: 0,
                is_file: path.rsplit('/').next() == Some(name),
                name_mask,
                full_mask: name_mask | char_mask(path.as_bytes()),
            },
            path: path.into(),
        }
    }

    fn intern(&mut self, path: &str) -> u32 {
        if let Some(&id) = self.path_ids.get(path) {
            return id;
        }
        let id = self.paths.len() as u32;
        self.paths
            .push(path.to_ascii_lowercase().into_bytes().into());
        self.path_ids.insert(path.into(), id);
        id
    }

    fn add(&mut self, p: Pending) {
        let mut e = p.entry;
        e.path = self.intern(&p.path);
        self.put(e);
    }

    fn put(&mut self, e: Entry) {
        let s = e.slot as usize;
        if self.pos.len() <= s {
            self.pos.resize(s + 1, NO_ENTRY);
        }
        match self.pos[s] {
            NO_ENTRY => {
                self.pos[s] = self.entries.len() as u32;
                self.entries.push(e);
            }
            i => self.entries[i as usize] = e,
        }
    }

    /// Builds entries in parallel, off the engine lock, for [`SearchIndex::extend`].
    pub fn prepare<'a>(items: impl ParallelIterator<Item = (u32, &'a str, &'a str)>) -> Prepared {
        Prepared(items.map(|(s, n, c)| Self::pending(s, n, c)).collect())
    }

    pub fn extend(&mut self, p: Prepared) {
        self.entries.reserve(p.0.len());
        for e in p.0 {
            self.add(e);
        }
    }

    /// Adds or replaces the entry for `slot`. `path` is the file's path (for a file, its own).
    pub fn upsert(&mut self, slot: u32, name: &str, path: &str) {
        let p = Self::pending(slot, name, path);
        self.add(p);
    }

    pub fn remove(&mut self, slot: u32) {
        let Some(&i) = self.pos.get(slot as usize) else {
            return;
        };
        if i == NO_ENTRY {
            return;
        }
        self.pos[slot as usize] = NO_ENTRY;
        let i = i as usize;
        self.entries.swap_remove(i);
        if i < self.entries.len() {
            self.pos[self.entries[i].slot as usize] = i as u32;
        }
    }

    /// Best matches for `query`. `names` gives each node's name (the graph's copy).
    pub fn search(
        &self,
        query: &str,
        limit: usize,
        names: &Names,
        boost: impl Fn(u32) -> f32 + Sync,
    ) -> Vec<Hit> {
        let q: Vec<u8> = query
            .trim()
            .to_ascii_lowercase()
            .into_bytes()
            .into_iter()
            .filter(|b| *b != b' ')
            .collect();
        if q.is_empty() {
            return Vec::new();
        }
        let qmask = char_mask(&q);
        let has_slash = q.contains(&b'/');
        let mut hits: Vec<Hit> = self
            .entries
            .par_iter()
            .filter(|e| {
                // Paths take part for files, and for symbols only in "path/name" queries.
                let mask = if e.is_file || has_slash {
                    e.full_mask
                } else {
                    e.name_mask
                };
                mask & qmask == qmask
            })
            .filter_map(|e| {
                let name = names(e.slot).as_bytes();
                let s = if has_slash { None } else { score(&q, name) };
                let s = s.or_else(|| {
                    // Fall back to the full path: "vs/base/arr" finds src/vs/base/common/arrays.ts.
                    let path = &self.paths[e.path as usize];
                    if e.is_file {
                        return score(&q, path).map(|s| s * 0.6);
                    }
                    if !has_slash {
                        return None;
                    }
                    let mut full = Vec::with_capacity(path.len() + 1 + name.len());
                    full.extend_from_slice(path);
                    full.push(b'/');
                    full.extend_from_slice(name);
                    score(&q, &full).map(|s| s * 0.6)
                })?;
                Some(Hit {
                    slot: e.slot,
                    score: s + boost(e.slot),
                })
            })
            .collect();
        hits.par_sort_unstable_by(|a, b| b.score.total_cmp(&a.score).then(a.slot.cmp(&b.slot)));
        hits.truncate(limit);
        hits
    }
}

const NO_ENTRY: u32 = u32::MAX;

/// A byte string read in lowercase, without copying it.
struct Lower<'a>(&'a [u8]);

impl std::ops::Index<usize> for Lower<'_> {
    type Output = u8;
    fn index(&self, i: usize) -> &u8 {
        // Lowercase ASCII is a fixed table; return a reference into it.
        &LOWER[self.0[i] as usize]
    }
}

static LOWER: [u8; 256] = {
    let mut t = [0u8; 256];
    let mut i = 0;
    while i < 256 {
        t[i] = (i as u8).to_ascii_lowercase();
        i += 1;
    }
    t
};

fn is_boundary(orig: &[u8], i: usize) -> bool {
    if i == 0 {
        return true;
    }
    let prev = orig[i - 1];
    let cur = orig[i];
    matches!(prev, b'/' | b'_' | b'-' | b'.' | b' ' | b':')
        || (prev.is_ascii_lowercase() && cur.is_ascii_uppercase())
}

/// Scores `q` (lowercase) as a subsequence of `orig`, ignoring case; `orig`'s case marks
/// camelCase word boundaries. Tries a few start positions and keeps the best.
pub fn score(q: &[u8], orig: &[u8]) -> Option<f32> {
    let s = Lower(orig);
    if q.len() > orig.len() {
        return None;
    }
    if q.eq_ignore_ascii_case(orig) {
        return Some(1000.0);
    }
    let mut best: Option<f32> = None;
    let mut starts = 0;
    for start in 0..orig.len() {
        if s[start] != q[0] {
            continue;
        }
        if starts >= 8 {
            break;
        }
        starts += 1;
        let mut sc = 0.0f32;
        let mut qi = 0;
        let mut last: Option<usize> = None;
        let mut i = start;
        while i < orig.len() && qi < q.len() {
            if s[i] == q[qi] {
                sc += 16.0;
                if is_boundary(orig, i) {
                    sc += 12.0;
                }
                match last {
                    Some(l) if l + 1 == i => sc += 10.0,
                    Some(l) => sc -= ((i - l - 1) as f32).min(8.0),
                    None => {}
                }
                last = Some(i);
                qi += 1;
            }
            i += 1;
        }
        if qi < q.len() {
            break; // Later starts can't match either.
        }
        if start == 0 {
            sc += 20.0;
        }
        // Prefer shorter names: "map" ranks map.rs above mapping_utilities.rs.
        sc -= (orig.len() as f32 - q.len() as f32) * 0.25;
        if orig[..q.len()].eq_ignore_ascii_case(q) {
            sc += 40.0;
        }
        best = Some(best.map_or(sc, |b: f32| b.max(sc)));
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    const NAMES: [&str; 6] = [
        "",
        "arrays.ts",
        "arraysFind.ts",
        "QuerySet",
        "query.py",
        "parse_query_string",
    ];

    fn names(slot: u32) -> &'static str {
        match slot {
            2 if RENAMED.with(|r| r.get()) => "renamed.ts",
            s => NAMES[s as usize],
        }
    }

    thread_local! {
        static RENAMED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    fn find(ix: &SearchIndex, q: &str) -> Vec<Hit> {
        ix.search(q, 10, &names, |_| 0.0)
    }

    fn index() -> SearchIndex {
        let mut ix = SearchIndex::default();
        ix.upsert(1, "arrays.ts", "src/vs/base/common/arrays.ts");
        ix.upsert(2, "arraysFind.ts", "src/vs/base/common/arraysFind.ts");
        ix.upsert(3, "QuerySet", "django/db/models/query.py");
        ix.upsert(4, "query.py", "django/db/models/query.py");
        ix.upsert(5, "parse_query_string", "x/y.py");
        ix
    }

    #[test]
    fn ranks_exact_and_prefix_matches_first() {
        let ix = index();
        let hits = find(&ix, "arrays");
        assert_eq!(hits[0].slot, 1);
        assert_eq!(hits[1].slot, 2);
    }

    #[test]
    fn matches_camel_case_boundaries() {
        let ix = index();
        let hits = find(&ix, "qs");
        assert_eq!(hits[0].slot, 3);
    }

    #[test]
    fn falls_back_to_paths() {
        let ix = index();
        let hits = find(&ix, "vs/base/arrf");
        assert_eq!(hits.first().map(|h| h.slot), Some(2));
    }

    #[test]
    fn symbols_match_paths_only_with_a_slash() {
        let ix = index();
        // "models" is only in QuerySet's path: no plain match for the symbol, but the file matches.
        let plain: Vec<u32> = find(&ix, "models").iter().map(|h| h.slot).collect();
        assert!(plain.contains(&4) && !plain.contains(&3), "{plain:?}");
        let qualified: Vec<u32> = find(&ix, "models/querys").iter().map(|h| h.slot).collect();
        assert!(qualified.contains(&3), "{qualified:?}");
    }

    #[test]
    fn entries_share_paths() {
        let ix = index();
        // query.py and QuerySet live in the same file: one path, not two.
        assert_eq!(ix.paths.len(), 4);
    }

    #[test]
    fn remove_keeps_positions_consistent() {
        let mut ix = index();
        ix.remove(1);
        ix.remove(5);
        RENAMED.with(|r| r.set(true));
        ix.upsert(2, "renamed.ts", "src/renamed.ts");
        assert!(find(&ix, "arrays").iter().all(|h| h.slot != 1));
        assert_eq!(find(&ix, "renamed")[0].slot, 2);
        assert_eq!(ix.len(), 3);
    }
}
