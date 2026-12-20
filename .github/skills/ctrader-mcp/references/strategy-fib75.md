# Currency Pros (Ara) "Fibonacci algorithm" — notes for a replica

Source: https://youtu.be/5dProZ4q_lE ("I Automated My Trading Strategy So I Don't Have to Watch Charts", Ara, Dec 2026). Transcript in session `files/video/5dProZ4q_lE.txt`; strategy content is 05:50–25:00, the rest is vlog. The exact code is proprietary; items marked ⚙ are not stated and must be chosen by us. Unproven until backtested.

## Rules stated in the video
- Range = the impulse leg that made a **break of structure**; BOS needs a **full candle body close** beyond the previous swing low/high (wick-only breaks do not count; 09:49, 20:25).
- Entry = limit at the **75 % retracement** of the range (premium for sells, discount for buys) (07:45, 16:44, 23:55).
- Confluence: an **imbalance (FVG) sitting on the Fib entry level** (07:30, 16:10); **liquidity sweep** above/below the old high/low that made the range end (09:19); **volume profile** of the range — node at the entry helps, POC toward the target is "fine" (08:20). Combined into a 0–100 "trade score"; volume is a soft factor, not required (10:10).
- Stop = range extreme (range low for buys, high for sells); target = the opposite range extreme → **1:3** fixed (16:05, 17:47, 18:58).
- Break-even exists (one BE trade, 21:18) ⚙ trigger not stated.
- **Portfolio mode**: each asset has its own timeframe (15m / 1H / 4H) and "slightly different entry criteria" chosen from backtests (13:04–13:30). Assets named: USDJPY, GBPJPY, EURUSD, EURCHF, NZDUSD, CADCHF, EURCAD, GBPUSD.
- Avg hold 36 h; ~11 trades in Nov 2026 across the portfolio; +13.8 % for Nov (≈ +11 R ⇒ ≈ 1.25 % risk per trade). Backtest from 2020; live-tracked "a few months".
- Weaknesses Ara names himself: subjective range choice when a larger range sits to the left; weak BOS through consolidation (18:08, 20:15).

## Not stated (⚙ to choose and test)
Swing definition, which leg becomes "the range", minimum range size, how long the limit stays open, cancel if price hits target before entry, BE trigger, news filter, per-asset timeframes/tweaks, score weights.

## Backtest (Rust engine `nova-bt`, terminal Backtest page) — 2026-12-20
Rules as coded (`scanner/backtester/src/fib75.rs`): fractal swings (3 each side); BOS = body close above the last swing
high; leg = lowest low since that swing high → highest high, complete when that high is a confirmed swing; range
1.5–15 × ATR(14); FVG inside the leg within ±0.05 × range of the 75 % level (optional); buy limit at 75 %, stop = range
low − spread, target = range high; order cancelled if the target trades first or after 60 candles; fills on the same
candles, a candle touching stop and target = stop; costs from config (spread + round trip). Bearish = mirrored.
- 8 pairs (USDJPY GBPJPY EURUSD GBPUSD NZDUSD CADCHF EURCHF EURCAD), H1, 2020-01-01 → 2026-12-19, 1 % risk not
  compounded: 2,403 trades, win 27.1 %, PF 0.93, net −128 %, max DD 165 %; in sample (→2023) −127 %, out of sample
  (2024→) −1 % (PF 1.00). Per pair: GBPJPY +41 %, GBPUSD +22 %, the rest negative (NZDUSD −67 %, CADCHF −53 %).
- Without the FVG filter: 5,678 trades, PF 0.86, net −675 %.
- 1 year M30 sweep (64 sets: entry 0.618–0.79, FVG on/off, min range 1–4 ATR, BE off/1.5R): all negative, best −32R.
→ No edge in this reconstruction as a single uniform rule set. Ara's "portfolio mode" picks a timeframe and tweaks per
pair — testable with the sweep, but per-pair selection must be judged on out-of-sample years only.
