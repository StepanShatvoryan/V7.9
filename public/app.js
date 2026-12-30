'use strict';
const socket = io();
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => {
  n = Number(n);
  if (!Number.isFinite(n)) return '—';
  const a = Math.abs(n), d = a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : a >= 0.01 ? 6 : 8;
  return n.toFixed(d).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
};
const usd = n => { n = Number(n); if (!Number.isFinite(n)) return '—'; return n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : n.toFixed(0); };
const time = s => (s ? new Date(s).toLocaleTimeString() : '—');
const ago = s => { const m = Math.round((Date.now() - new Date(s).getTime()) / 60000); return m < 1 ? 'только что' : m < 60 ? `${m} мин назад` : `${Math.round(m / 60)} ч назад`; };
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* ignore */ } }
};
const mkLabel = m => (m === 'swap' ? 'FUTURES' : 'SPOT');
const mkBadge = m => `<span class="badge-mk mk-${m === 'swap' ? 'swap' : 'spot'}">${mkLabel(m)}</span>`;

/* ---------------- вкладки и режимы ---------------- */
function showTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === `tab-${name}`));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  if (name === 'whales') loadWhaleInfo();
  if (name === 'settings') loadConfig();
  if (name === 'btc' && !btcData && !btcBusy) loadBtc();
  if (name === 'journal') loadJournal();
}
$('tabs').addEventListener('click', e => { const b = e.target.closest('.tab-btn'); if (b) showTab(b.dataset.tab); });
if (new URLSearchParams(location.search).get('compact') === '1') document.body.classList.add('compact');
$('compactBtn').onclick = () => document.body.classList.toggle('compact');

/* ---------------- звук ---------------- */
let soundEnabled = false, audioCtx = null;
function playAlert() {
  if (!soundEnabled || !audioCtx) return;
  try {
    audioCtx.resume();
    [0, 0.18].forEach((delay, i) => {
      const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
      osc.frequency.value = i ? 880 : 660; gain.gain.value = 0.08;
      osc.connect(gain); gain.connect(audioCtx.destination);
      osc.start(audioCtx.currentTime + delay); osc.stop(audioCtx.currentTime + delay + 0.12);
    });
  } catch (_) { /* ignore */ }
}
$('sound').checked = store.get('sound', false);
soundEnabled = $('sound').checked;
$('sound').addEventListener('change', e => {
  soundEnabled = e.target.checked; store.set('sound', soundEnabled);
  if (soundEnabled) { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); playAlert(); }
});
document.addEventListener('click', () => { if (soundEnabled && !audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)(); }, { once: true });

/* ---------------- риск и подсказки ---------------- */
for (const [id, key, def] of [['deposit', 'deposit', ''], ['riskPct', 'riskPct', 1], ['maxLev', 'maxLev', 5], ['feePct', 'feePct', ''], ['hintSymbol', 'hintSymbol', ''], ['hintMarket', 'hintMarket', ''], ['hintExchange', 'hintExchange', '']]) {
  const el = $(id); const v = store.get(key, def); if (v !== '' && v !== null) el.value = v;
  el.addEventListener('change', () => store.set(key, el.value));
}
const getRisk = () => ({ deposit: Number($('deposit').value) || 0, riskPct: Number($('riskPct').value) || 1, maxLeverage: Number($('maxLev').value) || 5, feePct: $('feePct').value === '' ? '' : Number($('feePct').value) });
const getHint = () => { const h = {}; for (const [k, id] of [['exchange', 'hintExchange'], ['market', 'hintMarket'], ['symbol', 'hintSymbol']]) if ($(id).value.trim()) h[k] = $(id).value.trim(); return h; };

/* ---------------- график и глубина ---------------- */
function chartSvg(plan) {
  const closes = (plan.chart && plan.chart.closes) || [];
  if (closes.length < 5) return '';
  const W = 640, H = 250, padL = 8, padR = 96, padT = 12, padB = 12;
  const lines = [];
  if (plan.entry && !plan.entryHidden) {
    lines.push({ p: plan.entry.price, l: 'ENTRY', c: 'entry' }, { p: plan.stopLoss, l: 'SL', c: 'sl' });
    plan.takeProfits.forEach((t, i) => lines.push({ p: t.price, l: `TP${i + 1}`, c: 'tp' }));
  }
  let min = Math.min(...closes), max = Math.max(...closes);
  for (const l of lines) { min = Math.min(min, l.p); max = Math.max(max, l.p); }
  const span0 = max - min || 1;
  for (const lv of [...plan.levels.supports.slice(0, 2), ...plan.levels.resistances.slice(0, 2)]) {
    if (lv.price >= min - span0 * 0.12 && lv.price <= max + span0 * 0.12) lines.push({ p: lv.price, l: lv.kind === 'wall' ? 'стена' : lv.tf, c: 'lvl' });
  }
  min -= span0 * 0.04; max += span0 * 0.04;
  const y = v => padT + ((max - v) / (max - min)) * (H - padT - padB);
  const x = i => padL + (i / (closes.length - 1)) * (W - padL - padR);
  const pts = closes.map((c, i) => `${x(i).toFixed(1)},${y(c).toFixed(1)}`).join(' ');
  const items = lines.map(l => ({ ...l, y: y(l.p) })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < items.length; i++) if (items[i].y - items[i - 1].y < 12) items[i].ty = items[i - 1].ty !== undefined ? items[i - 1].ty + 12 : items[i - 1].y + 12;
  const svgLines = items.map(l => `<line class="l-${l.c}" x1="${padL}" x2="${W - padR}" y1="${l.y.toFixed(1)}" y2="${l.y.toFixed(1)}"/><text class="lt-${l.c}" x="${W - padR + 5}" y="${((l.ty ?? l.y) + 3).toFixed(1)}">${esc(l.l)} ${fmt(l.p)}</text>`).join('');
  const last = closes[closes.length - 1];
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="График цены и уровней">${svgLines}<polyline class="px" points="${pts}"/><circle cx="${x(closes.length - 1).toFixed(1)}" cy="${y(last).toFixed(1)}" r="3.5" fill="#fff"/></svg>`;
}

function depthSvg(plan) {
  const d = plan.depth;
  if (!d || !d.bids.length || !d.asks.length) return '';
  const W = 320, H = 120, pad = 6;
  const minP = Math.min(...d.bids.map(p => p[0])), maxP = Math.max(...d.asks.map(p => p[0]));
  const maxC = Math.max(d.bids.at(-1)[1], d.asks.at(-1)[1]) || 1;
  const x = p => pad + ((p - minP) / (maxP - minP || 1)) * (W - 2 * pad);
  const y = c => H - pad - (c / maxC) * (H - 2 * pad - 6);
  const area = (pts, color) => {
    const path = pts.map(([p, c]) => `${x(p).toFixed(1)},${y(c).toFixed(1)}`).join(' L');
    const first = pts[0], last = pts[pts.length - 1];
    return `<path d="M${x(first[0]).toFixed(1)},${H - pad} L${path} L${x(last[0]).toFixed(1)},${H - pad} Z" fill="${color}" fill-opacity=".25" stroke="${color}" stroke-width="1.4"/>`;
  };
  const wall = (w, color) => `<line x1="${x(w.price).toFixed(1)}" x2="${x(w.price).toFixed(1)}" y1="${pad}" y2="${H - pad}" stroke="${color}" stroke-dasharray="2 3"/>`;
  return `<svg class="depth" viewBox="0 0 ${W} ${H}" role="img" aria-label="Глубина стакана">${area(d.bids.slice().reverse(), '#38d996')}${area(d.asks, '#ff657a')}${plan.walls.bids.map(w => wall(w, '#38d996')).join('')}${plan.walls.asks.map(w => wall(w, '#ff657a')).join('')}</svg>`;
}

/* ---------------- «Что я вижу» ---------------- */
const confCls = c => (c >= 0.8 ? 'hi' : c >= 0.5 ? 'mid' : 'lo');
const srcName = s => ({ screen: 'экран', manual: 'вручную', api: 'по API', default: 'по умолчанию' }[s] || s);
function chip(item) { return item ? `<span class="conf ${confCls(item.confidence)}">${Math.round(item.confidence * 100)}%</span><span class="src">${srcName(item.source)}</span>` : ''; }

function renderSee(see) {
  const host = $('seeCard');
  if (!see) { host.innerHTML = '<h2>Что я вижу</h2><div class="empty">Запусти просмотр экрана или нажми «Анализ без экрана».</div>'; return; }
  const rows = [];
  rows.push(['Монета', see.symbol ? `<b>${esc(see.symbol.resolved || see.symbol.value)}</b>${chip(see.symbol)}` : '<span class="ask">не распознана</span>']);
  rows.push(['Биржа', see.exchange ? `<b>${esc(see.exchange.value.toUpperCase())}</b>${chip(see.exchange)}` : '<span class="ask">не распознана</span>']);
  if (see.market) {
    const av = see.availability ? ` · на бирже есть: ${see.availability.spot ? 'SPOT ' : ''}${see.availability.swap ? 'FUTURES' : ''}` : '';
    rows.push(['Рынок', `${mkBadge(see.market.value)}${chip(see.market)}<div class="muted">${esc((see.market.reasons || []).slice(0, 4).join('; '))}${esc(av)}</div>`]);
  }
  if (see.price && see.price.api) {
    const cmp = see.price.screen ? `на экране ≈ ${fmt(see.price.screen)} (${see.price.diffPct}% ${see.price.ok ? '✓ совпадает' : '✗ расходится'})` : 'на экране не определена';
    rows.push(['Цена', `<b>${fmt(see.price.api)}</b> <span class="muted">API · ${cmp}</span>`]);
  }
  if (see.book) {
    const b = see.book;
    const q = b.parsed ? `<span class="conf ${b.matchPct >= 60 ? 'hi' : b.matchPct >= 30 ? 'mid' : 'lo'}">совпадение с API ${b.matchPct ?? '—'}%</span>` : '<span class="conf lo">распознан плохо</span>';
    rows.push(['Стакан на экране', `${b.rows} строк ${q}<div class="muted">Перевес по экрану: ${b.imbalancePct ?? '—'}% · по API: ${b.apiImbalancePct}%</div>`]);
  }
  const o = see.ocr || {};
  rows.push(['OCR', `<span class="muted">заголовок: ${o.ctxConfidence ?? '—'}% · стакан: ${o.bookConfidence ?? '—'}% · ${see.ms} мс${o.error ? ' · ' + esc(o.error) : ''}</span>`]);
  let seen = '';
  if (see.book && (see.book.asksSeen.length || see.book.bidsSeen.length)) {
    const line = (r, cls) => `<tr><td class="${cls}">${fmt(r.price)}</td><td class="r">${fmt(r.size)}</td><td class="r">${r.usd ? usd(r.usd) + ' USDT' : '—'}</td></tr>`;
    seen = `<h3>Крупнейшие строки на экране</h3><table class="mini-table"><tr><th>Цена</th><th class="r">Объём (как на экране)</th><th class="r">≈ USDT (по API)</th></tr>${see.book.asksSeen.slice().reverse().map(r => line(r, 'ask')).join('')}${see.book.bidsSeen.map(r => line(r, 'bid')).join('')}</table>`;
  }
  const needs = (see.needs || []).length ? `<ul class="needs">${see.needs.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : '';
  host.innerHTML = `<h2>Что я вижу</h2><table class="see-table">${rows.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join('')}</table>${seen}${needs}`;
}

/* ---------------- V7: риск на сделку в USDT ---------------- */
let moneySet = { amountUsd: 100, maxLeverage: 10, maxRiskPct: 5, minTrades: 20 };
async function loadSettings() {
  try {
    const s = await (await fetch('/api/settings')).json();
    moneySet = { amountUsd: s.amountUsd, maxLeverage: s.maxLeverage, maxRiskPct: s.maxRiskPct, minTrades: s.minTrades };
    if ($('jAmount')) $('jAmount').value = s.amountUsd;
    if ($('jMaxLev')) $('jMaxLev').value = s.maxLeverage;
    if ($('jMaxRisk')) $('jMaxRisk').value = s.maxRiskPct;
    if ($('jMinTrades')) $('jMinTrades').value = s.minTrades;
    if ($('jManage')) { $('jManage').checked = s.manageStop === 1; if ($('jBeTp1')) { $('jBeTp1').checked = s.beAtTp1 !== 0; $('jEarlyTrail').checked = s.earlyTrail === 1; $('jBeAt').disabled = s.beAtTp1 !== 0; } $('jBeAt').value = s.beAtR; $('jTrailAtr').value = s.trailAtr; $('jStepAtr').value = s.stepAtr; $('jTp1Pct').value = s.tp1ClosePct; }
  } catch (_) { /* по умолчанию 100 USDT и ×10 */ }
}
loadSettings();
const sgn = v => (v > 0 ? '+' : '');
// V7.6: с каким плечом бот входит на фьючерсах и коротко почему
function levBadge(l, market) {
  if (market !== 'swap') return '';
  if (!l) return '<span class="lev-badge" title="Плечо появится, когда будут вход и стоп">×?</span>';
  return `<span class="lev-badge${l.x > 1 ? ' hi' : ''}" title="${esc(l.why || '')}">×${l.x}${l.preliminary ? '?' : ''}</span>`;
}
// V7.7: сопровождение стопа — план до входа или что со стопом сейчас (закреплённая сделка)
function manageLine(mg) {
  if (!mg) return '';
  if (mg.live) return `<div class="lev-line manage">🛡 Стоп сейчас <b>${fmt(mg.stop)}</b> — ${esc(mg.stageRu)}${mg.tp1Closed ? ` · на TP1 закрыто ${mg.tp1Closed}%` : ''}. ${esc(mg.next)}</div>`;
  return `<div class="lev-line manage">🛡 ${esc(mg.text)}</div>`;
}
function levLine(l, market) {
  if (market !== 'swap' || !l) return '';
  return `<div class="lev-line">Фьючерсы: бот входит с плечом <b>×${l.x}</b>${l.preliminary ? ' (предварительно, пока проверяется стена)' : ''}${l.why ? ` — ${esc(l.why)}` : ''}</div>`;
}
// V7.2: деньги сделки: плечо, ликвидация, стоп и цели в USDT и % от суммы
function moneyBox(m, market) {
  if (!m) return '';
  const row = (name, x, cls) => `<div class="row"><span>${name} · ${fmt(x.price)}</span><b class="${cls}">${sgn(x.usd)}${x.usd} USDT (${sgn(x.pct)}${x.pct}% от суммы)</b></div>`;
  const dec = m.decision;
  const decHtml = dec ? `<div class="row"><span>Вероятность TP1 раньше стопа</span><b>≈ ${Math.round(dec.probability * 100)}%${dec.journal ? ` (журнал ${dec.journal.win}/${dec.journal.loss})` : ' (журнала пока нет)'}</b></div>
    <div class="row"><span>Прибыль на TP1 к убытку на стопе</span><b>${dec.rewardRatio} к 1 · перевес ${dec.edge > 0 ? '+' : ''}${Math.round(dec.edge * 100)}%</b></div>
    <div class="row"><span>Риск на этой сделке</span><b>${dec.riskPct}% суммы (макс. ${dec.maxRiskPct}%)</b></div>
    <div class="hint">Почему ×${m.leverage}: ${esc(dec.why.join('; '))}. Учтено: ${esc(dec.factors.join(', '))}.</div>` : '';
  return `<div class="sizing"><h3 style="margin-top:0">${market === 'swap' ? `Бот входит с плечом ×${m.leverage}` : 'Спот, без плеча'} · сумма ${m.amountUsd} USDT · позиция ${m.notionalUsd} USDT</h3>
    ${dec && dec.summary && market === 'swap' ? `<div class="lev-line">×${m.leverage}: ${esc(dec.summary)}</div>` : ''}
    ${decHtml}
    ${m.liquidation ? `<div class="row"><span>Ликвидация ≈</span><b>${fmt(m.liquidation)} (${m.liqDistPct}% от входа, стоп ${m.stopPct}%)</b></div>` : ''}
    <div class="row"><span>Порядок</span><b>1) вход → 2) сразу стоп</b></div>
    ${row('Стоп', m.stop, 'down')}
    ${m.takeProfits.map((t, i) => row(`TP${i + 1}`, t, 'up')).join('')}
    <div class="hint">Плечо растёт с перевесом, но ликвидация всегда минимум вдвое дальше стопа, плечо не выше ×${moneySet.maxLeverage}, а потеря на стопе не больше ${moneySet.maxRiskPct}% суммы (меняется во вкладке «Журнал сигналов»). Комиссии входа и выхода учтены, funding — нет. Ставь режим маржи «изолированная».</div></div>`;
}

/* ---------------- Торговый план ---------------- */
let lastVerdictKey = '';
// V7: состояние закрепления сигнала
function lockBox(plan) {
  const l = plan.lock;
  if (!l) return '';
  if (l.phase === 'confirm') return `<div class="lock-box confirm">⏳ Подтверждение: условия входа должны продержаться ещё ≈${l.leftSec} с.</div>`;
  if (l.phase === 'cooldown') return `<div class="lock-box cooldown">⏸ Прошлый сигнал закончился: ${esc(l.outcomeRu || l.outcome)}. Пауза до ${time(l.until)}.</div>`;
  const key = `${plan.exchange}:${plan.market}:${plan.symbol}`;
  return `<div class="lock-box locked">🔒 Сигнал закреплён в ${time(l.lockedAt)} · ${esc(l.state)}${l.fillDeadline ? ` · лимитка ждёт до ${time(l.fillDeadline)}` : ''}${l.expiresAt ? ` · не дольше ${time(l.expiresAt)}` : ''}
    <button class="secondary small" data-release-scope="pair" data-release-key="${esc(key)}">Снять закрепление</button></div>`;
}
// V7: состояние опорной стены — вход показывается только после её подтверждения
function wallBox(plan) {
  const w = plan.wall;
  if (!w) return plan.entryHidden ? '<div class="wall-box none">🧱 Вход скрыт: он появится, когда стена в стакане подтвердится как настоящая.</div>' : '';
  const title = { none: '🧱 Стены за ценой нет — вход скрыт', checking: '🔎 Проверяю стену — вход скрыт', confirmed: plan.entryHidden ? '✅ Стена настоящая — ждём остальные условия' : '✅ Стена подтверждена — вход открыт', lost: '⚠ Стена за стопом пропала' }[w.state] || '';
  const facts = w.price ? `<div class="sub">Стена ${fmt(w.price)} · ${usd(w.usd)} USDT${w.maxUsd && w.maxUsd !== w.usd ? ` (было ${usd(w.maxUsd)})` : ''}${w.ageSec !== undefined ? ` · держится ${w.ageSec}${w.needSec ? ` из ${w.needSec}` : ''} с` : ''}${w.seen ? ` · снимков ${w.seen}${w.needSeen ? ` из ${w.needSeen}` : ''}` : ''}${w.absorbedUsd ? ` · исполнено по ней ${usd(w.absorbedUsd)} USDT` : ''}</div>` : '';
  const pulled = w.pulledCount ? `<div class="sub">Снято или пробито стен: ${w.pulledCount}${w.lastPulled ? ` (последняя ${fmt(w.lastPulled.price)} — ${esc(w.lastPulled.why)})` : ''}</div>` : '';
  return `<div class="wall-box ${w.state}"><b>${title}</b>${facts}${pulled}</div>`;
}
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-release-key]'); if (!b) return;
  if (!confirm('Снять закрепление? Сигнал перестанет отслеживаться, а новый вход по этой паре появится только после паузы и подтверждения.')) return;
  b.disabled = true;
  await fetch('/api/lock/release', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: b.dataset.releaseScope, key: b.dataset.releaseKey }) });
  b.textContent = 'Снято';
});
function renderPlan(plan) {
  const host = $('planCard');
  if (!plan) { host.innerHTML = '<h2>Торговый план</h2><div class="empty">План появится после распознавания пары.</div>'; return; }
  const v = plan.verdict;
  const vCls = v === 'ENTER' ? (plan.direction === 'LONG' ? 'v-long' : 'v-short') : v === 'WAIT' ? 'v-wait' : 'v-none';
  const vText = v === 'ENTER' ? plan.direction : v === 'WAIT' ? `ЖДАТЬ · наклон ${plan.bias}` : 'НЕТ ВХОДА';
  const key = `${plan.exchange}:${plan.market}:${plan.symbol}:${v}:${plan.direction}`;
  if (v === 'ENTER' && key !== lastVerdictKey) playAlert();
  lastVerdictKey = key;

  const sc = (name, val, color) => `<div class="scorebar"><span style="width:52px">${name}</span><div class="bar"><i style="width:${val}%;background:${color}"></i></div><b>${val}</b></div>`;
  const lv = (cls, title, price, extra) => `<div class="lv ${cls}"><small>${title}</small><b>${fmt(price)}</b><i>${extra}</i></div>`;
  let levels = '';
  if (plan.entry && !plan.entryHidden) {
    const e = plan.entry.price;
    const pctOf = p => `${(((p - e) / e) * 100).toFixed(2)}%`;
    levels = `<div class="levels-grid">${lv('entry', plan.entry.type === 'LIMIT' ? 'ВХОД · лимит' : 'ВХОД · рынок', e, `зона ${fmt(plan.entry.zone[0])}–${fmt(plan.entry.zone[1])}`)}${lv('sl', 'STOP LOSS', plan.stopLoss, plan.money ? `${plan.money.stop.usd} USDT (${plan.money.stop.pct}%) · ${pctOf(plan.stopLoss)}` : pctOf(plan.stopLoss))}${plan.takeProfits.map((t, i) => lv('tp', `TP${i + 1}`, t.price, `${plan.money ? `${sgn(plan.money.takeProfits[i].usd)}${plan.money.takeProfits[i].usd} USDT (${sgn(plan.money.takeProfits[i].pct)}${plan.money.takeProfits[i].pct}%)` : `${t.r} × стоп`} · ${pctOf(t.price)}`)).join('')}</div>`;
  }
  let sizing = '';
  if (plan.entryHidden) sizing = '';
  else if (plan.sizing) {
    const s = plan.sizing;
    sizing = `<div class="sizing"><h3 style="margin-top:0">Размер позиции (риск ${s.riskPct}% = ${s.riskUsd} USDT)</h3>
      <div class="row"><span>Объём в монете</span><b>${s.qty}${s.contracts ? ` (≈ ${s.contracts} контр.)` : ''}</b></div>
      <div class="row"><span>Номинал позиции</span><b>${s.notionalUsd} USDT</b></div>
      ${plan.market === 'swap' && !plan.money ? `<div class="row"><span>Плечо / маржа</span><b>×${s.leverage} / ${s.marginUsd} USDT</b></div>` : ''}
      <div class="row"><span>Чистая прибыль на TP1 / TP2 / TP3</span><b>${s.profits.map(p => (p >= 0 ? '+' : '') + p).join(' / ')} USDT</b></div>

      <div class="row"><span>Комиссии при выходе по стопу</span><b>${s.feesAtStopUsd ?? '—'} USDT (${s.feePct}% за сторону)</b></div>
      ${s.warnings.map(w => `<div class="warn-line">⚠ ${esc(w)}</div>`).join('')}
      <div class="hint">Комиссии учтены (вход и выход по taker). Funding и проскальзывание не учтены.</div></div>`;
  } else if (plan.sizingHint && plan.entry && !plan.entryHidden) sizing = `<p class="hint">${esc(plan.sizingHint)}</p>`;

  const checks = `<ul class="checks">${plan.checks.map(c => `<li class="${c.ok ? 'ok' : 'no'}"><span class="ic">${c.ok ? '✓' : '✕'}</span><span>${esc(c.label)}${c.required ? ' <small class="muted">· обязательно</small>' : ''}</span><span class="now">${esc(c.now)}</span></li>`).join('')}</ul>`;
  const m = plan.metrics;
  const wallRows = (arr, cls) => arr.map(w => `<tr><td class="${cls}">${fmt(w.price)}</td><td class="r">${usd(w.usd)} USDT</td><td class="r">${w.multiple.toFixed(1)}× медианы</td><td class="r">${w.distPct.toFixed(2)}%</td></tr>`).join('');
  const walls = (plan.walls.asks.length || plan.walls.bids.length)
    ? `<table class="mini-table"><tr><th>Цена</th><th class="r">Объём</th><th class="r">Размер</th><th class="r">От цены</th></tr>${wallRows(plan.walls.asks.slice().reverse(), 'ask')}${wallRows(plan.walls.bids, 'bid')}</table>`
    : '<p class="muted">Явных крупных стен нет.</p>';
  const whales = (plan.whales || []).length
    ? `<h3>Крупные заявки по этой паре (15 мин)</h3><ul class="plain">${plan.whales.map(e => `<li>${time(e.time)} · ${esc(e.classification)} · ${esc(e.side || '')} ${fmt(e.price)} (${usd(e.usd)} USDT) · ${esc(e.confidence || '')}</li>`).join('')}</ul>`
    : '<p class="hint">По этой паре событий Whale Detector пока нет — пара поставлена в фокус и опрашивается чаще.</p>';

  host.innerHTML = `
    <div class="panel-head"><h2>Торговый план</h2><span class="muted">обновлено ${time(plan.generatedAt)}</span></div>
    <div class="verdict ${vCls}"><div><div class="big">${esc(vText)}</div><div class="sub">${mkBadge(plan.market)}${esc(plan.symbol)} · ${esc(String(plan.exchange).toUpperCase())} · ${fmt(plan.price)}${plan.earlySignal ? ' · ⚡ EARLY' : ''}</div></div><div style="text-align:right"><div class="big" style="font-size:22px">${plan.score}/99</div><div class="sub">условий ${plan.checksPassed}/${plan.checksTotal || plan.checks.length}</div></div></div>
    <p class="headline">${esc(plan.headline)}</p>${lockBox(plan)}${wallBox(plan)}
    ${sc('LONG', plan.scores.LONG, '#38d996')}${sc('SHORT', plan.scores.SHORT, '#ff657a')}
    <h3>Что делать</h3><ol class="steps">${plan.actions.map(a => `<li>${esc(a)}</li>`).join('')}</ol>
    ${levels}${plan.entryHidden ? levLine(plan.leverage, plan.market) : moneyBox(plan.money, plan.market) + manageLine(plan.manage)}${chartSvg(plan)}${sizing}
    <h3>Чек-лист условий</h3>${checks}
    <div class="two-col"><div><h3>Почему</h3><ul class="plain">${plan.reasons.length ? plan.reasons.map(r => `<li>${esc(r)}</li>`).join('') : '<li>Подтверждающих факторов мало.</li>'}</ul></div>
    <div><h3>Осторожно</h3><ul class="plain warn">${plan.cautions.map(r => `<li>${esc(r)}</li>`).join('')}</ul></div></div>
    ${plan.entry && !plan.entryHidden ? `<h3>Когда сценарий отменяется</h3><ul class="plain">${plan.invalidation.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
    <h3>Стакан и стены</h3><div class="two-col"><div>${depthSvg(plan)}<p class="hint">Диапазон глубины ±${m.depthRangePct}% · bid ${usd(m.bidUsd)} / ask ${usd(m.askUsd)} USDT · перевес ${m.imbalancePct}%</p></div><div>${walls}</div></div>
    <p class="hint">Объём 5m: ${m.volumeRatio}× · агрессивные покупки ${usd(m.buyUsd)} / продажи ${usd(m.sellUsd)} USDT за ${m.tradesSpanSec} с · ATR ${m.atrPct}% · funding ${m.fundingPct === null ? '—' : m.fundingPct + '% за 8 ч' + (m.fundingInterval && m.fundingInterval !== '8h' ? ` (${m.fundingRawPct}% за ${m.fundingInterval})` : '')}</p>
    ${whales}
    <p class="hint">План — эвристика по публичным данным, а не прогноз и не торговая рекомендация. Проверяй вручную, начинай с малых объёмов.</p>`;
}

/* ---------------- Просмотр экрана ---------------- */
let screenStream = null, screenTimer = null, frameBusy = false, cycle = 0, contextStable = false;
let roi = store.get('roi_v4', { book: null, head: null });
const video = $('screenVideo'), wrap = $('videoWrap'), layer = $('roiLayer');

function drawRoi() {
  layer.querySelectorAll('.roi-box:not(.draft)').forEach(n => n.remove());
  for (const [k, label] of [['head', 'ЗАГОЛОВОК'], ['book', 'СТАКАН']]) {
    const r = roi[k]; if (!r) continue;
    const d = document.createElement('div'); d.className = `roi-box ${k}`;
    d.style.cssText = `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%`;
    d.innerHTML = `<span>${label}</span>`; layer.appendChild(d);
  }
}
let selecting = null, start = null, draft = null;
function beginSelect(kind) {
  if (!screenStream) { $('screenMeta').textContent = 'Сначала начни просмотр экрана.'; return; }
  selecting = kind; layer.classList.add('selecting');
  $('roiHint').textContent = kind === 'book' ? 'Протяни рамку по колонкам цены и объёма стакана (без лишних кнопок).' : 'Протяни рамку вокруг названия пары и биржи.';
}
const rel = e => { const b = wrap.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)), y: Math.min(1, Math.max(0, (e.clientY - b.top) / b.height)) }; };
layer.addEventListener('mousedown', e => {
  if (!selecting) return;
  start = rel(e); draft = document.createElement('div'); draft.className = 'roi-box draft'; layer.appendChild(draft);
});
layer.addEventListener('mousemove', e => {
  if (!selecting || !start || !draft) return;
  const p = rel(e);
  draft.style.cssText = `left:${Math.min(start.x, p.x) * 100}%;top:${Math.min(start.y, p.y) * 100}%;width:${Math.abs(p.x - start.x) * 100}%;height:${Math.abs(p.y - start.y) * 100}%`;
});
window.addEventListener('mouseup', e => {
  if (!selecting || !start) return;
  const p = rel(e), r = { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) };
  if (draft) draft.remove();
  if (r.w > 0.03 && r.h > 0.03) { roi[selecting] = r; store.set('roi_v4', roi); }
  selecting = null; start = null; draft = null; layer.classList.remove('selecting'); drawRoi();
  $('roiHint').textContent = 'Область сохранена. Если стакан читается плохо — выдели её точнее и увеличь масштаб страницы биржи (Ctrl +).';
  contextStable = false;
});
$('roiBook').onclick = () => beginSelect('book');
$('roiHead').onclick = () => beginSelect('head');
$('roiReset').onclick = () => { roi = { book: null, head: null }; store.set('roi_v4', roi); drawRoi(); contextStable = false; };
drawRoi();

// Подготовка кадра для OCR: канал V (цветной текст остаётся яркостным), инверсия тёмной темы, растяжение контраста.
function preprocess(ctx, w, h) {
  const img = ctx.getImageData(0, 0, w, h), d = img.data, n = w * h;
  const hist = new Uint32Array(256), v = new Uint8Array(n);
  let sum = 0;
  for (let i = 0, j = 0; i < n; i++, j += 4) { const m = Math.max(d[j], d[j + 1], d[j + 2]); v[i] = m; hist[m]++; sum += m; }
  const dark = sum / n < 120;
  let lo = 0, hi = 255, acc = 0;
  for (let k = 0; k < 256; k++) { acc += hist[k]; if (acc >= n * 0.02) { lo = k; break; } }
  acc = 0;
  for (let k = 0; k < 256; k++) { acc += hist[k]; if (acc >= n * 0.98) { hi = k; break; } }
  if (hi - lo < 20) { lo = Math.max(0, lo - 10); hi = Math.min(255, hi + 10); }
  const range = hi - lo || 1;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    let g = 255 * Math.max(0, Math.min(1, (v[i] - lo) / range));
    if (dark) g = 255 - g;
    d[j] = d[j + 1] = d[j + 2] = g; d[j + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}
function grab(r, { minW = 0, maxW = 1600 } = {}) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const sx = Math.round(r.x * vw), sy = Math.round(r.y * vh), sw = Math.max(8, Math.round(r.w * vw)), sh = Math.max(8, Math.round(r.h * vh));
  let scale = 1;
  if (sw < minW) scale = minW / sw;
  if (sw * scale > maxW) scale = maxW / sw;
  const cw = Math.max(8, Math.round(sw * scale)), ch = Math.max(8, Math.round(sh * scale));
  const c = document.createElement('canvas'); c.width = cw; c.height = ch;
  const ctx = c.getContext('2d', { willReadFrequently: true, alpha: false });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, cw, ch);
  preprocess(ctx, cw, ch);
  return c.toDataURL('image/png');
}

function setScreenState(text, cls) { $('screenState').textContent = text; $('screenState').className = `pill ${cls}`; }

function handleResult(data) {
  if (!data || data.skipped) return;
  if (!data.ok) { $('screenMeta').textContent = `Ошибка анализа: ${data.error}`; return; }
  renderSee(data.see);
  renderPlan(data.plan);
  contextStable = Boolean(data.see.symbol && data.see.exchange && (data.see.symbol.confidence >= 0.6 || data.see.symbol.source === 'manual'));
  $('screenMeta').textContent = `LIVE · обновлено ${time(Date.now())} · ${data.see.ms} мс. Кадры не сохраняются.`;
}

async function sendScreenFrame() {
  if (!screenStream || frameBusy || video.readyState < 2 || !video.videoWidth) return;
  frameBusy = true;
  try {
    cycle++;
    const payload = { hint: getHint(), risk: getRisk() };
    const manualFull = payload.hint.symbol && payload.hint.exchange;
    if (!manualFull && (!contextStable || cycle % 4 === 1 || !roi.book)) payload.ctx = grab(roi.head || { x: 0, y: 0, w: 1, h: 1 }, { maxW: 1700 });
    if (roi.book) payload.book = grab(roi.book, { minW: 900, maxW: 1800 });
    const res = await fetch('/api/screen/frame', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    handleResult(await res.json());
  } catch (e) {
    $('screenMeta').textContent = `Ошибка анализа: ${e.message}`;
  } finally { frameBusy = false; }
}

function stopScreenShare() {
  if (screenTimer) clearInterval(screenTimer);
  screenTimer = null;
  if (screenStream) screenStream.getTracks().forEach(t => t.stop());
  screenStream = null; video.srcObject = null; wrap.classList.remove('live');
  $('screenStart').disabled = false; $('screenStop').disabled = true;
  setScreenState('ОСТАНОВЛЕН', 'p-grey');
  $('screenMeta').textContent = 'Демонстрация экрана остановлена. Кадры не сохранялись.';
  fetch('/api/screen/reset', { method: 'POST' }).catch(() => {});
}
$('screenStart').onclick = async () => {
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) throw new Error('Браузер не поддерживает демонстрацию экрана. Открой http://localhost:3030 в актуальном Chrome или Edge.');
    screenStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 8, max: 12 } }, audio: false });
    video.srcObject = screenStream;
    await video.play();
    video.addEventListener('loadedmetadata', () => { wrap.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`; }, { once: true });
    if (video.videoWidth) wrap.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
    wrap.classList.add('live');
    $('screenStart').disabled = true; $('screenStop').disabled = false;
    setScreenState('ЭКРАН ПОДКЛЮЧЁН', 'p-blue');
    $('screenMeta').textContent = 'Экран транслируется локально. Первый анализ может занять несколько секунд.';
    screenStream.getVideoTracks()[0].addEventListener('ended', stopScreenShare, { once: true });
    contextStable = false; cycle = 0;
    await sendScreenFrame();
    screenTimer = setInterval(sendScreenFrame, 3000);
  } catch (e) {
    stopScreenShare();
    $('screenMeta').textContent = `Не удалось начать просмотр: ${e.message}`;
  }
};
$('screenStop').onclick = stopScreenShare;
window.addEventListener('beforeunload', () => { if (screenStream) screenStream.getTracks().forEach(t => t.stop()); });

/* ---------------- Анализ без экрана ---------------- */
let manualTimer = null;
async function runManual() {
  const h = getHint(), r = getRisk();
  if (!h.exchange || !h.symbol) { $('seeCard').innerHTML = '<h2>Что я вижу</h2><div class="empty">Для ручного анализа выбери биржу и введи пару.</div>'; return; }
  const q = new URLSearchParams({ exchange: h.exchange, market: h.market || 'spot', symbol: h.symbol, deposit: r.deposit, riskPct: r.riskPct, maxLeverage: r.maxLeverage, feePct: r.feePct });
  $('manualRun').disabled = true;
  try {
    const res = await fetch(`/api/plan?${q}`); const data = await res.json();
    if (!data.ok) { $('seeCard').innerHTML = `<h2>Что я вижу</h2><ul class="needs"><li>${esc(data.error)}</li></ul>`; return; }
    $('seeCard').innerHTML = `<h2>Что я вижу</h2><table class="see-table"><tr><td>Режим</td><td>Ручной анализ без экрана</td></tr><tr><td>Пара</td><td><b>${esc(data.plan.symbol)}</b> · ${esc(data.plan.exchange.toUpperCase())} · ${mkBadge(data.plan.market)}</td></tr></table>`;
    renderPlan(data.plan);
  } catch (e) { $('seeCard').innerHTML = `<h2>Что я вижу</h2><ul class="needs"><li>${esc(e.message)}</li></ul>`; }
  finally { $('manualRun').disabled = false; }
}
$('manualRun').onclick = runManual;
$('manualAuto').addEventListener('change', e => {
  if (manualTimer) clearInterval(manualTimer); manualTimer = null;
  if (e.target.checked) { runManual(); manualTimer = setInterval(runManual, 10000); }
});

/* ---------------- Сигналы ---------------- */
let allSignals = [], lastSignalIds = new Set();
function renderSignals() {
  const market = $('market').value, dir = $('direction').value, ex = $('exchange').value, only = $('onlyEnter').value;
  const minScore = Number($('score').value || 0);
  const list = allSignals.filter(s => (market === 'all' || s.market === market) && (dir === 'all' || s.direction === dir) && (ex === 'all' || s.exchange === ex) && s.score >= minScore && (only === 'all' || s.verdict === only));
  list.sort($('sortBy').value === 'new' ? (a, b) => new Date(b.firstSeen) - new Date(a.firstSeen) : (a, b) => b.score - a.score);
  $('count').textContent = list.length;
  if (!list.length) { $('signals').innerHTML = '<div class="empty">Подходящих сигналов пока нет. Это нормально: сканер не должен придумывать входы.</div>'; return; }
  $('signals').innerHTML = list.map(s => `
    <article class="signal">
      <div class="signal-top">
        <div><div class="coin">${esc(s.symbol)}</div><div class="sub">${mkBadge(s.market)}${esc(s.exchange.toUpperCase())} · найден ${ago(s.firstSeen || s.timestamp)}</div></div>
        <div><span class="tag ${s.direction.toLowerCase()}">${esc(s.direction)}</span>${levBadge(s.leverage, s.market)}<div class="score">${s.score}/99</div></div>
      </div>
      <div class="sub" style="margin-top:8px">${s.lock && s.lock.phase === 'locked' ? `🔒 ${esc(s.confidenceLabel)}` : s.verdict === 'ENTER' ? '✅ условия для входа выполнены' : s.lock && s.lock.phase === 'confirm' ? '⏳ условия выполнены — подтверждение' : '⏳ кандидат — ждём подтверждения'} (${s.checksPassed}/${s.checksTotal || 9})${s.exchangesAgree > 1 ? ` · то же на ${s.exchangesAgree} биржах/рынках` : ''}</div>
      ${s.lock && s.lock.phase === 'locked' ? `<div class="sub">Закреплён в ${time(s.lock.lockedAt)} · стоп ${s.stopDistPct}% от входа <button class="secondary small" data-release-scope="scanner" data-release-key="${esc(s.coin)}">Снять закрепление</button></div>` : ''}
      ${s.earlySignal ? '<div class="early-flag">⚡ EARLY SIGNAL · ранний импульс</div>' : ''}
      <div class="metrics">
        <div class="metric"><small>СТАКАН IMBALANCE</small><b>${s.orderBookImbalance}%</b></div>
        <div class="metric"><small>ОБЪЁМ / СРЕДНИЙ</small><b>${s.volumeRatio}×</b></div>
        <div class="metric"><small>TAKER IMBALANCE</small><b>${s.takerImbalance}%</b></div>
      </div>
      ${s.entryHidden ? `<div class="wall-box ${s.wall ? s.wall.state : 'none'}">${s.wall && s.wall.state === 'checking' ? `🔎 Проверяю стену ${fmt(s.wall.price)} (${usd(s.wall.usd)} USDT): ${s.wall.ageSec}/${s.wall.needSec} с, снимков ${s.wall.seen}/${s.wall.needSeen}. Вход скрыт.` : s.wall && s.wall.state === 'confirmed' ? `✅ Стена ${fmt(s.wall.price)} настоящая — ждём остальные условия. Вход скрыт.` : '🧱 Вход скрыт: за ценой нет подтверждённой стены.'}</div>${levLine(s.leverage, s.market)}` : `${levLine(s.leverage, s.market)}<div class="prices">
        <div><small>ВХОД · ${s.entryType === 'LIMIT' ? 'лимит' : 'рынок'}</small><b>${fmt(s.entry)}</b></div>
        <div><small>STOP LOSS${s.wall ? ' · за стеной' : ''}</small><b>${fmt(s.stopLoss)}</b></div>
        <div><small>TP1</small><b>${fmt(s.takeProfits[0])}</b></div>
        <div><small>TP2 / TP3</small><b>${fmt(s.takeProfits[1])} / ${fmt(s.takeProfits[2])}</b></div>
      </div>${manageLine(s.manage)}${s.money ? `<div class="sub">${s.market === 'swap' ? `Плечо ×${s.money.leverage}${s.money.decision ? ` (шанс TP1 ≈ ${Math.round(s.money.decision.probability * 100)}%)` : ''}` : 'Спот'} · сумма ${s.money.amountUsd} USDT · стоп ${s.money.stop.usd} USDT (${s.money.stop.pct}%) · TP1 +${s.money.takeProfits[0].usd} (+${s.money.takeProfits[0].pct}%) · TP3 +${s.money.takeProfits[2].usd} (+${s.money.takeProfits[2].pct}%)${s.money.liquidation ? ` · ликвидация ≈ ${fmt(s.money.liquidation)}` : ''}</div>` : ''}`}
      <ul class="reasons">${s.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
      <div class="tf-row">Таймфреймы: ${Object.entries(s.timeframeAlignment || {}).map(([k, v]) => `<span class="tf ${v.toLowerCase()}">${k} ${v}</span>`).join(' ')}</div>
      <div class="warning">${s.warnings.map(esc).join(' ')}</div>
      <div class="actions"><button class="secondary small" data-analyze="${esc(s.id)}">Разобрать подробно</button></div>
    </article>`).join('');
}
$('signals').addEventListener('click', e => {
  const b = e.target.closest('[data-analyze]'); if (!b) return;
  const s = allSignals.find(x => x.id === b.dataset.analyze); if (!s) return;
  $('hintExchange').value = s.exchange; $('hintMarket').value = s.market; $('hintSymbol').value = s.symbol;
  for (const id of ['hintExchange', 'hintMarket', 'hintSymbol']) $(id).dispatchEvent(new Event('change'));
  showTab('plan'); runManual();
});
socket.on('signals', data => {
  const next = data || [];
  const fresh = next.filter(s => (s.lock ? s.lock.justLocked : !lastSignalIds.has(s.id) && s.verdict === 'ENTER'));
  if (lastSignalIds.size && fresh.length) playAlert();
  lastSignalIds = new Set(next.map(s => s.id));
  allSignals = next; renderSignals();
});
['market', 'direction', 'exchange', 'score', 'onlyEnter', 'sortBy'].forEach(id => $(id).addEventListener('change', renderSignals));
$('scan').onclick = async () => { $('scan').disabled = true; try { await fetch('/api/scan', { method: 'POST' }); } finally { setTimeout(() => { $('scan').disabled = false; }, 1500); } };

/* ---------------- V7.5: почему нет входов ---------------- */
function renderDiag(d) {
  if (!d || !d.pairs && !Object.keys(d.exchangeErrors || {}).length) return;
  $('diagSummary').textContent = `— ${d.summary || ''}`;
  const g = d.gates || {};
  const errs = Object.entries(d.exchangeErrors || {});
  const bar = (label, n, total) => `<div class="row"><span>${esc(label)}</span><b>${n}${total ? ` из ${total}` : ''}</b></div>`;
  $('diag').innerHTML = `
    <div class="two-col"><div>
      <h3>Воронка последнего скана (${time(d.at)})</h3>
      ${bar('Бирж/рынков ответило', d.exchangesOk, d.exchangesOk + errs.length)}
      ${bar('Пар проанализировано', d.pairs)}
      ${bar('Прошли условия входа', (d.verdicts || {}).ENTER || 0, d.pairs)}
      ${bar('Монет с входом по условиям', d.coinsEnter, d.coins)}
      ${bar('— сняло: только одна биржа', g.single || 0)}
      ${bar('— ждут подтверждения на следующем скане', g.confirmTime || 0)}
      ${bar('— нет стены за ценой', g.wallNone || 0)}
      ${bar('— стена проверяется', g.wallChecking || 0)}
      ${bar('— пауза после прошлого сигнала', g.cooldown || 0)}
      ${bar('Закреплено (вход открыт)', d.locked)}
      ${errs.length ? `<p class="warn-line">Не ответили: ${errs.map(([k, v]) => `${esc(k)} (${esc(String(v).slice(0, 60))})`).join('; ')}</p>` : ''}
    </div><div>
      <h3>Что режет пары (у пары может быть несколько причин)</h3>
      ${(d.blockersRu || []).map(b => bar(b.label, b.n, d.pairs)).join('') || '<p class="muted">Ничего — все пары прошли условия.</p>'}
    </div></div>
    ${(d.near || []).length ? `<h3>Ближе всего ко входу</h3><table class="j-table"><tr><th>Монета</th><th class="r">Оценка</th><th class="r">Условий</th><th class="r">Бирж</th><th>Чего не хватает</th></tr>${d.near.map(n => `<tr><td><b>${esc(n.coin)}</b> ${esc(n.direction || '')}<small>${esc(String(n.exchange).toUpperCase())} · ${mkLabel(n.market)}</small></td><td class="r">${n.score}</td><td class="r">${n.passed}/${n.total}</td><td class="r">${n.exchangesAgree}</td><td>${esc(n.whyRu.join('; ') || '—')}</td></tr>`).join('')}</table>` : ''}
    ${(d.hints || []).length ? `<h3>Что можно сделать</h3><ul class="plain">${d.hints.map(h => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}`;
}
socket.on('diagnostics', renderDiag);
fetch('/api/diagnostics').then(r => r.json()).then(renderDiag).catch(() => {});

/* ---------------- Изменение BTC ---------------- */
let btcData = null, btcBusy = false;
const signPct = (v, d = 2) => (Number.isFinite(Number(v)) ? `${v > 0 ? '+' : ''}${Number(v).toFixed(d)}%` : '—');
const dirCls = v => (v > 0.05 ? 'up' : v < -0.05 ? 'down' : 'flat');
for (const [id, key, def] of [['btcExchange', 'btcExchange', 'bybit'], ['btcMarket', 'btcMarket', 'swap'], ['btcSrcMarket', 'btcSrcMarket', ''], ['btcTf', 'btcTf', '1h'], ['btcTop', 'btcTop', '40'], ['btcMinCorr', 'btcMinCorr', '0'], ['btcSort', 'btcSort', 'corr'], ['btcMove', 'btcMove', '2']]) {
  const el = $(id); const v = store.get(key, def);
  if (el.tagName !== 'SELECT' || [...el.options].some(o => o.value === String(v))) el.value = v;
  el.addEventListener('change', () => store.set(key, el.value));
}
function btcExpected(r, move) {
  const b = move >= 0 ? (r.betaUp ?? r.beta) : (r.betaDown ?? r.beta);
  const pct = (Math.exp(b * Math.log(1 + move / 100)) - 1) * 100;
  return { pct, spread: r.residPct || 0, beta: b };
}
async function loadBtc(force = false) {
  if (btcBusy) return;
  btcBusy = true; $('btcRefresh').disabled = true;
  $('btcTable').innerHTML = '<div class="empty">Загружаю свечи BTC и топ-монет… На первой загрузке это может занять до минуты.</div>';
  try {
    const q = new URLSearchParams({ exchange: $('btcExchange').value || 'bybit', market: $('btcMarket').value, tf: $('btcTf').value, top: $('btcTop').value, refresh: force ? '1' : '0' });
    if ($('btcSrcExchange').value) q.set('btcExchange', $('btcSrcExchange').value);
    if ($('btcSrcMarket').value) q.set('btcMarket', $('btcSrcMarket').value);
    const d = await (await fetch(`/api/btc?${q}`)).json();
    if (!d.ok) { btcData = null; $('btcSummary').innerHTML = ''; $('btcTable').innerHTML = `<ul class="needs"><li>${esc(d.error || 'Нет данных')}</li></ul>`; return; }
    btcData = d; renderBtc();
  } catch (e) { $('btcTable').innerHTML = `<ul class="needs"><li>${esc(e.message)}</li></ul>`; }
  finally { btcBusy = false; $('btcRefresh').disabled = false; }
}
// V7.4: задержка за BTC в человеческом виде
const lagOf = r => (r.lag && Number.isFinite(r.lag.avgLagSec) ? r.lag.avgLagSec : 1e9);
const lagTxt = s => (!Number.isFinite(s) ? '—' : s < 5 ? 'сразу' : s < 90 ? `≈ ${Math.round(s)} с` : s < 5400 ? `≈ ${Math.round(s / 60)} мин` : `≈ ${(s / 3600).toFixed(1)} ч`);
function renderBtc() {
  const d = btcData; if (!d) return;
  const move = Number($('btcMove').value) || 0;
  const minCorr = Number($('btcMinCorr').value);
  const b = d.btc;
  $('btcSummary').innerHTML = `
    <div class="metric"><small>${esc(b.symbol)} · ${esc(String(b.exchange || d.exchange).toUpperCase())}${d.btcSource && d.btcSource.cross ? ` → монеты ${esc(String(d.exchange).toUpperCase())}` : ''}</small><b>${fmt(b.last)}</b> <span class="${dirCls(b.change24h)}">${signPct(b.change24h)} за 24 ч</span></div>
    <div class="metric"><small>BTC за последние ${b.recentBars} свечи ${esc(d.tf)}</small><b class="${dirCls(b.recentPct)}">${signPct(b.recentPct)}</b> <span class="muted">типично ±${b.volPct}% за свечу</span></div>
    <div class="metric"><small>Сильно идут за BTC (ρ ≥ 0.7)</small><b>${d.summary.strong} из ${d.summary.coins}</b></div>
    <div class="metric"><small>Период расчёта</small><b>${esc(d.tf)} · ${esc(d.window)}</b> <span class="muted">${time(d.generatedAt)}${d.cached ? ' · из кэша' : ''}</span></div>
    ${(d.errors || []).length ? `<div class="metric" style="grid-column:1/-1"><small>Не загрузилось</small>${d.errors.map(esc).join(' · ')}</div>` : ''}`;
  const rows = d.rows.filter(r => !Number.isFinite(minCorr) || r.corr >= minCorr).map(r => ({ ...r, exp: btcExpected(r, move) }));
  const sorters = {
    corr: (a, c) => c.corr - a.corr,
    expected: (a, c) => (c.exp.pct - a.exp.pct) * (move >= 0 ? 1 : -1),
    beta: (a, c) => c.exp.beta - a.exp.beta,
    gap: (a, c) => (a.recent.gapPct - c.recent.gapPct) * (b.recentPct >= 0 ? 1 : -1),
    hit: (a, c) => (c.hitRate ?? 0) - (a.hitRate ?? 0),
    lag: (a, c) => lagOf(a) - lagOf(c),
    lagdesc: (a, c) => lagOf(c) - lagOf(a),
    follow: (a, c) => ((c.lag && c.lag.followBeta) || 0) - ((a.lag && a.lag.followBeta) || 0),
    lagcorr: (a, c) => ((c.lag && c.lag.bestCorr) || 0) - ((a.lag && a.lag.bestCorr) || 0)
  };
  rows.sort(sorters[$('btcSort').value] || sorters.corr);
  if (!rows.length) { $('btcTable').innerHTML = '<div class="empty">Нет монет с такой корреляцией. Уменьши «Мин. корреляция».</div>'; return; }
  const corrColor = c => (c >= 0.7 ? '#38d996' : c >= 0.5 ? '#f1c27d' : c >= 0 ? '#8b9ab2' : '#ff657a');
  const confCls = l => (l === 'high' ? 'p-green' : l === 'medium' ? 'p-amber' : 'p-grey');
  $('btcTable').innerHTML = `<table class="btc-table">
    <tr><th>Монета</th><th>Корреляция</th><th class="r">Задержка</th><th class="r">Следует на</th><th class="r">Точность</th><th class="r">Бета ↑ / ↓</th><th class="r">Если BTC ${signPct(move, 1)}</th><th class="r">Совпадение</th><th class="r">Отставание сейчас</th><th>Уверенность</th><th></th></tr>
    ${rows.map(r => {
      const weak = Math.abs(r.corr) < 0.3;
      const gapTxt = Math.abs(r.recent.gapPct) < Math.max(0.1, r.residPct * 0.5) ? '<span class="flat">в норме</span>' : `<span class="${r.recent.gapPct > 0 ? 'up' : 'down'}">${signPct(r.recent.gapPct)}</span>`;
      return `<tr>
        <td class="coin-cell"><b>${esc(r.base)}</b> ${mkBadge(r.market)}<small>${fmt(r.last)} · <span class="${dirCls(r.change24h)}">${signPct(r.change24h)}</span> 24ч</small></td>
        <td><div class="corr-bar"><div class="bar"><i style="width:${Math.max(0, Math.min(100, Math.abs(r.corr) * 100))}%;background:${corrColor(r.corr)}"></i></div><b>${r.corr.toFixed(2)}</b>${r.lagCorr >= 0.2 ? '<span class="lag-flag" title="Реагирует на BTC со следующей свечой">⏱</span>' : ''}</div></td>
        <td class="r">${r.lag ? `<b>${lagTxt(r.lag.avgLagSec)}</b><small style="display:block;color:var(--muted)">${r.lag.sameBarShare === null ? '' : `в ту же свечу ${Math.round(r.lag.sameBarShare * 100)}%`}${r.lag.bestLag > 0 ? ` · пик через ${lagTxt(r.lag.bestLagSec)}` : ''}</small>` : '—'}</td>
        <td class="r">${r.lag ? `<b>${Math.round(r.lag.followBeta * 100)}%</b><small style="display:block;color:var(--muted)">1% BTC → ${r.lag.followBeta.toFixed(2)}%</small>` : '—'}</td>
        <td class="r">${r.lag ? `<b style="color:${corrColor(r.lag.bestCorr)}">${r.lag.bestCorr.toFixed(2)}</b>` : '—'}</td>
        <td class="r">${r.betaUp ?? '—'} / ${r.betaDown ?? '—'}<small style="display:block;color:var(--muted)">средняя ${r.beta}</small></td>
        <td class="r exp-cell">${weak ? `<b class="flat">${signPct(r.exp.pct, 1)}</b><small>слабо связана с BTC</small>` : `<b class="${dirCls(r.exp.pct)}">${signPct(r.exp.pct, 1)}</b><small>± ${r.exp.spread.toFixed(1)}%</small>`}</td>
        <td class="r">${r.hitRate === null ? '—' : Math.round(r.hitRate * 100) + '%'}</td>
        <td class="r">${gapTxt}<small style="display:block;color:var(--muted)">${r.recent.bars} св.: ${signPct(r.recent.coinPct, 1)}</small></td>
        <td><span class="pill ${confCls(r.confidence)}">${esc(r.confidenceLabel)}</span></td>
        <td><button class="secondary small" data-btcplan="${esc(r.market)}|${esc(r.symbol)}">План</button></td>
      </tr>`;
    }).join('')}
  </table>
  <p class="hint">${d.rows.length} монет · ${esc(d.tf)} за ${esc(d.window)} · свечей на монету до ${d.bars}. Задержка точна до доли свечи ${esc(d.tf)}; секундные задержки между биржами так не видны. Оценка по прошлым свечам: связь с BTC меняется, особенно на новостях по самой монете. Не торговая рекомендация.</p>`;
}
$('btcRefresh').onclick = () => loadBtc(true);
['btcExchange', 'btcMarket', 'btcSrcExchange', 'btcSrcMarket', 'btcTf', 'btcTop'].forEach(id => $(id).addEventListener('change', () => loadBtc(false)));
$('btcSrcExchange').addEventListener('change', () => store.set('btcSrcExchange', $('btcSrcExchange').value));
['btcMinCorr', 'btcSort', 'btcMove'].forEach(id => { $(id).addEventListener('change', renderBtc); $(id).addEventListener('input', renderBtc); });
$('btcQuick').addEventListener('click', e => { const b = e.target.closest('[data-move]'); if (!b) return; $('btcMove').value = b.dataset.move; store.set('btcMove', b.dataset.move); renderBtc(); });
$('btcTable').addEventListener('click', e => {
  const b = e.target.closest('[data-btcplan]'); if (!b) return;
  const [market, symbol] = b.dataset.btcplan.split('|');
  $('hintExchange').value = $('btcExchange').value; $('hintMarket').value = market; $('hintSymbol').value = symbol;
  for (const id of ['hintExchange', 'hintMarket', 'hintSymbol']) $(id).dispatchEvent(new Event('change'));
  showTab('plan'); runManual();
});

/* ---------------- V6: Журнал сигналов ---------------- */
const J_STATUS = { pending: 'ждёт входа', open: 'в позиции', win: 'цель', loss: 'стоп', expired: 'время вышло', not_filled: 'не исполнен', missed: 'ушла без входа' };
const J_GROUPS = [['exchange', 'По биржам'], ['direction', 'По направлению'], ['signalType', 'По типу сигнала'], ['market', 'По рынку'], ['score', 'По оценке'], ['source', 'По источнику']];
const J_KEYS = { swap: 'FUTURES', spot: 'SPOT', scanner: 'сканер', plan: '«План»', screen: 'экран', ENTER: 'вход', WAIT: 'кандидат', 'ENTER+EARLY': 'вход + ранний импульс', 'WAIT+EARLY': 'кандидат + ранний импульс' };
const J_FILTERS = ['jPeriod', 'jExchange', 'jMarket', 'jDirection', 'jVerdict', 'jSource', 'jStatus'];
let jBusy = false, jReload = null;
for (const id of J_FILTERS) {
  const el = $(id); const v = store.get(id, null);
  if (v !== null && [...el.options].some(o => o.value === String(v))) el.value = v;
  el.addEventListener('change', () => { store.set(id, el.value); loadJournal(); });
}
const jQuery = () => {
  const q = new URLSearchParams();
  for (const [id, k] of [['jPeriod', 'period'], ['jExchange', 'exchange'], ['jMarket', 'market'], ['jDirection', 'direction'], ['jVerdict', 'verdict'], ['jSource', 'source'], ['jStatus', 'status']]) q.set(k, $(id).value);
  q.set('hours', ($('jHours') && $('jHours').value) || store.get('jHours', 24));
  return q;
};
// V7: результаты в USDT при риске на сделку из настроек; R — мелко рядом, для сверки
const usdNum = v => (Number.isFinite(Number(v)) && v !== null ? Number(v) : null);
const uTxt = (usdV, pctV) => {
  const u = usdNum(usdV); if (u === null) return '—';
  const p = usdNum(pctV);
  return `<span class="${u > 0 ? 'up' : u < 0 ? 'down' : 'flat'}">${u > 0 ? '+' : ''}${u.toFixed(2)} USDT</span>${p !== null ? ` <small class="${p > 0 ? 'up' : p < 0 ? 'down' : 'flat'}">${p > 0 ? '+' : ''}${p.toFixed(2)}%</small>` : ''}`;
};
const wrTxt = v => (v === null || v === undefined ? '—' : `<span class="j-wr ${v >= 55 ? 'up' : v < 45 ? 'down' : ''}">${v}%</span>`);
const dur = (a, b) => { if (!a || !b) return ''; const m = Math.round((new Date(b) - new Date(a)) / 60000); return m < 60 ? `${m} мин` : `${(m / 60).toFixed(1)} ч`; };
const MANAGED_RU = { stop: 'стоп', early: 'подтянутый стоп, минус меньше', be: 'безубыток с комиссией', trail: 'стоп за ценой', tp3: 'TP3', time: 'время вышло' };
async function loadJournal() {
  if (jBusy) return;
  jBusy = true;
  try {
    const q = jQuery();
    $('jCsv').href = `/api/journal.csv?${q}`;
    const qx = new URLSearchParams(q); qx.set('excel', '1'); $('jCsvExcel').href = `/api/journal.csv?${qx}`;
    const d = await (await fetch(`/api/journal?${q}`)).json();
    renderJournal(d);
  } catch (e) { $('jSummary').innerHTML = `<ul class="needs"><li>${esc(e.message)}</li></ul>`; }
  finally { jBusy = false; }
}
function renderJournal(d) {
  const t = d.stats.total;
  document.querySelectorAll('.j-horizon').forEach(el => { el.textContent = d.settings.horizonHours; });
  document.querySelectorAll('.j-fill').forEach(el => { el.textContent = d.settings.fillHours; });
  $('jInfo').textContent = `Всего в журнале ${d.allTotal} сигналов, по фильтру ${d.total}. Исходы проверяются каждые ${Math.round(d.settings.checkIntervalSec / 60)} мин по 5m-свечам, ждём до ${d.settings.horizonHours} ч после входа.`;
  if (!d.allTotal) {
    $('jSummary').innerHTML = '<div class="empty">Журнал пуст. Сигналы появятся после сканирования, а первые исходы — когда цена дойдёт до цели или стопа.</div>';
    $('jBreakdown').innerHTML = ''; $('jTable').innerHTML = ''; return;
  }
  $('jSummary').innerHTML = `
    <div class="metric"><small>ТОЧНОСТЬ (ЦЕЛЬ ÷ ЦЕЛЬ+СТОП)</small><b>${wrTxt(t.winRate)}</b><span>целей: ${t.win} · стопов: ${t.loss}</span></div>
    <div class="metric"><small>СРЕДНИЙ РЕЗУЛЬТАТ СДЕЛКИ</small><b>${uTxt(t.avgUsd, t.avgPct)}</b><span>по плану (TP1–3, безубыток): ${uTxt(t.avgUsdScaled)}</span></div>
    <div class="metric"><small>ИТОГО (сумма ${d.money.amountUsd} USDT, плечо до ×${d.money.maxLeverage})</small><b>${uTxt(t.totalUsd, t.totalPct)}</b><span>сделок ${t.trades} · profit factor ${t.profitFactor ?? '—'}</span></div>
    ${t.tradesManaged ? `<div class="metric"><small>С ПЕРЕНОСОМ СТОПА</small><b>${uTxt(t.totalUsdManaged, t.totalPctManaged)}</b><span>закрыто ${t.tradesManaged}: плюс ${t.winManaged} · минус ${t.lossManaged}</span></div>` : ''}
    <div class="metric j-window"><small>ЗА ПОСЛЕДНИЕ <input id="jHours" type="number" min="1" max="2160" value="${d.window.hours}" style="width:56px"> Ч</small><b>${uTxt(d.window.totalUsd, d.window.totalPct)}</b><span>закрыто ${d.window.trades}: плюс ${d.window.win} · минус ${d.window.loss}</span></div>
    <div class="metric"><small>СИГНАЛОВ</small><b>${t.signals}</b><span>входов ${t.entered} · время вышло ${t.expired}</span></div>
    <div class="metric"><small>ЕЩЁ ИДУТ</small><b>${t.open + t.pending}</b><span>в позиции ${t.open} · ждут входа ${t.pending}</span></div>
    <div class="metric"><small>БЕЗ ВХОДА</small><b>${t.notFilled + t.missed}</b><span>не исполнен ${t.notFilled} · ушла ${t.missed}</span></div>`;
  $('jBreakdown').innerHTML = J_GROUPS.map(([g, title]) => {
    const rows = d.stats.by[g] || [];
    if (!rows.length) return '';
    return `<div class="j-group"><h4>${title}</h4><table class="j-table"><tr><th></th><th class="r">Сигн.</th><th class="r">Цель/стоп</th><th class="r">Точность</th><th class="r">Средн.</th><th class="r">Итого</th></tr>
      ${rows.map(r => `<tr><td>${esc(J_KEYS[r.key] || (g === 'exchange' ? String(r.key).toUpperCase() : r.key))}</td><td class="r">${r.signals}</td><td class="r">${r.win}/${r.loss}</td><td class="r">${wrTxt(r.winRate)}</td><td class="r">${uTxt(r.avgUsd, r.avgPct)}</td><td class="r">${uTxt(r.totalUsd, r.totalPct)}</td></tr>`).join('')}</table></div>`;
  }).join('') + (t.decided < 30 ? `<p class="hint" style="grid-column:1/-1">Пока завершено только ${t.decided} входов с целью или стопом. Меньше 30–50 — процент сильно скачет, выводы делать рано.</p>` : '');
  if (!d.entries.length) { $('jTable').innerHTML = '<div class="empty">По этому фильтру сигналов нет.</div>'; return; }
  $('jTable').innerHTML = `<table class="j-table">
    <tr><th>Время</th><th>Пара</th><th>Сигнал</th><th class="r">Оценка</th><th class="r">Вход</th><th class="r">Стоп</th><th class="r">TP1</th><th>Статус</th><th class="r">Результат</th><th class="r">Макс / мин</th></tr>
    ${d.entries.map(e => `<tr>
      <td>${new Date(e.createdAt).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}<small>${e.seenCount > 1 ? `виден ${e.seenCount} раз` : ''}</small></td>
      <td><b>${esc(e.symbol)}</b><small>${esc(String(e.exchange).toUpperCase())} · ${mkLabel(e.market)} · ${esc(J_KEYS[e.source] || e.source)}</small></td>
      <td><span class="tag ${e.direction.toLowerCase()}">${e.direction}</span>${e.market === 'swap' ? `<span class="lev-badge${e.leverage > 1 ? ' hi' : ''}" title="${esc(e.leverageWhy || '')}">×${e.leverage || 1}</span>` : ''}<small>${esc(J_KEYS[e.signalType] || e.signalType)} · ${e.entryType === 'LIMIT' ? 'лимит' : 'рынок'}${e.market === 'swap' && e.leverageWhy ? ` · ${esc(e.leverageWhy)}` : ''}</small></td>
      <td class="r">${e.score}</td>
      <td class="r">${fmt(e.entry)}</td><td class="r">${fmt(e.stopLoss)}<small>${e.riskPct}%</small></td><td class="r">${fmt(e.takeProfits[0])}<small>${e.rr[0] ? `${e.rr[0]} × стоп` : ''}</small></td>
      <td><span class="st st-${e.status}">${J_STATUS[e.status] || e.status}</span><small>${e.maxTp ? `дошла до TP${e.maxTp}` : ''}${e.ambiguous ? ' · стоп и цель в одной свече' : ''}${e.outcomeAt ? ` · за ${dur(e.filledAt || e.createdAt, e.outcomeAt)}` : ''}</small></td>
      <td class="r">${uTxt(e.pnlUsd, e.pnlPct)}<small>${e.market === 'swap' ? `×${e.leverage || 1} · ` : ''}${usdNum(e.movePct) !== null ? `цена ${sgn(e.movePct)}${e.movePct}%` : ''}${usdNum(e.pnlUsdScaled) !== null ? ` · по плану ${sgn(e.pnlUsdScaled)}${e.pnlUsdScaled} USDT` : ''}${usdNum(e.pnlUsdManaged) !== null ? `<br>с переносом стопа ${sgn(e.pnlUsdManaged)}${e.pnlUsdManaged} USDT · ${esc(MANAGED_RU[e.managedExit] || e.managedExit || '')}` : e.managedStop && !e.closed && e.filledAt ? `<br>стоп сейчас ${fmt(e.managedStop)}` : ''}</small></td>
      <td class="r">${e.filledAt ? `${uTxt(e.mfeUsd)} / ${uTxt(e.maeUsd)}` : '—'}</td>
    </tr>`).join('')}
  </table>${d.total > d.entries.length ? `<p class="hint">Показаны последние ${d.entries.length} из ${d.total}. Все — в CSV.</p>` : ''}`;
}
$('jCheck').onclick = async () => {
  $('jCheck').disabled = true;
  try { await fetch('/api/journal/check', { method: 'POST' }); await loadJournal(); }
  finally { $('jCheck').disabled = false; }
};
async function saveMoney() {
  const body = { amountUsd: Number($('jAmount').value), maxLeverage: Number($('jMaxLev').value), maxRiskPct: Number($('jMaxRisk').value), minTrades: Number($('jMinTrades').value),
    manageStop: $('jManage').checked ? 1 : 0, beAtTp1: $('jBeTp1').checked ? 1 : 0, earlyTrail: $('jEarlyTrail').checked ? 1 : 0, beAtR: Number($('jBeAt').value), trailAtr: Number($('jTrailAtr').value), stepAtr: Number($('jStepAtr').value), tp1ClosePct: Number($('jTp1Pct').value) };
  const r = await (await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  if (!r.ok) { alert(r.error || 'Не сохранено'); $('jAmount').value = moneySet.amountUsd; $('jMaxLev').value = moneySet.maxLeverage; $('jMaxRisk').value = moneySet.maxRiskPct; $('jMinTrades').value = moneySet.minTrades; loadSettings(); return; }
  moneySet = { amountUsd: r.amountUsd, maxLeverage: r.maxLeverage, maxRiskPct: r.maxRiskPct, minTrades: r.minTrades };
  loadJournal(); if ($('jReplayOut').style.display !== 'none') $('jReplay').click();
}
$('jAmount').addEventListener('change', saveMoney);
$('jMaxLev').addEventListener('change', saveMoney);
$('jMaxRisk').addEventListener('change', saveMoney);
$('jMinTrades').addEventListener('change', saveMoney);
['jManage', 'jBeTp1', 'jEarlyTrail', 'jBeAt', 'jTrailAtr', 'jStepAtr', 'jTp1Pct'].forEach(id => $(id).addEventListener('change', saveMoney));
// окно «за последние N часов» перерисовывается вместе с журналом, поэтому слушаем на документе
document.addEventListener('change', e => { if (e.target && e.target.id === 'jHours') { store.set('jHours', e.target.value); loadJournal(); } });
$('jReplay').onclick = async () => {
  $('jReplay').disabled = true;
  try {
    const d = await (await fetch(`/api/journal/replay?${jQuery()}`)).json();
    $('jReplayOut').style.display = ''; $('jReplayText').textContent = d.ok ? d.text : (d.error || 'Ошибка');
  } finally { $('jReplay').disabled = false; }
};
$('jClear').onclick = async () => {
  if (!confirm('Удалить все записи журнала сигналов? Это нельзя отменить. Сначала можно сохранить CSV.')) return;
  await fetch('/api/journal/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'CLEAR' }) });
  loadJournal();
};
socket.on('journal', () => {
  if (!$('tab-journal').classList.contains('active')) return;
  clearTimeout(jReload); jReload = setTimeout(loadJournal, 800);
});

/* ---------------- Whale ---------------- */
let allWhales = [], lastWhaleIds = new Set(), whaleFocusKey = null;
const typeGroup = t => (t === 'RESTING_LARGE_ORDER' || t === 'WHALE_APPEARED' ? 'A' : (t === 'EXECUTION_EVIDENCE' || t === 'LEVEL_REMOVED_WITH_TRADES' ? 'B' : 'C'));
function renderWhales() {
  const host = $('whales');
  const ex = $('wExchange').value, tp = $('wType').value, min = Number($('wMin').value) || 0, onlyFocus = $('wFocus').checked;
  const list = allWhales.filter(e => (ex === 'all' || e.exchange === ex) && (tp === 'all' || typeGroup(e.type) === tp) && (e.usd || 0) >= min && (!onlyFocus || e.pair === whaleFocusKey));
  if (!list.length) { host.innerHTML = '<div class="empty">Пока нет подходящих событий. Первый снимок каждой пары — только базовая линия, события появляются со второго.</div>'; return; }
  host.innerHTML = list.slice(0, 60).map(e => {
    const g = typeGroup(e.type), cls = g === 'A' ? 'p-blue' : g === 'B' ? 'p-green' : 'p-amber';
    return `<div class="whale-event ${e.focus ? 'focus' : ''}"><div class="whale-event-top"><b>${e.focus ? '★ ' : ''}${esc(e.symbol)} · ${esc(String(e.exchange).toUpperCase())} · ${mkLabel(e.market)}</b><span class="pill ${cls}">${esc(e.type)}</span></div><div class="whale-title">${esc(e.classification)}</div><div class="whale-meta">${esc(e.side || '—')} · Цена ${fmt(e.price)} · Объём ${usd(e.usd)} USDT${e.executedUsd ? ` · Сделки на уровне ${usd(e.executedUsd)} USDT` : ''}${e.durationSec ? ` · ${e.durationSec}с` : ''}</div><div class="whale-details">${esc(e.details || '')} · Достоверность: ${esc(e.confidence || '—')} · ${time(e.time)}</div></div>`;
  }).join('');
}
socket.on('whales', events => {
  const fresh = (events || []).filter(e => !lastWhaleIds.has(e.id) && (e.type === 'EXECUTION_EVIDENCE' || e.focus));
  if (lastWhaleIds.size && fresh.length) playAlert();
  lastWhaleIds = new Set((events || []).map(e => e.id));
  allWhales = events || []; renderWhales();
});
['wExchange', 'wType', 'wMin', 'wFocus'].forEach(id => $(id).addEventListener('change', renderWhales));
async function loadWhaleInfo() {
  try {
    const d = await (await fetch('/api/whales')).json();
    whaleFocusKey = d.focus;
    $('whaleInfo').textContent = `Наблюдаем ${d.watchedPairs} пар · полный обход ≈ ${d.cycleSec} с · отслеживается уровней: ${d.trackedLevels} · порог ${usd(d.minOrderUsd)} USDT${d.focus ? ' · в фокусе: ' + d.focus : ''}. Это REST-снимки, не WebSocket.`;
  } catch (_) { /* ignore */ }
}
setInterval(() => { if ($('tab-whales').classList.contains('active')) loadWhaleInfo(); }, 10000);

/* ---------------- Статус, журнал, настройки ---------------- */
socket.on('status', s => { $('engine').textContent = s.scanning ? 'Сканирует…' : (s.running ? 'Ожидание' : 'Остановлен'); $('last').textContent = time(s.lastScan); });
socket.on('log', l => addLog(l));
function addLog(l) {
  const row = document.createElement('div'); row.className = `log ${l.level}`;
  row.textContent = `${time(l.time)} · ${l.message}`;
  $('logs').prepend(row);
  while ($('logs').children.length > 80) $('logs').lastChild.remove();
}
async function loadConfig() {
  try {
    const c = await (await fetch('/api/config')).json();
    $('cfgInterval').value = c.scanIntervalSeconds; $('cfgTop').value = c.topSymbolsPerExchange; $('cfgScore').value = c.minScore;
    $('cfgWhalePairs').value = c.whalePairsPerMarket; $('cfgWhaleMin').value = c.whaleMinUsd; $('cfgRunning').checked = c.running;
    $('cfgMinEx').value = c.minExchanges; $('cfgWallSec').value = c.wallConfirmSeconds; if ($('cfgConfirmSec')) $('cfgConfirmSec').value = c.confirmSeconds; $('cfgReqWall').checked = c.requireWall; $('cfgReqVol').checked = c.requireVolume !== false;
  } catch (_) { /* ignore */ }
}
$('cfgSave').onclick = async () => {
  const body = { scanIntervalSeconds: Number($('cfgInterval').value), topSymbolsPerExchange: Number($('cfgTop').value), minScore: Number($('cfgScore').value), whalePairsPerMarket: Number($('cfgWhalePairs').value), whaleMinUsd: Number($('cfgWhaleMin').value), running: $('cfgRunning').checked,
    minExchanges: Number($('cfgMinEx').value), wallConfirmSeconds: Number($('cfgWallSec').value), confirmSeconds: Number($('cfgConfirmSec').value), requireWall: $('cfgReqWall').checked, requireVolume: $('cfgReqVol').checked };
  try { await fetch('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); $('cfgMsg').textContent = 'Сохранено'; $('score').value = body.minScore; }
  catch (e) { $('cfgMsg').textContent = `Ошибка: ${e.message}`; }
  setTimeout(() => { $('cfgMsg').textContent = ''; }, 2500);
};

/* ---------------- Старт ---------------- */
(async () => {
  try {
    const [status, signals, exchanges, whales] = await Promise.all([
      fetch('/api/status').then(r => r.json()), fetch('/api/signals').then(r => r.json()),
      fetch('/api/exchanges').then(r => r.json()), fetch('/api/whales').then(r => r.json())
    ]);
    for (const x of exchanges) for (const id of ['exchange', 'hintExchange', 'wExchange', 'btcExchange', 'btcSrcExchange', 'jExchange']) { const o = document.createElement('option'); o.value = x.id; o.textContent = x.label; $(id).append(o); }
    const saved = store.get('hintExchange', ''); if (saved) $('hintExchange').value = saved;
    $('btcExchange').value = store.get('btcExchange', 'bybit');
    $('btcSrcExchange').value = store.get('btcSrcExchange', '');
    $('jExchange').value = store.get('jExchange', 'all') || 'all';
    allSignals = signals || []; lastSignalIds = new Set(allSignals.map(s => s.id)); renderSignals();
    allWhales = whales.events || []; lastWhaleIds = new Set(allWhales.map(e => e.id)); whaleFocusKey = whales.focus; renderWhales();
    $('engine').textContent = status.scanning ? 'Сканирует…' : 'Ожидание'; $('last').textContent = time(status.lastScan);
    (status.logs || []).slice().reverse().forEach(addLog);
  } catch (e) { $('engine').textContent = 'Нет связи'; }
})();
