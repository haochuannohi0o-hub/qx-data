/**
 * 大众选号密度模型（构建期拟合，参数随数据下发到小程序）
 *
 * 思路：号码开出本身是均匀随机的，但「大众怎么选号」不是均匀的 —— 生日号、连号、
 * 吉利号、跟号等会被大量人选中。官方每期公布的销售额与一/二等奖注数，
 * 正好是「有多少人选中了当期这组号码」的直接观测。
 * 用历史每期的中奖注数密度（注数 / 销售额）对当期号码组合的特征做岭回归，
 * 得到一套「这组号码预计会被多少人选中」的相对密度打分。
 *
 * 注意：该模型不预测开奖号码，也不改变任何一注的中奖概率；
 * 只用于机选时避开大众热门组合，降低中奖后与人平分奖金的概率。
 */
'use strict';

const LUCKY = [6, 8, 9, 16, 18, 28];
const LAMBDA = 5;

const round = (n, d = 4) => Number(Number(n || 0).toFixed(d));

const PATTERN_KEYS = ['birth', 'lucky', 'consec', 'repeat', 'oddDev', 'sumDev', 'maxTail', 'zoneMax', 'small12', 'maxRun'];

// 一组号码的组合特征（不含单号权重）
function patternFeatures(main, lastMain, cfg) {
  const { mainMax, mainPick } = cfg;
  const birth = main.filter((n) => n <= 31).length / mainPick;
  const lucky = main.filter((n) => LUCKY.includes(n)).length;
  let consec = 0;
  let run = 1;
  let maxRun = 1;
  for (let i = 1; i < main.length; i += 1) {
    if (main[i] - main[i - 1] === 1) {
      consec += 1;
      run += 1;
      maxRun = Math.max(maxRun, run);
    } else {
      run = 1;
    }
  }
  const repeat = lastMain ? main.filter((n) => lastMain.includes(n)).length : 0;
  const odd = main.filter((n) => n % 2 === 1).length;
  const oddDev = Math.abs(odd - mainPick / 2);
  const sum = main.reduce((a, b) => a + b, 0);
  const mu = (mainPick * (mainMax + 1)) / 2;
  const sd = Math.sqrt((mainPick * (mainMax - mainPick) * (mainMax * mainMax - 1)) / (12 * (mainMax - 1)));
  const sumDev = Math.abs(sum - mu) / sd;
  const tails = {};
  main.forEach((n) => {
    const t = n % 10;
    tails[t] = (tails[t] || 0) + 1;
  });
  const maxTail = Math.max(...Object.values(tails));
  const zones = [0, 0, 0];
  main.forEach((n) => {
    const z = n <= mainMax / 3 ? 0 : n <= (mainMax * 2) / 3 ? 1 : 2;
    zones[z] += 1;
  });
  const zoneMax = Math.max(...zones);
  const small12 = main.filter((n) => n <= 12).length;
  return [birth, lucky, consec, repeat, oddDev, sumDev, maxTail, zoneMax, small12, maxRun];
}

function comboRow(main, sub, lastMain, cfg) {
  const pat = patternFeatures(main, lastMain, cfg);
  const row = pat.slice();
  for (let n = 1; n <= cfg.mainMax; n += 1) row.push(main.includes(n) ? 1 : 0);
  for (let n = 1; n <= cfg.subMax; n += 1) row.push(sub.includes(n) ? 1 : 0);
  return row;
}

// 原始特征空间的打分（参数已去标准化）
function scoreCombo(model, main, sub, lastMain) {
  const cfg = { mainMax: model.mainMax, mainPick: model.mainPick, subMax: model.subMax, subPick: model.subPick };
  const pat = patternFeatures(main, lastMain, cfg);
  let z = model.intercept;
  PATTERN_KEYS.forEach((k, i) => {
    z += (model.pattern[k] || 0) * pat[i];
  });
  for (let n = 1; n <= model.mainMax; n += 1) {
    if (main.includes(n)) z += model.mainW[n] || 0;
  }
  for (let n = 1; n <= model.subMax; n += 1) {
    if (sub.includes(n)) z += model.subW[n] || 0;
  }
  return z;
}

function solveRidge(X, y, lambda) {
  const n = X.length;
  const dim = X[0].length;
  const ybar = y.reduce((a, b) => a + b, 0) / n;
  const A = Array.from({ length: dim }, () => new Array(dim).fill(0));
  const b = new Array(dim).fill(0);
  for (let i = 0; i < n; i += 1) {
    const xi = X[i];
    const yi = y[i] - ybar;
    for (let j = 0; j < dim; j += 1) {
      b[j] += xi[j] * yi;
      for (let k = j; k < dim; k += 1) A[j][k] += xi[j] * xi[k];
    }
  }
  for (let j = 0; j < dim; j += 1) {
    for (let k = 0; k < j; k += 1) A[j][k] = A[k][j];
    A[j][j] += lambda;
  }
  const M = A.map((row, i) => row.concat(b[i]));
  for (let i = 0; i < dim; i += 1) {
    let piv = i;
    for (let r = i + 1; r < dim; r += 1) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
    const tmp = M[i];
    M[i] = M[piv];
    M[piv] = tmp;
    const d = M[i][i] || 1e-9;
    for (let c = i; c <= dim; c += 1) M[i][c] /= d;
    for (let r = 0; r < dim; r += 1) {
      if (r === i) continue;
      const fac = M[r][i];
      if (!fac) continue;
      for (let c = i; c <= dim; c += 1) M[r][c] -= fac * M[i][c];
    }
  }
  const w = new Array(dim);
  for (let j = 0; j < dim; j += 1) w[j] = M[j][dim];
  return { w, ybar };
}

function corr(a, b) {
  const n = a.length;
  if (!n) return 0;
  const ma = a.reduce((x, y) => x + y, 0) / n;
  const mb = b.reduce((x, y) => x + y, 0) / n;
  let sa = 0;
  let sb = 0;
  let sab = 0;
  for (let i = 0; i < n; i += 1) {
    sa += (a[i] - ma) ** 2;
    sb += (b[i] - mb) ** 2;
    sab += (a[i] - ma) * (b[i] - mb);
  }
  return sab / Math.sqrt(sa * sb || 1);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCombo(cfg, rand) {
  const pick = (max, k) => {
    const pool = Array.from({ length: max }, (_, i) => i + 1);
    const out = [];
    while (out.length < k) {
      const idx = Math.floor(rand() * pool.length);
      out.push(pool.splice(idx, 1)[0]);
    }
    return out.sort((a, b) => a - b);
  };
  return { main: pick(cfg.mainMax, cfg.mainPick), sub: pick(cfg.subMax, cfg.subPick) };
}

// 从随机候选中挑大众密度最低的一组（所有组合被抽中概率相同，因此中奖概率不变）
function pickLowCrowd(model, lastMain, rand = Math.random, candidates = 400) {
  const cfg = { mainMax: model.mainMax, mainPick: model.mainPick, subMax: model.subMax, subPick: model.subPick };
  let best = null;
  for (let i = 0; i < candidates; i += 1) {
    const c = randomCombo(cfg, rand);
    const s = scoreCombo(model, c.main, c.sub, lastMain);
    if (!best || s < best.score) best = { main: c.main, sub: c.sub, score: s };
  }
  best.ratio = round(Math.exp(best.score - model.median), 3);
  best.score = round(best.score, 4);
  return best;
}

/**
 * @param draws 按期号升序
 * @param cfg { mainMax, mainPick, subMax, subPick, mainOf, subOf }
 */
function fitPopularity(draws, cfg) {
  const { mainOf, subOf } = cfg;
  const hasW2 = draws.filter((d) => Number(d.w2) > 0).length >= draws.length * 0.5;
  const rows = [];
  for (let t = 1; t < draws.length; t += 1) {
    const d = draws[t];
    const s = Number(d.s);
    const w = Number(d.w);
    const w2 = Number(d.w2 || 0);
    if (!(s > 0) || !Number.isFinite(w) || w < 0) continue;
    const winners = w + (hasW2 ? w2 : 0);
    const y = Math.log((winners + 1) / (s / 1e8));
    const main = mainOf(d).slice().sort((a, b) => a - b);
    const sub = subOf(d).slice().sort((a, b) => a - b);
    const lastMain = mainOf(draws[t - 1]);
    rows.push({ t, x: comboRow(main, sub, lastMain, cfg), y });
  }
  if (rows.length < 50) return null;

  const dim = rows[0].x.length;
  const mean = new Array(dim).fill(0);
  const std = new Array(dim).fill(0);
  rows.forEach((r) => r.x.forEach((v, j) => (mean[j] += v)));
  for (let j = 0; j < dim; j += 1) mean[j] /= rows.length;
  rows.forEach((r) => r.x.forEach((v, j) => (std[j] += (v - mean[j]) ** 2)));
  for (let j = 0; j < dim; j += 1) std[j] = Math.sqrt(std[j] / rows.length) || 1;
  const X = rows.map((r) => r.x.map((v, j) => (v - mean[j]) / std[j]));
  const y = rows.map((r) => r.y);

  // 时间外验证：前 70% 训练，后 30% 验证
  const cut = Math.floor(rows.length * 0.7);
  const evalParams = solveRidge(X.slice(0, cut), y.slice(0, cut), LAMBDA);
  const predTest = [];
  for (let i = cut; i < rows.length; i += 1) {
    let z = evalParams.ybar;
    for (let j = 0; j < dim; j += 1) z += evalParams.w[j] * X[i][j];
    predTest.push(z);
  }
  const actTest = y.slice(cut);
  const c = corr(predTest, actTest);
  const pairs = predTest.map((p, i) => ({ p, y: actTest[i] })).sort((a, b) => a.p - b.p);
  const k = Math.max(1, Math.floor(pairs.length * 0.2));
  const avgDensity = (arr) => arr.reduce((a, x) => a + Math.exp(x.y), 0) / arr.length;
  const allDensity = avgDensity(pairs);
  const lowRatio = round(avgDensity(pairs.slice(0, k)) / allDensity, 3);
  const highRatio = round(avgDensity(pairs.slice(pairs.length - k)) / allDensity, 3);

  // 全量重拟合 → 转回原始特征空间
  const full = solveRidge(X, y, LAMBDA);
  const raw = new Array(dim).fill(0);
  let intercept = full.ybar;
  for (let j = 0; j < dim; j += 1) {
    raw[j] = full.w[j] / std[j];
    intercept -= full.w[j] * mean[j] / std[j];
  }
  const pattern = {};
  PATTERN_KEYS.forEach((key, i) => {
    pattern[key] = round(raw[i], 5);
  });
  const mainW = {};
  for (let n = 1; n <= cfg.mainMax; n += 1) mainW[n] = round(raw[PATTERN_KEYS.length + n - 1], 5);
  const subW = {};
  for (let n = 1; n <= cfg.subMax; n += 1) subW[n] = round(raw[PATTERN_KEYS.length + cfg.mainMax + n - 1], 5);

  const model = {
    version: 1,
    trainedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
    source: hasW2
      ? '历史销售额与一、二等奖注数拟合（注数/销售额 = 大众选中密度）'
      : '历史销售额与一等奖注数拟合（注数/销售额 = 大众选中密度）',
    target: hasW2 ? 'log((一等奖注数+二等奖注数+1)/销售额亿)' : 'log((一等奖注数+1)/销售额亿)',
    n: rows.length,
    mainMax: cfg.mainMax,
    mainPick: cfg.mainPick,
    subMax: cfg.subMax,
    subPick: cfg.subPick,
    intercept: round(intercept, 5),
    pattern,
    mainW,
    subW,
    median: 0,
    eval: { corr: round(c, 3), lowRatio, highRatio, trainN: cut, testN: rows.length - cut }
  };
  // 随机组合得分中位数：用于把原始得分换算成「相对普通组合的重合密度」
  const rand = mulberry32(20261221);
  const sampleCfg = { mainMax: cfg.mainMax, mainPick: cfg.mainPick, subMax: cfg.subMax, subPick: cfg.subPick };
  const scores = [];
  for (let i = 0; i < 4000; i += 1) {
    const rc = randomCombo(sampleCfg, rand);
    scores.push(scoreCombo(model, rc.main, rc.sub, mainOf(draws[draws.length - 1])));
  }
  scores.sort((a, b) => a - b);
  model.median = round(scores[Math.floor(scores.length / 2)], 4);
  // 机选实际能拿到的密度：400 候选里取最低，抽 60 次取平均
  const trialRand = mulberry32(20261222);
  const lastMain = mainOf(draws[draws.length - 1]);
  let sumRatio = 0;
  for (let i = 0; i < 60; i += 1) {
    const pick = pickLowCrowd(model, lastMain, trialRand, 400);
    sumRatio += pick.ratio;
  }
  model.eval.pickRatio = round(sumRatio / 60, 3);
  return model;
}

// 从训练样本拟合出原始特征空间模型（含随机组合得分中位数），供滚动校准复用
function fitRawModel(rows, cfg, lastMain, sampleN = 1200) {
  const dim = rows[0].x.length;
  const mean = new Array(dim).fill(0);
  const std = new Array(dim).fill(0);
  rows.forEach((r) => r.x.forEach((v, j) => (mean[j] += v)));
  for (let j = 0; j < dim; j += 1) mean[j] /= rows.length;
  rows.forEach((r) => r.x.forEach((v, j) => (std[j] += (v - mean[j]) ** 2)));
  for (let j = 0; j < dim; j += 1) std[j] = Math.sqrt(std[j] / rows.length) || 1;
  const X = rows.map((r) => r.x.map((v, j) => (v - mean[j]) / std[j]));
  const y = rows.map((r) => r.y);
  const full = solveRidge(X, y, LAMBDA);
  const raw = new Array(dim).fill(0);
  let intercept = full.ybar;
  for (let j = 0; j < dim; j += 1) {
    raw[j] = full.w[j] / std[j];
    intercept -= (full.w[j] * mean[j]) / std[j];
  }
  const pattern = {};
  PATTERN_KEYS.forEach((key, i) => {
    pattern[key] = round(raw[i], 5);
  });
  const mainW = {};
  for (let n = 1; n <= cfg.mainMax; n += 1) mainW[n] = round(raw[PATTERN_KEYS.length + n - 1], 5);
  const subW = {};
  for (let n = 1; n <= cfg.subMax; n += 1) subW[n] = round(raw[PATTERN_KEYS.length + cfg.mainMax + n - 1], 5);
  const model = {
    intercept: round(intercept, 5),
    pattern,
    mainW,
    subW,
    mainMax: cfg.mainMax,
    mainPick: cfg.mainPick,
    subMax: cfg.subMax,
    subPick: cfg.subPick,
    median: 0
  };
  const rand = mulberry32(20261223);
  const sampleCfg = { mainMax: cfg.mainMax, mainPick: cfg.mainPick, subMax: cfg.subMax, subPick: cfg.subPick };
  const scores = [];
  for (let i = 0; i < sampleN; i += 1) {
    const rc = randomCombo(sampleCfg, rand);
    scores.push(scoreCombo(model, rc.main, rc.sub, lastMain));
  }
  scores.sort((a, b) => a - b);
  model.median = round(scores[Math.floor(scores.length / 2)], 4);
  return model;
}

/**
 * 开奖后校准：每期只用「该期之前」的历史重新拟合模型，预测当期开奖号码的大众重合密度，
 * 再与当期实际中奖注数密度（相对近 100 期均值）对比，检验模型是否真的能识别「少人平分」的组合。
 * 严格时间外，不用未来信息。
 */
function calibrateRolling(draws, cfg, opts = {}) {
  const { mainOf, subOf } = cfg;
  const windowN = opts.window || 30;
  const recentN = opts.recentN || 10;
  const hasW2 = draws.filter((d) => Number(d.w2) > 0).length >= draws.length * 0.5;
  const rows = [];
  for (let t = 1; t < draws.length; t += 1) {
    const d = draws[t];
    const s = Number(d.s);
    const w = Number(d.w);
    const w2 = Number(d.w2 || 0);
    if (!(s > 0) || !Number.isFinite(w) || w < 0) continue;
    const winners = w + (hasW2 ? w2 : 0);
    const density = (winners + 1) / (s / 1e8);
    const main = mainOf(d).slice().sort((a, b) => a - b);
    const sub = subOf(d).slice().sort((a, b) => a - b);
    const lastMain = mainOf(draws[t - 1]);
    rows.push({
      t,
      issue: String(d.i || ''),
      date: String(d.d || ''),
      main,
      sub,
      lastMain,
      winners,
      w,
      w2,
      sales: s,
      density,
      y: Math.log(density),
      x: comboRow(main, sub, lastMain, cfg)
    });
  }
  if (rows.length < 120) return null;
  const evalRows = rows.slice(-windowN).filter((r) => rows.indexOf(r) >= 100);
  const items = [];
  for (const row of evalRows) {
    const idx = rows.indexOf(row);
    const train = rows.slice(0, idx);
    const model = fitRawModel(train, cfg, row.lastMain);
    const score = scoreCombo(model, row.main, row.sub, row.lastMain);
    const predRatio = Math.exp(score - model.median);
    // 基准：之前最多 100 期的平均密度
    const baseRows = rows.slice(Math.max(0, idx - 100), idx);
    const baseDensity = baseRows.reduce((a, r) => a + r.density, 0) / baseRows.length;
    const actualRatio = row.density / baseDensity;
    items.push({
      issue: row.issue,
      date: row.date,
      predRatio: round(predRatio, 3),
      actualRatio: round(actualRatio, 3),
      predLow: predRatio < 1,
      actualLow: actualRatio < 1,
      consistent: predRatio < 1 === actualRatio < 1,
      w: row.w,
      w2: row.w2,
      sales: row.sales
    });
  }
  if (!items.length) return null;
  const predLog = items.map((x) => Math.log(x.predRatio));
  const actLog = items.map((x) => Math.log(x.actualRatio));
  const low = items.filter((x) => x.predLow);
  const high = items.filter((x) => !x.predLow);
  const avg = (arr) => (arr.length ? arr.reduce((a, x) => a + x.actualRatio, 0) / arr.length : null);
  const latest = items[items.length - 1];
  const recent = items
    .slice(-recentN)
    .reverse()
    .map((x) => ({
      issue: x.issue,
      date: x.date,
      predRatio: x.predRatio,
      actualRatio: x.actualRatio,
      consistent: x.consistent,
      w: x.w,
      w2: x.w2
    }));
  return {
    method: '滚动时间外校准：每期只用该期之前的历史重新拟合模型，预测当期开奖号码的大众重合密度，再与当期实际中奖注数密度对比',
    baseline: '实际密度基准 = 之前最多 100 期的平均（一/二等奖注数+1）/ 销售额',
    target: hasW2 ? '一等奖注数 + 二等奖注数' : '一等奖注数',
    n: items.length,
    corr: round(corr(predLog, actLog), 3),
    directionHit: round(items.filter((x) => x.consistent).length / items.length, 3),
    lowActualRatio: avg(low) == null ? null : round(avg(low), 3),
    highActualRatio: avg(high) == null ? null : round(avg(high), 3),
    lowN: low.length,
    highN: high.length,
    latest: {
      issue: latest.issue,
      date: latest.date,
      predRatio: latest.predRatio,
      actualRatio: latest.actualRatio,
      predLow: latest.predLow,
      actualLow: latest.actualLow,
      consistent: latest.consistent,
      w: latest.w,
      w2: latest.w2,
      sales: latest.sales
    },
    recent
  };
}

module.exports = { fitPopularity, scoreCombo, pickLowCrowd, patternFeatures, PATTERN_KEYS, calibrateRolling };
