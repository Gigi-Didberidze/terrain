// Neighbourhood and Path views: a small node-link diagram drawn with the map's renderer.
// Reads left to right: everything on the left uses what is to its right. Selection is shared
// with the map; edge styles follow confidence (solid confirmed, dashed name-matched, dotted
// history), and colours follow the map's edges (purple uses, orange used by).
import type { NeighbourhoodResult, NodeRef, PathResult } from "../../protocol/generated/protocol.ts";
import { Camera } from "./camera.ts";
import { BOX_H, layered, type Layered } from "./layout/layered.ts";
import { mix, type RGBA, type Theme } from "./render/theme.ts";
import type { Frame, Label, Line, RectBatch } from "./render/types.ts";
import { fitText } from "./scene.ts";

export type GraphKind = "neighbourhood" | "path";

export interface GraphNode {
  slot: number;
  ref: NodeRef;
  column: number;
  load: number;
  /** Second label line in the hover card, e.g. "used by 12 · uses 3". */
  detail: string;
  /** Second line on the card: kind and where it lives. */
  sub: string;
  /** Tests: drawn quieter, like on the map. */
  faded: boolean;
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec|testing)\/|(^|\/)test_[^/]*$|_test\.[a-z]+$|\.(test|spec)\.[a-z]+$/i;

/** "class · db/models/query.py", keeping the end of long paths. */
function subLine(n: NodeRef): string {
  const parts = n.path.split("/");
  const short = parts.length > 3 ? parts.slice(-3).join("/") : n.path;
  if (n.kind === "file") return parts.length > 1 ? `file in ${parts.slice(-3, -1).join("/")}` : "file";
  if (n.kind === "dir") return "folder";
  return `${n.kind} · ${short}`;
}

export interface GraphEdge {
  from: number;
  to: number;
  /** 0 solid (confirmed), 1 dashed (name-matched), 2 dotted (history). */
  style: 0 | 1 | 2;
  /** True for edges into the centre's side (left of it): drawn as "used by". */
  usedBy: boolean;
}

export interface GraphModel {
  kind: GraphKind;
  title: string;
  /** The centre (Neighbourhood) or the start (Path). */
  focus: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Column captions, by column. */
  captions: Map<number, string>;
  /** One line for the legend. */
  summary: string;
}

const MIN_W = 150;
const MAX_W = 260;
/** Label sizes on a card: the name, then the kind and path. */
const LABEL = 12;
const PAD = 10;

const styleOf = (c: string): 0 | 1 | 2 => (c === "semantic" ? 0 : c === "historical" ? 2 : 1);
const count = (shown: number, total: number) => (total > shown ? `${shown} of ${total.toLocaleString("en-US")}` : `${total.toLocaleString("en-US")}`);

/** Cards per column: the nearest columns hold the strongest few, the outer ones fewer. */
const PER_COLUMN: Record<number, number> = { 0: 5, 1: 8, 3: 8, 4: 5 };

/**
 * Keeps the strongest few of each column (the indexer sends them strongest first), and in the
 * outer columns only nodes linked to a kept node, so the diagram fits a panel and reads at a
 * glance. Columns state how many there are in all.
 */
function trim(r: NeighbourhoodResult): NeighbourhoodResult {
  const keep = new Set<number>([r.centre]);
  const taken = new Map<number, number>();
  const linked = (slot: number) => r.edges.some((e) => (e.from === slot && keep.has(e.to)) || (e.to === slot && keep.has(e.from)));
  for (const col of [1, 3, 0, 4]) {
    for (const n of r.nodes) {
      if (n.column !== col) continue;
      if ((taken.get(col) ?? 0) >= (PER_COLUMN[col] ?? 8)) break;
      if ((col === 0 || col === 4) && !linked(n.node.slot)) continue;
      keep.add(n.node.slot);
      taken.set(col, (taken.get(col) ?? 0) + 1);
    }
  }
  return { ...r, nodes: r.nodes.filter((n) => keep.has(n.node.slot)), edges: r.edges.filter((e) => keep.has(e.from) && keep.has(e.to)) };
}

export function neighbourhoodModel(full: NeighbourhoodResult): GraphModel {
  const r = trim(full);
  const nodes = r.nodes.map((n) => ({
    slot: n.node.slot,
    ref: n.node,
    column: n.column,
    load: n.load,
    detail: `used by ${n.inCount.toLocaleString("en-US")} · uses ${n.outCount.toLocaleString("en-US")}`,
    sub: subLine(n.node),
    faded: TEST_PATH.test(n.node.path),
  }));
  const col = new Map(nodes.map((n) => [n.slot, n.column]));
  const edges = r.edges.map((e) => ({ from: e.from, to: e.to, style: styleOf(e.confidence), usedBy: (col.get(e.to) ?? 2) <= 2 }));
  const per = (c: number) => nodes.filter((n) => n.column === c).length;
  const centre = nodes.find((n) => n.slot === r.centre);
  const captions = new Map<number, string>([
    [0, per(0) ? "Used by those" : ""],
    [1, per(1) || r.dependents ? `Used by (${count(per(1), r.dependents)})` : "Used by nothing"],
    [2, ""],
    [3, per(3) || r.dependencies ? `Uses (${count(per(3), r.dependencies)})` : "Uses nothing"],
    [4, per(4) ? "Then uses" : ""],
  ]);
  return {
    kind: "neighbourhood",
    title: centre ? centre.ref.name : "",
    focus: r.centre,
    nodes,
    edges,
    captions,
    summary: `${r.dependents.toLocaleString("en-US")} use it, it uses ${r.dependencies.toLocaleString("en-US")}. Things on the left use things on their right.`,
  };
}

export function pathModel(r: PathResult): GraphModel {
  const seen = new Map<number, GraphNode>();
  const edges: GraphEdge[] = [];
  const edgeKeys = new Set<string>();
  const last = Math.max(1, ...r.paths.map((p) => p.nodes.length - 1));
  for (const p of r.paths) {
    p.nodes.forEach((n, i) => {
      // The two ends share a column across paths; the rest keep their step along the path.
      const column = i === p.nodes.length - 1 ? last : i;
      const prev = seen.get(n.slot);
      if (!prev) seen.set(n.slot, { slot: n.slot, ref: n, column, load: 0, detail: "", sub: subLine(n), faded: TEST_PATH.test(n.path) });
      else prev.column = Math.max(prev.column, column);
      if (i > 0) {
        const from = p.nodes[i - 1]!.slot;
        const key = `${from}>${n.slot}`;
        if (!edgeKeys.has(key)) {
          edgeKeys.add(key);
          edges.push({ from, to: n.slot, style: 1, usedBy: false });
        }
      }
    });
  }
  const [a, b] = r.reversed ? [r.to, r.from] : [r.from, r.to];
  const summary = !r.paths.length
    ? `No dependency chain between ${r.from.name} and ${r.to.name}, in either direction`
    : `${a.name} uses ${b.name} in ${r.paths[0]!.nodes.length - 1} step${r.paths[0]!.nodes.length > 2 ? "s" : ""}, shown by ${r.paths.length === 1 ? "the shortest chain" : `the ${r.paths.length} shortest chains`}${r.reversed ? " (the other way round from what was asked)" : ""}.`;
  return {
    kind: "path",
    title: `${a.name} to ${b.name}`,
    focus: a.slot,
    nodes: [...seen.values()],
    edges,
    captions: new Map(),
    summary,
  };
}

export class GraphView {
  readonly camera = new Camera();
  model: GraphModel | null = null;
  private layout: Layered | null = null;
  private labelsFor = new Map<number, string>();
  private subsFor = new Map<number, string>();
  private measure: (t: string) => number = (t) => t.length * 7;

  constructor() {
    this.camera.view = { cx: 0, cy: 0, scale: 1 };
    this.camera.minScale = 0.15;
    this.camera.maxScale = 4;
  }

  set(model: GraphModel, measure: (t: string) => number): void {
    this.model = model;
    this.measure = measure;
    this.labelsFor.clear();
    this.subsFor.clear();
    const nodes = model.nodes.map((n, i) => {
      const w = Math.min(MAX_W, Math.max(MIN_W, measure(n.ref.name) * 1.1 + 2 * PAD, measure(n.sub) + 2 * PAD));
      return { id: n.slot, column: n.column, width: w, rank: i };
    });
    this.layout = layered(nodes, model.edges);
    for (const n of model.nodes) {
      const p = this.layout.nodes.get(n.slot)!;
      this.labelsFor.set(n.slot, fitText(n.ref.name, (p.w - 2 * PAD) / 1.1, measure) ?? "");
      this.subsFor.set(n.slot, fitText(n.sub, p.w - 2 * PAD, measure) ?? "");
    }
  }

  /**
   * Fits the diagram, but never below zoom 1, where labels fit their boxes: a diagram
   * wider than the panel is centred on its focus and panned instead of shrunk.
   */
  fit(animate: boolean): void {
    if (!this.layout || !this.model) return;
    const b = this.layout.bounds;
    // Leave room for captions above and the legend below.
    const r = { x: b.x - 24, y: b.y - 44, w: b.w + 48, h: b.h + 64 };
    const v = this.camera.fitView(r, 0.02);
    v.scale = Math.min(1.25, v.scale);
    if (v.scale < 1) {
      v.scale = 1;
      const f = this.layout.nodes.get(this.model.focus);
      if (f && b.w * v.scale > this.camera.width) v.cx = f.x + f.w / 2;
    }
    if (animate) this.camera.animateTo(v);
    else this.camera.jumpTo(v);
  }

  has(slot: number): boolean {
    return !!this.layout?.nodes.has(slot);
  }

  hit(sx: number, sy: number): number | null {
    if (!this.layout) return null;
    const [x, y] = this.camera.toWorld(sx, sy);
    for (const p of this.layout.nodes.values()) if (x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h) return p.id;
    return null;
  }

  node(slot: number): GraphNode | undefined {
    return this.model?.nodes.find((n) => n.slot === slot);
  }

  /** Arrow keys: up/down within a column, left/right along edges (nearest by height). */
  move(from: number, dx: number, dy: number): number | null {
    const l = this.layout;
    const m = this.model;
    if (!l || !m) return null;
    const p = l.nodes.get(from);
    if (!p) return m.focus;
    if (dy) {
      const col = l.columns.find((c) => c.includes(from))!;
      return col[col.indexOf(from) + dy] ?? null;
    }
    const linked = m.edges
      .filter((e) => (dx > 0 ? e.from === from : e.to === from))
      .map((e) => (dx > 0 ? e.to : e.from));
    const candidates = linked.length ? linked : [...l.nodes.values()].filter((q) => q.column === p.column + dx).map((q) => q.id);
    let best: number | null = null;
    let bestD = Infinity;
    for (const c of candidates) {
      const q = l.nodes.get(c);
      if (!q) continue;
      const d = Math.abs(q.y - p.y) + Math.abs(q.column - p.column) * 1000;
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    return best;
  }

  /** Frame for the renderer. `selected` gets the accent outline; `hover` a quiet one. */
  frame(theme: Theme, selected: number | null, hover: number | null, highlight: ReadonlySet<number>): Frame {
    const l = this.layout;
    const m = this.model;
    const cam = this.camera;
    const empty: Frame = { view: cam.view, background: theme.background, tiles: [], overlay: null, labels: [], lines: [] };
    if (!l || !m) return empty;
    const nodes = [...l.nodes.values()];
    const geom = new Float32Array(nodes.length * 4);
    const colors = new Uint8Array(nodes.length * 8);
    const stroke = new Float32Array(nodes.length);
    const card = mix(theme.background, theme.foreground, theme.kind === "light" ? 0.04 : 0.06);
    const quiet = mix(theme.background, theme.foreground, theme.kind === "light" ? 0.02 : 0.03);
    const hc = theme.kind.startsWith("high-contrast");
    nodes.forEach((p, i) => {
      geom.set([p.x, p.y, p.w, p.h], 4 * i);
      const n = this.node(p.id)!;
      const isFocus = p.id === m.focus;
      const fill = hc ? theme.background : isFocus ? mix(card, theme.foreground, 0.04) : n.faded ? quiet : card;
      const line: RGBA =
        p.id === selected ? theme.accent : highlight.has(p.id) ? theme.foreground : p.id === hover ? mix(theme.line, theme.foreground, 0.5) : hc ? theme.line : mix(fill, theme.foreground, 0.12);
      colors.set(fill, 8 * i);
      colors.set(line, 8 * i + 4);
      stroke[i] = p.id === selected || isFocus ? 2 : 1;
    });
    const overlay: RectBatch = { originX: 0, originY: 0, unit: 1, count: nodes.length, geom, colors, stroke };

    const labels: Label[] = [];
    const scale = cam.view.scale;
    // Two lines while cards are tall enough; the name alone below that; nothing when tiny.
    const two = BOX_H * scale >= 40;
    if (BOX_H * scale >= 16) {
      for (const p of nodes) {
        const n = this.node(p.id)!;
        let text = this.labelsFor.get(p.id);
        let sub = this.subsFor.get(p.id);
        if (scale < 1) {
          text = fitText(n.ref.name, (p.w * scale - 2 * PAD * scale) / 1.1, this.measure) ?? "";
          sub = fitText(n.sub, p.w * scale - 2 * PAD * scale, this.measure) ?? "";
        }
        if (!text) continue;
        const [sx, sy] = cam.toScreen(p.x + PAD, p.y);
        const h = BOX_H * scale;
        const nameColor = n.faded && !hc ? mix(theme.foreground, theme.muted, 0.6) : theme.foreground;
        if (two && sub) {
          labels.push({ text, x: sx, y: sy + h / 2 - 15, color: nameColor, size: LABEL });
          labels.push({ text: sub, x: sx, y: sy + h / 2 + 2, color: theme.muted, size: 11 });
        } else labels.push({ text, x: sx, y: sy + (h - LABEL) / 2, color: nameColor, size: LABEL });
      }
    }
    for (const [c, text] of m.captions) {
      const col = l.columnX.get(c);
      if (!text || !col) continue;
      const [sx, sy] = cam.toScreen(col.x, l.bounds.y - 30);
      labels.push({ text, x: sx, y: sy, color: theme.muted, size: 12 });
    }

    const lines: Line[] = [];
    const uses = [...theme.uses.slice(0, 3), 210] as RGBA;
    const usedBy = [...theme.usedBy.slice(0, 3), 210] as RGBA;
    for (const e of m.edges) {
      const a = l.nodes.get(e.from);
      const b = l.nodes.get(e.to);
      if (!a || !b) continue;
      const focused = selected !== null && (e.from === selected || e.to === selected);
      const color = e.usedBy ? usedBy : uses;
      lines.push({
        points: curve(cam, a.x + a.w, a.y + a.h / 2, b.x, b.y + b.h / 2),
        color: focused ? color : ([color[0], color[1], color[2], 120] as RGBA),
        width: focused ? 1.5 : 1,
        style: e.style === 1 ? 0 : e.style,
      });
    }
    return { view: cam.view, background: theme.background, tiles: [], overlay, labels, lines };
  }
}

/** A horizontal S-curve between two box sides, in CSS px. */
function curve(cam: Camera, x0: number, y0: number, x1: number, y1: number): number[] {
  const pts: number[] = [];
  const dx = Math.max(24, (x1 - x0) / 2);
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    const u = 1 - t;
    const x = u * u * u * x0 + 3 * u * u * t * (x0 + dx) + 3 * u * t * t * (x1 - dx) + t * t * t * x1;
    const y = u * u * u * y0 + 3 * u * u * t * y0 + 3 * u * t * t * y1 + t * t * t * y1;
    const [sx, sy] = cam.toScreen(x, y);
    pts.push(sx, sy);
  }
  return pts;
}
