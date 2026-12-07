import { test } from "node:test";
import assert from "node:assert/strict";
import { arrowHead, BLOCK_AREA, blockRole, buildLabels, buildTileBatch, curve, edgeFor, fillFor, fitText, focusRole, folderBlocks, isFaded, sortForPaint, type Focus } from "../src/scene.ts";
import { Camera } from "../src/camera.ts";
import type { Theme } from "../src/render/theme.ts";
import { Quadtree } from "../src/layout/quadtree.ts";
import type { Item } from "../src/tiles.ts";

const mono = (t: string) => t.length * 7;

test("fitText truncates with an ellipsis and refuses tiny fits", () => {
  assert.equal(fitText("arrays.ts", 100, mono), "arrays.ts");
  assert.equal(fitText("arraysFind.ts", 50, mono), "arrays…");
  assert.equal(fitText("arraysFind.ts", 20, mono), null);
});

const item = (slot: number, kind: number, depth: number, x = 0, y = 0, w = 1, h = 1): Item => ({
  slot, kind, depth, x, y, w, h, flags: 0, files: 0, label: "", community: 0, owner: 0, load: 0, churn: 0,
});

test("paint order puts containers before contents", () => {
  const order = sortForPaint([item(1, 4, 3), item(2, 1, 2), item(3, 0, 1), item(4, 0, 0)]).map((i) => i.slot);
  assert.deepEqual(order, [4, 3, 2, 1]);
});

test("quadtree finds every item containing a point", () => {
  const q = new Quadtree<Item>();
  const items: Item[] = [];
  for (let i = 0; i < 500; i++) {
    const it = item(i, 1, 0, (i % 25) / 25, Math.floor(i / 25) / 25, 1 / 25, 1 / 25);
    items.push(it);
    q.insert(it);
  }
  const big = item(999, 0, 0, 0, 0, 1, 1);
  q.insert(big);
  for (const [px, py] of [[0.01, 0.01], [0.5, 0.5], [0.99, 0.75]] as const) {
    const expect = [...items, big].filter((i) => px >= i.x && px < i.x + i.w && py >= i.y && py < i.y + i.h).map((i) => i.slot).sort();
    assert.deepEqual(q.at(px, py).map((i) => i.slot).sort(), expect);
  }
});

const c = (v: number): [number, number, number, number] => [v, v, v, 255];
const theme = {
  kind: "dark", background: c(0), foreground: c(255), muted: c(150), line: c(60), accent: [0, 0, 255, 255],
  dirFill: c(5), dirFill2: c(8), fileFill: c(18), symbolFill: c(30), generatedFill: c(9), dimFill: c(7),
  uses: [0, 128, 255, 255], usedBy: [255, 128, 0, 255], categorical: [], rampHigh: c(1), churnHigh: c(1),
  coupling: c(1), hiddenCoupling: c(1), changed: c(1), editorFont: "monospace", uiFont: "sans-serif",
} as unknown as Theme;
const plain = { theme, lensColor: () => null };
const named = (it: Item, label: string, flags = 0): Item => ({ ...it, label, flags });

test("tests, docs, generated and data files are faded; code and folders are not", () => {
  assert.equal(isFaded(named(item(1, 1, 2), "query.py")), false);
  assert.equal(isFaded(named(item(1, 1, 2), "README.md")), true);
  assert.equal(isFaded(named(item(1, 1, 2), "tests.py", 1 << 3)), true);
  assert.equal(isFaded(named(item(1, 1, 2), "schema.json", 1 << 7)), true);
  assert.equal(isFaded(named(item(1, 0, 1), "docs.txt")), false);
  assert.deepEqual(fillFor(named(item(1, 1, 2), "README.md"), plain), theme.generatedFill);
  assert.deepEqual(fillFor(named(item(1, 1, 2), "query.py"), plain), theme.fileFill);
});

test("top-level folders and the rest get their own shades", () => {
  assert.deepEqual(fillFor(item(1, 0, 1), plain), theme.dirFill);
  assert.deepEqual(fillFor(item(1, 0, 2), plain), theme.dirFill2);
  assert.deepEqual(fillFor(item(1, 0, 5), plain), theme.dirFill2);
});

test("blocks are separated by gaps: only the top two folder levels draw a visible edge", () => {
  assert.deepEqual(edgeFor(item(1, 0, 1), theme.dirFill, theme), theme.background);
  assert.deepEqual(edgeFor(item(1, 0, 2), theme.dirFill2, theme), theme.background);
  assert.deepEqual(edgeFor(item(1, 0, 3), theme.dirFill2, theme), theme.dirFill2);
  // A file's edge is a darker shade of its own fill, never the old line colour.
  const e = edgeFor(item(1, 1, 3), c(100), theme);
  assert.ok(e[0] < 100 && e[0] > 0);
  assert.deepEqual(edgeFor(item(1, 1, 3), c(100), { ...theme, kind: "high-contrast" }), theme.line);
});

test("a selection dims everything but itself, its connections and their contents", () => {
  const file = item(10, 1, 3, 0, 0, 0.5, 0.5);
  const inside = item(11, 4, 4, 0.1, 0.1, 0.1, 0.1);
  const user = item(20, 1, 3, 0.6, 0, 0.2, 0.2);
  const dep = item(30, 1, 3, 0.6, 0.6, 0.2, 0.2);
  const other = item(40, 1, 3, 0.9, 0.9, 0.05, 0.05);
  const focus: Focus = {
    roles: new Map([[10, "self"], [20, "usedBy"], [30, "uses"]]),
    rects: [{ rect: { x: 0, y: 0, w: 0.5, h: 0.5 }, role: "self" }],
  };
  assert.equal(focusRole(inside, focus), "self");
  assert.equal(focusRole(other, focus), null);
  const style = { ...plain, focus };
  assert.deepEqual(fillFor(file, style), theme.fileFill);
  assert.deepEqual(fillFor(other, style), theme.dimFill);
  assert.notDeepEqual(fillFor(user, style), fillFor(dep, style));
  // Folders keep their fill so the regions stay readable.
  assert.deepEqual(fillFor(item(1, 0, 1), style), theme.dirFill);
});

test("labels show whole names only, and only focus names while something is selected", () => {
  const cam = new Camera();
  cam.resize(400, 400);
  cam.jumpTo({ cx: 0.5, cy: 0.5, scale: 400 });
  const measure = (t: string) => t.length * 7;
  const ctx = { camera: cam, theme, measure, max: 100 };
  const fits = named(item(1, 1, 3, 0, 0, 0.5, 0.2), "short.py");
  const long = named(item(2, 1, 3, 0, 0.5, 0.1, 0.2), "a_very_long_file_name.py");
  const texts = buildLabels([fits, long], ctx).map((l) => l.text);
  assert.deepEqual(texts, ["short.py"]);
  const focus: Focus = { roles: new Map([[2, "self"]]), rects: [] };
  const wide = named(item(2, 1, 3, 0, 0.5, 1, 0.2), "a_very_long_file_name.py");
  assert.deepEqual(buildLabels([fits, wide], { ...ctx, focus }).map((l) => l.text), ["a_very_long_file_name.py"]);
});

test("arrowheads point along the curve's last segment", () => {
  const [a, b] = arrowHead([0, 0, 100, 0], [1, 2, 3, 255]);
  assert.ok(a && b);
  // Both wings end at the tip and start behind it, one on each side.
  assert.deepEqual(a.points.slice(2), [100, 0]);
  assert.ok(a.points[0]! < 100 && b.points[0]! < 100);
  assert.ok(Math.sign(a.points[1]!) === -Math.sign(b.points[1]!));
  assert.deepEqual(arrowHead([5, 5], [1, 2, 3, 255]), []);
});

test("a connection to something too small to draw lights up the file that holds it", () => {
  const holder = item(50, 1, 3, 0.6, 0.6, 0.1, 0.1);
  const focus: Focus = { roles: new Map([[10, "self"]]), rects: [], points: [{ x: 0.65, y: 0.65, role: "uses" }] };
  assert.equal(focusRole(holder, focus), "uses");
  assert.equal(focusRole(item(51, 1, 3, 0.8, 0.8, 0.1, 0.1), focus), null);
  // Folders never take a role from a point inside them.
  assert.equal(focusRole(item(52, 0, 2, 0, 0, 1, 1), focus), null);
});

const dir = (slot: number, depth: number, x: number, y: number, w: number, h: number, files: number, label = "d"): Item => ({
  ...item(slot, 0, depth, x, y, w, h), files, label,
});

test("folders become blocks where their files would be too small to read", () => {
  // At scale 1000 px per unit: a 0.1 x 0.1 folder is 10,000 px².
  const top = dir(1, 1, 0, 0, 1, 1, 400, "src");
  const dense = dir(2, 2, 0, 0, 0.1, 0.1, 1000, "generated"); // 10 px² per file
  const sparse = dir(3, 2, 0.5, 0.5, 0.1, 0.1, 10, "core"); // 1,000 px² per file
  const nested = dir(4, 3, 0.01, 0.01, 0.05, 0.05, 900, "deep");
  const blocks = folderBlocks([nested, sparse, dense, top], 1000, BLOCK_AREA.auto);
  // The outermost dense folder only; the top level stays a region; sparse folders stay open.
  assert.deepEqual(blocks.map((b) => b.slot), [2]);
  // "Folders" turns readable folders into blocks too; "files" never makes blocks.
  assert.deepEqual(folderBlocks([top, dense, sparse], 1000, BLOCK_AREA.folders).map((b) => b.slot).sort(), [2, 3]);
  assert.deepEqual(folderBlocks([top, dense, sparse], 1000, BLOCK_AREA.files), []);
  // Zooming in opens a block: at 10x the scale the dense folder has 1,000 px² per file.
  assert.deepEqual(folderBlocks([top, dense], 10_000, BLOCK_AREA.auto), []);
});

test("blocks inside test and docs folders are faded", () => {
  const tests = dir(1, 1, 0, 0, 0.4, 1, 100, "tests");
  const inside = dir(2, 2, 0, 0, 0.1, 0.1, 1000, "migrations");
  const code = dir(3, 2, 0.5, 0.5, 0.1, 0.1, 1000, "db");
  const blocks = folderBlocks([tests, inside, code, dir(4, 1, 0.5, 0, 0.5, 1, 10, "django")], 1000, BLOCK_AREA.auto);
  assert.deepEqual(blocks.map((b) => [b.slot, b.faded]), [[2, true], [3, false]]);
});

test("a block hides its contents in the tile batch and is filled as one", () => {
  const block = dir(2, 2, 0, 0, 0.5, 0.5, 100_000, "db"); // 2.5 px² per file at scale 1000
  const inner = named(item(5, 1, 3, 0.1, 0.1, 0.1, 0.1), "query.py");
  const outside = named(item(6, 1, 3, 0.6, 0.6, 0.1, 0.1), "views.py");
  const blocks = folderBlocks([block], 1000, BLOCK_AREA.auto);
  const batch = buildTileBatch({ z: 0, x: 0, y: 0, items: [block, inner, outside] }, { ...plain, blocks });
  const size = (i: number) => batch.geom[4 * i + 2]! * batch.geom[4 * i + 3]!;
  assert.ok(size(0) > 0, "the block is drawn");
  assert.equal(size(1), 0, "its contents are not");
  assert.ok(size(2) > 0, "files outside it are");
  assert.deepEqual([...batch.colors.slice(0, 4)], theme.fileFill);
});

test("a block takes the role of the selection or of a connection it holds", () => {
  const b = { slot: 2, rect: { x: 0, y: 0, w: 0.5, h: 0.5 }, label: "db", files: 10, faded: false };
  const focus: Focus = { roles: new Map(), rects: [{ rect: { x: 0.1, y: 0.1, w: 0.01, h: 0.01 }, role: "self" }], allPoints: [] };
  assert.equal(blockRole(b, focus), "self");
  const far: Focus = { roles: new Map(), rects: [], allPoints: [{ x: 0.2, y: 0.2, role: "usedBy" }] };
  assert.equal(blockRole(b, far), "usedBy");
  assert.equal(blockRole(b, { roles: new Map(), rects: [], allPoints: [{ x: 0.9, y: 0.9, role: "uses" }] }), null);
});

test("curves run from start to end", () => {
  const p = curve([0, 0], [100, 0]);
  assert.deepEqual(p.slice(0, 2), [0, 0]);
  assert.deepEqual(p.slice(-2), [100, 0]);
  assert.ok(p.some((v, i) => i % 2 === 1 && v !== 0), "it bends");
});
