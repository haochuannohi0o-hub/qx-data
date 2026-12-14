/**
 * 双色球 / 大乐透 共用的统计工具（构建期使用，不进入小程序包）
 * - 卡方拟合优度检验：验证号码是否偏离均匀随机
 * - 贝叶斯后验区间：Dirichlet(1) 先验 + 多项观测，给出每个号概率的 95% 区间
 * - 滚动回测：用参考分组合与随机基线对比真实命中分布
 * - 大众重合度：评估一组号码与大众选号习惯的重合程度（不改变中奖概率，只影响分奖）
 */

const round = (n, d = 4) => Number(Number(n || 0).toFixed(d));

// ---------- 完全 gamma / 卡方 p 值 ----------
function lowerGammaP(a, x) {
  if (x <= 0) return 0;
  let sum = 1 / a;
  let term = sum;
  for (let n = 1; n < 5000; n += 1) {
    term *= x / (a + n);
    sum += term;
    if (Math.abs(term) < Math.abs(sum) * 1e-12) break;
  }
  return sum * Math.exp(-x + a * Math.log(x) - lgamma(a));
}

function upperGammaQ(a, x) {
  const tiny = 1e-300;
  let b = x + 1 - a;
  let c = 1 / tiny;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 5000; i += 1) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-12) break;
  }
  return Math.exp(-x + a * Math.log(x) - lgamma(a)) * h;
}

function lgamma(z) {
  const g = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z);
  let x = 0.99999999999980993;
  const zz = z - 1;
  for (let i = 0; i < g.length; i += 1) x += g[i] / (zz + i + 1);
  const t = zz + g.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zz + 0.5) * Math.log(t) - t + Math.log(x);
}

// 卡方拟合优度：counts 为各号码出现次数
function chiSquare(counts, expected) {
  const chi2 = counts.reduce((a, c) => a + ((c - expected) ** 2) / expected, 0);
  const df = counts.length - 1;
  const a = df / 2;
  const x = chi2 / 2;
  const p = x < a + 1 ? 1 - lowerGammaP(a, x) : upperGammaQ(a, x);
  return { chi2: round(chi2, 2), df, p: round(p, 3), expected: round(expected, 1) };
}

// ---------- 贝叶斯后验区间 ----------
// 每期从 N 个号里开 K 个（无放回），近似为多项分布：
// p_i ~ Beta(1 + c_i, 1 + N总抽样次数 - c_i)，用正态近似给出 95% 区间
function bayesInterval(counts, totalDrawn) {
  return counts.map((c) => {
    const a = 1 + c;
    const b = 1 + Math.max(totalDrawn - c, 0);
    const mean = a / (a + b);
    const sd = Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)));
    return {
      p: round(mean, 4),
      lo: round(Math.max(mean - 1.96 * sd, 0), 4),
      hi: round(Math.min(mean + 1.96 * sd, 1), 4)
    };
  });
}

// ---------- 组合数 / 超几何 ----------
function lnC(n, k) {
  return lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1);
}

// P(X = k)：从 N 个号里开 K 个，自己选 n 个，命中 k 个
function hyperP(N, K, n, k) {
  return Math.exp(lnC(K, k) + lnC(N - K, n - k) - lnC(N, n));
}

// ---------- 滚动回测 ----------
/**
 * @param draws 按期号升序的开奖记录
 * @param cfg { mainMax, mainPick, subMax, subPick, mainOf, subOf, minHistory }
 * 每期用「截至上期」的全量频次/遗漏/近20期热度算参考分，取 Top 组合，与该期结果比对。
 */
function backtest(draws, cfg) {
  const { mainMax, mainPick, subMax, subPick, mainOf, subOf, minHistory = 200 } = cfg;
  const mainCnt = new Array(mainMax + 1).fill(0);
  const subCnt = new Array(subMax + 1).fill(0);
  const mainGap = new Array(mainMax + 1).fill(0);
  const subGap = new Array(subMax + 1).fill(0);
  const mainRecent = new Array(mainMax + 1).fill(0);
  const subRecent = new Array(subMax + 1).fill(0);
  // 近 20 期滚动窗口
  const mainWin = [];
  const subWin = [];

  let rounds = 0;
  let mainHitSum = 0;
  let mainGe3 = 0;
  let mainGe4 = 0;
  let subHitSum = 0;
  let subAllHit = 0;

  const score = (cnt, gap, recent, max, total) => {
    const arr = [];
    for (let n = 1; n <= max; n += 1) arr.push({ n, c: cnt[n], gap: gap[n], recent: recent[n] });
    const pmin = Math.min(...arr.map((x) => x.c));
    const pmax = Math.max(...arr.map((x) => x.c));
    const pspan = pmax - pmin || 1;
    const rmax = Math.max(...arr.map((x) => x.recent), 1);
    return arr
      .map((x) => {
        const freqN = (x.c - pmin) / pspan;
        const avg = total / Math.max(x.c, 1);
        const gapN = Math.min(x.gap / Math.max(avg * 1.6, 1), 1);
        const recentN = x.recent / rmax;
        return { n: x.n, score: 0.5 * freqN + 0.3 * gapN + 0.2 * recentN };
      })
      .sort((a, b) => b.score - a.score);
  };

  draws.forEach((d, idx) => {
    if (idx >= minHistory) {
      const total = idx;
      const topMain = score(mainCnt, mainGap, mainRecent, mainMax, total)
        .slice(0, mainPick)
        .map((x) => x.n);
      const topSub = score(subCnt, subGap, subRecent, subMax, total)
        .slice(0, subPick)
        .map((x) => x.n);
      const actualMain = mainOf(d);
      const actualSub = subOf(d);
      const hit = topMain.filter((n) => actualMain.includes(n)).length;
      const subHitCount = topSub.filter((n) => actualSub.includes(n)).length;
      rounds += 1;
      mainHitSum += hit;
      if (hit >= 3) mainGe3 += 1;
      if (hit >= 4) mainGe4 += 1;
      subHitSum += subHitCount;
      if (subHitCount === subPick) subAllHit += 1;
    }

    // 更新统计
    const am = mainOf(d);
    const as = subOf(d);
    for (let n = 1; n <= mainMax; n += 1) {
      if (am.includes(n)) {
        mainCnt[n] += 1;
        mainGap[n] = 0;
      } else {
        mainGap[n] += 1;
      }
    }
    for (let n = 1; n <= subMax; n += 1) {
      if (as.includes(n)) {
        subCnt[n] += 1;
        subGap[n] = 0;
      } else {
        subGap[n] += 1;
      }
    }
    mainWin.push(am);
    subWin.push(as);
    if (mainWin.length > 20) mainWin.shift();
    if (subWin.length > 20) subWin.shift();
    for (let n = 1; n <= mainMax; n += 1) {
      mainRecent[n] = mainWin.reduce((a, w) => a + (w.includes(n) ? 1 : 0), 0);
    }
    for (let n = 1; n <= subMax; n += 1) {
      subRecent[n] = subWin.reduce((a, w) => a + (w.includes(n) ? 1 : 0), 0);
    }
  });

  const baseMain = (mainPick * mainPick) / mainMax;
  const baseSub = subPick / subMax;
  const ge = (k) => {
    let s = 0;
    for (let i = k; i <= Math.min(mainPick, mainPick); i += 1) s += hyperP(mainMax, mainPick, mainPick, i);
    return s;
  };
  return {
    rounds,
    mainAvg: round(mainHitSum / Math.max(rounds, 1), 3),
    mainAvgBase: round(baseMain, 3),
    mainGe3: round(mainGe3 / Math.max(rounds, 1), 4),
    mainGe3Base: round(ge(3), 4),
    mainGe4: round(mainGe4 / Math.max(rounds, 1), 4),
    mainGe4Base: round(ge(4), 4),
    subRate: round(subHitSum / Math.max(rounds * subPick, 1), 4),
    subRateBase: round(baseSub, 4),
    subAllRate: round(subAllHit / Math.max(rounds, 1), 4)
  };
}

// ---------- 大众重合度 ----------
/**
 * 评估一组号码与大众选号习惯的重合程度，0-100，越高越容易与他人平分奖池。
 * 注意：不改变中奖概率，只影响中奖时的期望奖金。
 */
function crowdScore(main, sub, lastMain, cfg) {
  const { mainMax, mainPick, sumRange } = cfg;
  const lucky = [6, 8, 9, 16, 18, 28];
  let s = 0;
  const reasons = [];

  const birth = main.filter((n) => n <= 31).length;
  if (birth === mainPick) {
    s += mainMax <= 33 ? 12 : 22;
    reasons.push('全部落在生日号区间（≤31），与他人的重合概率最高');
  } else if (birth / mainPick >= 0.8) {
    s += 6;
    reasons.push('大部分号码仍在生日号区间');
  }

  const consec = main.slice(1).filter((n, i) => n - main[i] === 1).length;
  if (consec >= 2) {
    s += 15;
    reasons.push('含两组以上连号，大众也爱这么选');
  } else if (consec === 1) {
    s += 8;
    reasons.push('含一组连号');
  }

  const repeat = lastMain ? main.filter((n) => lastMain.includes(n)).length : 0;
  if (repeat >= 2) {
    s += 12;
    reasons.push(`与上期重号 ${repeat} 个，跟号的人多`);
  } else if (repeat === 1) {
    s += 6;
  }

  const odd = main.filter((n) => n % 2 === 1).length;
  const targetOdd = mainPick % 2 === 0 ? mainPick / 2 : (mainPick + 1) / 2;
  if (odd === targetOdd) {
    s += 8;
    reasons.push('奇偶比例是最常见的均衡形态');
  }

  const zones = [
    main.filter((n) => n <= mainMax / 3).length,
    main.filter((n) => n > mainMax / 3 && n <= (mainMax * 2) / 3).length,
    main.filter((n) => n > (mainMax * 2) / 3).length
  ];
  if (Math.max(...zones) === mainPick) {
    s += 7;
    reasons.push('号码集中在单一区间');
  }

  const tails = {};
  main.forEach((n) => {
    const t = n % 10;
    tails[t] = (tails[t] || 0) + 1;
  });
  if (Math.max(...Object.values(tails)) >= 3) {
    s += 8;
    reasons.push('存在 3 个以上同尾号');
  }

  if (lucky.filter((n) => main.includes(n)).length >= 3) {
    s += 10;
    reasons.push('含 3 个以上吉利号（6/8/9/16/18/28）');
  }

  if (sumRange) {
    const sum = main.reduce((a, b) => a + b, 0);
    if (sum >= sumRange[0] && sum <= sumRange[1]) {
      s += 8;
      reasons.push('和值落在最常见区间');
    }
  }

  const total = Math.min(s, 100);
  const level = total <= 30 ? '低' : total <= 60 ? '中' : '高';
  return { score: total, level, reasons };
}

// 组合枚举
function kComb(pool, k) {
  const out = [];
  const walk = (start, acc) => {
    if (acc.length === k) {
      out.push(acc.slice());
      return;
    }
    for (let i = start; i < pool.length; i += 1) {
      acc.push(pool[i]);
      walk(i + 1, acc);
      acc.pop();
    }
  };
  walk(0, []);
  return out;
}

// 在给定候选池里穷举，挑“大众重合度最低”且参考分靠前的一组
function bestLowCrowd(mainPool, mainPick, subPool, subPick, lastMain, cfg) {
  const mains = kComb(mainPool, mainPick);
  const subs = kComb(subPool, subPick);
  let best = null;
  for (const m of mains) {
    const matter = m.reduce((a, n) => a + (mainPool.length - mainPool.indexOf(n)), 0);
    for (const s of subs) {
      const c = crowdScore(m, s, lastMain, cfg);
      const rank = matter + s.reduce((a, n) => a + (subPool.length - subPool.indexOf(n)), 0);
      const key = c.score * 1000 - rank;
      if (!best || key < best.key) best = { key, main: m, sub: s, crowd: c };
    }
  }
  return best ? { main: best.main.slice().sort((a, b) => a - b), sub: best.sub.slice().sort((a, b) => a - b), crowd: best.crowd } : null;
}

// ---------- 组合集合的覆盖优化 ----------
/**
 * 打分无法预测开奖（回测里参考分与随机基线无显著差异），
 * 但「同一期买的几组号码怎么搭配」是实打实影响中奖率的：
 *  - 副区去重：双色球中蓝球即六等奖，5 组共用 1 个蓝球时至少中一注的概率是 1/16，
 *    5 组各用不同蓝球就是 5/16；大乐透后区对子同理，1/66 → 5/66。
 *  - 主区去重：两组号码重叠越多，等于重复买同一片号，整体覆盖的号码变少。
 * 这两件事不改变单注概率，只提高同等注数下的整体中奖率，可被历史回测直接验证。
 */

// 按权重不放回抽样（零分也给底，避免永远抽不到）
function weightedPick(list, k, rand, weightOf = (x) => Math.max(x.score || 0, 0.5)) {
  const pool = list.slice();
  const out = [];
  while (out.length < k && pool.length) {
    const total = pool.reduce((a, x) => a + weightOf(x), 0);
    let r = rand() * total;
    let idx = pool.length - 1;
    for (let i = 0; i < pool.length; i += 1) {
      r -= weightOf(pool[i]);
      if (r <= 0) {
        idx = i;
        break;
      }
    }
    out.push(pool.splice(idx, 1)[0]);
  }
  return out;
}

// 为 N 组号码分配互不相同的副区组合，优先用参考分靠前的号
function distinctSubs(subScore, groups, subPick, rand) {
  const used = new Set();
  const out = [];
  const poolSize = Math.min(subScore.length, Math.max(10, groups * 2));
  for (let g = 0; g < groups; g += 1) {
    let picked = null;
    for (let attempt = 0; attempt < 60 && !picked; attempt += 1) {
      const cand = weightedPick(subScore.slice(0, poolSize), subPick, rand)
        .map((x) => x.n)
        .sort((a, b) => a - b);
      const key = cand.join('-');
      if (!used.has(key)) {
        used.add(key);
        picked = cand;
      }
    }
    if (!picked) {
      // 兜底：顺序扫描一个没用过的组合
      const nums = subScore.map((x) => x.n);
      const all = kComb(nums.slice(0, poolSize), subPick);
      const found = all.find((c) => !used.has(c.join('-')));
      picked = found || nums.slice(0, subPick);
      used.add(picked.join('-'));
    }
    out.push(picked);
  }
  return out;
}

// 主区覆盖：把超出 maxOverlap 的重叠号，换成该组候选池里还没被前面组使用的号。
// 只与「已处理完的前面组」比较：后面的组轮到自己做去重时会避开前面的，
// 如果同时要求避开所有组，候选池很容易耗尽，导致重叠压不下来。
function diversifyMains(groups, poolOf, maxOverlap) {
  const usedBefore = (n, selfIdx) => groups.some((g, idx) => idx < selfIdx && g.includes(n));
  for (let i = 1; i < groups.length; i += 1) {
    for (let iter = 0; iter < 25; iter += 1) {
      let worst = null;
      for (let j = 0; j < i; j += 1) {
        const inter = groups[i].filter((n) => groups[j].includes(n));
        if (inter.length > maxOverlap && (!worst || inter.length > worst.length)) worst = inter;
      }
      if (!worst) break;
      const drop = worst[worst.length - 1];
      const cand = poolOf(i).find((n) => !groups[i].includes(n) && !usedBefore(n, i));
      if (cand == null) break;
      groups[i] = groups[i].filter((n) => n !== drop).concat(cand).sort((a, b) => a - b);
    }
  }
  return groups;
}

// 一组号码与其他组的最大主区重叠数（回测与页面共用）
function maxOverlapOf(groups) {
  let m = 0;
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      m = Math.max(m, groups[i].filter((n) => groups[j].includes(n)).length);
    }
  }
  return m;
}

module.exports = {
  chiSquare,
  bayesInterval,
  hyperP,
  backtest,
  crowdScore,
  bestLowCrowd,
  kComb,
  round,
  weightedPick,
  distinctSubs,
  diversifyMains,
  maxOverlapOf
};

