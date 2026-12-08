// The legend card, bottom left: says in words what the colours mean and what is selected.
// Plain sentences with counts, never codes; one action at most.

export interface LegendCard {
  /** Bold first line: the selection's name (in the code font) or the colour scheme. */
  title: string;
  code?: boolean;
  /** Muted text beside the title, e.g. the folder. */
  context?: string;
  /** Muted sentences under the title. */
  notes?: string[];
  /** Colour key rows. */
  rows?: { color: string; text: string }[];
  /** A muted sentence after the rows, with an optional link button. */
  footer?: string;
  action?: { label: string; run: () => void };
  /** Last line, small and muted: file count and progress. */
  status: string;
}

export class Legend {
  readonly el: HTMLElement;
  onCountClick: (() => void) | undefined;
  private last = "";

  constructor(parent: HTMLElement) {
    this.el = document.createElement("div");
    this.el.className = "legend";
    // Not a live region: it changes with every progress tick. The Announcer speaks what matters.
    this.el.setAttribute("aria-label", "Legend");
    parent.append(this.el);
  }

  show(c: LegendCard): void {
    const key = JSON.stringify({ ...c, action: c.action?.label });
    if (key === this.last) return;
    this.last = key;
    const parts: HTMLElement[] = [];
    const head = div("legend-head");
    const title = span(c.code ? "legend-title code" : "legend-title", c.title);
    head.append(title);
    if (c.context) head.append(span("muted legend-context", c.context));
    parts.push(head);
    for (const n of c.notes ?? []) parts.push(div("muted legend-note", n));
    if (c.rows?.length) {
      const rows = div("legend-rows");
      for (const r of c.rows) {
        const row = div("legend-row");
        const dot = span("swatch", "");
        dot.style.background = r.color;
        row.append(dot, document.createTextNode(r.text));
        rows.append(row);
      }
      parts.push(rows);
    }
    if (c.footer || c.action) {
      const f = div("legend-footer");
      if (c.footer) f.append(span("muted", c.footer));
      if (c.action) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "link-button";
        b.textContent = c.action.label;
        const run = c.action.run;
        b.addEventListener("click", run);
        f.append(b);
      }
      parts.push(f);
    }
    const status = div("legend-status muted", "");
    const count = document.createElement("button");
    count.type = "button";
    count.className = "link";
    count.title = "Search files";
    count.textContent = c.status.split(" · ")[0] ?? "";
    count.addEventListener("click", () => this.onCountClick?.());
    const rest = c.status.split(" · ").slice(1).join(" · ");
    status.append(count, document.createTextNode(rest ? ` · ${rest}` : ""));
    parts.push(status);
    this.el.replaceChildren(...parts);
  }
}

function div(cls: string, text?: string): HTMLElement {
  const d = document.createElement("div");
  d.className = cls;
  if (text !== undefined) d.textContent = text;
  return d;
}

function span(cls: string, text: string): HTMLElement {
  const s = document.createElement("span");
  s.className = cls;
  s.textContent = text;
  return s;
}
