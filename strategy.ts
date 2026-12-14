// Dec 14 paper sprint strategy: selective momentum, fast
// exits, no second chances for a mint that already failed us.
//
// Free entry, top 10 paid, ranked on paper net PnL after fees
// against the house baseline. Fresh curves mostly die; we only
// buy the ones that have already proved demand -- distinct
// buyers, buy volume ahead of sells, real reserve in the curve,
// price rising but not vertical, creator not dumping -- and we
// leave quickly when the story stops being true.

import type { BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

export const TUNE = {
  minAgeSlots: 10,
  maxAgeSlots: 800,
  minTrades: 11,
  minBuyers: 7,
  minBuySellRatio: 2.8,
  minRealSol: 3.5,
  maxRealSol: 58,
  minPriceMultiple: 1.18,
  maxPriceMultiple: 3.4,
  // Revised once: 0.45 SOL, not 0.3 -- top-10 payout rewards
  // real PnL, and the reserve cap already bounds each fill.
  maxBuySol: 0.45,
  minBuySol: 0.03,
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

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

export function makeStrategy(tune: typeof TUNE) {
  const stats = new Map<Pubkey, MintStats>();
  const memory = new Map<Pubkey, PositionMemory>();
  const traded = new Set<Pubkey>();

  function statsFor(mint: Pubkey): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = { buyers: new Set(), buyLamports: 0n, sellLamports: 0n,
            firstPrice: 0, lastTradeSlot: -1, creator: null, creatorSold: false };
      stats.set(mint, s);
    }
    return s;
  }

  return {
    onBatch(state: BotState, batch: { slot: number; events: readonly any[] }): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;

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
          ? (Number(holding.token_amount) * price) / Number(holding.cost_lamports) : 1;
        if (ratio > mem.peakRatio) mem.peakRatio = ratio;
        const s = stats.get(mint);
        const held = slot - mem.entrySlot;
        const stale = s !== undefined && s.lastTradeSlot >= 0 && slot - s.lastTradeSlot > tune.staleSlots;

        let sellFraction = 0;
        if (ratio <= tune.stopLoss) sellFraction = 1;
        else if (ratio >= tune.takeProfitAll) sellFraction = 1;
        else if (mem.peakRatio >= tune.trailArm && ratio <= mem.peakRatio * tune.trailGiveback) sellFraction = 1;
        else if (held > tune.hardStopSlots) sellFraction = 1;
        else if (held > tune.timeStopSlots && ratio < 1.05) sellFraction = 1;
        else if (stale && ratio < 1.1) sellFraction = 1;
        else if (!mem.scaledOut && ratio >= tune.takeProfit) sellFraction = 0.5;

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
          const ratio = s.sellLamports === 0n ? 99
            : Number(s.buyLamports) / Number(s.sellLamports);
          if (ratio < tune.minBuySellRatio) continue;
          const realSol = Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);
          if (realSol < tune.minRealSol || realSol > tune.maxRealSol) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (s.firstPrice <= 0 || price <= 0) continue;
          const multiple = price / s.firstPrice;
          if (multiple < tune.minPriceMultiple || multiple > tune.maxPriceMultiple) continue;
          if (slot - s.lastTradeSlot > 110) continue;

          const cap = state.maxBuyLamports(curve.mint);
          let size = (cap * 95n) / 100n;
          const ownCap = BigInt(Math.round(tune.maxBuySol * Number(LAMPORTS_PER_SOL)));
          if (size > ownCap) size = ownCap;
          if (size > freeCash / 2n) size = freeCash / 2n;
          if (size < BigInt(Math.round(tune.minBuySol * Number(LAMPORTS_PER_SOL)))) continue;

          const score = s.buyers.size * 2 + Math.log10(realSol + 1) * 10 + Math.min(multiple, 3) * 3;
          candidates.push({ mint: curve.mint, score, size });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates.slice(0, openSlots)) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size,
                        max_slippage_bps: tune.slippageBps });
          traded.add(c.mint);
          memory.set(c.mint, { entrySlot: slot, peakRatio: 1, scaledOut: false });
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
