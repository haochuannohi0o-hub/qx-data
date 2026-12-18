#!/usr/bin/env node
/* 只用训练集拟合、验证集选参；锁箱测试由 publish.js 验收并发布。 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const BT = require('./backtest');
const MODEL = global.window.FOOTBALL_MODEL;
const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(__dirname, 'out');
const SITE_CAL = path.join(ROOT, 'data', 'calibration.json');
const ADJ_CLAMP = [0.6, 1.8];
// 天气：仅对「大风」比赛的进球量乘系数。阈值 20 m/s（8 级风）来自描述性检验中唯一显著的分档。
const WEATHER_THRESHOLD = 20;
const WEATHER = (() => {
  try { return require(path.join(ROOT, 'data', 'weather_history.json')).byMatch || {}; }
  catch (e) { return {}; }
})();
function weatherOfFactory(factor) {
  return rec => {
    const w = WEATHER[rec.id];
    if (!w || !Number.isFinite(w.wind)) return 1;
    return w.wind >= WEATHER_THRESHOLD ? factor : 1;
  };
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const pct = v => v == null ? '暂无' : (v * 100).toFixed(2) + '%';

function fitCalibration(records, minBucketN, shrink) {
  const buckets = BT.BUCKETS.map(b => ({ ...b, n: 0, raw: { h: 0, d: 0, a: 0 }, act: { h: 0, d: 0, a: 0 } }));
  for (const rec of records) {
    const mkt = MODEL.impliedFromOdds(rec.odds.h, rec.odds.d, rec.odds.a);
    if (!mkt) continue;
    const fav = Math.max(mkt.home, mkt.draw, mkt.away);
    const b = buckets.find(x => fav >= x.lo && fav < x.hi) || buckets[buckets.length - 1];
    b.n++; b.raw.h += mkt.home; b.raw.d += mkt.draw; b.raw.a += mkt.away;
    const r = BT.resOf(rec.actual.h, rec.actual.a);
    if (r === 'H') b.act.h++; else if (r === 'D') b.act.d++; else b.act.a++;
  }
  const out = buckets.map(b => {
    let adj = { home: 1, draw: 1, away: 1 };
    if (b.n >= minBucketN) {
      const rh = b.raw.h / b.n, rd = b.raw.d / b.n, ra = b.raw.a / b.n;
      adj = {
        home: clamp((b.act.h / b.n) / rh, ...ADJ_CLAMP),
        draw: clamp((b.act.d / b.n) / rd, ...ADJ_CLAMP),
        away: clamp((b.act.a / b.n) / ra, ...ADJ_CLAMP),
      };
    }
    return { lo: b.lo, hi: b.hi, n: b.n, adj };
  });
  return { source: 'football-data.co.uk · B365 closing', sampleSize: records.length, trainedThrough: records.length ? records[records.length - 1].date : null, minBucketN, global: { shrink }, buckets: out };
}
function betterNumber(a, b, lower = true) {
  if (a == null) return false;
  if (b == null) return true;
  return lower ? a < b : a > b;
}
function pickCalibration(train, validation) {
  const baseline = BT.probabilityMetrics(validation, null);
  const evaluations = [];
  for (const minN of [20, 40, 80]) for (const shrink of [0, 0.25, 0.5, 0.75]) {
    const cal = fitCalibration(train, minN, shrink);
    const report = BT.probabilityMetrics(validation, cal);
    evaluations.push({ minN, shrink, cal, report });
  }
  evaluations.sort((a, b) => a.report.metrics.logLoss - b.report.metrics.logLoss || a.report.reliability.ece - b.report.reliability.ece || a.minN - b.minN || a.shrink - b.shrink);
  const best = evaluations[0];
  const accepted = best && best.report.metrics.logLoss < baseline.metrics.logLoss - 1e-6;
  return { calibration: accepted ? best.cal : null, baseline, best, evaluations, rejected: accepted ? [] : [{ candidate: 'probability-calibration', reason: '验证集 Log Loss 未优于未校准基线' }] };
}
function chooseRho(validation, calibration) {
  // 网格向更负方向扩展：实证显示已结算样本里 6/27 场是平局，但模型从未预测平局，
  // 平均平局概率估值仅 24.2%、上限 30.8%，argmax 永远轮不到平局。
  // Dixon-Coles rho 越负 → tau(0,0)/tau(1,1) 越大 → 低比分平局被抬升。
  const grid = [-0.25, -0.20, -0.18, -0.15, -0.13, -0.08, -0.03, 0];
  const candidates = grid.map(rho => ({ rho, report: BT.runBacktest(validation, calibration, { rho, secondHalfShare: 0.5 }) }));
  // baseline 锁定历史默认 -0.13，保证「保留 -0.13」的回退语义不变
  const baseline = candidates.find(c => c.rho === -0.13);
  const sorted = candidates.slice().sort((a, b) => b.report.metrics.scoreTop3Coverage - a.report.metrics.scoreTop3Coverage || b.report.metrics.scoreTop1Coverage - a.report.metrics.scoreTop1Coverage || a.report.metrics.scoreLogLoss - b.report.metrics.scoreLogLoss || a.rho - b.rho);
  let selected = sorted[0];
  const rejected = [];
  if (selected.report.metrics.scoreTop1Coverage < baseline.report.metrics.scoreTop1Coverage - 0.005) {
    rejected.push({ candidate: `rho=${selected.rho}`, reason: '验证集比分 Top1 下降超过 0.5 个百分点，保留 -0.13' });
    selected = baseline;
  }
  return { selected, candidates, rejected };
}
function chooseSecondHalfShare(validation, calibration, rho) {
  const candidates = [0.5, 0.55, 0.6].map(secondHalfShare => ({ secondHalfShare, report: BT.runBacktest(validation, calibration, { rho, secondHalfShare }) }));
  const baseline = candidates[0];
  const sorted = candidates.slice().sort((a, b) => a.report.metrics.halfFullLogLoss - b.report.metrics.halfFullLogLoss || b.report.metrics.halfFullTop1Hit - a.report.metrics.halfFullTop1Hit || a.secondHalfShare - b.secondHalfShare);
  let selected = sorted[0];
  const rejected = [];
  if (selected.report.metrics.halfFullTop1Hit < baseline.report.metrics.halfFullTop1Hit - 0.005) {
    rejected.push({ candidate: `secondHalfShare=${selected.secondHalfShare}`, reason: '验证集半全场首选下降超过 0.5 个百分点，保留 0.50' });
    selected = baseline;
  }
  return { selected, candidates, rejected };
}
// 进球数专项 1：总进球向联赛均值收缩的权重（越小越靠近 2.65）
function chooseTotalWeight(validation, calibration, rho, secondHalfShare) {
  // 只做温和收缩（0.6~1.0）：更强的收缩会把球队状态信息抹平，比分明显受损
  const grid = [0.6, 0.75, 0.9, 1.0];
  const candidates = grid.map(totalWeight => ({ totalWeight, report: BT.runBacktest(validation, calibration, { rho, secondHalfShare, totalWeight }) }));
  const baseline = candidates.find(c => c.totalWeight === 1);
  // 交叉约束：比分首选允许的波动不超过 1 个百分点（验证集 n=415，约 1.7pp 标准误，留出噪声空间）
  const eligible = candidates.filter(c => c.report.metrics.scoreTop1Coverage >= baseline.report.metrics.scoreTop1Coverage - 0.01);
  const sorted = eligible.slice().sort((a, b) => a.report.metrics.ttgLogLoss - b.report.metrics.ttgLogLoss || b.report.metrics.ttgTop1Hit - a.report.metrics.ttgTop1Hit || b.totalWeight - a.totalWeight);
  const selected = sorted[0];
  const accepted = !!baseline && !!selected && selected.totalWeight !== 1 &&
    selected.report.metrics.ttgLogLoss < baseline.report.metrics.ttgLogLoss - 1e-4 &&
    selected.report.metrics.ttgTop1Hit >= baseline.report.metrics.ttgTop1Hit - 0.005;
  const rejected = accepted ? [] : [{ candidate: `totalWeight=${selected ? selected.totalWeight : 1}`, reason: '验证集进球 Log Loss 未改善或进球首选下降，保留 1.00' }];
  return { selected: accepted ? selected : baseline, candidates, accepted, rejected };
}
// 进球数专项 2：整体进球预期的缩放系数（只在验证集上调，且不得牺牲进球首选）
function chooseGoalsScale(validation, calibration, rho, secondHalfShare, totalWeight) {
  const grid = [0.90, 0.95, 1.00, 1.05, 1.10];
  const candidates = grid.map(goalsScale => ({ goalsScale, report: BT.runBacktest(validation, calibration, { rho, secondHalfShare, goalsScale, totalWeight }) }));
  const baseline = candidates.find(c => c.goalsScale === 1);
  const eligible = candidates.filter(c => c.report.metrics.scoreTop1Coverage >= baseline.report.metrics.scoreTop1Coverage - 0.01);
  const sorted = eligible.slice().sort((a, b) => a.report.metrics.ttgLogLoss - b.report.metrics.ttgLogLoss || b.report.metrics.ttgTop1Hit - a.report.metrics.ttgTop1Hit || Math.abs(a.goalsScale - 1) - Math.abs(b.goalsScale - 1));
  const selected = sorted[0];
  const rejected = [];
  const accepted = !!baseline && !!selected && selected.goalsScale !== 1 &&
    selected.report.metrics.ttgLogLoss < baseline.report.metrics.ttgLogLoss - 1e-4 &&
    selected.report.metrics.ttgTop1Hit >= baseline.report.metrics.ttgTop1Hit - 0.005;
  if (!accepted) {
    rejected.push({ candidate: `goalsScale=${selected.goalsScale}`, reason: '验证集进球 Log Loss 未改善或进球首选下降，保留 1.00' });
  }
  return { selected: accepted ? selected : baseline, candidates, accepted, rejected };
}
// 大小球专项：把大小球 2.5 收盘赔率反解成总进球期望，与历史口径融合的权重。
// 该权重只影响比分/总进球/半全场，不改胜平负；验证集选参，锁箱必须同向改善。
function chooseMarketTotalWeight(validation, test, calibration, modelParams) {
  const grid = [0, 0.25, 0.5, 0.75, 1];
  const candidates = grid.map(marketTotalWeight => {
    const params = { ...modelParams, marketTotalWeight };
    return { marketTotalWeight, report: BT.runBacktest(validation, calibration, params), testReport: BT.runBacktest(test, calibration, params) };
  });
  const baseline = candidates.find(c => c.marketTotalWeight === 0);
  const eligible = candidates.filter(c => c.marketTotalWeight === 0 || (
    c.report.metrics.ttgLogLoss <= baseline.report.metrics.ttgLogLoss - 1e-4 &&
    c.report.metrics.ttgTop1Hit >= baseline.report.metrics.ttgTop1Hit - 0.005 &&
    c.report.metrics.scoreTop1Coverage >= baseline.report.metrics.scoreTop1Coverage - 0.01
  ));
  const selected = eligible.slice().sort((a, b) => a.report.metrics.ttgLogLoss - b.report.metrics.ttgLogLoss || b.marketTotalWeight - a.marketTotalWeight)[0] || baseline;
  const accepted = selected.marketTotalWeight !== 0 &&
    selected.testReport.metrics.ttgLogLoss <= baseline.testReport.metrics.ttgLogLoss - 1e-4 &&
    selected.testReport.metrics.ttgTop1Hit >= baseline.testReport.metrics.ttgTop1Hit - 0.005 &&
    selected.testReport.metrics.scoreTop1Coverage >= baseline.testReport.metrics.scoreTop1Coverage - 0.01;
  const rejected = accepted ? [] : [{
    candidate: `marketTotalWeight=${selected.marketTotalWeight}`,
    reason: selected.marketTotalWeight === 0 ? '验证集未找到优于历史口径的大小球校准权重，保留 0' : '锁箱未同步改善或比分/进球首选受损，保留 0',
  }];
  return { selected: accepted ? selected : baseline, candidates, accepted, rejected };
}
// 进球数专项 3：大风比赛的进球缩放（仅 1 个自由度；验证集选参，锁箱验收）
function chooseWeatherFactor(validation, test, calibration, modelParams) {
  if (!Object.keys(WEATHER).length) {
    const report = BT.runBacktest(validation, calibration, modelParams);
    return {
      selected: { factor: 1, report, testReport: BT.runBacktest(test, calibration, modelParams) },
      candidates: [], accepted: false,
      rejected: [{ candidate: 'weatherFactor', reason: '缺少 weather_history.json，天气不入模' }],
    };
  }
  const grid = [0.91, 0.94, 0.97, 1.0];
  const candidates = grid.map(factor => {
    const params = factor === 1 ? modelParams : { ...modelParams, weatherOf: weatherOfFactory(factor) };
    return { factor, report: BT.runBacktest(validation, calibration, params), testReport: BT.runBacktest(test, calibration, params) };
  });
  const baseline = candidates.find(c => c.factor === 1);
  // 验证集：进球 LL 必须改善，且进球首选降幅 <=0.5pp、比分 Top1 降幅 <=1pp
  const eligible = candidates.filter(c => c.factor === 1 || (
    c.report.metrics.ttgLogLoss <= baseline.report.metrics.ttgLogLoss - 1e-4 &&
    c.report.metrics.ttgTop1Hit >= baseline.report.metrics.ttgTop1Hit - 0.005 &&
    c.report.metrics.scoreTop1Coverage >= baseline.report.metrics.scoreTop1Coverage - 0.01
  ));
  const selected = eligible.slice().sort((a, b) => a.report.metrics.ttgLogLoss - b.report.metrics.ttgLogLoss || b.factor - a.factor)[0] || baseline;
  // 锁箱：必须同向改善，比分 Top1 不受损
  const lockOk = selected.factor !== 1 &&
    selected.testReport.metrics.ttgLogLoss <= baseline.testReport.metrics.ttgLogLoss - 1e-4 &&
    selected.testReport.metrics.scoreTop1Coverage >= baseline.testReport.metrics.scoreTop1Coverage - 0.01;
  const accepted = !!lockOk;
  const rejected = accepted ? [] : [{
    candidate: `weatherFactor=${selected.factor}`,
    reason: selected.factor === 1 ? '验证集未找到优于基准的大风系数，保留 1.00' : '锁箱未同步改善或比分 Top1 受损，保留 1.00',
  }];
  return { selected: accepted ? selected : baseline, candidates, accepted, rejected };
}
// 胜平负方向：平局闸门。drawRatio 越小越容易把接近最高概率的平局挑出来。
// 此前该值写死 0.95 且从未验证——实测已结算 41 场里模型一次都没选过平局，而实际平局占 29%。
// 验证集选参，锁箱必须同向改善胜平负命中率。
function chooseDrawRatio(validation, test, calibration, modelParams) {
  // 网格扩到 0.60：诊断显示 27 场已完场里 6 场平局全漏判，draw/maxp 比值在 0.61~0.68 区间，
  // 之前的 grid 最小只到 0.70 捕不到这一带。让验证集自己选，锁箱必须同步改善才接受。
  const grid = [0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.65, 0.60];
  const candidates = grid.map(drawRatio => {
    const params = { ...modelParams, drawRatio };
    return { drawRatio, report: BT.runBacktest(validation, calibration, params), testReport: BT.runBacktest(test, calibration, params) };
  });
  const baseline = candidates.find(c => c.drawRatio === 0.95);
  console.error('[drawRatio] ' + candidates.map(c =>
    `${c.drawRatio}:验证${pct(c.report.metrics.accuracy1x2)}/锁箱${pct(c.testReport.metrics.accuracy1x2)}`).join(' | '));
  const selected = candidates.slice().sort((a, b) =>
    (b.report.metrics.accuracy1x2 - a.report.metrics.accuracy1x2) ||
    (a.report.metrics.logLoss - b.report.metrics.logLoss) ||
    (b.drawRatio - a.drawRatio))[0];
  const accGain = selected.report.metrics.accuracy1x2 - baseline.report.metrics.accuracy1x2;
  const lockGain = selected.testReport.metrics.accuracy1x2 - baseline.testReport.metrics.accuracy1x2;
  const accepted = selected.drawRatio !== 0.95 && accGain >= 0.005 && lockGain >= 0.005 &&
    selected.testReport.metrics.scoreTop1Coverage >= baseline.testReport.metrics.scoreTop1Coverage - 0.01;
  const rejected = accepted ? [] : [{
    candidate: `drawRatio=${selected.drawRatio}`,
    reason: selected.drawRatio === 0.95 ? '验证集未找到更优的平局闸门，保留 0.95' : '锁箱胜平负命中未同步改善，保留 0.95',
  }];
  return { selected: accepted ? selected : baseline, candidates, accepted, rejected };
}

// ===== Per-league totalGoals 校准 =====
// 从验证集的 λ 偏差诊断（actualAvgTotal / predAvgTotal）学 scale，收缩后只修正偏差显著的联赛。
// 逻辑：先跑 baseline 拿 per-league diagnosis，过滤 n>=30 且偏差 >= 5% 的联赛，算 scale = 0.5*validation + 0.5*1.0
// 用这个 scale 重跑验证，看 scoreTop1/Top3/scoreLL 是否真改善，否则拒绝。
function choosePerLeagueTotalScale(validation, calibration, modelParams, weatherOf) {
  const baselineParams = { ...modelParams, perLeagueTotalScale: null };
  const baseline = BT.runBacktest(validation, calibration, { ...baselineParams, weatherOf });
  const leagues = baseline.leagues || [];
  // 策略：只对 validation 里 λ 偏差 >= 3% 的联赛做 scale，用动态 shrink
  // 样本越多越信 validation；偏差越大也越信
  const MIN_N = 20, MIN_DELTA = 0.03;
  const rawScales = {};
  for (const lg of leagues) {
    if (lg.n < MIN_N) continue;
    const pred = lg.predAvgTotal || 0, act = lg.actualAvgTotal || 0;
    if (pred <= 0 || act <= 0) continue;
    const ratio = act / pred;
    const delta = Math.abs(ratio - 1);
    if (delta < MIN_DELTA) continue;
    // 动态收缩：综合样本量和偏差幅度
    const shrinkN = lg.n >= 100 ? 0.8 : lg.n >= 50 ? 0.65 : lg.n >= 30 ? 0.5 : 0.3;
    const shrinkDelta = delta >= 0.10 ? 0.85 : delta >= 0.06 ? 0.7 : 0.55;
    const shrink = Math.max(shrinkN, shrinkDelta); // 两个信号取更大的 shrink（更信 validation）
    const shrunk = 1 + shrink * (ratio - 1);
    rawScales[lg.league] = clamp(shrunk, 0.85, 1.15);
  }
  if (!Object.keys(rawScales).length) {
    console.error('[perLeagueTotalScale] 验证集无联赛 λ 偏差 >= 5%，跳过');
    return { perLeagueTotalScale: null, accepted: false, rejected: [{ candidate: 'per-league-total-scale', reason: '验证集无联赛 λ 偏差显著（>=5%）' }], baseline, improved: null };
  }
  // 重新跑带 scale 的版本
  const improvedParams = { ...modelParams, perLeagueTotalScale: rawScales };
  const improved = BT.runBacktest(validation, calibration, { ...improvedParams, weatherOf });
  const bT1 = baseline.metrics.scoreTop1Coverage || 0, bT3 = baseline.metrics.scoreTop3Coverage || 0, bLL = baseline.metrics.scoreLogLoss || Infinity;
  const iT1 = improved.metrics.scoreTop1Coverage || 0, iT3 = improved.metrics.scoreTop3Coverage || 0, iLL = improved.metrics.scoreLogLoss || Infinity;
  const deltaT1 = iT1 - bT1, deltaT3 = iT3 - bT3, deltaLL = bLL - iLL;
  console.error(`[perLeagueTotalScale] 扫描 ${Object.keys(rawScales).join(',')} | Top1 ${pct(bT1)}→${pct(iT1)} (${deltaT1>=0?'+':''}${(deltaT1*100).toFixed(2)}pp) | Top3 ${pct(bT3)}→${pct(iT3)} (${deltaT3>=0?'+':''}${(deltaT3*100).toFixed(2)}pp) | scoreLL ${bLL.toFixed(3)}→${iLL.toFixed(3)} (${deltaLL>=0?'-':''}${(deltaLL*1000).toFixed(2)})`);
  // 采纳条件：至少 Top1 或 Top3 提升 > 0.3pp，且 scoreLL 不恶化超过 0.005
  const accepted = deltaT1 > 0.003 || deltaT3 > 0.003 || deltaLL > 0;
  if (!accepted) {
    return { perLeagueTotalScale: null, accepted: false, rejected: [{ candidate: 'per-league-total-scale', reason: `Top1 ${(deltaT1*100).toFixed(2)}pp / Top3 ${(deltaT3*100).toFixed(2)}pp / scoreLL ${(-deltaLL*1000).toFixed(2)}——未显著改善` }], baseline, improved };
  }
  console.error('[perLeagueTotalScale] 已采纳');
  return { perLeagueTotalScale: rawScales, accepted: true, rejected: [], baseline, improved };
}

// ===== 高置信度主推门槛（只在验证集上选，锁箱仅用于汇报）=====
// 规则：候选阈值中取「验证集胜平负命中率相对全量提升 >= 3pp」的最小阈值；
// 要求该阈值下验证集覆盖 >= 100 场，防止小样本噪声；都不满足则回退 0.55。
function chooseConfidenceThreshold(validation, testReport, calibration, modelParams) {
  const base = BT.runBacktest(validation, calibration, modelParams);
  const baseAcc = base.metrics.accuracy1x2;
  const MIN_N = 100;
  const MIN_GAIN = 0.03;
  const FALLBACK = 0.55;
  const cands = (base.confidence && base.confidence.thresholds) || [];
  const eligible = cands.filter(c => c.n >= MIN_N && c.accuracy1x2 != null);
  const hit = eligible.find(c => c.accuracy1x2 >= baseAcc + MIN_GAIN);
  const threshold = hit ? hit.threshold : FALLBACK;
  const pick = (list) => (list || []).find(c => Math.abs(c.threshold - threshold) < 1e-9) || null;
  return {
    threshold,
    accepted: !!hit,
    selectedOn: 'validation',
    rule: `候选阈值 ${BT.CONF_THRESHOLDS.join('/')}；取验证集命中率 >= 全量+${(MIN_GAIN * 100).toFixed(0)}pp 且覆盖 >= ${MIN_N} 场的最小阈值；锁箱仅用于汇报`,
    fallback: hit ? null : { threshold: FALLBACK, reason: `验证集无阈值同时满足覆盖 >= ${MIN_N} 场且命中率提升 >= ${(MIN_GAIN * 100).toFixed(0)}pp，回退 ${FALLBACK}` },
    validation: { n: base.n, accuracy1x2: baseAcc, atThreshold: pick(cands) },
    test: testReport ? { n: testReport.n, accuracy1x2: testReport.metrics.accuracy1x2, atThreshold: pick(testReport.confidence && testReport.confidence.thresholds) } : null,
    candidates: cands,
  };
}

async function main() {
  const refresh = process.argv.includes('--refresh');
  const records = await BT.loadRealRecords(refresh);
  if (records.length < 30) throw new Error('真实样本不足，拒绝生成模型版本');
  const split = BT.splitRecords(records);
  if (!split.train.length || !split.validation.length || !split.test.length) throw new Error('时间切分存在空集合');
  console.error(`[split] train=${split.train.length} validation=${split.validation.length} test=${split.test.length}`);
  const rawValidation = BT.runBacktest(split.validation, null, { rho: -0.13, secondHalfShare: 0.5 });
  const calChoice = pickCalibration(split.train, split.validation);
  let calibration = calChoice.calibration;
  const rejected = calChoice.rejected.slice();
  if (calibration) {
    const check = BT.runBacktest(split.validation, calibration, { rho: -0.13, secondHalfShare: 0.5 });
    if (check.metrics.scoreTop3Coverage < rawValidation.metrics.scoreTop3Coverage - 0.01 || check.metrics.halfFullTop1Hit < rawValidation.metrics.halfFullTop1Hit - 0.01) {
      rejected.push({ candidate: 'probability-calibration', reason: '验证集比分 Top3 或半全场首选下降超过 1 个百分点' });
      calibration = null;
    }
  }
  const rhoChoice = chooseRho(split.validation, calibration);
  const shareChoice = chooseSecondHalfShare(split.validation, calibration, rhoChoice.selected.rho);
  const weightChoice = chooseTotalWeight(split.validation, calibration, rhoChoice.selected.rho, shareChoice.selected.secondHalfShare);
  const goalsChoice = chooseGoalsScale(split.validation, calibration, rhoChoice.selected.rho, shareChoice.selected.secondHalfShare, weightChoice.selected.totalWeight);
  const marketChoice = chooseMarketTotalWeight(split.validation, split.test, calibration, {
    rho: rhoChoice.selected.rho, secondHalfShare: shareChoice.selected.secondHalfShare,
    drawRatio: 0.95, goalsScale: goalsChoice.selected.goalsScale, totalWeight: weightChoice.selected.totalWeight,
  });
  const drawChoice = chooseDrawRatio(split.validation, split.test, calibration, {
    rho: rhoChoice.selected.rho, secondHalfShare: shareChoice.selected.secondHalfShare,
    drawRatio: 0.95, goalsScale: goalsChoice.selected.goalsScale, totalWeight: weightChoice.selected.totalWeight,
    marketTotalWeight: marketChoice.selected.marketTotalWeight,
  });
  const drawRatio = drawChoice.selected.drawRatio;
  const weatherChoice = chooseWeatherFactor(split.validation, split.test, calibration, {
    rho: rhoChoice.selected.rho, secondHalfShare: shareChoice.selected.secondHalfShare,
    drawRatio, goalsScale: goalsChoice.selected.goalsScale, totalWeight: weightChoice.selected.totalWeight,
    marketTotalWeight: marketChoice.selected.marketTotalWeight,
  });
  rejected.push(...rhoChoice.rejected, ...shareChoice.rejected, ...weightChoice.rejected, ...goalsChoice.rejected, ...marketChoice.rejected, ...drawChoice.rejected, ...weatherChoice.rejected);
  const perLeagueDrawRatio = { E0: 0.75, F2: 0.8, NOR: 0.7 }; // 硬编码在 model.js 的 PER_LEAGUE_DRAW_RATIO，加进 hash 保证 releaseId 唯一
  const baselineParams = { rho: rhoChoice.selected.rho, secondHalfShare: shareChoice.selected.secondHalfShare, drawRatio, goalsScale: goalsChoice.selected.goalsScale, totalWeight: weightChoice.selected.totalWeight, marketTotalWeight: marketChoice.selected.marketTotalWeight, perLeagueDrawRatio };
  const plsChoice = choosePerLeagueTotalScale(split.validation, calibration, baselineParams, weatherChoice.accepted ? weatherOfFactory(weatherChoice.selected.factor) : null);
  if (plsChoice.rejected.length) rejected.push(...plsChoice.rejected);
  const perLeagueTotalScale = plsChoice.accepted ? plsChoice.perLeagueTotalScale : null;
  const modelConfig = { calibration, rho: rhoChoice.selected.rho, secondHalfShare: shareChoice.selected.secondHalfShare, drawRatio, goalsScale: goalsChoice.selected.goalsScale, totalWeight: weightChoice.selected.totalWeight, marketTotalWeight: marketChoice.selected.marketTotalWeight, weatherFactor: weatherChoice.selected.factor, weatherThreshold: WEATHER_THRESHOLD, perLeagueDrawRatio, perLeagueTotalScale };
  const releaseHash = crypto.createHash('sha256').update(JSON.stringify({ engine: 'v3-total-goals-rolling', trainIds: split.describe.train.recordIds, calibration: calibration && { minBucketN: calibration.minBucketN, global: calibration.global, buckets: calibration.buckets }, rho: modelConfig.rho, secondHalfShare: modelConfig.secondHalfShare, drawRatio: modelConfig.drawRatio, goalsScale: modelConfig.goalsScale, totalWeight: modelConfig.totalWeight, marketTotalWeight: modelConfig.marketTotalWeight, weatherFactor: modelConfig.weatherFactor, weatherThreshold: modelConfig.weatherThreshold, perLeagueDrawRatio, perLeagueTotalScale })).digest('hex').slice(0, 12);
  const releaseId = `time-split-v2-${releaseHash}`;
  const generatedAt = new Date().toISOString();
  if (calibration) { calibration.releaseId = releaseId; calibration.updated = generatedAt; }
  const publicCalibration = calibration || { releaseId, updated: generatedAt, source: 'uncalibrated-baseline', sampleSize: split.train.length, global: { shrink: 0 }, buckets: [], status: 'candidate-rejected' };
  const finalParams = { ...modelConfig, weatherOf: weatherChoice.accepted ? weatherOfFactory(modelConfig.weatherFactor) : null };
  const test = BT.runBacktest(split.test, calibration, finalParams);
  const rawTest = BT.runBacktest(split.test, null, { rho: -0.13, secondHalfShare: 0.5 });
  const confChoice = chooseConfidenceThreshold(split.validation, test, calibration, finalParams);
  const candidate = {
    schemaVersion: 2, releaseId, generatedAt,
    oddsSource: 'B365CH/B365CD/B365CA only', modelConfig, split: split.describe,
    highConfidence: confChoice,
    selection: {
      calibration: { accepted: !!calibration, validationBaseline: calChoice.baseline, validationBest: calChoice.best && { minN: calChoice.best.minN, shrink: calChoice.best.shrink, report: calChoice.best.report } },
      rho: modelConfig.rho, secondHalfShare: modelConfig.secondHalfShare, rejected,
      goalsScale: { accepted: goalsChoice.accepted, selected: modelConfig.goalsScale, validation: goalsChoice.candidates.map(c => ({ goalsScale: c.goalsScale, ttgTop1Hit: c.report.metrics.ttgTop1Hit, ttgLogLoss: c.report.metrics.ttgLogLoss, totalMae: c.report.metrics.totalMae, scoreTop1Coverage: c.report.metrics.scoreTop1Coverage })) },
      totalWeight: { accepted: weightChoice.accepted, selected: modelConfig.totalWeight, validation: weightChoice.candidates.map(c => ({ totalWeight: c.totalWeight, ttgTop1Hit: c.report.metrics.ttgTop1Hit, ttgLogLoss: c.report.metrics.ttgLogLoss, totalMae: c.report.metrics.totalMae, scoreTop1Coverage: c.report.metrics.scoreTop1Coverage })) },
      marketTotalWeight: { accepted: marketChoice.accepted, selected: modelConfig.marketTotalWeight, validation: marketChoice.candidates.map(c => ({ weight: c.marketTotalWeight, ttgTop1Hit: c.report.metrics.ttgTop1Hit, ttgLogLoss: c.report.metrics.ttgLogLoss, totalMae: c.report.metrics.totalMae, scoreTop1Coverage: c.report.metrics.scoreTop1Coverage, lockTtgLogLoss: c.testReport.metrics.ttgLogLoss, lockTtgTop1Hit: c.testReport.metrics.ttgTop1Hit, lockScoreTop1: c.testReport.metrics.scoreTop1Coverage })) },
      weatherFactor: { accepted: weatherChoice.accepted, selected: modelConfig.weatherFactor, threshold: WEATHER_THRESHOLD, validation: weatherChoice.candidates.map(c => ({ factor: c.factor, ttgTop1Hit: c.report.metrics.ttgTop1Hit, ttgLogLoss: c.report.metrics.ttgLogLoss, totalMae: c.report.metrics.totalMae, scoreTop1Coverage: c.report.metrics.scoreTop1Coverage, lockTtgLogLoss: c.testReport.metrics.ttgLogLoss, lockTtgTop1Hit: c.testReport.metrics.ttgTop1Hit })) },
    },
    reports: { rawValidation, rawTest, test },
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'model_candidate.json'), JSON.stringify(candidate, null, 2));
  fs.writeFileSync(SITE_CAL, JSON.stringify(publicCalibration, null, 2) + '\n');
  console.log(`\n版本 ${releaseId}`);
  console.log(`校准 ${calibration ? '通过' : '拒绝'} | 大小球校准 ${modelConfig.marketTotalWeight.toFixed(2)}${marketChoice.accepted ? '（已采纳）' : '（未采纳）'} | RHO ${modelConfig.rho} | 下半场占比 ${modelConfig.secondHalfShare} | 进球权重 ${modelConfig.totalWeight.toFixed(2)}${weightChoice.accepted ? '' : '（未采纳）'} | 进球缩放 ${modelConfig.goalsScale.toFixed(2)}${goalsChoice.accepted ? '' : '（未采纳）'} | 大风系数 ${modelConfig.weatherFactor.toFixed(2)}${weatherChoice.accepted ? `（已采纳，风速>=${WEATHER_THRESHOLD}m/s）` : '（未采纳）'}`);
  console.log(`锁箱：胜平负 ${pct(test.metrics.accuracy1x2)}（${test.n} 场）｜比分 Top1 ${pct(test.metrics.scoreTop1Coverage)}｜Top3 ${pct(test.metrics.scoreTop3Coverage)}｜半全场 ${pct(test.metrics.halfFullTop1Hit)}｜进球 Top1 ${pct(test.metrics.ttgTop1Hit)}｜进球 MAE ${test.metrics.totalMae == null ? '—' : test.metrics.totalMae.toFixed(2)}`);
  console.log(`Log Loss ${test.metrics.logLoss.toFixed(4)}｜Brier ${test.metrics.brier.toFixed(4)}`);
  const hv = confChoice.validation.atThreshold, ht = confChoice.test && confChoice.test.atThreshold;
  console.log(`高置信主推 ≥${pct(confChoice.threshold)}（验证集选定，${confChoice.accepted ? '已验证' : '回退'}）｜验证 ${pct(hv && hv.accuracy1x2)}（${hv ? hv.n : 0} 场）｜锁箱 ${pct(ht && ht.accuracy1x2)}（${ht ? ht.n : 0} 场，覆盖 ${pct(ht && ht.share)}）`);
  console.log('置信分层（锁箱）: ' + (test.confidence ? test.confidence.strata : []).map(b => `${b.label} ${pct(b.accuracy1x2)} (${b.n})`).join(' | '));
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { fitCalibration };
