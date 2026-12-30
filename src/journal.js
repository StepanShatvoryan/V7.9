'use strict';
// V6: журнал сигналов. Каждый сигнал сканера (и вход из «Плана») записывается на диск,
// а через время его исход проверяется по свечам: что цена достигла раньше — цели или стопа.
// Это основа для честной статистики точности и будущего автообучения.

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const A = require('./analysis');
const { entryMoney } = require('./money');
const MG = require('./manage');
const DEFAULT_MONEY = { amountUsd: 100, maxLeverage: 10 };

const TF = '5m';
const TF_MS = 5 * 60 * 1000;
const DEFAULTS = {
  horizonHours: Number(process.env.SIGNAL_HORIZON_HOURS || 12),       // сколько ждать исхода после входа
  fillHours: Number(process.env.SIGNAL_FILL_HOURS || 2),              // сколько ждать исполнения лимитного входа
  checkIntervalSec: Number(process.env.JOURNAL_CHECK_SECONDS || 300),
  maxEntries: Number(process.env.JOURNAL_MAX_ENTRIES || 5000)
};

// Статусы: pending — лимитка ещё не исполнилась; open — в позиции, исход не ясен;
// win — первой достигнута TP1; loss — первым достигнут стоп; expired — время вышло в позиции;
// not_filled — лимитка не исполнилась за отведённое время; missed — цена ушла к цели без исполнения лимитки.
const FINAL = new Set(['win', 'loss', 'expired', 'not_filled', 'missed']);
const STATUS_RU = {
  pending: 'ждёт входа', open: 'в позиции', win: 'цель', loss: 'стоп', expired: 'время вышло',
  not_filled: 'не исполнен', missed: 'ушла без входа'
};

const num = x => (Number.isFinite(Number(x)) ? Number(x) : 0);
const r4 = x => (Number.isFinite(x) ? Number(x.toFixed(4)) : null);
const keyOf = s => `${s.exchange}:${s.market}:${s.symbol}:${s.direction}`;
// V7: одна ставка на монету — BTC на разных биржах и рынках считается одним сигналом.
const coinKeyOf = s => `${A.baseOf(s.symbol)}:${s.direction}`;

// ---------- приведение сигнала сканера или плана к записи журнала ----------
function normalizeSignal(s, source = 'scanner', now = Date.now()) {
  if (!s) return null;
  const isPlan = s.entry && typeof s.entry === 'object';
  const direction = s.direction;
  if (direction !== 'LONG' && direction !== 'SHORT') return null;
  const entry = isPlan ? num(s.entry.price) : num(s.entry);
  const stopLoss = num(s.stopLoss);
  const tps = (s.takeProfits || []).map(t => (typeof t === 'object' ? num(t.price) : num(t))).filter(x => x > 0);
  const rr = isPlan ? (s.takeProfits || []).map(t => num(t.r)) : (s.rr || []).map(num);
  if (!(entry > 0) || !(stopLoss > 0) || !tps.length) return null;
  const d = direction === 'LONG' ? 1 : -1;
  if ((entry - stopLoss) * d <= 0 || (tps[0] - entry) * d <= 0) return null;     // геометрия должна быть корректной
  const m = s.metrics || {};
  const tfa = s.timeframeAlignment || (m.trend ? Object.fromEntries(Object.entries(m.trend).map(([k, v]) => [k, v > 0 ? 'UP' : v < 0 ? 'DOWN' : 'N/A'])) : {});
  const created = now;
  const entryType = isPlan ? (s.entry.type || 'MARKET') : (s.entryType || 'MARKET');
  return {
    id: `${keyOf(s)}:${created}`,
    key: keyOf(s),
    coin: A.baseOf(s.symbol), coinKey: coinKeyOf(s),
    lockId: (s.lock && s.lock.lockId) || null,
    exchangesAgree: num(s.exchangesAgree) || null,
    stopBasis: s.stopBasis || null, feeSharePct: Number.isFinite(s.feeSharePct) ? s.feeSharePct : null,
    // V7: подтверждённая стена, за которой стоит стоп, и сколько стен до этого были сняты/пробиты
    wall: s.lock && s.lock.wall ? { ...s.lock.wall } : null,
    // V7.3: плечо, которое выбрал бот, и его оценка вероятности в момент сигнала
    leverage: s.money && s.money.leverage ? s.money.leverage : null,
    probability: s.money && s.money.decision ? s.money.decision.probability : null,
    leverageWhy: s.money && s.money.decision ? s.money.decision.summary || null : (s.leverage && typeof s.leverage === 'object' ? s.leverage.why || null : null),   // V7.6: почему такое плечо
    source,
    exchange: s.exchange, market: s.market, symbol: s.symbol, direction,
    verdict: s.verdict || 'ENTER',
    signalType: (s.verdict === 'ENTER' ? 'ENTER' : 'WAIT') + (s.earlySignal ? '+EARLY' : ''),
    earlySignal: Boolean(s.earlySignal),
    score: num(s.score), checksPassed: num(s.checksPassed),
    entryType,
    entry, stopLoss, takeProfits: tps.slice(0, 3), rr: rr.slice(0, 3),
    riskPct: Number(((Math.abs(entry - stopLoss) / entry) * 100).toFixed(3)),
    features: {
      imbalancePct: isPlan ? m.imbalancePct : s.orderBookImbalance,
      volumeRatio: isPlan ? m.volumeRatio : s.volumeRatio,
      takerImbalancePct: isPlan ? m.takerImbalancePct : s.takerImbalance,
      spreadPct: s.spreadPct,
      change5m: isPlan ? m.change5m : s.change5m,
      change20bars: isPlan ? m.change20bars : s.change20bars,
      trend5m: tfa['5m'] || null, trend15m: tfa['15m'] || null, trend1h: tfa['1h'] || null,
      bidUsd: isPlan ? m.bidUsd : s.bidDepth, askUsd: isPlan ? m.askUsd : s.askDepth,
      fundingPct: isPlan ? m.fundingPct : (s.fundingPct ?? null),
      atrPct: isPlan ? (m.atrPct ?? null) : (s.atrPct ?? null),
      atr15Pct: isPlan ? (m.atr15Pct ?? null) : (s.atr15Pct ?? null),
      extAtr: isPlan ? (m.extAtr ?? null) : (s.extAtr ?? null),
      runAtr: isPlan ? (m.runAtr ?? null) : (s.runAtr ?? null)
    },
    reasons: (s.reasons || []).slice(0, 6),
    warnings: (s.warnings || s.cautions || []).slice(0, 3),
    createdAt: new Date(created).toISOString(),
    lastSeenAt: new Date(created).toISOString(),
    seenCount: 1, maxScore: num(s.score),
    status: entryType === 'LIMIT' ? 'pending' : 'open',     // вход по рынку — сразу в позиции
    filledAt: entryType === 'LIMIT' ? null : new Date(created).toISOString(),
    checkedAt: null
  };
}

// ---------- проверка исхода по свечам (чистая функция) ----------
// Свечи [ts, o, h, l, c, v]. Берутся только свечи, открытые ПОСЛЕ появления сигнала,
// иначе в окно попали бы цены до сигнала. Если в одной свече задеты и стоп, и цель —
// порядок внутри свечи неизвестен, считаем стоп (консервативно) и ставим флаг ambiguous.
function evaluateEntry(e, candles, { now = Date.now(), horizonHours = DEFAULTS.horizonHours, fillHours = DEFAULTS.fillHours, feePct, tfMs = TF_MS, manage = null } = {}) {
  const d = e.direction === 'LONG' ? 1 : -1;
  const created = Date.parse(e.createdAt);
  const entry = e.entry, stop = e.stopLoss, tps = e.takeProfits;
  const risk = Math.abs(entry - stop);
  const fee = (Number.isFinite(feePct) ? feePct : A.DEFAULT_FEE_PCT[e.market === 'swap' ? 'swap' : 'spot']) / 100;
  const feeR = exit => (fee * (entry + exit)) / risk;            // комиссия входа и выхода в R
  const grossR = exit => ((exit - entry) * d) / risk;
  const fillDeadline = created + fillHours * 3600e3;
  const out = { status: 'pending', filledAt: null, outcomeAt: null, closedAt: null, maxTp: 0, ambiguous: false,
    resultR: null, resultRScaled: null, mfeR: 0, maeR: 0, lastPrice: null, barsChecked: 0, closed: false, exitPrice: null,
    resultRManaged: null, managedExit: null, managedStage: null, managedStop: null, managedPeakR: null, managedClosedAt: null };

  // V7.7: сопровождение — безубыток с комиссией и стоп за ценой (src/manage.js), отдельный результат resultRManaged
  const MS = manage && MG.params(manage).enabled ? MG.setup({ entry, stop, takeProfits: tps, direction: e.direction, market: e.market, feePct: fee * 100, atrPct: e.features && e.features.atrPct }, manage) : null;
  const mst = MS ? MG.initState() : null;
  const syncManaged = () => {
    if (!MS) return;
    out.managedStage = mst.stage; out.managedPeakR = r4(mst.peakR);
    out.managedStop = Number(MS.priceAt(mst.stopR).toPrecision(10));
  };
  const closeManaged = (ts, exitPrice, reason) => {
    if (!MS || mst.closed) return;
    mst.closed = true; mst.exitReason = reason; mst.exitPrice = exitPrice;
    out.managedExit = reason; out.resultRManaged = MG.resultR(MS, mst); out.managedClosedAt = new Date(ts).toISOString();
  };

  const bars = (candles || []).filter(c => num(c[0]) >= created && num(c[0]) + tfMs <= now)  // только закрытые и после сигнала
    .sort((a, b) => a[0] - b[0]);
  let filled = e.entryType !== 'LIMIT';
  let expiresAt = filled ? created + horizonHours * 3600e3 : null;
  if (filled) { out.filledAt = e.createdAt; out.status = 'open'; }

  // сценарий из плана: позиция делится поровну между целями, после TP1 стоп переносится в безубыток
  const nParts = tps.length;
  const scaledParts = [];
  let beStop = false, tpIdx = 0;
  const finishScaled = exitPrice => {
    const rest = (nParts - scaledParts.length) / nParts;
    const parts = scaledParts.reduce((s, p) => s + p, 0) / nParts;
    out.resultRScaled = r4(parts + rest * (grossR(exitPrice) - feeR(exitPrice)));
  };

  for (const c of bars) {
    const ts = num(c[0]), hi = num(c[2]), lo = num(c[3]), cl = num(c[4]);
    let fillBar = false;
    if (!filled) {
      if (ts >= fillDeadline) { out.status = 'not_filled'; out.closed = true; out.closedAt = new Date(fillDeadline).toISOString(); return out; }
      const touched = d === 1 ? lo <= entry : hi >= entry;
      const runAway = d === 1 ? hi >= entry + risk : lo <= entry - risk;   // ушла на 1R к цели без нас
      if (!touched) {
        if (runAway) { out.status = 'missed'; out.closed = true; out.closedAt = new Date(ts + tfMs).toISOString(); return out; }
        continue;
      }
      filled = true; fillBar = true; expiresAt = ts + horizonHours * 3600e3;
      out.filledAt = new Date(ts).toISOString();
    }
    if (out.status === 'pending') out.status = 'open';
    if (ts >= expiresAt) break;
    out.barsChecked++;
    out.lastPrice = cl;

    // экстремумы позиции в R
    out.mfeR = Math.max(out.mfeR, r4((((d === 1 ? hi : lo) - entry) * d) / risk));
    out.maeR = Math.min(out.maeR, r4((((d === 1 ? lo : hi) - entry) * d) / risk));

    if (MS && !mst.closed) {
      if (MG.step(MS, mst, hi, lo, { countTargets: !fillBar })) {
        out.managedExit = mst.exitReason; out.resultRManaged = MG.resultR(MS, mst); out.managedClosedAt = new Date(ts).toISOString();
      }
      syncManaged();
    }

    const stopNow = beStop ? entry : stop;
    const stopHit = d === 1 ? lo <= stopNow : hi >= stopNow;
    // в свече исполнения лимитки порядок «вход → цель» не известен, цели в ней не засчитываем
    let tpHitIdx = tpIdx;
    if (!fillBar) while (tpHitIdx < tps.length && (d === 1 ? hi >= tps[tpHitIdx] : lo <= tps[tpHitIdx])) tpHitIdx++;
    const tpHit = tpHitIdx > tpIdx;

    if (stopHit) {
      if (tpHit) out.ambiguous = true;                          // обе границы в одной свече — считаем стоп
      if (out.maxTp === 0) {
        out.status = 'loss'; out.outcomeAt = new Date(ts).toISOString();
        out.resultR = r4(-1 - feeR(stop));
      }
      out.exitPrice = stopNow; finishScaled(stopNow);
      closeManaged(ts, stopNow, out.maxTp === 0 ? 'stop' : 'be');
      out.closed = true; out.closedAt = new Date(ts).toISOString();
      return out;
    }
    if (tpHit) {
      for (let i = tpIdx; i < tpHitIdx; i++) scaledParts.push(grossR(tps[i]) - feeR(tps[i]));
      tpIdx = tpHitIdx;
      if (out.maxTp === 0) {
        out.status = 'win'; out.outcomeAt = new Date(ts).toISOString();
        out.resultR = r4(grossR(tps[0]) - feeR(tps[0]));
      }
      out.maxTp = tpIdx;
      beStop = true;
      if (tpIdx >= nParts) {
        out.exitPrice = tps[nParts - 1]; finishScaled(tps[nParts - 1]);
        closeManaged(ts, tps[nParts - 1], 'tp3');
        out.closed = true; out.closedAt = new Date(ts).toISOString();
        return out;
      }
    }
  }

  // время вышло?
  if (!filled) {
    if (now >= fillDeadline) { out.status = 'not_filled'; out.closed = true; out.closedAt = new Date(fillDeadline).toISOString(); }
    return out;
  }
  if (now >= expiresAt && out.lastPrice !== null) {
    const exit = out.lastPrice;
    if (out.status === 'open') {
      out.status = 'expired'; out.outcomeAt = new Date(expiresAt).toISOString();
      out.resultR = r4(grossR(exit) - feeR(exit));
    }
    out.exitPrice = exit; finishScaled(exit);
    closeManaged(expiresAt, exit, 'time');
    out.closed = true; out.closedAt = new Date(expiresAt).toISOString();
  }
  return out;
}

// ---------- статистика (чистая функция) ----------
function emptyBucket() {
  return { signals: 0, pending: 0, open: 0, win: 0, loss: 0, expired: 0, not_filled: 0, missed: 0, sumR: 0, nR: 0, grossWin: 0, grossLoss: 0, sumScaled: 0, nScaled: 0 };
}
function addTo(b, e) {
  b.signals++;
  b[e.status] = (b[e.status] || 0) + 1;
  if (Number.isFinite(e.resultR) && ['win', 'loss', 'expired'].includes(e.status)) {
    b.sumR += e.resultR; b.nR++;
    if (e.resultR > 0) b.grossWin += e.resultR; else b.grossLoss -= e.resultR;
  }
  if (e.closed && Number.isFinite(e.resultRScaled)) { b.sumScaled += e.resultRScaled; b.nScaled++; }
}
function finalize(b) {
  const decided = b.win + b.loss;
  const entered = b.win + b.loss + b.expired;
  return {
    signals: b.signals, pending: b.pending, open: b.open, win: b.win, loss: b.loss, expired: b.expired,
    notFilled: b.not_filled, missed: b.missed, decided, entered,
    winRate: decided ? Number(((b.win / decided) * 100).toFixed(1)) : null,          // из входов, где цена дошла до цели или стопа
    avgR: b.nR ? Number((b.sumR / b.nR).toFixed(3)) : null,                          // средний результат входа, R после комиссий
    totalR: Number(b.sumR.toFixed(2)),
    profitFactor: b.grossLoss > 0 ? Number((b.grossWin / b.grossLoss).toFixed(2)) : null,       // null: убытков ещё не было
    avgRScaled: b.nScaled ? Number((b.sumScaled / b.nScaled).toFixed(3)) : null
  };
}
const scoreBucket = s => (s >= 80 ? '80+' : s >= 70 ? '70–79' : s >= 60 ? '60–69' : '<60');

function computeStats(entries) {
  const total = emptyBucket();
  const groups = { exchange: {}, market: {}, direction: {}, signalType: {}, source: {}, score: {} };
  for (const e of entries) {
    addTo(total, e);
    const keys = { exchange: e.exchange, market: e.market, direction: e.direction, signalType: e.signalType, source: e.source, score: scoreBucket(e.score) };
    for (const [g, k] of Object.entries(keys)) { groups[g][k] = groups[g][k] || emptyBucket(); addTo(groups[g][k], e); }
  }
  const by = {};
  for (const [g, map] of Object.entries(groups)) by[g] = Object.entries(map).map(([k, b]) => ({ key: k, ...finalize(b) })).sort((a, b) => b.signals - a.signals);
  return { total: finalize(total), by };
}

function filterEntries(entries, q = {}) {
  const now = q.now || Date.now();
  const periodMs = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5 }[q.period] || 0;
  return entries.filter(e =>
    (!periodMs || now - Date.parse(e.createdAt) <= periodMs) &&
    (!q.exchange || q.exchange === 'all' || e.exchange === q.exchange) &&
    (!q.market || q.market === 'all' || e.market === q.market) &&
    (!q.direction || q.direction === 'all' || e.direction === q.direction) &&
    (!q.verdict || q.verdict === 'all' || e.verdict === q.verdict) &&
    (!q.source || q.source === 'all' || e.source === q.source) &&
    (!q.status || q.status === 'all' || (q.status === 'final' ? FINAL.has(e.status) : q.status === 'active' ? !FINAL.has(e.status) : e.status === q.status)));
}

// V7.2: плюс/минус в USDT и % от суммы сделки (маржи) с плечом, которое подсказывает программа.
const r2 = x => (Number.isFinite(x) ? Number(x.toFixed(2)) : null);
const DONE = new Set(['win', 'loss', 'expired']);
function moneyAgg(items, money) {
  const done = items.filter(x => DONE.has(x.e.status) && x.m.pnlUsd !== null);
  const sum = done.reduce((s, x) => s + x.m.pnlUsd, 0);
  const scaled = items.filter(x => x.e.closed && x.m.pnlUsdScaled !== null);
  const sumS = scaled.reduce((s, x) => s + x.m.pnlUsdScaled, 0);
  return {
    trades: done.length, win: done.filter(x => x.e.status === 'win').length, loss: done.filter(x => x.e.status === 'loss').length,
    totalUsd: r2(sum), avgUsd: done.length ? r2(sum / done.length) : null,
    totalPct: r2((sum / money.amountUsd) * 100), avgPct: done.length ? r2((sum / done.length / money.amountUsd) * 100) : null,
    totalUsdScaled: scaled.length ? r2(sumS) : null, avgUsdScaled: scaled.length ? r2(sumS / scaled.length) : null,
    // V7.7: те же сделки с сопровождением стопа (закрытые так)
    ...(() => {
      const mg = items.filter(x => x.m.pnlUsdManaged !== null && x.m.pnlUsdManaged !== undefined);
      const sumM = mg.reduce((s, x) => s + x.m.pnlUsdManaged, 0);
      return { tradesManaged: mg.length, winManaged: mg.filter(x => x.m.pnlUsdManaged > 0).length, lossManaged: mg.filter(x => x.m.pnlUsdManaged < 0).length,
        totalUsdManaged: mg.length ? r2(sumM) : null, totalPctManaged: mg.length ? r2((sumM / money.amountUsd) * 100) : null };
    })()
  };
}
const GROUP_KEY = { exchange: e => e.exchange, market: e => e.market, direction: e => e.direction, signalType: e => e.signalType, source: e => e.source, score: e => (e.score >= 80 ? '80+' : e.score >= 70 ? '70–79' : e.score >= 60 ? '60–69' : '<60') };
function moneyStats(stats, entries, money) {
  const items = entries.map(e => ({ e, m: entryMoney(e, money) }));
  const by = {};
  for (const [g, rows] of Object.entries(stats.by)) by[g] = rows.map(r => ({ ...r, ...moneyAgg(items.filter(x => String(GROUP_KEY[g](x.e)) === String(r.key)), money) }));
  return { total: { ...stats.total, ...moneyAgg(items, money) }, by };
}
// Итог за последние N часов по сделкам, которые закрылись в этом окне.
function windowStats(entries, hours, money, now = Date.now()) {
  const from = now - hours * 3600e3;
  const items = entries.filter(e => (DONE.has(e.status) && Date.parse(e.closedAt || e.outcomeAt) >= from) || (Number.isFinite(e.resultRManaged) && Date.parse(e.managedClosedAt) >= from)).map(e => ({ e, m: entryMoney(e, money) }));
  return { hours, ...moneyAgg(items, money) };
}
function withMoney(e, money) { return { ...e, ...entryMoney(e, money) }; }

// ---------- CSV ----------
const CSV_COLUMNS = [
  ['id', e => e.id], ['created_at', e => e.createdAt], ['source', e => e.source], ['exchange', e => e.exchange], ['market', e => e.market],
  ['symbol', e => e.symbol], ['direction', e => e.direction], ['verdict', e => e.verdict], ['signal_type', e => e.signalType], ['early', e => (e.earlySignal ? 1 : 0)],
  ['score', e => e.score], ['max_score', e => e.maxScore], ['checks_passed', e => e.checksPassed], ['seen_count', e => e.seenCount], ['last_seen_at', e => e.lastSeenAt],
  ['entry_type', e => e.entryType], ['entry', e => e.entry], ['stop', e => e.stopLoss], ['tp1', e => e.takeProfits[0]], ['tp2', e => e.takeProfits[1]], ['tp3', e => e.takeProfits[2]],
  ['rr1', e => e.rr[0]], ['rr2', e => e.rr[1]], ['rr3', e => e.rr[2]], ['risk_pct', e => e.riskPct],
  ['imbalance_pct', e => e.features.imbalancePct], ['volume_ratio', e => e.features.volumeRatio], ['taker_imbalance_pct', e => e.features.takerImbalancePct],
  ['spread_pct', e => e.features.spreadPct], ['change_5m', e => e.features.change5m], ['change_20bars', e => e.features.change20bars],
  ['trend_5m', e => e.features.trend5m], ['trend_15m', e => e.features.trend15m], ['trend_1h', e => e.features.trend1h],
  ['bid_usd', e => e.features.bidUsd], ['ask_usd', e => e.features.askUsd], ['funding_pct', e => e.features.fundingPct],
  ['status', e => e.status], ['win', e => (e.status === 'win' ? 1 : e.status === 'loss' ? 0 : '')], ['filled_at', e => e.filledAt], ['outcome_at', e => e.outcomeAt], ['closed_at', e => e.closedAt],
  ['max_tp', e => e.maxTp], ['result_r', e => e.resultR], ['result_r_scaled', e => e.resultRScaled], ['mfe_r', e => e.mfeR], ['mae_r', e => e.maeR],
  ['exit_price', e => e.exitPrice], ['ambiguous', e => (e.ambiguous ? 1 : 0)], ['minutes_to_outcome', e => (e.outcomeAt ? Math.round((Date.parse(e.outcomeAt) - Date.parse(e.filledAt || e.createdAt)) / 60000) : '')],
  ['reasons', e => (e.reasons || []).join(' | ')],
  // V7: новые колонки — в конце, чтобы старые таблицы и формулы не съехали
  ['coin', e => e.coin || A.baseOf(e.symbol)], ['lock_id', e => e.lockId || ''], ['exchanges_agree', e => e.exchangesAgree ?? ''],
  ['atr5_pct', e => e.features.atrPct ?? ''], ['atr15_pct', e => e.features.atr15Pct ?? ''],
  ['ext_atr', e => e.features.extAtr ?? ''], ['run15_atr', e => e.features.runAtr ?? ''],
  ['fee_share_pct', e => e.feeSharePct ?? ''], ['stop_basis', e => e.stopBasis || ''],
  ['wall_confirmed', e => (e.wall ? 1 : 0)], ['wall_price', e => (e.wall ? e.wall.price : '')], ['wall_usd', e => (e.wall ? e.wall.usd : '')],
  ['wall_age_sec', e => (e.wall ? e.wall.ageSec : '')], ['wall_seen', e => (e.wall ? e.wall.seen : '')], ['wall_absorbed_usd', e => (e.wall ? e.wall.absorbedUsd : '')],
  ['walls_pulled_before', e => (e.wall ? e.wall.pulledBefore : '')], ['wall_lost', e => (e.wallLost ? 1 : 0)],
  ['bot_leverage', e => e.leverage ?? ''], ['bot_probability', e => e.probability ?? '']
];
function toCsv(entries, { sep = ',', decimalComma = false, money = DEFAULT_MONEY } = {}) {
  const m = e => entryMoney(e, money);
  const cols = CSV_COLUMNS.concat([
    ['amount_usdt', () => money.amountUsd], ['leverage', e => m(e).leverage], ['move_pct', e => m(e).movePct],
    ['result_pct', e => m(e).pnlPct], ['result_usdt', e => m(e).pnlUsd], ['result_usdt_scaled', e => m(e).pnlUsdScaled],
    ['bot_leverage_reason', e => e.leverageWhy || ''],   // V7.6
    // V7.7: сопровождение стопа
    ['managed_exit', e => e.managedExit || ''], ['managed_stop', e => e.managedStop ?? ''], ['managed_peak_r', e => e.managedPeakR ?? ''],
    ['result_r_managed', e => e.resultRManaged ?? ''], ['result_usdt_managed', e => m(e).pnlUsdManaged]
  ]);
  const cell = v => {
    if (v === null || v === undefined) return '';
    let s = typeof v === 'number' ? String(v) : String(v);
    if (typeof v === 'number' && decimalComma) s = s.replace('.', ',');
    return /["\n\r]/.test(s) || s.includes(sep) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.map(c => c[0]).join(sep)];
  for (const e of entries) lines.push(cols.map(([, f]) => cell(f(e))).join(sep));
  return lines.join('\r\n') + '\r\n';
}

// ---------- загрузка свечей с пагинацией ----------
async function fetchCandlesSince(client, symbol, since, until, { tf = TF, tfMs = TF_MS, limit = 200, maxPages = 6 } = {}) {
  const out = [];
  let cursor = since;
  for (let page = 0; page < maxPages && cursor < until; page++) {
    const rows = await client.fetchOHLCV(symbol, tf, cursor, limit);
    if (!rows || !rows.length) break;
    for (const r of rows) if (r[0] >= since && (!out.length || r[0] > out[out.length - 1][0])) out.push(r);
    const last = rows[rows.length - 1][0];
    if (last + tfMs <= cursor) break;            // биржа игнорирует since — не зацикливаемся
    cursor = last + tfMs;
    if (rows.length < Math.min(limit, 50)) break;
  }
  return out;
}

// ---------- хранилище и фоновая проверка ----------
class SignalJournal extends EventEmitter {
  constructor({ file, getClient, log = () => {}, now = () => Date.now(), getMoney = () => DEFAULT_MONEY, getManage = () => MG.DEFAULTS, ...opts } = {}) {
    super();
    this.getMoney = getMoney;
    this.getManage = getManage;   // V7.7: параметры сопровождения стопа
    this.file = file || process.env.JOURNAL_FILE || path.join(__dirname, '..', 'data', 'signal-journal.json');
    this.getClient = getClient;
    this.log = log;
    this.now = now;
    this.opts = { ...DEFAULTS, ...opts };
    this.entries = [];
    this.saveTimer = null;
    this.checking = false;
    this.timer = null;
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.entries = Array.isArray(raw.entries) ? raw.entries : [];
    } catch (e) {
      // повреждённый файл не теряем: переименовываем и начинаем новый журнал
      try { fs.renameSync(this.file, `${this.file}.broken-${Date.now()}`); } catch (_) { /* ignore */ }
      this.log(`Журнал сигналов не прочитан (${e.message}). Старый файл сохранён с пометкой broken, начат новый.`, 'warn');
      this.entries = [];
    }
  }

  saveNow() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: new Date(this.now()).toISOString(), entries: this.entries }));
    fs.renameSync(tmp, this.file);           // атомарная замена: файл не бьётся при выключении посреди записи
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; try { this.saveNow(); } catch (e) { this.log(`Журнал сигналов: не удалось сохранить (${e.message})`, 'warn'); } }, 1000);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  // Повтор того же сигнала, пока предыдущий не завершён, — не новая запись: обновляем «последний раз виден».
  record(signal, source = 'scanner') {
    const now = this.now();
    const fresh = normalizeSignal(signal, source, now);
    if (!fresh) return null;
    // тот же закреплённый сигнал уже записан (даже если журнал успел закрыть его раньше, чем сканер) — новую запись не делаем
    if (fresh.lockId) {
      const same = this.entries.find(e => e.lockId === fresh.lockId);
      if (same) {
        if (!FINAL.has(same.status)) { same.lastSeenAt = fresh.createdAt; same.seenCount++; }
        if (signal.lock && signal.lock.wallLost && !same.wallLost) same.wallLost = signal.lock.wallLost.at;     // стена за стопом пропала
        return null;
      }
    }
    // входы (ENTER) и кандидаты (WAIT) ведутся раздельно, иначе вход «прилипал» бы к записи кандидата без своих цен
    const isEnter = x => x.verdict === 'ENTER';
    const active = this.entries.find(e => (e.coinKey || coinKeyOf(e)) === fresh.coinKey && isEnter(e) === isEnter(fresh) && !FINAL.has(e.status));
    if (active) {
      active.lastSeenAt = fresh.createdAt; active.seenCount++;
      active.maxScore = Math.max(active.maxScore, fresh.score);
      if (active.verdict !== 'ENTER' && fresh.verdict === 'ENTER') active.upgradedAt = fresh.createdAt;   // кандидат стал входом
      if (active.key !== fresh.key) {
        active.alsoOn = Array.from(new Set([...(active.alsoOn || []), `${fresh.exchange}:${fresh.market}`]));     // та же монета на другой бирже
      }
      return null;
    }
    this.entries.push(fresh);
    if (this.entries.length > this.opts.maxEntries) {
      const drop = this.entries.length - this.opts.maxEntries;
      let removed = 0;
      this.entries = this.entries.filter(e => (removed < drop && FINAL.has(e.status) ? (removed++, false) : true));
    }
    return fresh;
  }

  recordMany(list, source = 'scanner') {
    const added = (list || []).map(s => this.record(s, source)).filter(Boolean);
    if ((list || []).length) this.scheduleSave();
    if (added.length) this.emit('update', { added: added.length });
    return added;
  }

  active() { return this.entries.filter(e => !FINAL.has(e.status)); }

  // V7.3: цели и стопы входов (ENTER) за последние days дней — для оценки вероятности при выборе плеча.
  // Сначала по тому же рынку и направлению; если там меньше 5 сделок — по всем входам.
  winStats({ market, direction, days = 30 } = {}) {
    const from = this.now() - days * 864e5;
    const done = this.entries.filter(e => e.verdict === 'ENTER' && (e.status === 'win' || e.status === 'loss') && Date.parse(e.outcomeAt || e.createdAt) >= from);
    const count = list => ({ win: list.filter(e => e.status === 'win').length, loss: list.filter(e => e.status === 'loss').length });
    const same = count(done.filter(e => (!market || e.market === market) && (!direction || e.direction === direction)));
    // total — все завершённые входы за всё время (V7.6: плечо выше ×1 только после minTrades)
    const total = this.entries.filter(e => e.verdict === 'ENTER' && (e.status === 'win' || e.status === 'loss')).length;
    if (same.win + same.loss >= 5) return { ...same, scope: 'same', total };
    return { ...count(done), scope: 'all', total };
  }

  // Проверяем все незавершённые сигналы: свечи грузим один раз на пару, начиная с самого раннего сигнала.
  async checkOutcomes() {
    if (this.checking || !this.getClient) return { checked: 0 };
    this.checking = true;
    const now = this.now();
    let checked = 0, finished = 0;
    try {
      const groups = new Map();
      for (const e of this.active()) {
        const g = `${e.exchange}:${e.market}:${e.symbol}`;
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(e);
      }
      const byExchange = new Map();
      for (const [g, list] of groups) {
        const ex = list[0].exchange;
        if (!byExchange.has(ex)) byExchange.set(ex, []);
        byExchange.get(ex).push([g, list]);
      }
      // биржи параллельно, внутри биржи — по очереди (лимиты запросов)
      await Promise.all([...byExchange.values()].map(async pairs => {
        for (const [, list] of pairs) {
          const { exchange, market, symbol } = list[0];
          try {
            const client = await this.getClient(exchange, market);
            const since = Math.min(...list.map(e => Date.parse(e.createdAt)));
            const until = Math.min(now, Math.max(...list.map(e => Date.parse(e.createdAt) + (this.opts.fillHours + this.opts.horizonHours) * 3600e3)));
            const candles = await fetchCandlesSince(client, symbol, since, until);
            for (const e of list) {
              const r = evaluateEntry(e, candles, { now, horizonHours: this.opts.horizonHours, fillHours: this.opts.fillHours, manage: this.getManage() });
              const hadManaged = Number.isFinite(e.resultRManaged);
              const was = e.status;
              Object.assign(e, r, { checkedAt: new Date(now).toISOString() });
              checked++;
              if (FINAL.has(e.status) && !FINAL.has(was)) {
                finished++;
                const mm = entryMoney(e, this.getMoney());
                const res = mm.pnlUsd !== null ? ` (${mm.pnlUsd > 0 ? '+' : ''}${mm.pnlUsd} USDT, ${mm.pnlPct > 0 ? '+' : ''}${mm.pnlPct}% от суммы ${this.getMoney().amountUsd} USDT${mm.leverage > 1 ? ` при ×${mm.leverage}` : ''})` : '';
                this.log(`Журнал: ${e.direction} ${e.symbol} ${e.exchange}/${e.market === 'swap' ? 'futures' : 'spot'} — ${STATUS_RU[e.status]}${res}`);
              }
              if (!hadManaged && Number.isFinite(e.resultRManaged)) {
                const mm = entryMoney(e, this.getMoney());
                this.log(`Журнал: ${e.direction} ${e.symbol} с переносом стопа закрыта — ${MG.EXIT_RU[e.managedExit] || e.managedExit}${mm.pnlUsdManaged !== null ? ` (${mm.pnlUsdManaged > 0 ? '+' : ''}${mm.pnlUsdManaged} USDT)` : ''}`);
              }
            }
          } catch (err) {
            this.log(`Журнал: свечи ${exchange}/${market} ${symbol} не получены (${String(err.message).slice(0, 120)})`, 'warn');
          }
        }
      }));
    } finally {
      this.checking = false;
    }
    if (checked) { this.scheduleSave(); this.emit('update', { checked, finished }); }
    return { checked, finished };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.checkOutcomes().catch(e => this.log(`Журнал: ${e.message}`, 'warn')), this.opts.checkIntervalSec * 1000);
    if (this.timer.unref) this.timer.unref();
    setTimeout(() => this.checkOutcomes().catch(() => {}), 15000).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try { if (this.saveTimer || this.entries.length) this.saveNow(); } catch (_) { /* ignore */ }
  }

  clear() {
    this.entries = [];
    this.saveNow();
    this.emit('update', { cleared: true });
  }

  query(q = {}) {
    const list = filterEntries(this.entries, { ...q, now: this.now() });
    const limit = Math.max(1, Math.min(2000, Number(q.limit) || 300));
    const money = this.getMoney();
    const hours = Math.max(1, Math.min(24 * 90, Number(q.hours) || 24));
    return {
      ok: true,
      money,
      stats: moneyStats(computeStats(list), list, money),
      window: windowStats(filterEntries(this.entries, { ...q, period: 'all', now: this.now() }), hours, money, this.now()),
      entries: list.slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, limit).map(e => withMoney(e, money)),
      total: list.length,
      allTotal: this.entries.length,
      settings: { horizonHours: this.opts.horizonHours, fillHours: this.opts.fillHours, checkIntervalSec: this.opts.checkIntervalSec, timeframe: TF },
      checking: this.checking
    };
  }
}

module.exports = { moneyStats, windowStats, withMoney, coinKeyOf, SignalJournal, normalizeSignal, evaluateEntry, computeStats, filterEntries, toCsv, fetchCandlesSince, FINAL, STATUS_RU, CSV_COLUMNS };
