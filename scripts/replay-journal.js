'use strict';
// Проверка журнала по правилам V7: node scripts/replay-journal.js signal-journal.csv
// (или npm run replay -- signal-journal.csv --amount=100 --lev=10). Подходит CSV «для анализа» и «для Excel».
// --amount=N — сумма сделки в USDT, --lev=N — максимальное плечо (по умолчанию 100 и 10).
const fs = require('fs');
const path = require('path');
const R = require('../src/replay');

const file = process.argv[2];
if (!file) { console.log('Укажи файл: node scripts/replay-journal.js signal-journal.csv'); process.exit(1); }
const rows = R.parseCsv(fs.readFileSync(path.resolve(file), 'utf8'));
const arg = k => { const a = process.argv.find(x => x.startsWith(`--${k}=`)); return a ? Number(a.split('=')[1]) : undefined; };
// --mintrades=N — плечо выше ×1 только после N завершённых сделок (по умолчанию 20, 0 — без ограничения);
// --novolume — не требовать объём ≥ 1.5× (как до V7.6)
const money = { amountUsd: arg('amount') > 0 ? arg('amount') : 100, maxLeverage: arg('lev') > 0 ? arg('lev') : 10, minTrades: arg('mintrades') >= 0 ? arg('mintrades') : 20 };
// --nomanage — без переноса стопа (V7.7)
const res = R.replayJournal(rows, { money, requireVolume: !process.argv.includes('--novolume'), manage: { enabled: !process.argv.includes('--nomanage') } });
console.log(R.formatReport(res));
if (process.argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
