'use strict';
// Связка: кадр экрана → OCR → (пара, биржа, рынок) → данные API → торговый план.
// Экран нужен для КОНТЕКСТА и сверки. Все цены и объёмы в плане берутся из API биржи.

const P = require('./planner');
const S = require('./screenparse');
const { SignalLock } = require('./lock');

const VALID_EXCHANGES = ['bybit', 'mexc', 'gateio', 'bitget', 'kucoin', 'htx', 'binance', 'okx'];
const PLAN_TTL_MS = 5000;

const pairKey = (exchange, market, symbol) => `${exchange}:${market}:${symbol}`;

function decodeImage(value) {
  if (!value || typeof value !== 'string') return null;
  const b64 = value.replace(/^data:image\/[a-z]+;base64,/i, '');
  const buf = Buffer.from(b64, 'base64');
  return buf.length && buf.length < 8 * 1024 * 1024 ? buf : null;
}

function resolveSymbol(client, market, base, quote) {
  const markets = client.markets || {};
  for (const b of S.baseVariants(base)) {
    const key = market === 'swap' ? `${b}/${quote}:${quote}` : `${b}/${quote}`;
    const m = markets[key];
    if (m && m.active !== false) return key;
  }
  for (const b of S.baseVariants(base)) {
    const found = Object.values(markets).find(m => m.base === b && m.quote === quote && m.active !== false && (market === 'swap' ? (m.swap || m.contract) && m.linear !== false : m.spot === true));
    if (found) return found.symbol;
  }
  return null;
}

class VisionPipeline {
  constructor({ scanner, observer }) {
    this.scanner = scanner;
    this.observer = observer;
    this.hist = [];
    this.planCache = new Map();
    this.busy = false;
    // V7: закрепление сигнала по паре на бирже — экран и «План» больше не прыгают между «входить» и «не входить».
    this.lock = new SignalLock({ confirmMs: Number(process.env.CONFIRM_SECONDS || 15) * 1000, log: (m, l) => scanner && scanner.log && scanner.log(m, l || 'info') });
  }

  reset() { this.hist = []; }

  parseManualSymbol(text) {
    const t = String(text || '').trim().toUpperCase();
    if (!t) return null;
    const c = S.detectSymbols(t)[0];
    if (c) return { base: c.base, quote: c.quote };
    const base = t.replace(/[^A-Z0-9]/g, '');
    return base.length >= 2 ? { base, quote: 'USDT' } : null;
  }

  async availability(exchange, base, quote) {
    const out = { spot: null, swap: null };
    for (const market of ['spot', 'swap']) {
      try {
        const client = await this.scanner.ensureClient(exchange, market);
        out[market] = Boolean(resolveSymbol(client, market, base, quote));
      } catch (_) { out[market] = null; }
    }
    return out;
  }

  async runPlan({ exchange, market, base, quote }) {
    const client = await this.scanner.ensureClient(exchange, market);
    const symbol = resolveSymbol(client, market, base, quote);
    if (!symbol) return { error: `Пара ${base}/${quote} не найдена на ${exchange} (${market === 'swap' ? 'futures' : 'spot'}).` };
    const key = pairKey(exchange, market, symbol);
    let cached = this.planCache.get(key);
    if (!cached || Date.now() - cached.at > PLAN_TTL_MS) {
      const data = await P.fetchPlanData(client, symbol, market);
      data.exchange = exchange; data.market = market; data.symbol = symbol;
      const plan = P.buildPlan(data);
      cached = { at: Date.now(), plan, book: data.book, c5: data.c5 };
      this.planCache.set(key, cached);
      if (this.planCache.size > 24) this.planCache.delete(this.planCache.keys().next().value);
    }
    const plan = this.lock.apply(key, cached.plan, { candles: cached.c5 });
    return { symbol, key, plan, book: cached.book };
  }

  // Анализ пары без экрана (ручной режим).
  async analyzePair({ exchange, market, symbol, risk }) {
    const parsed = this.parseManualSymbol(symbol);
    if (!VALID_EXCHANGES.includes(exchange)) return { ok: false, error: 'Выбери биржу.' };
    if (!parsed) return { ok: false, error: 'Введи пару, например BTC/USDT.' };
    const mk = market === 'swap' ? 'swap' : 'spot';
    const r = await this.runPlan({ exchange, market: mk, ...parsed });
    if (r.error) return { ok: false, error: r.error };
    if (!r.plan.ok) return { ok: false, error: r.plan.error };
    this.scanner.whaleTracker.setFocus({ exchange, market: mk, symbol: r.symbol });
    return { ok: true, plan: this.finish(r.plan, r.key, risk) };
  }

  finish(plan, key, risk) {
    const out = P.applyRisk(plan, risk || {});
    // V7.2: деньги по сумме сделки и подсказка плеча — только когда вход открыт
    // число бирж, где та же монета смотрит в ту же сторону, — из последнего скана
    const coin = String(plan.symbol || '').split('/')[0];
    const seen = (this.scanner.signals || []).find(s => s.coin === coin && s.direction === plan.direction);
    out.money = this.scanner.planMoney ? this.scanner.planMoney(plan, seen ? seen.exchangesAgree : 1) : null;
    out.leverage = this.scanner.planLeverage ? this.scanner.planLeverage(plan, seen ? seen.exchangesAgree : 1) : null;   // V7.6
    out.manage = this.scanner.planManage && !plan.entryHidden ? this.scanner.planManage(plan) : null;                    // V7.7
    out.whales = this.scanner.whaleTracker.eventsFor(key, 15 * 60 * 1000).slice(0, 8);
    return out;
  }

  async handle(payload = {}) {
    if (this.busy) return { ok: true, skipped: true, reason: 'Предыдущий кадр ещё обрабатывается.' };
    this.busy = true;
    this.observer.busy = true;
    const t0 = Date.now();
    try { return await this._handle(payload, t0); }
    catch (e) { return { ok: false, error: e.message }; }
    finally { this.busy = false; this.observer.busy = false; }
  }

  async _handle(payload, t0) {
    const hint = payload.hint || {};
    const ocrInfo = { ctxConfidence: null, bookConfidence: null, ctxSnippet: null, bookSnippet: null, error: null };
    const needs = [];

    // 1) Контекст: пара, биржа, рынок
    const ctxBuf = decodeImage(payload.ctx);
    if (ctxBuf) {
      try {
        const r = await this.observer.recognize(ctxBuf, { psm: '11' });
        ocrInfo.ctxConfidence = r.confidence;
        ocrInfo.ctxSnippet = r.text.replace(/\s+/g, ' ').slice(0, 220);
        const sym = S.detectSymbols(r.text)[0];
        const ex = S.detectExchange(r.text);
        const mk = S.detectMarket(r.text);
        this.hist.push({
          symbol: sym ? `${sym.base}/${sym.quote}` : null, exchange: ex.id, market: mk.market,
          mConf: mk.confidence, mReasons: mk.reasons, eConf: ex.confidence
        });
        if (this.hist.length > 5) this.hist.shift();
      } catch (e) {
        ocrInfo.error = `OCR недоступен: ${e.message}`;
      }
    }

    const stableSym = S.majority(this.hist.map(h => h.symbol));
    const stableEx = S.majority(this.hist.map(h => h.exchange));
    const stableMk = S.majority(this.hist.map(h => h.market));

    // 2) Ручные подсказки имеют приоритет над распознаванием
    let symbolSel = null;
    const manualSym = this.parseManualSymbol(hint.symbol);
    if (manualSym) symbolSel = { ...manualSym, source: 'manual', confidence: 1 };
    else if (stableSym) {
      const [base, quote] = stableSym.value.split('/');
      symbolSel = { base, quote, source: 'screen', confidence: Number((stableSym.votes / Math.max(1, stableSym.total)).toFixed(2)) };
    }
    let exchangeSel = null;
    if (VALID_EXCHANGES.includes(hint.exchange)) exchangeSel = { id: hint.exchange, source: 'manual', confidence: 1 };
    else if (stableEx) exchangeSel = { id: stableEx.value, source: 'screen', confidence: Number((stableEx.votes / Math.max(1, stableEx.total)).toFixed(2)) };

    if (!symbolSel) needs.push('Пара не распознана: покажи на экране название пары (область «заголовок» или весь экран) или введи пару вручную.');
    if (!exchangeSel) needs.push('Биржа не распознана: выбери биржу вручную.');

    const see = {
      symbol: symbolSel ? { value: `${symbolSel.base}/${symbolSel.quote}`, source: symbolSel.source, confidence: symbolSel.confidence } : null,
      exchange: exchangeSel ? { value: exchangeSel.id, source: exchangeSel.source, confidence: exchangeSel.confidence } : null,
      market: null, price: { api: null, screen: null, diffPct: null, ok: null },
      book: null, ocr: ocrInfo, needs, availability: null, ms: 0
    };
    if (!symbolSel || !exchangeSel) { see.ms = Date.now() - t0; return { ok: true, see, plan: null }; }

    // 3) Рынок: вручную → по экрану → по наличию пары на бирже
    let marketSel = null;
    if (hint.market === 'spot' || hint.market === 'swap') marketSel = { value: hint.market, source: 'manual', confidence: 1, reasons: ['Выбрано вручную'] };
    else if (stableMk) {
      const last = [...this.hist].reverse().find(h => h.market === stableMk.value);
      const conf = Math.max(...this.hist.filter(h => h.market === stableMk.value).map(h => h.mConf));
      marketSel = { value: stableMk.value, source: 'screen', confidence: Number(conf.toFixed(2)), reasons: last ? last.mReasons : [] };
    }
    const availability = (!marketSel || marketSel.confidence < 0.6) ? await this.availability(exchangeSel.id, symbolSel.base, symbolSel.quote) : null;
    if (!marketSel) {
      if (availability && availability.swap && !availability.spot) marketSel = { value: 'swap', source: 'api', confidence: 0.5, reasons: ['Пара есть только среди фьючерсов этой биржи'] };
      else if (availability && availability.spot && !availability.swap) marketSel = { value: 'spot', source: 'api', confidence: 0.5, reasons: ['Пара есть только на споте этой биржи'] };
      else { marketSel = { value: 'spot', source: 'default', confidence: 0.2, reasons: ['Тип рынка по экрану не определён — выбери SPOT/FUTURES вручную'] }; needs.push('Тип рынка не определён: выбери SPOT или FUTURES вручную.'); }
    }
    see.market = marketSel;
    see.availability = availability;

    // 4) План по данным API
    let run = await this.runPlan({ exchange: exchangeSel.id, market: marketSel.value, base: symbolSel.base, quote: symbolSel.quote });
    if (run.error && marketSel.source !== 'manual') {
      const other = marketSel.value === 'swap' ? 'spot' : 'swap';
      const alt = await this.runPlan({ exchange: exchangeSel.id, market: other, base: symbolSel.base, quote: symbolSel.quote }).catch(() => ({ error: true }));
      if (!alt.error) { run = alt; marketSel = { value: other, source: 'api', confidence: 0.5, reasons: [`На ${marketSel.value === 'swap' ? 'futures' : 'spot'} такой пары нет — взят ${other === 'swap' ? 'futures' : 'spot'}`] }; see.market = marketSel; }
    }
    if (run.error) { needs.push(run.error); see.ms = Date.now() - t0; return { ok: true, see, plan: null }; }
    if (!run.plan.ok) { needs.push(run.plan.error); see.ms = Date.now() - t0; return { ok: true, see, plan: null }; }

    see.symbol.resolved = run.symbol;
    this.scanner.whaleTracker.setFocus({ exchange: exchangeSel.id, market: marketSel.value, symbol: run.symbol });

    // 5) Сверка стакана на экране с API
    see.price.api = run.plan.price;
    const bookBuf = decodeImage(payload.book);
    if (bookBuf) {
      try {
        const r = await this.observer.recognize(bookBuf, { psm: '6', whitelist: '0123456789.,KMBkmb ' });
        ocrInfo.bookConfidence = r.confidence;
        ocrInfo.bookSnippet = r.text.split(/\r?\n/).filter(Boolean).slice(0, 6).join(' | ').slice(0, 200);
        const parsed = S.parseBook(r.text, run.plan.price, run.plan.tick, run.book);
        see.book = { ...parsed, apiImbalancePct: run.plan.metrics.imbalancePct };
        if (parsed.screenMid) {
          const diff = Math.abs(parsed.screenMid - run.plan.price) / run.plan.price * 100;
          see.price.screen = parsed.screenMid; see.price.diffPct = Number(diff.toFixed(3)); see.price.ok = diff <= 0.3;
          if (!see.price.ok) needs.push('Цена на экране не совпадает с API — проверь, что выбраны та же пара, биржа и рынок.');
        }
        if (!parsed.parsed) needs.push('Стакан на экране распознан плохо: выдели область стакана точнее, увеличь масштаб страницы (Ctrl +) или выбери тёмную тему с крупным шрифтом.');
      } catch (e) {
        ocrInfo.error = `OCR стакана: ${e.message}`;
      }
    } else {
      needs.push('Область стакана не выбрана: выдели её на видео для сверки с API (план строится и без этого).');
    }

    see.ms = Date.now() - t0;
    return { ok: true, see, plan: this.finish(run.plan, run.key, payload.risk) };
  }
}

module.exports = { VisionPipeline, resolveSymbol, VALID_EXCHANGES, pairKey };
