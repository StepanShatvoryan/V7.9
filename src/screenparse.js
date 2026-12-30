'use strict';
// Разбор текста, полученного OCR: пара, биржа, SPOT/FUTURES, строки стакана.

const EXCHANGE_NAMES = [
  ['bybit', 'bybit'], ['mexc', 'mexc'], ['gateio', 'gateio'], ['bitget', 'bitget'],
  ['kucoin', 'kucoin'], ['htx', 'htx'], ['binance', 'binance'], ['okx', 'okx']
];

function lev(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return dp[a.length][b.length];
}

function detectExchange(text) {
  const t = String(text || '').toLowerCase();
  if (/gate\.?\s?io|gate\b/.test(t)) return { id: 'gateio', confidence: 0.9 };
  if (/huobi/.test(t)) return { id: 'htx', confidence: 0.9 };
  if (/okex/.test(t)) return { id: 'okx', confidence: 0.9 };
  for (const [id, name] of EXCHANGE_NAMES) {
    if (new RegExp(`\\b${name}\\b`).test(t) || (name.length >= 5 && t.includes(name))) return { id, confidence: 0.9 };
  }
  // нечёткое совпадение (OCR: «Bybtt», «Kucoln»)
  const tokens = t.match(/[a-z]{4,10}/g) || [];
  for (const tok of tokens) {
    for (const [id, name] of EXCHANGE_NAMES) {
      if (name.length >= 5 && Math.abs(tok.length - name.length) <= 1 && lev(tok, name) <= 1) return { id, confidence: 0.6 };
    }
  }
  return { id: null, confidence: 0 };
}

const STOP_BASES = new Set(['VOL', 'VOLUME', 'PRICE', 'AMOUNT', 'TOTAL', 'SIZE', 'SUM', 'QTY', 'TURNOVER', 'MARGIN', 'FEE', 'BALANCE',
  'AVAILABLE', 'EQUITY', 'FUNDING', 'PNL', 'VALUE', 'USD', 'COST', 'ORDER', 'TRADE', 'BUY', 'SELL', 'MARK', 'INDEX', 'LAST', 'OPEN', 'CLOSE', 'HIGH', 'LOW', 'CHANGE']);

// Возвращает кандидатов [{base, quote, score}] по убыванию уверенности.
function detectSymbols(text) {
  const up = String(text || '').toUpperCase();
  const re = /([A-Z0-9]{2,15})(\s*)[\/\-_:]?(\s*)(USDT|USDC)/g;
  const found = new Map();
  let m;
  while ((m = re.exec(up))) {
    const base = m[1], quote = m[4];
    if (STOP_BASES.has(base) || /^\d+$/.test(base)) continue;
    const tight = !m[2] && !m[3];
    const key = `${base}/${quote}`;
    found.set(key, (found.get(key) || 0) + (tight ? 2 : 1));
  }
  return [...found.entries()].map(([k, score]) => { const [base, quote] = k.split('/'); return { base, quote, score }; }).sort((a, b) => b.score - a.score);
}

// Варианты базовой монеты с поправкой типичных ошибок OCR.
function baseVariants(base) {
  const v = new Set([base]);
  v.add(base.replace(/O/g, '0'));
  v.add(base.replace(/0/g, 'O'));
  v.add(base.replace(/I/g, '1'));
  v.add(base.replace(/1/g, 'I'));
  return [...v];
}

function detectMarket(text) {
  const t = String(text || '');
  const reasons = [];
  let fut = 0, spot = 0;
  const f = (re, w, label) => { if (re.test(t)) { fut += w; reasons.push(`${label} → фьючерсы`); } };
  f(/perp(etual)?\b/i, 3, 'Perp/Perpetual');
  f(/usd[ⓈS]?-?m\b|usdt-?m\b|coin-?m\b/i, 3, 'USDT-M');
  f(/funding/i, 2, 'Funding');
  f(/mark\s*price/i, 2, 'Mark Price');
  f(/open\s*interest|\bOI\b/i, 2, 'Open Interest');
  f(/liq(uidation)?\.?\s*price/i, 2, 'Liq. Price');
  f(/futures|\bswap\b|contract|derivativ/i, 1.5, 'Futures/Contract');
  f(/leverage|\b\d{1,3}\s?x\b/i, 1.5, 'Плечо');
  f(/\bcross(ed)?\b|isolated/i, 1, 'Cross/Isolated');
  if (/\blong\b/i.test(t) && /\bshort\b/i.test(t)) { fut += 1; reasons.push('Кнопки Long/Short → фьючерсы'); }
  if (/\bspot\b|спот/i.test(t)) { spot += 1.5; reasons.push('Слово Spot → спот'); }
  if (/\bbuy\b/i.test(t) && /\bsell\b/i.test(t) && !/\blong\b/i.test(t)) { spot += 0.5; reasons.push('Buy/Sell без Long/Short → спот'); }
  const diff = fut - spot;
  if (!fut && !spot) return { market: null, confidence: 0, reasons: [] };
  return { market: diff > 0 ? 'swap' : diff < 0 ? 'spot' : null, confidence: Math.min(1, Math.abs(diff) / 4), reasons };
}

function toNumber(tok) {
  let s = String(tok).trim();
  let mult = 1;
  const suf = s.match(/[KMB]$/i);
  if (suf) { mult = { K: 1e3, M: 1e6, B: 1e9 }[suf[0].toUpperCase()]; s = s.slice(0, -1); }
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  else if (!s.includes('.')) s = s.replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n * mult : NaN;
}

// Разбор строк стакана. refPrice — цена с API, нужна, чтобы выбрать колонку цены среди чисел.
function parseBook(text, refPrice, tick = 0, apiBook = null) {
  if (!text || !refPrice) return { parsed: false, rows: [] };
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    const toks = (line.match(/\d[\d,]*\.?\d*[KMB]?/gi) || []).map(t => ({ raw: t, v: toNumber(t) })).filter(t => Number.isFinite(t.v) && t.v > 0);
    if (toks.length < 2) continue;
    let pi = -1, bestDiff = Infinity;
    toks.forEach((t, i) => {
      const diff = Math.abs(t.v - refPrice) / refPrice;
      if (diff <= 0.1 && diff < bestDiff) { bestDiff = diff; pi = i; }
    });
    if (pi < 0) continue;
    const si = pi + 1 < toks.length ? pi + 1 : pi - 1;
    if (si < 0) continue;
    rows.push({ price: toks[pi].v, size: toks[si].v });
  }
  const uniq = new Map();
  for (const r of rows) if (!uniq.has(r.price)) uniq.set(r.price, r);
  const list = [...uniq.values()];
  const asks = list.filter(r => r.price > refPrice).sort((a, b) => a.price - b.price);
  const bids = list.filter(r => r.price < refPrice).sort((a, b) => b.price - a.price);
  const sum = arr => arr.reduce((s, r) => s + r.size, 0);
  const sa = sum(asks), sb = sum(bids);

  let matchPct = null;
  const enrich = r => {
    if (!apiBook) return r;
    const tol = Math.max(tick * 0.5, r.price * 1e-7);
    const hit = [...(apiBook.bids || []), ...(apiBook.asks || [])].find(l => Math.abs(Number(l[0]) - r.price) <= tol);
    return hit ? { ...r, usd: Number(hit[0]) * Number(hit[1]), onApi: true } : { ...r, onApi: false };
  };
  const asksE = asks.map(enrich), bidsE = bids.map(enrich);
  if (apiBook && list.length) matchPct = Math.round(([...asksE, ...bidsE].filter(r => r.onApi).length / list.length) * 100);

  const top = (arr, n = 3) => arr.slice().sort((a, b) => b.size - a.size).slice(0, n);
  return {
    parsed: list.length >= 4,
    rows: list.length,
    screenMid: asks.length && bids.length ? (asks[0].price + bids[0].price) / 2 : null,
    imbalancePct: sa + sb > 0 ? Number((((sb - sa) / (sb + sa)) * 100).toFixed(1)) : null,
    asksSeen: top(asksE), bidsSeen: top(bidsE),
    matchPct
  };
}

// Простое голосование по последним распознаваниям, чтобы одиночная ошибка OCR не сбивала результат.
function majority(values) {
  const counts = new Map();
  for (const v of values) if (v !== null && v !== undefined) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null, n = 0;
  for (const [v, c] of counts) if (c > n) { best = v; n = c; }
  return best === null ? null : { value: best, votes: n, total: values.length };
}

module.exports = { detectExchange, detectSymbols, baseVariants, detectMarket, parseBook, majority, toNumber };
