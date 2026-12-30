'use strict';
// Чистые функции анализа рынка (без сети) — их легко тестировать.

const num = x => Number.isFinite(Number(x)) ? Number(x) : 0;
const TF_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3 };

function emaLast(values, period) {
  if (!values.length) return 0;
  const n = Math.min(period, values.length);
  const k = 2 / (period + 1);
  let e = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

// Убираем ещё не закрытую (формирующуюся) свечу, чтобы объём/ATR не занижались.
function dropForming(candles, tfMs, now = Date.now()) {
  if (!Array.isArray(candles) || !candles.length) return [];
  const last = candles[candles.length - 1];
  return num(last[0]) + tfMs > now ? candles.slice(0, -1) : candles.slice();
}

// 1 — вверх, -1 — вниз, 0 — мало данных.
function trendOf(candles) {
  if (!candles || candles.length < 25) return 0;
  const closes = candles.map(c => num(c[4]));
  return emaLast(closes, 9) >= emaLast(closes, 21) ? 1 : -1;
}

function atr(candles, period = 14) {
  if (!candles || candles.length < 3) return 0;
  const slice = candles.slice(-(period + 1));
  const trs = [];
  for (let i = 1; i < slice.length; i++) {
    const high = num(slice[i][2]), low = num(slice[i][3]), prevClose = num(slice[i - 1][4]);
    trs.push(Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose)));
  }
  return trs.reduce((a, b) => a + b, 0) / Math.max(trs.length, 1);
}

function volumeRatio(closedCandles, lookback = 20) {
  if (!closedCandles || closedCandles.length < lookback + 1) return 1;
  const vols = closedCandles.map(c => num(c[5]));
  const last = vols[vols.length - 1];
  const avg = vols.slice(-(lookback + 1), -1).reduce((a, b) => a + b, 0) / lookback;
  return avg > 0 ? last / avg : 1;
}

// Шаг цены (tick), оценённый по ценам стакана.
function estimateTick(book) {
  let tick = Infinity;
  for (const rows of [book.bids || [], book.asks || []]) {
    for (let i = 1; i < rows.length; i++) {
      const d = Math.abs(num(rows[i][0]) - num(rows[i - 1][0]));
      if (d > 0 && d < tick) tick = d;
    }
  }
  return Number.isFinite(tick) ? Number(tick.toPrecision(6)) : 0;   // убираем артефакты float (1 - 0.99)
}

// Сравниваем bid и ask в ОДНОМ ценовом диапазоне вокруг mid.
// Раньше суммировались все уровни, и более «широкая» сторона выглядела сильнее.
// V5: maxRange (в цене) ограничивает окно сверху — дальние заявки за 1.5 ATR почти не влияют
// на ближайшее движение, но в глубоком стакане перевешивали бы ближние.
function balancedDepth(book, { maxRange = Infinity } = {}) {
  const bids = book.bids || [], asks = book.asks || [];
  if (!bids.length || !asks.length) return null;
  const bestBid = num(bids[0][0]), bestAsk = num(asks[0][0]);
  if (!bestBid || !bestAsk) return null;
  const mid = (bestBid + bestAsk) / 2;
  const lowBid = num(bids[bids.length - 1][0]), highAsk = num(asks[asks.length - 1][0]);
  const common = Math.min(mid - lowBid, highAsk - mid);
  const range = maxRange > 0 && maxRange < common ? maxRange : common;
  let bidUsd = 0, askUsd = 0, totalBid = 0, totalAsk = 0;
  for (const [p, a] of bids) { const usd = num(p) * num(a); totalBid += usd; if (mid - num(p) <= range) bidUsd += usd; }
  for (const [p, a] of asks) { const usd = num(p) * num(a); totalAsk += usd; if (num(p) - mid <= range) askUsd += usd; }
  return {
    mid, bestBid, bestAsk,
    spreadPct: ((bestAsk - bestBid) / mid) * 100,
    bidUsd, askUsd, totalBid, totalAsk,
    imbalance: (bidUsd - askUsd) / Math.max(bidUsd + askUsd, 1e-9),
    rangePct: (range / mid) * 100
  };
}

// Крупные уровни стакана относительно типичного размера уровня.
function findWalls(book, mid, { minUsd = 5000, multiple = 4, top = 4 } = {}) {
  const out = { bids: [], asks: [] };
  for (const [key, rows] of [['bids', book.bids || []], ['asks', book.asks || []]]) {
    const usd = rows.map(r => num(r[0]) * num(r[1])).filter(x => x > 0).sort((a, b) => a - b);
    if (!usd.length) continue;
    const median = usd[Math.floor(usd.length / 2)];
    const threshold = Math.max(minUsd, median * multiple);
    out[key] = rows
      .map(r => ({ price: num(r[0]), size: num(r[1]), usd: num(r[0]) * num(r[1]) }))
      .filter(l => l.usd >= threshold)
      .map(l => ({ ...l, multiple: median ? l.usd / median : 0, distPct: ((l.price - mid) / mid) * 100 }))
      .sort((a, b) => b.usd - a.usd)
      .slice(0, top);
  }
  return out;
}

// Накопленная глубина для графика (не более maxPoints точек на сторону).
function depthCurve(book, maxPoints = 30) {
  const build = rows => {
    let cum = 0;
    const pts = rows.map(r => { cum += num(r[0]) * num(r[1]); return [num(r[0]), cum]; });
    if (pts.length <= maxPoints) return pts;
    const step = pts.length / maxPoints;
    return Array.from({ length: maxPoints }, (_, i) => pts[Math.min(pts.length - 1, Math.floor(i * step))]);
  };
  return { bids: build(book.bids || []), asks: build(book.asks || []) };
}

// Уровни поддержки/сопротивления по пивотам свечей, близкие кластеры объединяются.
function swingLevels(candles, { left = 3, right = 3, tolPct = 0.15 } = {}) {
  const highs = [], lows = [];
  for (let i = left; i < candles.length - right; i++) {
    const h = num(candles[i][2]), l = num(candles[i][3]);
    let isHigh = true, isLow = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (num(candles[j][2]) >= h) isHigh = false;
      if (num(candles[j][3]) <= l) isLow = false;
    }
    if (isHigh) highs.push(h);
    if (isLow) lows.push(l);
  }
  const cluster = arr => {
    const sorted = arr.slice().sort((a, b) => a - b);
    const out = [];
    for (const p of sorted) {
      const last = out[out.length - 1];
      if (last && Math.abs(p - last.price) / last.price * 100 <= tolPct) {
        last.price = (last.price * last.touches + p) / (last.touches + 1);
        last.touches += 1;
      } else out.push({ price: p, touches: 1 });
    }
    return out;
  };
  return { highs: cluster(highs), lows: cluster(lows) };
}

function tradeFlow(trades, now = Date.now()) {
  let buy = 0, sell = 0, first = Infinity, last = 0;
  for (const t of trades || []) {
    const usd = num(t.cost) || num(t.price) * num(t.amount);
    if (t.side === 'buy') buy += usd;
    else if (t.side === 'sell') sell += usd;
    const ts = num(t.timestamp);
    if (ts) { first = Math.min(first, ts); last = Math.max(last, ts); }
  }
  return {
    buyUsd: buy, sellUsd: sell,
    imbalance: (buy - sell) / Math.max(buy + sell, 1e-9),
    spanSec: Number.isFinite(first) && last ? Math.max(0, (Math.min(last, now) - first) / 1000) : 0,
    count: (trades || []).length
  };
}

// Эвристическая оценка совпадения факторов 0..99 для направления d (1 — long, -1 — short).
function scoreDirection({ direction: d, imbalance, trend, change5, change20, volumeRatio: vr, takerImbalance }) {
  let s = 50;
  s += d * imbalance * 18;
  s += (trend === d ? 9 : -5);
  s += Math.max(-6, Math.min(6, d * change5 * 1.5));
  s += Math.max(-5, Math.min(5, d * change20 * 0.6));
  s += Math.max(-2, Math.min(8, (vr - 1) * 4));
  s += d * takerImbalance * 12;
  return Math.max(0, Math.min(99, s));
}

// ---------- V5: приведение данных бирж к единому виду ----------

// ccxt отдаёт объём стакана фьючерсов в КОНТРАКТАХ (OKX BTC = 0.01 BTC, Gate BTC = 0.0001 BTC,
// KuCoin/MEXC/HTX — тоже не 1). Без пересчёта USD-объёмы стакана, стены и пороги Whale
// получались в десятки-тысячи раз неверными. Приводим объём к монете: amount × contractSize.
function contractMultiplier(info) {
  if (!info || !(info.contract || info.swap || info.future)) return 1;
  if (info.inverse) return 1;                       // инверсные контракты не используются сканером
  const cs = num(info.contractSize);
  return cs > 0 ? cs : 1;
}

function normalizeBook(book, info) {
  if (!book) return book;
  const k = contractMultiplier(info);
  if (k === 1) return book;
  const conv = rows => (rows || []).map(r => [num(r[0]), num(r[1]) * k]);
  return { ...book, bids: conv(book.bids), asks: conv(book.asks), contractSize: k };
}

// Допустимая глубина запроса стакана. В V4 везде передавалось 50, а ccxt для KuCoin принимает
// только 20/100, для HTX spot — 5/10/20/150: запрос падал, и эти биржи не анализировались.
const BOOK_LIMITS = {
  binance: { spot: 100, swap: 100 }, binanceusdm: { spot: 100, swap: 100 },
  bybit: { spot: 50, swap: 200 },
  okx: { spot: 100, swap: 100 },
  gateio: { spot: 100, swap: 100 }, gate: { spot: 100, swap: 100 },
  mexc: { spot: 100, swap: 100 },
  bitget: { spot: 100, swap: 50 },
  kucoin: { spot: 100, swap: 100 }, kucoinfutures: { spot: 100, swap: 100 },
  htx: { spot: 150, swap: 150 }, huobi: { spot: 150, swap: 150 }
};
function bookLimitFor(exchangeId, market) {
  const row = BOOK_LIMITS[String(exchangeId || '').toLowerCase()];
  return row ? row[market === 'swap' ? 'swap' : 'spot'] : 50;
}

// Funding у бирж начисляется раз в 1, 4 или 8 часов. Пороги считаем в «8-часовом» эквиваленте,
// иначе 0.03% за час (= 0.24% за 8 ч) выглядело бы безобидно.
function intervalHours(interval) {
  const m = String(interval || '').match(/^(\d+)\s*([mhd])$/i);
  if (!m) return 8;
  const v = Number(m[1]), u = m[2].toLowerCase();
  const h = u === 'm' ? v / 60 : u === 'd' ? v * 24 : v;
  return h > 0 ? h : 8;
}
function fundingPer8h(rate, interval) {
  if (!Number.isFinite(rate)) return null;
  return rate * (8 / intervalHours(interval));
}

// Стейблкоины, обёртки и плечевые токены — не «монеты» для сигналов и корреляций.
const STABLES = new Set(['USDT', 'USDC', 'FDUSD', 'TUSD', 'BUSD', 'DAI', 'USDP', 'USDD', 'PYUSD', 'USDE', 'USD1', 'EURC', 'EUR', 'EURI', 'AEUR', 'USTC', 'UST', 'FRAX', 'LUSD', 'GUSD', 'SUSD', 'RLUSD', 'USDS', 'XAUT', 'PAXG', 'WBTC', 'WETH', 'STETH', 'WBETH', 'BFUSD', 'USDQ', 'USDR', 'BGUSD', 'TRY', 'BRL']);
function isTradableBase(base) {
  const b = String(base || '').toUpperCase();
  if (!b || STABLES.has(b)) return false;
  if (/^(BTC|ETH|BNB|XRP|ADA|DOT|LINK|LTC|TRX|EOS|XLM|SXP|FIL|YFI|AAVE|UNI|SUSHI|1INCH|BCH|XTZ)(UP|DOWN|BULL|BEAR)$/.test(b)) return false;   // BTCUP, ETHBEAR
  if (/^[A-Z0-9]{2,}[2-5][LS]$/.test(b)) return false;   // ETH3L, SOL5S (плечевые токены Gate/MEXC/KuCoin)
  return true;
}

// Объём торгов в котируемой валюте; часть бирж не отдаёт quoteVolume — считаем из baseVolume.
function quoteVolumeOf(t) {
  const q = num(t && t.quoteVolume);
  if (q > 0) return q;
  const b = num(t && t.baseVolume), p = num(t && (t.last || t.close || t.vwap));
  return b > 0 && p > 0 ? b * p : 0;
}

// Комиссия по умолчанию (за одну сторону, %), если пользователь не задал свою.
const DEFAULT_FEE_PCT = { spot: 0.1, swap: 0.06 };
// V7: свою комиссию можно задать в .env (FEE_SPOT_PCT / FEE_SWAP_PCT) — от неё зависит минимальный стоп.
function feePctFor(market) {
  const key = market === 'swap' ? 'swap' : 'spot';
  const env = Number(process.env[key === 'swap' ? 'FEE_SWAP_PCT' : 'FEE_SPOT_PCT']);
  return Number.isFinite(env) && env >= 0 && process.env[key === 'swap' ? 'FEE_SWAP_PCT' : 'FEE_SPOT_PCT'] !== '' ? Math.min(1, env) : DEFAULT_FEE_PCT[key];
}

// V7: монета из символа ccxt: 'BTC/USDT:USDT' → 'BTC'. Нужна, чтобы считать один сигнал на монету, а не на каждую биржу.
function baseOf(symbol) {
  return String(symbol || '').split('/')[0].toUpperCase();
}

function decimalsOf(x) {
  if (!x || !Number.isFinite(x)) return 8;
  const s = x.toExponential();
  const [m, e] = s.split('e');
  const mantissaDecimals = (m.split('.')[1] || '').length;
  return Math.max(0, Math.min(12, mantissaDecimals - Number(e)));
}

function roundToTick(price, tick, mode = 'nearest') {
  if (!tick) return Number(price.toPrecision(8));
  const q = price / tick;
  const n = mode === 'up' ? Math.ceil(q - 1e-9) : mode === 'down' ? Math.floor(q + 1e-9) : Math.round(q);
  return Number((n * tick).toFixed(decimalsOf(tick)));
}

function fmtPrice(x) {
  if (!Number.isFinite(x)) return '—';
  const a = Math.abs(x);
  const d = a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : a >= 0.01 ? 6 : 8;
  return x.toFixed(d).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

module.exports = {
  num, TF_MS, emaLast, dropForming, trendOf, atr, volumeRatio, estimateTick,
  balancedDepth, findWalls, depthCurve, swingLevels, tradeFlow, scoreDirection,
  decimalsOf, roundToTick, fmtPrice,
  contractMultiplier, normalizeBook, bookLimitFor, intervalHours, fundingPer8h,
  STABLES, isTradableBase, quoteVolumeOf, DEFAULT_FEE_PCT, feePctFor, baseOf
};
