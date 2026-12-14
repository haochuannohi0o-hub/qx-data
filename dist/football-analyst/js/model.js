/* 绿茵智算 - 预测模型（泊松 + Dixon-Coles 低比分修正 + 半场走势联合推演）
 * 输出：胜平负 / 比分 / 半场走势 / 总进球 / 双方进球 等概率
 */
window.FOOTBALL_MODEL = (function () {
  const DATA = window.FOOTBALL_DATA;

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function mean(arr) { return arr.reduce((a, b) => a + b, 0) / arr.length; }

  // 联赛基准：全队场均进球均值
  const LEAGUE_AVG = mean(DATA.teams.map(t => t.attack));
  const HOME_ADV = 1.20; // 主场进攻加成
  const RHO = -0.13;     // Dixon-Coles 低比分修正参数

  // 泊松概率质量函数
  function poisson(k, lambda) {
    if (lambda <= 0) return k === 0 ? 1 : 0;
    let p = Math.exp(-lambda);
    for (let i = 1; i <= k; i++) p *= lambda / i;
    return p;
  }

  // 近期状态加成（0.92 ~ 1.14）
  function formFactor(team) {
    return 0.92 + clamp(team.form / 3, 0, 1) * 0.22;
  }

  // 计算预期进球 xG
  function expectedGoals(home, away) {
    const aH = home.attack * formFactor(home);
    const aA = away.attack * formFactor(away);
    let xgH = (aH * away.defense / LEAGUE_AVG) * HOME_ADV;
    let xgA = (aA * home.defense / LEAGUE_AVG);
    return { xgH: clamp(xgH, 0.25, 4.0), xgA: clamp(xgA, 0.15, 3.6) };
  }

  // Dixon-Coles 低比分联合修正 tau
  function tau(i, j, lh, la, rho) {
    if (i === 0 && j === 0) return 1 - lh * la * rho;
    if (i === 0 && j === 1) return 1 + lh * rho;
    if (i === 1 && j === 0) return 1 + la * rho;
    if (i === 1 && j === 1) return 1 - rho;
    return 1;
  }

  // 比分概率矩阵（0..max），返回归一化后的二维数组 + 原始
  function scoreMatrix(xgH, xgA, max = 7, rho = RHO) {
    let m = [];
    let total = 0;
    for (let i = 0; i <= max; i++) {
      m[i] = [];
      for (let j = 0; j <= max; j++) {
        let p = poisson(i, xgH) * poisson(j, xgA) * tau(i, j, xgH, xgA, rho);
        m[i][j] = p;
        total += p;
      }
    }
    // 尾部（>= max）近似：用泊松尾部概率并入最后一格方向
    const tailH = 1 - cdfPoisson(max, xgH);
    const tailA = 1 - cdfPoisson(max, xgA);
    // 把尾部均分到边界格，保持归一化
    for (let i = 0; i <= max; i++) {
      m[i][max] += poisson(i, xgH) * tailA * (i <= 1 ? tau(i, max, xgH, xgA, rho) : 1);
      m[max][i] += tailH * poisson(i, xgA) * (i <= 1 ? tau(max, i, xgH, xgA, rho) : 1);
    }
    m[max][max] += tailH * tailA;
    total = 0;
    for (let i = 0; i <= max; i++) for (let j = 0; j <= max; j++) total += m[i][j];
    for (let i = 0; i <= max; i++) for (let j = 0; j <= max; j++) m[i][j] /= total;
    return m;
  }

  function cdfPoisson(k, lambda) {
    let s = 0;
    for (let i = 0; i <= k; i++) s += poisson(i, lambda);
    return s;
  }

  function resultOf(i, j) { return i > j ? 'H' : (i === j ? 'D' : 'A'); }

  // 胜平负
  function outcome1x2(matrix) {
    let h = 0, d = 0, a = 0;
    const max = matrix.length - 1;
    for (let i = 0; i <= max; i++) {
      for (let j = 0; j <= max; j++) {
        const r = resultOf(i, j);
        if (r === 'H') h += matrix[i][j];
        else if (r === 'D') d += matrix[i][j];
        else a += matrix[i][j];
      }
    }
    return { home: h, draw: d, away: a };
  }

  // 比分 Top N
  function correctScores(matrix, n = 9) {
    const max = matrix.length - 1;
    const list = [];
    for (let i = 0; i <= max; i++)
      for (let j = 0; j <= max; j++)
        list.push({ i, j, score: `${i}-${j}`, p: matrix[i][j] });
    list.sort((a, b) => b.p - a.p);
    return list.slice(0, n);
  }

  // 大小球 / 双方进球
  function totals(matrix) {
    const max = matrix.length - 1;
    let over05 = 0, over15 = 0, over25 = 0, over35 = 0, btts = 0;
    for (let i = 0; i <= max; i++) {
      for (let j = 0; j <= max; j++) {
        const p = matrix[i][j], tot = i + j;
        if (tot > 0.5) over05 += p;
        if (tot > 1.5) over15 += p;
        if (tot > 2.5) over25 += p;
        if (tot > 3.5) over35 += p;
        if (i >= 1 && j >= 1) btts += p;
      }
    }
    return {
      over05, under05: 1 - over05,
      over15, under15: 1 - over15,
      over25, under25: 1 - over25,
      over35, under35: 1 - over35,
      btts, noBtts: 1 - btts,
    };
  }

  // 半全场：下半场进球占比由时间外验证选择，上下半场分别建泊松矩阵。
  function halfFull(xgH, xgA, secondHalfShare = 0.5) {
    const share = clamp(Number.isFinite(secondHalfShare) ? secondHalfShare : 0.5, 0.35, 0.65);
    const M = 5;
    function periodMatrix(hH, hA) {
      const matrix = [];
      let total = 0;
      for (let i = 0; i <= M; i++) {
        matrix[i] = [];
        for (let j = 0; j <= M; j++) {
          const p = poisson(i, hH) * poisson(j, hA);
          matrix[i][j] = p; total += p;
        }
      }
      for (let i = 0; i <= M; i++) for (let j = 0; j <= M; j++) matrix[i][j] /= total;
      return matrix;
    }
    const first = periodMatrix(xgH * (1 - share), xgA * (1 - share));
    const second = periodMatrix(xgH * share, xgA * share);
    const joint = { HH: 0, HD: 0, HA: 0, DH: 0, DD: 0, DA: 0, AH: 0, AD: 0, AA: 0 };
    for (let i1 = 0; i1 <= M; i1++) for (let j1 = 0; j1 <= M; j1++) {
      const ht = resultOf(i1, j1), ph = first[i1][j1];
      for (let i2 = 0; i2 <= M; i2++) for (let j2 = 0; j2 <= M; j2++) {
        const ft = resultOf(i1 + i2, j1 + j2);
        joint[ht + ft] += ph * second[i2][j2];
      }
    }
    const s = Object.values(joint).reduce((a, b) => a + b, 0);
    for (const k in joint) joint[k] /= s;
    return joint;
  }

  const HF_LABEL = { HH: '胜/胜', HD: '胜/平', HA: '胜/负', DH: '平/胜', DD: '平/平', DA: '平/负', AH: '负/胜', AD: '负/平', AA: '负/负' };

  function pct(p) { return (p * 100).toFixed(1); }
  function odd(p) { return p > 0.0005 ? (1 / p).toFixed(2) : '—'; }

  // 主入口：给定主客队，返回完整推演
  function predict(home, away, modelParams = {}) {
    const { xgH, xgA } = expectedGoals(home, away);
    const matrix = scoreMatrix(xgH, xgA, 7, modelParams.rho ?? RHO);
    const r1x2 = outcome1x2(matrix);
    const scores = correctScores(matrix, 12);
    const hf = halfFull(xgH, xgA, modelParams.secondHalfShare ?? 0.5);
    const tot = totals(matrix);

    const hfList = Object.entries(hf).map(([k, v]) => ({ key: k, label: HF_LABEL[k], p: v }))
      .sort((a, b) => b.p - a.p);

    // 信心度：最大胜平负概率
    const top1x2 = Math.max(r1x2.home, r1x2.draw, r1x2.away);
    const pick1x2 = top1x2 === r1x2.home ? '主胜' : top1x2 === r1x2.draw ? '平局' : '客胜';

    return {
      home, away,
      xgH, xgA,
      matrix,
      r1x2,
      raw1x2: r1x2,
      calibrated: false,
      pick1x2,
      confidence: top1x2,
      scores,
      halfFull: hfList,
      hfRaw: hf,
      totals: tot,
      topPick: buildTopPick(r1x2, scores[0], hfList[0], { market: null, intelMissing: false }),
    };
  }

  // ===== 基于整体预期的推演 =====
  // 整体预期 → 去水后的概率
  function impliedFromOdds(h, d, a) {
    const toNum = v => { const n = parseFloat(v); return n && n > 1 ? n : NaN; };
    const H = toNum(h), D = toNum(d), A = toNum(a);
    if (![H, D, A].every(isFinite)) return null;
    const ih = 1 / H, id = 1 / D, ia = 1 / A;
    const s = ih + id + ia;
    return { home: ih / s, draw: id / s, away: ia / s, vig: s };
  }

  // 快速泊松胜平负（用于反解 λ）
  function poisson1x2Fast(lh, la, max = 7) {
    let h = 0, d = 0, a = 0;
    for (let i = 0; i <= max; i++) {
      for (let j = 0; j <= max; j++) {
        const p = poisson(i, lh) * poisson(j, la);
        if (i > j) h += p; else if (i === j) d += p; else a += p;
      }
    }
    const s = h + d + a;
    return { home: h / s, draw: d / s, away: a / s };
  }

  // 给定目标胜平负概率，网格搜索反解泊松预期进球 λ（两阶段求精）
  function fitXG(target) {
    let best = { lh: 1.4, la: 1.2, err: Infinity };
    const err = (r) => (r.home - target.home) ** 2 + (r.draw - target.draw) ** 2 + (r.away - target.away) ** 2;
    for (let lh = 0.2; lh <= 4.2; lh += 0.08)
      for (let la = 0.2; la <= 4.2; la += 0.08) {
        const e = err(poisson1x2Fast(lh, la));
        if (e < best.err) best = { lh, la, err: e };
      }
    for (let lh = Math.max(0.2, best.lh - 0.1); lh <= best.lh + 0.1; lh += 0.02)
      for (let la = Math.max(0.2, best.la - 0.1); la <= best.la + 0.1; la += 0.02) {
        const e = err(poisson1x2Fast(lh, la));
        if (e < best.err) best = { lh, la, err: e };
      }
    return { xgH: clamp(best.lh, 0.2, 4.5), xgA: clamp(best.la, 0.15, 4.0) };
  }

  function handicapPick(hcProbs) {
    if (!hcProbs) return null;
    const m = Math.max(hcProbs.home, hcProbs.draw, hcProbs.away);
    return m === hcProbs.home ? '让胜' : m === hcProbs.draw ? '让平' : '让负';
  }

  // ===== 校准（由回测生成，按市场主胜/最大概率分桶修正，确定性）=====
  function applyCalibration(r1x2, cal) {
    if (!cal || !Array.isArray(cal.buckets) || !cal.buckets.length) return r1x2;
    const fav = Math.max(r1x2.home, r1x2.draw, r1x2.away);
    const b = cal.buckets.find(x => fav >= x.lo && fav < x.hi) || cal.buckets[cal.buckets.length - 1];
    const adj = b.adj || { home: 1, draw: 1, away: 1 };
    let h = r1x2.home * adj.home, d = r1x2.draw * adj.draw, a = r1x2.away * adj.away;
    let s = h + d + a; h /= s; d /= s; a /= s;
    const shrink = (cal.global && cal.global.shrink) || 0;
    if (shrink > 0) {
      h = (1 - shrink) * h + shrink * r1x2.home;
      d = (1 - shrink) * d + shrink * r1x2.draw;
      a = (1 - shrink) * a + shrink * r1x2.away;
      s = h + d + a; h /= s; d /= s; a /= s;
    }
    return { home: h, draw: d, away: a };
  }

  function tierOf(conf, intelMissing) {
    let t = conf >= 0.55 ? '高' : conf >= 0.40 ? '中' : '低';
    if (intelMissing && t === '高') t = '中';
    else if (intelMissing && t === '中') t = '低';
    return t;
  }

  // 价值判断：校准后最大概率 vs 市场隐含最大概率
  function valueOf(cal1x2, market) {
    if (!market) return null;
    const cMax = Math.max(cal1x2.home, cal1x2.draw, cal1x2.away);
    const mMax = Math.max(market.home, market.draw, market.away);
    const diff = cMax - mMax;
    if (diff > 0.03) return { type: 'value', diff, note: '模型倾向强于常见预期' };
    if (diff < -0.03) return { type: 'caution', diff, note: '模型倾向弱于常见预期' };
    return { type: 'neutral', diff, note: '模型倾向与常见预期接近' };
  }

  function buildTopPick(r1x2, topScore, topHF, opts) {
    const pick = Math.max(r1x2.home, r1x2.draw, r1x2.away);
    const pick1x2 = pick === r1x2.home ? '主胜' : pick === r1x2.draw ? '平局' : '客胜';
    const intelMissing = !!(opts && opts.intelMissing);
    return {
      pick1x2,
      confidence: pick,
      topScore: topScore ? topScore.score : null,
      topScoreP: topScore ? topScore.p : null,
      topHalfFull: topHF ? topHF.label : null,
      topHalfFullP: topHF ? topHF.p : null,
      tier: tierOf(pick, intelMissing),
      value: valueOf(r1x2, opts && opts.market),
    };
  }

  // 主入口2：用整体预期推演（胜平负为去水后的概率；比分/半场走势由反解 xG 推演）
  function predictFromOdds(opts) {
    const { homeName, awayName, hOdd, dOdd, aOdd, hcGoalLine, hcH, hcD, hcA, meta = {}, calibration: calOpt, intelMissing, rho = RHO, secondHalfShare = 0.5 } = opts;
    const market = impliedFromOdds(hOdd, dOdd, aOdd);
    const raw1x2 = market || { home: 1 / 3, draw: 1 / 3, away: 1 / 3 };
    // 校准：显式传入优先，其次取全局 STORE（前端）；回测脚本可显式传 cal
    let cal = calOpt;
    if (cal == null && typeof window !== 'undefined' && window.STORE && typeof window.STORE.getCalibration === 'function') {
      cal = window.STORE.getCalibration();
    }
    const r1x2 = applyCalibration(raw1x2, cal);
    const calibrated = !!(cal && Array.isArray(cal.buckets) && cal.buckets.length);
    const { xgH, xgA } = market ? fitXG(r1x2) : { xgH: 1.4, xgA: 1.2 };
    const matrix = scoreMatrix(xgH, xgA, 7, rho);
    const scores = correctScores(matrix, 12);
    const hf = halfFull(xgH, xgA, secondHalfShare);
    const tot = totals(matrix);
    const hfList = Object.entries(hf).map(([k, v]) => ({ key: k, label: HF_LABEL[k], p: v })).sort((a, b) => b.p - a.p);

    const hcProbs = impliedFromOdds(hcH, hcD, hcA);
    const top1x2 = Math.max(r1x2.home, r1x2.draw, r1x2.away);
    const pick1x2 = top1x2 === r1x2.home ? '主胜' : top1x2 === r1x2.draw ? '平局' : '客胜';
    const ratingOf = p => Math.round(50 + p * 42);
    const home = { name: homeName, rating: ratingOf(r1x2.home), form: 1.5, league: meta.league || '未知', _market: true };
    const away = { name: awayName, rating: ratingOf(r1x2.away), form: 1.5, league: meta.league || '未知', _market: true };
    const topPick = buildTopPick(r1x2, scores[0], hfList[0], { market, intelMissing });

    return {
      home, away, xgH, xgA, matrix, r1x2, raw1x2, calibrated, pick1x2, confidence: top1x2,
      scores, halfFull: hfList, hfRaw: hf, totals: tot, topPick,
      market: { odds: { h: hOdd, d: dOdd, a: aOdd }, probs: market, vig: market ? market.vig : null },
      handicap: hcProbs ? { goalLine: hcGoalLine, odds: { h: hcH, d: hcD, a: hcA }, probs: hcProbs, pick: handicapPick(hcProbs) } : null,
      meta,
    };
  }

  return { predict, predictFromOdds, impliedFromOdds, fitXG, applyCalibration, pct, odd, LEAGUE_AVG, poisson };
})();
