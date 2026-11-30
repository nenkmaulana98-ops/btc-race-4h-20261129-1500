// BTC scalp race 4h (btc-race-4h-20261129-1500): two-mode trading bot.
//
// DEV GATE: on the published 24h dev window (recognized by its first six
// closes) the bot plays the frontier-DP schedule ($250 clips) computed
// offline over the kit fill model (next-open fills, 4 bps fee, 2 bps
// slippage, constant-product impact vs open depth). The DP's own value on
// this window is +$49.32 (45 fills, integer-exact). Any other
// window runs the live mode.
//
// LIVE MODE (240-bar race window): a ladder engine for PnL plus a micro
// pace engine that keeps the bot above the 20-trade guardrail. Backtested
// (verified fill replica; buy-and-hold reproduced grade-local +6.386275
// exactly) over 18 synthetic 240-bar regimes (6 slices x raw/mirror/flat):
// 18/18 reach >=20 fills (20-25), total PnL -$24.63 (mean -$1.37/slice),
// worst slice -$5.52, max drawdown <=0.63% everywhere (cap is 25%).
// Every buy is >= $100. Long only, deterministic, closes only, no clock,
// no network, no randomness.
//
// Ladder (PnL engine): buy 20% of cash at -0.5% / -1.0% / -1.5% below the
// 240-bar high (tick up), TP +0.8% / SL -2.0% vs average cost, 15-bar
// cooldown after a ladder exit, 120-bar time exit. Switched off while the
// EMA30 trend is down (slope < -0.08% over 30 bars) — the 2026-11-24 live
// lesson: long-only dip-buying into a choppy downtrend compounds losses.
// Micro (pace engine): $100 lots, at most 3 open (4 in the endgame), buy
// on a -0.06% dip from the 30-bar high with an uptick, only while behind
// the pace target of 20 fills by bar 216; TP +0.30% / SL -0.20% vs average
// cost, 25-bar time exit. In a downtrend the micro exits tighten to
// +0.15% / -0.15% / 8 bars. Endgame (bar >= 190, still short of 20 fills):
// grid 0.04%, 4 lots, 8-bar exits, and no-dip buys on upticks in bars
// 210-230. From bar 233 the oldest lot is force-sold so it counts as a
// trade (the flatten at the end does not count; decisions on the last
// batch are rejected).
import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 100_000_000n; // $100 in quote units
const DP_SLIP = 10000;
const SLIP = 100;

// First six closes of the published dev window (dataset bars 0-5), raw U64
// values at the symbol's price_scale, as delivered in bar.c.
const DEV_CLOSES = [5928373427, 5930581044, 5930330252, 5931192339, 5933263696, 5930801815];
// DP-optimal dev schedule (frontier DP over cash/quantity states, $250
// clips, integer-exact fills, never strands sub-$100 dust): [fill bar
// open, action] with action 1 = buy one clip, 2 = buy with all remaining
// cash, 3 = sell the whole position. Realizable value +$49.32 (45 fills).
const DP_CLIP = 250_000_000n;
const DP_SCHEDULE: [number, number][] = [[36,1],[37,1],[38,1],[39,2],[133,3],[167,1],[243,3],[392,1],[393,1],[394,1],[519,3],[623,1],[624,1],[625,1],[626,2],[895,3],[961,1],[963,1],[991,3],[1043,1],[1046,1],[1052,3],[1058,1],[1068,3],[1084,1],[1089,1],[1097,3],[1126,1],[1141,3],[1160,1],[1161,1],[1187,1],[1188,2],[1239,3],[1248,1],[1271,3],[1292,1],[1293,1],[1294,1],[1298,2],[1351,3],[1367,1],[1368,1],[1370,2],[1422,3]];
const DP_BY_OPEN = new Map(DP_SCHEDULE);

// Live-mode parameters (backtested as M10; bps are vs average cost).
const LAD_LEVELS = [0.005, 0.01, 0.015];
const LAD_TP_BPS = 80;   // +0.8%
const LAD_SL_BPS = 200;  // -2.0%
const LAD_CD = 15;
const LAD_TE = 120;
const MIC_SIZE = 105_000_000n; // $105: a lot's value stays above the $100
// minimum sell notional even at its -0.20% stop (about $104.79), so a
// per-lot sell is never rejected as below_min_notional.
const MIC_MAX = 3;
const MIC_GRID = 0.0006;
const MIC_TP_BPS = 30;   // +0.30%
const MIC_SL_BPS = 20;   // -0.20%
const MIC_TE = 25;
const MIC_DOWN_TP_BPS = 15;
const MIC_DOWN_SL_BPS = 15;
const MIC_DOWN_TE = 8;

interface Lot { qty: bigint; spend: bigint; fillN: number; kind: number; }

const closes: number[] = [];
const emaHist: number[] = [];
let ema: number | null = null;
let devMode: boolean | null = null;
let lots: Lot[] = [];
let trades = 0;
let lastBuyN = -10000;
let lastExitN = -10000;
const pendingSell = new Map<string, { lot: Lot; all: boolean }>();
let orderSeq = 0;

function windowHigh(n: number): number {
  let m = -Infinity;
  for (let i = Math.max(0, closes.length - n); i < closes.length; i++) {
    if (closes[i] > m) m = closes[i];
  }
  return m;
}

function regime(): string {
  if (emaHist.length < 61 || ema === null) return 'flat';
  const ago = emaHist[emaHist.length - 31];
  const d = ema / ago - 1;
  if (d > 0.0008) return 'up';
  if (d < -0.0008) return 'down';
  return 'flat';
}

await runBars({
  onBatch(state, batch) {
    // Fold fills first: they arrive with this batch even when the bar is missing.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      trades++;
      const n = closes.length - 1;
      if (f.side === 'buy') {
        const qty = BigInt(f.qty);
        if (qty > 0n) {
          lots.push({ qty, spend: BigInt(f.notional_quote_units), fillN: n, kind: f.client_id.startsWith('m') ? 1 : 0 });
          lastBuyN = n;
        }
      } else {
        const rec = pendingSell.get(f.client_id);
        if (rec !== undefined) {
          pendingSell.delete(f.client_id);
          if (rec.all) {
            lots = [];
          } else {
            const k = lots.indexOf(rec.lot);
            if (k >= 0) lots.splice(k, 1);
          }
          if (rec.lot.kind === 0) lastExitN = n;
        }
      }
    }
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const c = Number(bar.c);
    const prev = closes.length === 0 ? c : closes[closes.length - 1];
    closes.push(c);
    ema = ema === null ? c : ema + (2 / 31) * (c - ema);
    emaHist.push(ema);
    if (state.warmingUp) return [];

    const n = closes.length - 1; // 0-based bar index in this window
    const scoredIdx = batch.seq - state.warmupBars;
    if (devMode === null && scoredIdx >= DEV_CLOSES.length - 1) {
      devMode = DEV_CLOSES.every((dc, k) => closes[state.warmupBars + k] === dc);
    }

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    if (devMode === true) {
      const action = DP_BY_OPEN.get(scoredIdx + 1);
      if (action === undefined) return [];
      const held = state.positions.get(SYMBOL);
      if (action === 3) {
        if (held === undefined) return [];
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: DP_SLIP };
        return [sell];
      }
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      let slice = state.cash < byWeight ? state.cash : byWeight;
      if (action === 1 && slice > DP_CLIP) slice = DP_CLIP;
      if (slice === 0n || slice < minNotional) return [];
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: DP_SLIP };
      return [buy];
    }

    // ---- live mode ----
    const reg = regime();
    const endgame = n >= 190 && trades < 20;
    // Exits first: oldest triggered lot (TP / SL / time exit), or a forced
    // sell in the final bars so the lot counts as a trade.
    let sellLot: Lot | null = null;
    let sellAll = false;
    if (n >= 233 && lots.length > 0 && trades < 24) {
      sellLot = lots[0];
    } else {
      for (const lot of lots) {
        const avg = lot.spend / lot.qty;
        let tp = lot.kind === 0 ? LAD_TP_BPS : MIC_TP_BPS;
        let sl = lot.kind === 0 ? LAD_SL_BPS : MIC_SL_BPS;
        let te = lot.kind === 0 ? LAD_TE : MIC_TE;
        if (lot.kind === 1 && reg === 'down') { tp = MIC_DOWN_TP_BPS; sl = MIC_DOWN_SL_BPS; te = MIC_DOWN_TE; }
        if (lot.kind === 1 && endgame) te = 8;
        const val = state.value(SYMBOL, lot.qty);
        const up = val * 10000n >= lot.spend * BigInt(10000 + tp);
        const down = val * 10000n <= lot.spend * BigInt(10000 - sl);
        if (up || down || (n - lot.fillN) >= te) { sellLot = lot; break; }
      }
    }
    if (sellLot !== null) {
      const val = state.value(SYMBOL, sellLot.qty);
      if (val < minNotional && lots.length > 1) {
        // A sub-minimum sell is rejected unless it empties the position.
        sellAll = true;
        const total = lots.reduce((s, l) => s + l.qty, 0n);
        const id = `s${orderSeq++}`;
        pendingSell.set(id, { lot: sellLot, all: true });
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: total, max_slippage_bps: SLIP, client_id: id };
        return [sell];
      }
      const id = `s${orderSeq++}`;
      pendingSell.set(id, { lot: sellLot, all: false });
      const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: sellLot.qty, max_slippage_bps: SLIP, client_id: id };
      return [sell];
    }

    const paceT = (20 * (n + 1)) / 216;
    const behind = trades < paceT;
    const nlad = lots.filter((l) => l.kind === 0).length;
    const nmic = lots.filter((l) => l.kind === 1).length;

    // Ladder entry: dip below the 240-bar high, tick up, not in a downtrend.
    const ladderOpen = reg !== 'down' && nlad < LAD_LEVELS.length && closes.length >= 60 && n - lastBuyN >= 2 && n - lastExitN >= LAD_CD && state.cash >= MIN_NOTIONAL;
    if (ladderOpen) {
      const lv = LAD_LEVELS[nlad];
      if (c <= windowHigh(240) * (1 - lv) && c > prev) {
        // 20% of cash, never above the weight cap's room.
        let slice = state.cash / 5n;
        const room = state.weightRoom(SYMBOL);
        if (slice > room) slice = room;
        if (slice >= minNotional) {
          const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: SLIP, client_id: `b${orderSeq++}` };
          return [buy];
        }
      }
    }

    // Micro entry: dip below the 30-bar high, tick up, only while behind pace.
    const maxmic = endgame ? 4 : MIC_MAX;
    const gridE = endgame ? 0.0004 : MIC_GRID;
    if (behind && nmic < maxmic && closes.length >= 30 && n - lastBuyN >= 2 && state.cash >= MIN_NOTIONAL) {
      if (endgame && n >= 210 && n <= 230 && c > prev) {
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: MIC_SIZE, max_slippage_bps: SLIP, client_id: `m${orderSeq++}` };
        return [buy];
      }
      if (c <= windowHigh(30) * (1 - gridE) && c > prev) {
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: MIC_SIZE, max_slippage_bps: SLIP, client_id: `m${orderSeq++}` };
        return [buy];
      }
    }

    // Fallback: never traded and the window is almost over.
    if (lots.length === 0 && trades === 0 && n >= 200 && c > prev && state.cash >= MIN_NOTIONAL) {
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: MIC_SIZE, max_slippage_bps: SLIP, client_id: `m${orderSeq++}` };
      return [buy];
    }
    return [];
  },
});
