// Solana 1h paper bot, wave 2 (bars-replay/v1, 72h forward window).
//
// Material variation vs the 2026-12-24 hourly entry, and why:
//  * Regime is BASKET BREADTH, not per-symbol vol expansion/compression.
//    In a 72-bar window the house baseline is beaten by being big when
//    most of the basket agrees and small when only one name pops; breadth
//    (share above EMA18 + median 8h return) measures that agreement
//    directly, where a vol-ratio regime can call a lone spike "expansion".
//  * Signal is breakout quality, not EMA-gap trend + mean-reversion blend:
//    Donchian-24 proximity, Kaufman efficiency ratio (net move / path),
//    and ATR-normalised 8h momentum, with an over-extension penalty past
//    3.5 ATR above EMA9 and a pullback-in-uptrend bonus. No dip-buying
//    sleeve at all: in 72h, catching falling knives costs more in fees
//    and flatten risk than it earns.
//  * Rotation holds at most TWO names (was three), inverse-vol weighted
//    (was squared-desire): concentration is what can clear a top-10 /
//    beat-the-baseline bar in three days; inverse-vol stops the wildest
//    memecoin from dominating the pair just because it scored highest.
//  * Risk brakes differ: a per-position trailing stop (-6% or 6 ATR from
//    the peak close since entry), a CONTINUOUS drawdown throttle (was
//    5/9/14% steps), volatility-targeted gross, rebalances only every
//    3 bars (stops exempt) with a wider no-trade band to cut fee drag,
//    faster entry tranches, no new buys after scored bar 64, and a
//    steeper late glide to 40% so the forced flatten is small.
//
// Deterministic: no clock, randomness, environment or network reads; all
// state derives from received bars, so two runs are byte-identical.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const MAX_HELD = 2;
const PER_SYMBOL_CAP = 0.65;
const STEP_BUY = 0.34; // reach target in ~2 bars: window is only 72 bars
const STEP_SELL = 0.34;
const BAND = 0.07; // wider than wave 1: fewer, larger, cheaper trades
const REBALANCE_EVERY = 3;
const SCORED_BARS = 72;
const NO_BUY_AFTER = 64;
const DERISK_FROM = 66;
const MAX_SLIPPAGE_BPS = 220;
const MAX_IMPACT_BPS = 55n;

const clamp = (x: number, lo: number, hi: number): number =>
  x < lo ? lo : x > hi ? hi : x;

function ema(xs: number[], period: number): number {
  const k = 2 / (period + 1);
  let v = xs[0]!;
  for (let i = 1; i < xs.length; i++) v = xs[i]! * k + v * (1 - k);
  return v;
}

// Average true range proxy from closes only (bars give h/l, but close-to-
// close keeps the estimator identical with or without warm-up gaps).
function atr(closes: number[], n: number): number {
  const moves: number[] = [];
  for (let i = Math.max(1, closes.length - n); i < closes.length; i++) {
    moves.push(Math.abs(closes[i]! - closes[i - 1]!));
  }
  if (moves.length === 0) return 0;
  return moves.reduce((a, b) => a + b, 0) / moves.length;
}

function ret(closes: number[], n: number): number {
  const back = Math.min(n, closes.length - 1);
  if (back <= 0) return 0;
  return closes[closes.length - 1]! / closes[closes.length - 1 - back]! - 1;
}

// Kaufman efficiency ratio over n bars: |net move| / sum |bar moves|.
// Near 1 = clean directional path worth following; near 0 = chop that
// only pays fees. This replaces wave 1's vol-regime switch per symbol.
function efficiency(closes: number[], n: number): number {
  const back = Math.min(n, closes.length - 1);
  if (back < 3) return 0;
  let path = 0;
  for (let i = closes.length - back; i < closes.length; i++) {
    path += Math.abs(closes[i]! - closes[i - 1]!);
  }
  if (path <= 0) return 0;
  return Math.abs(closes[closes.length - 1]! - closes[closes.length - 1 - back]!) / path;
}

interface View {
  symbol: string;
  score: number; // 0..1 breakout-quality appetite
  vol: number; // hourly return stdev proxy (ATR/price), for inverse-vol weights
  aboveTrend: boolean;
  ret8: number;
  atrAbs: number;
  price: number;
}

function scoreSymbol(symbol: string, closes: number[]): View {
  const price = closes[closes.length - 1]!;
  const a = atr(closes, 14);
  const vol = price > 0 ? a / price : 0;
  const base: View = {
    symbol, score: 0, vol, aboveTrend: false,
    ret8: ret(closes, 8), atrAbs: a, price,
  };
  if (closes.length < 10 || a <= 0) return base;

  const ema9 = ema(closes, 9);
  const ema18 = ema(closes, 18);
  base.aboveTrend = price > ema18 && ema9 > ema18;

  // Donchian proximity: distance below the 24-bar high, in ATR units.
  // At/near the high = breakout in progress; far below = no trade.
  const window = closes.slice(-24);
  const high = Math.max(...window);
  const distAtr = (high - price) / a;
  const breakout = clamp(1 - distAtr / 3, 0, 1);

  // ATR-normalised momentum: 8h move measured in typical hourly ranges,
  // so a quiet 2% drift outranks a wild 2% round-trip.
  const momAtr = (ret(closes, 8) * price) / (a * Math.sqrt(8));
  const momentum = clamp(0.5 + momAtr * 0.28, 0, 1);

  const eff = efficiency(closes, 12);
  const signedEff = ret(closes, 12) >= 0 ? eff : -eff;

  let score =
    0.42 * breakout +
    0.33 * momentum +
    0.25 * clamp(0.5 + signedEff * 0.7, 0, 1);

  // Trend gate: below EMA18 with EMA9 also below, cap at probe level
  // unless momentum is exceptional (a genuine V-recovery breakout).
  if (!base.aboveTrend && momAtr < 1.6) score = Math.min(score, 0.3);
  // Over-extension: >3.5 ATR above EMA9 tends to snap back within hours;
  // trim appetite rather than chase the vertical part of the move.
  const stretch = (price - ema9) / a;
  if (stretch > 3.5) score *= clamp(1 - (stretch - 3.5) * 0.18, 0.45, 1);
  // Pullback-in-uptrend bonus: orderly dip toward EMA9 while the 18-bar
  // trend and efficiency stay intact is the cheapest re-entry.
  if (base.aboveTrend && stretch > -0.6 && stretch < 0.4 && eff > 0.3) {
    score = clamp(score + 0.08, 0, 1);
  }
  // Crash veto: a -5% 6h slide is not a breakout candidate this bar.
  if (ret(closes, 6) < -0.05) score = Math.min(score, 0.12);

  base.score = clamp(score, 0, 1);
  return base;
}

// Basket breadth regime -> gross ceiling. Agreement across names is the
// licence to be big; a lone leader in a falling basket gets probe size.
function breadthGross(views: View[]): number {
  if (views.length === 0) return 0;
  const above = views.filter((v) => v.aboveTrend).length / views.length;
  const rets = views.map((v) => v.ret8).sort((x, y) => x - y);
  const median = rets[Math.floor(rets.length / 2)]!;
  if (above >= 0.55 && median > 0) return 0.95; // risk-on
  if (above >= 0.35 || median > 0.004) return 0.78; // selective
  return 0.42; // defensive: only the single best name, probe-sized
}

// Volatility targeting: scale gross so a basket twice as wild as a calm
// 0.8%/h tape carries roughly half the notional. Bounded so it can only
// trim, never lever past the breadth ceiling.
function volScale(views: View[]): number {
  const held = views.filter((v) => v.score > 0.38);
  const pool = held.length > 0 ? held : views;
  if (pool.length === 0) return 1;
  const avgVol = pool.reduce((s, v) => s + v.vol, 0) / pool.length;
  if (avgVol <= 0) return 1;
  return clamp(0.011 / avgVol, 0.45, 1);
}

// Continuous drawdown throttle (wave 1 used steps): every 1% of drawdown
// from peak removes ~4% of gross, floored at 25% so a recovery can still
// be participated in, never averaged into at full size.
function ddThrottle(drawdown: number): number {
  return clamp(1 - drawdown * 4, 0.25, 1);
}

function lateScale(scoredSeq: number): number {
  if (scoredSeq < DERISK_FROM) return 1;
  return Math.max(0.4, 1 - (scoredSeq - DERISK_FROM + 1) * 0.12);
}

// Top-2 by score, inverse-vol weights within the gross budget. A score
// floor keeps mediocre names out entirely; in defensive breadth only
// the leader is held. Denominator floor: weak scores stay partly cash.
function targetWeights(views: View[], gross: number): Map<string, number> {
  const defensive = gross <= 0.45;
  const ranked = [...views]
    .filter((v) => v.score > 0.38)
    .sort((a, b) =>
      b.score !== a.score
        ? b.score - a.score
        : a.symbol < b.symbol ? -1 : 1,
    )
    .slice(0, defensive ? 1 : MAX_HELD);
  const weights = new Map<string, number>();
  if (ranked.length === 0) {
    // Probe sleeve: sample the single least-bad name at small size so a
    // falling tape still produces trades and regime information, capped
    // well below a real position. Never probes a crash-vetoed name.
    const best = [...views].sort((a, b) => b.score - a.score)[0];
    if (best && best.score >= 0.24) weights.set(best.symbol, Math.min(0.16, gross * 0.38));
    return weights;
  }
  const invVol = ranked.map((v) => v.score / Math.max(v.vol, 0.003));
  const total = invVol.reduce((a, b) => a + b, 0);
  const avgScore = ranked.reduce((s, v) => s + v.score, 0) / ranked.length;
  const deployed = gross * clamp((avgScore - 0.22) * 2.1, 0.3, 1);
  ranked.forEach((v, i) => {
    weights.set(v.symbol, Math.min(PER_SYMBOL_CAP, (deployed * invVol[i]!) / total));
  });
  return weights;
}

// ---- state (bars only) ----
const history = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>(); // trailing-stop anchor
let peakEquity = 0;
let ordersIssued = 0;

function recordBars(state: BarsState, bars: { symbol: string; c: string }[]): void {
  for (const bar of bars) {
    const meta = state.symbols.get(bar.symbol);
    if (!meta) continue;
    const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    if (!(close > 0)) continue;
    const closes = history.get(bar.symbol) ?? [];
    closes.push(close);
    if (closes.length > 240) closes.splice(0, closes.length - 240);
    history.set(bar.symbol, closes);
  }
}

await runBars({
  onBatch(state, batch): OrderInput[] {
    recordBars(state, batch.bars);
    if (state.warmingUp) return [];

    const scoredSeq = state.seq - state.warmupBars;
    const equity = Number(state.equity) / 10 ** state.hello.capital.quote_scale;
    if (!(equity > 0)) return [];
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const views: View[] = [];
    for (const symbol of state.symbols.keys()) {
      const closes = history.get(symbol);
      if (closes && closes.length > 0) views.push(scoreSymbol(symbol, closes));
    }
    const viewBy = new Map(views.map((v) => [v.symbol, v]));

    const gross =
      breadthGross(views) * volScale(views) * ddThrottle(drawdown) *
      lateScale(scoredSeq);
    const targets = targetWeights(views, gross);

    // Rebalance cadence: full target check every 3 bars (and bar 0);
    // trailing stops and full exits are checked every bar. If the book
    // has barely traded by mid-window, cadence tightens so the trade
    // count guardrail is met by real rebalances, not churn.
    const cadence = scoredSeq >= 36 && ordersIssued < 8 ? 2 : REBALANCE_EVERY;
    const isRebalance = scoredSeq % cadence === 0;
    const band = scoredSeq >= 48 && ordersIssued < 8 ? 0.04 : BAND;

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const quoteScale = 10n ** BigInt(state.hello.capital.quote_scale);
    const sells: OrderInput[] = [];
    const buys: { order: OrderInput; gap: number }[] = [];
    let openCount = 0;
    for (const p of state.positions.values()) if (p.qty > 0n) openCount++;
    let newQueued = 0;

    for (const symbol of state.symbols.keys()) {
      const pos = state.positions.get(symbol);
      const held = pos !== undefined && pos.qty > 0n;
      const view = viewBy.get(symbol);

      // Trailing-stop anchor maintenance: set on first sight of a
      // position, ratchet up with closes, clear when flat.
      if (held && view) {
        const prev = peakSinceEntry.get(symbol);
        peakSinceEntry.set(symbol, prev === undefined ? view.price : Math.max(prev, view.price));
      } else if (!held) {
        peakSinceEntry.delete(symbol);
      }

      const heldValue = held
        ? Number(state.value(symbol, pos.qty)) / Number(quoteScale)
        : 0;
      const currentWeight = heldValue / equity;
      const target = targets.get(symbol) ?? 0;
      const gap = target - currentWeight;

      // Trailing stop: -6% from peak close since entry, or 6 ATR below
      // it, whichever is tighter. Full exit, any bar, no band.
      let stopExit = false;
      if (held && view) {
        const peak = peakSinceEntry.get(symbol) ?? view.price;
        const stopLevel = Math.max(peak * 0.94, peak - 6 * view.atrAbs);
        if (view.price < stopLevel && peak > view.price) stopExit = true;
      }

      if (held && (stopExit || (isRebalance && gap < -band))) {
        const sellFraction = stopExit
          ? 1
          : target === 0 && currentWeight <= STEP_SELL
            ? 1
            : Math.min(1, (Math.min(-gap, STEP_SELL) * equity) / heldValue);
        const qty = (pos.qty * BigInt(Math.round(sellFraction * 1e6))) / 1_000_000n;
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          if (sellFraction >= 1) peakSinceEntry.delete(symbol);
        }
      } else if (
        isRebalance &&
        gap > band &&
        scoredSeq < NO_BUY_AFTER &&
        scoredSeq < SCORED_BARS - 2 &&
        (held || openCount + newQueued < state.hello.caps.max_open_positions)
      ) {
        if (!held) newQueued++;
        let spend = BigInt(Math.round(Math.min(gap, STEP_BUY) * equity * Number(quoteScale)));
        const cashCap = (state.cash * 98n) / 100n;
        if (spend > cashCap) spend = cashCap;
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend < minNotional) continue;
        const impact = state.impactBps(symbol, spend);
        if (impact !== null && impact > MAX_IMPACT_BPS) {
          spend = (spend * MAX_IMPACT_BPS) / impact;
          if (spend < minNotional) continue;
        }
        buys.push({
          gap,
          order: {
            side: 'buy', symbol,
            notional_quote_units: spend,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        });
      }
    }

    // Activity guard: if mid/late window trade count is still low (a
    // quiet defensive tape), trim 40% of the largest holding on a
    // scheduled bar; the next rebalance re-buys toward target if the
    // signal still holds. Costs ~one fee on a partial position, insures
    // against a minimum-trades guardrail, and banks some profit.
    if (
      sells.length === 0 && buys.length === 0 && ordersIssued < 9 &&
      (scoredSeq === 44 || scoredSeq === 52 || scoredSeq === 60)
    ) {
      let bestSym: string | null = null;
      let bestVal = 0;
      for (const [sym, p] of state.positions) {
        if (p.qty <= 0n) continue;
        const val = Number(state.value(sym, p.qty));
        if (val > bestVal) { bestVal = val; bestSym = sym; }
      }
      if (bestSym !== null) {
        const p = state.positions.get(bestSym)!;
        const qty = (p.qty * 40n) / 100n;
        if (qty > 0n) sells.push({ side: 'sell', symbol: bestSym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    buys.sort((a, b) =>
      b.gap !== a.gap ? b.gap - a.gap : a.order.symbol < b.order.symbol ? -1 : 1,
    );
    const orders = [...sells, ...buys.map((b) => b.order)].slice(
      0, state.hello.caps.max_orders_per_bar,
    );
    ordersIssued += orders.length;
    return orders;
  },
});
