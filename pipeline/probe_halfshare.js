/* secondHalfShare 对 halfFull（半全场）Top1 命中率的影响
 * 用法：node pipeline/probe_halfshare.js
 */
'use strict';
const path = require('path');
const fs = require('fs');
const BT = require('./backtest');
const MODEL = global.window.FOOTBALL_MODEL;
const candidate = JSON.parse(fs.readFileSync(path.join(__dirname, 'out', 'model_candidate.json'), 'utf8'));
const mc = candidate.modelConfig;
const cal = mc.calibration;

function pct(v) { return (v * 100).toFixed(2) + '%'; }
function pad(s, n) { return String(s).padStart(n); }

function evalHalf(records, share) {
  const rolling = new Map();
  const avgOf = arr => (arr && arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  let n = 0, hit = 0;
  for (const rec of records) {
    if (!rec.half) continue;
    const totalGoals = MODEL.blendTotal({ homeTotal: avgOf(rolling.get(rec.home)), awayTotal: avgOf(rolling.get(rec.away)) });
    let marketTotal = null;
    if (rec.ou25) { const io = 1 / rec.ou25.over, iu = 1 / rec.ou25.under; marketTotal = MODEL.totalFromOver25(io / (io + iu)); }
    let r;
    try {
      r = MODEL.predictFromOdds({
        homeName: rec.home, awayName: rec.away,
        hOdd: rec.odds.h, dOdd: rec.odds.d, aOdd: rec.odds.a,
        meta: { league: rec.league }, calibration: cal, intelMissing: false, totalGoals,
        marketTotal, marketTotalWeight: mc.marketTotalWeight,
        rho: mc.rho, secondHalfShare: share,
        drawRatio: mc.drawRatio, goalsScale: mc.goalsScale, totalWeight: mc.totalWeight,
      });
    } catch (e) { continue; }
    if (!r || !r.halfFull || !r.halfFull[0]) continue;
    n++;
    const label = r.halfFull[0].label; // "胜/平"
    const htP = label[0] === '胜' ? 'H' : label[0] === '平' ? 'D' : 'A';
    const ftP = label[2] === '胜' ? 'H' : label[2] === '平' ? 'D' : 'A';
    const htA = rec.half.h > rec.half.a ? 'H' : (rec.half.h === rec.half.a ? 'D' : 'A');
    const ftA = rec.actual.h > rec.actual.a ? 'H' : (rec.actual.h === rec.actual.a ? 'D' : 'A');
    if (htP === htA && ftP === ftA) hit++;
    const total = rec.actual.h + rec.actual.a;
    for (const side of [rec.home, rec.away]) {
      const arr = rolling.get(side) || []; arr.push(total); if (arr.length > 10) arr.shift();
      rolling.set(side, arr);
    }
  }
  return { n, acc: hit / n };
}

(async function main() {
  const records = await BT.loadRealRecords(false);
  const split = BT.splitRecords(records);
  console.error(`[split] train=${split.train.length} validation=${split.validation.length} test=${split.test.length}`);

  console.log('\n===== secondHalfShare → halfFull Top1 命中 =====');
  console.log('share'.padEnd(10) + pad('val.n', 8) + pad('val.acc', 10) + pad('test.n', 9) + pad('test.acc', 11));
  for (const share of [0.45, 0.50, 0.55, 0.60, 0.65, 0.70]) {
    const v = evalHalf(split.validation, share);
    const t = evalHalf(split.test, share);
    const tag = share === mc.secondHalfShare ? ' (默认)' : '';
    console.log((String(share) + tag).padEnd(10) + pad(v.n, 8) + pad(pct(v.acc), 10) + pad(t.n, 9) + pad(pct(t.acc), 11));
  }
})();
