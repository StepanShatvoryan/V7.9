'use strict';
// V7.2–V7.3: деньги сделки по сумме, которую ты вкладываешь (маржа), и по плечу.
// Сумма сделки — твои USDT в сделке. На фьючерсах позиция = сумма × плечо, на споте плечо 1.
//
// V7.3: плечо выбирает бот, взвесив вероятность и риск:
//  1) вероятность дойти до TP1 раньше стопа: оценка по качеству сигнала (оценка, стена, поглощение, число бирж),
//     уточнённая журналом — реальными целями и стопами за 30 дней (при малом журнале он весит мало);
//  2) перевес = вероятность − (1 − вероятность) ÷ (прибыль на TP1 ÷ убыток на стопе) — доля Келли;
//  3) риск на сделку (сколько % суммы теряется на стопе) растёт с перевесом, но не выше «Макс. риск»;
//     нет перевеса — плечо ×1;
//  4) плечо = риск ÷ (убыток на стопе при ×1), и никогда не больше, чем позволяет запас до ликвидации
//     (ликвидация минимум вдвое дальше стопа), и не больше «Макс. плечо».

const A = require('./analysis');

const MM_PCT = 0.5;          // поддерживающая маржа, % (у бирж 0.4–1% для крупных монет; берём с запасом)
const LIQ_SAFETY = 2;        // ликвидация не ближе 2 × расстояния до стопа
const PRIOR_WEIGHT = 10;     // журнал «перевешивает» оценку по качеству после ~10 завершённых сделок
const EDGE_FULL = 0.25;      // перевес (доля Келли), при котором берётся весь «Макс. риск»

const r2 = x => (Number.isFinite(x) ? Number(x.toFixed(2)) : null);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

// Плечо, при котором ликвидация минимум вдвое дальше стопа (верхняя граница по безопасности).
function recommendLeverage(stopPct, market, maxLeverage = 10) {
  if (market !== 'swap') return 1;
  const s = Number(stopPct);
  if (!(s > 0)) return 1;
  const safe = Math.floor(100 / (LIQ_SAFETY * s + MM_PCT));
  return Math.max(1, Math.min(Math.floor(maxLeverage) || 1, safe));
}

// Примерная цена ликвидации изолированной позиции (без учёта funding и комиссий биржи).
function liquidationPrice(entry, direction, leverage) {
  if (!(leverage > 1)) return null;
  const k = 1 / leverage - MM_PCT / 100;
  return direction === 'LONG' ? entry * (1 - k) : entry * (1 + k);
}

// Вероятность дойти до TP1 раньше стопа. Оценка по качеству — осторожная (45–68%),
// журнал её уточняет: (цели + оценка × 10) ÷ (цели + стопы + 10).
function estimateProbability({ score = 66, wall = null, exchangesAgree = 1, stats = null } = {}) {
  const parts = [];
  let p0 = 0.45 + 0.15 * clamp((score - 66) / 33, 0, 1);
  parts.push(`оценка ${Math.round(score)}/99`);
  if (wall && wall.price) {
    p0 += 0.03; parts.push('стена подтверждена');
    if (wall.absorbedUsd > 0) { p0 += 0.02; parts.push('по стене идут сделки'); }
  }
  const ex = Number(exchangesAgree) || 1;
  if (ex >= 2) { p0 += 0.015 * Math.min(ex - 1, 3); parts.push(`совпадает на ${ex} биржах`); }
  p0 = clamp(p0, 0.40, 0.68);
  let p = p0, journal = null;
  if (stats && (stats.win + stats.loss) > 0) {
    const n = stats.win + stats.loss;
    p = (stats.win + p0 * PRIOR_WEIGHT) / (n + PRIOR_WEIGHT);
    journal = { win: stats.win, loss: stats.loss, n, weight: r2(n / (n + PRIOR_WEIGHT)) };
    parts.push(`журнал: ${stats.win} целей и ${stats.loss} стопов за 30 дней`);
  }
  return { p: r2(p), p0: r2(p0), journal, parts };
}

// Решение о плече. stopLossPctAt1 — сколько % суммы теряется на стопе при ×1 (с комиссиями),
// rewardRatio — чистая прибыль на TP1 ÷ чистый убыток на стопе.
// V7.6: пока в журнале меньше minTrades завершённых сделок (цель или стоп), плечо не выше ×1 —
// оценка вероятности без журнала слишком неточная (28.12 ZEC ×2 дал самый большой минус дня).
function decideLeverage({ market, stopPct, stopLossPctAt1, rewardRatio, maxLeverage = 10, maxRiskPct = 5, minTrades = 20, signal = {}, stats = null }) {
  const safeX = recommendLeverage(stopPct, market, maxLeverage);
  const prob = estimateProbability({ ...signal, stats });
  const b = rewardRatio > 0 ? rewardRatio : 0;
  const edge = b > 0 ? prob.p - (1 - prob.p) / b : -1;                 // доля Келли
  const why = [];
  let riskPct = edge > 0 ? maxRiskPct * clamp(edge / EDGE_FULL, 0.2, 1) : 0;
  let leverage = 1, summary;
  const closed = stats ? (Number.isFinite(stats.total) ? stats.total : (stats.win || 0) + (stats.loss || 0)) : 0;
  const pTxt = `${Math.round(prob.p * 100)}%`, needTxt = b > 0 ? `${Math.round((1 / (1 + b)) * 100)}%` : '—';
  if (market !== 'swap') {
    why.push('спот — без плеча');
    summary = 'спот, без плеча';
  } else if (edge <= 0) {
    why.push(`перевеса нет (вероятность ${pTxt} при прибыли ${r2(b)} к 1, нужно больше ${needTxt}) — только ×1`);
    summary = `перевеса нет: шанс TP1 ≈ ${pTxt}, нужно больше ${needTxt}`;
  } else if (closed < minTrades) {
    why.push(`перевес есть (${Math.round(edge * 100)}%), но в журнале ${closed} завершённых сделок из ${minTrades} нужных — пока только ×1`);
    summary = `в журнале ${closed} из ${minTrades} сделок, плечо выше ×1 позже`;
  } else {
    const riskX = Math.floor(riskPct / stopLossPctAt1);
    leverage = Math.max(1, Math.min(riskX, safeX));
    if (riskX <= safeX) why.push(`риск ${r2(riskPct)}% суммы на стопе при перевесе ${Math.round(edge * 100)}% → ×${Math.max(1, riskX)}`);
    else why.push(`по риску можно ×${riskX}, но запас до ликвидации или «Макс. плечо» позволяют только ×${safeX}`);
    summary = `шанс TP1 ≈ ${pTxt} (нужно > ${needTxt}), на стопе −${r2(leverage * stopLossPctAt1)}% суммы`;
  }
  const actualRiskPct = r2(leverage * stopLossPctAt1);
  return {
    leverage, safeLeverage: safeX, probability: prob.p, probabilityPrior: prob.p0, journal: prob.journal,
    edge: r2(edge), rewardRatio: r2(b), riskPct: actualRiskPct, maxRiskPct, factors: prob.parts, why,
    summary, closedTrades: closed, minTrades, breakEvenProbability: b > 0 ? r2(1 / (1 + b)) : null
  };
}

// Деньги одной сделки: сколько USDT и % от суммы на стопе и на каждой цели (чистыми, после комиссий входа и выхода).
// С signal/stats плечо выбирает бот (decideLeverage), без них — только по запасу до ликвидации.
function tradeMoney({ entry, stop, takeProfits = [], direction, market, amountUsd = 100, maxLeverage = 10, maxRiskPct = 5, minTrades = 20, feePct, signal = null, stats = null }) {
  if (!(entry > 0) || !(stop > 0)) return null;
  const d = direction === 'LONG' ? 1 : -1;
  const fee = (Number.isFinite(feePct) ? feePct : A.feePctFor(market)) / 100;
  const stopPct = (Math.abs(entry - stop) / entry) * 100;
  const tpPrices = takeProfits.map(t => (typeof t === 'object' ? t.price : t));
  const pnlAt1 = exit => (amountUsd / entry) * ((exit - entry) * d - fee * (entry + exit));
  const stopLossPctAt1 = (-pnlAt1(stop) / amountUsd) * 100;
  const rewardRatio = tpPrices.length ? pnlAt1(tpPrices[0]) / -pnlAt1(stop) : 0;
  const decision = signal
    ? decideLeverage({ market, stopPct, stopLossPctAt1, rewardRatio, maxLeverage, maxRiskPct, minTrades, signal, stats })
    : null;
  const leverage = decision ? decision.leverage : recommendLeverage(stopPct, market, maxLeverage);
  const notional = amountUsd * leverage;
  const qty = notional / entry;
  const pnl = exit => qty * (exit - entry) * d - qty * fee * (entry + exit);
  const at = price => { const usd = pnl(price); return { price, usd: r2(usd), pct: r2((usd / amountUsd) * 100), movePct: r2((((price - entry) * d) / entry) * 100) }; };
  const liq = liquidationPrice(entry, direction, leverage);
  return {
    amountUsd, leverage, notionalUsd: r2(notional), qty: Number(qty.toPrecision(6)),
    stop: at(stop), takeProfits: tpPrices.map(at),
    liquidation: liq ? Number(liq.toPrecision(8)) : null,
    liqDistPct: liq ? r2((Math.abs(entry - liq) / entry) * 100) : null,
    stopPct: r2(stopPct), feePct: fee * 100,
    decision
  };
}

// Результат записи журнала в % и USDT по сумме сделки. resultR уже после комиссий,
// поэтому движение цены в % = resultR × риск в % (riskPct — расстояние до стопа).
// Если бот записал выбранное плечо (V7.3), берём его; иначе — плечо по запасу до ликвидации.
function entryMoney(e, { amountUsd = 100, maxLeverage = 10 } = {}) {
  const leverage = e.market !== 'swap' ? 1 : (Number(e.leverage) >= 1 ? Math.min(Number(e.leverage), maxLeverage) : recommendLeverage(e.riskPct, e.market, maxLeverage));
  const move = r => (Number.isFinite(r) && r !== null ? r * e.riskPct : null);
  const mv = move(e.resultR), mvs = move(e.resultRScaled);
  const usd = m => (m === null ? null : r2((amountUsd * leverage * m) / 100));
  return {
    leverage,
    movePct: r2(mv),                                   // движение цены с комиссиями, % от входа
    pnlPct: mv === null ? null : r2(mv * leverage),    // % от суммы сделки
    pnlUsd: usd(mv),
    pnlUsdScaled: usd(mvs), pnlPctScaled: mvs === null ? null : r2(mvs * leverage),
    mfeUsd: usd(move(e.mfeR)), maeUsd: usd(move(e.maeR)),
    // V7.7: результат с сопровождением (безубыток с комиссией и стоп за ценой), если сделка уже закрыта так
    pnlUsdManaged: usd(move(Number.isFinite(e.resultRManaged) ? e.resultRManaged : null)),
    pnlPctManaged: Number.isFinite(e.resultRManaged) ? r2(e.resultRManaged * e.riskPct * leverage) : null
  };
}

module.exports = { recommendLeverage, liquidationPrice, estimateProbability, decideLeverage, tradeMoney, entryMoney, MM_PCT, LIQ_SAFETY, PRIOR_WEIGHT, EDGE_FULL };
