//! Resolution: turns extracted facts into graph edges.
//!
//! Imports resolve to files per language (see `imports.rs`). References resolve by name, taking
//! the first non-empty tier: same file, imported files, same directory (package), and finally a
//! unique definition anywhere in the same language family. All edges are `syntactic`; ambiguous
//! names (more than three candidates in the winning tier) produce no edge rather than a guess.

use crate::imports::{self, Ctx, FileIndex};
use crate::project::{join, Project};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use terrain_core::model::*;
use terrain_core::{Graph, SymbolSpec};
use terrain_parse::{FileFacts, RefKind};

/// Prefix for Tier 3 path mentions stored among imports.
pub const PATH_PREFIX: &str = "path:";
/// Above this many candidates in the winning tier a name is ambiguous: no edge.
const MAX_CANDIDATES: usize = 3;

#[derive(Default)]
pub struct Semantic {
    pub project: Project,
    pub files: FileIndex,
    /// Each file's facts in their compact serialized form (postcard, as stored on disk),
    /// decoded only while the file is resolved or replaced: about a quarter of the memory of
    /// the decoded structures, which held one allocation per name (D51).
    facts: HashMap<u32, Stored>,
    /// Reads facts stored on disk by content hash (set when the engine has a store).
    loader: Option<FactLoader>,
    /// Declared namespaces per file, kept decoded: the same-package check reads them for many
    /// candidate files per reference.
    file_namespaces: HashMap<u32, Vec<String>>,
    /// Symbol slots of each file, aligned with `facts.defs`.
    syms: HashMap<u32, Vec<u32>>,
    /// Per name: the symbols defining it and the files referencing it. One key per name for
    /// both, and sorted lists rather than sets: most names have one or two entries (D51).
    names: HashMap<Box<str>, NameUse>,
    namespaces: HashMap<String, Vec<String>>,
    pub imports_of: HashMap<u32, Vec<u32>>,
    /// Import specifiers that resolved to nothing in the workspace, per file (external or missing).
    pub unresolved: HashMap<u32, u32>,
    /// Name-matched calls the language server contradicted, per calling file: (from, to) ids.
    pub rejected: HashMap<u32, HashSet<(NodeId, NodeId)>>,
}

/// Where a file's facts live.
enum Stored {
    /// In memory, encoded: while indexing, and for files edited since.
    Inline(Box<[u8]>),
    /// Only in the on-disk store, under this content hash (after a full index; D51).
    OnDisk([u8; 32]),
}

/// Reads one file's encoded facts from the store by content hash.
pub type FactLoader = std::sync::Arc<dyn Fn(&[u8; 32]) -> Option<Vec<u8>> + Send + Sync>;

/// Where one name is defined and referenced: one list, defining symbol slots first, then the
/// referencing files (sorted). One allocation per name instead of two; there are over a million
/// names in a kernel-sized repository (D51).
#[derive(Default)]
struct NameUse {
    ids: Vec<u32>,
    defs: u32,
}

impl NameUse {
    fn defs(&self) -> &[u32] {
        &self.ids[..self.defs as usize]
    }
    fn refs(&self) -> &[u32] {
        &self.ids[self.defs as usize..]
    }
    fn add_def(&mut self, slot: u32) {
        self.ids.insert(self.defs as usize, slot);
        self.defs += 1;
    }
    fn remove_def(&mut self, slot: u32) {
        if let Some(i) = self.defs().iter().position(|&s| s == slot) {
            self.ids.remove(i);
            self.defs -= 1;
        }
    }
    fn add_ref(&mut self, file: u32) {
        let d = self.defs as usize;
        if let Err(i) = self.ids[d..].binary_search(&file) {
            self.ids.insert(d + i, file);
        }
    }
    fn remove_ref(&mut self, file: u32) {
        let d = self.defs as usize;
        if let Ok(i) = self.ids[d..].binary_search(&file) {
            self.ids.remove(d + i);
        }
    }
    fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }
}

/// Edges computed for one file, applied later under the write lock.
pub struct FileEdges {
    pub file: u32,
    pub imports: Vec<u32>,
    pub edges: Vec<(u32, u32, EdgeKind, f32)>,
    pub unresolved: u32,
}

fn family(l: Lang) -> u8 {
    match l {
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => 1,
        Lang::C | Lang::Cpp => 2,
        Lang::Java | Lang::Kotlin => 3,
        other => 10 + other as u8,
    }
}

fn compatible(r: RefKind, k: NodeKind) -> bool {
    match r {
        RefKind::Call => matches!(k, NodeKind::Function | NodeKind::Method | NodeKind::Class),
        RefKind::Type | RefKind::Inherits | RefKind::Implements => {
            matches!(k, NodeKind::Class | NodeKind::Type)
        }
    }
}

fn edge_kind(r: RefKind) -> EdgeKind {
    match r {
        RefKind::Call => EdgeKind::Calls,
        RefKind::Type => EdgeKind::References,
        RefKind::Inherits => EdgeKind::Inherits,
        RefKind::Implements => EdgeKind::Implements,
    }
}

impl Semantic {
    /// Approximate heap use by part (see terrain_core::heap).
    pub fn heap_parts(&self) -> Vec<terrain_core::heap::Part> {
        use terrain_core::heap::{map, part, vec};
        let facts: usize = self
            .facts
            .values()
            .map(|f| match f {
                Stored::Inline(b) => b.len(),
                Stored::OnDisk(_) => 0,
            })
            .sum();
        let namespaces: usize = self
            .file_namespaces
            .values()
            .map(|v| vec(v) + v.iter().map(|n| n.capacity()).sum::<usize>())
            .sum();
        vec![
            part(
                "facts (defs, refs, imports per file, compact)",
                map(&self.facts) + facts,
            ),
            part(
                "declared namespaces per file",
                map(&self.file_namespaces) + namespaces,
            ),
            part(
                "name index (definitions and references by name)",
                map(&self.names)
                    + self
                        .names
                        .iter()
                        .map(|(k, v)| k.len() + vec(&v.ids))
                        .sum::<usize>(),
            ),
            part("file index (import resolution)", self.files.heap_bytes()),
            part(
                "symbol slots per file",
                map(&self.syms) + self.syms.values().map(vec).sum::<usize>(),
            ),
            part(
                "imports per file",
                map(&self.imports_of) + self.imports_of.values().map(vec).sum::<usize>(),
            ),
        ]
    }

    /// Gives back room the name indexes grew into while indexing (see Graph::shrink_to_fit).
    pub fn shrink_to_fit(&mut self) {
        use terrain_core::graph::exact;
        for v in self.names.values_mut() {
            exact(&mut v.ids);
        }
        for v in self.syms.values_mut() {
            exact(v);
        }
        self.names.shrink_to_fit();
        self.syms.shrink_to_fit();
        self.facts.shrink_to_fit();
        self.imports_of.shrink_to_fit();
    }

    /// The entry for `name`, created if new (allocating the key only then).
    fn name_use(&mut self, name: &str) -> &mut NameUse {
        if !self.names.contains_key(name) {
            self.names.insert(name.into(), NameUse::default());
        }
        self.names.get_mut(name).expect("just inserted")
    }

    fn decode(&self, s: &Stored) -> Option<FileFacts> {
        match s {
            Stored::Inline(b) => FileFacts::decode(b),
            Stored::OnDisk(hash) => {
                let bytes = self.loader.as_ref().and_then(|l| l(hash));
                if bytes.is_none() {
                    eprintln!("facts missing from the store for a file; it stays unresolved until it changes");
                }
                FileFacts::decode(&bytes?)
            }
        }
    }

    /// Moves every file's facts out of memory, keeping only its content hash: after a full
    /// index the facts are needed only when a file is re-resolved, and the store already holds
    /// them under that hash. Files edited later keep theirs in memory again.
    pub fn offload(&mut self, loader: FactLoader, hash_of: impl Fn(u32) -> [u8; 32]) {
        self.loader = Some(loader);
        for (&file, s) in self.facts.iter_mut() {
            if matches!(s, Stored::Inline(_)) {
                *s = Stored::OnDisk(hash_of(file));
            }
        }
    }

    /// A file's facts, decoded (a fresh copy: decode once per use, not per item).
    pub fn facts(&self, file: u32) -> Option<FileFacts> {
        self.decode(self.facts.get(&file)?)
    }

    pub fn has_facts(&self, file: u32) -> bool {
        self.facts.contains_key(&file)
    }

    pub fn files_with_facts(&self) -> Vec<u32> {
        let mut v: Vec<u32> = self.facts.keys().copied().collect();
        v.sort_unstable();
        v
    }

    /// Replaces a file's facts and symbols. Returns the definition names whose presence changed
    /// (added or removed), which decides which other files must be re-resolved.
    pub fn set_facts(
        &mut self,
        g: &mut Graph,
        file: u32,
        facts: Option<Arc<FileFacts>>,
        is_test: bool,
    ) -> HashSet<Box<str>> {
        let path = g.path(file).unwrap_or("").to_string();
        let old = self.facts.remove(&file).and_then(|s| self.decode(&s));
        self.file_namespaces.remove(&file);
        let old_syms = self.syms.remove(&file).unwrap_or_default();
        let mut before: HashMap<(&str, NodeKind), u32> = HashMap::new();
        if let Some(o) = &old {
            for (d, &slot) in o.defs.iter().zip(&old_syms) {
                *before.entry((d.name.as_str(), d.kind)).or_default() += 1;
                if let Some(u) = self.names.get_mut(d.name.as_str()) {
                    u.remove_def(slot);
                    if u.is_empty() {
                        self.names.remove(d.name.as_str());
                    }
                }
            }
            for r in &o.refs {
                if let Some(u) = self.names.get_mut(r.name.as_str()) {
                    u.remove_ref(file);
                    if u.is_empty() {
                        self.names.remove(r.name.as_str());
                    }
                }
            }
            for ns in &o.namespaces {
                if let Some(v) = self.namespaces.get_mut(ns) {
                    v.retain(|p| p != &path);
                }
            }
        }
        let facts = facts.unwrap_or_default();
        let specs: Vec<SymbolSpec> = facts
            .defs
            .iter()
            .map(|d| SymbolSpec {
                kind: d.kind,
                name: d.name.clone(),
                parent: d.parent.map(|p| p as usize),
                start_line: d.start_line,
                end_line: d.end_line,
                flags: (if d.exported { flags::EXPORTED } else { 0 })
                    | (if d.entry || is_test { flags::ENTRY } else { 0 })
                    | (if is_test { flags::TEST } else { 0 }),
            })
            .collect();
        let diff = g.replace_symbols(file, &specs);
        g.set_flag(file, flags::ENTRY, facts.entry || is_test);
        let mut after: HashMap<(&str, NodeKind), u32> = HashMap::new();
        for (d, &slot) in facts.defs.iter().zip(&diff.slots) {
            *after.entry((d.name.as_str(), d.kind)).or_default() += 1;
            self.name_use(&d.name).add_def(slot);
        }
        for r in &facts.refs {
            self.name_use(&r.name).add_ref(file);
        }
        for ns in &facts.namespaces {
            self.namespaces
                .entry(ns.clone())
                .or_default()
                .push(path.clone());
        }
        let mut changed: HashSet<Box<str>> = HashSet::new();
        for (k, n) in &before {
            if after.get(k) != Some(n) {
                changed.insert(k.0.into());
            }
        }
        for (k, n) in &after {
            if before.get(k) != Some(n) {
                changed.insert(k.0.into());
            }
        }
        self.syms.insert(file, diff.slots);
        let empty = facts.defs.is_empty() && facts.refs.is_empty() && facts.imports.is_empty();
        if !empty || old.is_some() {
            if !facts.namespaces.is_empty() {
                self.file_namespaces.insert(file, facts.namespaces.clone());
            }
            self.facts
                .insert(file, Stored::Inline(facts.encode().into_boxed_slice()));
        }
        changed
    }

    /// Forgets a deleted file (the graph already removed its nodes and edges).
    pub fn remove_file(&mut self, g: &mut Graph, file: u32) -> HashSet<Box<str>> {
        let changed = if self.facts.contains_key(&file) {
            self.set_facts(g, file, None, false)
        } else {
            HashSet::new()
        };
        self.facts.remove(&file);
        self.file_namespaces.remove(&file);
        self.syms.remove(&file);
        self.imports_of.remove(&file);
        self.unresolved.remove(&file);
        changed
    }

    /// Files that must be re-resolved after definitions named `names` appeared or disappeared.
    pub fn referencing(&self, names: &HashSet<Box<str>>) -> HashSet<u32> {
        let mut out = HashSet::new();
        for n in names {
            if let Some(u) = self.names.get(n) {
                out.extend(u.refs().iter().copied());
            }
        }
        out
    }

    /// Every import of a file with the workspace files it resolves to (for accuracy checks).
    pub fn import_targets(
        &self,
        g: &Graph,
        file: u32,
    ) -> Vec<(terrain_parse::Import, Vec<String>)> {
        let (Some(facts), Some(from)) = (self.facts(file), g.path(file)) else {
            return Vec::new();
        };
        let ctx = Ctx {
            idx: &self.files,
            project: &self.project,
            namespaces: &self.namespaces,
        };
        let lang = g.node(file).lang;
        facts
            .imports
            .iter()
            .filter(|i| !i.path.starts_with(PATH_PREFIX))
            .map(|i| (i.clone(), imports::resolve(lang, from, i, &ctx)))
            .collect()
    }

    /// Computes a file's edges without mutating anything (safe to run in parallel).
    pub fn compute(&self, g: &Graph, file: u32) -> Option<FileEdges> {
        let facts = self.facts(file)?;
        let syms = self.syms.get(&file)?;
        let from = g.path(file)?;
        let lang = g.node(file).lang;
        let ctx = Ctx {
            idx: &self.files,
            project: &self.project,
            namespaces: &self.namespaces,
        };
        let mut imports = Vec::new();
        let mut unresolved = 0;
        let mut edges = Vec::new();
        for imp in &facts.imports {
            if let Some(p) = imp.path.strip_prefix(PATH_PREFIX) {
                // Tier 3 path mention: relative to the file, then to the workspace root.
                let p = p.trim_start_matches("./");
                let dir = from.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                let cands = [join(dir, p), join("", p)];
                if let Some(t) = cands
                    .iter()
                    .find_map(|c| g.slot_of_path(c.trim_end_matches('/')))
                {
                    if t != file && g.node(t).kind == NodeKind::File {
                        edges.push((file, t, EdgeKind::References, 1.0));
                    }
                }
                continue;
            }
            let targets = imports::resolve(lang, from, imp, &ctx);
            if targets.is_empty() {
                unresolved += 1;
            }
            let w = 1.0 / targets.len().max(1) as f32;
            // Rust `mod foo;` puts foo.rs into the crate: containment, not a dependency (it
            // would otherwise form a cycle with every `use crate::...` back to the parent).
            let kind = if imp.path.starts_with("mod:") {
                EdgeKind::Contains
            } else {
                EdgeKind::Imports
            };
            for t in targets {
                if let Some(slot) = g.slot_of_path(&t) {
                    edges.push((file, slot, kind, w));
                    imports.push(slot);
                }
            }
        }
        imports.sort_unstable();
        imports.dedup();
        let imported: HashSet<u32> = imports.iter().copied().collect();
        let dir = g.node(file).parent;
        let fam = family(lang);
        for r in &facts.refs {
            let Some(cands) = self
                .names
                .get(r.name.as_str())
                .map(|u| u.defs())
                .filter(|d| !d.is_empty())
            else {
                continue;
            };
            let src = r
                .from
                .and_then(|i| syms.get(i as usize).copied())
                .unwrap_or(file);
            let ok = |&&s: &&u32| {
                let n = g.node(s);
                // A file pointing at its own contents (e.g. a C prototype naming a struct in the
                // same header) says nothing about dependencies.
                n.alive()
                    && compatible(r.kind, n.kind)
                    && s != src
                    && !(src == file && n.file == file)
            };
            // Same package: same directory, or the same declared package/namespace (Java and
            // Kotlin keep tests in another source root; C# and PHP namespaces span directories).
            let same_package = |f: u32| {
                g.node(f).parent == dir
                    || (!facts.namespaces.is_empty()
                        && self
                            .file_namespaces
                            .get(&f)
                            .is_some_and(|o| o.iter().any(|n| facts.namespaces.contains(n))))
            };
            let tiers: [Box<dyn Fn(u32) -> bool>; 4] = [
                Box::new(|s| g.node(s).file == file),
                Box::new(|s| imported.contains(&g.node(s).file)),
                Box::new(|s| same_package(g.node(s).file)),
                // Global fallback: free functions and types only. A method needs a receiver, and
                // a receiver from a file never imported is most likely a built-in (`xs.append()`
                // must not resolve to the one user class that happens to define `append`).
                // Qualified calls (`mod.f()`, `x.f()`) are left to the imported tier.
                // Calls only: type names bind through imports (a lone `type T` somewhere must not
                // capture every generic `T`), and very short names are too generic to guess.
                Box::new(|s| {
                    r.kind == RefKind::Call
                        && !r.member
                        && r.name.len() > 2
                        && family(g.node(s).lang) == fam
                        && g.node(s).kind != NodeKind::Method
                }),
            ];
            for (i, tier) in tiers.iter().enumerate() {
                let hit: Vec<u32> = cands
                    .iter()
                    .filter(ok)
                    .copied()
                    .filter(|&s| tier(s))
                    .collect();
                if hit.is_empty() {
                    continue;
                }
                // The global tier only counts when the name is unique.
                let limit = if i == 3 { 1 } else { MAX_CANDIDATES };
                if hit.len() <= limit {
                    let w = if i == 3 { 0.5 } else { 1.0 / hit.len() as f32 };
                    for d in hit {
                        edges.push((src, d, edge_kind(r.kind), w));
                    }
                }
                break;
            }
        }
        Some(FileEdges {
            file,
            imports,
            edges,
            unresolved,
        })
    }

    /// Replaces a file's syntactic edges with freshly computed ones.
    pub fn apply(&mut self, g: &mut Graph, fe: FileEdges) {
        // Everything resolution produced (dependencies and Rust module containment).
        let pred = |e: &EdgeRec| e.conf == Confidence::Syntactic && e.kind != EdgeKind::Cochanges;
        g.clear_file_out_edges(fe.file, pred);
        let rejected = self.rejected.get(&fe.file);
        for (s, d, k, w) in fe.edges {
            if g.get(s).is_some() && g.get(d).is_some() {
                if k == EdgeKind::Calls
                    && rejected.is_some_and(|r| r.contains(&(g.node(s).id, g.node(d).id)))
                {
                    continue;
                }
                g.add_edge(s, d, k, Confidence::Syntactic, w);
            }
        }
        self.unresolved.insert(fe.file, fe.unresolved);
        self.imports_of.insert(fe.file, fe.imports);
    }

    /// Resolves `files` in parallel and applies the results.
    pub fn resolve_files(&mut self, g: &mut Graph, files: &[u32]) {
        let results: Vec<FileEdges> = {
            let me = &*self;
            let gr = &*g;
            files
                .par_iter()
                .filter_map(|&f| me.compute(gr, f))
                .collect()
        };
        for fe in results {
            self.apply(g, fe);
        }
    }
}
