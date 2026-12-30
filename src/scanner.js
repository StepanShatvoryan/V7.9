'use strict';
const EventEmitter = require('events');
const ccxt = require('ccxt');
const { WhaleTracker } = require('./whales');
const P = require('./planner');
const A = require('./analysis');
const { SignalLock } = require('./lock');
const { tradeMoney } = require('./money');

const EXCHANGES = [
  { id: 'bybit', label: 'Bybit' },
  { id: 'mexc', label: 'MEXC' },
  { id: 'gateio', label: 'Gate.io' },
  { id: 'bitget', label: 'Bitget' },
  { id: 'kucoin', label: 'KuCoin' },
  { id: 'htx', label: 'HTX' },
  { id: 'binance', label: 'Binance' },
  { id: 'okx', label: 'OKX' }
];

const DEFAULTS = {
  markets: ['spot', 'swap'],
  exchanges: EXCHANGES.map(x => x.id),
  scanIntervalSeconds: Math.max(30, Number(process.env.SCAN_INTERVAL_SECONDS || 45)),   // V7.8: 45 вместо 90 — вход на один скан раньше
  topSymbolsPerExchange: Math.max(1, Math.min(25, Number(process.env.TOP_SYMBOLS_PER_EXCHANGE || 15))),   // V7.5: было 5, V7.8: 15 вместо 10 — входов было мало
  whalePairsPerMarket: Number(process.env.WHALE_PAIRS_PER_MARKET || 2),
  whaleMinUsd: Number(process.env.WHALE_MIN_USD || 10000),
  minQuoteVolume: 100000,
  minScore: 62,
  minExchanges: Math.max(1, Number(process.env.MIN_EXCHANGES || 2)),
  requireWall: process.env.REQUIRE_WALL !== '0',
  requireVolume: process.env.REQUIRE_VOLUME !== '0',   // V7.6: объём ≥ 1.5× обязателен
  wallConfirmSeconds: Math.max(5, Number(process.env.WALL_CONFIRM_SECONDS || 15)),   // V7.8: 15 вместо 30
  confirmSeconds: Math.max(5, Number(process.env.CONFIRM_SECONDS || 15)),          // V7.8: условия входа держатся 15 с (было 30)
  running: true
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- V7.5: диагностика «почему нет входов» ----------
const BLOCKER_RU = {
  score: 'оценка ниже 66 или перевес над другим направлением меньше 6',
  book: 'стакан не в сторону сделки (перевес меньше 12%)',
  chase: 'погоня: цена уже убежала от EMA21 или прошла больше 2 ATR',
  counter: 'рывок против сделки без разворотной свечи',
  vol: 'стоп по волатильности недостижим (тихий рынок или дорогая комиссия)',
  volume: 'объём свечи меньше 1.5× среднего (обязателен с V7.6)',
  passed: 'выполнено меньше 6 из 9 условий',
  tp1: 'препятствие перед TP1 (цель ближе 1 стопа)',
  spot_short: 'на споте перевес у продавцов (шорта нет)',
  single: 'сигнал только на одной бирже (нужно 2)',
  confirm_time: 'ждёт подтверждения (следующий скан)',
  wall_none: 'за ценой нет крупной стены',
  wall_checking: 'стена ещё проверяется',
  cooldown: 'пауза после прошлого сигнала'
};
function newDiag() {
  return { at: new Date().toISOString(), exchangesOk: 0, exchangeErrors: {}, analyzeErrors: 0, pairs: 0, planFailed: 0, verdicts: {}, blockers: {}, coins: 0, coinsEnter: 0, gates: { single: 0, confirmTime: 0, wallNone: 0, wallChecking: 0, cooldown: 0 }, locked: 0, newLocked: 0, near: [] };
}
function finishDiag(D, config) {
  const top = Object.entries(D.blockers).sort((a, b) => b[1] - a[1]);
  const near = D.near.sort((a, b) => (b.passed - a.passed) || (b.score - a.score)).slice(0, 8)
    .map(n => ({ ...n, whyRu: n.why.map(k => BLOCKER_RU[k] || k) }));
  const hints = [];
  const errN = Object.keys(D.exchangeErrors).length;
  if (errN) hints.push(`Не отвечают ${errN} биржа/рынок: проверь интернет, VPN или блокировку биржи в твоей стране.`);
  if (D.pairs && !D.verdicts.ENTER) hints.push('Ни одна пара не прошла условия входа в этом проходе. На тихом рынке (выходные, ночь) это нормально: V7 специально не входит без перевеса.');
  if ((D.blockers.vol || 0) >= D.pairs * 0.5 && D.pairs) hints.push('Больше половины пар режет «стоп по волатильности»: рынок слишком тихий для комиссии. На споте это чаще (комиссия 0.1%); фьючерсы проходят легче.');
  if (D.gates.single && config.minExchanges > 1) hints.push(`«Только одна биржа» сняло ${D.gates.single} вход(а). Помогает «Пар на биржу и рынок» 15–25 (сейчас ${config.topSymbolsPerExchange}): тогда одна монета чаще попадает в анализ на двух биржах. Или «Мин. бирж для входа» = 1.`);
  if ((D.blockers.volume || 0) >= D.pairs * 0.5 && D.pairs) hints.push('Больше половины пар режет обязательный объём ≥ 1.5×. В тихие часы это нормально. Ослаблять не советую: в журнале 28–29.12 сделки без объёма дали 1 плюс из 7.');
  if ((D.gates.wallNone + D.gates.wallChecking) && config.requireWall) hints.push(`Ожидание стены задержало ${D.gates.wallNone + D.gates.wallChecking} вход(а). Можно уменьшить «Стена держится, с» или выключить обязательную стену.`);
  const summary = `Пар ${D.pairs}, вход по условиям ${D.verdicts.ENTER || 0}, кандидатов ${D.verdicts.WAIT || 0}; закреплено ${D.locked}${D.newLocked ? ` (новых ${D.newLocked})` : ''}${errN ? `; не ответили ${errN} биржа/рынок` : ''}${top.length ? `; чаще всего мешает: ${BLOCKER_RU[top[0][0]] || top[0][0]} (${top[0][1]})` : ''}.`;
  return { ...D, near, blockersRu: top.map(([k, n]) => ({ key: k, n, label: BLOCKER_RU[k] || k })), hints, summary, config: { minExchanges: config.minExchanges, requireWall: config.requireWall, requireVolume: config.requireVolume, wallConfirmSeconds: config.wallConfirmSeconds, topSymbolsPerExchange: config.topSymbolsPerExchange } };
}
const num = x => Number.isFinite(Number(x)) ? Number(x) : 0;
const trendLabel = t => (t > 0 ? 'UP' : t < 0 ? 'DOWN' : 'N/A');

class Scanner extends EventEmitter {
  constructor() {
    super();
    this.config = { ...DEFAULTS };
    this.signals = [];
    this.logs = [];
    this.lastScan = null;
    this.scanning = false;
    this.timer = null;
    this.clients = new Map();
    this.errors = {};
    this.watchlist = [];
    this.firstSeen = new Map();
    // V7: один сигнал на монету. Подтверждение и закрепление тоже по монете: BTC на 10 биржах — одна ставка, а не десять.
    this.lock = new SignalLock({
      confirmMs: this.config.confirmSeconds * 1000,
      confirmWindowMs: Math.max(5 * 60e3, 2.5 * this.config.scanIntervalSeconds * 1000),
      wallMinSeen: 2,                                   // V7.8: сканер смотрит раз в 45 с: два снимка подряд, между ними ≥ 15 с
      requireWall: this.config.requireWall, wallConfirmMs: this.config.wallConfirmSeconds * 1000,
      log: (m, l) => this.log(m, l || 'info')
    });
    this.whaleTracker = new WhaleTracker({ clients: this.clients, log: (message, level) => this.log(message, level), minOrderUsd: this.config.whaleMinUsd });
    this.whaleTracker.on('events', events => this.emit('whales', events));
    this.whaleTracker.start();
  }

  log(message, level = 'info') {
    const item = { time: new Date().toISOString(), level, message };
    this.logs.unshift(item);
    this.logs = this.logs.slice(0, 100);
    this.emit('log', item);
    console.log(`[${level}] ${message}`);
  }

  status() {
    return {
      scanning: this.scanning,
      running: this.config.running,
      lastScan: this.lastScan,
      signalCount: this.signals.length,
      errors: this.errors,
      logs: this.logs.slice(0, 30),
      config: this.config,
      whaleStatus: { ...this.whaleTracker.status(), events: undefined }
    };
  }

  updateConfig(input) {
    if (Array.isArray(input.exchanges)) this.config.exchanges = input.exchanges.filter(id => EXCHANGES.some(x => x.id === id));
    if (Array.isArray(input.markets)) this.config.markets = input.markets.filter(x => ['spot', 'swap'].includes(x));
    if (Number.isFinite(Number(input.scanIntervalSeconds))) this.config.scanIntervalSeconds = Math.max(30, Math.min(900, Number(input.scanIntervalSeconds)));
    this.lock.opts.confirmWindowMs = Math.max(5 * 60e3, 2.5 * this.config.scanIntervalSeconds * 1000);
    if (Number.isFinite(Number(input.topSymbolsPerExchange))) this.config.topSymbolsPerExchange = Math.max(1, Math.min(25, Number(input.topSymbolsPerExchange)));
    if (Number.isFinite(Number(input.whalePairsPerMarket))) this.config.whalePairsPerMarket = Math.max(1, Math.min(5, Number(input.whalePairsPerMarket)));
    if (Number.isFinite(Number(input.minScore))) this.config.minScore = Math.max(40, Math.min(95, Number(input.minScore)));
    if (Number.isFinite(Number(input.whaleMinUsd))) {
      this.config.whaleMinUsd = Math.max(1000, Math.min(10000000, Number(input.whaleMinUsd)));
      this.whaleTracker.setMinOrderUsd(this.config.whaleMinUsd);
    }
    // V7.5: строгость фильтров входа можно менять в «Настройках»
    if (Number.isFinite(Number(input.minExchanges))) this.config.minExchanges = Math.max(1, Math.min(4, Math.round(Number(input.minExchanges))));
    if (input.requireWall !== undefined) this.config.requireWall = Boolean(input.requireWall);
    if (input.requireVolume !== undefined) { this.config.requireVolume = Boolean(input.requireVolume); P.RULES.requireVolume = this.config.requireVolume; }
    if (Number.isFinite(Number(input.wallConfirmSeconds))) this.config.wallConfirmSeconds = Math.max(5, Math.min(300, Number(input.wallConfirmSeconds)));
    this.lock.opts.requireWall = this.config.requireWall;
    this.lock.opts.wallConfirmMs = this.config.wallConfirmSeconds * 1000;
    if (Number.isFinite(Number(input.confirmSeconds))) this.config.confirmSeconds = Math.max(5, Math.min(300, Number(input.confirmSeconds)));
    this.lock.opts.confirmMs = this.config.confirmSeconds * 1000;
    this.config.running = input.running === undefined ? this.config.running : Boolean(input.running);
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.config.running) this.timer = setInterval(() => this.scanNow().catch(e => this.log(e.message, 'error')), this.config.scanIntervalSeconds * 1000);
    this.emit('status', this.status());
  }

  start() {
    this.log('Сканер запущен. Используются публичные рыночные данные, API-ключи не нужны.');
    this.timer = setInterval(() => this.scanNow().catch(e => this.log(e.message, 'error')), this.config.scanIntervalSeconds * 1000);
    this.scanNow().catch(e => this.log(e.message, 'error'));
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.whaleTracker.stop();
    for (const client of this.clients.values()) {
      try { await client.close(); } catch (_) { /* ignore */ }
    }
  }

  createClient(exchangeId, market) {
    const key = `${exchangeId}:${market}`;
    if (this.clients.has(key)) return this.clients.get(key);
    let id = exchangeId;
    const options = { enableRateLimit: true, timeout: 20000, options: { defaultType: market === 'swap' ? 'swap' : 'spot' } };
    if (exchangeId === 'kucoin' && market === 'swap') id = 'kucoinfutures';     // отдельный класс CCXT
    if (exchangeId === 'binance' && market === 'swap') id = 'binanceusdm';      // USD-M perpetual
    const Exchange = ccxt[id] || (id === 'gateio' ? ccxt.gate : undefined);   // в новых CCXT Gate.io называется gate
    if (!Exchange) throw new Error(`CCXT не поддерживает ${id}`);
    const client = new Exchange(options);
    this.clients.set(key, client);
    return client;
  }

  // Клиент с загруженными рынками (используется и сканером, и анализом экрана).
  async ensureClient(exchangeId, market) {
    const client = this.createClient(exchangeId, market);
    if (!client.markets || !Object.keys(client.markets).length) await client.loadMarkets();
    return client;
  }

  async safeFetch(exchangeId, market, fn) {
    try { return await fn(); }
    catch (e) {
      this.errors[`${exchangeId}:${market}`] = String(e.message).slice(0, 160);
      this.log(`${exchangeId}/${market}: ${e.message}`, 'warn');
      return null;
    }
  }

  // V5: биржи и рынки сканируются параллельно (у каждой свой клиент и свой лимит запросов),
  // поэтому полный проход заметно быстрее и данные разных бирж ближе по времени.
  async scanMarket(exchangeId, market) {
    const found = [], watchlist = [];
    const D = this._diag;
    const client = await this.safeFetch(exchangeId, market, () => this.ensureClient(exchangeId, market));
    if (!client) { if (D) D.exchangeErrors[`${exchangeId}:${market}`] = this.errors[`${exchangeId}:${market}`] || 'нет связи'; return { found, watchlist }; }
    const markets = client.markets;
    const tickers = await this.safeFetch(exchangeId, market, () => client.fetchTickers());
    if (!tickers) { if (D) D.exchangeErrors[`${exchangeId}:${market}`] = this.errors[`${exchangeId}:${market}`] || 'нет тикеров'; return { found, watchlist }; }
    if (D) D.exchangesOk++;
    delete this.errors[`${exchangeId}:${market}`];

    const candidates = Object.entries(tickers)
      .filter(([symbol, t]) => {
        const m = markets[symbol];
        if (!m || m.active === false || !m.quote || !['USDT', 'USDC'].includes(m.quote)) return false;
        if (!A.isTradableBase(m.base)) return false;                 // USDC/USDT, FDUSD/USDT, ETH3L… — не сигналы
        if (market === 'spot' && m.spot !== true) return false;
        if (market === 'swap' && !((m.swap || m.contract) && m.linear !== false)) return false;
        return A.quoteVolumeOf(t) >= this.config.minQuoteVolume;
      })
      .sort((a, b) => A.quoteVolumeOf(b[1]) - A.quoteVolumeOf(a[1]))
      .slice(0, this.config.topSymbolsPerExchange);

    for (const [index, [symbol]] of candidates.entries()) {
      if (index < this.config.whalePairsPerMarket) watchlist.push({ exchange: exchangeId, market, symbol });
      const result = await this.analyze(client, exchangeId, market, symbol).catch(e => { if (D) D.analyzeErrors++; this.log(`${exchangeId}/${market} ${symbol}: ${e.message}`, 'warn'); return null; });
      if (result) found.push(result);            // V7: отбор по оценке — после объединения по монете
      await sleep(120);
    }
    return { found, watchlist };
  }

  async scanNow() {
    if (this.scanning) return;
    this.scanning = true;
    this.emit('status', this.status());
    const startedAt = Date.now();
    try {
      this._diag = newDiag();
      const jobs = [];
      for (const exchangeId of this.config.exchanges) for (const market of this.config.markets) jobs.push(this.scanMarket(exchangeId, market));
      const results = await Promise.all(jobs);
      const found = results.flatMap(r => r.found);
      const watchlist = results.flatMap(r => r.watchlist);
      this.watchlist = watchlist;
      this.whaleTracker.setWatchlist(watchlist);
      const merged = this.mergeByCoin(found);
      merged.sort((a, b) => (b.lock && b.lock.phase === 'locked') - (a.lock && a.lock.phase === 'locked') || b.score - a.score);
      this.signals = this.stampSignals(merged.slice(0, 100));
      this.lastScan = new Date().toISOString();
      this.diagnostics = finishDiag(this._diag, this.config);
      const tookSec = Math.round((Date.now() - startedAt) / 1000);
      this.diagnostics.scanSeconds = tookSec;
      this.log(`Сканирование завершено за ${tookSec} с. Сигналов: ${this.signals.length}. ${this.diagnostics.summary}`);
      // V7.8: пар стало больше — предупреждаем, если скан не успевает за интервалом
      if (tookSec > 0.8 * this.config.scanIntervalSeconds) this.log(`Скан занял ${tookSec} с при интервале ${this.config.scanIntervalSeconds} с: уменьши «Пар на биржу и рынок» или увеличь интервал.`, 'warn');
      this.emit('diagnostics', this.diagnostics);
      this.emit('signals', this.signals);
    } finally {
      this.scanning = false;
      this.emit('status', this.status());
    }
  }

  // V7: из результатов всех бирж оставляем один сигнал на монету.
  // Закреплённая монета показывается всегда (по бирже, где закреплён сигнал), даже если оценка упала.
  mergeByCoin(results, now = Date.now()) {
    const groups = new Map();
    for (const r of results) {
      if (!r || !r.direction) continue;
      const coin = A.baseOf(r.symbol);
      if (!groups.has(coin)) groups.set(coin, []);
      groups.get(coin).push(r);
    }
    const rank = v => (v === 'ENTER' ? 2 : v === 'WAIT' ? 1 : 0);
    const out = [];
    for (const [coin, list] of groups) {
      for (const r of list) if (r._plan) this.lock.observeWalls(coin, r._plan, now);     // стены следим на всех биржах монеты
      const st = this.lock.get(coin);
      let rep;
      if (st && st.phase === 'locked') {
        rep = list.find(r => r.exchange === st.ref.exchange && r.market === st.ref.market && r.symbol === st.ref.symbol) || null;
        // на бирже сигнала пара в этом проходе не получена — показываем закреплённый сигнал без обновления цены
        if (!rep) rep = list.slice().sort((a, b) => b.score - a.score)[0];
      } else {
        rep = list.slice().sort((a, b) => rank(b.verdict) - rank(a.verdict) || b.score - a.score || (b.bidDepth + b.askDepth) - (a.bidDepth + a.askDepth))[0];
      }
      let plan = rep._plan;
      const D = this._diag;
      const wasEnter = plan && plan.verdict === 'ENTER';
      if (D) { D.coins++; if (wasEnter) D.coinsEnter++; }
      // V7.2: вход только если монета смотрит в ту же сторону хотя бы на MIN_EXCHANGES разных биржах.
      // В журнале 27.12 оба стопа (SHORT DOGE) были подтверждены только на HTX.
      const agreeEx = new Set(list.filter(r => r.direction === rep.direction && r.score >= this.config.minScore).map(r => r.exchange));
      const minEx = this.config.minExchanges;
      if (plan && plan.verdict === 'ENTER' && !(st && st.phase === 'locked') && agreeEx.size < minEx) {
        if (D) D.gates.single++;
        plan = {
          ...plan, verdict: 'WAIT',
          headline: `${plan.direction} по ${coin} подтверждён только на ${agreeEx.size} бирже из нужных ${minEx} — входа пока нет.`,
          actions: [`Ждём, пока ${plan.direction} по ${coin} подтвердится ещё хотя бы на одной бирже. Сигнал на одной бирже чаще оказывается шумом.`],
          cautions: [`Подтверждение только на одной бирже (${String(rep.exchange).toUpperCase()}).`].concat(plan.cautions || [])
        };
      }
      const ref = { exchange: rep.exchange, market: rep.market, symbol: rep.symbol };
      const sameRef = !st || st.phase !== 'locked' || (st.ref.exchange === rep.exchange && st.ref.market === rep.market && st.ref.symbol === rep.symbol);
      // цена другой биржи не должна двигать закреплённый сигнал — без неё проверяются только сроки
      const view = plan ? this.lock.apply(coin, sameRef ? plan : { ...plan, price: NaN }, { candles: sameRef ? rep._bars : [], now, ref }) : null;
      const sig = view ? this.toSignal(view, rep) : { ...rep };
      if (D && view) {
        const ph = view.lock && view.lock.phase;
        if (ph === 'locked') { D.locked++; if (view.lock.justLocked) D.newLocked++; }
        else if (ph === 'confirm') { if (view.lock.waitingWall) { if (view.wall && view.wall.state === 'checking') D.gates.wallChecking++; else D.gates.wallNone++; } else D.gates.confirmTime++; }
        else if (ph === 'cooldown' && wasEnter) D.gates.cooldown++;
        if (ph !== 'locked') {
          const why = (plan.blockers || []).slice();
          if (wasEnter && agreeEx.size < minEx) why.push('single');
          if (ph === 'confirm') why.push(view.lock.waitingWall ? (view.wall && view.wall.state === 'checking' ? 'wall_checking' : 'wall_none') : 'confirm_time');
          if (ph === 'cooldown') why.push('cooldown');
          D.near.push({ coin, direction: plan.bias || plan.direction, exchange: rep.exchange, market: rep.market, score: plan.score, passed: plan.checksPassed, total: plan.checksTotal, exchangesAgree: agreeEx.size, why });
        }
      }
      const dir = sig.direction;
      const agree = list.filter(r => r.direction === dir && r.score >= this.config.minScore);
      sig.coin = coin;
      sig.confirmedOn = agree.map(r => `${r.exchange}:${r.market}`);
      sig.exchangesAgree = new Set(agree.map(r => r.exchange)).size;          // разных бирж, а не рынков
      if (view && sig.money) sig.money = this.planMoney(view, sig.exchangesAgree);   // плечо с учётом числа бирж
      if (view) sig.leverage = this.planLeverage(view, sig.exchangesAgree);
      if (sig.verdict === 'ENTER' || sig.score >= this.config.minScore || (sig.lock && sig.lock.phase === 'locked')) out.push(sig);
    }
    return out;
  }

  // Стабильные id: сигнал по той же паре/направлению не считается «новым» при каждом сканировании.
  stampSignals(list) {
    const now = Date.now();
    const ids = new Set(list.map(s => s.id));
    for (const s of list) {
      const isNew = !this.firstSeen.has(s.id) || now - this.firstSeen.get(s.id).last > 20 * 60 * 1000;
      const rec = isNew ? { first: now, last: now } : { ...this.firstSeen.get(s.id), last: now };
      this.firstSeen.set(s.id, rec);
      s.firstSeen = new Date(rec.first).toISOString();
      s.isNew = isNew;
      if (s.lock ? s.lock.justLocked : (isNew && s.verdict === 'ENTER')) this.emit('alert', s);   // V7: уведомление — только когда сигнал закрепился
    }
    for (const [id, rec] of this.firstSeen) if (!ids.has(id) && now - rec.last > 30 * 60 * 1000) this.firstSeen.delete(id);
    return list;
  }

  async analyze(client, exchange, market, symbol) {
    const data = await P.fetchPlanData(client, symbol, market);
    if (data.errors.length) this.errors[`${exchange}:${market}`] = data.errors[0];
    data.exchange = exchange; data.market = market; data.symbol = symbol;
    const plan = P.buildPlan(data);
    const D = this._diag;
    if (D) {
      D.pairs++;
      if (!plan.ok) D.planFailed++;
      else {
        D.verdicts[plan.verdict] = (D.verdicts[plan.verdict] || 0) + 1;
        for (const b of plan.blockers || []) D.blockers[b] = (D.blockers[b] || 0) + 1;
      }
    }
    if (!plan.ok || !plan.direction) return null;
    const sig = this.toSignal(plan, { exchange, market, symbol });
    // план и свечи нужны для объединения по монете и закрепления; в JSON для панели не попадают
    Object.defineProperty(sig, '_plan', { value: plan, enumerable: false });
    Object.defineProperty(sig, '_bars', { value: (data.c5 || []).slice(-60), enumerable: false });
    return sig;
  }

  // V7.3: деньги сделки и плечо, которое выбрал бот (вероятность по качеству сигнала и журналу, риск, запас до ликвидации).
  // V7.7: план сопровождения стопа (безубыток с комиссией и стоп за ценой) для карточки и «Плана»
  planManage(plan) {
    if (!plan || !plan.entry || !plan.stopLoss) return null;
    if (plan.lock && plan.lock.phase === 'locked' && plan.lock.filled && plan.lock.manage) return { live: true, ...plan.lock.manage };
    const MG = require('./manage');
    const p = this.moneySettings && this.moneySettings.manage ? this.moneySettings.manage() : MG.DEFAULTS;
    return MG.describe({ entry: plan.entry.price, stop: plan.lock && plan.lock.initialStop ? plan.lock.initialStop : plan.stopLoss, takeProfits: plan.takeProfits, direction: plan.direction, market: plan.market, feePct: plan.feePct, atrPct: plan.metrics && plan.metrics.atrPct }, p);
  }

  // V7.6: коротко — с каким плечом бот входит и почему; считается и пока вход скрыт (стена проверяется)
  planLeverage(plan, exchangesAgree = 1) {
    if (!plan || plan.market !== 'swap') return plan && plan.market ? { x: 1, why: 'спот, без плеча', spot: true } : null;
    const m = this.planMoney(plan, exchangesAgree, { allowHidden: true });
    if (!m) return null;
    return { x: m.leverage, why: (m.decision && m.decision.summary) || '', preliminary: Boolean(plan.entryHidden) };
  }

  planMoney(plan, exchangesAgree = 1, { allowHidden = false } = {}) {
    if (!this.moneySettings || !plan || !plan.entry || (plan.entryHidden && !allowHidden) || !plan.stopLoss) return null;
    const stats = this.journalStats ? this.journalStats({ market: plan.market, direction: plan.direction }) : null;
    return tradeMoney({
      entry: plan.entry.price, stop: plan.stopLoss, takeProfits: plan.takeProfits, direction: plan.direction, market: plan.market, feePct: plan.feePct,
      ...this.moneySettings.money(),
      signal: { score: plan.score, wall: plan.wall || (plan.lock && plan.lock.wall) || null, exchangesAgree }, stats
    });
  }

  toSignal(plan, where) {
    const { exchange, market, symbol } = plan.exchange ? plan : where;
    const m = plan.metrics;
    const locked = plan.lock && plan.lock.phase === 'locked';
    return {
      id: `${exchange}:${market}:${symbol}:${plan.direction}`,
      exchange, market, symbol, direction: plan.direction, score: plan.score, verdict: plan.verdict,
      confidenceLabel: locked ? `Сигнал закреплён: ${plan.lock.state}` : plan.verdict === 'ENTER' ? 'Условия для входа выполнены' : plan.lock && plan.lock.phase === 'confirm' ? 'Условия выполнены — подтверждение' : 'Кандидат — ждём подтверждения',
      lock: plan.lock || null, headline: plan.headline,
      entryHidden: Boolean(plan.entryHidden), wall: plan.wall || null,
      money: this.planMoney(plan, 1),
      leverage: this.planLeverage(plan, 1),
      manage: plan.entryHidden ? null : this.planManage(plan),
      stopDistPct: plan.stopDistPct, feeSharePct: plan.feeSharePct, stopBasis: plan.stopBasis,
      atrPct: m.atrPct, atr15Pct: m.atr15Pct, extAtr: m.extAtr, runAtr: m.runAtr,
      checksTotal: plan.checksTotal,
      entry: plan.entry.price, entryType: plan.entry.type, stopLoss: plan.stopLoss,
      takeProfits: plan.takeProfits.map(t => t.price), rr: plan.takeProfits.map(t => t.r),
      spreadPct: plan.spreadPct, bidDepth: m.bidUsd, askDepth: m.askUsd,
      orderBookImbalance: m.imbalancePct, volumeRatio: m.volumeRatio, takerImbalance: m.takerImbalancePct,
      change5m: m.change5m, change20bars: m.change20bars,
      timeframeAlignment: { '5m': trendLabel(m.trend['5m']), '15m': trendLabel(m.trend['15m']), '1h': trendLabel(m.trend['1h']) },
      earlySignal: plan.earlySignal,
      orderFlow: { aggressiveBuyUsd: m.buyUsd, aggressiveSellUsd: m.sellUsd, takerImbalancePct: m.takerImbalancePct },
      checksPassed: plan.checksPassed,
      reasons: plan.reasons.slice(0, 6),
      warnings: plan.cautions.slice(0, 3),
      timestamp: new Date().toISOString()
    };
  }
}

module.exports = { Scanner, EXCHANGES, BLOCKER_RU, newDiag, finishDiag };
