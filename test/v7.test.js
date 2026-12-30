'use strict';
// Тесты V7: стоп по волатильности, запрет «погони», обязательный стакан, закрепление сигнала,
// один сигнал на монету и проверка журнала по правилам V7. Данные синтетические, сеть не нужна.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const A = require('../src/analysis');
const P = require('../src/planner');
const J = require('../src/journal');
const R = require('../src/replay');
const { SignalLock } = require('../src/lock');
const { Scanner } = require('../src/scanner');
const { VisionPipeline } = require('../src/vision');

const NOW = Date.UTC(2026, 0, 1, 12, 7, 0);
const M5 = 300e3;
function candles(tfMs, count, start, drift, noise = 0.15, lastVolMult = 1, end = NOW) {
  const out = [];
  let price = start;
  const firstTs = end - (count + 1) * tfMs;
  for (let i = 0; i < count; i++) {
    const open = price; price = open + drift + Math.sin(i * 1.3) * noise;
    out.push([firstTs + i * tfMs, open, Math.max(open, price) + noise, Math.min(open, price) - noise, price, i === count - 1 ? 100 * lastVolMult : 100]);
  }
  return out;
}
function bookAround(mid, { bidMult = 1, askMult = 1, tick = 0.01, levels = 50 } = {}) {
  const bids = [], asks = [];
  for (let i = 0; i < levels; i++) {
    bids.push([Number((mid - tick / 2 - i * tick).toFixed(4)), 100 * bidMult]);
    asks.push([Number((mid + tick / 2 + i * tick).toFixed(4)), 100 * askMult]);
  }
  return { bids, asks };
}
function trades(buyUsd, sellUsd, price, now = NOW) {
  const out = [];
  for (let i = 0; i < 20; i++) {
    out.push({ price, cost: buyUsd / 20, side: 'buy', timestamp: now - 40000 + i * 2000 });
    out.push({ price, cost: sellUsd / 20, side: 'sell', timestamp: now - 39000 + i * 2000 });
  }
  return out;
}
// спокойный восходящий тренд — в V7 даёт ENTER
function enterData(over = {}) {
  const now = over.now || NOW;
  const c5 = over.c5 || candles(M5, 120, 100, 0.02, 0.1, 1.8, now);
  const last = c5[c5.length - 1][4];
  return {
    exchange: 'bybit', market: 'swap', symbol: 'TEST/USDT:USDT', now,
    book: bookAround(last, { bidMult: 3 }), c5, c15: candles(900e3, 100, 90, 0.05, 0.2, 1, now), c1h: candles(3600e3, 100, 60, 0.1, 0.3, 1, now),
    trades: trades(60000, 20000, last, now), funding: 0.0001, fundingInterval: '8h', errors: [], marketInfo: { contractSize: 1 }, ...over
  };
}

// ---------- 1. Стоп ----------
test('V7 стоп: не ближе 1.5 ATR(5m), 1 ATR(15m) и комиссионного минимума', () => {
  const plan = P.buildPlan(enterData());
  assert.equal(plan.verdict, 'ENTER', plan.headline);
  const risk = Math.abs(plan.entry.price - plan.stopLoss);
  const atr5 = plan.metrics.atr, atr15 = (plan.metrics.atr15Pct / 100) * plan.price;
  assert.ok(risk >= 1.5 * atr5 - 0.02, `риск ${risk} < 1.5 ATR5 ${1.5 * atr5}`);
  assert.ok(risk >= atr15 - 0.02, `риск ${risk} < ATR15 ${atr15}`);
  assert.ok(plan.stopDistPct >= (2 * 0.06) / 0.25 - 0.01, 'futures: комиссия ≤ 25% риска');
  assert.ok(plan.feeSharePct <= 26);
  assert.ok(['atr', 'fee'].includes(plan.stopBasis));
});

test('V7 стоп: на тихом рынке с дорогой комиссией стоп расширяется до комиссионного минимума (spot 0.8%)', () => {
  const plan = P.buildPlan(enterData({ market: 'spot', funding: null }));
  assert.equal(plan.stopBasis, 'fee');
  assert.ok(plan.stopDistPct >= 0.79, `стоп ${plan.stopDistPct}%`);
  assert.ok(plan.stopNote.includes('комисс'));
});

test('V7 стоп: если для этого нужен стоп дальше 4 ATR(15m) и 1.5 ATR(1h) — входа нет', () => {
  const plan = P.buildPlan(enterData({ market: 'spot', funding: null, feePct: 0.5 }));   // комиссия 0.5% → минимум стопа 4%
  assert.notEqual(plan.verdict, 'ENTER');
  assert.equal(plan.checks.find(c => c.key === 'vol').ok, false);
});

test('V7 своя комиссия из .env меняет минимальный стоп', () => {
  const old = process.env.FEE_SWAP_PCT;
  process.env.FEE_SWAP_PCT = '0.02';
  try { assert.equal(A.feePctFor('swap'), 0.02); } finally { if (old === undefined) delete process.env.FEE_SWAP_PCT; else process.env.FEE_SWAP_PCT = old; }
  process.env.FEE_SPOT_PCT = '';
  assert.equal(A.feePctFor('spot'), 0.1, 'пустое значение = по умолчанию');
  delete process.env.FEE_SPOT_PCT;
});

// ---------- 2. Погоня ----------
test('V7 погоня: после резкого роста (≥2 ATR за 15 мин) входа нет, даже если всё остальное за', () => {
  const c5 = candles(M5, 120, 100, 0.02, 0.1, 1.8);
  // три последние свечи — резкий рывок вверх
  for (let k = 3; k >= 1; k--) {
    const i = c5.length - k, prev = c5[i - 1][4], close = prev + 0.6;
    c5[i] = [c5[i][0], prev, close + 0.05, prev - 0.02, close, k === 1 ? 400 : 250];
  }
  const plan = P.buildPlan(enterData({ c5 }));
  const chase = plan.checks.find(c => c.key === 'chase');
  assert.equal(chase.ok, false, chase.now);
  assert.notEqual(plan.verdict, 'ENTER');
  assert.ok(plan.metrics.runAtr > 2);
  assert.ok(plan.cautions.some(c => c.includes('вершины')));
});

test('V7 погоня: ровный сильный тренд далеко от EMA21 — тоже не вход по рынку', () => {
  const c5 = candles(M5, 120, 100, 0.08, 0.1, 2.2);
  const plan = P.buildPlan(enterData({ c5 }));
  assert.equal(plan.checks.find(c => c.key === 'chase').ok, false);
  assert.notEqual(plan.verdict, 'ENTER');
});

// ---------- 3. Стакан ----------
test('V7 стакан: перевес против сделки — входа нет (раньше проходило 5 из 7)', () => {
  const base = enterData();
  const last = base.c5[base.c5.length - 1][4];
  const plan = P.buildPlan({ ...base, book: bookAround(last, { bidMult: 1, askMult: 1.6 }) });
  const book = plan.checks.find(c => c.key === 'book');
  assert.equal(book.ok, false);
  assert.equal(book.required, true);
  assert.notEqual(plan.verdict, 'ENTER');
  assert.ok(plan.headline.includes('обязательное'), plan.headline);
});

// ---------- 4. Закрепление ----------
const plan0 = () => P.buildPlan(enterData());
const flipped = p => ({ ...p, verdict: 'NO_TRADE', direction: null, bias: 'SHORT', headline: 'нет входа', cautions: [] });

test('V7 закрепление: сначала подтверждение, потом сигнал не прыгает до стопа или цели', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now, requireWall: false });
  const p = plan0();
  assert.equal(p.verdict, 'ENTER');
  const a = lock.apply('k', p, { now });
  assert.equal(a.verdict, 'WAIT');
  assert.equal(a.lock.phase, 'confirm');
  now += 10e3;
  assert.equal(lock.apply('k', p, { now }).verdict, 'WAIT', 'через 10 с ещё подтверждаем');
  now += 25e3;
  const b = lock.apply('k', p, { now });
  assert.equal(b.verdict, 'ENTER');
  assert.equal(b.lock.phase, 'locked');
  assert.equal(b.lock.justLocked, true);
  // свежий расчёт «нет входа» и даже наклон в другую сторону — план тот же
  for (let i = 0; i < 5; i++) {
    now += 5e3;
    const v = lock.apply('k', { ...flipped(p), price: p.price }, { now });
    assert.equal(v.verdict, 'ENTER');
    assert.equal(v.direction, 'LONG');
    assert.equal(v.entry.price, b.entry.price);
    assert.equal(v.stopLoss, b.stopLoss);
    assert.equal(v.lock.justLocked, false);
    assert.ok(v.cautions[0].includes('не подтверждает'));
  }
});

test('V7 закрепление: всплеск на один кадр не закрепляется', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now, requireWall: false });
  const p = plan0();
  lock.apply('k', p, { now });
  now += 5e3; lock.apply('k', flipped(p), { now });              // условия пропали
  now += 30e3;
  assert.equal(lock.apply('k', p, { now }).verdict, 'WAIT', 'подтверждение началось заново');
});

test('V7 закрепление: стоп → пауза 30 мин → снова подтверждение', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now, confirmMs: 0, requireWall: false });
  const p = { ...plan0(), entry: { ...plan0().entry, type: 'MARKET' } };
  const locked = lock.apply('k', p, { now });
  assert.equal(locked.lock.phase, 'locked');
  now += 60e3;
  const afterStop = lock.apply('k', { ...p, price: locked.stopLoss - 0.01 }, { now });
  assert.equal(afterStop.verdict, 'WAIT');
  assert.equal(afterStop.lock.phase, 'cooldown');
  assert.equal(afterStop.lock.outcome, 'stop');
  now += 20 * 60e3;
  assert.equal(lock.apply('k', p, { now }).lock.phase, 'cooldown');
  now += 11 * 60e3;
  assert.equal(lock.apply('k', p, { now }).lock.phase, 'locked', 'пауза кончилась (confirmMs=0)');
});

test('V7 закрепление: свечи после закрепления — TP1 и безубыток; лимитка не исполнилась', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now, confirmMs: 0, fillHours: 1, requireWall: false, manage: { enabled: false } });   // прежнее поведение без сопровождения
  const p = { ...plan0(), entry: { ...plan0().entry, type: 'MARKET', price: 100 }, stopLoss: 99, takeProfits: [{ price: 101, r: 1 }, { price: 102, r: 2 }, { price: 103, r: 3 }], price: 100 };
  lock.apply('k', p, { now });
  const t = now;
  now = t + 3 * M5;
  const bars = [[t + 60e3, 100, 101.2, 99.8, 101, 1], [t + 60e3 + M5, 101, 101.1, 100.4, 100.5, 1]];
  const v = lock.apply('k', { ...p, price: 100.5 }, { now, candles: bars });
  assert.equal(v.lock.tpHit, 1);
  assert.equal(v.stopLoss, 100, 'стоп в безубытке');
  now += M5;
  const end = lock.apply('k', { ...p, price: 99.9 }, { now, candles: bars });
  assert.equal(end.lock.phase, 'cooldown');
  assert.equal(end.lock.outcome, 'breakeven');

  const lock2 = new SignalLock({ now: () => now, confirmMs: 0, fillHours: 1, requireWall: false });
  const lim = { ...p, entry: { ...p.entry, type: 'LIMIT', price: 99.5 }, stopLoss: 98.5 };
  lock2.apply('k', lim, { now });
  now += 61 * 60e3;
  assert.equal(lock2.apply('k', { ...lim, price: 100 }, { now }).lock.outcome, 'not_filled');
});

test('V7 закрепление: снять вручную', () => {
  const lock = new SignalLock({ confirmMs: 0, requireWall: false });
  lock.apply('k', plan0());
  assert.equal(lock.isLocked('k'), true);
  assert.equal(lock.release('k'), true);
  assert.equal(lock.get('k').phase, 'cooldown');
  assert.equal(lock.release('k'), false);
});

test('V7 экран/«План»: повторные расчёты по паре не переключают вердикт', async () => {
  let data = enterData({ now: Date.now() });
  const client = {
    markets: { 'TEST/USDT:USDT': { symbol: 'TEST/USDT:USDT', base: 'TEST', quote: 'USDT', swap: true, contract: true, linear: true, active: true, contractSize: 1, precision: {} } },
    has: { fetchTrades: true, fetchFundingRate: true },
    fetchOrderBook: async () => data.book, fetchOHLCV: async (s, tf) => (tf === '5m' ? data.c5 : tf === '15m' ? data.c15 : data.c1h),
    fetchTrades: async () => data.trades, fetchFundingRate: async () => ({ fundingRate: 0.0001, interval: '8h' })
  };
  const scanner = { ensureClient: async () => client, whaleTracker: { setFocus() {}, eventsFor: () => [] } };
  const v = new VisionPipeline({ scanner, observer: {} });
  v.lock.opts.confirmMs = 0; v.lock.opts.requireWall = false;
  const first = await v.analyzePair({ exchange: 'bybit', market: 'swap', symbol: 'TEST/USDT' });
  assert.equal(first.plan.verdict, 'ENTER', first.plan.headline);
  assert.equal(first.plan.lock.phase, 'locked');
  // стакан развернулся против — без V7 вердикт сменился бы
  const last = data.c5[data.c5.length - 1][4];
  data = { ...data, book: bookAround(last, { bidMult: 1, askMult: 3 }) };
  v.planCache.clear();
  const second = await v.analyzePair({ exchange: 'bybit', market: 'swap', symbol: 'TEST/USDT' });
  assert.equal(second.plan.verdict, 'ENTER');
  assert.equal(second.plan.stopLoss, first.plan.stopLoss);
  assert.equal(second.plan.lock.freshVerdict !== 'ENTER', true);
});

// ---------- 5. Один сигнал на монету ----------
function fakeResult(exchange, market, symbol, plan) {
  const sc = Object.create(Scanner.prototype);
  const full = { ...plan, exchange, market, symbol };
  const s = sc.toSignal(full, { exchange, market, symbol });
  Object.defineProperty(s, '_plan', { value: full, enumerable: false });
  Object.defineProperty(s, '_bars', { value: [], enumerable: false });
  return s;
}

test('V7 сканер: BTC на трёх биржах — один сигнал; закреплённый держится, даже когда оценка падает', async () => {
  const sc = new Scanner();
  sc.whaleTracker.stop();
  sc.lock.opts.confirmMs = 0; sc.lock.opts.requireWall = false;
  const p = plan0();
  const res = [
    fakeResult('okx', 'swap', 'BTC/USDT:USDT', { ...p, score: 80 }),
    fakeResult('binance', 'swap', 'BTC/USDT:USDT', { ...p, score: 75 }),
    fakeResult('bybit', 'spot', 'BTC/USDT', { ...p, score: 70 }),
    fakeResult('okx', 'swap', 'ETH/USDT:USDT', { ...p, score: 70 })
  ];
  const out = sc.mergeByCoin(res);
  assert.equal(out.length, 2);
  const btc = out.find(s => s.coin === 'BTC');
  assert.equal(btc.exchange, 'okx');
  assert.equal(btc.exchangesAgree, 3);
  assert.equal(btc.lock.phase, 'locked');
  // следующий скан: у okx оценка упала и вердикт «нет входа», у binance — лучшая оценка
  const weak = { ...p, score: 40, verdict: 'NO_TRADE' };
  const out2 = sc.mergeByCoin([fakeResult('okx', 'swap', 'BTC/USDT:USDT', weak), fakeResult('binance', 'swap', 'BTC/USDT:USDT', { ...p, score: 90 })]);
  const btc2 = out2.find(s => s.coin === 'BTC');
  assert.equal(btc2.exchange, 'okx', 'сигнал остаётся на бирже, где закреплён');
  assert.equal(btc2.verdict, 'ENTER');
  assert.equal(btc2.stopLoss, btc.stopLoss);
  await sc.stop();
});

test('V7 журнал: одна монета на разных биржах — одна запись; закреплённый сигнал не записывается повторно', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-v7-'));
  let now = NOW;
  const j = new J.SignalJournal({ file: path.join(dir, 'j.json'), now: () => now });
  const s = (ex, symbol, over = {}) => ({ exchange: ex, market: 'swap', symbol, direction: 'LONG', verdict: 'ENTER', score: 70, entry: 100, entryType: 'MARKET', stopLoss: 99, takeProfits: [101, 102, 103], rr: [1, 2, 3], ...over });
  assert.equal(j.recordMany([s('okx', 'BTC/USDT:USDT'), s('binance', 'BTC/USDT:USDT'), s('bybit', 'BTC/USDC:USDC')]).length, 1);
  assert.deepEqual(j.entries[0].alsoOn, ['binance:swap', 'bybit:swap']);
  assert.equal(j.entries[0].coinKey, 'BTC:LONG');
  // кандидат WAIT не съедает вход
  assert.equal(j.recordMany([s('okx', 'ETH/USDT:USDT', { verdict: 'WAIT' })]).length, 1);
  assert.equal(j.recordMany([s('okx', 'ETH/USDT:USDT')]).length, 1);
  // закреплённый сигнал: журнал уже закрыл запись, а сканер ещё показывает тот же lockId
  const lockId = 'SOL:1';
  assert.equal(j.recordMany([s('okx', 'SOL/USDT:USDT', { lock: { lockId } })]).length, 1);
  j.entries.find(e => e.lockId === lockId).status = 'loss';
  now += 60e3;
  assert.equal(j.recordMany([s('okx', 'SOL/USDT:USDT', { lock: { lockId } })]).length, 0);
  j.stop();
});

// ---------- 6. Проверка журнала по правилам V7 ----------
test('V7 replay: CSV с кавычками и «;», причины отсева, дубли и пауза', () => {
  const head = 'id;created_at;exchange;market;symbol;direction;verdict;seen_count;risk_pct;imbalance_pct;change_5m;change_20bars;status;result_r;mae_r;closed_at;reasons';
  const rows = [
    'a;2026-12-27T11:54:18Z;okx;swap;BTC/USDT:USDT;LONG;ENTER;6;0,25;-17,8;0,5;0,9;loss;-1,8;-1,1;2026-12-27T11:55:00Z;"x; y"',  // стакан против + погоня
    'b;2026-12-27T12:00:00Z;okx;swap;BTC/USDT:USDT;LONG;ENTER;3;0,25;20;0,01;0,1;loss;-1,5;-1,2;2026-12-27T12:10:00Z;z',
    'c;2026-12-27T12:05:00Z;binance;swap;BTC/USDT:USDT;LONG;ENTER;3;0,25;25;0,01;0,1;loss;-1,5;-1,2;2026-12-27T12:10:00Z;z',   // дубль b
    'd;2026-12-27T12:20:00Z;bybit;spot;BTC/USDT;LONG;ENTER;3;0,25;25;0,01;0,1;open;;;;z',                                       // пауза после стопа b
    'e;2026-12-27T12:20:00Z;mexc;spot;ENA/USDT;LONG;ENTER;1;0,3;30;0,01;0,1;loss;-1,7;-1,8;2026-12-27T12:25:00Z;z'              // мелькнул один раз
  ];
  const parsed = R.parseCsv([head, ...rows].join('\r\n'));
  assert.equal(parsed.length, 5);
  assert.equal(parsed[0].reasons, 'x; y');
  const r = R.replayJournal(parsed);
  assert.equal(r.enters, 5);
  assert.equal(r.kept, 1);
  assert.deepEqual(r.filteredDetail.map(f => [f.id, f.reasons]), [['a', ['book', 'chase']], ['c', ['duplicate']], ['d', ['cooldown']], ['e', ['confirm']]]);
  assert.equal(r.usedProxy, true);
  assert.equal(r.avoidedR, -5);
  assert.ok(R.formatReport(r).includes('нельзя'), 'отчёт честно говорит, что исход с новым стопом неизвестен');
  // V7-журнал с ext_atr/run15_atr — без приближения
  const r2 = R.replayJournal([{ id: 'x', created_at: '2026-12-27T12:00:00Z', symbol: 'SOL/USDT', direction: 'LONG', verdict: 'ENTER', seen_count: 3, imbalance_pct: 20, ext_atr: 2.5, run15_atr: 0.5 }]);
  assert.equal(r2.usedProxy, false);
  assert.deepEqual(r2.filteredDetail[0].reasons, ['chase']);
});

test('V7 replay: запись журнала превращается в строку для проверки', () => {
  const e = J.normalizeSignal({ exchange: 'okx', market: 'swap', symbol: 'BTC/USDT:USDT', direction: 'LONG', verdict: 'ENTER', score: 70, entry: 100, entryType: 'MARKET', stopLoss: 99, takeProfits: [101], rr: [1], orderBookImbalance: 15, extAtr: 0.5, runAtr: 0.3, lock: { lockId: 'BTC:1' } }, 'scanner', NOW);
  const row = R.rowFromEntry(e);
  assert.equal(row.ext_atr, 0.5);
  assert.equal(R.replayJournal([row]).kept, 1);
});

// ---------- 7. Деньги: сумма сделки, плечо, % ----------
const { Settings, DEFAULTS } = require('../src/settings');
const M = require('../src/money');

test('V7.2 настройки: сумма сделки 100 USDT и макс. плечо ×10 по умолчанию, сохраняются между перезапусками', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'settings-')), 'data', 'settings.json');
  const s = new Settings({ file });
  assert.deepEqual(s.money(), { amountUsd: 100, maxLeverage: 10, maxRiskPct: 5, minTrades: 20 });
  assert.deepEqual(DEFAULTS, { amountUsd: 100, maxLeverage: 10, maxRiskPct: 5, minTrades: 20, manageStop: 1, beAtTp1: 1, earlyTrail: 0, earlyGapR: 1, beAtR: 0.6, trailAtr: 1, stepAtr: 0.25, tp1ClosePct: 50 });
  assert.deepEqual(s.manage(), { enabled: true, beAtTp1: true, earlyTrail: false, earlyGapR: 1, beAtR: 0.6, trailAtr: 1, stepAtr: 0.25, tp1ClosePct: 50 });
  s.update({ amountUsd: 250, maxLeverage: 5, maxRiskPct: 3, minTrades: 0 });
  assert.deepEqual(new Settings({ file }).money(), { amountUsd: 250, maxLeverage: 5, maxRiskPct: 3, minTrades: 0 });
  assert.throws(() => s.update({ maxRiskPct: 50 }));
  assert.throws(() => s.update({ amountUsd: 0 }));
  assert.throws(() => s.update({ maxLeverage: 200 }));
});

test('V7.2 плечо: ликвидация минимум вдвое дальше стопа, не выше максимума, на споте ×1', () => {
  assert.equal(M.recommendLeverage(0.5, 'swap', 10), 10);
  assert.equal(M.recommendLeverage(0.5, 'swap', 100), 66);          // 100 / (2×0.5 + 0.5)
  assert.equal(M.recommendLeverage(5, 'swap', 50), 9);              // 100 / 10.5
  assert.equal(M.recommendLeverage(0.5, 'spot', 10), 1);
  const m = M.tradeMoney({ entry: 100, stop: 99.5, takeProfits: [{ price: 100.5 }, { price: 101 }, { price: 101.5 }], direction: 'LONG', market: 'swap', amountUsd: 100, maxLeverage: 10, feePct: 0 });
  assert.equal(m.leverage, 10);
  assert.equal(m.notionalUsd, 1000);
  assert.equal(m.stop.usd, -5);
  assert.equal(m.stop.pct, -5);
  assert.deepEqual(m.takeProfits.map(t => t.usd), [5, 10, 15]);
  assert.ok(m.liqDistPct >= 2 * m.stopPct, 'ликвидация дальше двух стопов');
  assert.ok(m.liquidation < m.stop.price);
  const sh = M.tradeMoney({ entry: 100, stop: 100.5, takeProfits: [99], direction: 'SHORT', market: 'swap', amountUsd: 100, maxLeverage: 10, feePct: 0.06 });
  assert.ok(sh.stop.usd < -5 && sh.takeProfits[0].usd < 10, 'комиссии вычтены');
  assert.ok(sh.liquidation > 100.5);
});

test('V7.2 журнал: плюс/минус в USDT и % от суммы, итог за последние N часов, CSV', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-money-'));
  let now = NOW;
  const j = new J.SignalJournal({ file: path.join(dir, 'j.json'), now: () => now, getMoney: () => ({ amountUsd: 100, maxLeverage: 10 }) });
  const s = (sym, over = {}) => ({ exchange: 'okx', market: 'swap', symbol: sym, direction: 'LONG', verdict: 'ENTER', score: 70, entry: 100, entryType: 'MARKET', stopLoss: 99.5, takeProfits: [100.5, 101, 101.5], rr: [1, 2, 3], ...over });
  j.recordMany([s('BTC/USDT:USDT'), s('ETH/USDT:USDT'), s('SOL/USDT', { market: 'spot' })]);
  const close = (sym, status, r, hoursAgo) => Object.assign(j.entries.find(e => e.symbol === sym), { status, resultR: r, closed: true, outcomeAt: new Date(NOW - hoursAgo * 3600e3).toISOString(), closedAt: new Date(NOW - hoursAgo * 3600e3).toISOString() });
  close('BTC/USDT:USDT', 'win', 0.8, 1);          // цена +0.4% × плечо 10 = +4%
  close('ETH/USDT:USDT', 'loss', -1.2, 30);       // −0.6% × 10 = −6%, закрыта 30 ч назад
  close('SOL/USDT', 'win', 0.8, 2);               // спот: +0.4%
  const q = j.query({ hours: 24 });
  const btc = q.entries.find(e => e.symbol === 'BTC/USDT:USDT');
  assert.equal(btc.leverage, 10);
  assert.equal(btc.movePct, 0.4);
  assert.equal(btc.pnlPct, 4);
  assert.equal(btc.pnlUsd, 4);
  assert.equal(q.entries.find(e => e.symbol === 'SOL/USDT').pnlUsd, 0.4);
  assert.equal(q.stats.total.totalUsd, -1.6);
  assert.equal(q.stats.total.totalPct, -1.6);
  assert.equal(q.window.hours, 24);
  assert.equal(q.window.trades, 2, 'ETH закрыта 30 ч назад — не в окне 24 ч');
  assert.equal(q.window.totalUsd, 4.4);
  assert.equal(q.window.win, 2);
  const row = R.parseCsv(J.toCsv(j.entries, { money: { amountUsd: 100, maxLeverage: 10 } })).find(r => r.symbol === 'ETH/USDT:USDT');
  assert.equal(row.result_usdt, '-6');
  assert.equal(row.result_pct, '-6');
  assert.equal(row.leverage, '10');
  j.stop();
});

test('V7.2 проверка журнала пишет плюс/минус в USDT и % от суммы', () => {
  const r = R.replayJournal([{ id: 'a', created_at: '2026-12-27T12:00:00Z', symbol: 'BTC/USDT', market: 'swap', direction: 'LONG', verdict: 'ENTER', seen_count: 3, imbalance_pct: -20, change_5m: 0, change_20bars: 0, status: 'loss', result_r: -1.2, risk_pct: 0.5, mae_r: -1.2 }]);
  const text = R.formatReport(r);
  assert.ok(text.includes('-6 USDT (-6% от суммы)'), text);
  assert.ok(!/-?\d+(\.\d+)?R\b/.test(text), 'в отчёте нет R');
});

// ---------- 7b. Рывок против сделки и подтверждение на 2 биржах ----------
test('V7.2 рывок против: SHORT в разгар роста на 2.9 ATR не даётся, пока не закроется свеча вниз', () => {
  const c5 = candles(M5, 120, 120, -0.02, 0.1, 1.8);
  const last = () => c5[c5.length - 1][4];
  for (let k = 3; k >= 1; k--) {                         // три свечи резко вверх против SHORT
    const i = c5.length - k, prev = c5[i - 1][4], close = prev + 0.45;
    c5[i] = [c5[i][0], prev, close + 0.03, prev - 0.02, close, 120];
  }
  const data = enterData({ c5, c15: candles(900e3, 100, 130, -0.05, 0.2), c1h: candles(3600e3, 100, 160, -0.1, 0.3), book: bookAround(last(), { bidMult: 1, askMult: 3 }), trades: trades(20000, 60000, last()) });
  const plan = P.buildPlan(data);
  const sc = plan.checks.find(c => c.key === 'chase');
  assert.equal(plan.bias, 'SHORT');
  assert.equal(sc.ok, false, sc.now);
  assert.ok(sc.now.includes('против'));
  assert.notEqual(plan.verdict, 'ENTER');
  assert.ok(plan.cautions.some(c => c.includes('против сделки')));
  // разворот: последняя закрытая свеча вниз с телом ≥ 0.3 ATR снимает запрет «против» (погоня в сторону сделки — отдельно)
  const c5b = c5.slice();
  const i = c5b.length - 1, prev = c5b[i - 1][4];
  c5b[i] = [c5b[i][0], prev, prev + 0.02, prev - 0.3, prev - 0.28, 120];
  const plan2 = P.buildPlan({ ...data, c5: c5b, book: bookAround(c5b[i][4], { bidMult: 1, askMult: 3 }), trades: trades(20000, 60000, c5b[i][4]) });
  const sc2 = plan2.checks.find(c => c.key === 'chase');
  assert.ok(sc2.now.includes('развернулась'), sc2.now);
});

test('V7.2 сканер: вход только при подтверждении минимум на 2 разных биржах', async () => {
  const sc = new Scanner();
  sc.whaleTracker.stop();
  sc.lock.opts.confirmMs = 0; sc.lock.opts.requireWall = false;
  const p = plan0();
  const one = sc.mergeByCoin([fakeResult('htx', 'swap', 'DOGE/USDT:USDT', { ...p, score: 80 }), fakeResult('htx', 'spot', 'DOGE/USDT', { ...p, score: 75 })]);
  assert.equal(one[0].verdict, 'WAIT', 'две секции одной биржи — это одна биржа');
  assert.equal(one[0].exchangesAgree, 1);
  assert.ok(one[0].headline.includes('только на 1'));
  const two = sc.mergeByCoin([fakeResult('htx', 'swap', 'DOGE/USDT:USDT', { ...p, score: 80 }), fakeResult('okx', 'swap', 'DOGE/USDT:USDT', { ...p, score: 70 })]);
  assert.equal(two[0].verdict, 'ENTER');
  assert.equal(two[0].lock.phase, 'locked');
  await sc.stop();
});

test('V7.2 проверка журнала: рывок против и одна биржа отсеиваются', () => {
  const base = { created_at: '2026-12-27T17:32:00Z', market: 'swap', direction: 'SHORT', verdict: 'ENTER', lock_id: 'x', imbalance_pct: -55, status: 'loss', result_r: -1.25, risk_pct: 0.48 };
  const r = R.replayJournal([
    { ...base, id: 'a', symbol: 'DOGE/USDT:USDT', ext_atr: -2.43, run15_atr: -2.86, exchanges_agree: 1 },
    { ...base, id: 'b', symbol: 'SOL/USDT:USDT', ext_atr: 0.1, run15_atr: -0.5, exchanges_agree: 3, status: 'win', result_r: 0.75 }
  ]);
  assert.deepEqual(r.filteredDetail[0].reasons, ['counter', 'single']);
  assert.equal(r.kept, 1);
});

// ---------- 8. Вход только после подтверждения стены ----------
test('V7 стены: планировщик находит опорную стену за ценой и считает сделки по ней (поглощение)', () => {
  const base = enterData();
  const last = base.c5[base.c5.length - 1][4];
  const book = bookAround(last, { bidMult: 3 });
  book.bids[20][1] = 300 * 60;                                     // крупная bid-заявка ниже цены
  const wallPrice = book.bids[20][0];
  const tr = trades(60000, 20000, last).concat([{ price: wallPrice, cost: 5000, side: 'sell', timestamp: NOW - 1000 }]);
  const plan = P.buildPlan({ ...base, book, trades: tr });
  assert.equal(plan.anchors.LONG.price, wallPrice);
  assert.equal(plan.anchors.LONG.side, 'bids');
  assert.equal(plan.anchors.LONG.absorbedUsd, 5000);
  assert.equal(plan.anchors.SHORT, null);
});

// план ENTER LONG со стеной 98.5 (или без неё) в момент t
function wallPlan(t, { usd = 100000, absorbed = 0, wall = true, price = 100 } = {}) {
  const p = plan0();
  const w = { price: 98.5, usd, absorbedUsd: absorbed, multiple: 10, distPct: -2 };
  return {
    ...p, generatedAt: new Date(t).toISOString(), price, tick: 0.01,
    entry: { ...p.entry, type: 'MARKET', price: 100 }, stopLoss: 99, takeProfits: [{ price: 101, r: 1 }, { price: 101.8, r: 1.8 }, { price: 103, r: 3 }],
    metrics: { ...p.metrics, atr: 0.4 }, wallTolPct: 0.05,
    walls: { bids: wall ? [w] : [], asks: [] }, wallsAll: { bids: wall ? [w] : [], asks: [] },
    anchors: { LONG: wall ? { price: 98.5, usd, absorbedUsd: absorbed, side: 'bids' } : null, SHORT: null }
  };
}

test('V7 стены: без стены за ценой вход не показывается, даже если условия держатся', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now });
  let v;
  for (let i = 0; i < 6; i++) { v = lock.apply('k', wallPlan(now, { wall: false }), { now }); now += 15e3; }
  assert.equal(v.verdict, 'WAIT');
  assert.equal(v.entryHidden, true);
  assert.equal(v.wall.state, 'none');
  assert.equal(v.lock.waitingWall, true);
  assert.ok(!v.actions.some(a => /100|99/.test(a)), 'в «Что делать» нет цен входа и стопа');
});

test('V7 стены: стена держится 30 с в 3 снимках → вход открыт, стоп за стеной, цели пересчитаны', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now });
  const a = lock.apply('k', wallPlan(now), { now });
  assert.equal(a.entryHidden, true);
  assert.equal(a.wall.state, 'checking');
  now += 15e3;
  assert.equal(lock.apply('k', wallPlan(now), { now }).entryHidden, true);
  assert.equal(lock.apply('k', wallPlan(now), { now }).wall.seen, 2, 'тот же расчёт — не новый снимок');
  now += 16e3;
  const v = lock.apply('k', wallPlan(now), { now });
  assert.equal(v.verdict, 'ENTER');
  assert.equal(v.entryHidden, false);
  assert.equal(v.lock.phase, 'locked');
  assert.equal(v.wall.state, 'confirmed');
  assert.equal(v.stopLoss, 98.3, 'стоп за стеной 98.5 с отступом 0.5 ATR');
  assert.deepEqual(v.takeProfits.map(t => t.price), [101.7, 103.06, 105.1]);
  assert.ok(v.stopNote.includes('стеной'));
  assert.ok(v.actions.some(a => a.startsWith('1) Вход')) && v.actions.some(a => a.startsWith('2) Сразу после входа')));
  // в журнал попадают данные о стене
  const e = J.normalizeSignal({ ...v, metrics: v.metrics }, 'screen', now);
  assert.equal(e.wall.price, 98.5);
  assert.equal(e.wall.seen, 3);
  const row = R.parseCsv(J.toCsv([e]))[0];
  assert.equal(row.wall_confirmed, '1');
  assert.equal(row.wall_price, '98.5');
  assert.equal(row.wall_seen, '3');
});

test('V7 стены: снятая стена не подтверждается, это пишется в лог; урезанная без сделок — тоже', () => {
  let now = NOW;
  const logs = [];
  const lock = new SignalLock({ now: () => now, log: m => logs.push(m) });
  lock.apply('k', wallPlan(now), { now }); now += 15e3;
  lock.apply('k', wallPlan(now), { now }); now += 16e3;
  const v = lock.apply('k', wallPlan(now, { wall: false }), { now });       // стену убрали, цена до неё не дошла
  assert.equal(v.entryHidden, true);
  assert.equal(v.wall.state, 'none');
  assert.equal(v.wall.pulledCount, 1);
  assert.equal(v.wall.lastPulled.why, 'снята без сделок');
  assert.ok(logs.some(m => m.includes('снята без сделок')));
  // новая стена: урезали вдвое без сделок
  now += 5e3; lock.apply('k', wallPlan(now), { now });
  now += 5e3; const cut = lock.apply('k', wallPlan(now, { usd: 40000 }), { now });
  assert.equal(cut.wall.pulledCount, 2);
  assert.equal(cut.wall.lastPulled.why, 'урезана без сделок');
});

test('V7 стены: стена уменьшается, потому что по ней идут сделки (поглощение), — она настоящая', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now });
  lock.apply('k', wallPlan(now), { now }); now += 15e3;
  lock.apply('k', wallPlan(now, { usd: 70000, absorbed: 30000 }), { now }); now += 16e3;
  const v = lock.apply('k', wallPlan(now, { usd: 65000, absorbed: 36000 }), { now });
  assert.equal(v.lock.phase, 'locked');
  assert.equal(v.wall.absorbedUsd, 36000);
});

test('V7 стены: стена за стопом пропала после входа — сигнал не переключается, но есть предупреждение', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now });
  for (let i = 0; i < 3; i++) { lock.apply('k', wallPlan(now), { now }); now += 16e3; }
  assert.ok(lock.isLocked('k'));
  const v = lock.apply('k', wallPlan(now, { wall: false, price: 99.5 }), { now });
  assert.equal(v.verdict, 'ENTER');
  assert.equal(v.wall.state, 'lost');
  assert.ok(v.cautions[0].includes('пропала'));
  assert.ok(v.lock.wallLost);
});

// ---------- 9. V7.3: бот сам выбирает плечо ----------
const BTC = { entry: 49855.8, stop: 49616.4, takeProfits: [50095.2, 50286, 50574], direction: 'LONG', market: 'swap', amountUsd: 100, maxLeverage: 10, maxRiskPct: 5, feePct: 0.06 };
const strong = { score: 75, wall: { price: 49600, absorbedUsd: 1000 }, exchangesAgree: 3 };

test('V7.3 вероятность: качество сигнала задаёт осторожную оценку, журнал её уточняет', () => {
  const weak = M.estimateProbability({ score: 66 });
  const good = M.estimateProbability(strong);
  assert.equal(weak.p, 0.45);
  assert.equal(good.p, 0.57);
  assert.ok(good.parts.includes('стена подтверждена'));
  const withJournal = M.estimateProbability({ ...strong, stats: { win: 6, loss: 2 } });
  assert.equal(withJournal.p, 0.65);                       // (6 + 0.57×10) ÷ (8 + 10)
  assert.equal(withJournal.journal.weight, 0.44);
  assert.ok(M.estimateProbability({ ...strong, stats: { win: 2, loss: 8 } }).p < 0.4);
});

test('V7.3 плечо: без перевеса ×1, с перевесом растёт, но не дальше запаса до ликвидации и «Макс. плечо»', () => {
  const none = M.tradeMoney({ ...BTC, signal: strong });
  assert.equal(none.leverage, 1, 'на TP1 прибыль 0.6 к 1 — при 57% перевеса нет');
  assert.ok(none.decision.why[0].includes('перевеса нет'));
  const some = M.tradeMoney({ ...BTC, minTrades: 0, signal: strong, stats: { win: 6, loss: 2 } });
  assert.equal(some.leverage, 2);
  assert.equal(some.stop.usd, -1.2);
  assert.equal(some.decision.riskPct, 1.2);
  const big = M.tradeMoney({ ...BTC, minTrades: 0, signal: { ...strong, score: 80 }, stats: { win: 30, loss: 10 } });
  assert.equal(big.leverage, 8);
  assert.ok(Math.abs(big.stop.pct) <= 5, 'риск не выше «Макс. риск»');
  assert.ok(big.liqDistPct >= 2 * big.stopPct, 'ликвидация вдвое дальше стопа');
  const capped = M.tradeMoney({ ...BTC, minTrades: 0, maxLeverage: 3, signal: { ...strong, score: 80 }, stats: { win: 30, loss: 10 } });
  assert.equal(capped.leverage, 3);
  assert.ok(capped.decision.why[0].includes('позволяют только'));
  const spot = M.tradeMoney({ ...BTC, market: 'spot', feePct: 0.1, signal: strong, stats: { win: 30, loss: 10 } });
  assert.equal(spot.leverage, 1);
});

test('V7.3 журнал: статистика для вероятности и плечо бота в записи и CSV', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-lev-'));
  const j = new J.SignalJournal({ file: path.join(dir, 'j.json'), now: () => NOW });
  const s = (sym, over = {}) => ({ exchange: 'okx', market: 'swap', symbol: sym, direction: 'LONG', verdict: 'ENTER', score: 70, entry: 100, entryType: 'MARKET', stopLoss: 99.5, takeProfits: [100.5, 101, 101.5], rr: [1, 2, 3], ...over });
  j.recordMany([s('A/USDT:USDT', { money: { leverage: 4, decision: { probability: 0.63 } } }), s('B/USDT:USDT'), s('C/USDT:USDT', { direction: 'SHORT', stopLoss: 100.5, takeProfits: [99.5, 99, 98.5] })]);
  const set = (sym, st) => Object.assign(j.entries.find(e => e.symbol === sym), { status: st, outcomeAt: new Date(NOW).toISOString() });
  set('A/USDT:USDT', 'win'); set('B/USDT:USDT', 'loss'); set('C/USDT:USDT', 'win');
  assert.deepEqual(j.winStats({ market: 'swap', direction: 'LONG' }), { win: 2, loss: 1, scope: 'all', total: 3 }, 'меньше 5 сделок — берём все входы');
  const a = j.entries.find(e => e.symbol === 'A/USDT:USDT');
  assert.equal(a.leverage, 4);
  assert.equal(a.probability, 0.63);
  Object.assign(a, { resultR: 0.8 });
  assert.equal(J.withMoney(a, { amountUsd: 100, maxLeverage: 10 }).pnlUsd, 1.6, 'берётся плечо бота ×4');
  const row = R.parseCsv(J.toCsv([a]))[0];
  assert.equal(row.bot_leverage, '4');
  j.stop();
});

// ---------- 10. V7.4: задержка за BTC и разные биржи ----------
const B = require('../src/btcbeta');
let seed7 = 11;
const rnd7 = () => { seed7 = (seed7 * 16807) % 2147483647; return seed7 / 2147483647 - 0.5; };
function seriesTf(rets, start, tfMs, end) {
  const out = []; let p = start; const t0 = end - (rets.length + 1) * tfMs;
  out.push([t0, p, p, p, p, 100]);
  rets.forEach((r, i) => { const o = p; p = p * Math.exp(r); out.push([t0 + (i + 1) * tfMs, o, Math.max(o, p), Math.min(o, p), p, 100]); });
  return out;
}

test('V7.4 задержка: монета проходит половину движения BTC сразу и половину через свечу', () => {
  const tf = 60e3;
  const x = Array.from({ length: 300 }, () => rnd7() * 0.004);
  // монета: 1.0 × BTC в ту же минуту + 1.0 × BTC прошлой минуты (догоняет) + шум
  const y = x.map((v, i) => 1.0 * v + (i > 0 ? 1.0 * x[i - 1] : 0) + rnd7() * 0.0005);
  const end = NOW;
  const btc = seriesTf(x, 100000, tf, end), coin = seriesTf(y, 10, tf, end);
  const r = B.analyzeCoin(btc, coin, { tfMs: tf });
  assert.ok(Math.abs(r.lag.followBeta - 2) < 0.2, `следует на ${r.lag.followBeta}`);
  assert.ok(Math.abs(r.lag.sameBarShare - 0.5) < 0.08, `в ту же свечу ${r.lag.sameBarShare}`);
  assert.ok(r.lag.avgLagSec >= 25 && r.lag.avgLagSec <= 35, `задержка ${r.lag.avgLagSec} с`);
  // монета без задержки
  const fast = B.analyzeCoin(btc, seriesTf(x.map(v => 1.5 * v + rnd7() * 0.0005), 5, tf, end), { tfMs: tf });
  assert.ok(fast.lag.avgLagSec <= 5, `быстрая: ${fast.lag.avgLagSec} с`);
  assert.ok(fast.lag.sameBarShare > 0.9);
  assert.ok(Math.abs(fast.lag.followBeta - 1.5) < 0.15);
});

test('V7.4 разные биржи: BTC с одной биржи, монеты с другой; BTC второй биржи тоже в списке', async () => {
  const tf = 60e3, end = NOW, x = Array.from({ length: 300 }, () => rnd7() * 0.004);
  const mk = (base, swap = true) => ({ symbol: `${base}/USDT:USDT`, base, quote: 'USDT', swap, contract: swap, linear: true, active: true });
  const bybit = {
    markets: { 'BTC/USDT:USDT': mk('BTC') },
    fetchTickers: async () => ({ 'BTC/USDT:USDT': { last: 100000, percentage: 1 } }),
    fetchOHLCV: async (s, t, since, limit) => seriesTf(x, 100000, tf, end).slice(-limit)
  };
  const lagged = x.map((v, i) => (i > 0 ? x[i - 1] : 0));                       // BTC на MEXC отстаёт на минуту
  const data = { 'BTC/USDT:USDT': seriesTf(lagged, 100000, tf, end), 'BNB/USDT:USDT': seriesTf(x.map(v => 0.8 * v + rnd7() * 0.0004), 600, tf, end) };
  const mexc = {
    markets: { 'BTC/USDT:USDT': mk('BTC'), 'BNB/USDT:USDT': mk('BNB') },
    fetchTickers: async () => ({ 'BTC/USDT:USDT': { quoteVolume: 2e9, last: 1 }, 'BNB/USDT:USDT': { quoteVolume: 1e9, last: 1 } }),
    fetchOHLCV: async (s, t, since, limit) => data[s].slice(-limit)
  };
  const svc = new B.BtcCorrelation({ getClient: async ex => (ex === 'bybit' ? bybit : mexc), now: () => NOW });
  const r = await svc.compute({ exchange: 'mexc', market: 'swap', tf: '1m', top: 10, btcExchange: 'bybit', btcMarket: 'swap' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.btcSource.cross, true);
  assert.equal(r.btc.exchange, 'bybit');
  const btcRow = r.rows.find(x => x.base === 'BTC'), bnb = r.rows.find(x => x.base === 'BNB');
  assert.ok(btcRow, 'BTC второй биржи в списке');
  assert.equal(btcRow.lag.bestLag, 1);
  assert.equal(btcRow.lag.bestLagSec, 60);
  assert.ok(bnb.lag.avgLagSec < 10);
  const same = await svc.compute({ exchange: 'mexc', market: 'swap', tf: '1m', top: 10 });
  assert.ok(!same.rows.some(x => x.base === 'BTC'), 'на одной бирже BTC в списке не нужен');
});

// ---------- 11. V7.5: диагностика «почему нет входов» ----------
function liveClient() {
  const now = Date.now();
  const c5 = candles(M5, 120, 100, 0.02, 0.1, 1.8, now), last = c5[c5.length - 1][4];
  const book = bookAround(last, { bidMult: 3 }); book.bids[20][1] = 300 * 60;
  return {
    id: 'x', markets: { 'TEST/USDT:USDT': { symbol: 'TEST/USDT:USDT', base: 'TEST', quote: 'USDT', swap: true, contract: true, linear: true, active: true, contractSize: 1, precision: {} } },
    has: { fetchTrades: true, fetchFundingRate: true },
    fetchTickers: async () => ({ 'TEST/USDT:USDT': { quoteVolume: 1e9, last } }),
    fetchOrderBook: async () => book,
    fetchOHLCV: async (s, tf) => (tf === '5m' ? c5 : tf === '15m' ? candles(900e3, 100, 90, 0.05, 0.2, 1, now) : candles(3600e3, 100, 60, 0.1, 0.3, 1, now)),
    fetchTrades: async () => trades(60000, 20000, last, now), fetchFundingRate: async () => ({ fundingRate: 0.0001, interval: '8h' })
  };
}

test('V7.5 диагностика: воронка скана, неответившая биржа, причины и «ближе всего ко входу»', async () => {
  const sc = new Scanner();
  sc.whaleTracker.stop();
  sc.config.exchanges = ['okx', 'bybit', 'mexc']; sc.config.markets = ['swap']; sc.config.topSymbolsPerExchange = 1;
  sc.clients.set('okx:swap', liveClient()); sc.clients.set('bybit:swap', liveClient());
  sc.clients.set('mexc:swap', { markets: { x: {} }, fetchTickers: async () => { throw new Error('403 Forbidden'); } });
  await sc.scanNow();
  const d = sc.diagnostics;
  assert.equal(d.exchangesOk, 2);
  assert.ok(d.exchangeErrors['mexc:swap'].includes('403'));
  assert.equal(d.pairs, 2);
  assert.equal(d.verdicts.ENTER, 2);
  assert.equal(d.coinsEnter, 1, 'одна монета на двух биржах — один вход');
  assert.equal(d.gates.wallChecking, 1, 'первый скан: стена ещё проверяется');
  assert.equal(d.near[0].coin, 'TEST');
  assert.ok(d.near[0].whyRu.some(w => w.includes('стена')));
  assert.ok(d.hints.some(h => h.includes('Не отвечают')));
  assert.ok(d.summary.includes('Пар 2'));
  // одна биржа и выключенная стена через настройки
  sc.updateConfig({ minExchanges: 1, requireWall: false, wallConfirmSeconds: 10, running: false });
  assert.equal(sc.lock.opts.requireWall, false);
  assert.equal(sc.lock.opts.wallConfirmMs, 10000);
  assert.equal(sc.config.minExchanges, 1);
  await sc.stop();
});

test('V7.5 план называет, что мешает входу', () => {
  const base = enterData();
  const last = base.c5[base.c5.length - 1][4];
  const p = P.buildPlan({ ...base, book: bookAround(last, { bidMult: 1, askMult: 1.6 }) });
  assert.notEqual(p.verdict, 'ENTER');
  assert.ok(p.blockers.includes('book'), p.blockers.join(','));
  assert.deepEqual(P.buildPlan(enterData()).blockers, []);
});

test('V7.5 стены: появление более крупной стены рядом не делает отслеживаемую «снятой»', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now });
  const withBig = t => {
    const p = wallPlan(t);
    const big = [1, 2, 3, 4].map(i => ({ price: 97 - i * 0.1, usd: 500000, absorbedUsd: 0 }));
    // в видимом списке (4 крупнейших) нашей стены 98.5 нет, но в полном списке она есть
    return { ...p, walls: { bids: big, asks: [] }, wallsAll: { bids: big.concat(p.walls.bids), asks: [] } };
  };
  lock.apply('k', wallPlan(now), { now }); now += 15e3;
  const v = lock.apply('k', withBig(now), { now });
  assert.equal(v.wall.state, 'checking');
  assert.equal(v.wall.pulledCount, 0);
  now += 16e3;
  assert.equal(lock.apply('k', withBig(now), { now }).lock.phase, 'locked');
});

// ---------- V7.6: объём обязателен, плечо выше ×1 только после 20 сделок, X с причиной везде ----------
test('V7.6 объём: без объёма ≥ 1.5× входа нет, причина в blockers; выключается настройкой', () => {
  const lowVol = enterData({ c5: candles(M5, 120, 100, 0.02, 0.1, 0.6) });
  const plan = P.buildPlan(lowVol);
  assert.notEqual(plan.verdict, 'ENTER');
  assert.ok(plan.blockers.includes('volume'), plan.blockers.join(','));
  assert.ok(plan.checks.find(c => c.key === 'volume').required);
  const was = P.RULES.requireVolume;
  try {
    P.RULES.requireVolume = false;
    const off = P.buildPlan(lowVol);
    assert.equal(off.checks.find(c => c.key === 'volume').required, false);
    assert.ok(!off.blockers.includes('volume'));
  } finally { P.RULES.requireVolume = was; }
  assert.equal(P.buildPlan(enterData()).verdict, 'ENTER', 'с объёмом 1.8× вход остаётся');
});

const M6 = require('../src/money');
const BTC6 = { entry: 100, stop: 99.4, takeProfits: [100.6, 101.2, 101.8], direction: 'LONG', market: 'swap', amountUsd: 100, maxLeverage: 10, maxRiskPct: 5, feePct: 0.06 };
test('V7.6 плечо: пока в журнале меньше 20 сделок — ×1 с причиной; потом как раньше', () => {
  const sig = { score: 80, wall: { price: 99.5, absorbedUsd: 1000 }, exchangesAgree: 3 };
  const early = M6.tradeMoney({ ...BTC6, signal: sig, stats: { win: 6, loss: 2, total: 8 } });
  assert.equal(early.leverage, 1);
  assert.ok(early.decision.summary.includes('8 из 20'), early.decision.summary);
  const later = M6.tradeMoney({ ...BTC6, signal: sig, stats: { win: 30, loss: 10, total: 40 } });
  assert.ok(later.leverage > 1, String(later.leverage));
  assert.ok(later.decision.summary.startsWith('шанс TP1'), later.decision.summary);
  const off = M6.tradeMoney({ ...BTC6, minTrades: 0, signal: sig, stats: { win: 6, loss: 2, total: 8 } });
  assert.ok(off.leverage > 1, '0 — без ограничения');
  const noEdge = M6.tradeMoney({ ...BTC6, signal: { score: 66 } });
  assert.equal(noEdge.leverage, 1);
  assert.ok(noEdge.decision.summary.startsWith('перевеса нет'), noEdge.decision.summary);
  assert.ok(noEdge.decision.breakEvenProbability > 0.5);
});

test('V7.6 сигнал и план: X и причина видны, даже пока вход скрыт; журнал и CSV пишут причину', () => {
  const sc = new Scanner({});
  sc.moneySettings = { money: () => ({ amountUsd: 100, maxLeverage: 10, maxRiskPct: 5, minTrades: 20 }) };
  sc.journalStats = () => ({ win: 3, loss: 1, scope: 'all', total: 4 });
  const plan = P.buildPlan(enterData());
  const hidden = { ...plan, entryHidden: true };
  assert.equal(sc.planMoney(hidden, 2), null, 'деньги скрыты вместе со входом');
  const lev = sc.planLeverage(hidden, 2);
  assert.equal(lev.x, 1);
  assert.equal(lev.preliminary, true);
  assert.ok(lev.why.length > 0);
  assert.deepEqual(sc.planLeverage({ ...plan, market: 'spot' }), { x: 1, why: 'спот, без плеча', spot: true });
  sc.stop && sc.stop();
  if (sc.whaleTracker && sc.whaleTracker.stop) sc.whaleTracker.stop();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-why-'));
  const j = new J.SignalJournal({ file: path.join(dir, 'j.json'), now: () => NOW });
  j.recordMany([{ exchange: 'okx', market: 'swap', symbol: 'A/USDT:USDT', direction: 'LONG', verdict: 'ENTER', score: 70, entry: 100, entryType: 'MARKET', stopLoss: 99.5, takeProfits: [100.5, 101, 101.5], rr: [1, 2, 3],
    money: { leverage: 1, decision: { probability: 0.6, summary: 'в журнале 4 из 20 сделок, плечо выше ×1 позже' } } }]);
  assert.equal(j.entries[0].leverageWhy, 'в журнале 4 из 20 сделок, плечо выше ×1 позже');
  const csv = J.toCsv(j.entries).split('\n');
  assert.ok(csv[0].includes(',bot_leverage_reason,'), csv[0].slice(-120));
  assert.ok(csv[1].includes('в журнале 4 из 20 сделок'));
});

test('V7.6 проверка журнала: фильтр объёма и плечо ×1 до 20 сделок', () => {
  const base = { symbol: 'ZEC/USDT:USDT', market: 'swap', verdict: 'ENTER', seen_count: 3, exchanges_agree: 2, lock_id: 'l', ext_atr: 0.2, run15_atr: 0.2 };
  const rows = [
    { ...base, id: 'a', created_at: '2026-12-28T07:00:00Z', direction: 'SHORT', imbalance_pct: -30, volume_ratio: 0.9, status: 'loss', result_r: -1.2, risk_pct: 0.8, outcome_at: '2026-12-28T08:00:00Z' },
    { ...base, id: 'b', symbol: 'XRP/USDT:USDT', created_at: '2026-12-28T07:10:00Z', direction: 'SHORT', imbalance_pct: -30, volume_ratio: 2.5, status: 'loss', result_r: -1.2, risk_pct: 0.8, bot_leverage: 2, outcome_at: '2026-12-28T08:00:00Z' }
  ];
  const r = R.replayJournal(rows, { money: { amountUsd: 100, maxLeverage: 10, minTrades: 20 }, requireVolume: true });
  assert.equal(r.kept, 1);
  assert.equal(r.reasonCount.volume, 1);
  assert.equal(r.keptDetail[0].lev, 1, 'журнал ещё мал — ×1 вместо ×2');
  assert.equal(r.keptDetail[0].usd, -0.96);
  const old = R.replayJournal(rows, { money: { amountUsd: 100, maxLeverage: 10, minTrades: 0 }, requireVolume: false });
  assert.equal(old.kept, 2);
});

// ---------- V7.7: стоп за ценой, безубыток с комиссией, шаг по ATR ----------
const MG7 = require('../src/manage');
const V77 = { earlyTrail: true, beAtTp1: false };   // режим V7.7: стоп за ценой сразу и безубыток при +0.6 стопа
const T7 = { entry: 100, stop: 99, takeProfits: [101, 102, 103], direction: 'LONG', market: 'swap', feePct: 0.06, atrPct: 0.6 };
test('V7.7 сопровождение: стоп сразу идёт за ценой шагами по ATR, при +0.6 стопа — безубыток с комиссией, потом 1 ATR за ценой', () => {
  const S = MG7.setup(T7, V77);
  assert.ok(Math.abs(S.atrR - 0.6) < 1e-9);
  assert.ok(S.beR > 0.12 && S.beR < 0.2, 'безубыток покрывает комиссии входа и выхода');
  const st = MG7.initState();
  MG7.step(S, st, 100.1, 99.9);
  assert.equal(st.stage, 'initial', 'сдвиг 0.1 меньше шага 0.25 ATR (0.15) — стоп не трогаем');
  MG7.step(S, st, 100.2, 99.95);
  assert.equal(st.stage, 'early'); assert.ok(Math.abs(S.priceAt(st.stopR) - 99.2) < 1e-9, 'стоп на прежнем расстоянии за лучшей ценой');
  MG7.step(S, st, 100.7, 100.3);
  assert.equal(st.stage, 'be'); assert.ok(Math.abs(S.priceAt(st.stopR) - S.bePrice) < 1e-9);
  MG7.step(S, st, 101.2, 100.6);
  assert.equal(st.tp1, true); assert.equal(st.stage, 'trail'); assert.ok(Math.abs(S.priceAt(st.stopR) - 100.6) < 1e-9, '1 ATR (0.6) за лучшей ценой 101.2');
  const stopBefore = st.stopR;
  MG7.step(S, st, 101.25, 101.0);
  assert.equal(st.stopR, stopBefore, 'сдвиг 0.05 меньше шага — стоп стоит');
  assert.equal(MG7.step(S, st, 101.1, 100.5), true);
  assert.equal(st.exitReason, 'trail');
  const r = MG7.resultR(S, st);
  assert.ok(r > 0.5 && r < 0.9, String(r));   // половина на TP1 (+0.88) и половина по стопу 100.6 (+0.48)
  assert.ok(MG7.describe(T7, V77).text.includes('безубыток с комиссией'));
});

test('V7.7 сопровождение: стоп двигается только в лучшую сторону; минус меньше, если цена сначала шла в плюс', () => {
  const S = MG7.setup(T7, V77);
  const st = MG7.initState();
  MG7.step(S, st, 100.45, 99.9);
  const s1 = st.stopR;
  MG7.step(S, st, 100.2, 99.7);
  assert.equal(st.stopR, s1, 'откат не опускает стоп');
  assert.equal(MG7.step(S, st, 100, 99.4), true);
  assert.equal(st.exitReason, 'early');
  assert.ok(MG7.resultR(S, st) > -1, 'минус меньше полного стопа');
});

test('V7.7 журнал: сделка, которая не дошла до TP1, закрывается в безубыток с комиссией; результат и стоп в записи и CSV', () => {
  const e = J.normalizeSignal({ exchange: 'okx', market: 'swap', symbol: 'A/USDT:USDT', direction: 'LONG', verdict: 'ENTER', score: 70, entry: 100, entryType: 'MARKET', stopLoss: 99, takeProfits: [101, 102, 103], rr: [1, 2, 3], atrPct: 0.6 }, 'scanner', NOW);
  const bars = [[NOW + 60e3, 100, 100.7, 99.9, 100.6, 1], [NOW + 60e3 + M5, 100.6, 100.65, 99.5, 99.6, 1], [NOW + 60e3 + 2 * M5, 99.6, 99.7, 98.9, 99, 1]];
  const r = J.evaluateEntry(e, bars, { now: NOW + 60e3 + 4 * M5, manage: { ...MG7.DEFAULTS, ...V77 }, feePct: 0.06 });
  assert.equal(r.status, 'loss', 'без сопровождения — стоп');
  assert.equal(r.managedExit, 'be');
  assert.ok(r.resultRManaged > 0 && r.resultRManaged < 0.1, String(r.resultRManaged));
  Object.assign(e, r);
  const row = J.toCsv([e]).split('\n');
  const head = row[0].trim().split(','), vals = row[1].trim().split(',');
  assert.equal(vals[head.indexOf('managed_exit')], 'be');
  assert.ok(Number(vals[head.indexOf('result_usdt_managed')]) > 0);
  const off = J.evaluateEntry(e, bars, { now: NOW + 60e3 + 4 * M5, manage: { enabled: false }, feePct: 0.06 });
  assert.equal(off.resultRManaged, null);
});

test('V7.7 закрепление: стоп на карточке подтягивается, переход в безубыток пишется в лог', () => {
  let now = NOW;
  const logs = [];
  const lock = new SignalLock({ now: () => now, confirmMs: 0, fillHours: 1, requireWall: false, log: m => logs.push(m), manage: { enabled: true, ...V77 } });
  const p = { ...plan0(), entry: { ...plan0().entry, type: 'MARKET', price: 100 }, stopLoss: 99, takeProfits: [{ price: 101, r: 1 }, { price: 102, r: 2 }, { price: 103, r: 3 }], price: 100, feePct: 0.06, metrics: { ...plan0().metrics, atrPct: 0.6 } };
  lock.apply('k', p, { now });
  now += 3 * M5;
  const bars = [[NOW + 60e3, 100, 100.7, 99.9, 100.6, 1], [NOW + 60e3 + M5, 100.6, 100.65, 100.3, 100.4, 1]];
  const v = lock.apply('k', { ...p, price: 100.4 }, { now, candles: bars });
  assert.equal(v.lock.phase, 'locked');
  assert.ok(v.stopLoss > 100, `стоп в безубытке с комиссией: ${v.stopLoss}`);
  assert.equal(v.lock.manage.stage, 'be');
  assert.ok(v.actions.some(a => a.includes('безубыток с комиссией')));
  assert.ok(logs.some(m => m.includes('перенести на')), logs.join(' | '));
  now += M5;
  const end = lock.apply('k', { ...p, price: 100.05 }, { now, candles: bars });
  assert.equal(end.lock.phase, 'cooldown');
  assert.equal(end.lock.outcome, 'breakeven');
});

test('V7.7 проверка журнала: стоповые сделки с переносом стопа — по mfe, плюсовые — только оценка', () => {
  const base = { market: 'swap', verdict: 'ENTER', seen_count: 3, exchanges_agree: 2, lock_id: 'l', ext_atr: 0.2, run15_atr: 0.2, imbalance_pct: 30, volume_ratio: 2, risk_pct: 0.8, fee_share_pct: 25, atr5_pct: 0.27, rr1: 1, direction: 'LONG' };
  const rows = [
    { ...base, id: 'a', symbol: 'BTC/USDT:USDT', created_at: '2026-12-28T07:00:00Z', status: 'loss', result_r: -1.25, mfe_r: 0.78, outcome_at: '2026-12-28T08:00:00Z' },
    { ...base, id: 'b', symbol: 'SOL/USDT:USDT', created_at: '2026-12-28T07:10:00Z', status: 'loss', result_r: -1.25, mfe_r: 0, outcome_at: '2026-12-28T08:00:00Z' },
    { ...base, id: 'c', symbol: 'XRP/USDT:USDT', created_at: '2026-12-28T07:20:00Z', status: 'win', result_r: 0.75, mfe_r: 1.6, outcome_at: '2026-12-28T08:00:00Z' }
  ];
  const r = R.replayJournal(rows, { money: { amountUsd: 100, maxLeverage: 10, minTrades: 20 }, manage: { enabled: true, ...V77 } });
  assert.equal(r.managed.losses.n, 2);
  assert.equal(r.managed.losses.improved, 1, 'BTC дошла до +0.78 — стоп уже был выше безубытка');
  assert.ok(r.managed.losses.managedUsd > r.managed.losses.fixedUsd);
  assert.equal(r.managed.detail.find(d => d.id === 'c').exact, false);
  assert.ok(R.formatReport(r).includes('только оценка'));
  assert.equal(R.replayJournal(rows, { manage: { enabled: false } }).managed, null);
});

// ---------- V7.8: безубыток только на TP1 (по умолчанию) ----------
test('V7.8 сопровождение по умолчанию: до TP1 стоп на месте, на TP1 половина и безубыток с комиссией, потом 1 ATR за ценой', () => {
  const S = MG7.setup(T7);
  assert.equal(S.pr.beAtTp1, true); assert.equal(S.pr.earlyTrail, false);
  const st = MG7.initState();
  MG7.step(S, st, 100.9, 99.9);
  assert.equal(st.stage, 'initial'); assert.equal(st.stopR, -1, 'цена прошла +0.9 стопа, но до TP1 стоп не двигается');
  MG7.step(S, st, 101.05, 100.5);
  assert.equal(st.tp1, true);
  assert.ok(S.priceAt(st.stopR) >= S.bePrice - 1e-9, 'после TP1 стоп не ниже безубытка с комиссией');
  assert.ok(Math.abs(S.priceAt(st.stopR) - 100.45) < 1e-9, '1 ATR (0.6) за лучшей ценой 101.05, выше безубытка');
  MG7.step(S, st, 101.6, 101.2);
  assert.equal(st.stage, 'trail'); assert.ok(Math.abs(S.priceAt(st.stopR) - 101.0) < 1e-9);
  assert.equal(MG7.step(S, st, 101.3, 100.9), true);
  assert.equal(st.exitReason, 'trail');
  const r = MG7.resultR(S, st);
  assert.ok(r > 0.8 && r < 0.95, String(r));   // половина на TP1 (+0.88) и половина по стопу 101.0 (+0.88)
  const d = MG7.describe(T7);
  assert.ok(d.text.startsWith('До TP1 стоп стоит на месте.') && d.text.includes('безубыток с комиссией'), d.text);
});

test('V7.8 откат до TP1 закрывает сделку по начальному стопу (как без сопровождения); настройки возвращают режим V7.7', () => {
  const e = J.normalizeSignal({ exchange: 'okx', market: 'swap', symbol: 'A/USDT:USDT', direction: 'LONG', verdict: 'ENTER', score: 70, entry: 100, entryType: 'MARKET', stopLoss: 99, takeProfits: [101, 102, 103], rr: [1, 2, 3], atrPct: 0.6 }, 'scanner', NOW);
  const bars = [[NOW + 60e3, 100, 100.7, 99.9, 100.6, 1], [NOW + 60e3 + M5, 100.6, 100.65, 99.5, 99.6, 1], [NOW + 60e3 + 2 * M5, 99.6, 99.7, 98.9, 99, 1]];
  const r = J.evaluateEntry(e, bars, { now: NOW + 60e3 + 4 * M5, manage: MG7.DEFAULTS, feePct: 0.06 });
  assert.equal(r.managedExit, 'stop');
  assert.equal(r.resultRManaged, r.resultR, 'без TP1 результат тот же, что без переноса стопа');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'settings-')), 'data', 'settings.json');
  const s = new Settings({ file });
  s.update({ beAtTp1: 0, earlyTrail: 1 });
  const m = new Settings({ file }).manage();
  assert.equal(m.beAtTp1, false); assert.equal(m.earlyTrail, true);
  assert.equal(J.evaluateEntry(e, bars, { now: NOW + 60e3 + 4 * M5, manage: m, feePct: 0.06 }).managedExit, 'be');
  assert.throws(() => s.update({ beAtTp1: 2 }));
});

test('V7.8 закрепление: до TP1 карточка пишет, что стоп стоит на месте до TP1', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now, confirmMs: 0, fillHours: 1, requireWall: false, manage: { enabled: true } });
  const p = { ...plan0(), entry: { ...plan0().entry, type: 'MARKET', price: 100 }, stopLoss: 99, takeProfits: [{ price: 101, r: 1 }, { price: 102, r: 2 }, { price: 103, r: 3 }], price: 100, feePct: 0.06, metrics: { ...plan0().metrics, atrPct: 0.6 } };
  lock.apply('k', p, { now });
  now += 2 * M5;
  const bars = [[NOW + 60e3, 100, 100.7, 99.9, 100.6, 1]];
  const v = lock.apply('k', { ...p, price: 100.6 }, { now, candles: bars });
  assert.equal(v.stopLoss, 99, 'стоп на месте');
  assert.equal(v.lock.manage.stage, 'initial');
  assert.ok(v.lock.manage.next.includes('до TP1'), v.lock.manage.next);
});

test('V7.8 пары: по умолчанию 15 пар на биржу и рынок, в настройках можно до 25', async () => {
  const sc = new Scanner();
  sc.whaleTracker.stop();
  assert.equal(sc.config.topSymbolsPerExchange, 15);
  sc.updateConfig({ topSymbolsPerExchange: 25 }); assert.equal(sc.config.topSymbolsPerExchange, 25);
  sc.updateConfig({ topSymbolsPerExchange: 40 }); assert.equal(sc.config.topSymbolsPerExchange, 25);
  await sc.stop();
});

test('V7.8 быстрее вход: скан раз в 45 с, условия и стена держатся 15 с, всё меняется в настройках', async () => {
  const sc = new Scanner();
  sc.whaleTracker.stop();
  assert.equal(sc.config.scanIntervalSeconds, 45);
  assert.equal(sc.config.confirmSeconds, 15); assert.equal(sc.lock.opts.confirmMs, 15000);
  assert.equal(sc.config.wallConfirmSeconds, 15); assert.equal(sc.lock.opts.wallConfirmMs, 15000);
  assert.equal(sc.lock.opts.wallMinSeen, 2, 'стена всё равно должна быть видна на двух сканах подряд');
  sc.updateConfig({ scanIntervalSeconds: 30, confirmSeconds: 20, running: false });
  assert.equal(sc.config.scanIntervalSeconds, 30); assert.equal(sc.lock.opts.confirmMs, 20000);
  sc.updateConfig({ scanIntervalSeconds: 10, confirmSeconds: 1, running: false });
  assert.equal(sc.config.scanIntervalSeconds, 30, 'не чаще раза в 30 с'); assert.equal(sc.config.confirmSeconds, 5);
  await sc.stop();
});

test('V7.8 подтверждение 15 с: на следующем скане через 45 с сигнал закрепляется, всплеск на один скан — нет', () => {
  let now = NOW;
  const lock = new SignalLock({ now: () => now, requireWall: false });
  const p = plan0();
  assert.equal(lock.apply('k', p, { now }).verdict, 'WAIT');
  now += 10e3;
  assert.equal(lock.apply('k', p, { now }).verdict, 'WAIT', '10 с меньше 15 с');
  now += 35e3;
  assert.equal(lock.apply('k', p, { now }).lock.phase, 'locked');
});
