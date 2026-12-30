'use strict';
// Торговый план: вердикт (LONG / SHORT / ЖДАТЬ / НЕТ СДЕЛКИ), вход, стоп, цели, чек-лист условий.
// Это аналитическая эвристика по публичным данным, а не гарантия движения цены.

const A = require('./analysis');
const { num, fmtPrice } = A;

const ENTER_SCORE = 66;
const WAIT_SCORE = 54;
const MIN_EDGE = 6;

// V7: правила, которые выросли из журнала 27.12 (24 стопа из 25, стоп ≈0.25% от цены).
const RULES = {
  stopAtr5: 1.5,          // стоп не ближе 1.5 ATR(5m)…
  stopAtr15: 1.0,         // …и не ближе 1 ATR(15m) — шум одной-двух свечей не должен выбивать
  structPadAtr5: 0.5,     // отступ стопа за уровень/стену
  maxFeeShare: 0.25,      // комиссия входа+выхода не больше 25% риска (раньше доходила до 80%)
  maxStopAtr15: 4,        // если для этого нужен стоп дальше 4 ATR(15m) и 1.5 ATR(1h) — рынок слишком тихий, входа нет
  maxStopAtr1h: 1.5,
  chaseExtAtr: 1.8,       // цена дальше 1.8 ATR(5m) от EMA21 в сторону сделки — поздно
  chaseRunAtr: 2.0,       // за последние 3 закрытые свечи (≈15 мин) цена уже прошла больше 2 ATR — поздно
  chaseBars: 3,
  counterRunAtr: 2.0,     // V7.2: за 15 мин цена прошла больше 2 ATR ПРОТИВ сделки (SHORT в разгар роста) …
  counterExtAtr: 2.0,     // … или ушла дальше 2 ATR от EMA21 против сделки — входа нет,
  turnBodyAtr: 0.3,       // пока не закроется 5m-свеча в сторону сделки с телом ≥ 0.3 ATR (разворот)
  spikeBodyAtr: 1.2,      // последняя свеча с телом ≥1.2 ATR в сторону сделки и объёмом ≥2× — вход на всплеске
  spikeVolume: 2,
  bookMin: 0.12,          // перевес стакана в сторону сделки обязателен
  minPassed: 6,           // из 9 условий
  // V7.6: объём закрытой 5m-свечи ≥ 1.5× среднего — обязательное условие (выключается REQUIRE_VOLUME=0 или в «Настройках»).
  // Журнал 28–29.12: с объёмом 6 плюсов из 7, без объёма 1 из 7.
  volumeMin: 1.5,
  requireVolume: process.env.REQUIRE_VOLUME !== '0'
};

const dirName = d => (d === 1 ? 'LONG' : 'SHORT');
const marketLabel = m => (m === 'swap' ? 'FUTURES' : 'SPOT');
const pct = x => `${(x * 100).toFixed(1)}%`;

// ---------- загрузка данных ----------
// Стакан с допустимой для биржи глубиной; если биржа отвергла лимит — повтор без лимита.
// Объём приводится к монете (контракты × contractSize), чтобы USD-оценки были верны на всех биржах.
async function fetchBook(client, symbol, market) {
  const limit = A.bookLimitFor(client && client.id, market);
  let book;
  try { book = await client.fetchOrderBook(symbol, limit); }
  catch (e) {
    if (limit === undefined) throw e;
    book = await client.fetchOrderBook(symbol);
  }
  const info = client.markets && client.markets[symbol] ? client.markets[symbol] : null;
  return A.normalizeBook(book, info);
}

// Шаг цены из спецификации рынка (точнее, чем оценка по стакану с пропусками уровней).
function marketTick(client, info) {
  const p = info && info.precision ? Number(info.precision.price) : NaN;
  if (!Number.isFinite(p) || p <= 0) return 0;
  const TICK_SIZE = 4;                                   // ccxt.TICK_SIZE
  if (client && client.precisionMode === TICK_SIZE) return p;
  return p >= 1 && Number.isInteger(p) ? 10 ** -p : p;   // DECIMAL_PLACES → 10^-p
}

async function fetchPlanData(client, symbol, market) {
  const errors = [];
  const call = async (name, fn) => {
    try { return await fn(); } catch (e) { errors.push(`${name}: ${String(e.message || e).slice(0, 120)}`); return null; }
  };
  const [book, c5, c15, c1h, trades, funding] = await Promise.all([
    call('стакан', () => fetchBook(client, symbol, market)),
    call('свечи 5m', () => client.fetchOHLCV(symbol, '5m', undefined, 120)),
    call('свечи 15m', () => client.fetchOHLCV(symbol, '15m', undefined, 100)),
    call('свечи 1h', () => client.fetchOHLCV(symbol, '1h', undefined, 100)),
    client.has && client.has.fetchTrades ? call('сделки', () => client.fetchTrades(symbol, undefined, 200)) : Promise.resolve(null),
    market === 'swap' && client.has && client.has.fetchFundingRate ? call('funding', () => client.fetchFundingRate(symbol)) : Promise.resolve(null)
  ]);
  const info = client.markets && client.markets[symbol] ? client.markets[symbol] : {};
  const rate = funding && Number.isFinite(Number(funding.fundingRate)) ? Number(funding.fundingRate) : null;
  return {
    book, c5, c15, c1h, trades,
    funding: rate,
    fundingInterval: funding && funding.interval ? String(funding.interval) : null,
    marketInfo: {
      contractSize: num(info.contractSize) || 1,
      minCost: info.limits && info.limits.cost ? num(info.limits.cost.min) : 0,
      tick: marketTick(client, info)
    },
    errors, now: Date.now()
  };
}

// ---------- геометрия сделки ----------
function buildGeometry(d, ctx) {
  const { mid, atr, tick, supports, resistances } = ctx;
  const atr15 = ctx.atr15 || atr * 2;
  const feePct = Number.isFinite(ctx.feePct) ? ctx.feePct : 0.1;
  const behind = d === 1 ? supports : resistances;   // структура «за спиной» входа
  const ahead = d === 1 ? resistances : supports;    // препятствия на пути к целям

  const pb = behind.find(l => {
    const dist = Math.abs(mid - l.price);
    return dist >= 0.15 * atr && dist <= 1.2 * atr;
  });
  let entry = mid, entryType = 'MARKET', entryNote = 'Вход по текущей цене (рыночный/агрессивный лимит).';
  if (pb) {
    entry = pb.price + d * 0.05 * atr;
    entryType = 'LIMIT';
    entryNote = `Лимитный вход у ${pb.kind === 'wall' ? 'стены стакана' : 'уровня'} ${fmtPrice(pb.price)}. Если цена не вернётся — сделку пропускаем, не догоняем.`;
  }
  entry = A.roundToTick(entry, tick);

  // V7: минимальный стоп = больший из шума (1.5 ATR 5m, 1 ATR 15m) и «комиссионного» минимума,
  // при котором вход+выход стоят не больше 25% риска. В V6 стоп упирался в 0.25% и выбивался за минуты.
  const volDist = Math.max(RULES.stopAtr5 * atr, RULES.stopAtr15 * atr15);
  const feeDist = entry * ((2 * feePct) / 100) / RULES.maxFeeShare;
  const minDist = Math.max(volDist, feeDist);
  const stopBasis = feeDist > volDist ? 'fee' : 'atr';
  const maxDist = Math.max(3 * atr15, minDist * 1.5);
  const struct = pb || behind.find(l => (d === 1 ? l.price < entry : l.price > entry) && Math.abs(entry - l.price) <= 2.5 * atr15);
  let stop;
  let stopNote;
  if (struct) {
    stop = struct.price - d * RULES.structPadAtr5 * atr;
    stopNote = `За ${struct.kind === 'wall' ? 'стеной' : 'уровнем'} ${fmtPrice(struct.price)}.`;
  } else {
    stop = entry - d * minDist;
    stopNote = stopBasis === 'fee' ? 'По комиссии: стоп такой, чтобы вход и выход стоили не больше 25% риска.' : 'По волатильности (1.5 ATR 5m / 1 ATR 15m).';
  }
  let dist = Math.abs(entry - stop);
  if (dist < minDist) {
    stop = entry - d * minDist;
    stopNote += stopBasis === 'fee' ? ' Расширен, чтобы комиссия была не больше 25% риска.' : ' Расширен по волатильности, чтобы не выбило шумом.';
  } else if (dist > maxDist) { stop = entry - d * maxDist; stopNote += ' Ограничен 3 ATR(15m).'; }
  stop = A.roundToTick(stop, tick, d === 1 ? 'down' : 'up');
  const risk = Math.abs(entry - stop) || tick || mid * 0.001;
  const feeShare = (feePct / 100) * (entry + stop) / risk;

  const obstacles = ahead
    .map(l => ({ ...l, dR: ((l.price - entry) * d) / risk }))
    .filter(o => o.dR > 0.2)
    .sort((a, b) => a.dR - b.dR);

  const tps = [];
  let prevR = 0;
  for (const r of [1, 1.8, 3]) {
    let rr = r;
    let note = `${r} × стоп`;
    const obs = obstacles.find(o => o.dR > prevR + 0.3 && o.dR < r && o.dR >= 0.8);
    if (obs) { rr = obs.dR - (0.1 * atr) / risk; note = `Перед ${obs.kind === 'wall' ? 'стеной' : 'уровнем'} ${fmtPrice(obs.price)}`; }
    if (rr <= prevR + 0.3) rr = prevR + 0.6;
    const price = A.roundToTick(entry + d * risk * rr, tick, d === 1 ? 'down' : 'up');
    tps.push({ price, r: Number((Math.abs(price - entry) / risk).toFixed(2)), note });
    prevR = rr;
  }

  return {
    d, entry: { type: entryType, price: entry, zone: [A.roundToTick(entry - 0.1 * atr, tick), A.roundToTick(entry + 0.1 * atr, tick)].sort((a, b) => a - b), note: entryNote },
    stopLoss: stop, stopNote, risk, stopDistPct: (risk / entry) * 100, feeShare, stopBasis, minDist,
    takeProfits: tps, firstObstacleR: obstacles.length ? obstacles[0].dR : Infinity,
    pullback: pb || null, struct: struct || null, obstacles
  };
}

// ---------- основной расчёт ----------
function buildPlan(data) {
  const now = data.now || Date.now();
  const market = data.market;
  const bk0 = A.balancedDepth(data.book || {});
  if (!bk0) return { ok: false, error: 'Стакан пуст или недоступен.' };

  const k5 = A.dropForming(data.c5 || [], A.TF_MS['5m'], now);
  const k15 = A.dropForming(data.c15 || [], A.TF_MS['15m'], now);
  const k1h = A.dropForming(data.c1h || [], A.TF_MS['1h'], now);
  if (k5.length < 30) return { ok: false, error: `Недостаточно свечей 5m (${k5.length}).` };

  const mid = bk0.mid;
  const tick = (data.marketInfo && num(data.marketInfo.tick)) || A.estimateTick(data.book);
  const closes5 = k5.map(c => num(c[4]));
  const atr = A.atr(k5, 14) || mid * 0.002;
  const atr15 = (k15.length >= 15 ? A.atr(k15, 14) : 0) || atr * 2;
  const atr1h = (k1h.length >= 15 ? A.atr(k1h, 14) : 0) || atr15 * 2;
  // V7: «погоня» — насколько цена уже убежала. Считаем в ATR(5m), чтобы правило одинаково работало для BTC и альтов.
  const ema21 = A.emaLast(closes5, 21);
  const refClose = closes5[Math.max(0, closes5.length - 1 - RULES.chaseBars)];
  const runAtr = (mid - refClose) / atr;
  const lastBar = k5[k5.length - 1];
  const lastBodyAtr = (num(lastBar[4]) - num(lastBar[1])) / atr;
  // Перевес стакана — в окне не дальше 1.5 ATR от цены (и не дальше, чем видна более короткая сторона).
  const bk = A.balancedDepth(data.book, { maxRange: 1.5 * atr });
  const trend = { '5m': A.trendOf(k5), '15m': A.trendOf(k15), '1h': A.trendOf(k1h) };
  const vr = A.volumeRatio(k5, 20);
  const flow = A.tradeFlow(data.trades, now);
  const change5 = ((mid - closes5[closes5.length - 1]) / closes5[closes5.length - 1]) * 100;
  const change20 = closes5.length >= 20 ? ((mid - closes5[closes5.length - 20]) / closes5[closes5.length - 20]) * 100 : 0;
  // V7.5: для слежения за стенами берём до 10 крупных заявок на сторону. Раньше брались 4 самые крупные,
  // и если рядом появлялась ещё более крупная, отслеживаемая стена «выпадала» из списка и ошибочно считалась снятой.
  const wallsAll = A.findWalls(data.book, mid, { top: 10 });
  const walls = { bids: wallsAll.bids.slice(0, 4), asks: wallsAll.asks.slice(0, 4) };
  // V7: сколько сделок прошло по цене каждой стены (поглощение). Настоящая стена «ест» встречные сделки и не исчезает.
  const wallTol = Math.max(2 * (tick || 0), mid * 0.0005);
  for (const [side, hitSide] of [['bids', 'sell'], ['asks', 'buy']]) {
    for (const w of wallsAll[side]) {
      w.absorbedUsd = Math.round((data.trades || []).reduce((s, t) => (t.side === hitSide && Math.abs(num(t.price) - w.price) <= wallTol ? s + (num(t.cost) || num(t.price) * num(t.amount)) : s), 0));
    }
  }
  const fundingRaw = Number.isFinite(data.funding) ? data.funding : null;
  const funding = fundingRaw === null ? null : A.fundingPer8h(fundingRaw, data.fundingInterval);   // в 8-часовом эквиваленте
  const feePct = Number.isFinite(data.feePct) ? data.feePct : A.feePctFor(market);

  // уровни: свинги разных таймфреймов + стены стакана
  const lv = [];
  const addSwing = (sw, tf, w) => {
    for (const h of sw.highs) lv.push({ price: h.price, kind: 'swing', tf, strength: w + h.touches, side: 'res' });
    for (const l of sw.lows) lv.push({ price: l.price, kind: 'swing', tf, strength: w + l.touches, side: 'sup' });
  };
  addSwing(A.swingLevels(k5.slice(-100)), '5m', 1);
  if (k15.length > 10) addSwing(A.swingLevels(k15.slice(-100)), '15m', 2);
  if (k1h.length > 10) addSwing(A.swingLevels(k1h.slice(-100), { left: 2, right: 2 }), '1h', 3);
  for (const w of walls.bids) lv.push({ price: w.price, kind: 'wall', tf: 'book', strength: 3, usd: w.usd, side: 'sup' });
  for (const w of walls.asks) lv.push({ price: w.price, kind: 'wall', tf: 'book', strength: 3, usd: w.usd, side: 'res' });
  const near = l => Math.abs(l.price - mid) / mid <= 0.1;
  const supports = lv.filter(l => l.price < mid && near(l)).sort((a, b) => b.price - a.price);
  const resistances = lv.filter(l => l.price > mid && near(l)).sort((a, b) => a.price - b.price);
  const ctx = { mid, atr, atr15, tick, supports, resistances, feePct };

  // V7: «опорная» стена для каждого направления — ближайшая крупная заявка за ценой (для LONG — bid ниже цены)
  // не дальше 2.5 ATR(15m). За ней ставится стоп, когда стена подтвердится как настоящая.
  const anchorFor = d => {
    const list = (d === 1 ? wallsAll.bids : wallsAll.asks).filter(w => (d === 1 ? w.price < mid : w.price > mid) && Math.abs(mid - w.price) <= 2.5 * atr15);
    list.sort((a, b) => Math.abs(mid - a.price) - Math.abs(mid - b.price));
    return list[0] ? { price: list[0].price, usd: Math.round(list[0].usd), absorbedUsd: list[0].absorbedUsd || 0, side: d === 1 ? 'bids' : 'asks' } : null;
  };
  const anchors = { LONG: anchorFor(1), SHORT: anchorFor(-1) };

  const agree = d => [trend['15m'], trend['1h']].filter(t => t === d).length;
  const oppose = d => [trend['15m'], trend['1h']].filter(t => t !== 0 && t !== d).length;

  const per = {};
  for (const d of [1, -1]) {
    const geo = buildGeometry(d, ctx);
    // для лимитного входа на откате считаем удаление от EMA21 по цене входа, а не по текущей цене
    const ext = ((geo.entry.price - ema21) / atr) * d, run = runAtr * d, spike = lastBodyAtr * d >= RULES.spikeBodyAtr && vr >= RULES.spikeVolume;
    // V7.2: движение ПРОТИВ сделки. В журнале 27.12 SHORT DOGE дан в разгар роста на 2.9 ATR за 15 мин и сразу ушёл в стоп.
    const counter = -run > RULES.counterRunAtr || -ext > RULES.counterExtAtr;
    const turned = lastBodyAtr * d >= RULES.turnBodyAtr;              // последняя закрытая 5m-свеча — в сторону сделки
    const counterBlocked = counter && !turned;
    const chase = {
      blocked: ext > RULES.chaseExtAtr || run > RULES.chaseRunAtr || spike || counterBlocked, ext, run, spike, counter, turned, counterBlocked,
      text: `${ext.toFixed(1)} ATR от EMA21, ${run.toFixed(1)} ATR за 15 мин${spike ? ', свеча-всплеск' : ''}${counter ? (turned ? ', против сделки, но свеча развернулась' : ', сильное движение против сделки без разворота') : ''}`
    };
    const volOk = geo.feeShare <= RULES.maxFeeShare + 0.01 && geo.risk <= Math.max(RULES.maxStopAtr15 * atr15, RULES.maxStopAtr1h * atr1h);
    let s = A.scoreDirection({ direction: d, imbalance: bk.imbalance, trend: trend['5m'], change5, change20, volumeRatio: vr, takerImbalance: flow.imbalance });
    s += agree(d) * 3 - oppose(d) * 3;
    if (geo.pullback) s += geo.pullback.kind === 'wall' ? 4 : 2;
    if (geo.firstObstacleR < 1.0) s -= 8; else if (geo.firstObstacleR < 1.5) s -= 3;
    if (funding !== null) { const f = funding * d; if (f >= 0.001) s -= 6; else if (f >= 0.0005) s -= 3; }
    if (bk.spreadPct > 0.15) s -= 5;
    if (bk.bidUsd + bk.askUsd < 5000) s -= 8;
    const checks = [
      { key: 'book', label: 'Стакан: перевес в сторону сделки ≥ 12%', ok: bk.imbalance * d >= 0.12, now: pct(bk.imbalance * d) },
      { key: 'volume', label: `Объём закрытой 5m-свечи ≥ ${RULES.volumeMin}× среднего`, ok: vr >= RULES.volumeMin, now: `${vr.toFixed(2)}×`, required: Boolean(RULES.requireVolume) },
      { key: 'flow', label: 'Агрессивные сделки в сторону сделки ≥ 10%', ok: flow.imbalance * d >= 0.1, now: pct(flow.imbalance * d) },
      { key: 'trend5', label: 'EMA 9/21 на 5m по направлению', ok: trend['5m'] === d, now: trend['5m'] === 0 ? '—' : trend['5m'] === 1 ? 'вверх' : 'вниз' },
      { key: 'htf', label: '15m/1h не против и хотя бы один за', ok: oppose(d) === 0 && agree(d) >= 1, now: `за ${agree(d)}, против ${oppose(d)}` },
      { key: 'room', label: 'Запас до ближайшего препятствия ≥ 1.5 стопа', ok: geo.firstObstacleR >= 1.5, now: Number.isFinite(geo.firstObstacleR) ? `${geo.firstObstacleR.toFixed(1)} стопа` : 'свободно' },
      { key: 'spread', label: 'Спред ≤ 0.15%', ok: bk.spreadPct <= 0.15, now: `${bk.spreadPct.toFixed(3)}%` },
      { key: 'chase', label: 'Нет погони и нет рывка против: ≤1.8 ATR от EMA21, ≤2 ATR за 15 мин в любую сторону (против — только после разворотной свечи), вход не на всплеске', ok: !chase.blocked, now: chase.text, required: true },
      { key: 'vol', label: 'Стоп по волатильности, комиссия ≤ 25% риска', ok: volOk, now: `стоп ${geo.stopDistPct.toFixed(2)}%, комиссия ${Math.round(geo.feeShare * 100)}% риска`, required: true }
    ];
    checks[0].required = true;                    // стакан в сторону сделки — обязательное условие
    if (chase.blocked) s -= 8;
    per[d] = { geo, chase, score: Math.max(0, Math.min(99, s)), checks, passed: checks.filter(c => c.ok).length, requiredOk: checks.every(c => !c.required || c.ok) };
  }

  // выбор направления
  const allowed = market === 'spot' ? [1] : [1, -1];
  const best = allowed.reduce((a, b) => (per[b].score > per[a].score ? b : a), allowed[0]);
  const edge = per[best].score - per[-best].score;
  const bestP = per[best];
  const spotBearish = market === 'spot' && per[-1].score - per[1].score >= MIN_EDGE;

  let verdict;
  if (!spotBearish && bestP.requiredOk && bestP.score >= ENTER_SCORE && edge >= MIN_EDGE && bestP.passed >= RULES.minPassed && bestP.geo.takeProfits[0].r >= 1) verdict = 'ENTER';
  else if (!spotBearish && ((bestP.score >= WAIT_SCORE && edge >= 3) || bestP.passed >= 5)) verdict = 'WAIT';
  else verdict = 'NO_TRADE';

  // V7.5: почему нет входа — для диагностики («Почему нет входов» на вкладке сигналов)
  const blockers = [];
  if (verdict !== 'ENTER') {
    if (spotBearish) blockers.push('spot_short');
    if (!(bestP.score >= ENTER_SCORE && edge >= MIN_EDGE)) blockers.push('score');
    for (const c of bestP.checks) if (c.required && !c.ok) blockers.push(c.key === 'chase' && bestP.chase.counterBlocked ? 'counter' : c.key);
    if (bestP.passed < RULES.minPassed) blockers.push('passed');
    if (bestP.geo.takeProfits[0].r < 1) blockers.push('tp1');
  }

  const geo = bestP.geo;
  const dirLabel = dirName(best);
  const mk = marketLabel(market);
  const unmet = bestP.checks.filter(c => !c.ok);
  const unmetRequired = unmet.filter(c => c.required);
  const nChecks = bestP.checks.length;
  const reasons = [];
  const cautions = [];

  for (const c of bestP.checks) if (c.ok) reasons.push(`${c.label} (сейчас ${c.now})`);
  if (geo.pullback) reasons.push(`Рядом ${geo.pullback.kind === 'wall' ? 'крупная заявка' : 'уровень'} ${fmtPrice(geo.pullback.price)} — есть за что прятать стоп.`);
  if (bk.spreadPct > 0.15) cautions.push(`Повышенный спред ${bk.spreadPct.toFixed(3)}% — проскальзывание съест часть прибыли.`);
  if (bk.bidUsd + bk.askUsd < 5000) cautions.push('Очень тонкий стакан — большие заявки будут двигать цену.');
  if (funding !== null && funding * best >= 0.0005) cautions.push(`Funding ${(funding * 100).toFixed(4)}% за 8 ч${data.fundingInterval && A.intervalHours(data.fundingInterval) !== 8 ? ` (биржа начисляет раз в ${data.fundingInterval})` : ''} — толпа уже перегружена в эту сторону.`);
  const feeShare = geo.stopDistPct > 0 ? (2 * feePct) / geo.stopDistPct : 0;
  if (bestP.chase.counterBlocked) cautions.push('Цена сильно идёт против сделки (например, SHORT в разгар роста). Ждём, пока движение остановится и закроется 5m-свеча в сторону сделки.');
  else if (bestP.chase.blocked) cautions.push('Цена уже прошла движение: вход сейчас — покупка вершины (или продажа дна). Ждём отката к EMA21 или уровню.');
  if (feeShare >= 0.3) cautions.push(`Стоп всего ${geo.stopDistPct.toFixed(2)}%: комиссия ≈ ${(2 * feePct).toFixed(2)}% за вход и выход съест ≈ ${Math.round(feeShare * 100)}% риска.`);
  if (oppose(best) > 0) cautions.push('Старшие таймфреймы (15m/1h) против направления — это контртренд.');
  if (flow.spanSec && flow.spanSec < 20) cautions.push(`Лента сделок покрывает только ${Math.round(flow.spanSec)} с — поток шумный.`);
  if (!flow.count) cautions.push('Лента сделок недоступна — вывод по потоку не используется.');
  if (market === 'swap' && funding === null) cautions.push('Funding недоступен через API этой биржи.');
  cautions.push('Стены стакана могут быть сняты в любой момент или быть spoofing — ориентируйся на исполнение, а не на размер заявки.');
  if (data.errors && data.errors.length) cautions.push(`Часть данных не получена: ${data.errors.join('; ')}`);

  const stopTxt = fmtPrice(geo.stopLoss);
  const invalidation = [
    best === 1 ? `Закрытие 5m-свечи ниже ${stopTxt}.` : `Закрытие 5m-свечи выше ${stopTxt}.`,
    geo.pullback && geo.pullback.kind === 'wall' ? `Заявка ${fmtPrice(geo.pullback.price)} исчезла без сделок — основа сценария пропала.` : 'Резкое исчезновение перевеса стакана против сделки.',
    'Лимитный вход не исполнился, а цена ушла к цели дальше, чем расстояние до стопа, — пропусти сделку.'
  ];

  let headline;
  const actions = [];
  if (verdict === 'ENTER') {
    headline = `${dirLabel} на ${mk}: вход ${geo.entry.type === 'LIMIT' ? 'лимиткой' : 'по рынку'} ${fmtPrice(geo.entry.price)}, стоп ${stopTxt}, цели ${geo.takeProfits.map(t => fmtPrice(t.price)).join(' / ')}.`;
    actions.push(`${geo.entry.type === 'LIMIT' ? 'Выставить лимитный' : 'Открыть'} ${dirLabel} ${geo.entry.type === 'LIMIT' ? 'ордер' : 'позицию'} около ${fmtPrice(geo.entry.price)} (зона ${fmtPrice(geo.entry.zone[0])}–${fmtPrice(geo.entry.zone[1])}).`);
    actions.push(`Сразу поставить стоп ${stopTxt} (${geo.stopDistPct.toFixed(2)}% от входа).`);
    actions.push(`Цели: TP1 ${fmtPrice(geo.takeProfits[0].price)}, TP2 ${fmtPrice(geo.takeProfits[1].price)}, TP3 ${fmtPrice(geo.takeProfits[2].price)}. Типовой сценарий: часть позиции на TP1 и перенос стопа в безубыток.`);
    actions.push(`Отмена сценария: ${invalidation[0]}`);
  } else if (verdict === 'WAIT') {
    headline = unmetRequired.length
      ? `Наклон ${dirLabel} на ${mk}, но не выполнено обязательное: ${unmetRequired.map(c => c.label.split(':')[0]).join('; ')} — входа нет.`
      : `Наклон ${dirLabel} на ${mk}, но условия выполнены ${bestP.passed}/${nChecks} — входа пока нет.`;
    actions.push('Не входить, пока не выполнятся недостающие условия (отмечены ниже красным).');
    if (unmet.length) actions.push(`Не хватает: ${unmet.map(c => c.label).join('; ')}.`);
    actions.push('Цена входа, стоп и цели появятся только после того, как условия выполнятся и стена в стакане подтвердится как настоящая.');
  } else {
    headline = spotBearish
      ? 'Перевес у продавцов, а на споте шорта нет — входа нет. Не покупаем.'
      : 'Нет заметного преимущества ни у покупателей, ни у продавцов — входа нет.';
    actions.push('Не открывать сделку. Лучший вход — тот, которого не было, если нет перевеса.');
    if (unmet.length) actions.push(`Ближайшее направление: ${dirLabel}, выполнено ${bestP.passed}/${nChecks} условий.`);
  }

  const chartCloses = closes5.slice(-60).concat([mid]);
  const levelsOut = {
    supports: supports.slice(0, 4).map(l => ({ price: l.price, kind: l.kind, tf: l.tf, usd: l.usd || null })),
    resistances: resistances.slice(0, 4).map(l => ({ price: l.price, kind: l.kind, tf: l.tf, usd: l.usd || null }))
  };

  const plan = {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    exchange: data.exchange, market, symbol: data.symbol,
    price: mid, tick, spreadPct: Number(bk.spreadPct.toFixed(4)),
    verdict, direction: verdict === 'NO_TRADE' ? null : dirLabel, bias: dirLabel,
    score: Math.round(bestP.score), scores: { LONG: Math.round(per[1].score), SHORT: Math.round(per[-1].score) }, edge: Math.round(edge),
    headline, actions, reasons, cautions, invalidation,
    checks: bestP.checks, checksPassed: bestP.passed, checksTotal: nChecks, requiredOk: bestP.requiredOk, blockers,
    entry: verdict === 'NO_TRADE' ? null : geo.entry,
    stopLoss: verdict === 'NO_TRADE' ? null : geo.stopLoss,
    stopNote: geo.stopNote,
    stopDistPct: Number(geo.stopDistPct.toFixed(3)),
    stopBasis: geo.stopBasis, feeSharePct: Number((geo.feeShare * 100).toFixed(1)), feePct,
    takeProfits: verdict === 'NO_TRADE' ? [] : geo.takeProfits,
    earlySignal: vr >= 1.8 && Math.abs(bk.imbalance) >= 0.18 && Math.abs(flow.imbalance) >= 0.12 && Math.sign(bk.imbalance) === Math.sign(flow.imbalance) && Math.sign(bk.imbalance) === best,
    metrics: {
      imbalancePct: Number((bk.imbalance * 100).toFixed(1)), bidUsd: Math.round(bk.bidUsd), askUsd: Math.round(bk.askUsd), depthRangePct: Number(bk.rangePct.toFixed(3)),
      volumeRatio: Number(vr.toFixed(2)), takerImbalancePct: Number((flow.imbalance * 100).toFixed(1)),
      buyUsd: Math.round(flow.buyUsd), sellUsd: Math.round(flow.sellUsd), tradesSpanSec: Math.round(flow.spanSec),
      atr, atrPct: Number(((atr / mid) * 100).toFixed(3)), atr15Pct: Number(((atr15 / mid) * 100).toFixed(3)), atr1hPct: Number(((atr1h / mid) * 100).toFixed(3)),
      extAtr: Number(bestP.chase.ext.toFixed(2)), runAtr: Number((runAtr * best).toFixed(2)), spike: bestP.chase.spike, change5m: Number(change5.toFixed(3)), change20bars: Number(change20.toFixed(3)),
      trend: { '5m': trend['5m'], '15m': trend['15m'], '1h': trend['1h'] }, fundingPct: funding === null ? null : Number((funding * 100).toFixed(4)),
      fundingRawPct: fundingRaw === null ? null : Number((fundingRaw * 100).toFixed(4)), fundingInterval: data.fundingInterval || null,
      contractSize: (data.book && data.book.contractSize) || 1
    },
    walls, wallsAll, anchors, wallTolPct: Number(((wallTol / mid) * 100).toFixed(4)), levels: levelsOut,
    depth: A.depthCurve(data.book),
    chart: { closes: chartCloses },
    marketInfo: data.marketInfo || {}
  };
  return plan;
}

// ---------- размер позиции ----------
// V5: учитываются комиссии за вход и выход. Риск = (расстояние до стопа + комиссии) × объём,
// поэтому реальный убыток по стопу равен выбранному риску, а прибыль на целях показана «чистой».
function applyRisk(plan, risk = {}) {
  if (!plan || !plan.ok) return plan;
  const out = { ...plan, sizing: null, sizingHint: null };
  if (!plan.entry || !plan.stopLoss) return out;
  const deposit = num(risk.deposit);
  if (deposit <= 0) { out.sizingHint = 'Введи депозит в блоке «Риск», чтобы получить размер позиции.'; return out; }
  const riskPct = Math.min(10, Math.max(0.1, num(risk.riskPct) || 1));
  const maxLev = Math.min(125, Math.max(1, num(risk.maxLeverage) || 5));
  const userFee = Number(risk.feePct);
  const feePct = Number.isFinite(userFee) && userFee >= 0 && risk.feePct !== '' && risk.feePct !== null && risk.feePct !== undefined
    ? Math.min(1, userFee) : A.DEFAULT_FEE_PCT[plan.market === 'swap' ? 'swap' : 'spot'];
  const fee = feePct / 100;
  const entry = plan.entry.price, stop = plan.stopLoss;
  const dist = Math.abs(entry - stop);
  const lossPerUnit = dist + fee * (entry + stop);        // цена + комиссия входа и выхода по стопу
  let riskUsd = (deposit * riskPct) / 100;
  let qty = riskUsd / lossPerUnit;
  let notional = qty * entry;
  const warnings = [];
  let leverage = 1;
  if (plan.market === 'spot') {
    if (notional > deposit) {
      const k = deposit / notional;
      qty *= k; notional = deposit; riskUsd *= k;
      warnings.push(`Размер ограничен депозитом: реальный риск ≈ ${riskUsd.toFixed(2)} USDT (${((riskUsd / deposit) * 100).toFixed(2)}%).`);
    }
  } else {
    const cap = deposit * maxLev;
    if (notional > cap) {
      const k = cap / notional;
      qty *= k; notional = cap; riskUsd *= k;
      warnings.push(`Размер ограничен плечом ×${maxLev}: реальный риск ≈ ${riskUsd.toFixed(2)} USDT.`);
    }
    leverage = Math.min(maxLev, Math.max(1, Math.ceil(notional / deposit)));
    const liqDistPct = (100 / leverage) * 0.9;
    if (plan.stopDistPct > liqDistPct * 0.7) warnings.push(`Стоп (${plan.stopDistPct.toFixed(2)}%) слишком близок к ликвидации при ×${leverage}. Уменьши размер или плечо.`);
  }
  const feeShare = (fee * (entry + stop)) / lossPerUnit;
  if (feeShare >= 0.2) warnings.push(`Комиссии — ${Math.round(feeShare * 100)}% от риска: стоп слишком близко для такой комиссии.`);
  const cs = num(plan.marketInfo && plan.marketInfo.contractSize) || 1;
  const net = plan.takeProfits.map(t => qty * Math.abs(t.price - entry) - qty * fee * (entry + t.price));
  out.sizing = {
    deposit, riskPct, riskUsd: Number(riskUsd.toFixed(2)), qty: Number(qty.toPrecision(5)), notionalUsd: Number(notional.toFixed(2)),
    leverage, marginUsd: Number((notional / leverage).toFixed(2)), contracts: cs !== 1 ? Number((qty / cs).toPrecision(5)) : null,
    feePct, feesAtStopUsd: Number((qty * fee * (entry + stop)).toFixed(2)),
    profits: net.map(p => Number(p.toFixed(2))),
    netR: net.map(p => Number((riskUsd > 0 ? p / riskUsd : 0).toFixed(2))),
    warnings
  };
  if (plan.marketInfo && plan.marketInfo.minCost && notional < plan.marketInfo.minCost) out.sizing.warnings.push(`Размер меньше минимального ордера биржи (${plan.marketInfo.minCost} USDT).`);
  return out;
}

module.exports = { fetchPlanData, fetchBook, marketTick, buildPlan, applyRisk, buildGeometry, RULES };
