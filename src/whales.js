'use strict';
const EventEmitter = require('events');
const { estimateTick } = require('./analysis');
const { fetchBook } = require('./planner');

const n = value => Number.isFinite(Number(value)) ? Number(value) : 0;

/**
 * Опрашивающий (REST) наблюдатель стакана. Результаты вероятностные: по снимкам нельзя доказать
 * владельца и намерение заявки.
 *
 * V4:
 *  - первый снимок пары — только «базовая линия», без событий;
 *  - уровень сопоставляется по точной цене (с допуском в полшага цены), а не по ±0.05%;
 *  - сделки берутся только за период с прошлого снимка и только на самой цене уровня;
 *  - уровень, который просто уменьшился ниже порога, не считается снятым;
 *  - пара «в фокусе» (та, что на экране) опрашивается чаще остальных.
 *
 * V5:
 *  - стакан запрашивается с допустимой для биржи глубиной (KuCoin/HTX раньше падали на limit=50);
 *  - объём фьючерсов приводится к монете (контракты × contractSize), поэтому порог в USDT
 *    одинаково работает на OKX, Gate, KuCoin, MEXC и HTX.
 */
class WhaleTracker extends EventEmitter {
  constructor({ clients, log, intervalMs = 1000, minOrderUsd = 10000 }) {
    super();
    this.clients = clients;
    this.log = log;
    this.intervalMs = intervalMs;
    this.minOrderUsd = minOrderUsd;
    this.watchlist = [];
    this.focus = null;
    this.states = new Map();
    this.events = [];
    this.running = false;
    this.busy = false;
    this.timer = null;
    this.cursor = 0;
    this.tickNo = 0;
    this.lastErrAt = new Map();
  }

  setMinOrderUsd(value) {
    const v = n(value);
    if (v >= 1000) this.minOrderUsd = v;
  }

  setWatchlist(items) {
    const seen = new Set();
    this.watchlist = items.filter(x => {
      const key = this.keyOf(x);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const keep = new Set(this.watchlist.map(x => this.keyOf(x)));
    if (this.focus) keep.add(this.keyOf(this.focus));
    for (const key of this.states.keys()) if (!keep.has(key)) this.states.delete(key);
    this.emit('status', this.status());
  }

  // Пара с экрана: опрашивается примерно каждые 2 тика, фокус гаснет через 2 минуты без обновления.
  setFocus(item) {
    this.focus = item ? { exchange: item.exchange, market: item.market, symbol: item.symbol, until: Date.now() + 120000 } : null;
  }

  keyOf(x) { return `${x.exchange}:${x.market}:${x.symbol}`; }

  start() {
    if (this.timer) return;
    this.running = true;
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.log('WHALE DETECTOR запущен: последовательные снимки стакана (REST).');
  }

  stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status() {
    let levels = 0;
    for (const s of this.states.values()) levels += s.levels.size;
    return {
      running: this.running,
      watchedPairs: this.watchlist.length,
      trackedPairs: this.states.size,
      trackedLevels: levels,
      cycleSec: Math.round((this.watchlist.length * this.intervalMs) / 1000),
      focus: this.focus && this.focus.until > Date.now() ? this.keyOf(this.focus) : null,
      minOrderUsd: this.minOrderUsd,
      events: this.events.slice(0, 80)
    };
  }

  eventsFor(key, windowMs = 900000) {
    const since = Date.now() - windowMs;
    return this.events.filter(e => e.pair === key && new Date(e.time).getTime() >= since);
  }

  pushEvent(event) {
    this.events.unshift({ id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, time: new Date().toISOString(), ...event });
    this.events = this.events.slice(0, 300);
    this.emit('events', this.events.slice(0, 80));
  }

  pickNext() {
    const focusActive = this.focus && this.focus.until > Date.now();
    if (focusActive && this.tickNo++ % 2 === 0) return this.focus;
    if (!this.watchlist.length) return focusActive ? this.focus : null;
    const item = this.watchlist[this.cursor % this.watchlist.length];
    this.cursor++;
    return item;
  }

  warnOnce(key, message) {
    const last = this.lastErrAt.get(key) || 0;
    if (Date.now() - last > 60000) { this.lastErrAt.set(key, Date.now()); this.log(message, 'warn'); }
  }

  async tick() {
    if (!this.running || this.busy) return;
    const item = this.pickNext();
    if (!item) return;
    this.busy = true;
    try {
      const client = this.clients.get(`${item.exchange}:${item.market}`);
      if (!client) return;
      const [book, trades] = await Promise.all([
        fetchBook(client, item.symbol, item.market).catch(e => { this.warnOnce(`b:${this.keyOf(item)}`, `WHALE: стакан ${this.keyOf(item)}: ${e.message}`); return null; }),
        client.has.fetchTrades ? client.fetchTrades(item.symbol, undefined, 200).catch(() => null) : Promise.resolve(null)
      ]);
      if (!book) return;
      this.processSnapshot(item, book, Array.isArray(trades) ? trades : []);
    } catch (e) {
      this.warnOnce('tick', `WHALE DETECTOR: ${e.message}`);
    } finally {
      this.busy = false;
    }
  }

  processSnapshot(item, book, trades, now = Date.now()) {
    const pairKey = this.keyOf(item);
    const old = this.states.get(pairKey);
    const initialized = Boolean(old);
    const prev = old || { levels: new Map(), lastAt: now };
    const tick = estimateTick(book);
    const tolOf = price => Math.max(tick * 0.5, price * 1e-9);

    // 1) крупные уровни текущего снимка
    const rowsBySide = { BID: book.bids || [], ASK: book.asks || [] };
    const levels = [];
    for (const side of ['BID', 'ASK']) {
      const rows = rowsBySide[side];
      const notionals = rows.map(r => n(r[0]) * n(r[1])).filter(x => x > 0).sort((a, b) => a - b);
      const median = notionals.length ? notionals[Math.floor(notionals.length / 2)] : 0;
      const threshold = Math.max(this.minOrderUsd, median * 5);
      for (const row of rows) {
        const price = n(row[0]), amount = n(row[1]), usd = price * amount;
        if (usd >= threshold) levels.push({ side, price, amount, usd });
      }
    }

    // 2) сделки только за период с прошлого снимка
    const sinceTs = prev.lastAt - 1500;
    const recent = trades
      .map(t => ({ price: n(t.price), usd: n(t.cost) || n(t.price) * n(t.amount), side: String(t.side || '').toLowerCase(), ts: n(t.timestamp) }))
      .filter(t => t.price && t.usd && (!t.ts || (t.ts >= sinceTs && t.ts <= now + 5000)));
    const oldestTs = trades.reduce((m, t) => (n(t.timestamp) ? Math.min(m, n(t.timestamp)) : m), Infinity);
    const coverageOk = Number.isFinite(oldestTs) ? oldestTs <= prev.lastAt : false;
    const gapSec = Math.round((now - prev.lastAt) / 1000);
    const tradesAt = (price, takerSide) => recent
      .filter(t => Math.abs(t.price - price) <= tolOf(price) && (!takerSide || t.side === takerSide))
      .reduce((s, t) => s + t.usd, 0);
    const base = { exchange: item.exchange, market: item.market, symbol: item.symbol, pair: pairKey, snapshotGapSec: gapSec, focus: Boolean(this.focus && this.keyOf(this.focus) === pairKey) };

    // 3) сопоставление с прошлым снимком
    const next = new Map();
    const matchedPrev = new Set();
    const fresh = [];
    for (const level of levels) {
      let hitKey = null;
      for (const [key, p] of prev.levels) {
        if (!matchedPrev.has(key) && p.side === level.side && Math.abs(p.price - level.price) <= tolOf(level.price)) { hitKey = key; break; }
      }
      if (hitKey) { matchedPrev.add(hitKey); this.updateLevel(base, next, hitKey, prev.levels.get(hitKey), level, now, { tradesAt, coverageOk, initialized }); }
      else fresh.push(level);
    }

    // 4) прошлые уровни без пары в текущем списке: уменьшился ниже порога, переместился или исчез
    const moved = new Set();
    if (initialized) {
      for (const [key, p] of prev.levels) {
        if (matchedPrev.has(key)) continue;
        const rows = rowsBySide[p.side];
        const still = rows.find(r => Math.abs(n(r[0]) - p.price) <= tolOf(p.price));
        if (still) {
          const usd = n(still[0]) * n(still[1]);
          if (usd >= p.usd * 0.25) {            // уровень просто стал меньше порога — продолжаем следить
            next.set(key, { ...p, amount: n(still[1]), usd, lastSeen: now, observations: p.observations + 1 });
            continue;
          }
        }
        const twin = fresh.find(f => !moved.has(f) && f.side === p.side && Math.abs(f.price - p.price) / p.price < 0.003 && f.usd >= p.usd * 0.5 && f.usd <= p.usd * 2);
        const takerSide = p.side === 'BID' ? 'sell' : 'buy';
        const tradedUsd = tradesAt(p.price, takerSide);
        const filled = tradedUsd >= p.usd * 0.4;
        if (twin) {
          moved.add(twin);
          this.pushEvent({ ...base, type: 'ORDER_MOVED', classification: 'Крупная заявка переместилась по цене', side: p.side, price: twin.price, usd: twin.usd, confidence: 'Низкая', details: `Уровень сместился с ${p.price} на ${twin.price}. Это может быть перестановка заявки или изменение агрегированного уровня.` });
          next.set(`${twin.side}:${twin.price.toPrecision(10)}`, { ...twin, firstSeen: p.firstSeen, lastSeen: now, observations: p.observations + 1, lastReported: p.lastReported || 0, lastChangeReported: 0 });
        } else if (filled) {
          this.pushEvent({ ...base, type: 'LEVEL_REMOVED_WITH_TRADES', classification: 'Уровень исчез, на его цене прошли встречные сделки', side: p.side, price: p.price, usd: p.usd, executedUsd: tradedUsd, confidence: coverageOk ? 'Средняя' : 'Низкая', details: `Сделки на цене уровня за ${gapSec} с между снимками ≈ ${tradedUsd.toFixed(0)} USDT.${coverageOk ? '' : ' Лента сделок могла не покрыть весь интервал.'}` });
        } else {
          this.pushEvent({ ...base, type: 'ORDER_PULLED', classification: 'Крупная заявка исчезла без подтверждения исполнения', side: p.side, price: p.price, usd: p.usd, executedUsd: tradedUsd, confidence: 'Низкая', details: `Между снимками прошло ${gapSec} с — быстрые изменения REST мог пропустить. Возможна отмена (в т.ч. spoofing).` });
        }
      }
    }

    // 5) действительно новые уровни (после базовой линии)
    for (const level of fresh) {
      if (moved.has(level)) continue;
      const key = `${level.side}:${level.price.toPrecision(10)}`;
      next.set(key, { ...level, firstSeen: now, lastSeen: now, observations: 1, lastReported: 0, lastChangeReported: 0 });
      if (initialized && level.usd >= this.minOrderUsd * 2) {
        this.pushEvent({ ...base, type: 'WHALE_APPEARED', classification: 'Крупная заявка появилась', side: level.side, price: level.price, usd: level.usd, confidence: 'Наблюдение', details: 'Новый крупный уровень. Сам по себе не подтверждает намерение участника.' });
      }
    }

    this.states.set(pairKey, { levels: next, lastAt: now });
  }

  updateLevel(base, next, key, prior, level, now, { tradesAt, coverageOk, initialized }) {
    const state = { ...level, firstSeen: prior.firstSeen, lastSeen: now, observations: prior.observations + 1, lastReported: prior.lastReported || 0, lastChangeReported: prior.lastChangeReported || 0 };
    next.set(key, state);
    if (!initialized) return;

    // уменьшение объёма: исполнение или отмена?
    const delta = prior.amount - level.amount;
    const expected = Math.max(0, delta) * level.price;
    if (delta > 0 && expected >= this.minOrderUsd * 0.25 && (!prior.lastChangeReported || now - prior.lastChangeReported > 12000)) {
      const takerSide = level.side === 'BID' ? 'sell' : 'buy';
      const executedUsd = tradesAt(level.price, takerSide);
      const ratio = Math.min(1, executedUsd / expected);
      const filled = ratio >= 0.5;
      state.lastChangeReported = now;
      this.pushEvent({
        ...base, type: filled ? 'EXECUTION_EVIDENCE' : 'SIZE_REDUCED',
        classification: filled ? 'Есть признаки исполнения крупной заявки' : 'Объём заявки уменьшился без достаточного подтверждения сделками',
        side: level.side, price: level.price, usd: level.usd, executedUsd,
        confidence: filled ? (coverageOk ? 'Средняя' : 'Низкая') : 'Низкая',
        details: `Уменьшение уровня ≈ ${expected.toFixed(0)} USDT; встречные сделки ровно на этой цене ≈ ${executedUsd.toFixed(0)} USDT (${Math.round(ratio * 100)}%).${coverageOk ? '' : ' Лента сделок могла не покрыть весь интервал между снимками.'}`
      });
    }

    // удержание: считаем снимки, а не «секунды жизни» — между снимками уровень мог исчезнуть и вернуться
    const lifetime = now - prior.firstSeen;
    if (state.observations >= 3 && lifetime >= 20000 && level.usd >= this.minOrderUsd * 2 && (!prior.lastReported || now - prior.lastReported > 60000)) {
      state.lastReported = now;
      this.pushEvent({
        ...base, type: 'RESTING_LARGE_ORDER', classification: 'Крупная заявка удерживается',
        side: level.side, price: level.price, usd: level.usd, durationSec: Math.round(lifetime / 1000), confidence: 'Наблюдение',
        details: `Уровень виден в ${state.observations} снимках за ≈ ${Math.round(lifetime / 1000)} с (между снимками ≈ ${base.snapshotGapSec} с).`
      });
    }
  }
}

module.exports = { WhaleTracker };
