# ICT Scanner → Nova Terminal

Since 2026-12-21 the application is the **Nova Terminal** at `/app/` (charts, the live IFVG engine on every market,
alerts with phone push, backtests, automation on a connected cTrader account). The sections from "Symbols and grades"
on describe the retired multi-strategy scanner (kept in the code, off unless `ICTSCAN_LEGACY_SCAN=1`).

Originally: a read-only market scanner for the top-down market-structure strategy in
[strategy-spec.md](../.github/skills/ctrader-mcp/references/strategy-spec.md). It reads candles from the cTrader
desktop app's local MCP server, detects setups S1–S4, and shows the analysis, setups, and notifications on a local dashboard.

## Run
- Dashboard: <http://127.0.0.1:8765>
- Starts automatically at logon (Task Scheduler task **ICT Scanner**, with a 10-minute watchdog). cTrader must be open and
  logged in, with Settings → MCP server → *Enable MCP server* ticked. Recommended: untick *Allow trading via MCP*.
- Install / reinstall: `powershell -ExecutionPolicy Bypass -File install-autostart.ps1`
- Run manually: `%LOCALAPPDATA%\ictscan\venv\Scripts\python.exe -m ictscan` from this folder.
- Stop: `Stop-ScheduledTask "ICT Scanner"`; remove: `Unregister-ScheduledTask "ICT Scanner"`.

## Run on a server (cTrader Open API, no desktop app)
Set `ICTSCAN_SOURCE=openapi` and the scanner reads candles from the cTrader Open API (JSON over WebSocket,
`ictscan/openapi.py`) instead of the desktop app, so it can run 24/7 on a Linux server. The market-data connection is
read-only: only the view scope (`accounts`) is requested and only read messages can be sent (order placement is the
separate, admin-only Automation connection below).
1. Register an app at <https://openapi.ctrader.com/apps> (view permission only) and add the redirect URL
   `http://localhost:8765/oauth/callback` (and/or `https://<your-domain>/oauth/callback`).
2. Put `CTRADER_CLIENT_ID`, `CTRADER_CLIENT_SECRET` and `CTRADER_ACCOUNT_ID` in `openapi.env` in the data folder (or the
   environment), open the dashboard at `/oauth/start` and allow access. Tokens are saved to `openapi-tokens.json` and renew
   automatically (the refresh token rotates, so only **one** scanner may use a token file at a time).
3. Check: `python -m ictscan.openapi` (prints the account and compares recent H1 bars with the desktop app if it is open).
4. Docker: `cd deploy && cp .env.example .env` → fill in → `docker compose up -d --build`. Data lives in the
   `ictscan-data` volume; set `ICTSCAN_PASSWORD` whenever the dashboard is reachable from the internet.

Tests: `python -m unittest discover -s tests -v` (from this folder).

**Live deployment (2026-10-22):** <https://scanner.zuristay.com> (login user `cliff`; password in
`%LOCALAPPDATA%\ictscan\server-login.txt` on the PC). Droplet 143.110.219.173, code in `/root/ictscan`, container `ictscan`
(`cd /root/ictscan/deploy && docker compose -f docker-compose.yml -f docker-compose.zuristay.yml up -d --build` to update),
served through the ZuriStay Caddy. The server owns the rotating Open API tokens (in the `deploy_ictscan-data` volume); do not
run a second Open API scanner with the same tokens. Logs: `docker exec ictscan tail -f /data/ictscan.log`.

## Data and restarts
Candles, setups, and notifications are stored in `%LOCALAPPDATA%\ictscan\ictscan.db` (outside OneDrive); the log is
`ictscan.log` in the same folder. After a restart the scanner fills the candles it missed, replays them, and records what
happened to each setup while it was offline (those notifications are marked "while the scanner was offline").
The first ever scan backfills about 7 days of history and marks those notifications as read.

## Layout
- `ictscan/engine/` — structure, FVGs, order blocks, liquidity, sweeps (`core.py`), W/D key levels (`levels.py`),
  setup detectors (`setups.py`), top-down summary (`topdown.py`).
- `ictscan/data.py`, `mcp.py`, `openapi.py`, `source.py`, `store.py`, `runner.py` — data sync, cTrader clients (desktop MCP /
  Open API), SQLite, scan loop.
- `ictscan/web/` — FastAPI app and static pages (Lightweight Charts by TradingView).
- Tunable parameters: `ictscan/config.py`.

## Terminal (`/app/`, 2026-12-19)
A TradingView-style web terminal ("Nova Terminal", name in `terminal/src/brand.ts`) that will replace the scanner pages.
Look (modelled on the Currency Pros terminal the user shared): warm light-grey canvas, white cards, black active states,
gold accents, gold/charcoal candles, Inter; dark mode toggle in the sidebar and on the sign-in page (colours are CSS
variables in `terminal/src/styles.css`, chart colours in `terminal/src/lib/theme.ts`). Layout: collapsible icon sidebar,
symbol picker + timeframe pill + live price above the chart, drawing toolbar and community vote (`/api/v2/votes`, one
take/skip per member per market per NY day) below it, right column = setup score card, scanner card (`/api/v2/scanner`:
score/bias/live setups for all 46 markets; flagged markets from the flag button) and position-size card; the AI review
opens as a panel over the chart with a numbered "What I looked at" list and Replay. Fib drawings carry a volume profile
with the POC; swing points are marked with small triangles; drawings have undo/redo.
Time axis like TradingView for Pepperstone/OANDA symbols: the trading day runs 17:00 → 17:00 New York, so the chart is
given display times = NY clock + 7 h (`dispTime` in `terminal/src/lib/time.ts`). Daily/weekly candles carry their trading
date (the candle opening Sunday 17:00 NY is Monday), intraday labels are NY clock, the new date appears at 17:00 NY,
optional session-break lines mark each trading-day start, and the tag in the corner shows UTC-5/UTC-4. Drawings are still
stored in real UTC (the drawing layer maps times through its own bar list); crypto bars that collide in the November DST
hour are merged.
- **Alerts** (`ictscan/alerts.py`, `/api/v2/alerts*`): per-member price alerts (rises to / falls to / crosses) checked
  against the live quotes every second by a background thread; each fires once. The feed merges the member's alert events
  with the scanner's MMXM / PDS / PBT notifications; the terminal polls it every 6 s, shows toasts (soft chime, can be
  muted) and an unread badge, and draws active alerts as dashed gold lines (bell on a selected horizontal line creates
  one). Email is optional: `ICTSCAN_SMTP_HOST/PORT/USER/PASSWORD/FROM` and a login that is an email address.
- **Backtests** (`ictscan/backtests.py`, `/api/v2/backtests*`, page `#/backtest`): Rust engine in `backtester/`
  (`nova-bt`, JSON in → JSON out; `cargo test --release`, built into the image by the Dockerfile's first stage at
  `/app/bin/nova-bt`). Strategies (each is one Rust module; data, fills, stats and UI are shared):
  `fib75` (any timeframe; skill's strategy-fib75.md), `pbtheory` (H4/H1 zones + M5 entries, port of
  `engine/pbtheory.py`), `m4h` (D1/H4/M30, port of `engine/m4h.py`, one entry × one target per run) and `ifvg` (the
  user's NAS100 Inverse FVG Playbook: windows → daily bias → 1H/4H/D1 FVG tap → liquidity sweep → 5m inversion → 1H
  liquidity target, then account rules — one position, max trades/day, stop after a win; news filter from
  `ictscan/news.py`, sent to the engine as `events`; trigger 5m, 15m or "auto" = the highest of 5/4/3/2/1m with an FVG
  in the leg, which also loads 1m candles — only the windows + 3 h lead-in, `near_ifvg_window`). Multi-timeframe
  strategies declare `tfs` (timeframe → warm-up days loaded before the start) in `STRATEGIES`; the form then shows a
  fixed timeframe label. The Rust ports match the Python engines trade for trade (same trades and R on 5 markets ×
  E1–E5 and on 3 markets × 12 PB variants, 2026-12-20). Output: stats, monthly P&L, equity, in/out-of-sample split,
  Monte Carlo (10,000 reshuffles for drawdowns + bootstrap fan), trades; `sweep` mode runs a parameter grid. Delete:
  the bin on a card or in a report, or Select… → Delete selected / Delete all (`POST /api/v2/backtests/delete` with
  `ids` or `all`; members only their own, admin all); a waiting or running job that is deleted stops. One job
  at a time; history comes from the chart cache (Open API, fetched once in 20k-candle chunks) and is streamed to the
  engine in 20k-row batches (`ChartData.history_batches`). The engine runs each market as soon as it has read it and
  frees its candles before the next (markets never interact; the request's `markets` come last), so memory holds one
  market: cap 2.5M candles **per market** (`MAX_MARKET_CANDLES`), any number of markets. NAS100 2020→2026 with the
  1–5m trigger = 1.84M candles, ≈ 190 MB peak, ≈ 30 s. Timing: a PB run of NAS100 + XAUUSD M5 takes ≈ 15 s from cache
  (first download ≈ 8 min), the engine itself ≈ 1 s; 8 pairs × 7 years of H1 ≈ 10 s.
- Removed 2026-12-20: S1–S4 setup detectors (`engine/setups.py` keeps only `ny`/`stage`), `backtest.py`,
  `research.py`, the S1–S4 `/backtest` page (now redirects to the terminal's Backtest).
Source in `terminal/` (React + TypeScript + Vite, Lightweight Charts v5 with our own drawing layer); `npm run build` writes
the app into `ictscan/web/terminal/`, which FastAPI serves at `/app/` (commit the build — the Docker image copies only
`ictscan/`). Dev: run the backend on port 8790 and `npm run dev` (proxies `/api`).
- **Logins**: `ictscan/accounts.py`, `DATA_DIR/platform.db` (scrypt hashes, HttpOnly session cookie, 30 days). The first start
  creates the admin from `ICTSCAN_USER`/`ICTSCAN_PASSWORD`; the admin adds members on the Members page (plan + end date —
  an expired member cannot sign in; payments later). Classic pages accept the session or Basic auth; browsers without a
  login are sent to the terminal's sign-in.
- **API** `/api/v2/*` (`web/platform.py`): symbols with the broker's contract specs (Open API asset list + symbol by id,
  read-only, cached a day in meta `symbol_specs`), candles for every market m1–w1 (`chartdata.py`: fetched from the Open
  API on demand and cached in `DATA_DIR/chart.db`; scrolling back loads older history; without the Open API the scanner's
  bars are resampled with broker-aligned buckets; the response carries `synced` = last Open API refresh, so candles closed
  before it are final), live quotes for all 46 markets (polled each second), `GET /stream/{sym}` — server-sent events
  with every spot quote of one market pushed the moment it arrives (`OpenAPIClient.watch` wakes the stream from the
  reader thread) and its forming 1-minute bar built from every tick (`OpenAPIClient.quote`;
  streams end after 10 min and the browser reconnects), the analysis checklist + score (from the
  sweep / order-block / PB boards and live MMXM/PDS/PBT setups), per-user drawings and preferences, AI review.
- **AI review** (`ai.py`): off until `ICTSCAN_AI_PROVIDER` (openai | anthropic | azure), `ICTSCAN_AI_KEY` and optionally
  `ICTSCAN_AI_MODEL`/`ICTSCAN_AI_URL`/`ICTSCAN_AI_DAILY` are set in `deploy/.env`. Sends candles, checklist and drawings only.
- Chart: timeframes 1m–W, NY-time axis, volume, EMA 20/50/200, previous-day high/low; tools trend, ray, horizontal line/ray,
  vertical line, rectangle, Fib (0.25 … 0.79 with the OTE band and 0.75 highlighted), long/short position, text, measure;
  magnet, drag/resize, colours, Delete/Esc, screenshot, full screen. Position size calculator uses the broker contract size
  and converts the quote currency to USD with live quotes. Portfolio, Journal and News pages are placeholders for the next
  phase.

## Automation — trading on one connected account (`trading.py`, `ifvg_live.py`, 2026-12-21)
The market-data connection stays view-only. Trading is a **separate** Open API connection, token (scope `trading`,
`DATA_DIR/openapi-trade-tokens.json`) and account, admin only, off until switched on:
- **Connect:** Automation page → "Connect cTrader account" (OAuth with a one-time `state` nonce `trade.…`, same
  `/oauth/callback`) → choose the account (live accounts are blocked unless `ICTSCAN_TRADE_ALLOW_LIVE=1`) → Switch on.
- **Guards (server, `TradeDesk`):** stop loss on every order; risk at the stop ≤ max risk per trade (% of balance, default
  3, ceiling 5) using the quote → deposit rate from the account's own quotes (no rate = refused); daily loss limit (equity
  vs the first look after 17:00 New York, default 6 %, ceiling 10) halts new orders until the next trading day; max open
  positions + pending orders (3); one order per client id; kill switch = switch off, cancel all orders, close all
  positions. A watch thread looks at the account every minute while trading is on. Everything goes to `trade_log`
  (platform.db) and fills/closes/halts to the admin's alert feed.
- **Order ticket (Nova):** select a long/short drawing → ▶ Trade → market now (relative SL/TP from the price the size was
  measured on, on the symbol's price grid) or at the drawn entry (limit or stop picked from the side of the market, absolute
  SL/TP, GTC); size from the risk % (`/trade/preview`), Confirm sends `/trade/order`.
- **Signals (IFVG on every market, below):** a fresh entry from the live engine becomes a signal. Mode (Automation page):
  **Auto** = placed at once at the default risk (all guards apply; one at a time on its own thread), **Ask me** = pending for
  10 min until Approve, **Off** = alert only. Approve/Auto send a market order with the signal's stop/target, refused if
  price already ran > 0.5R or past the stop/target.
- API (`web/trading_api.py`, admin): `GET /api/v2/trade/state`, `POST /trade/connect | settings | preview | order | kill`,
  `GET /trade/accounts`, `POST /trade/positions/{id}/close | amend`, `/trade/orders/{id}/cancel`,
  `/trade/signals/{id}/approve | reject`.
- **Trades (journal):** Automation page → Trades: every executed trade (open first), click → entry / SL / TP / exit, time in
  trade (live), P/L and R, the setup (grade, 4H zone, sweep) and the annotated chart (the backtest screenshot drawing,
  refreshed every 30 s while it runs). Built from `trade_log` — the order row keeps the broker's `position_id`, the fill
  and close events carry it (partial closes summed) — plus `trade_signals` (the engine's evidence) and the live position.
  `GET /trade/trades`, `/trade/trades/{id}`, `/trade/trades/{id}/shot`.
- **AI trade advice** (`trade_review.py`): "AI advice" on an open trade (hold / protect / reduce / exit + suggested stop,
  optional question) or "AI review" on a closed one. Sent: the trade, its setup evidence, 1m excursion since entry, last
  5m/1H candles, news within 3 h — no account data. Advice only: nothing is changed on the account. Needs
  `ICTSCAN_AI_PROVIDER` / `ICTSCAN_AI_KEY` (see `ai.py`). `POST /trade/trades/{id}/advice`.
- **AI lab** (`ai_lab.py`, `web/ai_lab_api.py`, page `#/lab`, admin, 2026-12-21): a chat with a strategy analyst
  (DeepSeek `deepseek-v4-pro` through the OpenAI-compatible API: `ICTSCAN_AI_PROVIDER=openai`, `ICTSCAN_AI_URL=
  https://api.deepseek.com`, `ICTSCAN_AI_MODEL`, key in the droplet's `deploy/.env` only). It calls tools on the server:
  the live rule + every backtest parameter, research notes (this README's IFVG sections, shipped in the image) + its
  notebook (`ai_notes`), backtests (list, report with breakdowns, trades, strategy lab), cached-data coverage,
  `run_backtest` (= the live rule + changed params through the normal backtest queue, clamped to cached candles so
  nothing is downloaded, ≤ `ICTSCAN_AI_LAB_BACKTESTS`/day, default 30), the trade journal, the live engine's state /
  events, candles. No tool trades or changes settings — it proposes. Each question runs on a thread (≤ 24 tool calls,
  then it must answer; Stop = answer now; ≤ `ICTSCAN_AI_LAB_DAILY` questions/day, default 40); chats in `ai_chats`
  keep the provider messages verbatim (DeepSeek's thinking mode needs every earlier `reasoning_content` back).
  `GET /api/v2/ai/lab`, `POST /ai/lab/chats`, `GET /ai/lab/chats/{id}`, `POST …/messages | …/stop`, `DELETE …`.

## Live IFVG engine — the only scanner (`ifvg_live.py`, `backtester/src/serve.rs`, 2026-12-21)
The old multi-strategy scan loop (MMXM / sweeps / PB / OB / S1–S4 over the store) no longer runs (`ICTSCAN_LEGACY_SCAN=1`
brings it back) and the old dashboard pages (`/`, `/sweeps`, `/pb`, `/obs`, `/swing`, `/cycles`, …) redirect to the
terminal at `/app/`. The scanner process still owns the cTrader connection (live quotes, candles).
- **Engine:** `nova-bt --serve`, the backtest engine as a daemon (JSON lines): every market's d1/h4/h1/m5/m1 candles in
  memory; live minutes are folded into 5m/1H (UTC) and 4H/daily (the broker's server-time alignment, read from its newest
  candle). `scan` = the playbook's trades on closed candles (`ifvg::run`, live: a running trade is `open`) + `ifvg::status`
  (current/next window, marked levels, per side: daily bias, latest 1H/4H/D FVG tap since 17:00 NY, the window's sweep) —
  the same rules as the backtest. 5–13 ms per market.
- **Feed:** all 46 markets subscribe to the broker's live 1m trend bars (Open API 2135, read-only); a minute is closed when
  the next one starts (close = that tick's bid; live bars carry no close) or 3 s after it ends without a tick. Every closed
  minute → `m1` op → one scan of the markets that changed. History at start (d1 160 d, h4 90 d, h1 48 d, m5 30 d, m1 3 d),
  one market's h4/d1/h1/m5 re-read every ~78 s (each market hourly), the last 6 h re-read after a reconnect.
- **Events** (`ifvg_events`, unique key; a market's first scan after a restart records silently except entries):
  `bias` window open with yesterday's daily bias · `tap` HTF FVG in the bias direction tapped · `sweep` marked level swept
  in the window · `entry` inversion trigger (→ signal) · `exit` the engine's trade hit target/stop. They are the alert
  feed's "IFVG" items (toasts) and phone pushes. The terminal's setup card = the four steps for the open market, the
  scanner card = every market's furthest stage (`/api/v2/analysis/{sym}`, `/api/v2/scanner`, `/api/v2/ifvg/events`).
- **Live rule since 2026-12-26 = playbook "B · 4H only · entry cap 2.0"** (`ifvg_live.PARAMS`; the user's choice from an
  AI-lab study; the Backtest form opens on it). 1 bias: yesterday's close above / below the close before it, body ≥ 30 %
  of the range · 2 level: the first touch of an untouched 4H FVG in the bias direction (≤ 20 days old) since 17:00 NY ·
  3 the zone holds: no 5m close through its far side before the entry · 4 sweep: in the Asian (20:00–00:00) or NY
  (08:30–12:00) window a marked level is taken (Asian / previous day / prior NY / equal highs-lows) · 5 entry: a 1–5m
  candle closes through the leg's newest FVG · 6 the entry is at most 2× the 1H ATR beyond the zone (`zone_max_atr`) ·
  7 stop beyond the leg, at least 1× the 5m ATR · 8 target the nearest 1H swing ≥ 1.5R · 9 at most 2 trades a day, stop
  after 2 losses or a win, no entries 30 min after CPI/NFP; account: 1 % risk, −4 % daily loss limit. "Ready" alert =
  1–4 met and the day's limits not reached (`ifvg::status`, `taken`); the setup card, alerts and trade screenshots show
  the same nine checks (`ev.dist`, `ev.stop_rule`, `ev.bias` are recorded for both rules). The engine keeps 30 days of
  5m live (`serve.rs` KEEP) so a 20-day zone's earlier touches are known; replay of NAS100 Sep–Dec 2026: the live
  engine takes all 10 backtest trades, "ready" shown before 9. **Backtest (server, 2020-01 → 2026-12, 1 % risk):**
  NAS100 201 tr, 33.8 % wins, +0.32 R, PF 1.44, max DD 26 R, without the best 5 trades +0.11 R; by year 2020 +0.20,
  2021 −0.07, 2022 +0.15, 2023 +1.00, 2024 +1.19, 2025 +0.71, **2026 −0.52** (29 tr); NY +0.40 R, Asian −0.15 R.
  XAUUSD + US30 + US500: 592 tr, −0.20 R (gold −0.06, US500 −0.20, US30 −0.33). Forex untested. The AI-lab figure
  behind the choice (172 tr, 37.2 %, +0.46 R, DD 10 R) stopped at 2026-01-01, before the locked year.
- **Previous live rule "reaction"** (2026-12-21 → 26; still `entry_rule: reaction` in the backtest form): daily
  bias → in the NY morning the manipulation leg itself makes the **first touch of an unmitigated 4H FVG** (and reaches it)
  → no 5m close beyond the zone's far side → the highest 1–5m FVG of that leg is inverted = entry; stop beyond the leg (at
  least 2× the 5m ATR), target 1H liquidity ≥ 2R; **A+ only** = the leg swept a marked level or a recent intact 15m swing
  on its own side. Why: an audit of the first 7 live entries (old playbook rule) found none where the leg touched the zone
  (taps 2–4 h earlier, mostly the Sunday reopen; entries 0.6–1.9 × 1H ATR from the zone; 4 zones already broken; sweeps
  on the wrong side). Backtest 2020-03→2026-12 on the markets with cached 1m (NAS100, XAUUSD, US30, US500): old rule
  2516 tr −0.065 R; reaction 1H/4H/D zones −0.19 / −0.22 / −0.45 R; NY window only is the one that works; NY + 4H
  rule **471 tr, 30.4 % wins, +0.18 R, PF 1.25** (2020–23 +0.10, 2024→ +0.27), every market positive (US500 +0.04).
  **Live since 2026-12-21 night: only obvious FVGs** (`zone_min_atr` 1.0 = the 4H FVG at least as tall as the 4H ATR;
  a 0.06× ATR US500 gap had shown "ready"): **94 tr, 36.2 % wins, +0.61 R, PF 1.92** (2020–23 +0.41, 2024→ +0.77),
  every market positive; thresholds 0.9–1.25 all hold up, 1H zones stay weak (threshold picked after trying several,
  so expect less live). Other markets are untested. Also tested (same 4 markets, full 1m): any time of day (`windows: all`, 17:00 → 17:00 NY) 2096 tr
  −0.08 R (by entry hour: NY AM +0.18, London 02–05 +0.14 but 2024→ −0.08, Asian 20–00 −0.30, 00–02 −0.39); 1H zones
  with the 4H trend (`h1_trend`) in the NY window: the 1H trades −0.23 R (−0.18 without the trend gate). Live markets
  (`MARKETS`): NAS100, US500, US30, XAUUSD + the 28 forex pairs. Trade screenshots of reaction trades: 1 daily bias ·
  2–3 the zone and its first touch · 4–8 execution, with the rules checklist (numbers each rule was checked with) as a
  footer — the same lines go to the AI advisor.

## Phone app and notifications (2026-12-21)
Mobile-first terminal: under 900 px a bottom tab bar (Charts · Auto · Alerts · Tests · More), stacked cards, chart menus
and dialogs as bottom sheets. Installable PWA (`public/manifest.webmanifest`, PNG icons, `public/sw.js`, no offline cache).
Web push (`push.py`, `pywebpush`, VAPID key `DATA_DIR/vapid.pem`, contact `ICTSCAN_PUSH_CONTACT`): Alerts page → Phone
notifications → choose kinds (A+ setup ready — waiting for the IFVG, IFVG entries, my trades — admin, my price alerts) →
Turn on; one subscription per device (`push_subs`), gone ones (404/410) are dropped. Since 2026-12-21 the IFVG engine
only alerts two stages (`ifvg_live.ALERT_STAGES`): **ready** = in the window the daily bias holds, the current leg made the
first touch of an unmitigated 4H FVG, the zone holds and the leg swept liquidity (A+) — only the 1–5m inversion is
missing (`ifvg::status` → `ready`; replay on NAS100: present 1 min before 10 of 12 entries, the other 2 touched the zone
and inverted inside the same 5m candle) — and **entry**. Bias / tap / sweep / exit are recorded silently (scanner card
only); devices subscribed to the old per-stage kinds were moved to "ready". The Alerts page's **A+ setups** list is live
(`LiveIFVG.setups()` in `/alerts/feed` → `setups`): a setup is listed while it is ready or its trade runs and drops out
once invalid; older stage alerts and entries from the earlier rules are silenced at start. iPhone: Share → Add to Home Screen first (iOS 16.4+).

## Nova chart (`chart/`, Rust, 2026-12-20 — phases 0, 1, 2, 3 (ICT overlays), 4-lite, 5)
One renderer for the browser chart and the server-side backtest screenshots (plan: session plan.md). Crate
`nova-chart`: `chart.rs` (bars, viewport = bar spacing + right offset, price scale, New York trading-day time axis
— 17:00 NY day break, labels ranked year/month/day/12h/4h/1h/30m/15m/5m, no overlaps —, series, panes, grid, axes,
last-price label, legend, overlays), `drawings.rs` (user drawings: rendering, hit-testing, handles, time ↔ bar
mapping), `ict.rs` (ICT overlays), `series.rs` (styles, scale modes, line series, panes, Heikin Ashi), `spec.rs`
(JSON for overlays/lines/panes/drawings/ICT, shared by the browser and `nova-shot`), `text.rs` (fontdue, embedded Inter subset —
OFL, `assets/`), `scale.rs`, `time.rs`, `theme.rs` (cream/dark).
Axis-aligned shapes are written straight into the RGBA buffer (tiny-skia's generic fill cost ~10 µs per call).
- **Default engine (2026-12-20):** the Terminal opens on **Nova**; Classic stays one click away (`nova.engine.v2`).
- **Phase 1 — Terminal chart on Nova.** The Terminal header has a **Nova / Classic** switch (saved per
  browser); Classic is lightweight-charts with the original drawing layer.
  `components/chart/NovaChartPanel.tsx`: styles candles / hollow / OHLC bars / line / area / baseline / Heikin Ashi;
  price scale Auto / Log / % (from the first visible close) / Inverted; volume pane with a draggable splitter;
  EMA 20/50/200 lines, swing markers, PDH/PDL, price-alert lines and the AI-review highlight as overlays;
  drag to pan (also vertically once the scale is manual), wheel / trackpad pinch / two-finger pinch to zoom, drag the
  price axis to stretch it (double-click = auto), drag the time axis to zoom (double-click = reset), arrow keys /
  +/− / Home; crosshair with optional magnet (OHLC snap) and per-pane values; HTML legend (OHLC, change vs previous
  close, EMA and volume values); go to date (New York time, loads older history as needed); older history loads
  when scrolling to the left edge (1,500 bars per request); live forming candle from the open market's quote stream
  (`useLiveQuote`; the 1 s poll is the fallback) with the server's tick-exact 1-minute high/low (`lib/liveBars.ts`), and
  every 20 s the broker's newest 3 candles replace / widen ours (`reconcile`). The Open API serves closed candles
  only, so `/bars` (newest page) ends with the forming candle built on the server (`ChartData.forming`: closed lower-
  timeframe candles since it opened, d1/h4 ← h1 ← m1, plus the broker's live minute) — it opens where it really opened
  instead of at the first tick the page saw. Countdown to the candle's close under the last-price tag; time-zone picker
  in the corner (`nova.tz`: Exchange = New York or a city zone; only the clock changes, the trading day stays 17:00 →
  17:00 New York; offsets come from the browser's `Intl` as steps for the Rust renderer). Dragging the chart up / down
  (> 10 px) turns Auto scale off like cTrader. Candle colours: presets or custom pickers in the Candles menu
  (`view.colors`). Zoom-in box like TradingView (magnifier button or Z): drag a box and it fills the chart (time and
  price, Auto off, up to ~250 px per candle); zoom out (button or Shift+Z) steps back through the history, Esc
  cancels. PNG download
  and copy-to-clipboard with the legend drawn in; full screen. Settings in `localStorage` (`nova.view`, `nova.ind`).
  Panes never take more than half the chart height; on screens ≤ 900 px the chart keeps at least 360 px.
- **Phase 2 — drawing tools on Nova (2026-12-20).** Trend line, ray, extended line, arrow, horizontal line / ray,
  vertical line, parallel channel (3 clicks), rectangle, ellipse, path (double-click / Enter ends it), brush, Fib
  retracement (classic levels, OTE band, volume profile + POC), trend-based Fib extension (A, B, C), long / short
  position, text, callout, price range, date range, date & price range. Tool bar under the chart: grouped fly-outs
  (each group remembers its last tool, `nova.tools`), long/short, magnet (Ctrl inverts it while drawing), stay in
  drawing mode (`nova.stay`), undo/redo, hide all, object tree, remove all. Two-point tools: two clicks or press-drag;
  right-click or Esc cancels. Select = click, Shift/Ctrl-click = multi-select, Ctrl+A = all; drag the body (all
  selected, bar-snapped) or a handle; Del deletes, Ctrl+C / Ctrl+V copy-paste (also across markets), Ctrl+Z / Ctrl+Y.
  Shortcuts Alt+T trend, Alt+H horizontal line, Alt+J horizontal ray, Alt+V vertical, Alt+F Fib, Alt+C channel,
  Alt+B brush. Selection bar: colours, settings, lock, clone, alert (horizontal lines), delete; right-click menu:
  settings, clone, copy, lock, hide, z-order (front / forward / backward / back), alert, delete — on the empty chart:
  paste, horizontal line / alert at the price, reset view, auto-fit, hide drawings, object tree, remove all. Settings
  dialog (double-click) in TradingView's layout: draggable, tabs Style / Text / Coordinates / Visibility, footer
  Template ▾ (save as default — new drawings of that kind use it, `nova.tpl.<kind>` —, apply default, reset) ·
  Cancel · Ok; colour palette and line-style pop-ups; live preview, Ok = one undo step, Esc / Cancel restores.
  Fib retracement / extension Style tab as on TradingView: trend line (on/off, colour, style), levels line, extend
  lines, reverse, the level grid (24 levels: TradingView's defaults + the ICT 0.25 / 0.705 / 0.75 / 0.79, each with
  on/off, editable value and colour; + add level), use one colour, background (fills between levels, opacity),
  labels left / center / right × top / middle / bottom, prices, levels as values or percents, font size; plus
  volume profile and OTE band for the retracement. Stored as `fib` on the drawing (drawings without it keep the
  classic one-colour look). Coordinates: price + New York date/time per point. Visibility: per timeframe (`tfs`).
  Object tree: z-order list with show/hide, lock, delete. Selected drawings tag their prices on the axis and shade
  their price/time span; horizontal lines always tag their price. PNG export draws them without handles.
  Split: Rust (`drawings.rs`) renders, hit-tests (`nc_hit`) and converts coordinates (`nc_logical_at`,
  `nc_time_of_logical`, `nc_price_at`, `nc_magnet` …); `terminal/src/components/chart/novaDrawings.ts` owns the state
  machine, undo and clipboard; `NovaDrawUI.tsx` the React parts. Drawings use the classic format (`Drawing` in
  `drawings.ts`, saved via `/api/v2/drawings/{sym}`) with optional style fields (`width`, `dash`, `fill`, `ext`,
  `size`, `levels`, `fib`, `tfs`, `hidden`, `locked`), so existing drawings show unchanged; Classic skips the kinds and hidden
  drawings it cannot draw but keeps them when it saves. A timeframe switch keeps the drawings and their undo history.
  `nova-shot` panels accept `drawings` (+ `pip`/`unit`) too.
- **Phase 3 (part 1) — ICT overlays, 2026-12-20.** Detection lives in the shared crate **`ict/` (`nova-ict`)**, used
  by both the chart and the backtester (`backtester/src/common.rs` re-exports its `swings`, `structure_state`,
  `ny_offset`; outputs byte-identical to before on all four strategies): New York time / trading day / week, strict
  fractal swings, close-based structure with BOS / CHoCH events, three-candle FVGs with first touch, inversion (a
  close through the far side) and IFVG invalidation, equal highs / lows, session ranges, sweeps. `chart/src/ict.rs`
  turns them into overlays, rebuilt when bars / settings change (≈ 1.4 ms for 1,500 bars + 1,500 1H bars):
  FVGs of the chart timeframe and 1H / 4H / D (higher-timeframe gaps followed on the chart's own candles once the
  chart data starts, labelled "1H FVG"), the 5 newest open gaps per side (touched ones fainter), optional filled
  gaps, IFVGs (the other side's colour, outlined); swing markers (n = 3) and BOS / CHoCH (dashed level + tag);
  previous day / week high-low and equal highs / lows (0.1 × ATR, last 48 h) — live levels run to the price axis
  with a tag, swept ones stop faded at the sweep candle; day (17:00), 00:00 and week opens. Indicators menu sections
  Chart / ICT · imbalances / structure / liquidity (saved in `nova.ind`); higher-timeframe bars (1H, 4H, D, W) are
  loaded only when a switch needs them and refreshed every minute (`nc_set_htf`). `nova-shot` panels accept `ict` +
  `htf` too.
- **Session boxes (2026-12-21)** — `chart/src/sessions.rs` is a Rust port of the Sessions group of our TradingView
  indicator `addons/tradingview/ICT Scanner Levels.pine` (same rules and colours): Asia 20:00–00:00, London
  02:00–05:00, NY AM 07:30–11:30, NY PM 13:30–16:00 New York (editable; a start from 17:00 belongs to the next
  trading day, weekend days roll to Monday), boxes from the chart's own candles; "Days with labels" (1–60: "ASIA  H …"
  above, "L …" below, rows alternate), the latest day with open / close ticks (not on H1), "O … → C …" and dotted
  high / low lines to the sweep ("· swept 07:50"), a dashed border while a session is forming; "History" (off / 1 /
  3 / 6 months / 1 year) as plain boxes (≤ 470) plus session shading; charts up to 1H only. Indicators menu section
  "Sessions · ICT kill zones" (on by default, saved in `nova.sess`); `nc_set_sessions`; `nova-shot` panels accept
  `sessions`. It replaces the generic killzone bands / session high-low switches of the first ICT round. Next in
  phase 3: standard indicators (SMA, VWAP, ATR, RSI, MACD, Bollinger) in Rust, then news markers.
- Browser: `npm run wasm` (in `terminal/`) builds `--target wasm32-unknown-unknown --features wasm` (plain C-ABI
  exports in `wasm_api.rs`, no wasm-bindgen; with serde_json for layers ≈ 1 MB, 370 KB gzip) into
  `terminal/src/chart/nova/nova_chart.wasm`; `novaChart.ts` blits frames into a canvas, the crosshair is a cheap
  overlay canvas. Test page `#/chart-lab`.
- Server: `nova-shot < request.json > chart.png` (Docker stage `chart` → `/app/bin/nova-shot`, `ICTSCAN_SHOT_BIN`);
  panels accept `style`, `lines` and `panes` too; `nova-shot --bench` for timings, `nova-shot --bench spec.json` times a
  real single-chart request (pan frames and live-tick frames).
- Measured: 3200×1800 (Retina) frame 7.8 ms native / ≈ 8 ms WebAssembly steady state (1500×900 in the browser:
  ~2 ms + 0.5 ms blit); PNG (fast compression) 14 ms; a 1m screenshot on the droplet 39 ms end to end.
  Tests: `cargo test --release` in `chart/` (calendar/NY offsets, ticks/formatting, pan direction + zoom anchor,
  time-axis ranks, every style × scale mode round-trips prices, panes/crosshair/magnet, live ticks, go to date,
  manual scale, off-screen overlays ignored by the auto scale, layers JSON, Heikin Ashi; drawings: time ↔ bar
  mapping, ray clipping, hit-testing + handles, position / channel geometry, every kind renders, drawings JSON keeps
  indices and reads classic drawings).
- **Backtest screenshots (phase 4-lite, 2026-12-20).** The IFVG engine attaches `ev` (evidence) to every trade:
  window, bias candle, tapped HTF FVG (tf, range, formed, tap), swept level (kind, side, price, time), leg (start →
  extreme), watched gap (tf, range, times), inversion candle, 1H target swing. `Chart.overlays` (band, rect, hline with
  label/axis tag, line, marker) + `show_last`/`title`; `nova-shot` composes several panels under a header.
  `ictscan/shots.py` builds the request: 1H/4H context + execution panel (the timeframe steps up for long trades;
  then a zoomed 1m/5m "setup" panel is added → 3 panels). `GET /api/v2/backtests/{id}/shot?i=&size=full|thumb&dark=`
  renders on demand (droplet: thumb ≈ 0.2 s, full 0.35–1.1 s), `Cache-Control: immutable`, nothing stored on disk.
  The Backtest report's trade section is a screenshot gallery (filters: result, session, trigger timeframe, sweep)
  and the trade window shows the full screenshot (← → keys). Older jobs have no `ev` — re-run them to get the
  annotations (they still get a position-only screenshot).
- **Strategy lab (phase 5, 2026-12-20).** `ictscan/lab.py` measures each IFVG trade (~25 measurements: sweep kind,
  tap → entry time, entry distance from the zone in ATR, daily volatility vs normal, leg/gap/stop sizes …) and splits
  them into groups per period: tune 2020–23 (rules are searched here), validate 2024–25 (only checked), 2026 locked
  (counted, never shown). `GET /api/v2/backtests/{id}/lab`, report section 07; clicking a group filters the gallery.
  Rules worth testing become engine params (`tap_max_h`, `zone_max_atr`, `min_vol_ratio`) — filtering trades after
  the fact is not the same as an engine rule (daily trade/loss limits change which trades happen). Always also check
  the average without the 5 best trades: the first NAS100 results were carried by a few untradeable tiny-stop runners.
  Zone options `zone_min_atr` (minimum HTF FVG size × its ATR) and `zone_hold` (skip when a 5m candle closed through
  the zone before the entry) help NAS100 but not US30/US500 — see findings.md (2026-12-20). In screenshots the context
  panel's entry candle is drawn as it stood at the entry and later candles are faded ("after entry →").

## Symbols and grades
Scans NAS100, US30, US500 (S&P 500 CFD), EURUSD, GBPUSD, AUDUSD, USDCAD, USDJPY, XAUUSD and GBPJPY (`SYMBOLS` in
`config.py`; add the digits in `web/static/common.js` and a cost in `backtest.py` when adding one). Every setup gets a
grade (`grade()` in `engine/setups.py`):
- **A** — with the 4H and 1H trend, daily trend not against it, POI at a weekly/daily key level, and no other check failed
  (pending checks such as R:R before the entry is known do not count against it).
- **B** — with the 4H trend and daily not against it, but a check failed. **C** — against the 4H or the daily trend.

The dashboard lists and notifies only the grades in `SHOW_GRADES` (default `("A",)`); all setups are still stored.
News is not checked — look at the economic calendar before acting.

## Previous-day sweep scanner (`/sweeps`)
Lists the markets (46: `M4H_SYMBOLS` in `config.py` — 28 FX pairs, gold/silver, 11 indices, oil/gas, BTC/ETH) whose price
traded through the previous trading day's high or low today (17:00 → 17:00 New York, Pepperstone's D1 candle) **and**
whose latest 1H candle closed back inside the previous day's range. A pop-up comes once per market and side per day when
the first 1H candle closes back inside; when a later 1H candle closes back beyond the level the market leaves the list
("accepted"). Engine `engine/pdsweep.py`, records `engine/pdsweep_live.py`, page `web/static/sweeps.html`. Runs only on
the Open API scanner (the droplet; `ICTSCAN_PDS=1` forces it), every scan on M5 candles (1H built from them).
Past year: on 86 % of market-days a previous-day level is traded through; at a given time about 13–18 markets are
"swept" by this definition; after a confirmed sweep price went back through the sweep extreme before the previous day's
midpoint 54 % of the time (midpoint first 31 %) — a place to look, not an entry.

It replaced (2026-11-29) the live 4H manipulation candle scan; `/m4h` now redirects here. The 4H research code stays:
`engine/m4h.py` and `python -m ictscan.m4h_backtest [--anchor broker|tom]` on `hist-m4h.db` (no edge found).

## PB theory tab (`/pb`)
PB Trading's "PB Theory" (7 videos: FVGs, inverse FVGs, liquidity, A+ setups, conditions, react-don't-predict) on the
46 markets. Zone = a 4H or 1H FVG (candle 1/3 wicks don't meet, middle candle in its direction, gap ≥ 0.1 ATR), valid
until a candle of that timeframe closes through it. Retest = price back in the zone. Trigger = "tap a gap, inverse out of
it": the 5m leg into the zone must leave 5m FVGs, and a 5m close beyond the highest (lowest) of them is the market entry;
stop beyond the leg's wick + spread; targets 1R, 2R and the nearest untaken 1H swing (≥ 1R). Window 24 h (1H) / 48 h (4H)
after the first retest. Engine `engine/pbtheory.py` (bullish code, bearish on mirrored prices; binary search over
range-min tables for the first retest and the stop/target hits), board and records `engine/pbtheory_live.py`, computed in
`Scanner.scan_pds` on the last 6500 5m candles (`PB_M5_WINDOW`), meta `pb_board`. Every row has reasons ("why") and a
"✓ trend" flag (zone in the direction of the 4H structure when it formed). Pop-ups: `PB_ALERT` = 4H zones with the 4H
trend, on trigger only (live 7–11 Dec: ~67 1H and ~22 4H triggers a day across the 46 markets); retests are listed as
info notifications. Backtest: `python -m ictscan.pb_backtest [--symbols …] [--workers N]` on `hist-m4h.db` (broker H4 +
5m from 21 Oct 2025, 1H built from 5m); 10 markets (US indices, gold, 6 FX): every timeframe × target × filter negative,
best 4H with the 4H trend at 1R −0.06 R/trade (49.9 % wins), 4H all at 1R −0.08 R, 1H at 1R −0.13 R.
Platform backtest (Rust `pbtheory`, 2026-12-20) on NAS100 + XAUUSD, M5 1 Jan 2020 → 19 Dec 2026, costs in (in-sample
< 2024 ≤ out-of-sample): 4H zones are about break-even — 1R with trend 1,194 tr +0.032 R (IS −0.027 / OOS +0.108),
2R with trend +0.019, 2R without the trend filter 1,773 tr +0.038 R (PF 1.06, max DD 47.5 R), 1R without +0.023,
liquidity with trend 180 tr +0.009; inversion body ≥ 1 ATR makes 4H worse (−0.023). 1H zones negative (−0.010…−0.042).
None reaches the pass bar (+0.15 R, PF 1.3); the 4H "edge" exists only after 2024 and a 47 R drawdown breaks any prop
firm's limits. Stop placement (`stop`, 2026-12-20, user: stop below the 5m inversion candle): the platform default is now
`inversion` (stop beyond the entry candle + spread, ≈ 5× tighter: NAS100 avg risk 38 vs 195 pts) and `leg` = the Python
engine's pull-back stop. Same data/period, 4H with trend: 1R −0.135 R (leg +0.032), 2R −0.074 R (leg +0.019), liquidity
−0.114 R (720 tr); 4H all 2R −0.081 R; 1H with trend 2R −0.114 R. Tighter stops get hit by 5m noise and costs weigh
more per R.

## Order blocks tab (`/obs`)
Tom Camp's order blocks (SMC lesson 3, video 0UyvuQ9HgBY) on the same 46 markets, H1 by default and H4: the last
down-close (up-close) candle at a swing low (high), valid once a later candle closes beyond its high (low); "with FVG" when
the move away left a fair value gap. The tab lists the order blocks price is in now and the 3 nearest untouched ones per
side per market, with entry (near edge), stop (beyond the swing + spread), target (nearest untaken swing = liquidity) and
2R; a close beyond the far edge removes one. Confluence flags: the OB's swing went through the previous day's level, and the
market is on the PD sweeps list on that side today. Engine `engine/orderblocks.py` (`find`, `board_row`), computed in
`Scanner.scan_pds` every scan (H1 synced hourly for the 36 extra markets), stored as meta `ob_board`; no pop-ups.
Backtest (past year, 46 markets, costs included, H1 built from M30): H1 with FVG −0.16 R/trade at 2R (without FVG
−0.33 R), with the swing through the previous day's level −0.09 R, H4 with FVG −0.10 R — no version made money.

## MMXM — the main strategy (2026-10-24)
The user's chosen model: ICT market maker buy/sell models with SMT across NAS100/US30/US500, rules in
[strategy-mmxm.md](../.github/skills/ctrader-mcp/references/strategy-mmxm.md). Detector `engine/mmxm.py` (the sell model
is the buy logic on price-mirrored series), dashboard records `engine/mmxm_live.py`, backtest
`python -m ictscan.mmxm_backtest [--db hist-indices.db]`. Built as specified (both timeframes, stop below the MSS
FVG) except that every stop is at least `min_stop_pips` from its entry (NAS100 15, US30 20, US500 20 points, in
`engine/mmxm.py`); MMXM alerts pop up while S1–S4 stay muted (`ALERT_SETUPS`). Backtest (Oct 2025 – Oct 2026, costs
included) with that minimum stop: +83R over 541 trades (max drawdown −60R; the old tight stop: −3R, max drawdown −111R).
Before the minimum stop:
as specified swing +0.93R/trade (113 trades, but only +0.2R without the 3 best) and intraday −0.25R (428 trades); the
swing version with the stop beyond the reversal extreme was the only one positive in both halves after capping outliers.
The dashboard shows only NAS100/US30/US500 and only MMXM signals (`DASHBOARD_SYMBOLS` / `DASHBOARD_SETUPS` in
`config.py`; set them to `()` to show everything again — all symbols are still scanned).

Live tracking: an announced setup is followed to its outcome even when the detector later prefers a newer swing point for
the same reversal (`mmxm.run(keep=…)`; the record gets `superseded: true` and a note) and even after the 7-day detection
look-back (open swing trades run up to 10 days); a setup older than the candles held closes as "No longer tracked".
**Weekly report** (`weekly.py`): page `/weekly` and `/api/mmxm/weekly?week=YYYY-MM-DD` list every MMXM setup by the
trading week it was confirmed in (Sun 18:00 → Fri 17:00 NY) with outcome and R, totals per mode and the running forward
record; after each Friday close the runner posts one notification `WEEKLY-MMXM-<friday>` (meta `mmxm_weekly_sent`).
**Swing tab** (`/swing`, `/api/swing`): only the MMXM swing setups — live signal cards, the swing record (overall and per
index) and every closed swing setup with a per-index filter.

## Time cycles (PXH / PXL)
`engine/cycles.py` (after Frank369's time-cycle lecture) builds New York-time cycles — month (D1), week (H4), trading day
(H1) and the six 90-minute windows 07:00–16:00 (M5) — and for the previous cycle gives PXH, PXL, EQ (50 %) and the full
range of the candle that made the high/low. The current cycle is read against it: **PXH held / PXH failed / PXL held /
PXL failed / inside** (holding = price stays beyond the level or inside its candle; failing = closes back through the
candle — a first warning only). Dashboard page **Time cycles** (`/cycles`): order-flow matrix for the three indices,
cycle cards with a PXL–EQ–PXH gauge, and a chart with shaded cycles and each previous cycle's levels drawn only across
the following cycle. On cTrader: `python -m ictscan.draw_cycles NAS100 [--kinds month,week,day,90m] [--dry-run]`
draws PXH/PXL (solid) and EQ (dotted) across the current cycle with short labels, one colour per cycle (week purple,
day blue, 90-min amber, month white), replacing only its own previous drawing. `--boxes` instead draws the latest day's
six 90-minute windows as TradingView-style session boxes — a ≈15 % translucent fill (`#AARRGGBB` colours work in
`add_chart_object`) plus a 70 % outline, one colour per window (07:00 violet, 08:30 amber, 10:00 teal, 11:30 grey, 13:00 blue,
14:30 pink; the forming window has a dashed outline and spans to its end), labelled "08:30 · 163" (start · range); up to 18
objects, own record file.

**New York session plan** (`engine/nyplan.py`, overview page): for each index, the next/current NY session (after 16:00
it plans the next trading day) — a lean from four votes (week and day cycle reads, D1 and 4H structure; needs a 2-vote
margin, else "two-sided"), the six 90-minute windows (done / live / next with each window's high/low, countdown), the
nearest untouched liquidity above and below (session levels + day/week PXH/PXL, equal prices merged), and two if/then
scenarios — "Sell the buy-side raid" and "Buy the sell-side raid" with trigger, MMXM entry, targets and invalidation —
ordered by the lean (primary / alternative). The lean only orders the scenarios; it is not a forecast.

**Draw from the dashboard**: the Time cycles page, each symbol page and each NY-plan card have a "Draw on cTrader" toolbar
(PXH/PXL levels with week/day/90-min/month ticks, 90-min boxes, session levels, SMT, clear). The browser sends the request
to the scanner running on this PC (`http://127.0.0.1:8765/api/draw`, also from the hosted dashboard — the PC endpoint only
accepts the dashboard origins in `DRAW_ORIGINS` and answers the Chrome/Edge private-network preflight; allow "local network
access" if the browser asks). `ictscan/drawing.py` picks the chart (active chart of the symbol, else its open chart brought to
the front, else a new chart), re-checks the active chart before every object and keeps per-chart records, so redrawing
replaces only the scanner's own `MCP_` objects. The server copy (Open API) has no drawing endpoint.

**Chart add-ons without MCP** ([../addons/README.md](../addons/README.md)): a cTrader indicator and an MT5 expert (draws
only) download `GET /api/feed/<symbol>?groups=boxes,cycles,levels,smt&kinds=…&token=<ICTSCAN_FEED_TOKEN>` every minute
and draw the same objects as the buttons above. `ictscan/feed.py` turns `drawing.plan_for` / `plan_smt` output into plain
pipe-separated lines (MQL5 has no JSON parser), maps broker names (USTEC → NAS100 …) and caches 20 s. The feed has its own
read-only key and is the only path that bypasses the dashboard login.

## SMT divergence (NAS100 · US30 · US500)
`engine/smt.py`, computed every scan (store meta `smt`, `/api/smt`, overview and Time cycles pages):
- **Cycle SMT** — for the 90-minute, day and week cycles: which indices took the previous cycle's PXH / PXL. Some took the
  high and some did not = bearish SMT (sell the weaker one that held); mirror at the lows = bullish SMT.
- **Swing SMT** on M5 / M15 / H1 — consecutive swing highs (lows) compared across the three indices around the same times
  (±2 bars; within 0.1 × ATR counts as equal, EQH/EQL, and is ignored). Status: *watch* (divergence, no shift yet),
  *confirmed* (an index closed through the swing between the two points — the market structure shift),
  *absorbed* (every index went on to a new extreme).
SMT is a warning that a reversal may be coming, not an entry; the MMXM rules still need the 5m shift + FVG.
**Verdict** (`smt_verdict`, top of the SMT section): every live SMT is ranked (Week 5 › Day 4 › 90-min = 1H 3 › 15m 2 › 5m 1).
Step 1 *direction* = the strongest SMT of weight ≥ 3; step 2 *timing* = a 5m/15m SMT the same way that formed after it;
step 3 *entry* = the MMXM signal on the index that refused (weak one at highs, strong one at lows). Opposite SMTs of weight
≥ 3 are shown as a caution.
`draw smt` draws only the direction SMT (label at this index's cycle high/low: "▼ Day SMT (took PXH)" / "(held PXH)") and
the timing SMT (line between this index's two swing points + "▼ 5m SMT LH").

**Live prices**: the Open API client streams spot quotes for the three indices; the dashboard polls `/api/live` every
second (price, forming M5/M15/H1 candle, signal distance, cycle countdowns). Quotes older than 120 s count as closed
market (no forming bar). Signals still come from closed 5-minute candles (scan starts ~5 s after each close).

## Today's key levels and daily lean
`engine/session.py` adds, for every symbol, the current New York trading day's (rolls at 17:00 NY) key levels — PWH/PWL,
PDH/PDL, Asia (20:00–00:00), London (02:00–05:00) and New York AM (09:30–11:30) highs/lows, midnight and 09:30 opens — with
"untouched" / "taken at …" status, plus a daily lean from six inputs (D1/4H/1H structure, price vs midnight open, London
direction, Asia-range raid; lean needs a 2-vote margin) and the nearest untouched liquidity above/below with random-walk
odds. Shown on each symbol page ("Today's key levels & bias", chart layer "Today's levels").
Draw them on the active cTrader chart: `python -m ictscan.draw_levels NAS100` (replaces only its own previous drawing;
best run after London, around 09:00 NY).
Evidence (2026-10-22, saved year, NAS100 and US30): none of the lean inputs predicted the 09:30–16:00 direction better than
40–57%, and "nearest level is hit first" (88–95%) matched random-walk odds (87–89%) — the lean is context, not a forecast.

## Stops and trade management
Stops go beyond the structural level by 0.25 × H1 ATR (never less than the spread buffer) and at least 1 × H1 ATR from the
entry; at +1R the scanner sends a "move stop to break-even" alert and tracks the trade at break-even (`stop_buffer_atr`,
`stop_min_atr`, `be_at_r` in `config.py`; set all three to 0 for the old tight stops). Chosen by a stop study on the
backtest trades (design Apr–Jun, validation Jul–Sep) and confirmed by a full engine backtest: −0.22R → −0.09R per trade,
worst trade −18R → −1.25R, and grade A became the best grade (+0.16R over 26 trades — too few to call an edge).

## Status and research tools
Backtests (`python -m ictscan.backtest fetch|run`) and an event study (`python -m ictscan.research events|analyze`) found no
mechanical edge in setups S1–S4 on the original six markets, so setup pop-ups are muted and the dashboard is used as a top-down
analysis tool. Results are on the dashboard's Backtest page and in `%LOCALAPPDATA%\ictscan` (`backtest-*.json`,
`research-analysis.txt`). The validation (2026-06-17 → 2026-09-11) and sealed (→ 2026-10-17) periods are still unused.
