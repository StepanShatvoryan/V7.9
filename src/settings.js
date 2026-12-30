'use strict';
// V7: настройки, которые меняются в панели и переживают перезапуск (data/settings.json).
// amountUsd — сумма сделки (твои USDT в сделке, маржа). maxLeverage — максимальное плечо для фьючерсов.
// Журнал, проверка и карточки показывают плюс/минус в USDT и % от этой суммы.
const fs = require('fs');
const path = require('path');

const envNum = (k, def) => (Number(process.env[k]) > 0 ? Number(process.env[k]) : def);
// maxRiskPct — сколько % суммы сделки бот может потерять на стопе в самой сильной сделке (V7.3, выбор плеча)
// minTrades — V7.6: сколько завершённых сделок (цель или стоп) нужно в журнале, чтобы бот ставил плечо выше ×1
const envInt0 = (k, def) => (process.env[k] !== undefined && process.env[k] !== '' && Number(process.env[k]) >= 0 ? Math.floor(Number(process.env[k])) : def);
// V7.7: сопровождение стопа (src/manage.js): manageStop 1/0, V7.8: beAtTp1 1/0 — безубыток только на TP1 (по умолчанию 1),
// earlyTrail 1/0 — стоп за ценой до безубытка (по умолчанию 0), earlyGapR — стоп за ценой до безубытка (в стопах),
// beAtR — когда стоп в безубыток с комиссией, trailAtr — отставание стопа после безубытка в ATR(5m), stepAtr — минимальный шаг стопа в ATR, tp1ClosePct — сколько % закрыть на TP1
const envPos = (k, def) => (process.env[k] !== undefined && process.env[k] !== '' && Number(process.env[k]) >= 0 ? Number(process.env[k]) : def);
const DEFAULTS = { amountUsd: envNum('TRADE_AMOUNT_USD', 100), maxLeverage: envNum('MAX_LEVERAGE', 10), maxRiskPct: envNum('MAX_RISK_PCT', 5), minTrades: envInt0('MIN_TRADES_FOR_LEVERAGE', 20),
  manageStop: process.env.MANAGE_STOP === '0' ? 0 : 1, beAtTp1: process.env.BE_AT_TP1 === '0' ? 0 : 1, earlyTrail: process.env.EARLY_TRAIL === '1' ? 1 : 0, earlyGapR: envPos('EARLY_GAP_R', 1), beAtR: envPos('BE_AT_R', 0.6), trailAtr: envPos('TRAIL_ATR', 1), stepAtr: envPos('STEP_ATR', 0.25), tp1ClosePct: envPos('TP1_CLOSE_PCT', 50) };
const LIMITS = { amountUsd: [1, 1e7], maxLeverage: [1, 125], maxRiskPct: [0.5, 20], minTrades: [0, 1000], manageStop: [0, 1], beAtTp1: [0, 1], earlyTrail: [0, 1], earlyGapR: [0.3, 3], beAtR: [0.2, 3], trailAtr: [0.3, 5], stepAtr: [0, 2], tp1ClosePct: [0, 100] };
const ERR = { amountUsd: 'Сумма сделки должна быть от 1 USDT.', maxLeverage: 'Плечо должно быть от 1 до 125.', maxRiskPct: 'Макс. риск должен быть от 0.5 до 20% суммы.', minTrades: 'Число сделок для плеча — от 0 до 1000.', manageStop: 'Сопровождение: 1 — включено, 0 — выключено.', beAtTp1: 'Безубыток только на TP1: 1 или 0.', earlyTrail: 'Стоп за ценой до безубытка: 1 или 0.', earlyGapR: 'Стоп за ценой до безубытка — от 0.3 до 3 стопов.', beAtR: 'Безубыток — от 0.2 до 3 стопов.', trailAtr: 'Отставание стопа — от 0.3 до 5 ATR.', stepAtr: 'Шаг стопа — от 0 до 2 ATR.', tp1ClosePct: 'Закрыть на TP1 — от 0 до 100%.' };

class Settings {
  constructor({ file } = {}) {
    this.file = file || process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json');
    this.values = { ...DEFAULTS };
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        for (const k of Object.keys(DEFAULTS)) if (Number(raw[k]) >= LIMITS[k][0] && Number(raw[k]) <= LIMITS[k][1]) this.values[k] = Number(raw[k]);
      }
    } catch (_) { /* повреждённый файл — остаются значения по умолчанию */ }
  }

  get amountUsd() { return this.values.amountUsd; }
  get maxLeverage() { return this.values.maxLeverage; }
  get maxRiskPct() { return this.values.maxRiskPct; }
  get minTrades() { return this.values.minTrades; }
  manage() { const v = this.values; return { enabled: v.manageStop === 1, beAtTp1: v.beAtTp1 === 1, earlyTrail: v.earlyTrail === 1, earlyGapR: v.earlyGapR, beAtR: v.beAtR, trailAtr: v.trailAtr, stepAtr: v.stepAtr, tp1ClosePct: v.tp1ClosePct }; }
  money() { return { amountUsd: this.values.amountUsd, maxLeverage: this.values.maxLeverage, maxRiskPct: this.values.maxRiskPct, minTrades: this.values.minTrades }; }

  update(input = {}) {
    const next = { ...this.values };
    for (const k of Object.keys(DEFAULTS)) {
      if (input[k] === undefined) continue;
      const v = Number(input[k]);
      if (!(v >= LIMITS[k][0] && v <= LIMITS[k][1])) throw new Error(ERR[k]);
      next[k] = k === 'maxLeverage' || k === 'minTrades' || k === 'manageStop' || k === 'beAtTp1' || k === 'earlyTrail' ? Math.floor(v) : Number(v.toFixed(2));
    }
    this.values = next;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.values, null, 2));
    fs.renameSync(tmp, this.file);
    return { ...this.values };
  }

  toJSON() { return { ...this.values, defaults: { ...DEFAULTS } }; }
}

module.exports = { Settings, DEFAULTS };
