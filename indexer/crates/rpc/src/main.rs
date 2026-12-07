//! terrain-indexer: the out-of-process indexer for the Terrain VS Code extension.
//! Speaks JSON-RPC 2.0 over stdio with LSP-style framing.

mod cli;
mod protocol;
mod rpc;
mod server;
mod transport;

use std::io::{self, BufReader};
use std::sync::mpsc;

/// mimalloc instead of the system allocator: parsing is allocation-heavy and the Windows heap
/// serialises threads (see DECISIONS.md D19).
#[cfg(not(feature = "alloc-stats"))]
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

/// Measurement builds (`--features alloc-stats`): mimalloc plus a count of live bytes, so memory
/// can be attributed without relying on the OS's resident-size figure (macOS keeps returned
/// pages resident until it needs them). One shared atomic: too slow for normal builds.
#[cfg(feature = "alloc-stats")]
mod counting {
    use std::alloc::{GlobalAlloc, Layout};
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
    pub static LIVE: AtomicUsize = AtomicUsize::new(0);
    pub struct Counting;
    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, l: Layout) -> *mut u8 {
            let p = unsafe { mimalloc::MiMalloc.alloc(l) };
            if !p.is_null() {
                LIVE.fetch_add(
                    unsafe { libmimalloc_sys::mi_usable_size(p.cast()) },
                    Relaxed,
                );
            }
            p
        }
        unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
            LIVE.fetch_sub(
                unsafe { libmimalloc_sys::mi_usable_size(p.cast()) },
                Relaxed,
            );
            unsafe { mimalloc::MiMalloc.dealloc(p, l) }
        }
        unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
            let old = unsafe { libmimalloc_sys::mi_usable_size(p.cast()) };
            let q = unsafe { mimalloc::MiMalloc.realloc(p, l, new) };
            if !q.is_null() {
                LIVE.fetch_sub(old, Relaxed);
                LIVE.fetch_add(
                    unsafe { libmimalloc_sys::mi_usable_size(q.cast()) },
                    Relaxed,
                );
            }
            q
        }
    }
    #[global_allocator]
    static GLOBAL: Counting = Counting;
}

/// Bytes currently allocated (Rust and tree-sitter), in measurement builds only.
pub fn live_bytes() -> Option<usize> {
    #[cfg(feature = "alloc-stats")]
    return Some(counting::LIVE.load(std::sync::atomic::Ordering::Relaxed));
    #[cfg(not(feature = "alloc-stats"))]
    None
}

/// Routes tree-sitter's C allocations to mimalloc too. Must run before any parser exists.
fn use_mimalloc_for_tree_sitter() {
    use std::ffi::c_void;
    #[cfg(feature = "alloc-stats")]
    fn track(p: *mut c_void, add: bool) {
        use std::sync::atomic::Ordering::Relaxed;
        if p.is_null() {
            return;
        }
        let n = unsafe { libmimalloc_sys::mi_usable_size(p.cast()) };
        if add {
            counting::LIVE.fetch_add(n, Relaxed);
        } else {
            counting::LIVE.fetch_sub(n, Relaxed);
        }
    }
    #[cfg(not(feature = "alloc-stats"))]
    fn track(_: *mut c_void, _: bool) {}
    unsafe extern "C" fn malloc(size: usize) -> *mut c_void {
        let p = unsafe { libmimalloc_sys::mi_malloc(size).cast() };
        track(p, true);
        p
    }
    unsafe extern "C" fn calloc(n: usize, size: usize) -> *mut c_void {
        let p = unsafe { libmimalloc_sys::mi_calloc(n, size).cast() };
        track(p, true);
        p
    }
    unsafe extern "C" fn realloc(p: *mut c_void, size: usize) -> *mut c_void {
        track(p, false);
        let q = unsafe { libmimalloc_sys::mi_realloc(p.cast(), size).cast() };
        track(q, true);
        q
    }
    unsafe extern "C" fn free(p: *mut c_void) {
        track(p, false);
        unsafe { libmimalloc_sys::mi_free(p.cast()) }
    }
    // SAFETY: called once at startup, before any tree-sitter object is allocated.
    unsafe {
        tree_sitter::set_allocator(Some(tree_sitter::Allocator {
            malloc,
            calloc,
            realloc,
            free,
        }))
    };
}

/// Returns memory freed after indexing to the operating system. mimalloc keeps freed pages in
/// per-thread heaps for reuse; parsing peaks on every worker thread, so each one collects its
/// own heap (a forced collect on one thread does not reach the others).
pub fn release_memory() {
    terrain_engine::release_parsers();
    rayon::broadcast(|_| unsafe { libmimalloc_sys::mi_collect(true) });
    unsafe { libmimalloc_sys::mi_collect(true) };
}

/// (current RSS, peak RSS, memory mimalloc has committed now, its peak), in bytes.
pub fn allocator_info() -> [usize; 4] {
    let (mut e, mut u, mut s, mut rss, mut peak_rss, mut commit, mut peak_commit, mut faults) =
        (0, 0, 0, 0, 0, 0, 0, 0);
    unsafe {
        libmimalloc_sys::mi_process_info(
            &mut e,
            &mut u,
            &mut s,
            &mut rss,
            &mut peak_rss,
            &mut commit,
            &mut peak_commit,
            &mut faults,
        )
    };
    [rss, peak_rss, commit, peak_commit]
}

fn main() {
    use_mimalloc_for_tree_sitter();
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version") {
        println!("terrain-indexer {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    match args.get(1).map(String::as_str) {
        Some("index") => return cli::index(&args[2..]),
        Some("imports") => return cli::imports(&args[2..]),
        Some("analyse") => return cli::analyse(&args[2..]),
        Some("cycles") => return cli::cycles(&args[2..]),
        Some("history") => return cli::history(&args[2..]),
        Some("search") => return cli::search(&args[2..]),
        _ => {}
    }

    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    let writer = std::thread::Builder::new()
        .name("rpc-writer".into())
        .spawn(move || {
            let stdout = io::stdout();
            let mut out = io::BufWriter::new(stdout.lock());
            for msg in rx {
                if transport::write_message(&mut out, &msg).is_err() {
                    break;
                }
            }
        })
        .expect("spawn writer");

    let outbox = rpc::Outbox(tx);
    let mut server = server::Server::new(outbox);
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    while let Ok(Some(body)) = transport::read_message(&mut reader) {
        if server.handle_raw(&body) == server::Flow::Exit {
            break;
        }
    }
    drop(server);
    let _ = writer.join();
}
