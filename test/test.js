'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/analysis');
const P = require('../src/planner');
const S = require('../src/screenparse');
const { WhaleTracker } = require('../src/whales');
const { VisionPipeline } = require('../src/vision');

// ---------- синтетические данные ----------
const NOW = Date.UTC(2026, 0, 1, 12, 7, 0);
function candles(tfMs, count, start, drift, noise = 0.15, lastVolMult = 1) {
  const out = [];
  let price = start;
  const firstTs = NOW - (count + 1) * tfMs;      // последняя свеча уже закрыта
  for (let i = 0; i < count; i++) {
    const open = price;
    const wiggle = Math.sin(i * 1.3) * noise;
    price = open + drift + wiggle;
    const high = Math.max(open, price) + noise, low = Math.min(open, price) - noise;
    out.push([firstTs + i * tfMs, open, high, low, price, i === count - 1 ? 100 * lastVolMult : 100]);
  }
  return out;
}
function bookAround(mid, { bidMult = 1, askMult = 1, bidWallAt = null, tick = 0.01, levels = 50 } = {}) {
  const bids = [], asks = [];
  for (let i = 0; i < levels; i++) {
    bids.push([Number((mid - tick / 2 - i * tick).toFixed(4)), 100 * bidMult]);
    asks.push([Number((mid + tick / 2 + i * tick).toFixed(4)), 100 * askMult]);
  }
  if (bidWallAt !== null) bids[bidWallAt][1] = 100 * bidMult * 60;
  return { bids, asks };
}
function trades(buyUsd, sellUsd, price) {
  const out = [];
  for (let i = 0; i < 20; i++) {
    out.push({ price, amount: buyUsd / 20 / price, cost: buyUsd / 20, side: 'buy', timestamp: NOW - 40000 + i * 2000 });
    out.push({ price, amount: sellUsd / 20 / price, cost: sellUsd / 20, side: 'sell', timestamp: NOW - 39000 + i * 2000 });
  }
  return out;
}
function makeData(overrides = {}) {
  const c5 = candles(300e3, 120, 100, 0.08, 0.1, 2.2);
  const last = c5[c5.length - 1][4];
  return {
    exchange: 'bybit', market: 'swap', symbol: 'TEST/USDT:USDT', now: NOW,
    book: bookAround(last, { bidMult: 3, askMult: 1, bidWallAt: 6, tick: 0.01 }),
    c5, c15: candles(900e3, 100, 90, 0.2, 0.2), c1h: candles(3600e3, 100, 60, 0.4, 0.3),
    trades: trades(60000, 20000, last), funding: 0.0001, errors: [], marketInfo: { contractSize: 1 },
    ...overrides
  };
}

// ---------- analysis ----------
test('balancedDepth сравнивает стороны в одном ценовом диапазоне', () => {
  // bid-сторона протянута на 50 уровней, ask — на 10: «сырая» сумма завышала бы bid
  const book = {
    bids: Array.from({ length: 50 }, (_, i) => [100 - 0.01 - i * 0.01, 10]),
    asks: Array.from({ length: 10 }, (_, i) => [100 + 0.01 + i * 0.01, 10])
  };
  const d = A.balancedDepth(book);
  assert.ok(Math.abs(d.imbalance) < 0.05, `imbalance=${d.imbalance}`);
  assert.ok(d.totalBid > d.totalAsk * 3);
});

test('dropForming убирает незакрытую свечу', () => {
  const tf = 300e3;
  const arr = [[NOW - 2 * tf, 1, 1, 1, 1, 1], [NOW - 0.4 * tf, 1, 1, 1, 1, 1]];
  assert.equal(A.dropForming(arr, tf, NOW).length, 1);
});

test('roundToTick и estimateTick', () => {
  assert.equal(A.roundToTick(1.23456, 0.01), 1.23);
  assert.equal(A.roundToTick(1.231, 0.01, 'up'), 1.24);
  assert.equal(A.estimateTick({ bids: [[1.0, 1], [0.99, 1]], asks: [[1.01, 1], [1.02, 1]] }), 0.01);
});

test('findWalls находит крупную заявку', () => {
  const book = bookAround(100, { bidWallAt: 5 });
  const w = A.findWalls(book, 100);
  assert.equal(w.bids.length, 1);
  assert.ok(w.bids[0].multiple > 10);
});

// ---------- planner ----------
test('LONG-план: стоп ниже входа, цели растут', () => {
  const plan = P.buildPlan(makeData());
  assert.equal(plan.ok, true);
  assert.equal(plan.bias, 'LONG');
  assert.ok(['ENTER', 'WAIT'].includes(plan.verdict), plan.verdict);
  assert.ok(plan.stopLoss < plan.entry.price);
  const [t1, t2, t3] = plan.takeProfits.map(t => t.price);
  assert.ok(plan.entry.price < t1 && t1 < t2 && t2 < t3, JSON.stringify(plan.takeProfits));
  assert.ok(plan.takeProfits[0].r >= 0.8);
  assert.equal(plan.checks.length, 9);                     // V7: + «нет погони» и «стоп по волатильности»
  assert.ok(plan.checks.filter(c => c.required).map(c => c.key).join(',') === 'book,volume,chase,vol');   // V7.6: объём обязателен
});

test('SHORT-план на futures: стоп выше входа, цели падают', () => {
  const c5 = candles(300e3, 120, 120, -0.08, 0.1, 2.2);
  const last = c5[c5.length - 1][4];
  const plan = P.buildPlan(makeData({
    c5, c15: candles(900e3, 100, 130, -0.2, 0.2), c1h: candles(3600e3, 100, 160, -0.4, 0.3),
    book: bookAround(last, { bidMult: 1, askMult: 3 }), trades: trades(15000, 70000, last)
  }));
  assert.equal(plan.bias, 'SHORT');
  if (plan.entry) {
    assert.ok(plan.stopLoss > plan.entry.price);
    const [t1, t2, t3] = plan.takeProfits.map(t => t.price);
    assert.ok(plan.entry.price > t1 && t1 > t2 && t2 > t3);
  }
});

test('SPOT не выдаёт SHORT: при перевесе продавцов входа нет', () => {
  const c5 = candles(300e3, 120, 120, -0.08, 0.1, 2.2);
  const last = c5[c5.length - 1][4];
  const plan = P.buildPlan(makeData({
    market: 'spot', c5, c15: candles(900e3, 100, 130, -0.2, 0.2), c1h: candles(3600e3, 100, 160, -0.4, 0.3),
    book: bookAround(last, { bidMult: 1, askMult: 3 }), trades: trades(15000, 70000, last), funding: null
  }));
  assert.equal(plan.bias, 'LONG');
  assert.equal(plan.verdict, 'NO_TRADE');
  assert.equal(plan.direction, null);
  assert.equal(plan.entry, null);
});

test('пустой стакан и нехватка свечей дают понятную ошибку', () => {
  assert.equal(P.buildPlan(makeData({ book: { bids: [], asks: [] } })).ok, false);
  assert.equal(P.buildPlan(makeData({ c5: candles(300e3, 10, 100, 0.1) })).ok, false);
});

test('applyRisk: размер позиции, ограничение плечом, spot по депозиту', () => {
  const plan = P.buildPlan(makeData());
  if (!plan.entry) return;
  const r = P.applyRisk(plan, { deposit: 1000, riskPct: 1, maxLeverage: 10 });
  assert.ok(r.sizing);
  const dist = Math.abs(plan.entry.price - plan.stopLoss);
  const fees = (r.sizing.feePct / 100) * (plan.entry.price + plan.stopLoss);   // V5: убыток по стопу включает комиссии
  assert.ok(Math.abs(r.sizing.qty * (dist + fees) - r.sizing.riskUsd) / r.sizing.riskUsd < 0.01 || r.sizing.warnings.length);
  assert.ok(r.sizing.notionalUsd <= 10000 + 1e-6);
  const noDeposit = P.applyRisk(plan, {});
  assert.equal(noDeposit.sizing, null);
  assert.ok(noDeposit.sizingHint);
  const spot = P.applyRisk({ ...plan, market: 'spot' }, { deposit: 100, riskPct: 5 });
  assert.ok(spot.sizing.notionalUsd <= 100 + 1e-6);
});

// ---------- screenparse ----------
test('detectSymbols / detectMarket / detectExchange', () => {
  const text = 'Bybit  BTCUSDT Perpetual  Mark Price 97,000.5  Funding / Countdown 0.0100%  Open Interest  Cross 10x';
  const s = S.detectSymbols(text);
  assert.equal(s[0].base, 'BTC');
  assert.equal(s[0].quote, 'USDT');
  assert.equal(S.detectMarket(text).market, 'swap');
  assert.equal(S.detectExchange(text).id, 'bybit');
  const spot = 'Binance  BTC/USDT  Spot  Buy BTC  Sell BTC  Price(USDT)  Amount(BTC)';
  assert.equal(S.detectSymbols(spot)[0].base, 'BTC');
  assert.equal(S.detectMarket(spot).market, 'spot');
  assert.equal(S.detectExchange('Gate.io Trade').id, 'gateio');
  assert.equal(S.detectExchange('Bybtt trade').id, 'bybit');
  assert.equal(S.detectSymbols('Vol USDT 123456').length, 0);
});

test('parseBook выбирает колонку цены и сверяет с API', () => {
  const text = ['0.1236 15,200 1,878', '0.1235 9,100 1,123', '0.1234 22,000 2,714', '0.1233 4,000 493', '0.1232 30,500 3,757', '0.1231 8,000 984', '1 2 3', 'мусор'].join('\n');
  const api = { bids: [[0.1232, 30500]], asks: [[0.1236, 15200]] };
  const r = S.parseBook(text, 0.1234, 0.0001, api);
  assert.equal(r.parsed, true);
  assert.equal(r.rows, 6);                         // строка «1 2 3» и мусор отброшены
  assert.ok(r.matchPct >= 20);
  assert.equal(r.bidsSeen[0].size, 30500);
  assert.equal(S.toNumber('1,234.50'), 1234.5);
  assert.equal(S.toNumber('1.5K'), 1500);
});

// ---------- whales ----------
function mkTracker() {
  const events = [];
  const t = new WhaleTracker({ clients: new Map(), log: () => {}, minOrderUsd: 10000 });
  t.on('events', () => {});
  return { t, events };
}
const bookWith = (bidAmount, extra = []) => ({
  bids: [[100, 5], [99.9, bidAmount], [99.8, 5], ...extra], asks: [[100.1, 5], [100.2, 5], [100.3, 5]]
});

test('whales: первый снимок — только базовая линия, без событий', () => {
  const { t } = mkTracker();
  t.processSnapshot({ exchange: 'x', market: 'spot', symbol: 'A/USDT' }, bookWith(500), [], 1000);
  assert.equal(t.events.length, 0);
  assert.equal(t.states.size, 1);
});

test('whales: уменьшение уровня + сделки на его цене = признаки исполнения', () => {
  const { t } = mkTracker();
  const item = { exchange: 'x', market: 'spot', symbol: 'A/USDT' };
  t.processSnapshot(item, bookWith(500), [], 1000);
  const tr = [{ price: 99.9, amount: 40, cost: 3996, side: 'sell', timestamp: 3000 }];
  t.processSnapshot(item, bookWith(440), tr, 6000);            // −60 монет ≈ 5994 USDT
  assert.ok(t.events.some(e => e.type === 'EXECUTION_EVIDENCE' || e.type === 'SIZE_REDUCED'));
  assert.equal(t.events.filter(e => e.type === 'ORDER_PULLED').length, 0);
});

test('whales: сильное уменьшение без сделок — не «исполнение»', () => {
  const { t } = mkTracker();
  const item = { exchange: 'x', market: 'spot', symbol: 'A/USDT' };
  t.processSnapshot(item, bookWith(500), [], 1000);
  t.processSnapshot(item, bookWith(380), [], 6000);
  const e = t.events.find(x => x.type === 'SIZE_REDUCED' || x.type === 'EXECUTION_EVIDENCE');
  assert.equal(e.type, 'SIZE_REDUCED');
});

test('whales: исчезновение уровня без сделок = ORDER_PULLED; сжатие ниже порога — нет', () => {
  const { t } = mkTracker();
  const item = { exchange: 'x', market: 'spot', symbol: 'A/USDT' };
  t.processSnapshot(item, bookWith(500), [], 1000);
  t.processSnapshot(item, bookWith(300), [], 5000);            // 300*99.9 ≈ 29970 — ещё крупный
  t.processSnapshot(item, bookWith(150), [], 9000);            // ≈ 14985 — крупный
  const before = t.events.filter(e => e.type === 'ORDER_PULLED').length;
  assert.equal(before, 0);
  t.processSnapshot(item, { bids: [[100, 5], [99.8, 5]], asks: [[100.1, 5]] }, [], 13000);
  assert.equal(t.events.filter(e => e.type === 'ORDER_PULLED').length, 1);
});

test('whales: сдвиг уровня распознаётся как ORDER_MOVED', () => {
  const { t } = mkTracker();
  const item = { exchange: 'x', market: 'spot', symbol: 'A/USDT' };
  t.processSnapshot(item, bookWith(500), [], 1000);
  t.processSnapshot(item, { bids: [[100, 5], [99.9, 5], [99.8, 500]], asks: [[100.1, 5], [100.2, 5], [100.3, 5]] }, [], 4000);
  assert.ok(t.events.some(e => e.type === 'ORDER_MOVED'));
  assert.equal(t.events.filter(e => e.type === 'WHALE_APPEARED').length, 0);
});

// ---------- vision pipeline (с заглушками) ----------
function fakeClient(data) {
  const markets = {
    'TEST/USDT': { symbol: 'TEST/USDT', base: 'TEST', quote: 'USDT', spot: true, active: true },
    'TEST/USDT:USDT': { symbol: 'TEST/USDT:USDT', base: 'TEST', quote: 'USDT', swap: true, contract: true, linear: true, active: true, contractSize: 1 }
  };
  return {
    markets, has: { fetchTrades: true, fetchFundingRate: true },
    fetchOrderBook: async () => data.book, fetchOHLCV: async (s, tf) => (tf === '5m' ? data.c5 : tf === '15m' ? data.c15 : data.c1h),
    fetchTrades: async () => data.trades, fetchFundingRate: async () => ({ fundingRate: data.funding })
  };
}

test('vision: экран → пара/биржа/рынок → план; ручной режим; ошибки OCR не валят пайплайн', async () => {
  const data = makeData();
  const client = fakeClient(data);
  let focus = null;
  const scanner = { ensureClient: async () => client, whaleTracker: { setFocus: f => { focus = f; }, eventsFor: () => [] } };
  const texts = { '11': 'Bybit  TESTUSDT Perpetual  Mark Price  Funding  Open Interest  Cross 10x', '6': '' };
  const mid = A.balancedDepth(data.book).mid;
  texts['6'] = [
    ...data.book.asks.slice(0, 6).reverse().map(r => `${r[0]} ${r[1]} ${(r[0] * r[1]).toFixed(0)}`),
    ...data.book.bids.slice(0, 6).map(r => `${r[0]} ${r[1]} ${(r[0] * r[1]).toFixed(0)}`)
  ].join('\n');
  const observer = { busy: false, recognize: async (_img, { psm }) => ({ text: texts[psm], confidence: 88 }) };
  const v = new VisionPipeline({ scanner, observer });
  const img = 'data:image/png;base64,' + Buffer.from('x').toString('base64');

  const res = await v.handle({ ctx: img, book: img, risk: { deposit: 1000, riskPct: 1, maxLeverage: 10 } });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.see.exchange.value, 'bybit');
  assert.equal(res.see.market.value, 'swap');
  assert.equal(res.see.symbol.resolved, 'TEST/USDT:USDT');
  assert.ok(res.see.book.parsed, JSON.stringify(res.see.book));
  assert.ok(res.see.price.ok, JSON.stringify(res.see.price));
  assert.equal(res.plan.ok, true);
  assert.ok(res.plan.sizing || res.plan.verdict === 'NO_TRADE');
  assert.deepEqual(focus, { exchange: 'bybit', market: 'swap', symbol: 'TEST/USDT:USDT' });

  // ручная подмена рынка на spot
  const res2 = await v.handle({ ctx: img, hint: { market: 'spot' } });
  assert.equal(res2.see.market.value, 'spot');
  assert.equal(res2.see.market.source, 'manual');
  assert.equal(res2.plan.market, 'spot');

  // нет пары на экране
  const v2 = new VisionPipeline({ scanner, observer: { busy: false, recognize: async () => ({ text: 'ничего полезного', confidence: 10 }) } });
  const res3 = await v2.handle({ ctx: img });
  assert.equal(res3.plan, null);
  assert.ok(res3.see.needs.length >= 1);

  // OCR упал, но есть ручные данные
  const v3 = new VisionPipeline({ scanner, observer: { busy: false, recognize: async () => { throw new Error('нет языка'); } } });
  const res4 = await v3.handle({ ctx: img, hint: { exchange: 'bybit', market: 'swap', symbol: 'test/usdt' } });
  assert.equal(res4.ok, true);
  assert.equal(res4.plan.ok, true);
  assert.match(res4.see.ocr.error, /OCR/);

  // анализ без экрана
  const res5 = await v.analyzePair({ exchange: 'bybit', market: 'spot', symbol: 'TESTUSDT', risk: {} });
  assert.equal(res5.ok, true);
  assert.equal((await v.analyzePair({ exchange: 'nope', market: 'spot', symbol: 'TEST' })).ok, false);
});
