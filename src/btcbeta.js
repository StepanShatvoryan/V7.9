'use strict';
// Вкладка «Изменение BTC»: как монеты двигаются вслед за биткоином.
// Для каждой монеты по закрытым свечам считаем:
//   корреляцию с BTC (насколько синхронно ходит), бету (во сколько раз сильнее/слабее),
//   отдельно бету на росте BTC и на падении BTC, долю свечей, где направление совпало,
//   запаздывание (корреляция с BTC предыдущей свечи) и текущее отставание от BTC.
// Это статистика по прошлому: оценка, а не прогноз и не торговая рекомендация.

const A = require('./analysis');
const { num } = A;

const TIMEFRAMES = {
  '1m': { ms: 60e3, bars: 300, label: '5 часов', ttlMs: 60e3 },
  '5m': { ms: 5 * 60e3, bars: 288, label: '1 день', ttlMs: 2 * 60e3 },
  '15m': { ms: 15 * 60e3, bars: 192, label: '2 дня', ttlMs: 3 * 60e3 },
  '1h': { ms: 60 * 60e3, bars: 168, label: '7 дней', ttlMs: 10 * 60e3 },
  '4h': { ms: 4 * 60 * 60e3, bars: 180, label: '30 дней', ttlMs: 30 * 60e3 },
  '1d': { ms: 24 * 60 * 60e3, bars: 90, label: '90 дней', ttlMs: 60 * 60e3 }
};
const MIN_BARS = 40;          // меньше — корреляция слишком шумная
const RECENT_BARS = 3;        // окно «отставания» от BTC

// ---------- чистые функции ----------

// Лог-доходности закрытых свечей: Map(время свечи → ln(close_t / close_{t-1})).
function logReturns(candles) {
  const out = new Map();
  for (let i = 1; i < (candles || []).length; i++) {
    const prev = num(candles[i - 1][4]), cur = num(candles[i][4]);
    if (prev > 0 && cur > 0) out.set(num(candles[i][0]), Math.log(cur / prev));
  }
  return out;
}

// Только общие свечи (у монеты могут быть пропуски или более короткая история).
function align(btcRet, coinRet) {
  const ts = [...btcRet.keys()].filter(t => coinRet.has(t)).sort((a, b) => a - b);
  return { ts, x: ts.map(t => btcRet.get(t)), y: ts.map(t => coinRet.get(t)) };
}

const mean = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);

function pearson(x, y) {
  const n = Math.min(x.length, y.length);
  if (n < 3) return 0;
  const mx = mean(x.slice(0, n)), my = mean(y.slice(0, n));
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
}

// Обычная регрессия y = alpha + beta·x: бета, R², разброс остатков (σ), всё в долях за свечу.
function regress(x, y) {
  const n = Math.min(x.length, y.length);
  const mx = mean(x), my = mean(y);
  let sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; }
  const beta = sxx > 0 ? sxy / sxx : 0;
  const alpha = my - beta * mx;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += (y[i] - alpha - beta * x[i]) ** 2;
  const corr = pearson(x, y);
  return { beta, alpha, corr, r2: corr * corr, residSd: n > 2 ? Math.sqrt(ss / (n - 2)) : 0 };
}

// Бета только по свечам, где BTC рос (sign = 1) или падал (sign = -1). Регрессия через ноль:
// «когда BTC сделал x, монета в среднем сделала beta·x». Крупные движения BTC весят больше —
// это и нужно для вопроса «что будет, если BTC сдвинется».
function conditionalBeta(x, y, sign, minPoints = 10) {
  let sxy = 0, sxx = 0, n = 0;
  for (let i = 0; i < x.length; i++) {
    if (Math.sign(x[i]) !== sign) continue;
    sxy += x[i] * y[i]; sxx += x[i] * x[i]; n++;
  }
  return n >= minPoints && sxx > 0 ? { beta: sxy / sxx, n } : { beta: null, n };
}

// Доля заметных свечей BTC (|x| ≥ половины σ), на которых монета пошла в ту же сторону.
function hitRate(x, y) {
  const sd = Math.sqrt(mean(x.map(v => v * v)) - mean(x) ** 2) || 0;
  const thr = sd * 0.5;
  let hit = 0, total = 0;
  for (let i = 0; i < x.length; i++) {
    if (Math.abs(x[i]) < thr || x[i] === 0) continue;
    total++;
    if (Math.sign(y[i]) === Math.sign(x[i])) hit++;
  }
  return total ? hit / total : null;
}

// Запаздывание: корреляция движения монеты со СЛЕДУЮЩЕЙ свечой после движения BTC.
function lagCorrelation(x, y) {
  if (x.length < 4) return 0;
  return pearson(x.slice(0, -1), y.slice(1));
}

// V7.4: задержка за BTC. Для сдвигов k = 0…maxLag свечей считаем, какую часть движения BTC
// монета проходит в ту же свечу (k = 0) и сколько догоняет в следующие (бета_k = cov(BTC_t, монета_t+k) / var(BTC)).
//  · «следует на» = сумма значимых положительных бет_k — во сколько раз монета в итоге повторяет движение BTC;
//  · «в ту же свечу» = доля бета_0 в этой сумме;
//  · «средняя задержка» = Σ k·бета_k / Σ бета_k (в свечах) × длина свечи — дробная, поэтому видно и 20 с на 1m;
//  · «точность» = лучшая корреляция по сдвигам. Свечи сопоставляются по времени открытия, так что BTC
//    и монета могут быть с разных бирж (Bybit BTC → MEXC BNB).
function lagStats(btcRet, coinRet, tfMs, maxLag = 5) {
  const ts = [...btcRet.keys()].sort((a, b) => a - b);
  const betas = [], corrs = [], ns = [];
  for (let k = 0; k <= maxLag; k++) {
    const x = [], y = [];
    for (const t of ts) {
      const yv = coinRet.get(t + k * tfMs);
      if (yv !== undefined) { x.push(btcRet.get(t)); y.push(yv); }
    }
    ns.push(x.length);
    if (x.length < 10) { betas.push(0); corrs.push(0); continue; }
    const mx = mean(x), my = mean(y);
    let sxy = 0, sxx = 0;
    for (let i = 0; i < x.length; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; }
    betas.push(sxx > 0 ? sxy / sxx : 0);
    corrs.push(pearson(x, y));
  }
  // шумовые сдвиги не считаем: догон учитывается подряд со следующей свечи, пока корреляция сдвига
  // выше уровня случайности (3/√n); первый незначимый сдвиг обрывает догон
  const noise = 3 / Math.sqrt(Math.max(ns[0], 1));
  const pos = betas.map(() => 0);
  pos[0] = Math.max(0, betas[0]);
  for (let k = 1; k < betas.length; k++) { if (corrs[k] >= noise && betas[k] > 0) pos[k] = betas[k]; else break; }
  const total = pos.reduce((s, b) => s + b, 0);
  let best = 0;
  for (let k = 1; k < corrs.length; k++) if (corrs[k] > corrs[best]) best = k;
  const avgLagBars = total > 0 ? pos.reduce((s, b, k) => s + k * b, 0) / total : null;
  return {
    betas: betas.map(b => round(b, 3)), corrs: corrs.map(c => round(c, 3)), n: ns[0],
    followBeta: round(total, 3),                                   // при движении BTC на 1% монета в итоге проходит ≈ followBeta %
    sameBarShare: total > 0 ? round(pos[0] / total, 3) : null,
    avgLagBars: avgLagBars === null ? null : round(avgLagBars, 3),
    avgLagSec: avgLagBars === null ? null : Math.round((avgLagBars * tfMs) / 1000),
    bestLag: best, bestLagSec: Math.round((best * tfMs) / 1000), bestCorr: round(corrs[best], 3)
  };
}

const toPct = logR => (Math.exp(logR) - 1) * 100;
const fromPct = pct => Math.log(1 + pct / 100);

function confidenceOf(corr, n) {
  const c = Math.abs(corr);
  if (c >= 0.75 && n >= 80) return { level: 'high', label: 'Высокая' };
  if (c >= 0.5 && n >= MIN_BARS) return { level: 'medium', label: 'Средняя' };
  return { level: 'low', label: 'Низкая' };
}

// Ожидаемое движение монеты при движении BTC на btcPct (%), с асимметричной бетой.
function expectedMove(row, btcPct) {
  const b = btcPct >= 0 ? (row.betaUp ?? row.beta) : (row.betaDown ?? row.beta);
  const mid = toPct(b * fromPct(btcPct));
  const spread = row.residPct || 0;
  return { pct: mid, low: mid - spread, high: mid + spread, beta: b };
}

// Полная статистика пары монета/BTC по свечам одного таймфрейма.
function analyzeCoin(btcCandles, coinCandles, { recentBars = RECENT_BARS, minBars = MIN_BARS, tfMs = 0, maxLag = 5 } = {}) {
  const btcR = logReturns(btcCandles), coinR = logReturns(coinCandles);
  const { ts, x, y } = align(btcR, coinR);
  if (x.length < minBars) return null;
  const reg = regress(x, y);
  const up = conditionalBeta(x, y, 1), down = conditionalBeta(x, y, -1);
  const k = Math.min(recentBars, x.length);
  const btcRecent = x.slice(-k).reduce((s, v) => s + v, 0);
  const coinRecent = y.slice(-k).reduce((s, v) => s + v, 0);
  const bRecent = btcRecent >= 0 ? (up.beta ?? reg.beta) : (down.beta ?? reg.beta);
  const gap = coinRecent - bRecent * btcRecent;                     // >0 — монета опередила, <0 — отстала
  const sdY = Math.sqrt(mean(y.map(v => v * v)) - mean(y) ** 2) || 0;
  const conf = confidenceOf(reg.corr, x.length);
  return {
    n: x.length, from: ts[0], to: ts[ts.length - 1],
    corr: round(reg.corr, 3), r2: round(reg.r2, 3),
    beta: round(reg.beta, 3), betaUp: up.beta === null ? null : round(up.beta, 3), betaDown: down.beta === null ? null : round(down.beta, 3),
    upBars: up.n, downBars: down.n,
    hitRate: hitRate(x, y) === null ? null : round(hitRate(x, y), 3),
    lagCorr: round(lagCorrelation(x, y), 3),
    residPct: round(toPct(reg.residSd), 3),
    volPct: round(toPct(sdY), 3),
    recent: { bars: k, btcPct: round(toPct(btcRecent), 3), coinPct: round(toPct(coinRecent), 3), gapPct: round(toPct(gap), 3) },
    lag: tfMs > 0 ? lagStats(btcR, coinR, tfMs, maxLag) : null,
    confidence: conf.level, confidenceLabel: conf.label
  };
}

function round(v, d) { return Number.isFinite(v) ? Number(v.toFixed(d)) : null; }

// ---------- сервис: загрузка свечей с биржи ----------

function findBtcSymbol(markets, market) {
  const want = market === 'swap' ? ['BTC/USDT:USDT', 'BTC/USDC:USDC'] : ['BTC/USDT', 'BTC/USDC'];
  for (const s of want) if (markets[s] && markets[s].active !== false) return s;
  const m = Object.values(markets).find(v => v.base === 'BTC' && v.quote === 'USDT' && v.active !== false &&
    (market === 'swap' ? (v.swap || v.contract) && v.linear !== false : v.spot === true));
  return m ? m.symbol : null;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

class BtcCorrelation {
  // getClient(exchange, market) → ccxt-клиент с загруженными рынками
  constructor({ getClient, log = () => {}, now = () => Date.now() }) {
    this.getClient = getClient;
    this.log = log;
    this.now = now;
    this.cache = new Map();
    this.inflight = new Map();
  }

  // btcExchange/btcMarket — откуда брать BTC (по умолчанию та же биржа и тот же рынок, что у монет).
  async compute({ exchange, market = 'swap', tf = '1h', top = 40, force = false, btcExchange = null, btcMarket = null }) {
    const T = TIMEFRAMES[tf] || TIMEFRAMES['1h'];
    const tfKey = TIMEFRAMES[tf] ? tf : '1h';
    const mk = market === 'spot' ? 'spot' : 'swap';
    const n = Math.max(5, Math.min(100, Math.round(num(top) || 40)));
    const bEx = btcExchange || exchange;
    const bMk = btcMarket === 'spot' || btcMarket === 'swap' ? btcMarket : mk;
    const key = `${exchange}:${mk}:${tfKey}:${n}:${bEx}:${bMk}`;
    const hit = this.cache.get(key);
    if (!force && hit && this.now() - hit.at < T.ttlMs) return { ...hit.result, cached: true };
    if (this.inflight.has(key)) return this.inflight.get(key);
    const job = this._compute(exchange, mk, tfKey, T, n, bEx, bMk)
      .then(result => { if (result.ok) this.cache.set(key, { at: this.now(), result }); return result; })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  async _compute(exchange, market, tf, T, top, btcExchange = exchange, btcMarket = market) {
    const client = await this.getClient(exchange, market);
    const markets = client.markets || {};
    const cross = btcExchange !== exchange || btcMarket !== market;
    const btcClient = cross ? await this.getClient(btcExchange, btcMarket) : client;
    const btcSymbol = findBtcSymbol(btcClient.markets || {}, btcMarket);
    if (!btcSymbol) return { ok: false, error: `На ${btcExchange} (${btcMarket === 'swap' ? 'futures' : 'spot'}) нет пары BTC/USDT.` };

    const tickers = await client.fetchTickers();
    const btcTickers = cross ? await btcClient.fetchTickers([btcSymbol]).catch(() => ({})) : tickers;
    const universe = Object.entries(tickers)
      .filter(([symbol]) => {
        const m = markets[symbol];
        // BTC с другой биржи/рынка оставляем: видно, на сколько BTC здесь отстаёт от BTC там
        if (!m || m.active === false || m.quote !== 'USDT' || (m.base === 'BTC' && !cross) || !A.isTradableBase(m.base)) return false;
        return market === 'spot' ? m.spot === true : (m.swap || m.contract) && m.linear !== false;
      })
      .sort((a, b) => A.quoteVolumeOf(b[1]) - A.quoteVolumeOf(a[1]))
      .slice(0, top);

    const now = this.now();
    const loadFrom = async (c, symbol) => A.dropForming(await c.fetchOHLCV(symbol, tf, undefined, T.bars + 2), T.ms, now);
    const load = symbol => loadFrom(client, symbol);
    const btc = await loadFrom(btcClient, btcSymbol);
    if (btc.length < MIN_BARS + 1) return { ok: false, error: `Мало свечей BTC (${btc.length}).` };

    let failed = 0;
    const rows = (await mapLimit(universe, 4, async ([symbol, t]) => {
      try {
        const stats = analyzeCoin(btc, await load(symbol), { tfMs: T.ms });
        if (!stats) return null;
        const m = markets[symbol];
        return { symbol, base: m.base, market, exchange, last: num(t.last), change24h: Number.isFinite(Number(t.percentage)) ? Number(t.percentage) : null, quoteVolume: Math.round(A.quoteVolumeOf(t)), ...stats };
      } catch (e) { failed++; return null; }
    })).filter(Boolean).sort((a, b) => b.corr - a.corr);
    if (failed) this.log(`BTC-корреляция ${exchange}/${market}: свечи не получены для ${failed} монет`, 'warn');

    const bt = btcTickers[btcSymbol] || {};
    const btcRet = [...logReturns(btc).values()];
    const k = Math.min(RECENT_BARS, btcRet.length);
    const strong = rows.filter(r => r.corr >= 0.7).length;
    return {
      ok: true, exchange, market, tf, tfMs: T.ms, window: T.label, bars: T.bars, generatedAt: new Date(now).toISOString(),
      btcSource: { exchange: btcExchange, market: btcMarket, cross },
      btc: {
        symbol: btcSymbol, exchange: btcExchange, market: btcMarket, last: num(bt.last) || num(btc[btc.length - 1][4]),
        change24h: Number.isFinite(Number(bt.percentage)) ? Number(bt.percentage) : null,
        lastBarPct: round(toPct(btcRet[btcRet.length - 1] || 0), 3),
        recentPct: round(toPct(btcRet.slice(-k).reduce((s, v) => s + v, 0)), 3), recentBars: k,
        volPct: round(toPct(Math.sqrt(mean(btcRet.map(v => v * v)) - mean(btcRet) ** 2) || 0), 3)
      },
      summary: { coins: rows.length, strong, avgCorr: rows.length ? round(mean(rows.map(r => r.corr)), 3) : null, failed },
      rows
    };
  }
}

module.exports = {
  TIMEFRAMES, MIN_BARS, logReturns, align, pearson, regress, conditionalBeta, hitRate, lagCorrelation, lagStats,
  analyzeCoin, expectedMove, confidenceOf, findBtcSymbol, toPct, fromPct, BtcCorrelation
};
