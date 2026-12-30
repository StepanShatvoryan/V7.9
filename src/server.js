'use strict';
require('./env');
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { Scanner, EXCHANGES } = require('./scanner');
const { ScreenObserver } = require('./screen');
const { VisionPipeline } = require('./vision');
const { Notifier } = require('./notify');
const { BtcCorrelation } = require('./btcbeta');
const { SignalJournal, toCsv } = require('./journal');
const R = require('./replay');
const { Settings } = require('./settings');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const scanner = new Scanner();
const observer = new ScreenObserver();
const vision = new VisionPipeline({ scanner, observer });
const notifier = new Notifier((m, l) => scanner.log(m, l));
const settings = new Settings();
scanner.moneySettings = settings;                       // сумма сделки и макс. плечо — для денег в карточках
// V7.7: сопровождение стопа — одни параметры для сканера, «Плана»/экрана и журнала
const applyManage = () => { scanner.lock.opts.manage = settings.manage(); vision.lock.opts.manage = settings.manage(); };
applyManage();
const journal = new SignalJournal({ getMoney: () => settings.money(), getManage: () => settings.manage(), getClient: (ex, mk) => scanner.ensureClient(ex, mk), log: (m, l) => scanner.log(m, l) });
const btcCorr = new BtcCorrelation({ getClient: (ex, mk) => scanner.ensureClient(ex, mk), log: (m, l) => scanner.log(m, l) });

app.use(express.json({ limit: '12mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const riskFrom = q => ({ deposit: Number(q.deposit) || 0, riskPct: Number(q.riskPct) || 1, maxLeverage: Number(q.maxLeverage) || 5, feePct: q.feePct === undefined || q.feePct === '' ? undefined : Number(q.feePct) });

app.get('/api/status', (_req, res) => res.json(scanner.status()));
app.get('/api/signals', (_req, res) => res.json(scanner.signals));
app.get('/api/whales', (_req, res) => res.json(scanner.whaleTracker.status()));
app.get('/api/exchanges', (_req, res) => res.json(EXCHANGES));
app.get('/api/config', (_req, res) => res.json(scanner.config));
app.get('/api/diagnostics', (_req, res) => res.json(scanner.diagnostics || { pairs: 0, summary: 'Сканирование ещё не завершено.' }));
app.post('/api/config', (req, res) => {
  scanner.updateConfig(req.body || {});
  vision.lock.opts.requireWall = scanner.config.requireWall;                 // те же настройки стены для «Плана» и экрана
  vision.lock.opts.wallConfirmMs = scanner.config.wallConfirmSeconds * 1000;
  vision.lock.opts.confirmMs = scanner.config.confirmSeconds * 1000;
  res.json({ ok: true, config: scanner.config });
});
app.post('/api/scan', (_req, res) => {
  scanner.scanNow().catch(err => console.error('Scan:', err.message));
  res.json({ ok: true, message: 'Сканирование запущено' });
});

// Анализ конкретной пары без экрана: /api/plan?exchange=bybit&market=swap&symbol=BTC/USDT&deposit=1000&riskPct=1&maxLeverage=5
app.get('/api/plan', async (req, res) => {
  try {
    const r = await vision.analyzePair({ exchange: String(req.query.exchange || ''), market: String(req.query.market || 'spot'), symbol: String(req.query.symbol || ''), risk: riskFrom(req.query) });
    recordPlan(r, 'plan');
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Вкладка «Изменение BTC»: /api/btc?exchange=bybit&market=swap|spot|both&tf=1h&top=40&refresh=1
app.get('/api/btc', async (req, res) => {
  const exchange = String(req.query.exchange || 'bybit');
  if (!EXCHANGES.some(x => x.id === exchange)) return res.status(400).json({ ok: false, error: 'Неизвестная биржа.' });
  const tf = String(req.query.tf || '1h'), top = Number(req.query.top) || 40, force = req.query.refresh === '1';
  // V7.4: BTC можно брать с другой биржи и рынка (например, BTC с Bybit, монеты с MEXC)
  const btcExchange = req.query.btcExchange && EXCHANGES.some(x => x.id === req.query.btcExchange) ? String(req.query.btcExchange) : null;
  const btcMarket = req.query.btcMarket === 'spot' || req.query.btcMarket === 'swap' ? String(req.query.btcMarket) : null;
  const want = req.query.market === 'both' ? ['spot', 'swap'] : [req.query.market === 'spot' ? 'spot' : 'swap'];
  try {
    const parts = await Promise.all(want.map(market => btcCorr.compute({ exchange, market, tf, top, force, btcExchange, btcMarket }).catch(e => ({ ok: false, error: e.message, market }))));
    const ok = parts.filter(p => p.ok);
    if (!ok.length) return res.status(502).json({ ok: false, error: parts.map(p => p.error).join(' · ') });
    const main = ok.find(p => p.market === 'swap') || ok[0];
    res.json({
      ...main, market: want.length > 1 ? 'both' : main.market,
      rows: ok.flatMap(p => p.rows).sort((a, b) => b.corr - a.corr),
      summary: { coins: ok.reduce((s, p) => s + p.summary.coins, 0), strong: ok.reduce((s, p) => s + p.summary.strong, 0), failed: ok.reduce((s, p) => s + p.summary.failed, 0) },
      errors: parts.filter(p => !p.ok).map(p => `${p.market === 'spot' ? 'SPOT' : 'FUTURES'}: ${p.error}`)
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Кадр экрана: { ctx: dataURL, book: dataURL, hint: {exchange, market, symbol}, risk: {...} }. Кадры живут только в памяти.
app.post('/api/screen/frame', async (req, res) => {
  const body = req.body || {};
  if (!body.ctx && !body.book && !(body.hint && body.hint.symbol)) return res.status(400).json({ ok: false, error: 'Пустой кадр' });
  const result = await vision.handle(body);
  recordPlan(result, 'screen');
  res.json(result);
});
app.post('/api/screen/reset', (_req, res) => { vision.reset(); res.json({ ok: true }); });
app.get('/api/screen/status', (_req, res) => res.json(observer.status()));

// ---------- V6: журнал сигналов ----------
// Из «Плана» и с экрана в журнал попадают только планы с выполненными условиями входа (ENTER):
// кандидаты «ЖДАТЬ» обновляются каждые несколько секунд и засорили бы статистику.
function recordPlan(result, source) {
  const plan = result && result.plan;
  if (plan && plan.ok && plan.verdict === 'ENTER') journal.recordMany([plan], source);
}
const journalQuery = q => ({
  period: String(q.period || 'all'), exchange: String(q.exchange || 'all'), market: String(q.market || 'all'),
  direction: String(q.direction || 'all'), verdict: String(q.verdict || 'all'), source: String(q.source || 'all'), status: String(q.status || 'all'), limit: q.limit,
  hours: Number(q.hours) || 24
});
// /api/journal?period=7d&exchange=all&market=all&direction=all&verdict=ENTER&source=all&status=all&limit=300
app.get('/api/journal', (req, res) => res.json(journal.query(journalQuery(req.query))));
// Экспорт для анализа: ?excel=1 — разделитель «;» и десятичная запятая (русский Excel)
app.get('/api/journal.csv', (req, res) => {
  const q = journalQuery({ ...req.query, limit: 100000 });
  const { entries } = journal.query({ ...q, limit: 100000 });
  const excel = req.query.excel === '1';
  const csv = toCsv(entries.slice().reverse(), { ...(excel ? { sep: ';', decimalComma: true } : {}), money: settings.money() });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="signal-journal-${new Date().toISOString().slice(0, 10)}${excel ? '-excel' : ''}.csv"`);
  res.send((excel ? '\ufeff' : '') + csv);
});
app.get('/api/journal.json', (_req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="signal-journal.json"');
  res.json({ version: 1, exportedAt: new Date().toISOString(), entries: journal.entries });
});
app.post('/api/journal/check', async (_req, res) => {
  try { res.json({ ok: true, ...(await journal.checkOutcomes()) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// V7: сумма сделки (USDT) и макс. плечо — для показа плюса/минуса в USDT и % и подсказки плеча
app.get('/api/settings', (_req, res) => res.json(settings.toJSON()));
app.post('/api/settings', (req, res) => {
  try { settings.update(req.body || {}); applyManage(); res.json({ ok: true, ...settings.toJSON() }); }
  catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});
// V7: закреплённые сигналы. scope=scanner — по монете (сканер), scope=pair — пара на бирже (экран и «План»).
app.get('/api/locks', (_req, res) => res.json({ scanner: scanner.lock.list(), pair: vision.lock.list() }));
app.post('/api/lock/release', (req, res) => {
  const { scope, key } = req.body || {};
  const lock = scope === 'scanner' ? scanner.lock : scope === 'pair' ? vision.lock : null;
  if (!lock || !key) return res.status(400).json({ ok: false, error: 'Нужны scope (scanner|pair) и key.' });
  const ok = lock.release(String(key));
  if (ok) scanner.log(`Закрепление снято вручную: ${key}`);
  res.json({ ok });
});
// V7: проверка текущего журнала по правилам V7 (какие сигналы V7 не выдал бы и почему)
app.get('/api/journal/replay', (req, res) => {
  const q = journalQuery({ ...req.query, limit: 100000 });
  const { entries } = journal.query({ ...q, limit: 100000 });
  const result = R.replayJournal(entries.map(R.rowFromEntry), { money: settings.money(), manage: settings.manage() });
  res.json({ ok: true, money: settings.money(), text: R.formatReport(result), result });
});
app.post('/api/journal/clear', (req, res) => {
  if (!req.body || req.body.confirm !== 'CLEAR') return res.status(400).json({ ok: false, error: 'Нужно подтверждение.' });
  journal.clear();
  res.json({ ok: true });
});
scanner.on('signals', list => journal.recordMany(list, 'scanner'));
scanner.journalStats = q => journal.winStats(q);          // V7.3: журнал уточняет вероятность при выборе плеча
journal.on('update', info => io.emit('journal', info));

io.on('connection', socket => {
  socket.emit('status', scanner.status());
  socket.emit('signals', scanner.signals);
  socket.emit('whales', scanner.whaleTracker.events.slice(0, 80));
});

scanner.on('status', data => io.emit('status', data));
scanner.on('signals', data => io.emit('signals', data));
scanner.on('whales', data => io.emit('whales', data));
scanner.on('diagnostics', data => io.emit('diagnostics', data));
scanner.on('log', data => io.emit('log', data));
scanner.on('alert', s => {
  notifier.send(`sig:${s.id}`, `⚡ ${s.direction} ${s.market === 'swap' ? 'FUTURES' : 'SPOT'} ${s.symbol} (${s.exchange})\nОценка ${s.score}/99\nВход ${s.entry} · Стоп ${s.stopLoss}\nTP: ${s.takeProfits.join(' / ')}\nЭто аналитика, а не рекомендация.`);
});
scanner.start();
journal.start();

// На своём компьютере — только локальный доступ; на Railway сервер должен быть доступен снаружи.
const port = Number(process.env.PORT || 3030);
const host = process.env.HOST || (process.env.RAILWAY_ENVIRONMENT_ID ? '0.0.0.0' : '127.0.0.1');
server.listen(port, host, () => console.log(`Crypto AI Scanner: http://localhost:${port}`));

async function shutdown() {
  journal.stop();
  await scanner.stop();
  await observer.terminate();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
