'use strict';
// Тесты исправлений V5 и вкладки «Изменение BTC». Все данные синтетические, сеть не нужна.
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/analysis');
const P = require('../src/planner');
const B = require('../src/btcbeta');
const { WhaleTracker } = require('../src/whales');
const { Scanner } = require('../src/scanner');

// ---------- общие генераторы ----------
const NOW = Date.UTC(2026, 0, 1, 12, 7, 0);
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
function series(returns, start, tfMs, endTs = NOW - tfMs) {
  // свечи по готовым лог-доходностям; последняя свеча закрыта
  const out = [];
  let p = start;
  const t0 = endTs - returns.length * tfMs;
  out.push([t0, p, p, p, p, 100]);
  returns.forEach((r, i) => { const o = p; p = p * Math.exp(r); out.push([t0 + (i + 1) * tfMs, o, Math.max(o, p), Math.min(o, p), p, 100]); });
  return out;
}
function candles(tfMs, count, start, drift, noise = 0.15, lastVolMult = 1) {
  const out = [];
  let price = start;
  const firstTs = NOW - (count + 1) * tfMs;
  for (let i = 0; i < count; i++) {
    const open = price; price = open + drift + Math.sin(i * 1.3) * noise;
    out.push([firstTs + i * tfMs, open, Math.max(open, price) + noise, Math.min(open, price) - noise, price, i === count - 1 ? 100 * lastVolMult : 100]);
  }
  return out;
}
function bookAround(mid, { bidMult = 1, askMult = 1, tick = 0.01, levels = 50, size = 100 } = {}) {
  const bids = [], asks = [];
  for (let i = 0; i < levels; i++) {
    bids.push([Number((mid - tick / 2 - i * tick).toFixed(4)), size * bidMult]);
    asks.push([Number((mid + tick / 2 + i * tick).toFixed(4)), size * askMult]);
  }
  return { bids, asks };
}
function planData(overrides = {}) {
  const c5 = candles(300e3, 120, 100, 0.08, 0.1, 2.2);
  const last = c5[c5.length - 1][4];
  const tr = [];
  for (let i = 0; i < 20; i++) {
    tr.push({ price: last, amount: 30, cost: 3000, side: 'buy', timestamp: NOW - 40000 + i * 2000 });
    tr.push({ price: last, amount: 10, cost: 1000, side: 'sell', timestamp: NOW - 39000 + i * 2000 });
  }
  return {
    exchange: 'bybit', market: 'swap', symbol: 'TEST/USDT:USDT', now: NOW,
    book: bookAround(last, { bidMult: 3 }), c5, c15: candles(900e3, 100, 90, 0.2, 0.2), c1h: candles(3600e3, 100, 60, 0.4, 0.3),
    trades: tr, funding: 0.0001, fundingInterval: '8h', errors: [], marketInfo: { contractSize: 1 }, ...overrides
  };
}

// ---------- 1. Стакан фьючерсов в контрактах ----------
test('normalizeBook: объём контрактов переводится в монеты (OKX 0.01 BTC за контракт)', () => {
  const info = { swap: true, contract: true, linear: true, contractSize: 0.01 };
  const raw = { bids: [[100000, 500]], asks: [[100001, 200]] };          // 500 контрактов = 5 BTC
  const b = A.normalizeBook(raw, info);
  assert.equal(b.bids[0][1], 5);
  assert.equal(b.asks[0][1], 2);
  assert.equal(b.contractSize, 0.01);
  // USD-объём уровня теперь ≈ 500 000, а не 50 000 000
  assert.ok(Math.abs(b.bids[0][0] * b.bids[0][1] - 500000) < 1);
  // спот и контракты с contractSize = 1 не меняются
  assert.equal(A.normalizeBook(raw, { spot: true }), raw);
  assert.equal(A.normalizeBook(raw, { swap: true, contract: true, linear: true, contractSize: 1 }), raw);
});

// ---------- 2. Допустимая глубина стакана ----------
test('bookLimitFor: KuCoin 100, HTX spot 150, Bitget futures 50', () => {
  assert.equal(A.bookLimitFor('kucoin', 'spot'), 100);
  assert.equal(A.bookLimitFor('kucoinfutures', 'swap'), 100);
  assert.equal(A.bookLimitFor('htx', 'spot'), 150);
  assert.equal(A.bookLimitFor('bitget', 'swap'), 50);
  assert.equal(A.bookLimitFor('unknown', 'spot'), 50);
});

test('fetchBook: KuCoin больше не падает (V4 передавал limit=50), объём нормализуется', async () => {
  const calls = [];
  const kucoin = {
    id: 'kucoinfutures',
    markets: { 'XBT/USDT:USDT': { swap: true, contract: true, linear: true, contractSize: 0.001 } },
    fetchOrderBook: async (s, limit) => {
      calls.push(limit);
      if (limit !== 20 && limit !== 100 && limit !== undefined) throw new Error('limit argument must be 20 or 100');
      return { bids: [[100000, 1000]], asks: [[100001, 1000]] };
    }
  };
  const b = await P.fetchBook(kucoin, 'XBT/USDT:USDT', 'swap');
  assert.deepEqual(calls, [100]);
  assert.equal(b.bids[0][1], 1);                                         // 1000 контрактов × 0.001 = 1 BTC
  // V4-поведение для сравнения: лимит 50 бросает ошибку
  await assert.rejects(() => kucoin.fetchOrderBook('XBT/USDT:USDT', 50));
});

test('fetchBook: если биржа отвергла лимит — повтор без лимита', async () => {
  const calls = [];
  const ex = { id: 'mexc', markets: {}, fetchOrderBook: async (s, limit) => { calls.push(limit); if (limit) throw new Error('bad limit'); return { bids: [[1, 1]], asks: [[2, 1]] }; } };
  const b = await P.fetchBook(ex, 'A/USDT', 'spot');
  assert.deepEqual(calls, [100, undefined]);
  assert.equal(b.bids.length, 1);
});

// ---------- 3. Шаг цены из спецификации рынка ----------
test('marketTick: TICK_SIZE и DECIMAL_PLACES', () => {
  assert.equal(P.marketTick({ precisionMode: 4 }, { precision: { price: 0.01 } }), 0.01);
  assert.equal(P.marketTick({ precisionMode: 2 }, { precision: { price: 3 } }), 0.001);
  assert.equal(P.marketTick({}, {}), 0);
});

test('buildPlan берёт шаг цены из спецификации, а не из стакана с пропусками', () => {
  const d = planData();
  // стакан с шагом 0.05 между уровнями, но реальный tick 0.01
  d.book = bookAround(d.c5[d.c5.length - 1][4], { bidMult: 3, tick: 0.05 });
  d.marketInfo = { contractSize: 1, tick: 0.01 };
  const plan = P.buildPlan(d);
  assert.equal(plan.tick, 0.01);
});

// ---------- 4. Funding в 8-часовом эквиваленте ----------
test('fundingPer8h: 0.03% за час = 0.24% за 8 часов', () => {
  assert.ok(Math.abs(A.fundingPer8h(0.0003, '1h') - 0.0024) < 1e-12);
  assert.ok(Math.abs(A.fundingPer8h(0.0003, '4h') - 0.0006) < 1e-12);
  assert.equal(A.fundingPer8h(0.0003, '8h'), 0.0003);
  assert.equal(A.fundingPer8h(0.0003, null), 0.0003);
  assert.equal(A.fundingPer8h(NaN, '1h'), null);
});

test('buildPlan: часовой funding учитывается как 8-часовой (штраф и предупреждение)', () => {
  const base = P.buildPlan(planData({ funding: 0.0001, fundingInterval: '1h' }));   // = 0.08% за 8 ч
  const ref = P.buildPlan(planData({ funding: 0.0001, fundingInterval: '8h' }));
  assert.equal(base.metrics.fundingPct, 0.08);
  assert.ok(base.scores.LONG < ref.scores.LONG, `${base.scores.LONG} vs ${ref.scores.LONG}`);
  assert.ok(base.cautions.some(c => c.includes('Funding')));
});

// ---------- 5. Комиссии в размере позиции ----------
test('applyRisk: убыток по стопу вместе с комиссиями равен выбранному риску', () => {
  const plan = { ok: true, market: 'swap', entry: { price: 100 }, stopLoss: 99, stopDistPct: 1, takeProfits: [{ price: 101, r: 1 }, { price: 102, r: 2 }, { price: 103, r: 3 }], marketInfo: { contractSize: 1 } };
  const r = P.applyRisk(plan, { deposit: 10000, riskPct: 1, maxLeverage: 20, feePct: 0.06 });
  const s = r.sizing;
  const lossAtStop = s.qty * 1 + s.qty * 0.0006 * (100 + 99);
  assert.ok(Math.abs(lossAtStop - 100) < 0.05, `loss=${lossAtStop}`);
  assert.ok(s.netR[0] < 1 && s.netR[0] > 0.7, `netR=${s.netR}`);           // 1R до комиссий ≈ 0.78R после
  assert.ok(s.profits[0] < s.qty * 1);
  const noFee = P.applyRisk(plan, { deposit: 10000, riskPct: 1, maxLeverage: 20, feePct: 0 });
  assert.ok(Math.abs(noFee.sizing.qty - 100) < 0.01);
  assert.equal(noFee.sizing.netR[0], 1);
  const auto = P.applyRisk({ ...plan, market: 'spot' }, { deposit: 100000, riskPct: 1 });
  assert.equal(auto.sizing.feePct, 0.1);
});

test('V7: стоп не бывает настолько близким, чтобы комиссия съедала больше 25% риска', () => {
  for (const market of ['swap', 'spot']) {
    const plan = P.buildPlan(planData({ market, funding: market === 'swap' ? 0.0001 : null }));
    const fee = A.DEFAULT_FEE_PCT[market];
    assert.ok(plan.stopDistPct >= (2 * fee) / 0.25 - 0.02, `${market}: стоп ${plan.stopDistPct}%`);
    assert.ok(plan.feeSharePct <= 26, `${market}: комиссия ${plan.feeSharePct}% риска`);
  }
});

// ---------- 6. Окно перевеса стакана ----------
test('balancedDepth: дальние уровни за maxRange не влияют на перевес', () => {
  const bids = [], asks = [];
  for (let i = 0; i < 100; i++) { bids.push([100 - 0.01 - i * 0.01, 10]); asks.push([100 + 0.01 + i * 0.01, 10]); }
  for (let i = 60; i < 100; i++) bids[i][1] = 1000;                      // огромные bid далеко от цены
  const full = A.balancedDepth({ bids, asks });
  const near = A.balancedDepth({ bids, asks }, { maxRange: 0.3 });
  assert.ok(full.imbalance > 0.5);
  assert.ok(Math.abs(near.imbalance) < 0.05, `near=${near.imbalance}`);
  assert.ok(near.rangePct < full.rangePct);
});

// ---------- 7. Отбор пар для сканера ----------
test('isTradableBase / quoteVolumeOf: стейблкоины и плечевые токены отсеиваются', () => {
  for (const b of ['USDC', 'FDUSD', 'TUSD', 'WBTC', 'ETH3L', 'SOL5S', 'BTCUP']) assert.equal(A.isTradableBase(b), false, b);
  for (const b of ['BTC', 'ETH', 'SOL', 'JUP', '1INCH', 'L3']) assert.equal(A.isTradableBase(b), true, b);
  assert.equal(A.quoteVolumeOf({ quoteVolume: 5 }), 5);
  assert.equal(A.quoteVolumeOf({ baseVolume: 10, last: 3 }), 30);
  assert.equal(A.quoteVolumeOf({}), 0);
});

test('scanner: в топ не попадают USDC/USDT и FDUSD/USDT; биржи сканируются параллельно', async () => {
  const sc = new Scanner();
  sc.whaleTracker.stop();
  const mk = (base, extra = {}) => ({ symbol: `${base}/USDT`, base, quote: 'USDT', spot: true, active: true, ...extra });
  const markets = { 'USDC/USDT': mk('USDC'), 'FDUSD/USDT': mk('FDUSD'), 'BTC/USDT': mk('BTC'), 'ETH/USDT': mk('ETH'), 'ETH3L/USDT': mk('ETH3L'), 'NOVOL/USDT': mk('NOVOL') };
  const tickers = {
    'USDC/USDT': { quoteVolume: 9e9 }, 'FDUSD/USDT': { quoteVolume: 8e9 }, 'BTC/USDT': { quoteVolume: 5e9 },
    'ETH/USDT': { baseVolume: 1e6, last: 3000 }, 'ETH3L/USDT': { quoteVolume: 7e9 }, 'NOVOL/USDT': { quoteVolume: 10 }
  };
  let active = 0, maxActive = 0;
  const client = { markets, fetchTickers: async () => { active++; maxActive = Math.max(maxActive, active); await new Promise(r => setTimeout(r, 20)); active--; return tickers; } };
  sc.config.exchanges = ['bybit', 'okx']; sc.config.markets = ['spot']; sc.config.topSymbolsPerExchange = 3;
  sc.clients.set('bybit:spot', client); sc.clients.set('okx:spot', client);
  const analyzed = [];
  sc.analyze = async (c, ex, m, s) => { analyzed.push(`${ex}:${s}`); return { id: `${ex}:${s}`, exchange: ex, market: m, symbol: s, direction: 'LONG', score: 70, verdict: 'WAIT', bidDepth: 1, askDepth: 1 }; };
  await sc.scanNow();
  assert.deepEqual(analyzed.filter(x => x.startsWith('bybit')).map(x => x.split(':')[1]), ['BTC/USDT', 'ETH/USDT']);
  assert.equal(maxActive, 2);
  assert.equal(sc.signals.length, 2, 'V7: один сигнал на монету, а не на каждую биржу');
  assert.ok(sc.signals.every(s => s.exchangesAgree === 2));
  await sc.stop();
});

// ---------- 8. Whale Detector на фьючерсах в контрактах ----------
test('whales: порог в USDT считается по монетам, а не по контрактам', async () => {
  const sym = 'BTC/USDT:USDT';
  let contracts = 50;                                                   // 50 × 0.01 BTC × 100000 = 50 000 USDT
  const client = {
    id: 'okx', has: { fetchTrades: false },
    markets: { [sym]: { swap: true, contract: true, linear: true, contractSize: 0.01 } },
    fetchOrderBook: async () => ({ bids: [[100000, contracts], [99999.9, 1], [99999.8, 1]], asks: [[100000.1, 1], [100000.2, 1], [100000.3, 1]] })
  };
  const t = new WhaleTracker({ clients: new Map([['okx:swap', client]]), log: () => {}, minOrderUsd: 10000 });
  t.running = true;
  t.setWatchlist([{ exchange: 'okx', market: 'swap', symbol: sym }]);
  await t.tick();
  const lv = [...t.states.get(`okx:swap:${sym}`).levels.values()];
  assert.equal(lv.length, 1);
  assert.ok(Math.abs(lv[0].usd - 50000) < 1, `usd=${lv[0].usd}`);
  // В V4 тот же уровень считался как 5 000 000 USDT, а мелкие уровни (1 контракт = 1000 USDT) — как 100 000 USDT
  contracts = 0;
  await t.tick();
  assert.ok(t.events.some(e => e.type === 'ORDER_PULLED' && Math.abs(e.usd - 50000) < 1));
});

// ---------- 9. Вкладка «Изменение BTC»: статистика ----------
function pair({ n = 168, beta = 1.5, noise = 0.003, betaDown = null, lag = false } = {}) {
  const x = Array.from({ length: n }, () => rnd() * 0.02);
  const y = x.map((v, i) => {
    const src = lag ? (i > 0 ? x[i - 1] : 0) : v;
    const b = betaDown !== null && src < 0 ? betaDown : beta;
    return b * src + rnd() * noise;
  });
  return { btc: series(x, 100000, 3600e3), coin: series(y, 2, 3600e3), x, y };
}

test('btc: бета и корреляция по синтетике (монета = 1.5 × BTC + шум)', () => {
  const { btc, coin } = pair();
  const s = B.analyzeCoin(btc, coin);
  assert.ok(Math.abs(s.beta - 1.5) < 0.1, `beta=${s.beta}`);
  assert.ok(s.corr > 0.95, `corr=${s.corr}`);
  assert.equal(s.confidence, 'high');
  assert.ok(s.hitRate > 0.9);
  assert.equal(s.n, 168);
});

test('btc: независимая монета — корреляция около нуля, уверенность низкая', () => {
  const x = Array.from({ length: 168 }, () => rnd() * 0.02);
  const y = Array.from({ length: 168 }, () => rnd() * 0.02);
  const s = B.analyzeCoin(series(x, 100000, 3600e3), series(y, 5, 3600e3));
  assert.ok(Math.abs(s.corr) < 0.25, `corr=${s.corr}`);
  assert.equal(s.confidence, 'low');
});

test('btc: обратная связь даёт отрицательную бету', () => {
  const { btc, coin } = pair({ beta: -0.8 });
  const s = B.analyzeCoin(btc, coin);
  assert.ok(s.beta < -0.7 && s.corr < -0.9);
  assert.ok(B.expectedMove(s, 2).pct < 0);
});

test('btc: асимметрия — растёт как BTC, падает вдвое сильнее', () => {
  const { btc, coin } = pair({ beta: 1, betaDown: 2, noise: 0.001 });
  const s = B.analyzeCoin(btc, coin);
  assert.ok(Math.abs(s.betaUp - 1) < 0.1, `up=${s.betaUp}`);
  assert.ok(Math.abs(s.betaDown - 2) < 0.15, `down=${s.betaDown}`);
  const up = B.expectedMove(s, 3), down = B.expectedMove(s, -3);
  assert.ok(Math.abs(up.pct - 3) < 0.4, `up=${up.pct}`);
  assert.ok(Math.abs(down.pct + 5.8) < 0.6, `down=${down.pct}`);       // −3% × 2 в лог-терминах ≈ −5.9%
});

test('btc: запаздывание на одну свечу видно по lagCorr', () => {
  const { btc, coin } = pair({ beta: 1.2, lag: true, noise: 0.002 });
  const s = B.analyzeCoin(btc, coin);
  assert.ok(s.lagCorr > 0.8, `lag=${s.lagCorr}`);
  assert.ok(Math.abs(s.corr) < 0.3);
});

test('btc: пропуски свечей у монеты — считаем только общие свечи', () => {
  const { btc, coin } = pair({ n: 120 });
  const holes = coin.filter((_, i) => i % 10 !== 5);
  const s = B.analyzeCoin(btc, holes);
  assert.ok(s.n < 119 && s.n > 90, `n=${s.n}`);                         // доходность считается между соседними свечами
  assert.ok(s.corr > 0.9);
  assert.equal(B.analyzeCoin(btc.slice(0, 20), coin.slice(0, 20)), null);  // меньше MIN_BARS — нет оценки
});

test('btc: отставание — BTC вырос за 3 свечи, монета стоит на месте', () => {
  const x = Array.from({ length: 120 }, () => rnd() * 0.02);
  const y = x.map(v => 1.5 * v + rnd() * 0.002);
  x.push(0.01, 0.01, 0.01); y.push(0, 0, 0);
  const s = B.analyzeCoin(series(x, 100000, 3600e3), series(y, 2, 3600e3));
  assert.ok(s.recent.btcPct > 2.9 && s.recent.btcPct < 3.2);
  assert.ok(s.recent.gapPct < -3.5, `gap=${s.recent.gapPct}`);         // по бете ≈ +4.6%, факт 0
});

// ---------- 10. Вкладка «Изменение BTC»: сервис с поддельной биржей ----------
function fakeExchange() {
  const x = Array.from({ length: 170 }, () => rnd() * 0.02);
  const tf = 3600e3;
  const now = NOW;
  const end = Math.floor(now / tf) * tf;                                 // последняя свеча — формирующаяся
  const mkSeries = (rets, start) => { const s = series(rets, start, tf, end); return s; };
  const data = {
    'BTC/USDT:USDT': mkSeries(x, 100000),
    'ETH/USDT:USDT': mkSeries(x.map(v => 1.2 * v + rnd() * 0.003), 3000),
    'DOGE/USDT:USDT': mkSeries(x.map(v => 2 * v + rnd() * 0.006), 0.3),
    'RAND/USDT:USDT': mkSeries(x.map(() => rnd() * 0.02), 1),
    'USDC/USDT:USDT': mkSeries(x.map(() => 0), 1)
  };
  const m = (base, extra = {}) => ({ symbol: `${base}/USDT:USDT`, base, quote: 'USDT', swap: true, contract: true, linear: true, active: true, ...extra });
  const markets = { 'BTC/USDT:USDT': m('BTC'), 'ETH/USDT:USDT': m('ETH'), 'DOGE/USDT:USDT': m('DOGE'), 'RAND/USDT:USDT': m('RAND'), 'USDC/USDT:USDT': m('USDC'), 'ETH3L/USDT:USDT': m('ETH3L') };
  const tickers = Object.fromEntries(Object.keys(markets).map((s, i) => [s, { quoteVolume: 1e9 - i * 1e6, last: data[s] ? data[s][data[s].length - 1][4] : 1, percentage: 1.5 }]));
  const client = { markets, ohlcvCalls: 0, fetchTickers: async () => tickers, fetchOHLCV: async (s, t, since, limit) => { client.ohlcvCalls++; if (!data[s]) throw new Error('no data'); return data[s].slice(-limit); } };
  return client;
}

test('btc-сервис: топ монет без BTC/стейблов/плечевых токенов, сортировка по корреляции, кэш', async () => {
  const client = fakeExchange();
  const svc = new B.BtcCorrelation({ getClient: async () => client, now: () => NOW });
  const r = await svc.compute({ exchange: 'bybit', market: 'swap', tf: '1h', top: 10 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.btc.symbol, 'BTC/USDT:USDT');
  assert.deepEqual(r.rows.map(x => x.base), ['ETH', 'DOGE', 'RAND']);
  assert.ok(Math.abs(r.rows.find(x => x.base === 'DOGE').beta - 2) < 0.2);
  assert.ok(r.rows.every(x => x.n === 168), `n=${r.rows.map(x => x.n)}`);  // формирующаяся свеча отброшена
  assert.equal(r.summary.strong, 2);
  const calls = client.ohlcvCalls;
  const again = await svc.compute({ exchange: 'bybit', market: 'swap', tf: '1h', top: 10 });
  assert.equal(again.cached, true);
  assert.equal(client.ohlcvCalls, calls);
  await svc.compute({ exchange: 'bybit', market: 'swap', tf: '1h', top: 10, force: true });
  assert.ok(client.ohlcvCalls > calls);
});

test('btc-сервис: без пары BTC — понятная ошибка', async () => {
  const svc = new B.BtcCorrelation({ getClient: async () => ({ markets: { 'ETH/USDT': { symbol: 'ETH/USDT', base: 'ETH', quote: 'USDT', spot: true } }, fetchTickers: async () => ({}) }) });
  const r = await svc.compute({ exchange: 'x', market: 'spot' });
  assert.equal(r.ok, false);
  assert.match(r.error, /BTC/);
});
