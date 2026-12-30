'use strict';
// Тесты журнала сигналов V6. Все данные синтетические, сеть не нужна.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const J = require('../src/journal');
const P = require('../src/planner');

const M5 = 5 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);          // момент сигнала
const NO_FEE = { feePct: 0 };

// сигнал в формате сканера
function sig(over = {}) {
  return {
    id: 'bybit:swap:SOL/USDT:LONG', exchange: 'bybit', market: 'swap', symbol: 'SOL/USDT', direction: 'LONG',
    score: 72, verdict: 'ENTER', entry: 100, entryType: 'MARKET', stopLoss: 98, takeProfits: [103, 105, 108], rr: [1.5, 2.5, 4],
    spreadPct: 0.01, bidDepth: 50000, askDepth: 30000, orderBookImbalance: 25, volumeRatio: 1.9, takerImbalance: 14,
    change5m: 0.2, change20bars: 1.1, timeframeAlignment: { '5m': 'UP', '15m': 'UP', '1h': 'N/A' }, earlySignal: false,
    checksPassed: 6, reasons: ['Стакан: перевес', 'Объём'], warnings: ['Стены могут быть сняты'], ...over
  };
}
function entryOf(over = {}, sigOver = {}) {
  return { ...J.normalizeSignal(sig(sigOver), 'scanner', T0), ...over };
}
// свеча через n×5m после сигнала: [ts, o, h, l, c, v]
const bar = (n, o, h, l, c) => [T0 + n * M5, o, h, l, c, 10];
const LATER = T0 + 24 * 3600e3;

test('normalizeSignal: сигнал сканера и план «Плана» дают одинаковую запись', () => {
  const a = J.normalizeSignal(sig(), 'scanner', T0);
  assert.equal(a.key, 'bybit:swap:SOL/USDT:LONG');
  assert.equal(a.status, 'open');
  assert.deepEqual(a.takeProfits, [103, 105, 108]);
  assert.equal(a.signalType, 'ENTER');
  assert.equal(a.riskPct, 2);
  assert.equal(a.features.imbalancePct, 25);
  assert.equal(a.createdAt, new Date(T0).toISOString());

  const plan = {
    ok: true, exchange: 'okx', market: 'spot', symbol: 'ETH/USDT', verdict: 'ENTER', direction: 'LONG', score: 70, checksPassed: 5, earlySignal: true,
    entry: { price: 2000, type: 'LIMIT', zone: [1995, 2005] }, stopLoss: 1980, takeProfits: [{ price: 2030, r: 1.5 }, { price: 2050, r: 2.5 }, { price: 2080, r: 4 }],
    spreadPct: 0.02, reasons: ['x'], cautions: ['y'],
    metrics: { imbalancePct: 18, volumeRatio: 1.6, takerImbalancePct: 12, change5m: 0.1, change20bars: 0.5, bidUsd: 1, askUsd: 2, fundingPct: null, trend: { '5m': 1, '15m': 1, '1h': -1 } }
  };
  const b = J.normalizeSignal(plan, 'plan', T0);
  assert.equal(b.entryType, 'LIMIT');
  assert.equal(b.status, 'pending');
  assert.equal(b.entry, 2000);
  assert.deepEqual(b.rr, [1.5, 2.5, 4]);
  assert.equal(b.signalType, 'ENTER+EARLY');
  assert.equal(b.features.trend1h, 'DOWN');
  assert.equal(b.source, 'plan');
});

test('normalizeSignal: отбрасывает сигнал с неверной геометрией или без цен', () => {
  assert.equal(J.normalizeSignal(sig({ stopLoss: 101 }), 'scanner', T0), null);                // стоп LONG выше входа
  assert.equal(J.normalizeSignal(sig({ takeProfits: [99] }), 'scanner', T0), null);           // цель LONG ниже входа
  assert.equal(J.normalizeSignal(sig({ direction: null }), 'scanner', T0), null);
  assert.equal(J.normalizeSignal(sig({ entry: 0 }), 'scanner', T0), null);
  assert.ok(J.normalizeSignal(sig({ direction: 'SHORT', stopLoss: 102, takeProfits: [97, 95, 92] }), 'scanner', T0));
});

test('evaluateEntry: LONG по рынку — первой достигнута TP1 → цель, результат в R', () => {
  const e = entryOf();
  const r = J.evaluateEntry(e, [bar(1, 100, 101, 99.5, 100.8), bar(2, 100.8, 103.2, 100.5, 103)], { now: T0 + 3 * M5 + 1, ...NO_FEE });
  assert.equal(r.status, 'win');
  assert.equal(r.resultR, 1.5);
  assert.equal(r.maxTp, 1);
  assert.equal(r.closed, false, 'после TP1 позиция по плану ещё ведётся до TP3/безубытка');
  assert.equal(r.outcomeAt, new Date(T0 + 2 * M5).toISOString());
});

test('evaluateEntry: комиссии уменьшают результат', () => {
  const e = entryOf();
  const r = J.evaluateEntry(e, [bar(1, 100, 103.5, 99.9, 103)], { now: LATER, feePct: 0.06 });
  // комиссия = 0.0006 × (100 + 103) / 2 = 0.0609R
  assert.equal(r.resultR, Number((1.5 - 0.0609).toFixed(4)));
  const l = J.evaluateEntry(e, [bar(1, 100, 100.2, 97.5, 98)], { now: LATER, feePct: 0.06 });
  assert.equal(l.status, 'loss');
  assert.equal(l.resultR, Number((-1 - 0.0006 * 198 / 2).toFixed(4)));
});

test('evaluateEntry: SHORT — стоп раньше цели → стоп', () => {
  const e = entryOf({}, { direction: 'SHORT', stopLoss: 102, takeProfits: [97, 95, 92], rr: [1.5, 2.5, 4] });
  const r = J.evaluateEntry(e, [bar(1, 100, 101, 99, 100.5), bar(2, 100.5, 102.3, 100, 102), bar(3, 102, 102, 96, 96.5)], { now: LATER, ...NO_FEE });
  assert.equal(r.status, 'loss');
  assert.equal(r.resultR, -1);
  assert.equal(r.closed, true);
  assert.equal(r.resultRScaled, -1);
});

test('evaluateEntry: стоп и цель в одной свече — консервативно стоп, флаг ambiguous', () => {
  const r = J.evaluateEntry(entryOf(), [bar(1, 100, 104, 97, 101)], { now: LATER, ...NO_FEE });
  assert.equal(r.status, 'loss');
  assert.equal(r.ambiguous, true);
});

test('evaluateEntry: свечи до сигнала и незакрытая свеча не учитываются', () => {
  const e = entryOf();
  const before = [T0 - M5, 100, 104, 97, 100, 10];                       // и цель, и стоп — но ДО сигнала
  const forming = bar(1, 100, 104, 99.9, 103);                           // ещё не закрылась при now
  const r = J.evaluateEntry(e, [before, forming], { now: T0 + M5 + 60e3, ...NO_FEE });
  assert.equal(r.status, 'open');
  assert.equal(r.barsChecked, 0);
});

test('evaluateEntry: время вышло — результат по последнему закрытию', () => {
  const bars = [];
  for (let i = 1; i <= 160; i++) bars.push(bar(i, 100.5, 101, 99.5, 101));
  const r = J.evaluateEntry(entryOf(), bars, { now: T0 + 14 * 3600e3, horizonHours: 12, ...NO_FEE });
  assert.equal(r.status, 'expired');
  assert.equal(r.resultR, 0.5);
  assert.equal(r.closed, true);
  assert.equal(r.closedAt, new Date(T0 + 12 * 3600e3).toISOString());
  assert.equal(r.mfeR, 0.5);
  assert.equal(r.maeR, -0.25);
});

test('evaluateEntry: сценарий плана — TP1, затем безубыток; и TP3 целиком', () => {
  // TP1, потом возврат ко входу → 1/3 × 1.5R + 2/3 × 0
  const a = J.evaluateEntry(entryOf(), [bar(1, 100, 103.1, 99.8, 102), bar(2, 102, 102.2, 99.9, 100.2)], { now: LATER, ...NO_FEE });
  assert.equal(a.status, 'win');
  assert.equal(a.resultR, 1.5);
  assert.equal(a.closed, true);
  assert.equal(a.resultRScaled, 0.5);
  // все три цели → (1.5 + 2.5 + 4) / 3
  const b = J.evaluateEntry(entryOf(), [bar(1, 100, 103.1, 99.8, 103), bar(2, 103, 108.5, 102.5, 108)], { now: LATER, ...NO_FEE });
  assert.equal(b.maxTp, 3);
  assert.equal(b.closed, true);
  assert.equal(b.resultRScaled, Number((8 / 3).toFixed(4)));
});

test('evaluateEntry: лимитный вход — не исполнен, ушла без входа, исполнен', () => {
  const lim = entryOf({ entryType: 'LIMIT', entry: 99.5, stopLoss: 98, takeProfits: [101.75, 103, 105] });
  // цена не дошла до 99.5 за 2 часа
  const flat = []; for (let i = 1; i <= 30; i++) flat.push(bar(i, 100, 100.4, 99.8, 100.1));
  assert.equal(J.evaluateEntry(lim, flat, { now: T0 + 3 * 3600e3, fillHours: 2, ...NO_FEE }).status, 'not_filled');
  assert.equal(J.evaluateEntry(lim, flat.slice(0, 5), { now: T0 + 6 * M5 + 1, fillHours: 2, ...NO_FEE }).status, 'pending');
  // ушла вверх на 1R (99.5 + 1.5 = 101) без касания входа
  assert.equal(J.evaluateEntry(lim, [bar(1, 100, 101.2, 99.8, 101)], { now: LATER, ...NO_FEE }).status, 'missed');
  // исполнилась, в той же свече задела TP1 (не засчитываем), затем TP1 в следующей
  const r = J.evaluateEntry(lim, [bar(1, 100, 101.8, 99.4, 100), bar(2, 100, 101.9, 99.7, 101.8)], { now: LATER, ...NO_FEE });
  assert.equal(r.status, 'win');
  assert.equal(r.filledAt, new Date(T0 + M5).toISOString());
  assert.equal(r.outcomeAt, new Date(T0 + 2 * M5).toISOString());
  // исполнилась и в той же свече выбила стоп → стоп
  assert.equal(J.evaluateEntry(lim, [bar(1, 100, 100.2, 97.9, 98.5)], { now: LATER, ...NO_FEE }).status, 'loss');
});

test('computeStats: точность, средний R, разбивка по биржам и направлениям', () => {
  const mk = (exchange, direction, status, resultR, score = 70) => ({ exchange, market: 'swap', direction, status, resultR, score, signalType: 'ENTER', source: 'scanner', closed: true, resultRScaled: resultR });
  const list = [
    mk('bybit', 'LONG', 'win', 1.5), mk('bybit', 'LONG', 'win', 1.4), mk('bybit', 'SHORT', 'loss', -1.05),
    mk('okx', 'LONG', 'loss', -1), mk('okx', 'SHORT', 'expired', 0.3, 82), mk('okx', 'LONG', 'not_filled', null), { ...mk('okx', 'LONG', 'open', null), closed: false }
  ];
  const s = J.computeStats(list);
  assert.equal(s.total.signals, 7);
  assert.equal(s.total.win, 2);
  assert.equal(s.total.loss, 2);
  assert.equal(s.total.winRate, 50);
  assert.equal(s.total.entered, 5);
  assert.equal(s.total.avgR, Number(((1.5 + 1.4 - 1.05 - 1 + 0.3) / 5).toFixed(3)));
  assert.equal(s.total.profitFactor, Number((3.2 / 2.05).toFixed(2)));
  assert.equal(s.total.notFilled, 1);
  assert.equal(s.total.open, 1);
  const bybit = s.by.exchange.find(r => r.key === 'bybit');
  assert.equal(bybit.winRate, 66.7);
  const short = s.by.direction.find(r => r.key === 'SHORT');
  assert.equal(short.win, 0);
  assert.ok(s.by.score.find(r => r.key === '80+'));
  assert.equal(J.computeStats([]).total.winRate, null);
});

test('filterEntries: период, биржа, тип и статус', () => {
  const now = T0 + 10 * 864e5;
  const list = [
    { createdAt: new Date(now - 3600e3).toISOString(), exchange: 'bybit', market: 'swap', direction: 'LONG', verdict: 'ENTER', source: 'scanner', status: 'win' },
    { createdAt: new Date(now - 3 * 864e5).toISOString(), exchange: 'okx', market: 'spot', direction: 'LONG', verdict: 'WAIT', source: 'scanner', status: 'open' },
    { createdAt: new Date(now - 20 * 864e5).toISOString(), exchange: 'bybit', market: 'swap', direction: 'SHORT', verdict: 'ENTER', source: 'plan', status: 'loss' }
  ];
  assert.equal(J.filterEntries(list, { now, period: '24h' }).length, 1);
  assert.equal(J.filterEntries(list, { now, period: '7d' }).length, 2);
  assert.equal(J.filterEntries(list, { now, period: 'all', exchange: 'bybit' }).length, 2);
  assert.equal(J.filterEntries(list, { now, verdict: 'ENTER', status: 'final' }).length, 2);
  assert.equal(J.filterEntries(list, { now, status: 'active' }).length, 1);
  assert.equal(J.filterEntries(list, { now, source: 'plan' }).length, 1);
});

test('toCsv: формат для анализа и для русского Excel', () => {
  const e = { ...entryOf(), status: 'win', resultR: 1.4391, reasons: ['Стакан; перевес "сильный"', 'Объём'] };
  const csv = J.toCsv([e]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 2);
  const head = lines[0].split(',');
  assert.equal(head.length, J.CSV_COLUMNS.length + 12);           // V7: + amount_usdt, leverage, move_pct, result_pct, result_usdt, result_usdt_scaled; V7.6: + bot_leverage_reason; V7.7: + 5 колонок сопровождения
  assert.ok(head.includes('result_r') && head.includes('imbalance_pct') && head.includes('win'));
  assert.match(lines[1], /,1\.4391,/);
  assert.match(lines[1], /"Стакан; перевес ""сильный"" \| Объём",SOL,/);
  assert.ok(head.includes('ext_atr') && head.includes('fee_share_pct') && head.includes('coin'), 'V7: новые колонки в конце');
  const xl = J.toCsv([e], { sep: ';', decimalComma: true });
  assert.ok(xl.split('\r\n')[0].includes(';created_at;'));
  assert.match(xl, /;1,4391;/);
  assert.match(xl, /"Стакан; перевес ""сильный"" \| Объём"/);
});

test('fetchCandlesSince: листает страницы и не зацикливается, если биржа игнорирует since', async () => {
  const all = []; for (let i = 0; i < 450; i++) all.push([T0 + i * M5, 1, 1, 1, 1, 1]);
  const calls = [];
  const paged = { fetchOHLCV: async (s, tf, since, limit) => { calls.push(since); return all.filter(c => c[0] >= since).slice(0, limit); } };
  const got = await J.fetchCandlesSince(paged, 'X', T0, T0 + 450 * M5);
  assert.equal(got.length, 450);
  assert.equal(calls.length, 3);
  const stubborn = { fetchOHLCV: async () => all.slice(-100) };                     // всегда последние 100
  const got2 = await J.fetchCandlesSince(stubborn, 'X', T0, T0 + 450 * M5);
  assert.equal(got2.length, 100);
});

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
  return path.join(dir, 'data', 'signal-journal.json');
}

test('SignalJournal: повтор сигнала не дублируется, журнал переживает перезапуск', () => {
  const file = tmpFile();
  let now = T0;
  const j = new J.SignalJournal({ file, now: () => now });
  assert.equal(j.recordMany([sig(), sig({ verdict: 'WAIT', symbol: 'ETH/USDT' })]).length, 2);
  now += 5 * 60e3;
  assert.equal(j.recordMany([sig({ score: 80 })]).length, 0, 'тот же сигнал, пока прошлый не завершён');
  const e = j.entries.find(x => x.symbol === 'SOL/USDT');
  assert.equal(e.seenCount, 2);
  assert.equal(e.maxScore, 80);
  assert.equal(j.recordMany([sig({ direction: 'SHORT', stopLoss: 102, takeProfits: [97, 95, 92] })]).length, 1, 'другое направление — новая запись');
  j.saveNow();
  const j2 = new J.SignalJournal({ file, now: () => now });
  assert.equal(j2.entries.length, 3);
  // после завершения тот же сигнал записывается заново
  j2.entries.find(x => x.key === 'bybit:swap:SOL/USDT:LONG').status = 'win';
  assert.equal(j2.recordMany([sig()]).length, 1);
  j.stop(); j2.stop();
});

test('SignalJournal: повреждённый файл не роняет программу и сохраняется отдельно', () => {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ сломано');
  const logs = [];
  const j = new J.SignalJournal({ file, log: (m) => logs.push(m) });
  assert.equal(j.entries.length, 0);
  assert.ok(logs.some(m => m.includes('broken')));
  assert.ok(fs.readdirSync(path.dirname(file)).some(f => f.includes('.broken-')));
});

test('SignalJournal: checkOutcomes грузит свечи один раз на пару и ставит исходы', async () => {
  const file = tmpFile();
  let now = T0;
  const fetches = [];
  const candles = [bar(1, 100, 101, 99.5, 100.5), bar(2, 100.5, 103.3, 100.2, 103)];
  const client = { fetchOHLCV: async (symbol, tf, since) => { fetches.push({ symbol, tf, since }); return candles.filter(c => c[0] >= since); } };
  const logs = [];
  const j = new J.SignalJournal({ file, now: () => now, getClient: async () => client, log: m => logs.push(m) });
  j.recordMany([sig()]);
  now = T0 + M5;
  j.recordMany([sig({ direction: 'SHORT', stopLoss: 102, takeProfits: [97, 95, 92] })]);
  now = T0 + 4 * M5;
  const res = await j.checkOutcomes();
  assert.equal(res.checked, 2);
  assert.equal(fetches.length, 1, 'одна загрузка свечей на пару');
  assert.equal(fetches[0].tf, '5m');
  assert.equal(fetches[0].since, T0);
  const long = j.entries.find(e => e.direction === 'LONG');
  const short = j.entries.find(e => e.direction === 'SHORT');
  assert.equal(long.status, 'win');
  assert.equal(short.status, 'loss');                      // свеча 2 открыта после SHORT и задела стоп 102
  assert.ok(logs.some(m => m.includes('цель')));
  const q = j.query({ period: 'all' });
  assert.equal(q.stats.total.win, 1);
  assert.equal(q.entries[0].direction, 'SHORT', 'новые сверху');
  j.stop();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 2);
});

test('SignalJournal: ошибка биржи не ломает проверку остальных пар', async () => {
  let now = T0;
  const j = new J.SignalJournal({
    file: tmpFile(), now: () => now, log: () => {},
    getClient: async ex => (ex === 'mexc' ? { fetchOHLCV: async () => { throw new Error('rate limit'); } } : { fetchOHLCV: async () => [bar(1, 100, 103.5, 99.9, 103)] })
  });
  j.recordMany([sig(), sig({ exchange: 'mexc', symbol: 'ADA/USDT' })]);
  now = T0 + 3 * M5;
  const r = await j.checkOutcomes();
  assert.equal(r.checked, 1);
  assert.equal(j.entries.find(e => e.exchange === 'bybit').status, 'win');
  assert.equal(j.entries.find(e => e.exchange === 'mexc').status, 'open');
  j.stop();
});

test('SignalJournal: лимит записей удаляет старые завершённые, но не идущие', () => {
  let now = T0;
  const j = new J.SignalJournal({ file: tmpFile(), now: () => now, maxEntries: 3 });
  j.recordMany([sig({ symbol: 'A/USDT' })]); j.entries[0].status = 'loss';
  now++; j.recordMany([sig({ symbol: 'B/USDT' })]);
  now++; j.recordMany([sig({ symbol: 'C/USDT' })]);
  now++; j.recordMany([sig({ symbol: 'D/USDT' })]);
  assert.deepEqual(j.entries.map(e => e.symbol), ['B/USDT', 'C/USDT', 'D/USDT']);
  j.stop();
});

test('План ENTER из планировщика проходит в журнал', () => {
  // минимальный план в формате buildPlan
  const plan = { ok: true, exchange: 'bybit', market: 'swap', symbol: 'BTC/USDT', verdict: 'ENTER', direction: 'SHORT', score: 70, checksPassed: 5,
    entry: { price: 50000, type: 'MARKET' }, stopLoss: 50400, takeProfits: [{ price: 49400, r: 1.5 }, { price: 49000, r: 2.5 }, { price: 48400, r: 4 }], metrics: {} };
  const e = J.normalizeSignal(plan, 'screen', T0);
  assert.equal(e.direction, 'SHORT');
  assert.equal(e.source, 'screen');
  assert.equal(typeof P.buildPlan, 'function');
});
