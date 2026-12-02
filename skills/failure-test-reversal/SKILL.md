---
name: failure-test-reversal
description: Four-pillar failure-test (false breakout) reversal — support/resistance level, failure-test trigger, RSI-divergence confirmation, and a full trade plan (entry, stop-loss, take-profits, sizing).
metadata:
  author: stock-buddy
  version: "1.0.0"
  mode: ["momentum"]
---

# Failure Test Reversal

Rule-based reversal system built on the four pillars of a trading strategy: the level, the trigger, the confirmation, and risk management.

## The four pillars

1. **The level** — horizontal support/resistance zones built from clustered swing pivots; a level must have been tested at least twice to qualify.
2. **The trigger** — the failure test: price pierces the level intrabar but closes back inside, trapping breakout traders. A failed break above resistance signals a sell/short; a failed break below support signals a buy/long.
3. **The confirmation** — RSI(14) divergence aligned with the reversal: price higher high with RSI lower high (bearish), or price lower low with RSI higher low (bullish).
4. **Risk management** — entry at the trigger-bar close; stop-loss beyond the failure-test wick plus a 0.25x ATR cushion; first take-profit at 2R, second at the opposite level; position size from fixed fractional risk (default 1% of capital per trade).

## Inputs

- `ohlcv` (required, >=60 daily bars; 200+ preferred)
- `risk_pct_per_trade` (optional, default 1)
- `ticker`, `as_of`

## Output

Weighted 10-criterion checklist (level 25%, trigger 30%, confirmation 20%, risk 25%) with grade A+..F, plus `key_metrics.trade_plan` carrying `direction` (buy/sell), `entry`, `stop_loss`, `take_profit_1` (2R), `take_profit_2` (opposite level), `risk_per_share`, and `position_size_per_10k`.

## Execution rules

- Enter at the close of the trigger candle (the plan's `entry` is the trigger-bar close); the setup decays fast — a trigger older than 5 bars fails the recency criterion.
- Confluence matters: the confirmation criterion only passes when the RSI divergence agrees with the trigger direction. Trigger plus confirmation together is a materially stronger setup than either alone.
- All exits are fixed before entry: stop-loss and both targets come out of the plan, not out of the trade.

## Discipline and refinement

Backtest the rules on historical OHLCV before trading them, paper-trade the signal live before committing capital, and keep a trading journal (setup, grade, outcome, emotional state) to find where the edge actually is. The framework is modular: the confirmation can be swapped (MACD divergence instead of RSI, candlestick patterns) and the level source can change (supply/demand, all-time highs) as long as all four pillars stay in place — the detection helpers in `detect.ts` are separate functions for exactly this reason.
