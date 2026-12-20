// Drawing settings in TradingView's layout: a draggable dialog with Style / Text / Coordinates / Visibility tabs and
// a Template ▾ · Cancel · Ok footer. Edits show live on the chart; Ok records one undo step, Cancel puts it back.
// The Fib tools get TradingView's full Style tab (trend line, levels line, extend, reverse, the level grid with
// per-level colours, one colour, background, label position, prices / levels / percents, font size).
import { useState, type ReactNode } from "react";
import { ChevronDown, X } from "lucide-react";
import { nyLocalToUnix, unixToNyLocal } from "../../lib/time";
import { COLORS, type Drawing, type FibLevel, type FibStyle, type Kind } from "./drawings";
import { KIND_LABEL, clearTemplate, loadTemplate, saveTemplate, unstyled, type DrawController } from "./novaDrawings";
import { ToolIcon } from "./ToolIcon";

/** TradingView's colour palette (+ the terminal's drawing colours). */
const PALETTE = [
  ["#ffffff", "#d1d4dc", "#b2b5be", "#9598a1", "#787b86", "#5d606b", "#434651", "#2a2e39", "#131722", "#000000"],
  ["#f23645", "#ff9800", "#ffeb3b", "#4caf50", "#089981", "#00bcd4", "#2962ff", "#673ab7", "#9c27b0", "#e91e63"],
  ["#fccbcd", "#ffe0b2", "#fff9c4", "#c8e6c9", "#ace5dc", "#b2ebf2", "#bbd9fb", "#d1c4e9", "#e1bee7", "#f8bbd0"],
  ["#f7525f", "#ffb74d", "#fff176", "#81c784", "#42bda8", "#4dd0e1", "#5b9cf6", "#9575cd", "#ba68c8", "#f06292"],
  ["#801922", "#e65100", "#f57f17", "#1b5e20", "#056656", "#006064", "#0c3299", "#311b92", "#4a148c", "#880e4f"],
  [...COLORS, "#c9a23f", "#161616", "#fbfbf9"],
];
/** TradingView's default Fib levels and colours, plus the ICT levels the classic Fib uses (0.25, 0.705, 0.75, 0.79). */
const TV_LEVELS: [number, string][] = [
  [0, "#787b86"], [0.236, "#f23645"], [0.25, "#ff9800"], [0.382, "#ff9800"], [0.5, "#4caf50"], [0.618, "#089981"],
  [0.705, "#00bcd4"], [0.75, "#c9a23f"], [0.786, "#00bcd4"], [0.79, "#2962ff"], [1, "#787b86"], [1.272, "#ff9800"],
  [1.414, "#f23645"], [1.618, "#2962ff"], [2, "#089981"], [2.272, "#ff9800"], [2.414, "#4caf50"], [2.618, "#f23645"],
  [3, "#00bcd4"], [3.272, "#787b86"], [3.414, "#2962ff"], [3.618, "#9c27b0"], [4, "#f23645"], [4.236, "#e91e63"],
];
const CLASSIC_FIB = [0, 0.25, 0.5, 0.618, 0.705, 0.75, 0.79, 1];
const CLASSIC_EXT = [0, 0.618, 1, 1.272, 1.618, 2, 2.618];
const LINE_KINDS: Kind[] = ["trend", "ray", "extended", "arrow", "hline", "hray", "vline", "rect", "ellipse", "channel", "callout", "path", "brush"];
const FILL_KINDS: Kind[] = ["rect", "ellipse", "channel", "prange", "drange", "measure", "text", "callout"];
const FILL_DEFAULT: Partial<Record<Kind, number>> = { rect: 0.14, ellipse: 0.14, channel: 0.1, prange: 0.14, drange: 0.14, measure: 0.14, callout: 0.92 };
const EXT_DEFAULT: Partial<Record<Kind, number>> = { trend: 0, ray: 2, extended: 3 };
const TFS: [string, string][] = [["m1", "1 minute"], ["m5", "5 minutes"], ["m15", "15 minutes"], ["m30", "30 minutes"], ["h1", "1 hour"], ["h4", "4 hours"], ["d1", "1 day"], ["w1", "1 week"]];
type Dash = 0 | 1 | 2;

/** The Fib settings of a drawing; drawings saved before them get the full level list with their levels switched on. */
export function fibFor(d: Drawing): FibStyle {
  if (d.fib) return d.fib;
  const on = new Set(d.levels?.length ? d.levels : d.kind === "fibext" ? CLASSIC_EXT : CLASSIC_FIB);
  const all = new Map<number, string>(TV_LEVELS);
  for (const v of on) if (!all.has(v)) all.set(v, d.color);
  return {
    levels: [...all].sort((a, b) => a[0] - b[0]).map(([v, color]) => ({ v, on: on.has(v), color })),
    one: true, trend: { on: true, width: 1, dash: 1 }, width: Math.max(1, (d.width ?? 1.5) - 0.5), dash: d.dash ?? 0,
    reverse: false, bg: false, bgAlpha: 0.15, labelH: "left", labelV: "middle", prices: true, values: true, percent: false,
    size: 11, profile: d.kind === "fib", ote: d.kind === "fib",
  };
}

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
const dashArray = (d: Dash) => (d === 1 ? "6 4" : d === 2 ? "1.5 3" : undefined);
const pointNames = (k: Kind, n: number): string[] =>
  k === "long" || k === "short" ? ["Entry", "Stop", "Target"]
    : k === "channel" ? ["Start", "End", "Parallel"]
    : k === "fibext" || k === "fib" ? ["A", "B", "C"].slice(0, n)
    : k === "callout" ? ["Anchor", "Label"]
    : Array.from({ length: n }, (_, i) => `Point ${i + 1}`);

function Popover({ at, onClose, children, wide }: { at: DOMRect | null; onClose: () => void; children: ReactNode; wide?: boolean }) {
  if (!at) return null;
  // fixed, so the dialog's scrolling body cannot clip it; flips up near the bottom of the window
  const h = wide ? 190 : 230, w = wide ? 250 : 160;
  const top = at.bottom + 4 + h > window.innerHeight ? Math.max(4, at.top - 4 - h) : at.bottom + 4;
  const left = Math.min(at.left, window.innerWidth - w - 8);
  return (
    <>
      <div className="tv-pop-bg" onPointerDown={onClose} />
      <div className={`tv-pop ${wide ? "wide" : ""}`} style={{ top, left }}>{children}</div>
    </>
  );
}

function ColorBtn({ value, onChange, disabled }: { value: string; onChange: (c: string) => void; disabled?: boolean }) {
  const [at, setAt] = useState<DOMRect | null>(null);
  return (
    <span className="tv-pop-wrap">
      <button className="tv-color" disabled={disabled} title={value} onClick={(e) => setAt(at ? null : e.currentTarget.getBoundingClientRect())}><i style={{ background: value }} /></button>
      <Popover at={at} onClose={() => setAt(null)} wide>
        {PALETTE.map((row, i) => (
          <div key={i} className="tv-pal-row">
            {row.map((c) => (
              <button key={c} className={`tv-sw ${c.toLowerCase() === value.slice(0, 7).toLowerCase() ? "on" : ""}`} style={{ background: c }}
                onClick={() => { onChange(c); setAt(null); }} />
            ))}
          </div>
        ))}
        <label className="tv-custom">Custom colour <input type="color" value={value.slice(0, 7)} onChange={(e) => onChange(e.target.value)} /></label>
      </Popover>
    </span>
  );
}

function LineSvg({ width, dash }: { width: number; dash: Dash }) {
  return <svg width="34" height="14"><line x1="2" y1="7" x2="32" y2="7" stroke="currentColor" strokeWidth={width} strokeDasharray={dashArray(dash)} /></svg>;
}

/** Width + style picker (TradingView's line button). */
function LineBtn({ width, dash, onChange, noDash }: { width: number; dash: Dash; onChange: (w: number, d: Dash) => void; noDash?: boolean }) {
  const [at, setAt] = useState<DOMRect | null>(null);
  return (
    <span className="tv-pop-wrap">
      <button className="tv-line" onClick={(e) => setAt(at ? null : e.currentTarget.getBoundingClientRect())}><LineSvg width={width} dash={dash} /><ChevronDown size={12} /></button>
      <Popover at={at} onClose={() => setAt(null)}>
        {[1, 2, 3, 4].map((w) => (
          <button key={w} className={`tv-pop-item ${width === w ? "on" : ""}`} onClick={() => onChange(w, dash)}><LineSvg width={w} dash={0} /> {w}px</button>
        ))}
        {!noDash && <div className="tv-pop-sep" />}
        {!noDash && (["Solid", "Dashed", "Dotted"] as const).map((s, i) => (
          <button key={s} className={`tv-pop-item ${dash === i ? "on" : ""}`} onClick={() => onChange(width, i as Dash)}><LineSvg width={2} dash={i as Dash} /> {s}</button>
        ))}
      </Popover>
    </span>
  );
}

function Check({ label, value, onChange }: { label?: string; value: boolean; onChange: (v: boolean) => void }) {
  return <label className="tv-check"><input type="checkbox" checked={value} onChange={() => onChange(!value)} />{label && <span>{label}</span>}</label>;
}

function Row({ label, children }: { label?: ReactNode; children: ReactNode }) {
  return <div className="tv-row">{label !== undefined && <span className="tv-lbl">{label}</span>}<div className="tv-ctl">{children}</div></div>;
}

/** Number field that applies every valid value while typing. */
function NumInput({ value, onChange, step, className }: { value: number; onChange: (v: number) => void; step?: number; className?: string }) {
  const [text, setText] = useState(String(value));
  return (
    <input className={className} type="number" step={step} value={text}
      onChange={(e) => {
        setText(e.target.value);
        const v = parseFloat(e.target.value);
        if (Number.isFinite(v)) onChange(v);
      }} />
  );
}

function FibStyleTab({ d, set }: { d: Drawing; set: (p: Partial<Drawing>) => void }) {
  const fib = fibFor(d);
  const put = (p: Partial<FibStyle>) => set({ fib: { ...fib, ...p }, levels: undefined });
  const putLevel = (i: number, p: Partial<FibLevel>) => put({ levels: fib.levels.map((l, j) => (j === i ? { ...l, ...p } : l)) });
  const ext = d.ext ?? 0;
  return (
    <>
      <Row label="Trend line">
        <Check value={fib.trend.on} onChange={(on) => put({ trend: { ...fib.trend, on } })} />
        <ColorBtn value={fib.trend.color ?? d.color} onChange={(color) => put({ trend: { ...fib.trend, color } })} />
        <LineBtn width={fib.trend.width} dash={fib.trend.dash} onChange={(width, dash) => put({ trend: { ...fib.trend, width, dash } })} />
      </Row>
      <Row label="Levels line"><LineBtn width={fib.width} dash={fib.dash} onChange={(width, dash) => put({ width, dash })} /></Row>
      <Row label="Extend lines">
        <select className="tv-select" value={ext} onChange={(e) => set({ ext: +e.target.value || undefined })}>
          <option value={0}>Don't extend</option><option value={1}>Extend left</option><option value={2}>Extend right</option><option value={3}>Extend both</option>
        </select>
      </Row>
      <Row><Check label="Reverse" value={fib.reverse} onChange={(reverse) => put({ reverse })} /></Row>
      <div className="tv-levels">
        {fib.levels.map((l, i) => (
          <div key={i} className={`tv-level ${l.on ? "" : "off"}`}>
            <Check value={l.on} onChange={(on) => putLevel(i, { on })} />
            <NumInput className="tv-num" value={l.v} step={0.001} onChange={(v) => putLevel(i, { v })} />
            <ColorBtn value={fib.one ? d.color : l.color} disabled={fib.one} onChange={(color) => putLevel(i, { color })} />
          </div>
        ))}
      </div>
      <button className="tv-link" onClick={() => put({ levels: [...fib.levels, { v: +(Math.max(...fib.levels.map((l) => l.v), 0) + 0.5).toFixed(3), on: true, color: "#787b86" }] })}>+ Add level</button>
      <Row>
        <Check label="Use one color" value={fib.one} onChange={(one) => put({ one })} />
        <ColorBtn value={d.color} onChange={(color) => set({ color })} />
      </Row>
      <Row>
        <Check label="Background" value={fib.bg} onChange={(bg) => put({ bg })} />
        <input className="tv-range" type="range" min={0} max={100} value={Math.round(fib.bgAlpha * 100)} disabled={!fib.bg}
          onChange={(e) => put({ bgAlpha: +e.target.value / 100 })} />
        <span className="tv-pct">{Math.round(fib.bgAlpha * 100)}%</span>
      </Row>
      <Row label="Labels">
        <select className="tv-select" value={fib.labelH} onChange={(e) => put({ labelH: e.target.value as FibStyle["labelH"] })}>
          <option value="left">Left</option><option value="center">Center</option><option value="right">Right</option>
        </select>
        <select className="tv-select" value={fib.labelV} onChange={(e) => put({ labelV: e.target.value as FibStyle["labelV"] })}>
          <option value="top">Top</option><option value="middle">Middle</option><option value="bottom">Bottom</option>
        </select>
      </Row>
      <Row>
        <Check label="Prices" value={fib.prices} onChange={(prices) => put({ prices })} />
        <Check label="Levels" value={fib.values} onChange={(values) => put({ values })} />
        <select className="tv-select" value={fib.percent ? "p" : "v"} disabled={!fib.values} onChange={(e) => put({ percent: e.target.value === "p" })}>
          <option value="v">Values</option><option value="p">Percents</option>
        </select>
      </Row>
      <Row label="Font size">
        <select className="tv-select" value={fib.size} onChange={(e) => put({ size: +e.target.value })}>
          {[10, 11, 12, 14, 16, 20, 24].map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </Row>
      {d.kind === "fib" && (
        <Row>
          <Check label="Volume profile" value={fib.profile} onChange={(profile) => put({ profile })} />
          <Check label="OTE band (0.618–0.79)" value={fib.ote} onChange={(ote) => put({ ote })} />
        </Row>
      )}
    </>
  );
}

function StyleTab({ d, set }: { d: Drawing; set: (p: Partial<Drawing>) => void }) {
  const k = d.kind;
  if (k === "fib" || k === "fibext") return <FibStyleTab d={d} set={set} />;
  const fill = d.fill ?? FILL_DEFAULT[k] ?? 0;
  const ext = d.ext ?? EXT_DEFAULT[k] ?? 0;
  const text = k === "text" || k === "callout";
  return (
    <>
      {LINE_KINDS.includes(k) && (
        <Row label={k === "callout" ? "Border" : "Line"}>
          <ColorBtn value={d.color} onChange={(color) => set({ color })} />
          <LineBtn width={d.width ?? (k === "brush" ? 2 : 1.5)} dash={d.dash ?? 0} noDash={k === "brush"}
            onChange={(width, dash) => set({ width, dash: dash || undefined })} />
        </Row>
      )}
      {!LINE_KINDS.includes(k) && !text && <Row label="Color"><ColorBtn value={d.color} onChange={(color) => set({ color })} /></Row>}
      {k === "text" && <Row label="Color"><ColorBtn value={d.color} onChange={(color) => set({ color })} /></Row>}
      {FILL_KINDS.includes(k) && (
        <Row>
          <Check label="Background" value={fill > 0} onChange={(on) => set({ fill: on ? FILL_DEFAULT[k] || 0.2 : 0 })} />
          <input className="tv-range" type="range" min={0} max={100} value={Math.round(fill * 100)} disabled={fill <= 0}
            onChange={(e) => set({ fill: +e.target.value / 100 })} />
          <span className="tv-pct">{Math.round(fill * 100)}%</span>
        </Row>
      )}
      {(k === "trend" || k === "ray" || k === "extended" || k === "channel") && (
        <Row label="Extend">
          <Check label="Left" value={!!(ext & 1)} onChange={() => set({ ext: ext ^ 1 })} />
          <Check label="Right" value={!!(ext & 2)} onChange={() => set({ ext: ext ^ 2 })} />
        </Row>
      )}
    </>
  );
}

function CoordsTab({ d, set, digits }: { d: Drawing; set: (p: Partial<Drawing>) => void; digits: number }) {
  if (d.kind === "brush") return <p className="muted small">Brush strokes are moved as a whole on the chart.</p>;
  const names = pointNames(d.kind, d.pts.length);
  const setPt = (i: number, p: Partial<{ t: number; p: number }>) => set({ pts: d.pts.map((q, j) => (j === i ? { ...q, ...p } : { ...q })) });
  return (
    <>
      {d.pts.map((pt, i) => (
        <div key={i} className="tv-coord">
          <span className="tv-lbl">#{i + 1} {names[i]}</span>
          {d.kind !== "vline" && <NumInput className="tv-num wide" value={pt.p} step={1 / 10 ** digits} onChange={(p) => setPt(i, { p })} />}
          {d.kind !== "hline" && (
            <input className="tv-date" type="datetime-local" value={unixToNyLocal(pt.t)} title="New York time"
              onChange={(e) => {
                const t = nyLocalToUnix(e.target.value);
                if (t !== null) setPt(i, { t });
              }} />
          )}
        </div>
      ))}
      <p className="muted small">Times are New York time.</p>
    </>
  );
}

function VisibilityTab({ d, set, tf }: { d: Drawing; set: (p: Partial<Drawing>) => void; tf: string }) {
  const on = new Set(d.tfs ?? TFS.map((x) => x[0]));
  const toggle = (k: string) => {
    const next = new Set(on);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    set({ tfs: next.size === TFS.length ? undefined : TFS.map((x) => x[0]).filter((x) => next.has(x)) });
  };
  return (
    <>
      <Row><Check label="All timeframes" value={on.size === TFS.length} onChange={(v) => set({ tfs: v ? undefined : [tf] })} /></Row>
      <div className="tv-tfs">
        {TFS.map(([k, label]) => (
          <Check key={k} label={`${label}${k === tf ? " (current)" : ""}`} value={on.has(k)} onChange={() => toggle(k)} />
        ))}
      </div>
    </>
  );
}

type Tab = "style" | "text" | "coords" | "vis";

export function DrawingSettings({ ctl, id, digits, left, tf, onClose }: {
  ctl: DrawController; id: string; digits: number; left?: boolean; tf: string; onClose: () => void;
}) {
  const [orig] = useState(() => {
    const d = ctl.byId(id);
    return d ? clone(d) : null;
  });
  const [d, setD] = useState<Drawing | null>(orig);
  const [tab, setTab] = useState<Tab>(orig?.kind === "text" || orig?.kind === "callout" ? "text" : "style");
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [tpl, setTpl] = useState(false);
  if (!d || !orig) return null;
  const set = (p: Partial<Drawing>) => {
    ctl.patch(id, p);
    const cur = ctl.byId(id);
    if (cur) setD(clone(cur));
  };
  const ok = () => {
    ctl.commit();
    onClose();
  };
  const cancel = () => {
    ctl.replace(orig);
    ctl.commit(); // no-op unless something was saved while the dialog was open (e.g. a drag)
    onClose();
  };
  const drag = (e: React.PointerEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest("button")) return;
    const el = e.currentTarget.parentElement!, parent = el.offsetParent as HTMLElement | null;
    if (!parent) return;
    const r = el.getBoundingClientRect(), pr = parent.getBoundingClientRect();
    const ox = e.clientX - r.left, oy = e.clientY - r.top;
    const move = (ev: PointerEvent) => setPos({
      x: Math.min(Math.max(ev.clientX - pr.left - ox, 0), pr.width - r.width),
      y: Math.min(Math.max(ev.clientY - pr.top - oy, 0), pr.height - 48),
    });
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const k = d.kind;
  const hasTpl = !!loadTemplate(k);
  const tabs: [Tab, string][] = [["style", "Style"], ...(k === "text" || k === "callout" ? [["text", "Text"] as [Tab, string]] : []), ["coords", "Coordinates"], ["vis", "Visibility"]];
  return (
    <div className={`tv-dlg ${left ? "left" : ""}`} style={pos ? { left: pos.x, top: pos.y, right: "auto" } : undefined}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") cancel();
        else if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "TEXTAREA") ok();
        e.stopPropagation();
      }}>
      <header onPointerDown={drag}>
        <ToolIcon tool={k} size={16} />
        <span>{KIND_LABEL[k]}</span>
        <div className="grow" />
        <button className="tv-x" onClick={cancel} title="Close (Esc)"><X size={16} /></button>
      </header>
      <nav className="tv-tabs">
        {tabs.map(([t, label]) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{label}</button>)}
      </nav>
      <div className="tv-body">
        {tab === "style" && <StyleTab d={d} set={set} />}
        {tab === "text" && (
          <>
            <textarea className="tv-text" rows={4} autoFocus value={d.text ?? ""} onChange={(e) => set({ text: e.target.value })} onFocus={(e) => e.target.select()} />
            <Row label="Size">
              {k === "text" && <ColorBtn value={d.color} onChange={(color) => set({ color })} />}
              <select className="tv-select" value={d.size || (k === "callout" ? 12.5 : 13)} onChange={(e) => set({ size: +e.target.value })}>
                {[10, 11, 12, 12.5, 13, 14, 16, 20, 24, 28, 36].map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </Row>
          </>
        )}
        {tab === "coords" && <CoordsTab d={d} set={set} digits={digits} />}
        {tab === "vis" && <VisibilityTab d={d} set={set} tf={tf} />}
      </div>
      <footer>
        <div className="dropdown">
          <button className="tv-tpl" onClick={() => setTpl(!tpl)}>Template <ChevronDown size={13} /></button>
          {tpl && (
            <div className="menu up" onMouseLeave={() => setTpl(false)}>
              <button className="menu-item" onClick={() => { saveTemplate({ ...d, fib: k === "fib" || k === "fibext" ? fibFor(d) : d.fib }); setTpl(false); }}>Save as default</button>
              <button className="menu-item" disabled={!hasTpl} onClick={() => { set({ ...unstyled(), ...clone(loadTemplate(k)!) }); setTpl(false); }}>Apply default</button>
              <button className="menu-item" onClick={() => { set(unstyled()); setTpl(false); }}>Reset settings</button>
              {hasTpl && <button className="menu-item danger" onClick={() => { clearTemplate(k); setTpl(false); }}>Remove saved default</button>}
            </div>
          )}
        </div>
        <div className="grow" />
        <button className="ghost-btn" onClick={cancel}>Cancel</button>
        <button className="ghost-btn ink" onClick={ok}>Ok</button>
      </footer>
    </div>
  );
}
