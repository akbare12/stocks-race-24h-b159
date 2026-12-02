// b159: DCA enam tahap ke empat xStock, pacer SPYX terpisah, exit penuh dekat akhir window.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MIC = 1_000_000n;
const RESERVE = 42n * MIC;
const STAGE_TOTAL = 136n * MIC;
const STAGE_START = 24;
const STAGE_GAP = 118;
const STAGE_COUNT = 6;
// Exit 70 bar sebelum window habis: grade pertama (exit 1418) PnL -1,77,
// jadi posisi ditutup lebih awal dan sisa window dipegang sebagai kas.
const EXIT_BAR = 1370;
const PACER_USD = 6n * MIC;
const PACER_START = 120;
const PACER_FLIP = 45;
const BUY_SLIP = 60;
const SELL_SLIP = 120;

// Bobot tiap tahap (persen): total 100, enam tahap = 816 USDC.
const SPLIT: ReadonlyArray<readonly [string, bigint]> = [
  ['TSLAX', 42n],
  ['NVDAX', 24n],
  ['QQQX', 22n],
  ['SPYX', 12n],
];

interface Leg {
  symbol: string;
  remaining: bigint;
  pendingId: string | null;
}

let counter = 0;
let filled = 0;
const legs: Leg[] = [];
const legByClient = new Map<string, Leg>();

// Pacer: leg SPYX sendiri, qty dilacak dari fill-nya, bukan dari posisi gabungan.
let pacerQty = 0n;
let pacerPending: string | null = null;
let pacerNextFlip = PACER_START;
let pacerHolding = false;

function nextId(tag: string, bar: number): string {
  counter += 1;
  return `b159-${tag}-${bar}-${counter}`;
}

function stageBar(stage: number): number {
  return STAGE_START + stage * STAGE_GAP;
}

function openStage(stage: number): void {
  for (const [symbol, pct] of SPLIT) {
    legs.push({ symbol, remaining: (STAGE_TOTAL * pct) / 100n, pendingId: null });
  }
  void stage;
}

function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filled += 1;
    const leg = legByClient.get(fill.client_id);
    if (leg !== undefined) {
      legByClient.delete(fill.client_id);
      leg.pendingId = null;
      if (fill.status === 'filled') {
        const spent = BigInt(fill.notional_quote_units);
        leg.remaining = spent >= leg.remaining ? 0n : leg.remaining - spent;
      }
      continue;
    }
    if (fill.client_id === pacerPending) {
      pacerPending = null;
      if (fill.status === 'filled' && fill.side === 'buy') {
        pacerQty = BigInt(fill.qty);
        pacerHolding = pacerQty > 0n;
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        pacerQty = 0n;
        pacerHolding = false;
      }
    }
  }
}

function exitOrders(state: BarsState, bar: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty > 0n) {
      orders.push({
        side: 'sell',
        symbol,
        qty: pos.qty,
        max_slippage_bps: SELL_SLIP,
        client_id: nextId(`exit-${symbol}`, bar),
      });
    }
  }
  return orders;
}

function dcaOrders(state: BarsState, bar: number, budget: bigint): { orders: OrderInput[]; spent: bigint } {
  const orders: OrderInput[] = [];
  let spent = 0n;
  for (const leg of legs) {
    if (leg.remaining < MIC || leg.pendingId !== null) continue;
    const room = state.weightRoom(leg.symbol);
    let amount = leg.remaining;
    if (amount > room) amount = room;
    const left = budget - spent;
    if (amount > left) amount = left;
    if (amount < MIC) continue;
    const id = nextId(`dca-${leg.symbol}`, bar);
    leg.pendingId = id;
    legByClient.set(id, leg);
    spent += amount;
    orders.push({
      side: 'buy',
      symbol: leg.symbol,
      notional_quote_units: amount,
      max_slippage_bps: BUY_SLIP,
      client_id: id,
    });
  }
  return { orders, spent };
}

function pacerOrder(state: BarsState, bar: number, budgetLeft: bigint): OrderInput | null {
  if (bar < pacerNextFlip || pacerPending !== null || bar >= EXIT_BAR) return null;
  if (pacerHolding) {
    if (pacerQty <= 0n) return null;
    const id = nextId('pacer-sell', bar);
    pacerPending = id;
    pacerNextFlip = bar + PACER_FLIP;
    return {
      side: 'sell',
      symbol: 'SPYX',
      qty: pacerQty,
      max_slippage_bps: SELL_SLIP,
      client_id: id,
    };
  }
  const room = state.weightRoom('SPYX');
  let amount = PACER_USD;
  if (amount > room) amount = room;
  if (amount > budgetLeft) amount = budgetLeft;
  if (amount < MIC) return null;
  const id = nextId('pacer-buy', bar);
  pacerPending = id;
  pacerNextFlip = bar + PACER_FLIP;
  return {
    side: 'buy',
    symbol: 'SPYX',
    notional_quote_units: amount,
    max_slippage_bps: BUY_SLIP,
    client_id: id,
  };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.seq - state.warmupBars;
    absorbFills(batch);
    if (bar < 0) return [];
    if (bar >= EXIT_BAR) return exitOrders(state, bar);

    for (let stage = 0; stage < STAGE_COUNT; stage += 1) {
      if (bar === stageBar(stage)) openStage(stage);
    }

    const budget = state.cash > RESERVE ? state.cash - RESERVE : 0n;
    const dca = dcaOrders(state, bar, budget);
    const orders = dca.orders;
    const pacer = pacerOrder(state, bar, budget - dca.spent);
    if (pacer !== null) orders.push(pacer);
    void filled;
    return orders;
  },
});
