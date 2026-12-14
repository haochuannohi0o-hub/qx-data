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

  // 大小球 2.5 的市场隐含概率 → 泊松总进球期望：解 P(总进球>=3)=p
  function totalFromOver25(p) {
    const target = clamp(Number(p) || 0, 0.02, 0.98);
    let lo = 0.3, hi = 6.0;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (1 - cdfPoisson(2, mid) < target) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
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
    let over05 = 0, over15 = 0, over25 = 0, over35 = 0, btts = 0, expected = 0;
    const ttg = [0, 0, 0, 0, 0, 0, 0, 0]; // 0..6 球 + 7+
    for (let i = 0; i <= max; i++) {
      for (let j = 0; j <= max; j++) {
        const p = matrix[i][j], tot = i + j;
        if (tot > 0.5) over05 += p;
        if (tot > 1.5) over15 += p;
        if (tot > 2.5) over25 += p;
        if (tot > 3.5) over35 += p;
        if (i >= 1 && j >= 1) btts += p;
        ttg[Math.min(7, tot)] += p;
        expected += tot * p;
      }
    }
    return {
      over05, under05: 1 - over05,
      over15, under15: 1 - over15,
      over25, under25: 1 - over25,
      over35, under35: 1 - over35,
      btts, noBtts: 1 - btts,
      ttg, expected,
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
      ttg: tot.ttg, totalExpected: tot.expected,
      topPick: buildTopPick(r1x2, scores[0], hfList[0], { market: null, intelMissing: false }),
    };
  }

  // 给定 xG 直接出完整推演：供伤停修正这类「在既有 xG 上微调」的场景复用同一套矩阵
  function predictFromXG(xgH, xgA, modelParams = {}) {
    const h = clamp(Number(xgH) || 0.2, 0.15, 4.5);
    const a = clamp(Number(xgA) || 0.15, 0.15, 4.0);
    const matrix = scoreMatrix(h, a, 7, modelParams.rho ?? RHO);
    const r1x2 = outcome1x2(matrix);
    const scores = correctScores(matrix, 12);
    const hf = halfFull(h, a, modelParams.secondHalfShare ?? 0.5);
    const tot = totals(matrix);
    const hfList = Object.entries(hf).map(([k, v]) => ({ key: k, label: HF_LABEL[k], p: v }))
      .sort((x, y) => y.p - x.p);
    const top1x2 = Math.max(r1x2.home, r1x2.draw, r1x2.away);
    const pick1x2 = top1x2 === r1x2.home ? '主胜' : top1x2 === r1x2.draw ? '平局' : '客胜';
    return {
      xgH: h, xgA: a, matrix, r1x2, scores, halfFull: hfList,
      ttg: tot.ttg, totalExpected: tot.expected, pick1x2, confidence: top1x2,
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

  // 给定目标胜平负概率与总进球预期，搜索净胜球差反解 λ
  // 过去只按 1X2 反解，多个解里会偏向低总进球，导致强弱悬殊也常出 0:1；
  // 现在固定总进球（来自真实场均进球），只解净胜球差。
  function fitXG(target, totalGoals) {
    const total = clamp(Number(totalGoals) || 2.65, 1.2, 6);
    const err = (r) => (r.home - target.home) ** 2 + (r.draw - target.draw) ** 2 + (r.away - target.away) ** 2;
    let best = { lh: total / 2, la: total / 2, err: Infinity };
    for (let s = -3; s <= 3; s += 0.02) {
      const lh = (total + s) / 2, la = (total - s) / 2;
      if (lh < 0.2 || la < 0.15) continue;
      const e = err(poisson1x2Fast(lh, la));
      if (e < best.err) best = { lh, la, err: e };
    }
    for (let s = best.lh - best.la - 0.06; s <= best.lh - best.la + 0.06; s += 0.01) {
      const lh = (total + s) / 2, la = (total - s) / 2;
      if (lh < 0.2 || la < 0.15) continue;
      const e = err(poisson1x2Fast(lh, la));
      if (e < best.err) best = { lh, la, err: e };
    }
    return { xgH: clamp(best.lh, 0.2, 4.5), xgA: clamp(best.la, 0.15, 4.0) };
  }

  // 由真实场均进球与交锋总进球融合出总进球预期
  function blendTotal(s = {}) {
    const base = Number(s.leagueAvg) || 2.65;
    const vals = [s.homeTotal, s.awayTotal].filter(v => Number.isFinite(v) && v > 0);
    let t = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : base;
    if (Number.isFinite(s.h2hTotal) && s.h2hTotal > 0) t = t * 0.72 + s.h2hTotal * 0.28;
    return clamp(t, 1.8, 3.3);
  }

  function handicapPick(hcProbs) {
    if (!hcProbs) return null;
    const m = Math.max(hcProbs.home, hcProbs.draw, hcProbs.away);
    return m === hcProbs.home ? '让胜' : m === hcProbs.draw ? '让平' : '让负';
  }

  // ===== 校准（由回测生成，按市场主胜/最大概率分桶修正，确定性）=====
  function applyCalibration(r1x2, cal, meta) {
    if (!cal || !Array.isArray(cal.buckets) || !cal.buckets.length) return r1x2;
    const fav = Math.max(r1x2.home, r1x2.draw, r1x2.away);
    const b = cal.buckets.find(x => fav >= x.lo && fav < x.hi) || cal.buckets[cal.buckets.length - 1];
    const adj = b.adj || { home: 1, draw: 1, away: 1 };
    let h = r1x2.home * adj.home, d = r1x2.draw * adj.draw, a = r1x2.away * adj.away;
    let s = h + d + a; h /= s; d /= s; a /= s;
    let shrink = 0;
    if (cal.global && Number.isFinite(cal.global.shrink)) shrink = cal.global.shrink;
    const lg = cal.leagues && meta && meta.league;
    if (lg && cal.leagues[lg] && Number.isFinite(cal.leagues[lg].shrink)) shrink = cal.leagues[lg].shrink;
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
    const maxp = Math.max(r1x2.home, r1x2.draw, r1x2.away);
    const drawRatio = opts && Number.isFinite(opts.drawRatio) ? opts.drawRatio : 1;
    const isDraw = drawRatio < 1 && r1x2.draw >= drawRatio * maxp;
    const pick = isDraw ? r1x2.draw : maxp;
    const pick1x2 = isDraw ? '平局' : maxp === r1x2.home ? '主胜' : '客胜';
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
    const { homeName, awayName, hOdd, dOdd, aOdd, hcGoalLine, hcH, hcD, hcA, meta = {}, calibration: calOpt, intelMissing, rho = RHO, secondHalfShare = 0.5, drawRatio = 1, goalsScale = 1, totalWeight = 1, weatherScale = 1, perLeagueTotalScale = null } = opts;
    // Per-league drawRatio 覆盖：已验证 E0/F2/NOR 三个联赛在锁箱上稳定提升
    // 无条件覆盖——calibrate.js 选参时纯全局（因为 PER_LEAGUE_DRAW_RATIO 内联在这），
    // backtest.js/fixtures.js 正式运行时 per-league 自动生效
    const PER_LEAGUE_DRAW_RATIO = { E0: 0.75, F2: 0.8, NOR: 0.7 };
    const effectiveDrawRatio = PER_LEAGUE_DRAW_RATIO[meta.league] != null
      ? PER_LEAGUE_DRAW_RATIO[meta.league]
      : drawRatio;
    const market = impliedFromOdds(hOdd, dOdd, aOdd);
    const raw1x2 = market || { home: 1 / 3, draw: 1 / 3, away: 1 / 3 };
    // 校准：显式传入优先，其次取全局 STORE（前端）；回测脚本可显式传 cal
    let cal = calOpt;
    if (cal == null && typeof window !== 'undefined' && window.STORE && typeof window.STORE.getCalibration === 'function') {
      cal = window.STORE.getCalibration();
    }
    const r1x2 = applyCalibration(raw1x2, cal, meta);
    const calibrated = !!(cal && Array.isArray(cal.buckets) && cal.buckets.length);
    // 总进球：先按 totalWeight 向联赛均值收缩（降低小样本球队场均的噪声），再乘缩放系数
    // weatherScale：天气对进球量的乘性修正（默认 1；仅影响进球/比分，不影响胜平负方向）
    const LEAGUE_TOTAL = 2.65;
    const tw = Number(totalWeight);
    const w = Number.isFinite(tw) ? clamp(tw, 0, 1) : 1;
    const rawTotal = Number.isFinite(Number(opts.totalGoals))
      ? (w * Number(opts.totalGoals) + (1 - w) * LEAGUE_TOTAL)
      : Number(opts.totalGoals);
    const wScale = Number(weatherScale);
    // Per-league total scale：校准脚本从验证集学到的，让特定联赛的 λ 贴合实际进球量
    const leagueScale = perLeagueTotalScale && meta && perLeagueTotalScale[meta.league]
      ? perLeagueTotalScale[meta.league] : 1;
    // 大小球市场校准：marketTotal 为大小球 2.5 反解出的总进球期望，按 marketTotalWeight 与历史口径融合
    const mt = Number(opts.marketTotal);
    const mw = clamp(Number(opts.marketTotalWeight) || 0, 0, 1);
    let baseTotal = rawTotal;
    if (Number.isFinite(mt) && mt > 0 && mw > 0) {
      baseTotal = Number.isFinite(rawTotal) ? mw * mt + (1 - mw) * rawTotal : mt;
    }
    const targetTotal = Number.isFinite(baseTotal)
      ? clamp(baseTotal * (Number(goalsScale) || 1) * (Number.isFinite(wScale) && wScale > 0 ? wScale : 1) * leagueScale, 1.2, 6)
      : undefined;
    const { xgH: _xgH, xgA: _xgA } = market ? fitXG(r1x2, targetTotal) : (opts.dataXg || { xgH: 1.4, xgA: 1.2 });
    // 外部 xG 覆盖：若调用方传入 football-charts PitchAPI 等的赛前 xG，用其主客比例 + targetTotal 约束
    // 总进球仍走现有融合链（市场 > 历史均值 > 联赛均值），外部 xG 只修正主客分配
    const extH = Number(opts.xG_home_raw), extA = Number(opts.xG_away_raw);
    let xgH = _xgH, xgA = _xgA;
    if (Number.isFinite(extH) && Number.isFinite(extA) && extH > 0 && extA > 0) {
      const s = extH + extA;
      if (s > 0) {
        xgH = extH / s * (Number.isFinite(targetTotal) ? targetTotal : s);
        xgA = extA / s * (Number.isFinite(targetTotal) ? targetTotal : s);
      }
    }
    // 比例覆盖：只改主客分配，总进球不变（温和策略，避免稀释 marketTotal 信号）
    const ratio = Number(opts.ratioOverride);
    if (Number.isFinite(ratio) && ratio > 0 && ratio < 1 && Number.isFinite(targetTotal)) {
      xgH = ratio * targetTotal;
      xgA = (1 - ratio) * targetTotal;
    }
    const matrix = scoreMatrix(xgH, xgA, 7, rho);
    const scores = correctScores(matrix, 12);
    const hf = halfFull(xgH, xgA, secondHalfShare);
    const tot = totals(matrix);
    const hfList = Object.entries(hf).map(([k, v]) => ({ key: k, label: HF_LABEL[k], p: v })).sort((a, b) => b.p - a.p);

    const hcProbs = impliedFromOdds(hcH, hcD, hcA);
    const maxProb = Math.max(r1x2.home, r1x2.draw, r1x2.away);
    const isDrawPick = effectiveDrawRatio < 1 && r1x2.draw >= effectiveDrawRatio * maxProb;
    const top1x2 = isDrawPick ? r1x2.draw : maxProb;
    const pick1x2 = isDrawPick ? '平局' : top1x2 === r1x2.home ? '主胜' : '客胜';
    const ratingOf = p => Math.round(50 + p * 42);
    const home = { name: homeName, rating: ratingOf(r1x2.home), form: 1.5, league: meta.league || '未知', _market: true };
    const away = { name: awayName, rating: ratingOf(r1x2.away), form: 1.5, league: meta.league || '未知', _market: true };
    const topPick = buildTopPick(r1x2, scores[0], hfList[0], { market, intelMissing, drawRatio: effectiveDrawRatio });

    return {
      home, away, xgH, xgA, matrix, r1x2, raw1x2, calibrated, pick1x2, confidence: top1x2,
      scores, halfFull: hfList, hfRaw: hf, totals: tot, topPick,
      ttg: tot.ttg, totalExpected: tot.expected,
      market: { odds: { h: hOdd, d: dOdd, a: aOdd }, probs: market, vig: market ? market.vig : null },
      handicap: hcProbs ? { goalLine: hcGoalLine, odds: { h: hcH, d: hcD, a: hcA }, probs: hcProbs, pick: handicapPick(hcProbs) } : null,
      meta,
    };
  }

  // ===== 在盘（live）推演 =====
  // 赛前 xG + 当前状态（分钟/比分/红牌）→ 剩余强度按剩余时间比例缩放，泊松重算最终比分分布。
  // 剩余进球占比：上半场按 (1-已过/45) 递减，下半场同理；secondHalfShare 决定下半场全量进球占比。
  function remainingGoalShare(minute, secondHalfShare = 0.5) {
    const s = clamp(Number.isFinite(secondHalfShare) ? secondHalfShare : 0.5, 0.35, 0.65);
    const m = clamp(Number(minute) || 0, 0, 95);
    if (m <= 45) return (1 - m / 45) * (1 - s) + s;
    return (1 - Math.min(45, m - 45) / 45) * s;
  }

  // 红牌影响：少打一方剩余进攻强度打折，另一方受益（系数偏保守，未经历史验证，仅作方向修正）
  const RED_SELF = 0.78, RED_OPP = 1.16;

  function predictLive(opts = {}) {
    const xgH = clamp(Number(opts.xgH) || 0.01, 0.01, 6);
    const xgA = clamp(Number(opts.xgA) || 0.01, 0.01, 6);
    const minute = clamp(Number(opts.minute) || 0, 0, 95);
    const sh = clamp(Number(opts.scoreH) || 0, 0, 9);
    const sa = clamp(Number(opts.scoreA) || 0, 0, 9);
    const redH = clamp(Number(opts.redH) || 0, 0, 3);
    const redA = clamp(Number(opts.redA) || 0, 0, 3);
    const rho = Number.isFinite(opts.rho) ? opts.rho : RHO;
    const share = remainingGoalShare(minute, opts.secondHalfShare);
    const remH = Math.max(0.005, xgH * share * Math.pow(RED_SELF, redH) * Math.pow(RED_OPP, redA));
    const remA = Math.max(0.005, xgA * share * Math.pow(RED_SELF, redA) * Math.pow(RED_OPP, redH));
    // 剩余进球矩阵 → 平移当前比分得到最终比分矩阵
    const rem = scoreMatrix(remH, remA, 8, rho);
    const M = Math.max(9, sh + 4, sa + 4);
    const mat = [];
    for (let i = 0; i <= M; i++) { mat[i] = new Array(M + 1).fill(0); }
    for (let a = 0; a <= 8; a++) {
      for (let b = 0; b <= 8; b++) {
        const i = Math.min(M, sh + a), j = Math.min(M, sa + b);
        mat[i][j] += rem[a][b];
      }
    }
    const r1x2 = outcome1x2(mat);
    const tot = totals(mat);
    const scores = correctScores(mat, 8);
    const top1x2 = Math.max(r1x2.home, r1x2.draw, r1x2.away);
    const pick1x2 = top1x2 === r1x2.home ? '主胜' : top1x2 === r1x2.draw ? '平局' : '客胜';
    // 下一球：独立泊松竞速，P(无人再进球)=e^-(remH+remA)
    const pNone = Math.exp(-(remH + remA));
    const race = remH + remA > 1e-9 ? remH / (remH + remA) : 0.5;
    return {
      minute, share, remH, remA,
      matrix: mat, r1x2, pick1x2, confidence: top1x2,
      scores, totals: tot, ttg: tot.ttg, totalExpected: tot.expected,
      nextGoal: { home: race * (1 - pNone), away: (1 - race) * (1 - pNone), none: pNone },
      finalScoreLine: `${sh}-${sa}`,
      live: true,
    };
  }

  return { predict, predictFromOdds, predictFromXG, predictLive, remainingGoalShare, impliedFromOdds, fitXG, blendTotal, totalFromOver25, applyCalibration, pct, odd, LEAGUE_AVG, poisson };
})();
