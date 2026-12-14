/**
 * 彩票号码出现概率模型（构建期训练，不进入小程序包）
 *
 * 模型：逻辑回归（L2 正则），预测「某个号码在下一期是否出现」。
 * 特征（每个号码逐期计算，只用当期之前的数据，避免未来信息泄漏）：
 *   1 近 10 期出现率
 *   2 近 30 期出现率
 *   3 近 100 期出现率
 *   4 当前遗漏 / 期望遗漏（截断到 3）
 *   5 全历史出现率
 *   6 号码位置（n / max，用于捕捉是否存在号码偏好）
 *   7 上期是否出现
 *   8 近 20 期相对热度（该号近 20 期次数 / 全池均值）
 *
 * 评估：滚动重训（每 RETRAIN 期用最近 TRAIN_WINDOW 期重训一次），
 * 与随机基线比较平均命中数、命中≥3 比例、Brier 分数。
 * 结论如实写入数据，页面直接展示，不做夸大。
 */

const RETRAIN = 25;
const TRAIN_WINDOW = 300;
const EPOCHS = 200;
const LR = 0.12;
const L2 = 0.001;

const FEATURE_NAMES = [
  '近10期出现率',
  '近30期出现率',
  '近100期出现率',
  '遗漏/期望遗漏',
  '全历史出现率',
  '号码位置',
  '上期是否出现',
  '近20期相对热度'
];

const round = (n, d = 4) => Number(Number(n || 0).toFixed(d));

// 计算某期、某号码的特征向量（使用 draws[0..t-1]）
function featurize(draws, t, n, max, pick, gap) {
  const near = (k) => {
    const from = Math.max(0, t - k);
    let c = 0;
    for (let i = from; i < t; i += 1) if (draws[i].set.has(n)) c += 1;
    return t - from > 0 ? c / (t - from) : pick / max;
  };
  const allRate = t > 0 ? draws.slice(0, t).reduce((a, d) => a + (d.set.has(n) ? 1 : 0), 0) / t : pick / max;
  const expGap = t > 0 ? (t * max) / Math.max(t * pick, 1) : 1;
  let relHeat = 1;
  if (t >= 20) {
    let sum = 0;
    let self = 0;
    for (let i = t - 20; i < t; i += 1) {
      sum += draws[i].main.length;
      if (draws[i].set.has(n)) self += 1;
    }
    const avg = sum / 20 / max;
    relHeat = avg > 0 ? self / 20 / avg : 1;
  }
  return [
    near(10),
    near(30),
    near(100),
    Math.min(gap[n] / Math.max(expGap, 1), 3),
    allRate,
    n / max,
    t > 0 && draws[t - 1].set.has(n) ? 1 : 0,
    relHeat
  ];
}

function standardize(rows) {
  const dim = rows[0].length;
  const mean = new Array(dim).fill(0);
  const std = new Array(dim).fill(0);
  rows.forEach((r) => r.forEach((v, j) => (mean[j] += v)));
  for (let j = 0; j < dim; j += 1) mean[j] /= rows.length;
  rows.forEach((r) => r.forEach((v, j) => (std[j] += (v - mean[j]) ** 2)));
  for (let j = 0; j < dim; j += 1) std[j] = Math.sqrt(std[j] / rows.length) || 1;
  return { mean, std };
}

const sigmoid = (z) => 1 / (1 + Math.exp(-z));

// 训练逻辑回归（截距用先验概率 logit 初始化，避免欠拟合导致概率整体偏高）
function train(samples, dim, baseP) {
  const eps = 1e-6;
  const w = new Array(dim).fill(0);
  let b = Math.log(Math.min(Math.max(baseP, eps), 1 - eps) / (1 - Math.min(Math.max(baseP, eps), 1 - eps)));
  const n = samples.length;
  for (let e = 0; e < EPOCHS; e += 1) {
    const gw = new Array(dim).fill(0);
    let gb = 0;
    for (let i = 0; i < n; i += 1) {
      const { x, y } = samples[i];
      let z = b;
      for (let j = 0; j < dim; j += 1) z += w[j] * x[j];
      const err = sigmoid(z) - y;
      for (let j = 0; j < dim; j += 1) gw[j] += err * x[j];
      gb += err;
    }
    for (let j = 0; j < dim; j += 1) w[j] -= LR * (gw[j] / n + L2 * w[j]);
    b -= LR * (gb / n);
  }
  return { w, b };
}

/**
 * @param draws 按期升序，元素需含 {i,d,main:number[],sub:number[]}
 * @param cfg { mainMax, mainPick, subMax, subPick, mainOf, subOf }
 */
function fit(draws, cfg) {
  const { mainMax, mainPick, subMax, subPick, mainOf, subOf } = cfg;
  const series = draws.map((d) => ({
    i: d.i,
    d: d.d,
    main: mainOf(d),
    sub: subOf(d),
    set: new Set(mainOf(d)),
    subSet: new Set(subOf(d))
  }));

  const predictMain = runSeries(series, mainMax, mainPick);
  const predictSub = runSeries(series, subMax, subPick, true);

  return {
    trainedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
    featureNames: FEATURE_NAMES,
    retrainEvery: RETRAIN,
    trainWindow: TRAIN_WINDOW,
    main: predictMain,
    sub: predictSub
  };
}

function runSeries(seriesRaw, max, pick, isSub = false) {
  // 副区（蓝球/后区）必须用副区自身的号码集合做特征，不能复用主区
  const series = isSub
    ? seriesRaw.map((s) => ({ ...s, main: s.sub, set: s.subSet }))
    : seriesRaw;
  const dim = FEATURE_NAMES.length;
  const gap = new Array(max + 1).fill(0);
  const allSamples = []; // {t, x[], y}
  const rowsByT = []; // 每期的特征矩阵
  const hitRecords = [];
  let brierSum = 0;
  let brierBaseSum = 0;
  let count = 0;
  let hitSum = 0;
  let ge3 = 0;
  const p0 = pick / max;
  let model = null;

  series.forEach((d, t) => {
    const actual = isSub ? d.sub : d.main;
    const actualSet = isSub ? d.subSet : d.set;

    // 生成当期的特征（只用 t 之前的数据）
    const rows = [];
    for (let n = 1; n <= max; n += 1) {
      rows.push({ n, x: featurize(series, t, n, max, pick, gap), y: actualSet.has(n) ? 1 : 0 });
    }
    rowsByT.push(rows);

    if (model && t >= 200) {
      const preds = rows.map((r) => {
        let z = model.b;
        for (let j = 0; j < dim; j += 1) z += model.w[j] * r.x[j];
        return { n: r.n, p: sigmoid(z), y: r.y };
      });
      preds.forEach((p) => {
        brierSum += (p.p - p.y) ** 2;
        brierBaseSum += (p0 - p.y) ** 2;
        count += 1;
      });
      const top = [...preds].sort((a, b) => b.p - a.p).slice(0, pick);
      const hit = top.filter((p) => p.y === 1).length;
      hitSum += hit;
      if (hit >= 3) ge3 += 1;
      hitRecords.push({ t, hit });
    }

    // 更新遗漏
    for (let n = 1; n <= max; n += 1) gap[n] = actualSet.has(n) ? 0 : gap[n] + 1;

    // 定期重训（只用截至当期之前、且窗口内的样本）
    if (t >= 100 && t % RETRAIN === 0) {
      const from = Math.max(0, t - TRAIN_WINDOW);
      const trainRows = [];
      for (let k = from; k < t; k += 1) rowsByT[k].forEach((r) => trainRows.push({ x: r.x, y: r.y }));
      const { mean, std } = standardize(trainRows.map((r) => r.x));
      const norm = trainRows.map((r) => ({
        x: r.x.map((v, j) => (v - mean[j]) / std[j]),
        y: r.y
      }));
      model = train(norm, dim, p0);
      model.mean = mean;
      model.std = std;
    }
  });

  // 用全部历史重训一次，产出下一期预测
  const from = Math.max(0, series.length - TRAIN_WINDOW);
  const lastRows = [];
  for (let k = from; k < series.length; k += 1) rowsByT[k].forEach((r) => lastRows.push({ x: r.x, y: r.y }));
  const { mean, std } = standardize(lastRows.map((r) => r.x));
  model = train(
    lastRows.map((r) => ({ x: r.x.map((v, j) => (v - mean[j]) / std[j]), y: r.y })),
    dim,
    p0
  );
  const next = [];
  for (let n = 1; n <= max; n += 1) {
    const x = featurize(series, series.length, n, max, pick, gap).map((v, j) => (v - mean[j]) / std[j]);
    let z = model.b;
    for (let j = 0; j < dim; j += 1) z += model.w[j] * x[j];
    next.push({ n, p: round(sigmoid(z), 4) });
  }
  next.sort((a, b) => b.p - a.p);

  const rounds = hitRecords.length;
  return {
    rounds,
    avgHit: round(hitSum / Math.max(rounds, 1), 3),
    avgHitBase: round(pick * p0, 3),
    ge3: round(ge3 / Math.max(rounds, 1), 4),
    brier: round(brierSum / Math.max(count, 1), 5),
    brierBase: round(brierBaseSum / Math.max(count, 1), 5),
    // 模型对下一期给出的概率分布范围
    probMin: next[next.length - 1] ? next[next.length - 1].p : 0,
    probMax: next[0] ? next[0].p : 0,
    probTheory: round(p0, 4),
    coef: model.w.map((v) => round(v, 4)),
    next
  };
}

module.exports = { fit, FEATURE_NAMES };
