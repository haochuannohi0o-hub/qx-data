/* 突破扫描：4 个独立维度的特征/参数，验证集筛选 + 锁箱验收。
 * 1) rolling 窗口长度 N ∈ {5, 8, 10, 15, 20}
 * 2) rolling 时间衰减：均匀 / 指数 λ ∈ {0.85, 0.90, 0.95}
 * 3) secondHalfShare ∈ {0.5, 0.55, 0.6, 0.65, 0.70}
 * 4) fitXG 后主客 xG 微调：ε ∈ {0, ±0.03, ±0.05, ±0.08}
 * 用法：node pipeline/probe_breakthrough.js
 */
'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const BT = require('./backtest');
const MODEL = global.window.FOOTBALL_MODEL;

const candidate = JSON.parse(fs.readFileSync(path.join(__dirname, 'out', 'model_candidate.json'), 'utf8'));
const mc = candidate.modelConfig;
const cal = mc.calibration;

function pct(v) { return (v * 100).toFixed(2) + '%'; }
function pad(s, n) { return String(s).padStart(n); }

// 通用评估：给定 rolling 配置 + 参数覆盖，跑一份回测
function runEval(records, opts) {
  const {
    rollN = 10, rollDecay = null, // null=均匀，否则 λ ∈ (0,1)
    paramOverride = {},
    xgAdjust = 0, // 对 fitXG 后的 xgH 乘 (1+xgAdjust)，xgA 乘 (1-xgAdjust)
  } = opts;
  const params = { ...mc, ...paramOverride };

  const rolling = new Map(); // team → 最近 N 场总进球（带时间顺序）
  let n = 0, hit1x2 = 0, scoreTop1 = 0, scoreTop3 = 0, hfHit = 0, hfTotal = 0;
  let logLoss = 0, scoreLL = 0;

  for (const rec of records) {
    const avgOf = (arr) => {
      if (!arr || !arr.length) return null;
      if (!rollDecay) return arr.reduce((a, b) => a + b, 0) / arr.length;
      // 指数衰减：arr[0] 最旧，arr[arr.length-1] 最新；最新权重 1，向前 λ 衰减
      let w = 0, s = 0;
      for (let i = arr.length - 1, k = 0; i >= 0; i--, k++) {
        const weight = Math.pow(rollDecay, k);
        w += weight; s += arr[i] * weight;
      }
      return s / w;
    };

    const totalGoals = MODEL.blendTotal({
      homeTotal: avgOf(rolling.get(rec.home)),
      awayTotal: avgOf(rolling.get(rec.away)),
    });
    let marketTotal = null;
    if (rec.ou25) {
      const io = 1 / rec.ou25.over, iu = 1 / rec.ou25.under;
      marketTotal = MODEL.totalFromOver25(io / (io + iu));
    }

    let r;
    try {
      r = MODEL.predictFromOdds({
        homeName: rec.home, awayName: rec.away,
        hOdd: rec.odds.h, dOdd: rec.odds.d, aOdd: rec.odds.a,
        meta: { league: rec.league },
        calibration: cal, intelMissing: false, totalGoals,
        marketTotal, marketTotalWeight: params.marketTotalWeight,
        rho: params.rho, secondHalfShare: params.secondHalfShare,
        drawRatio: params.drawRatio, goalsScale: params.goalsScale,
        totalWeight: params.totalWeight,
      });
    } catch (e) { continue; }
    if (!r || !r.r1x2) continue;

    // xG 微调：对 matrix 重新算（如果启用）
    let matrix = r.matrix;
    if (xgAdjust !== 0) {
      // 反推 fitXG 用的 target
      const mkt = MODEL.impliedFromOdds(rec.odds.h, rec.odds.d, rec.odds.a);
      if (mkt) {
        const r1x2c = MODEL.applyCalibration(mkt, cal, { league: rec.league });
        const tw = params.totalWeight;
        const rawTotal = Number.isFinite(totalGoals) ? (tw * totalGoals + (1 - tw) * 2.65) : undefined;
        let baseTotal = rawTotal;
        if (Number.isFinite(marketTotal) && params.marketTotalWeight > 0) {
          baseTotal = params.marketTotalWeight * marketTotal + (1 - params.marketTotalWeight) * rawTotal;
        }
        const targetTotal = Number.isFinite(baseTotal) ? Math.max(1.2, Math.min(6, baseTotal * params.goalsScale)) : undefined;
        const { xgH, xgA } = MODEL.fitXG(r1x2c, targetTotal);
        const newH = xgH * (1 + xgAdjust), newA = xgA * (1 - xgAdjust);
        matrix = MODEL._scoreMatrixPublic
          ? MODEL._scoreMatrixPublic(newH, newA, 7, params.rho)
          : matrix; // 主模型未暴露私有函数时退回原 matrix
      }
    }

    n++;
    const actualR = rec.actual.h > rec.actual.a ? 'H' : (rec.actual.h === rec.actual.a ? 'D' : 'A');
    const predR = r.pick1x2 === '主胜' ? 'H' : r.pick1x2 === '平局' ? 'D' : 'A';
    if (predR === actualR) hit1x2++;
    const actualP = actualR === 'H' ? r.r1x2.home : actualR === 'D' ? r.r1x2.draw : r.r1x2.away;
    logLoss += -Math.log(Math.max(1e-15, actualP));

    const actualScore = `${rec.actual.h}-${rec.actual.a}`;
    const top3 = (matrix ? topK(matrix, 3) : r.scores.slice(0, 3).map(s => s.score));
    if (top3[0] === actualScore) scoreTop1++;
    if (top3.includes(actualScore)) scoreTop3++;
    const ah = rec.actual.h, aa = rec.actual.a;
    if (matrix) {
      const p = (matrix[ah] && matrix[ah][aa]) || 1e-15;
      scoreLL += -Math.log(Math.max(1e-15, p));
    }

    if (rec.half && r.halfFull && r.halfFull[0]) {
      hfTotal++;
      const htR = rec.half.h > rec.half.a ? 'H' : (rec.half.h === rec.half.a ? 'D' : 'A');
      const ftR = actualR;
      const hfPred = r.halfFull[0].label; // 形如 "胜/平"
      const htP = hfPred[0] === '胜' ? 'H' : hfPred[0] === '平' ? 'D' : 'A';
      const ftP = hfPred[2] === '胜' ? 'H' : hfPred[2] === '平' ? 'D' : 'A';
      if (htP === htR && ftP === ftR) hfHit++;
    }

    const total = rec.actual.h + rec.actual.a;
    for (const side of [rec.home, rec.away]) {
      const arr = rolling.get(side) || [];
      arr.push(total); if (arr.length > rollN) arr.shift();
      rolling.set(side, arr);
    }
  }
  return {
    n,
    acc1x2: hit1x2 / n,
    top1: scoreTop1 / n,
    top3: scoreTop3 / n,
    hfHit: hfTotal ? hfHit / hfTotal : null,
    logLoss: logLoss / n,
    scoreLL: scoreLL / n,
  };
}

function topK(m, k) {
  const list = [];
  for (let i = 0; i < m.length; i++) for (let j = 0; j < m[i].length; j++) {
    list.push({ score: `${i}-${j}`, p: m[i][j] });
  }
  list.sort((a, b) => b.p - a.p);
  return list.slice(0, k).map(s => s.score);
}

(async function main() {
  const records = await BT.loadRealRecords(false);
  const split = BT.splitRecords(records);
  console.error(`[split] train=${split.train.length} validation=${split.validation.length} test=${split.test.length}`);

  function report(title, variants) {
    console.log(`\n===== ${title} =====`);
    console.log('变体'.padEnd(24) + pad('val.Top1', 10) + pad('val.Top3', 10) + pad('val.LL', 9) + pad('test.Top1', 11) + pad('test.Top3', 11) + pad('test.LL', 10));
    for (const v of variants) {
      const val = runEval(split.validation, v.opts);
      const test = runEval(split.test, v.opts);
      console.log(v.label.padEnd(24)
        + pad(pct(val.top1), 10) + pad(pct(val.top3), 10) + pad(val.scoreLL.toFixed(3), 9)
        + pad(pct(test.top1), 11) + pad(pct(test.top3), 11) + pad(test.scoreLL.toFixed(3), 10));
    }
  }

  // ====== 维度 1：rolling 窗口长度 ======
  report('维度 1：rolling 窗口 N', [5, 8, 10, 15, 20].map(N => ({
    label: `N=${N}${N === 10 ? ' (默认)' : ''}`,
    opts: { rollN: N },
  })));

  // ====== 维度 2：rolling 时间衰减（N=10 固定）======
  report('维度 2：rolling 衰减 λ (N=10)', [
    { label: '均匀 (默认)', opts: { rollN: 10, rollDecay: null } },
    ...[0.85, 0.90, 0.95].map(λ => ({ label: `λ=${λ}`, opts: { rollN: 10, rollDecay: λ } })),
  ]);

  // ====== 维度 3：secondHalfShare ======
  report('维度 3：secondHalfShare', [0.5, 0.55, 0.6, 0.65, 0.70].map(s => ({
    label: `=${s}${s === mc.secondHalfShare ? ' (默认)' : ''}`,
    opts: { paramOverride: { secondHalfShare: s } },
  })));

  // ====== 维度 4：主场 xG 微调 ======
  // 注意：model.js 没暴露 scoreMatrix，这一档只在 matrix 不变的情况下回退到基线
  // 这里改成扫描 r1x2 后处理：把预测主胜概率乘 (1+ε) 再重选 pick
  // 简化：跳过 matrix 重算，只重选 pick1x2 看胜率变化
  console.log('\n===== 维度 4：主胜概率微调（pick1x2 层面） =====');
  console.log('变体'.padEnd(24) + pad('val.Acc', 10) + pad('test.Acc', 11));
  for (const eps of [-0.05, -0.03, 0, 0.03, 0.05]) {
    // 包装 runEval 太重，这里直接调 runBacktest 变形
    function evalAcc(records) {
      const rolling = new Map();
      let n = 0, hit = 0;
      for (const rec of records) {
        const avgOf = (arr) => (arr && arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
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
            rho: mc.rho, secondHalfShare: mc.secondHalfShare,
            drawRatio: mc.drawRatio, goalsScale: mc.goalsScale, totalWeight: mc.totalWeight,
          });
        } catch (e) { continue; }
        if (!r || !r.r1x2) continue;
        n++;
        // 主胜概率微调：调整后 argmax
        const h = r.r1x2.home * (1 + eps);
        const d = r.r1x2.draw;
        const a = r.r1x2.away;
        const max = Math.max(h, d, a);
        const pred = max === h ? 'H' : max === d ? 'D' : 'A';
        const act = rec.actual.h > rec.actual.a ? 'H' : (rec.actual.h === rec.actual.a ? 'D' : 'A');
        if (pred === act) hit++;
        const total = rec.actual.h + rec.actual.a;
        for (const side of [rec.home, rec.away]) {
          const arr = rolling.get(side) || []; arr.push(total); if (arr.length > 10) arr.shift();
          rolling.set(side, arr);
        }
      }
      return hit / n;
    }
    const v = evalAcc(split.validation), t = evalAcc(split.test);
    console.log(`eps=${eps >= 0 ? '+' : ''}${eps}`.padEnd(24) + pad(pct(v), 10) + pad(pct(t), 11));
  }
})();
