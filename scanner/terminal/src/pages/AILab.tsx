import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, BookMarked, Check, ChevronRight, Loader2, MessageSquarePlus, Square, Trash2, Wrench, X } from "lucide-react";
import { api } from "../api";
import type { AIStatus } from "../types";
import { Markdown } from "../components/Markdown";
import { Page } from "./Soon";

type ChatRow = { id: string; title: string; updated_at: string; status: string };
type Note = { id: number; created_at: string; title: string; body: string };
type Item =
  | { kind: "user" | "assistant"; text: string }
  | { kind: "tool"; name: string; args: Record<string, unknown>; done: boolean; summary: string | null; link: string | null; ms: number | null };
type Chat = { id: string; title: string; status: "running" | "done" | "error"; error: string | null; items: Item[]; stopping: boolean;
  usage: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number; calls?: number } };
type Home = { status: AIStatus; chats: ChatRow[]; notes: Note[]; limits: { questions_per_day: number; backtests_per_day: number } };

const TOOL: Record<string, string> = {
  get_strategy: "Read the live rule", get_research_notes: "Read the research notes", list_backtests: "Listed backtests",
  get_backtest: "Backtest report", get_backtest_trades: "Backtest trades", lab_analysis: "Strategy lab", data_coverage: "Checked cached data",
  run_backtest: "Backtest", list_live_trades: "Trade journal", get_live_trade: "Trade", live_market_state: "Live engine",
  recent_events: "Engine events", get_candles: "Candles", save_note: "Notebook",
};
const RUNNING: Record<string, string> = { run_backtest: "Running a backtest", lab_analysis: "Measuring every trade", get_candles: "Reading candles" };

const SUGGEST = [
  "Review every executed trade so far: did each follow my rules, and what went wrong on the losers?",
  "Which markets, entry hours and weekdays drag the live rule down? Propose one filter and check it holds in 2024–2025 too.",
  "Is the 4H FVG size rule (zone_min_atr 1.0) the best choice? Test 0.75 and 1.25 on NAS100 and XAUUSD without overfitting.",
  "What does the engine see right now — which markets are closest to an A+ setup?",
];

const argText = (a: Record<string, unknown>) => {
  const parts: string[] = [];
  if (Array.isArray(a.symbols)) parts.push((a.symbols as string[]).join(", "));
  if (a.symbol) parts.push(String(a.symbol));
  if (a.tf) parts.push(String(a.tf));
  if (a.start || a.end) parts.push(`${a.start ?? "2020"} → ${a.end ?? "now"}`);
  if (a.params && typeof a.params === "object") parts.push(Object.entries(a.params as object).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(" · "));
  if (a.id) parts.push(String(a.id));
  return parts.filter(Boolean).join(" · ");
};
const ago = (iso: string) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString();
};

function ToolLine({ it }: { it: Extract<Item, { kind: "tool" }> }) {
  const args = argText(it.args);
  const body = (
    <>
      <span className="lt-ico">{it.done ? <Wrench size={12} /> : <Loader2 size={12} className="spin" />}</span>
      <span className="lt-txt">
        <b>{it.done ? TOOL[it.name] || it.name : RUNNING[it.name] || TOOL[it.name] || it.name}</b>
        <em>{it.done ? it.summary || args : args}</em>
      </span>
      {it.link && <ChevronRight size={13} className="lt-go" />}
    </>
  );
  return it.link ? <a className="lab-tool" href={it.link} title="Open">{body}</a> : <div className="lab-tool">{body}</div>;
}

export function AILab({ sub }: { sub: string | null }) {
  const [home, setHome] = useState<Home | null>(null);
  const [chat, setChat] = useState<Chat | null>(null);
  const [q, setQ] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const loadHome = useCallback(() => api.get<Home>("/ai/lab").then(setHome).catch((e) => setErr((e as Error).message)), []);
  const loadChat = useCallback((id: string) => api.get<Chat>(`/ai/lab/chats/${id}`).then((c) => {
    setChat(c);
    return c;
  }), []);

  useEffect(() => {
    loadHome();
  }, [loadHome]);
  useEffect(() => {
    setErr(null);
    if (!sub) {
      setChat(null);
      return;
    }
    loadChat(sub).catch((e) => setErr((e as Error).message));
  }, [sub, loadChat]);
  const running = chat?.status === "running";
  useEffect(() => {
    if (!running || !chat) return;
    const t = window.setInterval(() => loadChat(chat.id).then((c) => {
      if (c.status !== "running") loadHome();
    }).catch(() => {}), 1500);
    return () => window.clearInterval(t);
  }, [running, chat?.id, loadChat, loadHome]);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat?.items.length, chat?.status]);

  const send = async (text: string) => {
    if (!text.trim() || sending) return;
    setSending(true);
    setErr(null);
    try {
      if (chat) {
        await api.post(`/ai/lab/chats/${chat.id}/messages`, { message: text });
        await loadChat(chat.id);
      } else {
        const r = await api.post<{ id: string }>("/ai/lab/chats", { message: text });
        window.location.hash = `#/lab/${r.id}`;
      }
      setQ("");
      loadHome();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSending(false);
    }
  };
  const remove = async (id: string) => {
    if (!window.confirm("Delete this chat?")) return;
    await api.del(`/ai/lab/chats/${id}`).catch((e) => setErr((e as Error).message));
    if (chat?.id === id) window.location.hash = "#/lab";
    loadHome();
  };
  const configured = !!home?.status.configured;
  const u = chat?.usage;

  return (
    <Page crumb="AI Lab" title="AI strategy lab"
      intro={<>An analyst that reads everything in the platform — the live rule, research notes, every backtest and its strategy-lab measurements, your executed trades and the live engine — and runs new backtests on the cached history to test ideas. It can't trade or change settings: it proposes, you decide.</>}
      aside={home && <span className={`chip ${configured ? "" : "warn-chip"}`}>{configured ? `${home.status.model} · ${home.limits.backtests_per_day} backtests/day` : "AI not configured"}</span>}>
      <div className="lab">
        <aside className="card lab-side">
          <button className="ink-btn" onClick={() => { window.location.hash = "#/lab"; }}><MessageSquarePlus size={15} /> New chat</button>
          <div className="lab-list">
            {(home?.chats || []).map((c) => (
              <a key={c.id} href={`#/lab/${c.id}`} className={`lab-row ${chat?.id === c.id ? "on" : ""}`}>
                <span className="ellipsis">{c.title}</span>
                <em>{c.status === "running" ? <Loader2 size={11} className="spin" /> : c.status === "error" ? "error" : ago(c.updated_at)}</em>
                <button className="icon-btn" title="Delete" onClick={(e) => { e.preventDefault(); remove(c.id); }}><Trash2 size={12} /></button>
              </a>
            ))}
            {home && !home.chats.length && <div className="empty small">No chats yet.</div>}
          </div>
          <button className="lab-notes-head" onClick={() => setNotesOpen((v) => !v)}>
            <BookMarked size={13} /> Notebook · {home?.notes.length ?? 0}<ChevronRight size={13} className={notesOpen ? "rot" : ""} />
          </button>
          {notesOpen && (
            <div className="lab-notes">
              {(home?.notes || []).map((n) => (
                <details key={n.id}>
                  <summary><span className="ellipsis">{n.title}</span>
                    <button className="icon-btn" title="Delete note" onClick={(e) => {
                      e.preventDefault();
                      if (window.confirm("Delete this note?")) api.del(`/ai/lab/notes/${n.id}`).then(loadHome);
                    }}><X size={12} /></button>
                  </summary>
                  <Markdown text={n.body} />
                </details>
              ))}
              {!home?.notes.length && <div className="empty small">Findings the AI saves appear here and in every later chat.</div>}
            </div>
          )}
        </aside>

        <section className="card lab-main">
          <div className="lab-scroll" ref={scroller}>
            {!chat && (
              <div className="lab-empty">
                {!configured && home && <div className="warn small">The AI provider isn't configured on the server yet.</div>}
                <h3>What should we look into?</h3>
                <div className="lab-suggest">
                  {SUGGEST.map((s) => <button key={s} disabled={!configured || sending} onClick={() => send(s)}>{s}</button>)}
                </div>
              </div>
            )}
            {chat?.items.map((it, i) => it.kind === "tool" ? <ToolLine key={i} it={it} /> : (
              <div key={i} className={`lab-msg ${it.kind}`}>{it.kind === "user" ? <p>{it.text}</p> : <Markdown text={it.text} />}</div>
            ))}
            {running && (
              <div className="lab-msg assistant muted"><Loader2 size={14} className="spin" /> {chat?.stopping ? "Wrapping up…" : "Thinking…"}</div>
            )}
            {chat?.status === "error" && <div className="warn small">{chat.error}</div>}
          </div>
          {err && <div className="warn small">{err}</div>}
          <form className="lab-ask" onSubmit={(e) => { e.preventDefault(); send(q.trim()); }}>
            <textarea rows={2} placeholder={configured ? "Ask about the strategy, a trade, a backtest idea…" : "AI not configured"} value={q}
              disabled={!configured || running} onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(q.trim()); } }} />
            {running
              ? <button type="button" className="lab-send stop" title="Stop and answer with what it has" onClick={() => chat && api.post(`/ai/lab/chats/${chat.id}/stop`).then(() => loadChat(chat.id))}><Square size={13} /></button>
              : <button className="lab-send" disabled={!configured || sending || !q.trim()} title="Send">{sending ? <Loader2 size={15} className="spin" /> : <ArrowUp size={15} />}</button>}
          </form>
          <p className="lab-foot">
            {u?.calls ? <><Check size={11} /> {u.calls} AI calls · {((u.prompt_tokens || 0) / 1000).toFixed(0)}k in ({((u.prompt_cache_hit_tokens || 0) / 1000).toFixed(0)}k cached) · {((u.completion_tokens || 0) / 1000).toFixed(1)}k out · </> : null}
            {home?.status.model && <>{home.status.model} · </>}Analysis, not financial advice. Backtests it runs appear under Backtest as “AI · …”.
          </p>
        </section>
      </div>
    </Page>
  );
}
