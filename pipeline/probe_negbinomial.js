/* 负二项分布 vs 泊松 离线 A/B 验证
 * 不动主代码：复用 backtest 数据 + fitXG，自己算两种矩阵，看 Top1/Top3 命中差异。
 * 用法：node pipeline/probe_negbinomial.js
 */
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..');
const BT = require('./backtest'); // backtest 内部已加载 data.js + model.js，并挂好 global.window
const MODEL = global.window.FOOTBALL_MODEL;
const fs = require('fs');

// ====== 负二项 PMF ======
// 均值 μ、离散参数 r。r→∞ 退化为泊松。
// P(X=k) = Γ(k+r)/(Γ(r)·k!) · (r/(r+μ))^r · (μ/(r+μ))^k
function logGamma(x) {
  // Lanczos 近似
  const g = [676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  x -= 1;
  let a = 0.99999999999980993;
  const t = x + 7.5;
  for (let i = 0; i < g.length; i++) a += g[i] / (x + i + 1);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}
function negBinom(k, mu, r) {
  if (mu <= 0) return k === 0 ? 1 : 0;
  if (!Number.isFinite(r) || r >= 1e6) {
    // 退化为泊松
    let p = Math.exp(-mu);
    for (let i = 1; i <= k; i++) p *= mu / i;
    return p;
  }
  const logP = logGamma(k + r) - logGamma(r) - logGamma(k + 1)
    + r * Math.log(r / (r + mu))
    + k * Math.log(mu / (r + mu));
  return Math.exp(logP);
}

// Dixon-Coles tau（与 model.js 保持一致）
function tau(i, j, lh, la, rho) {
  if (i === 0 && j === 0) return 1 - lh * la * rho;
  if (i === 0 && j === 1) return 1 + lh * rho;
  if (i === 1 && j === 0) return 1 + la * rho;
  if (i === 1 && j === 1) return 1 - rho;
  return 1;
}

// 通用矩阵（用 negBinom 或 泊松 作为 pmf）
function buildMatrix(xgH, xgA, max, rho, pmf) {
  const m = [];
  let total = 0;
  for (let i = 0; i <= max; i++) {
    m[i] = [];
    for (let j = 0; j <= max; j++) {
      const p = pmf(i, xgH) * pmf(j, xgA) * tau(i, j, xgH, xgA, rho);
      m[i][j] = p;
      total += p;
    }
  }
  for (let i = 0; i <= max; i++) for (let j = 0; j <= max; j++) m[i][j] /= total;
  return m;
}

function topKScores(m, k) {
  const list = [];
  for (let i = 0; i < m.length; i++) for (let j = 0; j < m[i].length; j++) {
    list.push({ score: `${i}-${j}`, p: m[i][j] });
  }
  list.sort((a, b) => b.p - a.p);
  return list.slice(0, k);
}

// ====== 主流程 ======
(async function main() {
  const records = await BT.loadRealRecords(false);
  const split = BT.splitRecords(records);
  console.error(`[split] train=${split.train.length} validation=${split.validation.length} test=${split.test.length}`);

  // 用 model_candidate.json 里锁箱验收过的 modelConfig
  const candidatePath = path.join(__dirname, 'out', 'model_candidate.json');
  const candidate = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
  const mc = candidate.modelConfig;
  const cal = candidate.modelConfig.calibration;

  const DISPERSIONS = [
    { r: Infinity, label: '泊松(基线)' },
    { r: 20, label: 'NB r=20' },
    { r: 10, label: 'NB r=10' },
    { r: 5, label: 'NB r=5' },
    { r: 3, label: 'NB r=3' },
    { r: 2, label: 'NB r=2' },
  ];

  function evaluate(records, label) {
    console.log(`\n===== ${label} (${records.length} 场) =====`);
    console.log('分布'.padEnd(16) + 'Top1'.padStart(8) + 'Top3'.padStart(8) + 'LL'.padStart(10));
    const results = DISPERSIONS.map(d => ({ ...d, n: 0, top1: 0, top3: 0, ll: 0 }));

    // 滚动场均（与 backtest 一致，避免泄漏）
    const rolling = new Map();
    const avgOf = arr => (arr && arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

    for (const rec of records) {
      const totalGoals = MODEL.blendTotal({
        homeTotal: avgOf(rolling.get(rec.home)),
        awayTotal: avgOf(rolling.get(rec.away)),
      });
      let marketTotal = null;
      if (rec.ou25) {
        const io = 1 / rec.ou25.over, iu = 1 / rec.ou25.under;
        marketTotal = MODEL.totalFromOver25(io / (io + iu));
      }
      // 反推 xgH / xgA（与 predictFromOdds 内部一致）
      const mkt = MODEL.impliedFromOdds(rec.odds.h, rec.odds.d, rec.odds.a);
      if (!mkt) continue;
      const r1x2 = MODEL.applyCalibration(mkt, cal, { league: rec.league });
      const tw = Number.isFinite(mc.totalWeight) ? mc.totalWeight : 1;
      const rawTotal = Number.isFinite(totalGoals)
        ? (tw * totalGoals + (1 - tw) * 2.65)
        : undefined;
      let baseTotal = rawTotal;
      if (Number.isFinite(marketTotal) && mc.marketTotalWeight > 0) {
        baseTotal = mc.marketTotalWeight * marketTotal + (1 - mc.marketTotalWeight) * rawTotal;
      }
      const targetTotal = Number.isFinite(baseTotal) ? Math.max(1.2, Math.min(6, baseTotal * mc.goalsScale)) : undefined;
      const { xgH, xgA } = MODEL.fitXG(r1x2, targetTotal);

      const actualScore = `${rec.actual.h}-${rec.actual.a}`;
      const ah = rec.actual.h, aa = rec.actual.a;

      for (const d of results) {
        const pmf = Number.isFinite(d.r)
          ? (k, mu) => negBinom(k, mu, d.r)
          : (k, mu) => { // 泊松
              if (mu <= 0) return k === 0 ? 1 : 0;
              let p = Math.exp(-mu);
              for (let i = 1; i <= k; i++) p *= mu / i;
              return p;
            };
        const m = buildMatrix(xgH, xgA, 7, mc.rho, pmf);
        const top3 = topKScores(m, 3).map(s => s.score);
        d.n++;
        if (top3[0] === actualScore) d.top1++;
        if (top3.includes(actualScore)) d.top3++;
        const p = (m[ah] && m[ah][aa]) || 1e-15;
        d.ll += -Math.log(Math.max(1e-15, p));
      }

      // 更新 rolling（与 backtest 一致）
      const total = rec.actual.h + rec.actual.a;
      for (const side of [rec.home, rec.away]) {
        const arr = rolling.get(side) || [];
        arr.push(total); if (arr.length > 10) arr.shift();
        rolling.set(side, arr);
      }
    }

    for (const d of results) {
      const top1Pct = (d.top1 / d.n * 100).toFixed(2) + '%';
      const top3Pct = (d.top3 / d.n * 100).toFixed(2) + '%';
      const ll = (d.ll / d.n).toFixed(4);
      console.log(`${d.label.padEnd(14)} ${top1Pct.padStart(8)} ${top3Pct.padStart(8)} ${ll.padStart(8)}`);
    }
  }

  evaluate(split.validation, '验证集');
  evaluate(split.test, '锁箱');
})();
