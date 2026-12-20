// Drawing UI of the Nova chart (phase 2): tool bar with grouped fly-outs, the floating bar of the selection, the
// right-click menu, the settings panel (live preview, OK / Cancel) and the object tree.
import { useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDownToLine, ArrowUpToLine, BellPlus, ChevronDown, ChevronUp, ClipboardPaste, Copy, Eye, EyeOff, ListTree, Lock, Maximize,
  MoveVertical, Pin, Redo2, RotateCcw, Settings2, Trash2, Undo2, Unlock, X,
} from "lucide-react";
import { fmtPrice, nyFull } from "../../lib/time";
import { COLORS, FIB_LEVELS, type Drawing, type Kind } from "./drawings";
import { KIND_LABEL, type DrawController, type NovaTool } from "./novaDrawings";
import { ToolIcon } from "./ToolIcon";

export const GROUPS: { key: string; label: string; tools: Kind[] }[] = [
  { key: "lines", label: "Lines", tools: ["trend", "ray", "extended", "arrow", "hline", "hray", "vline", "channel"] },
  { key: "fib", label: "Fibonacci", tools: ["fib", "fibext"] },
  { key: "shapes", label: "Shapes", tools: ["rect", "ellipse", "path", "brush"] },
  { key: "text", label: "Text", tools: ["text", "callout"] },
  { key: "measure", label: "Measure", tools: ["prange", "drange", "measure"] },
];
const SHORTCUT: Partial<Record<Kind, string>> = { trend: "Alt+T", hline: "Alt+H", hray: "Alt+J", vline: "Alt+V", fib: "Alt+F", channel: "Alt+C", brush: "Alt+B" };
const HINT: Partial<Record<Kind, string>> = { path: "click points, double-click / Enter to finish", brush: "press and drag", channel: "3 clicks", fibext: "3 clicks: A, B, C" };

/** Shown on the chart while a tool is active. */
export function toolHint(t: NovaTool): string | null {
  if (t === "cursor") return null;
  const how = t === "path" ? "click points · double-click or Enter to finish" : t === "brush" ? "press and drag"
    : t === "channel" ? "click start and end, then the parallel" : t === "fibext" ? "click A, B, then C"
    : ["hline", "hray", "vline", "text"].includes(t) ? "click to place" : "click two points, or press and drag";
  return `${KIND_LABEL[t]}: ${how} · Esc to cancel`;
}
const FIB_EXT_LEVELS = [0, 0.618, 1, 1.272, 1.618, 2, 2.618];
const LINE_KINDS: Kind[] = ["trend", "ray", "extended", "arrow", "hline", "hray", "vline", "rect", "ellipse", "channel", "fib", "fibext", "callout", "path", "brush"];
const FILL_KINDS: Kind[] = ["rect", "ellipse", "channel", "prange", "drange", "measure", "text", "callout"];
const FILL_DEFAULT: Partial<Record<Kind, number>> = { rect: 0.14, ellipse: 0.14, channel: 0.1, prange: 0.14, drange: 0.14, measure: 0.14, callout: 0.92 };
const EXT_DEFAULT: Partial<Record<Kind, number>> = { trend: 0, ray: 2, extended: 3 };
const stop = (f: () => void) => (e: React.MouseEvent) => {
  e.stopPropagation();
  f();
};
const ids = (sel: Drawing[]) => sel.map((d) => d.id);

/** Short name for lists: kind + text or price. */
export function drawingName(d: Drawing, digits: number) {
  const base = KIND_LABEL[d.kind] ?? d.kind;
  if (d.text && (d.kind === "text" || d.kind === "callout")) return `${base} · ${d.text.split("\n")[0].slice(0, 24)}`;
  if (d.kind === "hline" || d.kind === "hray") return `${base} · ${fmtPrice(d.pts[0]?.p, digits)}`;
  if (d.kind === "long" || d.kind === "short") return `${base} · ${fmtPrice(d.pts[0]?.p, digits)}`;
  return base;
}

function loadPicks(): Record<string, Kind> {
  try {
    return JSON.parse(localStorage.getItem("nova.tools") || "{}");
  } catch {
    return {};
  }
}

type BarProps = {
  ctl: DrawController; tool: NovaTool; magnet: boolean; onMagnet: () => void; stay: boolean; onStay: () => void;
  hist: { undo: boolean; redo: boolean }; hideAll: boolean; onHideAll: () => void; tree: boolean; onTree: () => void; count: number;
};

/** Tool bar under the chart. */
export function DrawToolbar({ ctl, tool, magnet, onMagnet, stay, onStay, hist, hideAll, onHideAll, tree, onTree, count }: BarProps) {
  const [picks, setPicks] = useState<Record<string, Kind>>(loadPicks);
  const [open, setOpen] = useState<string | null>(null);
  const pick = (g: string, k: Kind) => {
    const next = { ...picks, [g]: k };
    setPicks(next);
    localStorage.setItem("nova.tools", JSON.stringify(next));
    setOpen(null);
    ctl.setTool(k);
  };
  const toolBtn = (k: Kind) => (
    <button key={k} title={`${KIND_LABEL[k]}${SHORTCUT[k] ? ` (${SHORTCUT[k]})` : ""}`} className={tool === k ? "on" : ""}
      onClick={() => ctl.setTool(tool === k ? "cursor" : k)}><ToolIcon tool={k} size={17} /></button>
  );
  return (
    <div className="tool-pill">
      <button title="Cursor (Esc)" className={tool === "cursor" ? "on" : ""} onClick={() => ctl.setTool("cursor")}><ToolIcon tool="cursor" size={17} /></button>
      {GROUPS.map((g) => {
        const cur = g.tools.includes(tool as Kind) ? (tool as Kind) : picks[g.key] && g.tools.includes(picks[g.key]) ? picks[g.key] : g.tools[0];
        return (
          <div key={g.key} className="dropdown tool-group">
            {toolBtn(cur)}
            <button className="tool-caret" title={`More ${g.label.toLowerCase()}`} onClick={() => setOpen(open === g.key ? null : g.key)}>
              {open === g.key ? <ChevronDown size={11} /> : <ChevronUp size={11} />}
            </button>
            {open === g.key && (
              <div className="menu up" onMouseLeave={() => setOpen(null)}>
                {g.tools.map((k) => (
                  <button key={k} className={`menu-item ${tool === k ? "on" : ""}`} onClick={() => pick(g.key, k)}>
                    <ToolIcon tool={k} size={16} /> <span>{KIND_LABEL[k]}</span>
                    {(SHORTCUT[k] || HINT[k]) && <span className="kbd">{SHORTCUT[k] || HINT[k]}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
      {toolBtn("long")}
      {toolBtn("short")}
      <span className="tool-sep" />
      <button title="Magnet: snap to open / high / low / close (hold Ctrl to invert while drawing)" className={magnet ? "gold" : ""} onClick={onMagnet}>
        <ToolIcon tool="magnet" size={17} />
      </button>
      <button title="Stay in drawing mode" className={stay ? "gold" : ""} onClick={onStay}><Pin size={15} /></button>
      <button title="Undo (Ctrl+Z)" disabled={!hist.undo} onClick={() => ctl.undo()}><Undo2 size={16} /></button>
      <button title="Redo (Ctrl+Y)" disabled={!hist.redo} onClick={() => ctl.redo()}><Redo2 size={16} /></button>
      <button title={hideAll ? "Show drawings" : "Hide all drawings"} className={hideAll ? "gold" : ""} onClick={onHideAll}>
        {hideAll ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
      <button title="Object tree" className={tree ? "on" : ""} onClick={onTree}><ListTree size={16} /></button>
      <button title="Remove all drawings on this market" disabled={!count} onClick={() => {
        if (window.confirm(`Remove all ${count} drawings on this market?`)) ctl.clearAll();
      }}><ToolIcon tool="trash" size={17} /></button>
    </div>
  );
}

/** Floating bar of the selected drawing(s). */
export function SelectionBar({ ctl, sel, onEdit, onAlert }: { ctl: DrawController; sel: Drawing[]; onEdit: (id: string) => void; onAlert?: (p: number) => void }) {
  const one = sel.length === 1 ? sel[0] : null;
  const locked = sel.every((d) => d.locked);
  return (
    <div className="sel-bar" onPointerDown={(e) => e.stopPropagation()}>
      {sel.length > 1 && <span className="sel-count">{sel.length} selected</span>}
      {COLORS.map((c) => (
        <button key={c} className={`swatch ${sel.every((d) => d.color === c) ? "on" : ""}`} style={{ background: c }} onClick={() => ctl.setColor(c)} />
      ))}
      <span className="sel-sep" />
      {one && <button className="sel-del plain" title="Settings (double-click)" onClick={() => onEdit(one.id)}><Settings2 size={15} /></button>}
      <button className="sel-del plain" title={locked ? "Unlock" : "Lock"} onClick={() => ctl.update(ids(sel), { locked: locked ? undefined : true })}>
        {locked ? <Lock size={15} /> : <Unlock size={15} />}
      </button>
      <button className="sel-del plain" title="Clone" onClick={() => ctl.clone(ids(sel))}><Copy size={15} /></button>
      {one && onAlert && (one.kind === "hline" || one.kind === "hray") && (
        <button className="sel-del bell" title="Alert when price crosses this line" onClick={() => onAlert(one.pts[0].p)}><BellPlus size={15} /></button>
      )}
      <button className="sel-del" title="Delete (Del)" onClick={() => ctl.remove(ids(sel))}><Trash2 size={15} /></button>
    </div>
  );
}

export type Ctx = { x: number; y: number; price: number; drawing: boolean };
type CtxProps = {
  ctx: Ctx; ctl: DrawController; sel: Drawing[]; digits: number; hideAll: boolean; onClose: () => void; onEdit: (id: string) => void;
  onAlert?: (p: number) => void; onTree: () => void; onHideAll: () => void; onResetView: () => void; onAutoScale: () => void;
};

/** Right-click menu: drawing actions over a drawing, chart actions elsewhere. */
export function ContextMenu({ ctx, ctl, sel, digits, hideAll, onClose, onEdit, onAlert, onTree, onHideAll, onResetView, onAutoScale }: CtxProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: ctx.x, y: ctx.y });
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setPos({ x: Math.min(ctx.x, window.innerWidth - r.width - 8), y: Math.min(ctx.y, window.innerHeight - r.height - 8) });
  }, [ctx]);
  const act = (f: () => void) => () => {
    onClose();
    f();
  };
  const one = sel.length === 1 ? sel[0] : null;
  const locked = sel.length > 0 && sel.every((d) => d.locked);
  const item = (icon: React.ReactNode, label: string, f: () => void, kbd?: string, danger = false) => (
    <button className={`menu-item ${danger ? "danger" : ""}`} onClick={act(f)}>{icon}<span>{label}</span>{kbd && <span className="kbd">{kbd}</span>}</button>
  );
  const p = fmtPrice(ctx.price, digits);
  return (
    <>
      <div className="ctx-bg" onPointerDown={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div ref={ref} className="menu ctx-menu" style={{ left: pos.x, top: pos.y }} onContextMenu={(e) => e.preventDefault()}>
        {ctx.drawing && sel.length ? (
          <>
            <div className="menu-title">{one ? drawingName(one, digits) : `${sel.length} drawings`}</div>
            {one && item(<Settings2 size={15} />, "Settings…", () => onEdit(one.id), "dbl-click")}
            {item(<Copy size={15} />, "Clone", () => ctl.clone(ids(sel)))}
            {item(<ClipboardPaste size={15} />, "Copy", () => ctl.copy(), "Ctrl+C")}
            {item(locked ? <Unlock size={15} /> : <Lock size={15} />, locked ? "Unlock" : "Lock", () => ctl.update(ids(sel), { locked: locked ? undefined : true }))}
            {item(<EyeOff size={15} />, "Hide", () => ctl.update(ids(sel), { hidden: true }))}
            <div className="menu-sep" />
            {item(<ArrowUpToLine size={15} />, "Bring to front", () => ctl.order(ids(sel), Infinity))}
            {item(<ChevronUp size={15} />, "Bring forward", () => ctl.order(ids(sel), 1))}
            {item(<ChevronDown size={15} />, "Send backward", () => ctl.order(ids(sel), -1))}
            {item(<ArrowDownToLine size={15} />, "Send to back", () => ctl.order(ids(sel), -Infinity))}
            {one && onAlert && (one.kind === "hline" || one.kind === "hray") && (
              <>
                <div className="menu-sep" />
                {item(<BellPlus size={15} />, `Alert at ${fmtPrice(one.pts[0].p, digits)}`, () => onAlert(one.pts[0].p))}
              </>
            )}
            <div className="menu-sep" />
            {item(<Trash2 size={15} />, "Delete", () => ctl.remove(ids(sel)), "Del", true)}
          </>
        ) : (
          <>
            {ctl.canPaste && item(<ClipboardPaste size={15} />, "Paste", () => ctl.paste(), "Ctrl+V")}
            {item(<ToolIcon tool="hline" size={15} />, `Horizontal line at ${p}`, () => ctl.addLevel(ctx.price))}
            {onAlert && item(<BellPlus size={15} />, `Add alert at ${p}`, () => onAlert(ctx.price))}
            <div className="menu-sep" />
            {item(<RotateCcw size={15} />, "Reset chart view", onResetView, "Alt+R")}
            {item(<MoveVertical size={15} />, "Auto-fit price scale", onAutoScale)}
            <div className="menu-sep" />
            {item(hideAll ? <Eye size={15} /> : <EyeOff size={15} />, hideAll ? "Show drawings" : "Hide all drawings", onHideAll)}
            {item(<ListTree size={15} />, "Object tree", onTree)}
            {ctl.items.length > 0 && item(<Trash2 size={15} />, `Remove ${ctl.items.length} drawings`, () => {
              if (window.confirm(`Remove all ${ctl.items.length} drawings on this market?`)) ctl.clearAll();
            }, undefined, true)}
          </>
        )}
      </div>
    </>
  );
}

const clone = (d: Drawing): Drawing => JSON.parse(JSON.stringify(d));
const pointNames = (k: Kind, n: number): string[] =>
  k === "long" || k === "short" ? ["Entry", "Stop", "Target"]
    : k === "channel" ? ["Start", "End", "Parallel"]
    : k === "fibext" ? ["A", "B", "C"]
    : k === "callout" ? ["Anchor", "Label"]
    : n === 1 ? ["Price"] : Array.from({ length: n }, (_, i) => (n === 2 ? ["Start", "End"][i] : `Point ${i + 1}`));

/** Settings of one drawing: edits show live; OK records one undo step, Cancel puts it back. */
export function DrawingSettings({ ctl, id, digits, left, onClose }: { ctl: DrawController; id: string; digits: number; left?: boolean; onClose: () => void }) {
  const [orig] = useState(() => {
    const d = ctl.byId(id);
    return d ? clone(d) : null;
  });
  const [d, setD] = useState<Drawing | null>(orig);
  const [levels, setLevels] = useState(() => (orig?.levels ?? (orig?.kind === "fibext" ? FIB_EXT_LEVELS : FIB_LEVELS)).join(", "));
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
    ctl.commit(); // no-op unless something was saved while the panel was open (e.g. a drag) — keeps screen, save and undo in step
    onClose();
  };
  const k = d.kind;
  const ext = d.ext ?? EXT_DEFAULT[k] ?? 0;
  const fill = d.fill ?? FILL_DEFAULT[k] ?? 0;
  const step = 1 / 10 ** digits;
  const names = pointNames(k, d.pts.length);
  const applyLevels = () => {
    const v = levels.split(/[,\s]+/).map(Number).filter((x) => Number.isFinite(x));
    set({ levels: v.length ? [...new Set(v)].sort((a, b) => a - b) : undefined });
  };
  return (
    <div className={`draw-dlg ${left ? "left" : ""}`} onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") cancel();
        else if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "TEXTAREA") ok();
        e.stopPropagation();
      }}>
      <header><ToolIcon tool={k} size={16} /><span>{KIND_LABEL[k]}</span><div className="grow" /><button className="sel-del plain" onClick={cancel} title="Cancel (Esc)"><X size={15} /></button></header>

      <div className="dlg-sec">
        <span className="lbl">Colour</span>
        <div className="row">
          {COLORS.map((c) => <button key={c} className={`swatch ${d.color === c ? "on" : ""}`} style={{ background: c }} onClick={() => set({ color: c })} />)}
          <input type="color" title="Custom colour" value={d.color.slice(0, 7)} onChange={(e) => set({ color: e.target.value })} />
        </div>
      </div>

      {LINE_KINDS.includes(k) && (
        <div className="dlg-sec">
          <span className="lbl">Line</span>
          <div className="row">
            {[1, 1.5, 2, 3, 4].map((w) => (
              <button key={w} className={`chip-btn ${(d.width ?? (k === "brush" ? 2 : 1.5)) === w ? "on" : ""}`} onClick={() => set({ width: w })}>{w}px</button>
            ))}
          </div>
          {k !== "brush" && (
            <div className="row">
              {(["Solid", "Dashed", "Dotted"] as const).map((s, i) => (
                <button key={s} className={`chip-btn ${(d.dash ?? 0) === i ? "on" : ""}`} onClick={() => set({ dash: i ? (i as 1 | 2) : undefined })}>{s}</button>
              ))}
            </div>
          )}
        </div>
      )}

      {FILL_KINDS.includes(k) && (
        <div className="dlg-sec">
          <span className="lbl">{k === "text" ? "Background" : "Fill"} · {Math.round(fill * 100)}%</span>
          <input type="range" min={0} max={100} value={Math.round(fill * 100)} onChange={(e) => set({ fill: +e.target.value / 100 })} />
        </div>
      )}

      {(k === "trend" || k === "ray" || k === "extended" || k === "channel") && (
        <div className="dlg-sec">
          <span className="lbl">Extend</span>
          <div className="row">
            <label className="check"><input type="checkbox" checked={!!(ext & 1)} onChange={() => set({ ext: ext ^ 1 })} /> Left</label>
            <label className="check"><input type="checkbox" checked={!!(ext & 2)} onChange={() => set({ ext: ext ^ 2 })} /> Right</label>
          </div>
        </div>
      )}

      {(k === "text" || k === "callout") && (
        <div className="dlg-sec">
          <span className="lbl">Text</span>
          <textarea rows={3} autoFocus value={d.text ?? ""} onChange={(e) => set({ text: e.target.value })}
            onFocus={(e) => e.target.select()} />
          <div className="row">
            {[11, 13, 16, 20, 28].map((s) => (
              <button key={s} className={`chip-btn ${(d.size || (k === "callout" ? 12.5 : 13)) === s ? "on" : ""}`} onClick={() => set({ size: s })}>{s}</button>
            ))}
          </div>
        </div>
      )}

      {(k === "fib" || k === "fibext") && (
        <div className="dlg-sec">
          <span className="lbl">Levels</span>
          <input value={levels} onChange={(e) => setLevels(e.target.value)} onBlur={applyLevels} onKeyDown={(e) => e.key === "Enter" && applyLevels()} />
        </div>
      )}

      {k !== "brush" && (
        <div className="dlg-sec">
          <span className="lbl">Coordinates</span>
          {d.pts.map((pt, i) => (
            <div key={i} className="coord-row">
              <span>{names[i] ?? `Point ${i + 1}`}</span>
              <input type="number" step={step} defaultValue={pt.p} key={`${i}-${pt.p}`}
                onBlur={(e) => {
                  const v = parseFloat(e.target.value);
                  if (!Number.isFinite(v) || v === pt.p) return;
                  set({ pts: d.pts.map((q, j) => (j === i ? { ...q, p: v } : { ...q })) });
                }} />
              {k !== "hline" && <small>{nyFull(pt.t)} NY</small>}
            </div>
          ))}
        </div>
      )}

      <div className="row">
        <label className="check"><input type="checkbox" checked={!!d.locked} onChange={() => set({ locked: d.locked ? undefined : true })} /> Locked</label>
        <label className="check"><input type="checkbox" checked={!!d.hidden} onChange={() => set({ hidden: d.hidden ? undefined : true })} /> Hidden</label>
      </div>
      <footer>
        <button className="ghost-btn" onClick={cancel}>Cancel</button>
        <button className="ghost-btn ink" onClick={ok}>OK</button>
      </footer>
    </div>
  );
}

/** All drawings on the market, top of the z-order first. */
export function ObjectTree({ ctl, items, sel, digits, onClose, onEdit }: {
  ctl: DrawController; items: Drawing[]; sel: Drawing[]; digits: number; onClose: () => void; onEdit: (id: string) => void;
}) {
  const on = new Set(ids(sel));
  return (
    <div className="obj-tree" onPointerDown={(e) => e.stopPropagation()}>
      <header>
        <span>Objects · {items.length}</span>
        <div className="row">
          {items.some((d) => d.hidden) && (
            <button className="sel-del plain" title="Show all" onClick={() => ctl.update(items.filter((d) => d.hidden).map((d) => d.id), { hidden: undefined })}><Maximize size={14} /></button>
          )}
          <button className="sel-del plain" title="Close" onClick={onClose}><X size={15} /></button>
        </div>
      </header>
      <div className="list">
        {!items.length && <div className="muted small tree-empty">No drawings on this market yet.</div>}
        {[...items].reverse().map((d) => (
          <div key={d.id} className={`tree-row ${on.has(d.id) ? "on" : ""} ${d.hidden ? "off" : ""}`}
            onClick={(e) => (e.shiftKey || e.ctrlKey ? ctl.select(on.has(d.id) ? [...on].filter((x) => x !== d.id) : [...on, d.id]) : ctl.select([d.id]))}
            onDoubleClick={() => onEdit(d.id)}>
            <span className="tree-dot" style={{ background: d.color }} />
            <ToolIcon tool={d.kind} size={15} />
            <span className="tree-name">{drawingName(d, digits)}</span>
            <button title={d.hidden ? "Show" : "Hide"} onClick={stop(() => ctl.update([d.id], { hidden: d.hidden ? undefined : true }))}>
              {d.hidden ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
            <button title={d.locked ? "Unlock" : "Lock"} onClick={stop(() => ctl.update([d.id], { locked: d.locked ? undefined : true }))}>
              {d.locked ? <Lock size={13} /> : <Unlock size={13} />}
            </button>
            <button title="Delete" onClick={stop(() => ctl.remove([d.id]))}><Trash2 size={13} /></button>
          </div>
        ))}
      </div>
    </div>
  );
}
