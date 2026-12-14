#!/usr/bin/env node
/* 天气入模的时间外验证：训练集看效应、验证集选参、锁箱只做验收。
 *
 * 依据描述性检验（pipeline/weather_probe.js）：
 *   - 降水对总进球无可观测的稳定影响
 *   - 风速 >= 20 m/s（8 级大风）时总进球 2.70 vs 2.86，t≈-2.09，是唯一显著信号
 * 因此只对「大风」比赛乘一个进球缩放系数，仅 1 个自由度，降低过拟合。
 *
 * 用法：node pipeline/weather_validate.js
 * 输出：pipeline/out/weather_validation.json（可追溯留档）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const BT = require('./backtest');

const ROOT = path.join(__dirname, '..');
const WX = require(path.join(ROOT, 'data', 'weather_history.json')).byMatch || {};
const OUT = path.join(__dirname, 'out', 'weather_validation.json');

const THRESHOLD = 20; // m/s，8 级大风
const BASE = { rho: -0.13, secondHalfShare: 0.55, drawRatio: 0.95, goalsScale: 1, totalWeight: 0.6 };
const GRID = [0.88, 0.91, 0.94, 0.97];
const pct = v => v == null ? '—' : (v * 100).toFixed(2) + '%';
const num = v => v == null ? '—' : v.toFixed(4);

const mkWeather = (factor) => rec => {
  const w = WX[rec.id];
  if (!w || !Number.isFinite(w.wind)) return 1;
  return w.wind >= THRESHOLD ? factor : 1;
};

function windyShare(records) {
  let n = 0, windy = 0;
  for (const r of records) {
    const w = WX[r.id];
    if (!w || !Number.isFinite(w.wind)) continue;
    n++;
    if (w.wind >= THRESHOLD) windy++;
  }
  return { n, windy, share: n ? windy / n : 0 };
}

function row(label, m) {
  return `${label.padEnd(18)} 进球LL ${num(m.ttgLogLoss)} | 进球Top1 ${pct(m.ttgTop1Hit)} | MAE ${num(m.totalMae)} | 比分Top1 ${pct(m.scoreTop1Coverage)} | 比分LL ${num(m.scoreLogLoss)} | 胜平负 ${pct(m.accuracy1x2)}`;
}

async function main() {
  const records = await BT.loadRealRecords(false);
  const split = BT.splitRecords(records);
  const base = { ...BASE };
  const baseTrain = BT.runBacktest(split.train, null, base);
  const baseVal = BT.runBacktest(split.validation, null, base);
  const baseTest = BT.runBacktest(split.test, null, base);

  console.log(`=== 分段与大风占比（wind >= ${THRESHOLD} m/s）===`);
  for (const k of ['train', 'validation', 'test']) {
    const s = windyShare(split[k]);
    console.log(`${k.padEnd(11)} n=${String(split[k].length).padStart(4)}  有天气 ${s.n}  大风 ${s.windy}（${(s.share * 100).toFixed(1)}%）`);
  }

  console.log(`\n=== 基准（不接天气）===`);
  console.log(row('训练集', baseTrain.metrics));
  console.log(row('验证集', baseVal.metrics));
  console.log(row('锁箱', baseTest.metrics));

  console.log(`\n=== 验证集扫参数（仅 1 个自由度）===`);
  const cands = GRID.map(factor => {
    const p = { ...BASE, weatherOf: mkWeather(factor) };
    const v = BT.runBacktest(split.validation, null, p);
    const t = BT.runBacktest(split.test, null, p);
    return { factor, val: v, test: t };
  });
  console.log(row('基准 factor=1', baseVal.metrics));
  for (const c of cands) console.log(row(`factor=${c.factor.toFixed(2)}`, c.val.metrics));

  // 选参：验证集进球 LL 最小，且不牺牲进球首选（<=0.5pp）与比分 Top1（<=1pp）
  const eligible = cands.filter(c =>
    c.val.metrics.ttgLogLoss <= baseVal.metrics.ttgLogLoss - 1e-4 &&
    c.val.metrics.ttgTop1Hit >= baseVal.metrics.ttgTop1Hit - 0.005 &&
    c.val.metrics.scoreTop1Coverage >= baseVal.metrics.scoreTop1Coverage - 0.01
  ).sort((a, b) => a.val.metrics.ttgLogLoss - b.val.metrics.ttgLogLoss);

  const best = eligible[0] || null;
  console.log(`\n=== 结论 ===`);
  let accepted = false, reason = '';
  if (!best) {
    reason = '验证集无候选同时满足「进球 LL 改善 + 进球首选不降 0.5pp + 比分 Top1 不降 1pp」，保留天气不入模';
  } else {
    const improvedLock = best.test.metrics.ttgLogLoss <= baseTest.metrics.ttgLogLoss - 1e-4;
    const lockedScore = best.test.metrics.scoreTop1Coverage >= baseTest.metrics.scoreTop1Coverage - 0.01;
    accepted = improvedLock && lockedScore;
    reason = accepted
      ? `验证集最优 factor=${best.factor}，锁箱进球 LL ${num(baseTest.metrics.ttgLogLoss)} → ${num(best.test.metrics.ttgLogLoss)}，比分 Top1 未受损，采纳`
      : `验证集最优 factor=${best.factor}，但锁箱未同步改善（进球 LL ${num(baseTest.metrics.ttgLogLoss)} → ${num(best.test.metrics.ttgLogLoss)}，比分 Top1 ${pct(baseTest.metrics.scoreTop1Coverage)} → ${pct(best.test.metrics.scoreTop1Coverage)}），不采纳`;
  }
  console.log(`基准 → 选中：${reason}`);
  if (best) {
    console.log(`\n选中候选在锁箱上的表现：`);
    console.log(row('锁箱基准', baseTest.metrics));
    console.log(row(`锁箱 factor=${best.factor}`, best.test.metrics));
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    threshold: THRESHOLD,
    note: '降水无稳定效应；风速>=20m/s 为唯一显著信号，仅对大风比赛乘进球系数',
    split: {
      train: { n: split.train.length, ...windyShare(split.train) },
      validation: { n: split.validation.length, ...windyShare(split.validation) },
      test: { n: split.test.length, ...windyShare(split.test) },
    },
    base: { train: baseTrain.metrics, validation: baseVal.metrics, test: baseTest.metrics },
    candidates: cands.map(c => ({ factor: c.factor, validation: c.val.metrics, test: c.test.metrics })),
    accepted,
    selectedFactor: accepted && best ? best.factor : 1,
    reason,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`\n留档：${OUT}`);
}

main();
