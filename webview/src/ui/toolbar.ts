// The toolbar: every control the keyboard has, visible and named, in one slim row. Keys stay
// as shortcuts; nobody has to learn them to use the map.
import { LENSES, type LensId } from "../lenses.ts";
import type { Detail } from "../scene.ts";

export type ViewMode = "map" | "neighbourhood" | "path";

export interface ToolbarHandlers {
  search(): void;
  view(v: ViewMode): void;
  lens(id: LensId): void;
  detail(d: Detail): void;
  follow(): void;
  fit(): void;
  help(): void;
}

export const TOOLBAR_H = 36;

export class Toolbar {
  readonly el: HTMLElement;
  private readonly views = new Map<ViewMode, HTMLButtonElement>();
  private readonly details = new Map<Detail, HTMLButtonElement>();
  private readonly lensSelect: HTMLSelectElement;
  private readonly detailGroup: HTMLElement;
  private readonly followBtn: HTMLButtonElement;

  constructor(parent: HTMLElement, h: ToolbarHandlers) {
    this.el = document.createElement("div");
    this.el.className = "toolbar";
    this.el.setAttribute("role", "toolbar");
    this.el.setAttribute("aria-label", "Map controls");

    const search = button("Search files and symbols", "toolbar-search", () => h.search());
    search.append(text("Search"), kbd("/"));

    const views = group("View");
    for (const [v, label, key] of [["map", "Map", "M"], ["neighbourhood", "Neighbourhood", "N"], ["path", "Path", "P"]] as const) {
      const b = button(`${label} (${key})`, "seg", () => h.view(v));
      b.textContent = label;
      b.setAttribute("aria-pressed", "false");
      this.views.set(v, b);
      views.append(b);
    }

    const lensLabel = document.createElement("label");
    lensLabel.className = "toolbar-field";
    lensLabel.append(text("Colour"));
    this.lensSelect = document.createElement("select");
    this.lensSelect.setAttribute("aria-label", "Colour the map by");
    Object.values(LENSES).forEach((l, i) => {
      const o = document.createElement("option");
      o.value = String(i);
      o.textContent = i === 0 ? "Nothing" : `${l.name}  (${i})`;
      this.lensSelect.append(o);
    });
    this.lensSelect.addEventListener("change", () => h.lens(Number(this.lensSelect.value) as LensId));
    lensLabel.append(this.lensSelect);

    this.detailGroup = group("Detail");
    for (const [d, label, tip] of [
      ["auto", "Auto", "Folders where files are too small to read (D)"],
      ["folders", "Folders", "Folders everywhere (D)"],
      ["files", "Files", "Files everywhere (D)"],
    ] as const) {
      const b = button(tip, "seg", () => h.detail(d));
      b.textContent = label;
      b.setAttribute("aria-pressed", "false");
      this.details.set(d, b);
      this.detailGroup.append(b);
    }

    const spacer = document.createElement("div");
    spacer.className = "toolbar-spacer";

    this.followBtn = button("Follow the editor: the map shows the file you are in (F)", "toolbar-toggle", () => h.follow());
    this.followBtn.textContent = "Follow editor";
    this.followBtn.setAttribute("aria-pressed", "true");
    const fit = button("Show everything (0)", "toolbar-icon", () => h.fit());
    fit.textContent = "Fit";
    const help = button("Keyboard shortcuts (?)", "toolbar-icon", () => h.help());
    help.textContent = "?";

    this.el.append(search, views, lensLabel, this.detailGroup, spacer, this.followBtn, fit, help);
    parent.append(this.el);
  }

  set(state: { view: ViewMode; lens: LensId; detail: Detail; follow: boolean }): void {
    for (const [v, b] of this.views) b.setAttribute("aria-pressed", String(v === state.view));
    for (const [d, b] of this.details) b.setAttribute("aria-pressed", String(d === state.detail));
    this.lensSelect.value = String(state.lens);
    this.lensSelect.disabled = state.view !== "map";
    this.detailGroup.hidden = state.view !== "map";
    this.followBtn.setAttribute("aria-pressed", String(state.follow));
  }
}

function button(title: string, cls: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = cls;
  b.title = title;
  b.addEventListener("click", onClick);
  return b;
}

function group(label: string): HTMLElement {
  const g = document.createElement("div");
  g.className = "toolbar-group";
  g.setAttribute("role", "group");
  g.setAttribute("aria-label", label);
  return g;
}

function text(t: string): HTMLElement {
  const s = document.createElement("span");
  s.textContent = t;
  return s;
}

function kbd(t: string): HTMLElement {
  const k = document.createElement("kbd");
  k.textContent = t;
  return k;
}
