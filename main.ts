// Clean Hourly Solana paper bot — regime-gated cross-sectional momentum.
//
// Idea: the final is a blind forward 72 hours ranked by absolute net PnL,
// with a place only for bots that also beat equal-weight buy-and-hold.
// So the bot wants full participation in an uptrend and near-cash in a
// downtrend, decided from the bars themselves rather than a fixed bet:
//
//   1. Probe: 5% of starting equity in every symbol on the first tradable
//      bar (35% invested), so an immediate rally is not missed while the
//      12-hour signal window is still filling, yet a first-day slide can
//      only dent the book.
//   2. Signal (from bar 12, then every 12 bars up to bar 60): each symbol
//      scores 0.5*log-return(3h) + 1.0*log-return(12h) minus a realised
//      volatility penalty (0.3 * sigma of the last 24 hourly returns,
//      scaled to 12h). Short-horizon drift plus half-day trend, with
//      jumpy names discounted.
//   3. Regime gate: if the median score across the universe is negative
//      the tape is broadly falling, so target exposure collapses to 8%
//      and nothing is topped up; if the median is positive the target is
//      ~100% spread evenly over the top 6 scoring symbols (each capped
//      at 24% of equity, under the 25% harness cap). Symbols scoring
//      below -0.005 are dropped entirely.
//   4. Rotation mechanics: exits are sold first; the buys that spend
//      their proceeds go out on the next bar (a sell never funds a buy
//      in the same reply). Top-ups under $50 are skipped to save fees.
//   5. Catastrophe stop: a position 12% under its cost is sold and the
//      symbol cools down for 12 bars. This is insurance for the 25%
//      drawdown guardrail, not a routine exit — tighter stops tested
//      worse, whipsawing out of recoveries.
//   6. Min-trades guard: from bar 48, if fewer than 10 fills have
//      landed, a $75 top-up of the strongest 6h symbol keeps the book
//      safely above the 8-trade guardrail.
//
// Orders carry bounded max_slippage_bps (250 buys / 600 sells) instead
// of accepting any next-open move. Fully deterministic: no clock, no
// environment, no randomness — the same bars give the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_BPS = 500; // 5% of starting equity per symbol
const FIRST_SIGNAL_BAR = 12;
const SIGNAL_EVERY = 12;
const LAST_SIGNAL_BAR = 60;
const HOLD_COUNT = 6;
const SCORE_FLOOR = -0.005;
const BULL_EXPOSURE = 1.0;
const BEAR_EXPOSURE = 0.08;
const PER_SYMBOL_CAP = 0.24;
const STOP_LOSS = 0.12;
const COOLDOWN_BARS = 12;
const MIN_TOPUP_USD = 50;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 600;

/** Close history per symbol, one entry per batch (null before its first bar). */
const closes = new Map<string, (number | null)[]>();
/** Bar index (tradable bars only) until which a stopped symbol may not re-enter. */
const cooldownUntil = new Map<string, number>();
/** Buys deferred to the next bar because this bar sold their funding. */
let deferred: { targets: string[]; exposure: number } | null = null;
let filledTrades = 0;
let probed = false;

function logReturn(history: (number | null)[], barsBack: number): number {
  const now = history[history.length - 1];
  const then = history[history.length - 1 - barsBack];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return 0;
  return Math.log(now / then);
}

function realisedVol(history: (number | null)[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, history.length - 24); i < history.length; i++) {
    const a = history[i - 1];
    const b = history[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function score(symbol: string): number {
  const history = closes.get(symbol) ?? [];
  return 0.5 * logReturn(history, 3) + logReturn(history, 12) - 0.3 * realisedVol(history) * Math.sqrt(12);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Buy orders lifting each target toward its equal share of target exposure. */
function topUpOrders(state: BarsState, targets: string[], exposure: number): OrderInput[] {
  if (targets.length === 0) return [];
  const quoteScale = 10 ** state.hello.capital.quote_scale;
  const equityUsd = Number(state.equity) / quoteScale;
  const weight = Math.min(PER_SYMBOL_CAP, exposure / targets.length);
  let cashLeft = Number(state.cash) / quoteScale;
  const orders: OrderInput[] = [];
  for (const symbol of targets) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldUsd = held === undefined ? 0 : Number(state.value(symbol, held.qty)) / quoteScale;
    const want = equityUsd * weight - heldUsd;
    const roomUsd = Number(state.weightRoom(symbol)) / quoteScale;
    const spend = Math.min(want, roomUsd, cashLeft * 0.99);
    if (spend < MIN_TOPUP_USD) continue;
    cashLeft -= spend;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * quoteScale)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const history = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      history.push(close === null ? null : Number(close));
      closes.set(symbol, history);
    }
    if (state.warmingUp) return [];
    const bar = batch.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);

    if (!probed) {
      probed = true;
      const quoteScale = 10 ** state.hello.capital.quote_scale;
      const probeUsd = (Number(state.equity) / quoteScale) * (PROBE_BPS / 10_000);
      return symbols
        .filter((symbol) => state.close(symbol) !== null)
        .map((symbol): OrderInput => ({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(probeUsd * quoteScale)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        }));
    }

    // Catastrophe stop, checked every bar before anything else trades.
    const stopped: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      if (position.qty <= 0n || position.cost <= 0n) continue;
      const value = state.value(symbol, position.qty);
      if (Number(value) / Number(position.cost) - 1 <= -STOP_LOSS) {
        cooldownUntil.set(symbol, bar + COOLDOWN_BARS);
        stopped.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
    if (stopped.length > 0) return stopped;

    if (deferred !== null) {
      const { targets, exposure } = deferred;
      deferred = null;
      return topUpOrders(state, targets, exposure);
    }

    const isSignalBar =
      bar >= FIRST_SIGNAL_BAR && bar <= LAST_SIGNAL_BAR && (bar - FIRST_SIGNAL_BAR) % SIGNAL_EVERY === 0;
    if (isSignalBar) {
      const scores = new Map(symbols.map((symbol) => [symbol, score(symbol)]));
      // Explicit symbol tie-break: ranking must not depend on sort stability.
      const ranked = [...symbols].sort(
        (a, b) => scores.get(b)! - scores.get(a)! || (a < b ? -1 : a > b ? 1 : 0),
      );
      const exposure = median([...scores.values()]) < 0 ? BEAR_EXPOSURE : BULL_EXPOSURE;
      const targets = ranked
        .slice(0, HOLD_COUNT)
        .filter((symbol) => scores.get(symbol)! > SCORE_FLOOR && (cooldownUntil.get(symbol) ?? -1) <= bar);
      const exits: OrderInput[] = [...state.positions]
        .filter(([symbol, position]) => position.qty > 0n && !targets.includes(symbol))
        .map(([symbol, position]): OrderInput => ({
          side: 'sell',
          symbol,
          qty: position.qty,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        }));
      if (exits.length > 0) {
        deferred = { targets, exposure };
        return exits;
      }
      return topUpOrders(state, targets, exposure);
    }

    // Min-trades guardrail insurance late in the window.
    if (bar >= 48 && filledTrades < 10 && state.cash > 0n) {
      const quoteScale = 10 ** state.hello.capital.quote_scale;
      const strongest = [...symbols]
        .filter((symbol) => state.close(symbol) !== null)
        .sort((a, b) => logReturn(closes.get(b) ?? [], 6) - logReturn(closes.get(a) ?? [], 6))[0];
      if (strongest !== undefined && Number(state.cash) / quoteScale > 100) {
        return [
          {
            side: 'buy',
            symbol: strongest,
            notional_quote_units: BigInt(75 * quoteScale),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          },
        ];
      }
    }
    return [];
  },
});
