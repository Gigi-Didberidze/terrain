//! Approximate heap accounting, for finding where the indexer's memory goes
//! (`terrain-indexer index <root> --memory`). Counts what containers have allocated (capacity,
//! not length) plus their owned strings; allocator overhead is not included, so the totals
//! undercount real memory somewhat. Good enough to rank the big consumers.

use std::collections::{HashMap, HashSet};
use std::mem::size_of;

/// Bytes a Vec has allocated for its elements.
pub fn vec<T>(v: &Vec<T>) -> usize {
    v.capacity() * size_of::<T>()
}

/// Bytes a HashMap has allocated for its table (keys, values and one control byte per bucket).
pub fn map<K, V, S>(m: &HashMap<K, V, S>) -> usize {
    m.capacity() * (size_of::<K>() + size_of::<V>() + 1)
}

pub fn set<K, S>(s: &HashSet<K, S>) -> usize {
    s.capacity() * (size_of::<K>() + 1)
}

/// One named entry of a memory report.
#[derive(Clone, Debug)]
pub struct Part {
    pub name: &'static str,
    pub bytes: usize,
}

pub fn part(name: &'static str, bytes: usize) -> Part {
    Part { name, bytes }
}
