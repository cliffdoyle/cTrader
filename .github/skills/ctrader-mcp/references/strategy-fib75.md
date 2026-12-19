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
