'use strict';
// V7: закрепление сигнала. Раньше вердикт пересчитывался на каждом кадре/скане, и сигнал прыгал:
// «входить» → «не входить» → снова «входить». Теперь:
//  1) подтверждение: условия входа должны продержаться ≥ confirmMs (по умолчанию 15 с, до V7.8 — 30 с), иначе это всплеск;
//  2) стена: вход показывается, только когда крупная заявка за ценой (опорная стена) подтвердилась как настоящая —
//     держится ≥ wallConfirmMs, видна в нескольких снимках, не снята и не урезана без сделок (поглощение не считается снятием);
//     пока этого нет, цена входа, стоп и цели скрыты (entryHidden);
//  3) закрепление: после подтверждения вход, стоп (за подтверждённой стеной) и цели фиксируются и не меняются,
//     пока цена не дойдёт до стопа, до TP3 (или до безубытка после TP1), либо не выйдет время;
//  4) пауза: после завершения новый вход по тому же ключу не раньше чем через cooldown.
// Ключ — пара на бирже (экран, «План») или монета (сканер: один сигнал на монету).

const A = require('./analysis');
const MG = require('./manage');
const { fmtPrice } = A;

const num = x => (Number.isFinite(Number(x)) ? Number(x) : 0);
const TF_MS = 5 * 60 * 1000;
const OUTCOME_RU = {
  stop: 'стоп', breakeven: 'безубыток с комиссией', trail: 'стоп за ценой (в плюс)', early: 'подтянутый стоп (минус меньше)', tp3: 'TP3', expired: 'время вышло',
  not_filled: 'лимитка не исполнилась', missed: 'цена ушла без входа', released: 'снято вручную'
};
const hhmm = ts => new Date(ts).toISOString().slice(11, 16) + ' UTC';
const usdShort = v => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${Math.round(v / 1e3)}k` : String(Math.round(v)));
const refOf = p => `${p.exchange}:${p.market}:${p.symbol}`;
const SIDE = { LONG: 'bids', SHORT: 'asks' };

class SignalLock {
  constructor({
    confirmMs = 15e3, confirmWindowMs = 5 * 60e3,
    fillHours = Number(process.env.SIGNAL_FILL_HOURS || 2), horizonHours = Number(process.env.SIGNAL_HORIZON_HOURS || 12),
    cooldownLossMin = 30, cooldownWinMin = 10,
    requireWall = process.env.REQUIRE_WALL !== '0',
    wallConfirmMs = Number(process.env.WALL_CONFIRM_SECONDS || 15) * 1000,
    wallMinSeen = 3, wallKeepShare = 0.6, wallStaleMs = 5 * 60e3,
    manage = MG.DEFAULTS,             // V7.7: сопровождение стопа (src/manage.js); меняется через opts.manage
    log = () => {}, now = () => Date.now()
  } = {}) {
    this.opts = { confirmMs, confirmWindowMs, fillHours, horizonHours, cooldownLossMin, cooldownWinMin, requireWall, wallConfirmMs, wallMinSeen, wallKeepShare, wallStaleMs, manage };
    this.now = now;
    this.log = log;
    this.map = new Map();
    this.walls = new Map();          // `${key}|${биржа:рынок:пара}|${направление}` → запись о стене
    this.pulled = new Map();         // `${key}|${направление}` → сколько стен снято/пробито с последнего закрепления
    this.seq = 0;
  }

  get(key) { return this.map.get(key) || null; }
  isLocked(key) { const s = this.map.get(key); return Boolean(s && s.phase === 'locked'); }
  list() { return [...this.map.entries()].map(([key, s]) => ({ key, ...publicState(s) })); }
  clear() { this.map.clear(); this.walls.clear(); this.pulled.clear(); }

  // Снять закрепление вручную (например, лимитка больше не нужна). Дальше — обычная пауза.
  release(key, now = this.now()) {
    const s = this.map.get(key);
    if (!s || s.phase !== 'locked') return false;
    this.map.set(key, { phase: 'cooldown', until: now + this.opts.cooldownWinMin * 60e3, outcome: 'released', direction: s.direction, lockId: s.lockId });
    return true;
  }

  // ---------- стены ----------
  // Снимок стакана для пары: обновляет записи об опорных стенах обоих направлений.
  // Один и тот же расчёт (кэш «Плана» живёт 5 с) не считается новым снимком.
  observeWalls(key, plan, now = this.now()) {
    if (!plan || !plan.ok || !plan.walls || !Number.isFinite(plan.price)) return;
    const wallList = plan.wallsAll || plan.walls;
    const gen = plan.generatedAt || String(now);
    const ref = refOf(plan);
    for (const dir of ['LONG', 'SHORT']) {
      const wk = `${key}|${ref}|${dir}`;
      let rec = this.walls.get(wk);
      if (rec && rec.lastGen === gen) continue;
      if (rec && now - rec.lastAt > this.opts.wallStaleMs) { this.walls.delete(wk); rec = null; }      // давно не видели — начинаем заново
      const d = dir === 'LONG' ? 1 : -1;
      if (rec) {
        const tol = rec.price * Math.max(num(plan.wallTolPct), 0.05) / 100;
        const same = (wallList[SIDE[dir]] || []).find(w => Math.abs(w.price - rec.price) <= tol);
        const crossed = d === 1 ? plan.price <= rec.price : plan.price >= rec.price;
        if (same && !crossed) {
          rec.seen++; rec.lastAt = now; rec.lastGen = gen; rec.lastUsd = same.usd;
          rec.maxUsd = Math.max(rec.maxUsd, same.usd);
          rec.absorbedUsd = Math.max(rec.absorbedUsd, num(same.absorbedUsd));
          const shrink = rec.maxUsd - same.usd;
          if (same.usd < this.opts.wallKeepShare * rec.maxUsd && rec.absorbedUsd < 0.5 * shrink) {
            this._wallGone(key, dir, rec, plan, 'урезана без сделок', now);
            this.walls.delete(wk);
          }
          continue;
        }
        this._wallGone(key, dir, rec, plan, crossed ? 'пробита ценой' : 'снята без сделок', now);
        this.walls.delete(wk);
      }
      const a = plan.anchors && plan.anchors[dir];
      if (a) this.walls.set(wk, { price: a.price, side: SIDE[dir], firstAt: now, lastAt: now, lastGen: gen, seen: 1, maxUsd: a.usd, lastUsd: a.usd, absorbedUsd: num(a.absorbedUsd), ref });
    }
  }

  _wallGone(key, dir, rec, plan, why, now) {
    const pk = `${key}|${dir}`;
    this.pulled.set(pk, (this.pulled.get(pk) || 0) + 1);
    this.pulled.set(`${pk}|last`, { price: rec.price, usd: Math.round(rec.maxUsd), why, at: new Date(now).toISOString() });
    if (rec.seen >= 2) this.log(`Стена ${fmtPrice(rec.price)} (${usdShort(rec.maxUsd)} USDT) по ${plan.symbol} ${String(plan.exchange).toUpperCase()} ${why} — вход ${dir} не показан.`);
  }

  // Состояние опорной стены для направления: none | checking | confirmed.
  wallStatus(key, plan, dir, now = this.now()) {
    const rec = this.walls.get(`${key}|${refOf(plan)}|${dir}`);
    const pk = `${key}|${dir}`;
    const lastPulled = this.pulled.get(`${pk}|last`) || null;
    const base = { pulledCount: this.pulled.get(pk) || 0, lastPulled, needSec: Math.round(this.opts.wallConfirmMs / 1000), needSeen: this.opts.wallMinSeen };
    const pulledTxt = lastPulled ? ` Прошлая стена ${fmtPrice(lastPulled.price)} ${lastPulled.why}.` : '';
    if (!rec) return { ...base, state: 'none', text: `За ценой нет крупной заявки, за которой можно поставить стоп. Вход не показываю, пока она не появится и не подтвердится.${pulledTxt}` };
    const ageSec = Math.round((rec.lastAt - rec.firstAt) / 1000);
    const confirmed = rec.seen >= this.opts.wallMinSeen && rec.lastAt - rec.firstAt >= this.opts.wallConfirmMs && rec.lastUsd >= this.opts.wallKeepShare * rec.maxUsd;
    const out = { ...base, state: confirmed ? 'confirmed' : 'checking', price: rec.price, usd: Math.round(rec.lastUsd), maxUsd: Math.round(rec.maxUsd), seen: rec.seen, ageSec, absorbedUsd: Math.round(rec.absorbedUsd) };
    const absorbed = rec.absorbedUsd > 0 ? `, по ней уже исполнено ${usdShort(rec.absorbedUsd)} USDT` : '';
    out.text = confirmed
      ? `Стена ${fmtPrice(rec.price)} (${usdShort(rec.lastUsd)} USDT) настоящая: держится ${ageSec} с, видна в ${rec.seen} снимках, не снята${absorbed}.`
      : `Проверяю стену ${fmtPrice(rec.price)} (${usdShort(rec.lastUsd)} USDT): держится ${ageSec} из ${base.needSec} с, снимков ${rec.seen} из ${base.needSeen}${absorbed}.${pulledTxt}`;
    return out;
  }

  // plan — свежий результат buildPlan. candles — 5m-свечи (сырые, с формирующейся). ref — где закреплено (для сканера).
  apply(key, plan, { candles = [], now = this.now(), ref = null } = {}) {
    if (!plan || !plan.ok) return plan;
    this.observeWalls(key, plan, now);
    let st = this.map.get(key);

    if (st && st.phase === 'locked') {
      const movedBefore = st.m ? st.m.moved || 0 : 0;
      const ended = this._track(st, plan.price, candles, now);
      if (!ended && st.m && (st.m.moved || 0) > movedBefore) {
        const mi = manageInfo(st);
        this.log(`Стоп ${st.direction} ${st.symbol} ${String(st.exchange).toUpperCase()}: перенести на ${fmtPrice(mi.stop)} — ${mi.stageRu}.`, 'info');
      }
      if (!ended) return lockedView(st, plan, now, false, this);
      const win = ended === 'tp3' || ended === 'breakeven' || ended === 'trail';
      st = { phase: 'cooldown', until: now + (win ? this.opts.cooldownWinMin : this.opts.cooldownLossMin) * 60e3, outcome: ended, direction: st.direction, lockId: st.lockId, endedAt: now };
      this.map.set(key, st);
    }

    const hidden = (p, extra = {}) => ({ ...p, entryHidden: true, wall: p.bias ? this.wallStatus(key, p, p.bias, now) : null, ...extra });

    if (st && st.phase === 'cooldown') {
      if (now >= st.until) { this.map.delete(key); st = null; }
      else {
        const info = { phase: 'cooldown', outcome: st.outcome, outcomeRu: OUTCOME_RU[st.outcome] || st.outcome, until: new Date(st.until).toISOString(), lockId: st.lockId };
        if (plan.verdict !== 'ENTER') return hidden(plan, { lock: info });
        return hidden(plan, {
          verdict: 'WAIT', lock: info,
          headline: `Прошлый сигнал закончился (${info.outcomeRu}). Пауза до ${hhmm(st.until)}, чтобы не входить снова в ту же суету.`,
          actions: ['Не входить до конца паузы. Если условия сохранятся после неё — сигнал появится заново и снова пройдёт подтверждение.']
        });
      }
    }

    if (plan.verdict !== 'ENTER') {
      if (st && st.phase === 'confirm') this.map.delete(key);
      return hidden(plan);
    }

    const dir = plan.direction;
    const fresh = !st || st.phase !== 'confirm' || st.direction !== dir || now - st.firstAt > this.opts.confirmWindowMs;
    if (fresh) {
      st = { phase: 'confirm', direction: dir, firstAt: now, checks: 1 };
      this.map.set(key, st);
    } else st.checks++;
    const wall = this.wallStatus(key, plan, dir, now);
    const timeOk = now - st.firstAt >= this.opts.confirmMs;
    const wallOk = !this.opts.requireWall || wall.state === 'confirmed';
    if (!timeOk || !wallOk) {
      const left = Math.max(1, Math.round((this.opts.confirmMs - (now - st.firstAt)) / 1000));
      const lines = [];
      if (!timeOk) lines.push(`условия должны продержаться ещё ≈${left} с`);
      if (!wallOk) lines.push(wall.state === 'none' ? 'за ценой нет крупной заявки' : 'стена ещё проверяется');
      return hidden(plan, {
        verdict: 'WAIT', wall,
        lock: { phase: 'confirm', since: new Date(st.firstAt).toISOString(), leftSec: timeOk ? 0 : left, waitingWall: !wallOk },
        headline: `Условия входа ${dir} выполнены, но вход пока не показываю: ${lines.join(', ')}.`,
        actions: [
          'Пока не входить. Цена входа появится, когда стена в стакане подтвердится как настоящая; стоп будет за этой стеной.',
          wall.text
        ]
      });
    }
    const locked = this._lock(key, plan, now, ref, wall.state === 'confirmed' ? wall : null);
    this.pulled.delete(`${key}|${dir}`); this.pulled.delete(`${key}|${dir}|last`);
    return lockedView(locked, plan, now, true, this);
  }

  _lock(key, plan, now, ref, wall) {
    const d = plan.direction === 'LONG' ? 1 : -1;
    const isLimit = plan.entry.type === 'LIMIT';
    const entry = plan.entry.price;
    let stopLoss = plan.stopLoss, stopNote = plan.stopNote;
    let takeProfits = plan.takeProfits.map(t => ({ ...t }));
    // стоп — за подтверждённой стеной (с отступом 0.5 ATR 5m), но не ближе минимального стопа V7
    if (wall && plan.metrics && plan.metrics.atr) {
      const wallStop = A.roundToTick(wall.price - d * 0.5 * plan.metrics.atr, plan.tick, d === 1 ? 'down' : 'up');
      if ((stopLoss - wallStop) * d > 0) {
        const oldRisk = Math.abs(entry - stopLoss), risk = Math.abs(entry - wallStop);
        if (risk <= oldRisk * 2) {                         // стена слишком далеко — стоп остаётся по волатильности
          stopLoss = wallStop;
          stopNote = `За подтверждённой стеной ${fmtPrice(wall.price)} (${usdShort(wall.usd)} USDT).`;
          takeProfits = takeProfits.map(t => ({ ...t, price: A.roundToTick(entry + d * risk * t.r, plan.tick, d === 1 ? 'down' : 'up') }));
        }
      } else stopNote = `${stopNote} Подтверждённая стена ${fmtPrice(wall.price)} — между входом и стопом.`;
    }
    const st = {
      phase: 'locked', lockId: `${key}:${now}:${++this.seq}`, key, ref: ref || { exchange: plan.exchange, market: plan.market, symbol: plan.symbol },
      direction: plan.direction, d, lockedAt: now,
      entry: { ...plan.entry }, stopLoss, takeProfits,
      score: plan.score, checksPassed: plan.checksPassed, stopDistPct: Number(((Math.abs(entry - stopLoss) / entry) * 100).toFixed(3)), stopNote,
      reasons: plan.reasons.slice(), invalidation: plan.invalidation.slice(),
      wall: wall ? { price: wall.price, usd: wall.usd, ageSec: wall.ageSec, seen: wall.seen, absorbedUsd: wall.absorbedUsd, pulledBefore: wall.pulledCount } : null,
      wallLost: null,
      filled: !isLimit, filledAt: isLimit ? null : now,
      fillDeadline: now + this.opts.fillHours * 3600e3,
      expiresAt: isLimit ? null : now + this.opts.horizonHours * 3600e3,
      tpIdx: 0, processedTs: 0, lastPrice: plan.price, lastUpdate: now,
      exchange: plan.exchange, market: plan.market, symbol: plan.symbol,
      // V7.7: сопровождение — параметры фиксируются в момент закрепления
      feePct: Number.isFinite(plan.feePct) ? plan.feePct : A.feePctFor(plan.market),
      mp: MG.params(this.opts.manage), atrPct: plan.metrics && Number(plan.metrics.atrPct) > 0 ? Number(plan.metrics.atrPct) : null
    };
    st.m = st.mp.enabled ? MG.initState() : null;
    this.map.set(key, st);
    return st;
  }

  // Ведём закреплённый сигнал по свечам после момента закрепления и по текущей цене.
  // Возвращает исход, если сигнал завершился, иначе null.
  _track(st, price, candles, now) {
    const d = st.d, entry = st.entry.price;
    const risk = Math.abs(entry - st.stopLoss);
    const tps = st.takeProfits.map(t => t.price);
    const step = (hi, lo, ts) => {
      let fillBar = false;
      if (!st.filled) {
        if (ts >= st.fillDeadline) return 'not_filled';
        const touched = d === 1 ? lo <= entry : hi >= entry;
        if (!touched) return (d === 1 ? hi >= entry + risk : lo <= entry - risk) ? 'missed' : null;
        st.filled = true; st.filledAt = ts; st.expiresAt = ts + this.opts.horizonHours * 3600e3; fillBar = true;
      }
      if (ts >= st.expiresAt) return 'expired';
      if (st.m) {
        const S = manageSetup(st);
        const closed = MG.step(S, st.m, hi, lo, { countTargets: !fillBar });
        st.tpIdx = Math.max(st.tpIdx, tps.filter(t => S.rOf(t) <= st.m.peakR + 1e-12).length, st.m.tp1 ? 1 : 0);
        if (!closed) return null;
        return { stop: 'stop', early: 'early', be: 'breakeven', trail: 'trail', tp3: 'tp3' }[st.m.exitReason] || 'stop';
      }
      const stopNow = st.tpIdx > 0 ? entry : st.stopLoss;
      if (d === 1 ? lo <= stopNow : hi >= stopNow) return st.tpIdx > 0 ? 'breakeven' : 'stop';     // стоп раньше цели (консервативно)
      if (!fillBar) while (st.tpIdx < tps.length && (d === 1 ? hi >= tps[st.tpIdx] : lo <= tps[st.tpIdx])) st.tpIdx++;
      return st.tpIdx >= tps.length ? 'tp3' : null;
    };
    const bars = (candles || []).filter(c => num(c[0]) >= st.lockedAt).sort((a, b) => a[0] - b[0]);
    for (const c of bars) {
      const ts = num(c[0]);
      const closed = ts + TF_MS <= now;
      if (closed && ts <= st.processedTs) continue;
      const r = step(num(c[2]), num(c[3]), ts);
      if (r) return r;
      if (closed) st.processedTs = ts;
    }
    if (Number.isFinite(price) && price > 0) {
      st.lastPrice = price; st.lastUpdate = now;
      const r = step(price, price, now);
      if (r) return r;
    }
    if (!st.filled && now >= st.fillDeadline) return 'not_filled';
    if (st.filled && now >= st.expiresAt) return 'expired';
    return null;
  }
}

function manageSetup(st) {
  return MG.setup({ entry: st.entry.price, stop: st.stopLoss, takeProfits: st.takeProfits, direction: st.direction, market: st.market, feePct: st.feePct, atrPct: st.atrPct }, st.mp);
}
// Где стоит стоп сейчас: с сопровождением — подтянутый, без него — начальный или вход после TP1
function stopNowOf(st) {
  if (st.m) return Number(manageSetup(st).priceAt(st.m.stopR).toPrecision(10));
  return st.tpIdx > 0 ? st.entry.price : st.stopLoss;
}
// V7.7: что со стопом сейчас и когда он сдвинется дальше
function manageInfo(st) {
  if (!st.m) return null;
  const S = manageSetup(st), fp = fmtPrice, m = st.m, pr = st.mp;
  const stop = stopNowOf(st);
  const lossLeftPct = Math.max(0, -m.stopR) * st.stopDistPct;
  let next;
  if (m.stage === 'initial' && pr.beAtTp1 !== false && !pr.earlyTrail) next = `Стоп стоит на месте до TP1${S.tps.length ? ` (${fp(S.tps[0])})` : ''}. На TP1 закрыть ${pr.tp1ClosePct}% и перенести стоп → ${fp(S.bePrice)}, безубыток с комиссией.`;
  else if (m.stage === 'initial' || m.stage === 'early') next = `Стоп идёт за лучшей ценой на прежнем расстоянии и сдвигается шагами от ${pr.stepAtr} ATR. При ${fp(S.priceAt(pr.beAtR))} стоп → ${fp(S.bePrice)}, безубыток с комиссией.`;
  else if (m.stage === 'be') next = `Стоп в безубытке с комиссией. Дальше он пойдёт за ценой на ${pr.trailAtr} ATR, когда цена пройдёт ${fp(S.priceAt(S.beR + S.trailR + S.stepR))}.`;
  else next = `Стоп идёт за лучшей ценой ${fp(S.priceAt(m.peakR))} на ${pr.trailAtr} ATR, шагами от ${pr.stepAtr} ATR, и двигается только в сторону прибыли.`;
  return {
    stage: m.stage, stageRu: MG.STAGE_RU[m.stage], stop, peakR: Number(m.peakR.toFixed(3)), tp1Closed: m.tp1 ? pr.tp1ClosePct : 0,
    lossLeftPct: Number(lossLeftPct.toFixed(3)), moved: m.moved || 0, next
  };
}

function stateRu(st) {
  if (!st.filled) return 'ждёт входа (лимитка)';
  if (st.m) {
    const mi = manageInfo(st);
    return `${st.m.tp1 ? `TP1 взят (закрыто ${st.mp.tp1ClosePct}%), ` : ''}стоп ${fmtPrice(mi.stop)} — ${mi.stageRu}`;
  }
  if (st.tpIdx >= 2) return `взяты TP1 и TP2, стоп в безубытке`;
  if (st.tpIdx === 1) return 'TP1 взят, стоп перенесён в безубыток';
  return 'в позиции';
}

function publicState(st) {
  if (st.phase !== 'locked') return { phase: st.phase, direction: st.direction, outcome: st.outcome || null, until: st.until ? new Date(st.until).toISOString() : null };
  return {
    phase: 'locked', lockId: st.lockId, direction: st.direction, state: stateRu(st),
    lockedAt: new Date(st.lockedAt).toISOString(), filled: st.filled, tpHit: st.tpIdx,
    expiresAt: st.expiresAt ? new Date(st.expiresAt).toISOString() : null,
    fillDeadline: st.filled ? null : new Date(st.fillDeadline).toISOString(),
    exchange: st.exchange, market: st.market, symbol: st.symbol,
    entry: st.entry.price, stopLoss: stopNowOf(st), initialStop: st.stopLoss, lastPrice: st.lastPrice,
    wall: st.wall, wallLost: st.wallLost, manage: st.filled ? manageInfo(st) : null
  };
}

// Закреплённый план: живые метрики (стакан, график, чек-лист) из свежего расчёта, а вход/стоп/цели — зафиксированные.
function lockedView(st, fresh, now, justLocked = false, lock = null) {
  const dirLabel = st.direction;
  const stopNow = stopNowOf(st);
  const sameSymbol = fresh.exchange === st.exchange && fresh.market === st.market && fresh.symbol === st.symbol;
  // стена, за которой стоит стоп, исчезла? Сигнал не переключаем, но предупреждаем.
  if (st.wall && lock && sameSymbol && !st.wallLost) {
    const rec = lock.walls.get(`${st.key}|${refOf(fresh)}|${dirLabel}`);
    if (!rec || Math.abs(rec.price - st.wall.price) > st.wall.price * 0.001) st.wallLost = { at: new Date(now).toISOString() };
  }
  const out = {
    ...fresh,
    exchange: st.exchange, market: st.market, symbol: st.symbol,
    verdict: 'ENTER', direction: dirLabel, bias: dirLabel, entryHidden: false,
    score: st.score, checksPassed: st.checksPassed,
    entry: st.entry, stopLoss: stopNow, takeProfits: st.takeProfits, stopDistPct: st.stopDistPct, stopNote: st.stopNote,
    reasons: st.reasons, invalidation: st.invalidation,
    price: sameSymbol ? fresh.price : st.lastPrice,
    wall: st.wall ? { state: st.wallLost ? 'lost' : 'confirmed', ...st.wall } : null,
    lock: { ...publicState(st), justLocked, freshVerdict: fresh.verdict, freshBias: fresh.bias }
  };
  const tp = st.takeProfits.map(t => fmtPrice(t.price)).join(' / ');
  out.headline = `Сигнал закреплён в ${hhmm(st.lockedAt)}: ${dirLabel} ${st.entry.type === 'LIMIT' ? 'лимиткой' : 'по рынку'} ${fmtPrice(st.entry.price)}, стоп ${fmtPrice(stopNow)}, цели ${tp}. Сейчас: ${stateRu(st)}.`;
  const actions = [];
  if (st.wall) actions.push(`Стена ${fmtPrice(st.wall.price)} (${usdShort(st.wall.usd)} USDT) подтверждена: держалась ${st.wall.ageSec} с, видна в ${st.wall.seen} снимках${st.wall.absorbedUsd ? `, по ней исполнено ${usdShort(st.wall.absorbedUsd)} USDT` : ''}.`);
  if (!st.filled) {
    actions.push(`1) Вход: лимитный ${dirLabel} ордер около ${fmtPrice(st.entry.price)}. Если до ${hhmm(st.fillDeadline)} не исполнится или цена уйдёт к цели дальше, чем расстояние до стопа, без нас — сигнал снимается.`);
    actions.push(`2) Сразу после входа — стоп ${fmtPrice(st.stopLoss)} (${st.stopDistPct.toFixed(2)}% от входа)${st.wall ? ', за стеной' : ''}.`);
  } else if (justLocked) {
    actions.push(`1) Вход по рынку около ${fmtPrice(st.entry.price)}.`);
    actions.push(`2) Сразу после входа — стоп ${fmtPrice(st.stopLoss)} (${st.stopDistPct.toFixed(2)}% от входа)${st.wall ? ', за стеной' : ''}.`);
  } else {
    const mi = manageInfo(st);
    if (mi) {
      actions.push(`Стоп сейчас ${fmtPrice(stopNow)} — ${mi.stageRu}${mi.stage === 'initial' || mi.stage === 'early' ? ` (возможный минус ${mi.lossLeftPct.toFixed(2)}% цены вместо ${st.stopDistPct.toFixed(2)}%)` : ''}. Передвинь стоп на бирже туда же.`);
      actions.push(mi.next);
    } else actions.push(`Держать стоп ${fmtPrice(stopNow)}${st.tpIdx > 0 ? ' (безубыток)' : st.wall ? ' за стеной' : ''}. Не двигать его ближе — в V6 именно близкий стоп выбивало шумом.`);
  }
  if (st.m && (!st.filled || justLocked)) {
    const plan = MG.describe({ entry: st.entry.price, stop: st.stopLoss, takeProfits: st.takeProfits, direction: st.direction, market: st.market, feePct: st.feePct, atrPct: st.atrPct }, st.mp);
    if (plan) actions.push(`3) Сопровождение: ${plan.text}`);
  }
  actions.push(`Цели: ${tp}. Сигнал не переключится, пока цена не дойдёт до стопа или цели, либо не выйдет время.`);
  out.actions = actions;
  const cautions = fresh.cautions.slice();
  if (st.wallLost) cautions.unshift('Стена, за которой стоит стоп, пропала из стакана. План не переключается, но опора слабее — реши сам, держать ли сделку.');
  if (fresh.verdict !== 'ENTER' || fresh.bias !== dirLabel) {
    cautions.unshift(st.filled
      ? 'Свежий расчёт уже не подтверждает вход. План не переключается: стоп стоит, решение о досрочном выходе — твоё.'
      : 'Свежий расчёт уже не подтверждает вход. Пока лимитка не исполнилась, её можно отменить вручную (кнопка «Снять закрепление»).');
  }
  if (!sameSymbol) cautions.unshift(`Цена по ${String(st.exchange).toUpperCase()} в этом проходе не обновилась — показана последняя известная.`);
  out.cautions = cautions;
  return out;
}

module.exports = { SignalLock, lockedView, OUTCOME_RU };
