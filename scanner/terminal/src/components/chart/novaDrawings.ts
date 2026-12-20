// Drawing interaction for the Nova chart (phase 2). The Rust engine draws the drawings, hit-tests them and converts
// coordinates (scanner/chart/src/drawings.rs); this controller owns the state: the tool being drawn, selection,
// dragging, undo/redo, clipboard. Drawings use the same saved format as the classic chart (`Drawing` in drawings.ts).
import type { NovaChart } from "../../chart/nova/novaChart";
import { COLORS, type Drawing, type Kind, type Pt } from "./drawings";

export type NovaTool = "cursor" | Kind;

/** Clicks that complete a drawing (path: until double-click / Enter; brush: one press-drag). */
const CLICKS: Partial<Record<Kind, number>> = { hline: 1, hray: 1, vline: 1, text: 1, channel: 3, fibext: 3, path: Infinity };

export const KIND_LABEL: Record<Kind, string> = {
  trend: "Trend line", ray: "Ray", extended: "Extended line", arrow: "Arrow", hline: "Horizontal line", hray: "Horizontal ray",
  vline: "Vertical line", rect: "Rectangle", ellipse: "Ellipse", channel: "Parallel channel", fib: "Fib retracement",
  fibext: "Trend-based Fib extension", long: "Long position", short: "Short position", text: "Text", callout: "Callout",
  path: "Path", brush: "Brush", prange: "Price range", drange: "Date range", measure: "Date & price range",
};

type Mods = { shift: boolean; ctrl: boolean; touch?: boolean };
type Drag =
  | { kind: "move"; t0: number; p0: number; orig: Map<string, Pt[]>; moved: boolean }
  | { kind: "handle"; id: string; handle: number; orig: Pt[]; off: number; moved: boolean }
  | { kind: "create"; x0: number; y0: number }
  | { kind: "brush" };

export type DrawCallbacks = {
  /** Committed change (save + AI review). */
  changed: (items: Drawing[]) => void;
  selection: (sel: Drawing[]) => void;
  tool: (t: NovaTool) => void;
  history: (undo: boolean, redo: boolean) => void;
  /** Schedule a frame. */
  redraw: () => void;
  /** Open the settings dialog (text tools open it right after they are placed). */
  edit: (id: string) => void;
};

const uid = () => Math.random().toString(36).slice(2, 10);
const clonePts = (pts: Pt[]) => pts.map((p) => ({ ...p }));
let clipboard: Drawing[] = [];

/** Style fields a template carries (TradingView's Template ▸ Save as default). */
const STYLE_KEYS = ["color", "width", "dash", "fill", "ext", "size", "fib"] as const;
export function loadTemplate(kind: Kind): Partial<Drawing> | null {
  try {
    return JSON.parse(localStorage.getItem(`nova.tpl.${kind}`) || "null");
  } catch {
    return null;
  }
}
export function saveTemplate(d: Drawing) {
  const t: Record<string, unknown> = {};
  for (const k of STYLE_KEYS) if (d[k] !== undefined) t[k] = d[k];
  localStorage.setItem(`nova.tpl.${d.kind}`, JSON.stringify(t));
}
export const clearTemplate = (kind: Kind) => localStorage.removeItem(`nova.tpl.${kind}`);
/** A drawing's style back to the kind's defaults: removes every style field. */
export const unstyled = (): Partial<Drawing> => Object.fromEntries(STYLE_KEYS.filter((k) => k !== "color").map((k) => [k, undefined]));

export class DrawController {
  items: Drawing[] = [];
  sel = new Set<string>();
  hover: string | null = null;
  tool: NovaTool = "cursor";
  draft: Drawing | null = null;
  hideAll = false;
  magnet = false;
  /** Keep the tool after a drawing is finished (otherwise back to the cursor). */
  stay = false;
  color = COLORS[0];
  private ctrl = false;
  private sent: Drawing[] = [];
  private drag: Drag | null = null;
  private past: string[] = [];
  private future: string[] = [];
  private snap = "[]";
  private meta = { digits: 2, pip: 0.0001, unit: "" };
  /** Current timeframe: drawings with `tfs` show only on theirs. */
  private tf = "";

  constructor(private chart: () => NovaChart | null, private cb: DrawCallbacks) {}

  setTf(tf: string) {
    this.tf = tf;
    this.sync();
  }
  private shown(d: Drawing) {
    return !d.tfs || d.tfs.includes(this.tf);
  }

  setMeta(m: { digits: number; pip: number; unit: string }) {
    this.meta = m;
    this.sync();
  }

  /** New symbol: its saved drawings, empty history. */
  load(items: Drawing[]) {
    this.items = items.filter((d) => d && Array.isArray(d.pts)).map((d) => ({ ...d, id: d.id || uid() }));
    this.draft = null;
    this.drag = null;
    this.past = [];
    this.future = [];
    this.snap = JSON.stringify(this.items);
    this.sel.clear();
    this.hover = null;
    this.cb.history(false, false);
    this.selChanged();
    this.sync();
  }

  get busy() {
    return !!this.draft || !!this.drag;
  }
  get canPaste() {
    return clipboard.length > 0;
  }
  selected(): Drawing[] {
    return this.items.filter((d) => this.sel.has(d.id));
  }
  byId(id: string) {
    return this.items.find((d) => d.id === id);
  }

  /** Sends drawings + selection to the engine and schedules a frame; `clean` = without selection, hover and draft
   * (PNG export). */
  sync(clean = false) {
    const ch = this.chart();
    if (!ch) return;
    this.sent = this.hideAll ? [] : this.items.filter((d) => this.shown(d));
    if (this.draft && !clean) this.sent.push(this.draft);
    const sel = clean ? [] : [...this.sel];
    if (this.draft && !clean) sel.push(this.draft.id);
    ch.setDrawings(JSON.stringify({ items: this.sent, sel, hover: clean ? null : this.hover, pip: this.meta.pip, unit: this.meta.unit }));
    if (!clean) this.cb.redraw();
  }

  // ---- coordinates ----
  private rp(p: number) {
    return +p.toFixed(this.meta.digits);
  }
  /** Chart point under CSS (x, y): time snapped to a bar (unless `free`), price snapped to OHLC with the magnet
   * (Ctrl inverts the magnet while drawing, like TradingView). */
  private pt(x: number, y: number, free = false): Pt {
    const ch = this.chart()!;
    const raw = ch.logicalAt(x);
    const l = free ? raw : Math.round(raw);
    let p = ch.priceAt(y);
    if (!free && this.magnet !== this.ctrl) p = ch.magnet(l, y) ?? p;
    return { t: Math.round(ch.timeOfLogical(l)), p: this.rp(p) };
  }
  private shiftT(t: number, bars: number) {
    const ch = this.chart()!;
    return Math.round(ch.timeOfLogical(ch.logicalOfTime(t) + bars));
  }
  /** Price distance from a channel's base line to its parallel (see `channel_offset` in Rust). */
  private channelOff(pts: Pt[]) {
    const ch = this.chart()!;
    const [a, b, c] = pts;
    const [la, lb, lc] = [ch.logicalOfTime(a.t), ch.logicalOfTime(b.t), ch.logicalOfTime(c.t)];
    const base = Math.abs(lb - la) < 1e-9 ? a.p : a.p + ((b.p - a.p) * (lc - la)) / (lb - la);
    return c.p - base;
  }
  /** Entry, stop, target: two clicks (entry, stop) get a 2R target and a box at least 20 bars wide. */
  private expandPosition(d: Drawing): Pt[] {
    if (d.pts.length >= 3) return d.pts;
    const ch = this.chart()!;
    const e = d.pts[0];
    const r = Math.abs(d.pts[1].p - e.p) || Math.abs(e.p) * 0.002;
    const sign = d.kind === "long" ? 1 : -1;
    const right = Math.round(ch.timeOfLogical(Math.max(ch.logicalOfTime(d.pts[1].t), ch.logicalOfTime(e.t) + 20)));
    return [e, { t: right, p: this.rp(e.p - sign * r) }, { t: right, p: this.rp(e.p + sign * 2 * r) }];
  }

  private hitAt(x: number, y: number, touch = false) {
    const h = this.chart()?.hit(x, y, touch ? 12 : 6);
    const d = h ? this.sent[h.i] : undefined;
    return d && d !== this.draft ? { d, handle: h!.handle } : null;
  }

  // ---- tools ----
  setTool(t: NovaTool) {
    this.draft = null;
    this.drag = null;
    this.tool = t;
    this.cb.tool(t);
    this.sync();
  }

  private make(kind: Kind, pts: Pt[]): Drawing {
    const d: Drawing = { id: uid(), kind, pts, color: this.color };
    if (kind === "text") d.text = "Text";
    if (kind === "callout") d.text = "Note";
    if (kind === "brush") d.width = 2;
    Object.assign(d, JSON.parse(JSON.stringify(loadTemplate(kind) ?? {})));
    return d;
  }

  private finish(d: Drawing) {
    if (d.kind === "long" || d.kind === "short") d.pts = this.expandPosition(d);
    if (d.kind === "channel") d.pts[2] = { t: d.pts[0].t, p: this.rp(d.pts[0].p + this.channelOff(d.pts)) };
    this.draft = null;
    this.drag = null;
    this.items = [...this.items, d];
    if (!this.stay) {
      this.tool = "cursor";
      this.cb.tool("cursor");
    }
    this.sel = new Set([d.id]);
    this.commit();
    if (d.kind === "text" || d.kind === "callout") this.cb.edit(d.id);
  }

  private finishPath() {
    const d = this.draft;
    if (!d || d.kind !== "path") return;
    d.pts.pop(); // the point following the pointer
    d.pts = d.pts.filter((p, i) => i === 0 || p.t !== d.pts[i - 1].t || p.p !== d.pts[i - 1].p);
    if (d.pts.length >= 2) this.finish(d);
    else this.cancel();
  }

  /** The moving point was fixed: finish, or add the next point. */
  private advance() {
    const d = this.draft!;
    const need = CLICKS[d.kind] ?? 2;
    if (d.pts.length >= need) return this.finish(d);
    d.pts.push({ ...d.pts[d.pts.length - 1] });
    this.sync();
  }

  cancel() {
    this.draft = null;
    this.drag = null;
    this.sync();
  }

  // ---- pointer (CSS px inside the chart); true = handled, the chart must not pan ----
  down(x: number, y: number, m: Mods): boolean {
    const ch = this.chart();
    if (!ch) return false;
    this.ctrl = m.ctrl;
    if (this.tool !== "cursor") {
      const kind = this.tool;
      if (kind === "brush") {
        this.draft = this.make(kind, [this.pt(x, y, true)]);
        this.drag = { kind: "brush" };
        this.sync();
        return true;
      }
      const pt = this.pt(x, y);
      if (!this.draft) {
        if ((CLICKS[kind] ?? 2) === 1) {
          this.finish(this.make(kind, [pt]));
          return true;
        }
        this.draft = this.make(kind, [pt, { ...pt }]);
        this.drag = { kind: "create", x0: x, y0: y };
        this.sync();
        return true;
      }
      this.draft.pts[this.draft.pts.length - 1] = pt;
      this.advance();
      return true;
    }
    const h = this.hitAt(x, y, m.touch);
    if (!h) {
      if (this.sel.size && !m.shift) {
        this.sel.clear();
        this.selChanged();
        this.sync();
      }
      return false;
    }
    const id = h.d.id;
    if (m.shift || m.ctrl) {
      if (this.sel.has(id)) this.sel.delete(id);
      else this.sel.add(id);
      this.selChanged();
      this.sync();
      return true;
    }
    if (!this.sel.has(id)) {
      this.sel = new Set([id]);
      this.selChanged();
    }
    if (h.handle >= 0) {
      if (!h.d.locked) {
        if ((h.d.kind === "long" || h.d.kind === "short") && h.d.pts.length < 3) h.d.pts = this.expandPosition(h.d);
        const off = h.d.kind === "channel" && h.d.pts.length >= 3 ? this.channelOff(h.d.pts) : 0;
        this.drag = { kind: "handle", id, handle: h.handle, orig: clonePts(h.d.pts), off, moved: false };
      }
    } else {
      const orig = new Map(this.selected().filter((d) => !d.locked).map((d) => [d.id, clonePts(d.pts)] as const));
      // anchored on a time: older history loading mid-drag shifts every bar index
      if (orig.size) this.drag = { kind: "move", t0: ch.timeOfLogical(ch.logicalAt(x)), p0: ch.priceAt(y), orig, moved: false };
    }
    this.sync();
    return true;
  }

  /** Pointer moved while drawing or dragging. */
  move(x: number, y: number, m: Mods) {
    const ch = this.chart();
    if (!ch) return;
    this.ctrl = m.ctrl;
    const g = this.drag;
    const d = this.draft;
    if (d) {
      if (g?.kind === "brush") {
        const last = d.pts[d.pts.length - 1];
        const lx = ch.xOfLogical(ch.logicalOfTime(last.t)), ly = ch.yOfPrice(last.p);
        if (Math.hypot(x - lx, y - ly) >= 3) {
          d.pts.push(this.pt(x, y, true));
          this.sync();
        }
        return;
      }
      d.pts[d.pts.length - 1] = this.pt(x, y);
      this.sync();
      return;
    }
    if (g?.kind === "move") {
      const dl = Math.round(ch.logicalAt(x) - ch.logicalOfTime(g.t0));
      const dp = ch.priceAt(y) - g.p0;
      for (const [id, orig] of g.orig) {
        const it = this.byId(id);
        if (it) it.pts = orig.map((p) => ({ t: this.shiftT(p.t, dl), p: this.rp(p.p + dp) }));
      }
      g.moved = true;
      this.sync();
    } else if (g?.kind === "handle") {
      const it = this.byId(g.id);
      if (!it) return;
      this.dragHandle(it, g, this.pt(x, y));
      g.moved = true;
      this.sync();
    }
  }

  /** Handle semantics match `handles()` in drawings.rs. */
  private dragHandle(d: Drawing, g: Extract<Drag, { kind: "handle" }>, pt: Pt) {
    const o = g.orig, h = g.handle;
    const pts = clonePts(o);
    switch (d.kind) {
      case "hline":
        pts[0] = { t: o[0].t, p: pt.p };
        break;
      case "vline":
        pts[0] = { t: pt.t, p: o[0].p };
        break;
      case "rect":
      case "ellipse":
        if (h < 2) pts[h] = pt;
        else if (h === 2) {
          pts[0] = { t: pt.t, p: o[0].p };
          pts[1] = { t: o[1].t, p: pt.p };
        } else {
          pts[1] = { t: pt.t, p: o[1].p };
          pts[0] = { t: o[0].t, p: pt.p };
        }
        break;
      case "long":
      case "short":
        if (h === 0) pts[0] = pt;
        else if (h === 3) pts[1].t = pts[2].t = pt.t;
        else pts[h] = { t: o[h].t, p: pt.p };
        break;
      case "channel": {
        let off = g.off;
        if (h < 2) pts[h] = pt;
        else off = pt.p - (h === 2 ? o[0].p : o[1].p);
        pts[2] = { t: pts[0].t, p: this.rp(pts[0].p + off) };
        break;
      }
      default:
        if (h < pts.length) pts[h] = pt;
    }
    d.pts = pts;
  }

  up(x: number, y: number) {
    const g = this.drag;
    this.drag = null;
    const d = this.draft;
    if (d) {
      if (g?.kind === "brush") {
        if (d.pts.length >= 2) this.finish(d);
        else this.cancel();
      } else if (g?.kind === "create" && d.kind !== "path" && Math.hypot(x - g.x0, y - g.y0) > 6) {
        // press-drag-release placed the second point
        d.pts[d.pts.length - 1] = this.pt(x, y);
        this.advance();
      }
      return;
    }
    if (g && (g.kind === "move" || g.kind === "handle") && g.moved) this.commit();
  }

  /** Double-click: finish a path, or open a drawing's settings. */
  dblclick(x: number, y: number): boolean {
    if (this.draft?.kind === "path") {
      this.finishPath();
      return true;
    }
    if (this.tool !== "cursor") return false;
    const h = this.hitAt(x, y);
    if (!h) return false;
    this.sel = new Set([h.d.id]);
    this.selChanged();
    this.sync();
    this.cb.edit(h.d.id);
    return true;
  }

  /** Hover: highlight + cursor for the drawing under the pointer (null = not over a drawing). */
  hoverAt(x: number, y: number): string | null {
    const h = this.tool === "cursor" && !this.hideAll ? this.hitAt(x, y) : null;
    const id = h?.d.id ?? null;
    if (id !== this.hover) {
      this.hover = id;
      this.sync();
    }
    if (!h) return null;
    return h.d.locked ? "default" : h.handle >= 0 ? "grab" : "pointer";
  }
  clearHover() {
    if (this.hover) {
      this.hover = null;
      this.sync();
    }
  }

  /** Right-click: selects the drawing under the pointer (keeps a multi-selection that contains it). */
  selectAt(x: number, y: number): Drawing | null {
    const h = this.hitAt(x, y);
    if (!h) return null;
    if (!this.sel.has(h.d.id)) {
      this.sel = new Set([h.d.id]);
      this.selChanged();
      this.sync();
    }
    return h.d;
  }

  /** Keyboard shortcuts; true = handled. */
  key(e: KeyboardEvent): boolean {
    const k = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === "Escape") {
      if (this.draft?.kind === "path" && this.draft.pts.length > 2) this.finishPath();
      else if (this.draft || this.tool !== "cursor") this.setTool("cursor");
      else if (this.sel.size) this.select([]);
      else return false;
    } else if (e.key === "Enter" && this.draft?.kind === "path") this.finishPath();
    else if ((e.key === "Delete" || e.key === "Backspace") && this.sel.size) this.remove([...this.sel]);
    else if (mod && k === "z") {
      if (e.shiftKey) this.redo();
      else this.undo();
    } else if (mod && k === "y") this.redo();
    else if (mod && k === "c" && this.sel.size) this.copy();
    else if (mod && k === "v" && clipboard.length) this.paste();
    else if (mod && k === "a" && this.items.some((d) => !d.hidden && this.shown(d))) this.select(this.items.filter((d) => !d.hidden && this.shown(d)).map((d) => d.id));
    else if (e.altKey && !mod) {
      const t = ({ t: "trend", h: "hline", j: "hray", v: "vline", f: "fib", c: "channel", b: "brush" } as Record<string, Kind>)[e.code.replace("Key", "").toLowerCase()];
      if (!t) return false;
      this.setTool(t);
    } else return false;
    return true;
  }

  // ---- edits ----
  select(ids: string[]) {
    this.sel = new Set(ids);
    this.selChanged();
    this.sync();
  }
  private selChanged() {
    this.cb.selection(this.selected().map((d) => ({ ...d, pts: clonePts(d.pts) })));
  }

  /** Live edit (settings dialog) without an undo step; `commit()` records it. */
  patch(id: string, p: Partial<Drawing>) {
    const d = this.byId(id);
    if (!d) return;
    Object.assign(d, p);
    for (const [k, v] of Object.entries(p)) if (v === undefined) delete (d as Record<string, unknown>)[k];
    this.sync();
    this.selChanged();
  }
  /** Puts a drawing back as it was (settings dialog cancelled); no undo step. */
  replace(d: Drawing) {
    this.items = this.items.map((x) => (x.id === d.id ? d : x));
    this.sync();
    this.selChanged();
  }
  update(ids: string[], p: Partial<Drawing>) {
    for (const id of ids) this.patch(id, p);
    this.commit();
  }
  setColor(c: string) {
    this.color = c;
    if (this.sel.size) this.update([...this.sel], { color: c });
  }
  remove(ids: string[]) {
    const s = new Set(ids);
    this.items = this.items.filter((d) => !s.has(d.id));
    for (const id of ids) this.sel.delete(id);
    this.commit();
  }
  clearAll() {
    this.items = [];
    this.sel.clear();
    this.commit();
  }
  clone(ids: string[]) {
    const copies = this.items.filter((d) => ids.includes(d.id)).map((d) => ({
      ...d, id: uid(), locked: false, pts: d.pts.map((p) => ({ t: this.shiftT(p.t, 3), p: p.p })),
    }));
    this.items = [...this.items, ...copies];
    this.sel = new Set(copies.map((d) => d.id));
    this.commit();
  }
  copy() {
    clipboard = this.selected().map((d) => ({ ...d, pts: clonePts(d.pts) }));
  }
  paste() {
    const copies = clipboard.map((d) => ({ ...d, id: uid(), pts: clonePts(d.pts) }));
    this.items = [...this.items, ...copies];
    this.sel = new Set(copies.map((d) => d.id));
    this.commit();
  }
  /** Bring to front (+∞), send to back (−∞), or one step forward (+1) / backward (−1). */
  order(ids: string[], dir: number) {
    const s = new Set(ids);
    const moving = this.items.filter((d) => s.has(d.id));
    const rest = this.items.filter((d) => !s.has(d.id));
    if (Math.abs(dir) === Infinity) this.items = dir > 0 ? [...rest, ...moving] : [...moving, ...rest];
    else {
      const arr = [...this.items];
      const idx = arr.map((d, i) => (s.has(d.id) ? i : -1)).filter((i) => i >= 0);
      for (const i of dir > 0 ? idx.reverse() : idx) {
        const j = i + dir;
        if (j < 0 || j >= arr.length || s.has(arr[j].id)) continue;
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      this.items = arr;
    }
    this.commit();
  }
  /** A horizontal line (or other one-point drawing) at a price — context menu. */
  addLevel(p: number) {
    const ch = this.chart();
    if (!ch) return;
    const d = this.make("hline", [{ t: Math.round(ch.timeOfLogical(Math.round(ch.logicalAt(0)))), p: this.rp(p) }]);
    this.items = [...this.items, d];
    this.sel = new Set([d.id]);
    this.commit();
  }

  /** Records an undo step if anything changed, then saves. */
  commit() {
    const s = JSON.stringify(this.items);
    if (s !== this.snap) {
      this.past.push(this.snap);
      if (this.past.length > 100) this.past.shift();
      this.future = [];
      this.snap = s;
      this.items = [...this.items];
      this.cb.changed(this.items);
    }
    this.cb.history(this.past.length > 0, this.future.length > 0);
    this.selChanged();
    this.sync();
  }
  undo() {
    if (!this.past.length) return;
    this.future.push(this.snap);
    this.restore(this.past.pop()!);
  }
  redo() {
    if (!this.future.length) return;
    this.past.push(this.snap);
    this.restore(this.future.pop()!);
  }
  private restore(s: string) {
    this.snap = s;
    this.items = JSON.parse(s);
    this.draft = null;
    this.drag = null;
    for (const id of [...this.sel]) if (!this.byId(id)) this.sel.delete(id);
    this.cb.changed(this.items);
    this.cb.history(this.past.length > 0, this.future.length > 0);
    this.selChanged();
    this.sync();
  }
}
