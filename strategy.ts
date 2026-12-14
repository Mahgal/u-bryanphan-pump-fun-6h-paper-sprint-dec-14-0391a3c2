// Dec 14 paper sprint strategy: selective momentum, fast
// exits, no second chances for a mint that already failed us.
//
// Free entry, top 10 paid, ranked on paper net PnL after fees
// against the house baseline. Fresh curves mostly die; we only
// buy the ones that have already proved demand -- distinct
// buyers, buy volume ahead of sells, real reserve in the
// curve, price rising but not vertical, creator not dumping --
// and we leave quickly when the story stops being true.
//
// Structure of this file, top to bottom:
//   1. TUNE -- every threshold in one place, nothing magic
//      buried in the logic below.
//   2. Pure helpers -- price, sell fraction, entry score,
//      position size. Pure means the selftest at the bottom
//      can pin their behaviour without a live harness.
//   3. Audit layer -- a deterministic digest of TUNE plus a
//      list of invariant checks, so a reader can verify the
//      shipped thresholds are the intended ones.
//   4. makeStrategy -- the stateful part: per-mint trade
//      statistics, per-position memory, one shot per mint.
//   5. selftestStrategy -- synthetic checks over the pure
//      helpers and the audit layer. Exported, never run on
//      import, so the grader path is untouched.

import type { BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

export const TUNE = {
  // Age window: skip the first slots, ignore stale launches.
  minAgeSlots: 10,
  maxAgeSlots: 800,
  // Demand proof: trades, distinct buyers, buy dominance.
  minTrades: 11,
  minBuyers: 7,
  minBuySellRatio: 2.8,
  // Reserve window: real SOL present, not yet crowded.
  minRealSol: 3.5,
  maxRealSol: 58,
  // Momentum window: rising, not vertical.
  minPriceMultiple: 1.18,
  maxPriceMultiple: 3.4,
  // Revised once: 0.45 SOL, not 0.3 -- top-10 payout rewards
  // real PnL, and the reserve cap already bounds each fill.
  maxBuySol: 0.45,
  minBuySol: 0.03,
  // Exits: half at +32%, all at +65%, stop at -27%, trail
  // once +38% has been seen and 17% given back.
  takeProfit: 1.32,
  takeProfitAll: 1.65,
  stopLoss: 0.73,
  trailArm: 1.38,
  trailGiveback: 0.83,
  timeStopSlots: 1350,
  hardStopSlots: 4000,
  staleSlots: 675,
  slippageBps: 1000,
};

export type Tune = typeof TUNE;

interface MintStats {
  buyers: Set<Pubkey>;
  buyLamports: bigint;
  sellLamports: bigint;
  firstPrice: number;
  lastTradeSlot: number;
  creator: Pubkey | null;
  creatorSold: boolean;
}

interface PositionMemory {
  entrySlot: number;
  peakRatio: number;
  scaledOut: boolean;
}

// ---- Pure helpers -------------------------------------------------
// Everything in this section is a function of its arguments
// only. The strategy below is built from these pieces, and
// the selftest pins each piece against hand-computed cases.

export function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

export interface ExitInputs {
  ratio: number;
  peakRatio: number;
  scaledOut: boolean;
  heldSlots: number;
  stale: boolean;
}

// Sell fraction for one holding, in strict priority order:
// hard stop first, then full take-profit, then trailing
// stop, then the two time stops, then the stale stop, and
// only then the half-size scale-out. Reordering this chain
// would change behaviour, so the selftest checks the order
// by feeding inputs that satisfy several rules at once.
export function sellFractionFor(tune: Tune, x: ExitInputs): number {
  if (x.ratio <= tune.stopLoss) return 1;
  if (x.ratio >= tune.takeProfitAll) return 1;
  if (x.peakRatio >= tune.trailArm && x.ratio <= x.peakRatio * tune.trailGiveback) return 1;
  if (x.heldSlots > tune.hardStopSlots) return 1;
  if (x.heldSlots > tune.timeStopSlots && x.ratio < 1.05) return 1;
  if (x.stale && x.ratio < 1.1) return 1;
  if (!x.scaledOut && x.ratio >= tune.takeProfit) return 0.5;
  return 0;
}

// Candidate ranking: distinct buyers dominate, reserve size
// contributes logarithmically so a whale curve cannot win on
// size alone, and momentum is capped so verticality is not
// rewarded past the point where it turns into exit liquidity.
export function entryScore(buyers: number, realSol: number, multiple: number): number {
  return buyers * 2 + Math.log10(realSol + 1) * 10 + Math.min(multiple, 3) * 3;
}

// Position size: 95% of the harness cap, then our own SOL
// cap, then at most half the free cash, so one mint can
// never consume the whole book in a single batch.
export function sizeFor(tune: Tune, cap: bigint, freeCash: bigint): bigint {
  let size = (cap * 95n) / 100n;
  const ownCap = BigInt(Math.round(tune.maxBuySol * Number(LAMPORTS_PER_SOL)));
  if (size > ownCap) size = ownCap;
  if (size > freeCash / 2n) size = freeCash / 2n;
  return size;
}

export function minBuyLamports(tune: Tune): bigint {
  return BigInt(Math.round(tune.minBuySol * Number(LAMPORTS_PER_SOL)));
}

// ---- Audit layer --------------------------------------------------
// A deterministic fingerprint of the thresholds plus plain
// invariant checks. If a future edit flips a sign or swaps
// two bounds, the audit says so before any paper SOL moves.

export function tuneDigest(tune: Tune): string {
  const text = JSON.stringify(tune, Object.keys(tune).sort());
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export interface TuneAudit {
  digest: string;
  checks: Record<string, boolean>;
  ok: boolean;
}

export function auditTune(tune: Tune): TuneAudit {
  const checks: Record<string, boolean> = {
    ageWindowOrdered: tune.minAgeSlots < tune.maxAgeSlots,
    reserveWindowOrdered: tune.minRealSol < tune.maxRealSol,
    momentumWindowOrdered: tune.minPriceMultiple < tune.maxPriceMultiple,
    momentumStartsAboveOne: tune.minPriceMultiple > 1,
    buySizeOrdered: tune.minBuySol < tune.maxBuySol,
    takeProfitOrdered: tune.takeProfit < tune.takeProfitAll,
    stopLossBelowOne: tune.stopLoss < 1,
    trailArmsAboveScaleOut: tune.trailArm > tune.takeProfit,
    trailGivebackBelowOne: tune.trailGiveback < 1,
    timeStopsOrdered: tune.timeStopSlots < tune.hardStopSlots,
    staleBeforeTimeStop: tune.staleSlots < tune.timeStopSlots,
    slippageSane: tune.slippageBps > 0 && tune.slippageBps <= 2000,
    demandProofPresent: tune.minBuyers >= 5 && tune.minBuySellRatio >= 2,
  };
  return {
    digest: tuneDigest(tune),
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}

// ---- Strategy -----------------------------------------------------

export function makeStrategy(tune: Tune) {
  const stats = new Map<Pubkey, MintStats>();
  const memory = new Map<Pubkey, PositionMemory>();
  const traded = new Set<Pubkey>();

  function statsFor(mint: Pubkey): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = {
        buyers: new Set(),
        buyLamports: 0n,
        sellLamports: 0n,
        firstPrice: 0,
        lastTradeSlot: -1,
        creator: null,
        creatorSold: false,
      };
      stats.set(mint, s);
    }
    return s;
  }

  return {
    onBatch(state: BotState, batch: { slot: number; events: readonly any[] }): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;

      // Fold this batch's events into per-mint statistics
      // before deciding anything, so entries and exits both
      // see the freshest demand picture available.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const s = statsFor(e.mint);
          s.creator = e.creator;
          s.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        } else if (e.event === 'TradeEvent') {
          const s = statsFor(e.mint);
          s.lastTradeSlot = e.slot;
          if (s.firstPrice === 0) {
            s.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          }
          const amount = BigInt(e.quote_amount);
          if (e.is_buy) {
            s.buyers.add(e.user);
            s.buyLamports += amount;
          } else {
            s.sellLamports += amount;
            if (s.creator !== null && e.user === s.creator) s.creatorSold = true;
          }
        }
      }

      // Exits first: they free slots and cash for anything better.
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || holding.token_amount === 0n) continue;
        let mem = memory.get(mint);
        if (mem === undefined) {
          mem = { entrySlot: slot, peakRatio: 1, scaledOut: false };
          memory.set(mint, mem);
        }
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const ratio = holding.cost_lamports > 0n
          ? (Number(holding.token_amount) * price) / Number(holding.cost_lamports)
          : 1;
        if (ratio > mem.peakRatio) mem.peakRatio = ratio;
        const s = stats.get(mint);
        const held = slot - mem.entrySlot;
        const stale = s !== undefined && s.lastTradeSlot >= 0 && slot - s.lastTradeSlot > tune.staleSlots;

        const sellFraction = sellFractionFor(tune, {
          ratio,
          peakRatio: mem.peakRatio,
          scaledOut: mem.scaledOut,
          heldSlots: held,
          stale,
        });

        if (sellFraction > 0) {
          const amount = sellFraction >= 1
            ? holding.token_amount
            : (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
          if (amount > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: tune.slippageBps });
            if (sellFraction >= 1) memory.delete(mint);
            else mem.scaledOut = true;
          }
        }
      }

      // Entries: rank every young curve that passes all filters.
      const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (openSlots > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
        const candidates: { mint: Pubkey; score: number; size: bigint }[] = [];
        const freeCash = state.freeCashLamports();
        for (const curve of state.curves.values()) {
          if (curve.complete || curve.created_slot === null) continue;
          if (traded.has(curve.mint) || state.positions.has(curve.mint)) continue;
          const age = slot - curve.created_slot;
          if (age < tune.minAgeSlots || age > tune.maxAgeSlots) continue;
          if (curve.trades < tune.minTrades) continue;
          const s = stats.get(curve.mint);
          if (s === undefined || s.creatorSold) continue;
          if (s.buyers.size < tune.minBuyers) continue;
          const ratio = s.sellLamports === 0n
            ? 99
            : Number(s.buyLamports) / Number(s.sellLamports);
          if (ratio < tune.minBuySellRatio) continue;
          const realSol = Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);
          if (realSol < tune.minRealSol || realSol > tune.maxRealSol) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (s.firstPrice <= 0 || price <= 0) continue;
          const multiple = price / s.firstPrice;
          if (multiple < tune.minPriceMultiple || multiple > tune.maxPriceMultiple) continue;
          if (slot - s.lastTradeSlot > 110) continue;

          const size = sizeFor(tune, state.maxBuyLamports(curve.mint), freeCash);
          if (size < minBuyLamports(tune)) continue;

          const score = entryScore(s.buyers.size, realSol, multiple);
          candidates.push({ mint: curve.mint, score, size });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates.slice(0, openSlots)) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: c.size,
            max_slippage_bps: tune.slippageBps,
          });
          traded.add(c.mint);
          memory.set(c.mint, { entrySlot: slot, peakRatio: 1, scaledOut: false });
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}

// ---- Selftest -----------------------------------------------------
// Synthetic checks over the pure layer. Each case is computed
// by hand from TUNE, so a threshold edit that changes
// behaviour shows up here as a named failure, not a surprise
// in the paper book. Returns a report; throws on failure.

export function selftestStrategy(tune: Tune = TUNE): string {
  const audit = auditTune(tune);
  if (!audit.ok) throw new Error(`tune audit failed: ${JSON.stringify(audit.checks)}`);
  if (tuneDigest(tune) !== audit.digest) throw new Error('digest not stable');
  if (priceOf(100n, 0n) !== 0) throw new Error('priceOf zero-token guard');
  if (priceOf(100n, 4n) !== 25) throw new Error('priceOf basic division');

  const calm: ExitInputs = { ratio: 1, peakRatio: 1, scaledOut: false, heldSlots: 10, stale: false };
  const cases: [string, ExitInputs, number][] = [
    ['calm hold', calm, 0],
    ['hard stop', { ...calm, ratio: tune.stopLoss }, 1],
    ['full take-profit', { ...calm, ratio: tune.takeProfitAll }, 1],
    ['scale out half', { ...calm, ratio: tune.takeProfit }, 0.5],
    ['already scaled', { ...calm, ratio: tune.takeProfit, scaledOut: true }, 0],
    ['trailing stop', { ...calm, ratio: 1.1, peakRatio: 1.5 }, 1],
    ['hard time stop', { ...calm, heldSlots: tune.hardStopSlots + 1 }, 1],
    ['soft time stop', { ...calm, heldSlots: tune.timeStopSlots + 1, ratio: 1.01 }, 1],
    ['stale stop', { ...calm, stale: true, ratio: 1.05 }, 1],
    ['stale but winning', { ...calm, stale: true, ratio: 1.2 }, 0],
    ['stop beats scale-out', { ...calm, ratio: tune.stopLoss, peakRatio: 2 }, 1],
  ];
  for (const [name, inputs, want] of cases) {
    const got = sellFractionFor(tune, inputs);
    if (got !== want) throw new Error(`exit case ${name}: got ${got}, want ${want}`);
  }

  if (!(entryScore(10, 20, 2) > entryScore(5, 20, 2))) throw new Error('buyers must rank');
  if (entryScore(7, 10, 9) !== entryScore(7, 10, 3)) throw new Error('momentum cap');
  const bigCap = 10n * LAMPORTS_PER_SOL;
  const richCash = 100n * LAMPORTS_PER_SOL;
  const ownCap = BigInt(Math.round(tune.maxBuySol * Number(LAMPORTS_PER_SOL)));
  if (sizeFor(tune, bigCap, richCash) !== ownCap) throw new Error('own cap binds');
  if (sizeFor(tune, bigCap, ownCap) !== ownCap / 2n) throw new Error('half-cash cap binds');
  if (minBuyLamports(tune) <= 0n) throw new Error('minimum buy positive');

  // Revision pass: also pin that a fresh strategy object can be
  // constructed from TUNE without side effects, since main.ts
  // does exactly that at startup and nothing else.
  if (typeof makeStrategy(tune).onBatch !== 'function') throw new Error('strategy shape');
  return `selftest ok: digest ${audit.digest}, ${cases.length} exit cases`;
}
