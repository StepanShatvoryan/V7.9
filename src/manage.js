'use strict';
// V7.7: сопровождение сделки — стоп в безубыток с учётом комиссий и подтяжка стопа за ценой.
// Всё считается в «стопах» (R): 1 стоп = расстояние от входа до начального стопа.
//
//  0) С первого движения в плюс стоп идёт за лучшей ценой на расстоянии earlyGapR стопа (по умолчанию 1 —
//     то же расстояние, что у начального стопа): цена прошла +0.3 стопа — возможный минус уже −0.7, а не −1.
//     Так стоп не становится ближе к цене, чем начальный, и шум выбивает не чаще.
//  1) Безубыток: когда цена прошла в плюс beAtR стопа (по умолчанию 0.6), стоп переносится туда,
//     где закрытие уже покрывает комиссии входа и выхода (+ запас 0.05 стопа). Дальше сделка не закроется в минус.
//  2) TP1: закрывается tp1ClosePct% позиции (по умолчанию 50%), остальное идёт дальше.
//  3) Подтяжка: после безубытка стоп держится на trailAtr ATR(5m) (по умолчанию 1 ATR) позади лучшей цены,
//     но не ниже безубытка. Стоп двигается только в сторону прибыли и шагами не меньше stepAtr ATR (0.25 ATR),
//     чтобы не переставлять стоп на бирже на каждый тик.
//  4) Остаток закрывается по подтянутому стопу или на TP3.
//
// V7.8 (по журналу 29–30.12): по умолчанию beAtTp1 = 1 и earlyTrail = 0 — до TP1 стоп стоит на начальном месте
// и не двигается; на TP1 закрывается часть позиции и стоп встаёт в безубыток с комиссией, дальше подтяжка (п. 3).
// Ранний стоп за ценой (п. 0) и безубыток при +beAtR (п. 1) остаются в коде и включаются в настройках.
// Свечи: сначала проверяем стоп, который стоял до этой свечи, и только потом двигаем его по экстремуму свечи —
// так порядок внутри свечи не играет в нашу пользу (консервативно).

const A = require('./analysis');

const DEFAULTS = { enabled: true, earlyTrail: false, beAtTp1: true, earlyGapR: 1, beAtR: 0.6, trailAtr: 1, stepAtr: 0.25, tp1ClosePct: 50, bufferR: 0.05 };
const ATR_IN_STOP = 1 / 1.5;   // если ATR неизвестен: стоп V7 не ближе 1.5 ATR(5m), значит 1 ATR ≈ 0.67 стопа

const r4 = x => Number(x.toFixed(4));

function params(p = {}) {
  const out = { ...DEFAULTS };
  const flag = v => v === true || v === 'true' || Number(v) === 1;
  if (p.enabled !== undefined) out.enabled = Boolean(Number(p.enabled)) || p.enabled === true;
  for (const k of ['earlyTrail', 'beAtTp1']) if (p[k] !== undefined && p[k] !== null && p[k] !== '') out[k] = flag(p[k]);
  for (const k of ['earlyGapR', 'beAtR', 'trailAtr', 'stepAtr', 'tp1ClosePct', 'bufferR']) if (Number.isFinite(Number(p[k])) && p[k] !== '' && p[k] !== null) out[k] = Number(p[k]);
  return out;
}

// Цена, при которой закрытие даёт ноль после комиссий входа и выхода (feeFrac — доля за одну сторону).
function zeroPrice(entry, d, feeFrac) {
  return d === 1 ? (entry * (1 + feeFrac)) / (1 - feeFrac) : (entry * (1 - feeFrac)) / (1 + feeFrac);
}

// Подготовка: всё, что нужно, чтобы вести сделку. feePct — % за одну сторону.
// atrPct — ATR(5m) в % цены на момент сигнала.
function setup({ entry, stop, takeProfits = [], direction, market, feePct, atrPct }, p = {}) {
  const pr = params(p);
  const d = direction === 'LONG' ? 1 : -1;
  const risk = Math.abs(entry - stop);
  const fee = (Number.isFinite(feePct) ? feePct : A.feePctFor(market)) / 100;
  const tps = takeProfits.map(t => (typeof t === 'object' ? t.price : t));
  const priceAt = r => entry + d * r * risk;
  const rOf = price => ((price - entry) * d) / risk;
  const beR = rOf(zeroPrice(entry, d, fee)) + pr.bufferR;           // уровень безубытка с комиссиями, в стопах
  const atrR = Number(atrPct) > 0 ? ((Number(atrPct) / 100) * entry) / risk : ATR_IN_STOP;   // 1 ATR в стопах
  return { pr, d, entry, stop, risk, fee, tps, priceAt, rOf, beR, bePrice: priceAt(beR), atrR, trailR: pr.trailAtr * atrR, stepR: pr.stepAtr * atrR };
}

// Где стоп после того, как цена побывала на peakR (лучшее движение в стопах). tp1 — взят ли TP1.
function stopFor(S, peakR, tp1 = false) {
  const { pr } = S;
  if (!pr.enabled) return { r: tp1 ? 0 : -1, stage: tp1 ? 'tp1_be' : 'initial' };   // как раньше: после TP1 — вход
  const beReached = tp1 || (!pr.beAtTp1 && peakR >= pr.beAtR);   // V7.8: по умолчанию безубыток только на TP1
  if (!beReached) {
    if (!pr.earlyTrail) return { r: -1, stage: 'initial' };      // до TP1 стоп не двигается
    const early = Math.min(peakR - pr.earlyGapR, S.beR);         // до безубытка стоп идёт за ценой, но не выше уровня безубытка
    return early > -1 + 1e-9 ? { r: early, stage: early >= S.beR - 1e-9 ? 'be' : 'early' } : { r: -1, stage: 'initial' };
  }
  const trail = peakR - S.trailR;
  if (trail > S.beR + 1e-9) return { r: trail, stage: 'trail' };
  return { r: S.beR, stage: 'be' };
}

// Шаг по одной свече. state: { peakR, tp1, stopR, stage, closed, exitR, exitReason, partR }
// Возвращает true, если сделка закрылась на этой свече.
function step(S, state, hi, lo, { countTargets = true } = {}) {
  const { d, tps } = S;
  const fav = S.rOf(d === 1 ? hi : lo), adv = S.rOf(d === 1 ? lo : hi);
  const stopPrice = S.priceAt(state.stopR);
  // 1) стоп, стоявший до свечи
  if (adv <= state.stopR + 1e-12) {
    state.closed = true; state.exitR = state.stopR;
    state.exitReason = state.stage === 'initial' ? 'stop' : state.stage === 'early' ? 'early' : state.stage === 'trail' ? 'trail' : 'be';
    state.exitPrice = stopPrice;
    return true;
  }
  if (countTargets) {
    // 2) TP3 — закрываем остаток
    const last = tps[tps.length - 1];
    if (tps.length && S.rOf(last) <= fav) {
      if (!state.tp1 && tps.length > 1) { state.tp1 = true; state.partR = S.rOf(tps[0]); }
      state.closed = true; state.exitR = S.rOf(last); state.exitReason = 'tp3'; state.exitPrice = last;
      return true;
    }
    // 3) TP1 — часть позиции
    if (!state.tp1 && tps.length && S.rOf(tps[0]) <= fav) { state.tp1 = true; state.partR = S.rOf(tps[0]); }
    // 4) стоп двигается только после проверки этой свечи
    state.peakR = Math.max(state.peakR, fav);
  }
  const next = stopFor(S, state.peakR, state.tp1);
  // шаг по волатильности: стоп переставляется, только если сдвиг ≥ stepAtr ATR; переход в безубыток — всегда
  const toBe = next.stage === 'be' && state.stopR < S.beR - 1e-9;
  if (next.r > state.stopR + 1e-12 && (toBe || next.r - state.stopR >= S.stepR - 1e-9)) { state.stopR = next.r; state.stage = next.stage; state.moved = (state.moved || 0) + 1; }
  return false;
}

function initState() { return { peakR: 0, tp1: false, stopR: -1, stage: 'initial', closed: false, exitR: null, exitReason: null, partR: null, exitPrice: null, moved: 0 }; }

// Итог в стопах после комиссий: доля на TP1 + остаток по выходу.
function resultR(S, state, exitPriceOverride) {
  const feeR = price => (S.fee * (S.entry + price)) / S.risk;
  const net = price => S.rOf(price) - feeR(price);
  const exitPrice = Number.isFinite(exitPriceOverride) ? exitPriceOverride : state.exitPrice;
  if (!Number.isFinite(exitPrice)) return null;
  const part = state.tp1 && S.pr.enabled ? S.pr.tp1ClosePct / 100 : 0;
  const tp1Net = state.tp1 && part ? net(S.tps[0]) : 0;
  return r4(part * tp1Net + (1 - part) * net(exitPrice));
}

const STAGE_RU = { initial: 'начальный стоп', early: 'подтянут за ценой, минус меньше', be: 'безубыток с комиссией', trail: 'подтягивается за ценой', tp1_be: 'безубыток после TP1' };
const EXIT_RU = { stop: 'стоп', early: 'подтянутый стоп (минус меньше)', be: 'безубыток с комиссией', trail: 'стоп за ценой', tp3: 'TP3', time: 'время вышло' };

// План сопровождения для карточки и «Плана»: где стоп перейдёт в безубыток и как пойдёт дальше.
function describe(input, p = {}) {
  if (!(input.entry > 0) || !(input.stop > 0)) return null;
  const S = setup(input, p);
  if (!S.pr.enabled) return { enabled: false, text: 'Сопровождение выключено: стоп стоит до TP1, после TP1 — в точку входа.' };
  const fp = A.fmtPrice;
  const triggerPrice = S.pr.beAtTp1 && S.tps.length ? S.tps[0] : S.priceAt(S.pr.beAtR);
  const gapPct = (S.trailR * S.risk / S.entry) * 100, stepPct = (S.stepR * S.risk / S.entry) * 100;
  const before = S.pr.earlyTrail
    ? `Стоп сразу идёт за лучшей ценой на прежнем расстоянии (${(S.pr.earlyGapR * S.risk / S.entry * 100).toFixed(2)}%), только в сторону прибыли и шагами от ${stepPct.toFixed(2)}% (${S.pr.stepAtr} ATR).`
    : 'До TP1 стоп стоит на месте.';
  const beTxt = S.pr.beAtTp1
    ? `На TP1 (${fp(triggerPrice)}) закрыть ${S.pr.tp1ClosePct}% и перенести стоп → ${fp(S.bePrice)}: безубыток с комиссией.`
    : `Когда цена дойдёт до ${fp(triggerPrice)} (+${S.pr.beAtR} стопа), стоп → ${fp(S.bePrice)}: безубыток с комиссией. На TP1 закрыть ${S.pr.tp1ClosePct}%.`;
  return {
    enabled: true, beAtTp1: S.pr.beAtTp1, earlyTrail: S.pr.earlyTrail, beAtR: S.pr.beAtR, trailAtr: S.pr.trailAtr, stepAtr: S.pr.stepAtr, tp1ClosePct: S.pr.tp1ClosePct,
    triggerPrice: Number(triggerPrice.toPrecision(8)), bePrice: Number(S.bePrice.toPrecision(8)), trailGapPct: Number(gapPct.toFixed(3)),
    earlyGapR: S.pr.earlyGapR,
    text: `${before} ${beTxt} Дальше стоп в ${gapPct.toFixed(2)}% (${S.pr.trailAtr} ATR) за лучшей ценой, не ниже безубытка, до TP3.`
  };
}

module.exports = { DEFAULTS, params, setup, stopFor, step, initState, resultR, describe, zeroPrice, STAGE_RU, EXIT_RU };
