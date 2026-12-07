// Turns visible tile items into renderer input. Pure functions so they can be unit-tested.
import type { Camera } from "./camera.ts";
import type { Label, Line, RectBatch } from "./render/types.ts";
import { contrast, mix, tint, type RGBA, type Theme } from "./render/theme.ts";
import { textOn } from "./lenses.ts";
import { FLAG_DATA, FLAG_GENERATED, FLAG_TEST, KIND_DIR, KIND_FILE, type DecodedTile, type Item } from "./tiles.ts";

/** What decides fills: the theme and the active lens. Selection is drawn as an overlay. */
export interface BaseStyle {
  theme: Theme;
  /** Fill override per item (the active lens), or null for the neutral fill. */
  lensColor: (it: Item) => RGBA | null;
  /** Items to mute (e.g. the Coupling lens mutes everything but partners). */
  muted?: (it: Item) => boolean;
  /** The selection and its shown connections: everything else is dimmed (no lens active). */
  focus?: Focus | null;
  /** Folders drawn as one block at this zoom; their contents are not drawn. */
  blocks?: Block[];
}

export type FocusRole = "self" | "uses" | "usedBy";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The selected node and the connections drawn for it. */
export interface Focus {
  roles: Map<number, FocusRole>;
  /** Rects of focus nodes on the map, so their contents (symbols in a file) keep the role. */
  rects: { rect: Rect; role: FocusRole }[];
  /**
   * Where each connection ends on the map. A connection to a function too small to draw still
   * lights up the file that holds it.
   */
  points?: { x: number; y: number; role: FocusRole }[];
  /** Far ends of every loaded connection, so a folder block lights up for any it holds. */
  allPoints?: { x: number; y: number; role: FocusRole }[];
}

// ------------------------------------------------------------------ folder blocks

/** How much the map shows: folders where files would be unreadable (auto), or one level. */
export type Detail = "auto" | "folders" | "files";

/**
 * Screen area per file, in px², below which a folder is drawn as one block. Auto: files under
 * about 6x6 px are texture, not information. Folders: about 40x40, so a whole repository reads
 * as named folders. Files: never.
 */
export const BLOCK_AREA: Record<Detail, number> = { auto: 36, folders: 1600, files: 0 };

/** Folders of tests, docs or translations: their blocks are faded like the files in them. */
const FADED_DIR = /^(tests?|__tests__|spec|specs|testdata|testing|fixtures|docs?|documentation|locales?|i18n|l10n|translations)$/i;

export interface Block {
  slot: number;
  rect: Rect;
  label: string;
  files: number;
  faded: boolean;
}

/**
 * The folders drawn as blocks at this zoom: the outermost folders (below the top level, which
 * stays a region) whose files would each get less than `minArea` px² on screen.
 */
export function folderBlocks(dirs: Item[], scale: number, minArea: number): Block[] {
  const blocks: Block[] = [];
  if (minArea <= 0) return blocks;
  const fadedRects: Rect[] = [];
  const seen = new Set<number>();
  const s2 = scale * scale;
  for (const d of [...dirs].sort((a, b) => a.depth - b.depth)) {
    if (d.kind !== KIND_DIR || seen.has(d.slot)) continue;
    seen.add(d.slot);
    if (blocks.some((b) => within(d, b.rect))) continue;
    const faded = FADED_DIR.test(d.label) || fadedRects.some((r) => within(d, r));
    if (faded) fadedRects.push(d);
    if (d.depth < 2 || d.files === 0) continue;
    if ((d.w * d.h * s2) / d.files < minArea) {
      blocks.push({ slot: d.slot, rect: { x: d.x, y: d.y, w: d.w, h: d.h }, label: d.label, files: d.files, faded });
    }
  }
  return blocks;
}

function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function holds(r: Rect, x: number, y: number): boolean {
  return x >= r.x && y >= r.y && x <= r.x + r.w && y <= r.y + r.h;
}

/** A block's role in the selection: it holds the selection, or the far end of a connection. */
export function blockRole(b: Block, f: Focus): FocusRole | null {
  const self = f.rects.find((c) => c.role === "self");
  if (self && within({ ...self.rect } as Item, b.rect)) return "self";
  for (const p of f.allPoints ?? f.points ?? []) if (holds(b.rect, p.x, p.y)) return p.role;
  return null;
}

export function blockFill(b: Block, style: BaseStyle): RGBA {
  const t = style.theme;
  if (style.focus) {
    const role = blockRole(b, style.focus);
    if (role === "uses") return tint(t, t.uses);
    if (role === "usedBy") return tint(t, t.usedBy);
    if (role === null) return t.dimFill;
  }
  return b.faded ? t.generatedFill : t.fileFill;
}

const DOC_EXT = /\.(md|mdx|markdown|rst|txt|adoc|asciidoc)$/i;

/** Tests, docs, generated and data files: part of the repository, but not its code. */
export function isFaded(it: Item): boolean {
  if (it.kind === KIND_DIR) return false;
  if (it.flags & (FLAG_TEST | FLAG_GENERATED | FLAG_DATA)) return true;
  return it.kind === KIND_FILE && DOC_EXT.test(it.label);
}

function within(it: Item, r: Rect): boolean {
  const e = 1e-9;
  return it.x >= r.x - e && it.y >= r.y - e && it.x + it.w <= r.x + r.w + e && it.y + it.h <= r.y + r.h + e;
}

/** The item's place in the focus, or null when it is outside (and dimmed). */
export function focusRole(it: Item, f: Focus): FocusRole | null {
  const r = f.roles.get(it.slot);
  if (r) return r;
  if (it.kind === KIND_DIR) return null;
  for (const c of f.rects) if (within(it, c.rect)) return c.role;
  if (it.kind === KIND_FILE && f.points) {
    for (const p of f.points) if (p.x >= it.x && p.y >= it.y && p.x <= it.x + it.w && p.y <= it.y + it.h) return p.role;
  }
  return null;
}

export interface Outline {
  it: Item;
  color: RGBA;
  width: number;
}

/** Must match HEADER in indexer/crates/core/src/layout.rs. */
export const HEADER = 0.055;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Uniform grid of placed label boxes: collision checks touch only nearby cells. */
export class BoxGrid {
  private readonly cells = new Map<number, Box[]>();
  private readonly size: number;
  constructor(size: number) {
    this.size = size;
  }
  private keys(b: Box): number[] {
    const out: number[] = [];
    const x0 = Math.floor(b.x / this.size);
    const x1 = Math.floor((b.x + b.w) / this.size);
    const y0 = Math.floor(b.y / this.size);
    const y1 = Math.floor((b.y + b.h) / this.size);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.push((y + 4096) * 8192 + x + 4096);
    return out;
  }
  free(b: Box): boolean {
    for (const k of this.keys(b)) {
      for (const p of this.cells.get(k) ?? []) {
        if (b.x < p.x + p.w && p.x < b.x + b.w && b.y < p.y + p.h && p.y < b.y + b.h) return false;
      }
    }
    return true;
  }
  add(b: Box): void {
    for (const k of this.keys(b)) {
      let c = this.cells.get(k);
      if (!c) this.cells.set(k, (c = []));
      c.push(b);
    }
  }
}

/** Memoises text widths; labels repeat from frame to frame. Clear when the font changes. */
export class WidthCache {
  private readonly map = new Map<string, number>();
  private readonly measure: (t: string) => number;
  constructor(measure: (t: string) => number) {
    this.measure = measure;
  }
  width(t: string): number {
    let w = this.map.get(t);
    if (w === undefined) {
      if (this.map.size > 50_000) this.map.clear();
      w = this.measure(t);
      this.map.set(t, w);
    }
    return w;
  }
  clear(): void {
    this.map.clear();
  }
}

const kindOrder = (k: number): number => (k === KIND_DIR ? 0 : k === KIND_FILE ? 1 : 2);

/** Painter's order: containers before contents. */
export function sortForPaint(items: Item[]): Item[] {
  return items.sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || a.depth - b.depth || a.slot - b.slot);
}

export function fillFor(it: Item, style: BaseStyle): RGBA {
  const t = style.theme;
  if (it.kind === KIND_DIR) return it.depth <= 1 ? t.dirFill : t.dirFill2;
  const base = it.kind === KIND_FILE ? t.fileFill : t.symbolFill;
  if (style.focus) {
    const role = focusRole(it, style.focus);
    if (role === null) return t.dimFill;
    if (role === "uses") return tint(t, t.uses);
    if (role === "usedBy") return tint(t, t.usedBy);
    return base;
  }
  if (style.muted?.(it)) return t.dimFill;
  return style.lensColor(it) ?? (isFaded(it) ? t.generatedFill : base);
}

/**
 * Edge colour: blocks are separated by gaps, not outlines. Files and symbols take a darker
 * shade of their own fill, which reads as space between them; the top two folder levels keep a
 * background-coloured edge so regions stay distinct; deeper folders draw no edge at all.
 */
export function edgeFor(it: Item, fill: RGBA, theme: Theme): RGBA {
  if (theme.kind.startsWith("high-contrast")) return theme.line;
  if (it.kind === KIND_DIR) return it.depth <= 2 ? theme.background : fill;
  return mix(fill, theme.background, 0.6);
}

/**
 * One tile's batch, in tile-relative units (origin = tile corner, unit = tile size), which is
 * exactly how tiles arrive, so f32 stays precise at any zoom. Items must be in paint order.
 */
export function buildTileBatch(tile: DecodedTile, style: BaseStyle): RectBatch {
  const n = tile.items.length;
  const unit = 1 / 2 ** tile.z;
  const originX = tile.x * unit;
  const originY = tile.y * unit;
  const geom = new Float32Array(n * 4);
  const colors = new Uint8Array(n * 8);
  const stroke = new Float32Array(n);
  const inv = 1 / unit;
  // Blocks touching this tile: they replace their contents.
  const tileRect = { x: originX, y: originY, w: unit, h: unit };
  const blocks = (style.blocks ?? []).filter((b) => intersects(b.rect, tileRect));
  const blockOf = new Map(blocks.map((b) => [b.slot, b]));
  for (let i = 0; i < n; i++) {
    const it = tile.items[i]!;
    const block = blockOf.get(it.slot);
    if (!block && blocks.length && blocks.some((b) => within(it, b.rect))) {
      // Inside a block: an empty rect (the batch keeps one slot per item).
      stroke[i] = 0;
      continue;
    }
    geom[4 * i] = (it.x - originX) * inv;
    geom[4 * i + 1] = (it.y - originY) * inv;
    geom[4 * i + 2] = it.w * inv;
    geom[4 * i + 3] = it.h * inv;
    const fill = block ? blockFill(block, style) : fillFor(it, style);
    colors.set(fill, 8 * i);
    colors.set(block && !style.theme.kind.startsWith("high-contrast") ? style.theme.background : edgeFor(it, fill, style.theme), 8 * i + 4);
    stroke[i] = 1;
  }
  return { originX, originY, unit, count: n, geom, colors, stroke };
}

/** Outlines drawn above all tiles (selection, "you are here", hover, pins); fills are transparent. */
export function buildOverlay(outlines: Outline[], originX: number, originY: number, unit: number): RectBatch {
  const n = outlines.length;
  const geom = new Float32Array(n * 4);
  const colors = new Uint8Array(n * 8);
  const stroke = new Float32Array(n);
  const inv = 1 / unit;
  outlines.forEach((o, i) => {
    geom.set([(o.it.x - originX) * inv, (o.it.y - originY) * inv, o.it.w * inv, o.it.h * inv], 4 * i);
    colors.set(o.color, 8 * i + 4);
    stroke[i] = o.width;
  });
  return { originX, originY, unit, count: n, geom, colors, stroke };
}

export interface LabelContext {
  camera: Camera;
  theme: Theme;
  /** Fill under each item's label (lens colours), to pick a readable label colour. */
  fill?: (it: Item) => RGBA;
  measure: (text: string, size: 11 | 12) => number;
  max: number;
  /** Folder blocks: named with their file count; nothing inside them is named. */
  blocks?: Block[];
  /** While something is selected: only it, its connections and the top folders are named. */
  focus?: Focus | null;
}

/** Fits `text` into `width` px, truncating with an ellipsis; null if fewer than 3 chars fit. */
export function fitText(text: string, width: number, measure: (t: string) => number): string | null {
  if (measure(text) <= width) return text;
  const ell = "…";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(text.slice(0, mid) + ell) <= width) lo = mid;
    else hi = mid - 1;
  }
  return lo >= 3 ? text.slice(0, lo) + ell : null;
}

/**
 * Labels appear only where the whole name fits: a cut-off name is noise. Folders name their
 * header band (the top two levels a size larger, in the foreground colour), files and symbols
 * their top-left corner. Larger items claim space first.
 */
export function buildLabels(items: Item[], ctx: LabelContext): Label[] {
  const { camera, theme } = ctx;
  const out: Label[] = [];
  const W = camera.width;
  const H = camera.height;
  const cands: { it: Item; sx: number; sy: number; sw: number; sh: number }[] = [];
  const blocks = ctx.blocks ?? [];
  const blockSlots = new Map(blocks.map((b) => [b.slot, b]));
  const blockCands: typeof cands = [];
  const v = camera.view;
  const hw = W / 2;
  const hh = H / 2;
  for (const it of items) {
    // Inline world-to-screen: this loop runs per frame over thousands of items.
    const sx = (it.x - v.cx) * v.scale + hw;
    const sy = (it.y - v.cy) * v.scale + hh;
    const sw = it.w * camera.view.scale;
    const sh = it.h * camera.view.scale;
    if (sw < 28 || sh < 14) continue;
    if (sx > W || sy > H || sx + sw < 0 || sy + sh < 0) continue;
    if (blockSlots.has(it.slot)) {
      blockCands.push({ it, sx, sy, sw, sh });
      continue;
    }
    if (blocks.length && blocks.some((b) => within(it, b.rect))) continue;
    if (ctx.focus && !(it.kind === KIND_DIR && it.depth <= 2) && focusRole(it, ctx.focus) === null) continue;
    cands.push({ it, sx, sy, sw, sh });
  }
  // Folders before their contents, then larger first, so the cap keeps the important names.
  cands.sort((a, b) => (a.it.kind === KIND_DIR ? 0 : 1) - (b.it.kind === KIND_DIR ? 0 : 1) || b.sw * b.sh - a.sw * a.sh);
  const placed = new BoxGrid(64);
  // Blocks first: a name and, where there is room, the number of files inside.
  blockCands.sort((a, b) => b.sw * b.sh - a.sw * a.sh);
  for (const { it, sx, sy, sw, sh } of blockCands) {
    if (out.length >= ctx.max) break;
    const b = blockSlots.get(it.slot)!;
    const x = Math.max(sx, 0) + 8;
    const y = Math.max(sy, 0) + 7;
    const avail = Math.min(sx + sw, W) - x - 6;
    const size: 11 | 12 = ctx.measure(it.label, 12) <= avail && sh >= 24 ? 12 : 11;
    const w = ctx.measure(it.label, size);
    if (w > avail || sh < 18) continue;
    const box = { x, y, w, h: size + 2 };
    if (!placed.free(box)) continue;
    placed.add(box);
    const fill = blockFill(b, { theme, lensColor: () => null, focus: ctx.focus });
    const dim = ctx.focus && blockRole(b, ctx.focus) === null;
    out.push({ text: it.label, x, y, color: dim ? theme.muted : textOn(fill, theme), size });
    const count = `${b.files.toLocaleString("en-US")} file${b.files === 1 ? "" : "s"}`;
    const cw = ctx.measure(count, 11);
    const cy = y + size + 4;
    if (sh >= 44 && cw <= avail && cy + 13 <= Math.min(sy + sh, H) - 4) {
      const cb = { x, y: cy, w: cw, h: 13 };
      if (placed.free(cb)) {
        placed.add(cb);
        const muted = contrast(theme.muted, fill) >= 4.5 ? theme.muted : textOn(fill, theme);
        out.push({ text: count, x, y: cy, color: muted, size: 11 });
      }
    }
  }
  // A name repeated across the map ("tests.py" in every test folder) says nothing: once only.
  const used = new Set<string>();
  for (const c of cands) {
    if (out.length >= ctx.max) break;
    const { it, sx, sy, sw, sh } = c;
    const isDir = it.kind === KIND_DIR;
    const band = isDir ? Math.min(sh * HEADER, sw * 0.15) + Math.min(sw, sh) * 0.008 : sh;
    // Top folders are named even when their header band is thin: over their contents, which
    // are quiet enough to read through.
    if (isDir && band < 12 && !(it.depth <= 2 && sh >= 40)) continue;
    if (!isDir && used.has(it.label)) continue;
    const size: 11 | 12 = isDir && it.depth <= 2 ? 12 : 11;
    // Keep labels on screen when the rect is larger than the viewport.
    const x = Math.max(sx, 0) + (isDir ? 6 : 5);
    const y = Math.max(sy, 0) + (isDir ? Math.max(0, (Math.min(band, 22) - size) / 2) + 1 : 3);
    const avail = Math.min(sx + sw, W) - x - 4;
    const w = ctx.measure(it.label, size);
    if (w > avail) continue;
    const box = { x, y, w, h: size + 2 };
    if (!placed.free(box)) continue;
    placed.add(box);
    if (!isDir) used.add(it.label);
    let color: RGBA;
    // While something is selected, folder names step back so the focus reads first.
    if (isDir) color = it.depth <= 2 && !ctx.focus ? theme.foreground : theme.muted;
    else {
      // On a lens colour the label takes whichever of the theme's text and background reads better.
      const fill = ctx.fill?.(it);
      color = fill ? textOn(fill, theme) : theme.foreground;
      // Faded files get the quieter text colour where it still reads.
      if (fill && isFaded(it) && !ctx.focus && contrast(theme.muted, fill) >= 4.5) color = theme.muted;
    }
    out.push({ text: it.label, x, y, color, size });
  }
  return out;
}

/** "You are here" marker: an accent tab on the top-left corner of the current node. */
export function hereMarker(it: Item | undefined, camera: Camera, theme: Theme): Line[] {
  if (!it) return [];
  const [sx, sy] = camera.toScreen(it.x, it.y);
  const x = Math.round(Math.max(sx, 0));
  const y = Math.round(Math.max(sy, 0));
  return [{ points: [x, y + 4, x + 10, y + 4], color: theme.accent, width: 8, style: 0 }];
}

/** Two short strokes at a polyline's end, pointing along its last segment. */
export function arrowHead(points: number[], color: Line["color"]): Line[] {
  const n = points.length;
  if (n < 4) return [];
  const x = points[n - 2]!;
  const y = points[n - 1]!;
  // Direction from a point a little way back, so tiny final segments do not skew the head.
  let i = n - 4;
  while (i > 0 && Math.hypot(x - points[i]!, y - points[i + 1]!) < 8) i -= 2;
  const dx = x - points[i]!;
  const dy = y - points[i + 1]!;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return [];
  const ux = dx / len;
  const uy = dy / len;
  const size = 7;
  const wing = (s: number): Line => ({
    points: [x - size * ux - s * size * 0.55 * uy, y - size * uy + s * size * 0.55 * ux, x, y],
    color,
    width: 1.5,
    style: 0,
  });
  return [wing(1), wing(-1)];
}

/** A gentle arc from `a` to `b` in screen space, bending to the left of the direction of travel. */
export function curve(a: [number, number], b: [number, number], steps = 24): number[] {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const bend = 0.15;
  const cx = (a[0] + b[0]) / 2 + dy * bend;
  const cy = (a[1] + b[1]) / 2 - dx * bend;
  const out: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    out.push(u * u * a[0] + 2 * u * t * cx + t * t * b[0], u * u * a[1] + 2 * u * t * cy + t * t * b[1]);
  }
  return out;
}
