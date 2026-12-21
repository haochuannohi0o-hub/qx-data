/**
 * 抓取超级大乐透近 5 年开奖数据（中国体彩官网公开接口），
 * 构建期算好频次 / 遗漏 / 热度 / 本期参考，写入 src/packageSlotto/data/slotto.ts。
 * 用法：node scripts/fetch-slotto.js
 * 抓取失败时保留现有文件，不阻断构建。
 *
 * 规则：前区 1-35 选 5，后区 1-12 选 2；每周一、三、六 21:25 开奖。
 */
const fs = require('fs');
const path = require('path');
const core = require('./lotto-core');
const modelLib = require('./lotto-model');
const crowdModel = require('./crowd-model');

const API = 'https://webapi.sporttery.cn/gateway/lottery/getHistoryPageListV1.qry';
// 小程序内嵌数据（构建期用）。云端运行没有小程序目录时自动跳过。
// 不能写死相对路径：本脚本可能经软链（workspace/football-analyst -> 真实仓库）调用，
// __dirname 会被解析成真实路径，导致定位不到小程序目录而静默跳过（内置数据长期不更新）。
function findMiniappDir() {
  const cands = [];
  if (process.env.MINIAPP_DIR) cands.push(process.env.MINIAPP_DIR);
  cands.push(process.cwd());
  let d = __dirname;
  for (let i = 0; i < 8; i += 1) {
    cands.push(path.join(d, 'football-miniapp'));
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return cands.find((p) => p && fs.existsSync(path.join(p, 'src', 'packageSlotto'))) || null;
}
const MINIAPP_DIR = findMiniappDir();
const OUT = MINIAPP_DIR
  ? path.join(MINIAPP_DIR, 'src', 'packageSlotto', 'data', 'slotto.ts')
  : path.join(__dirname, '.slotto.ts.skip');
const YEARS = 5;
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  Referer: 'https://www.sporttery.cn/',
  Accept: 'application/json, text/plain, */*'
};

const round = (n, d = 1) => Number(Number(n || 0).toFixed(d));
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const num = (s) => Number(String(s || '').replace(/[,\s]/g, '')) || 0;

async function fetchPage(pageNo, attempt = 1) {
  const qs = new URLSearchParams({
    gameNo: '85',
    provinceId: '0',
    pageSize: '100',
    isVerify: '1',
    pageNo: String(pageNo),
    // 破 CDN 缓存：开奖后分页快照会错位，导致少一期 / 重复一期
    _t: String(Date.now())
  });
  const res = await fetch(`${API}?${qs.toString()}`, { headers: HEADERS });
  if (!res.ok) {
    // 403/429 多见于云端 IP 的瞬时风控，退避重试 3 次
    if ((res.status === 403 || res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 1500 * attempt));
      return fetchPage(pageNo, attempt + 1);
    }
    throw new Error(`HTTP ${res.status}`);
  }
  const json = await res.json();
  if (!json.success || !json.value) throw new Error(json.errorMessage || '接口返回异常');
  return json.value;
}

// 备用源：500.com 大乐透历史页（体彩官网对云端 IP 整段 WAF 403 时兜底）
// 列结构：序号 | 期号 | 前区5球 | 后区2球 | 销售额 | 一等奖注数 | 一等奖奖金 | 二等奖注数 | 二等奖奖金 | 奖池 | 开奖日期
async function fetchDraws500() {
  const cutoff = new Date();
  cutoff.setFullYear(cutoff.getFullYear() - YEARS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  const yy = String(new Date().getFullYear()).slice(2);
  const start = `${Number(yy) - YEARS}001`;
  const end = `${yy}999`;
  const url = `https://datachart.500.com/dlt/history/newinc/history.php?start=${start}&end=${end}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': HEADERS['User-Agent'],
      Referer: 'https://datachart.500.com/dlt/',
      Accept: 'text/html,application/xhtml+xml'
    }
  });
  if (!res.ok) throw new Error(`500.com HTTP ${res.status}`);
  const html = await res.text();
  const rows = [];
  const trRe = /<tr class="t_tr1">([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(html)) !== null) {
    const cells = [];
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
    let c;
    while ((c = tdRe.exec(m[1])) !== null) {
      cells.push(c[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim());
    }
    if (cells.length < 16 || !/^\d{5}$/.test(cells[1])) continue;
    const date = cells[15].slice(0, 10);
    if (!date || date < cutoffStr) continue;
    const nums = cells.slice(2, 9).map((x) => Number(x));
    if (nums.length !== 7 || nums.some((n) => !Number.isFinite(n))) continue;
    const front = nums.slice(0, 5).sort((a, b) => a - b);
    const back = nums.slice(5, 7).sort((a, b) => a - b);
    if (front.some((n) => n < 1 || n > 35) || back.some((n) => n < 1 || n > 12)) continue;
    rows.push({
      i: cells[1],
      d: date,
      f: front,
      b: back,
      s: num(cells[9]),
      p: num(cells[14]),
      w: num(cells[10]),
      wm: num(cells[11]),
      w2: num(cells[12]),
      wm2: num(cells[13]),
      rg: ''
    });
  }
  return rows.sort((a, b) => a.i.localeCompare(b.i));
}

async function fetchDrawsSporttery() {
  const cutoff = new Date();
  cutoff.setFullYear(cutoff.getFullYear() - YEARS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);

  let page = 1;
  let pages = 1;
  const rows = [];
  while (page <= pages && page <= 40) {
    // 连续快速翻页会被云端 IP 的风控限流（403）：第 2 页起留出间隔
    if (page > 1) await new Promise((r) => setTimeout(r, 900));
    const value = await fetchPage(page);
    pages = value.pages || 1;
    for (const r of value.list || []) {
      const date = String(r.lotteryDrawTime || '').slice(0, 10);
      if (!date || date < cutoffStr) continue;
      const nums = String(r.lotteryDrawResult || '')
        .trim()
        .split(/\s+/)
        .map((x) => Number(x));
      if (nums.length !== 7) continue;
      const front = nums.slice(0, 5).sort((a, b) => a - b);
      const back = nums.slice(5, 7).sort((a, b) => a - b);
      if (front.some((n) => n < 1 || n > 35) || back.some((n) => n < 1 || n > 12)) continue;
      const levels = r.prizeLevelList || [];
      const lv1 = levels.find((g) => String(g.prizeLevel || '').indexOf('一等奖') === 0) || {};
      const lv2 = levels.find((g) => String(g.prizeLevel || '').indexOf('二等奖') === 0) || {};
      rows.push({
        i: String(r.lotteryDrawNum || ''),
        d: date,
        f: front,
        b: back,
        s: num(r.totalSaleAmount),
        p: num(r.poolBalanceAfterdraw),
        w: num(lv1.stakeCount),
        wm: num(lv1.stakeAmount),
        w2: num(lv2.stakeCount),
        wm2: num(lv2.stakeAmount),
        rg: ''
      });
    }
    const oldest = (value.list || []).slice(-1)[0];
    if (oldest && String(oldest.lotteryDrawTime || '').slice(0, 10) < cutoffStr) break;
    page += 1;
  }
  return rows.sort((a, b) => a.i.localeCompare(b.i));
}

async function fetchDraws() {
  try {
    const rows = await fetchDrawsSporttery();
    if (rows.length >= 100) return rows;
    throw new Error(`体彩接口数据不足（${rows.length} 期）`);
  } catch (e) {
    console.error(`[fetch-slotto] 体彩官网接口失败（${e.message}），改用 500.com 历史数据兜底`);
    return fetchDraws500();
  }
}

// 号码统计：频次取窗口内，遗漏取全量（截至最新一期）
function statWindow(all, win) {
  const list = win ? all.slice(-win) : all;
  const total = list.length || 1;
  const build = (max, pick) => {
    const out = [];
    for (let n = 1; n <= max; n += 1) {
      let count = 0;
      let gap = 0;
      let maxGap = 0;
      list.forEach((draw) => {
        if (pick(draw).includes(n)) {
          count += 1;
          gap = 0;
        } else {
          gap += 1;
          if (gap > maxGap) maxGap = gap;
        }
      });
      let curGap = 0;
      for (let k = all.length - 1; k >= 0; k -= 1) {
        if (pick(all[k]).includes(n)) break;
        curGap += 1;
      }
      const recent = all.slice(-20).filter((d) => pick(d).includes(n)).length;
      out.push({ n, c: count, p: round(count / total, 4), gap: curGap, maxGap, recent });
    }
    return out;
  };
  return {
    total: list.length,
    front: build(35, (d) => d.f),
    back: build(12, (d) => d.b)
  };
}

function norm(arr, key) {
  const vals = arr.map((x) => x[key]);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  return arr.map((x) => (x[key] - min) / span);
}

// 参考分 = 0.5 × 标准化频次 + 0.3 × 遗漏回补 + 0.2 × 近 20 期热度
function scoreList(stats, allTotal) {
  const freqN = norm(stats, 'p');
  const gapN = stats.map((s) => {
    const avg = allTotal / Math.max(s.c, 1);
    return clamp(s.gap / Math.max(avg * 1.6, 1), 0, 1);
  });
  const recentN = norm(stats, 'recent');
  return stats
    .map((s, i) => ({
      n: s.n,
      score: round((0.5 * freqN[i] + 0.3 * gapN[i] + 0.2 * recentN[i]) * 100, 1),
      p: s.p,
      gap: s.gap,
      maxGap: s.maxGap,
      recent: s.recent
    }))
    .sort((a, b) => b.score - a.score);
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
// 大乐透每周一、三、六 21:25 开奖
function nextDrawDate(lastDate) {
  const d = new Date(`${lastDate}T00:00:00`);
  for (let k = 1; k <= 7; k += 1) {
    const t = new Date(d.getTime() + k * 86400000);
    const w = t.getDay();
    if (w === 1 || w === 3 || w === 6) {
      return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
    }
  }
  return lastDate;
}

function nextIssue(code, nextDate) {
  const year = Number(String(code).slice(0, 2));
  const seq = Number(String(code).slice(2)) + 1;
  const newYear = Number(nextDate.slice(2, 4));
  const yearPart = newYear > year ? newYear : year;
  const finalSeq = newYear > year ? 1 : seq;
  return `${yearPart}${String(finalSeq).padStart(3, '0')}`;
}

const sumOf = (arr) => arr.reduce((a, b) => a + b, 0);
const oddEven = (arr) => `${arr.filter((n) => n % 2 === 1).length}:${arr.filter((n) => n % 2 === 0).length}`;
const zoneRatio = (arr) =>
  [
    arr.filter((n) => n <= 12).length,
    arr.filter((n) => n > 12 && n <= 24).length,
    arr.filter((n) => n > 24).length
  ].join(':');

// 期号当随机种子：历史权重占绝对主导，不引入期号轮换的话，单期开奖几乎改不动排名，
// 会出现「期号变了、推荐组合几十期一模一样」的观感。这里在参考分靠前的号码里按期号加权抽样。
function seededRand(seed) {
  let a = Number(seed) || 1;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < String(str).length; i += 1) {
    h ^= String(str).charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function buildCombos(frontScore, backScore, lastFront = [], issue = '', optimize = true) {
  const byN = new Map(frontScore.map((x) => [x.n, x]));
  const rand = seededRand(hashSeed(`front-${issue}`));

  // 1) 热度组合：前区参考分前 10 加权抽 5 + 后区前 6 抽 2
  const hot = weightedPick(frontScore.slice(0, 10), 5, rand).map((x) => x.n).sort((a, b) => a - b);
  const hotBack = weightedPick(backScore.slice(0, 6), 2, rand).map((x) => x.n).sort((a, b) => a - b);

  // 2) 区间均衡：前区三区各取，后区一小一大
  const zones = [
    frontScore.filter((x) => x.n <= 12),
    frontScore.filter((x) => x.n > 12 && x.n <= 24),
    frontScore.filter((x) => x.n > 24)
  ];
  const balanced = [
    ...weightedPick(zones[0].slice(0, 6), 2, rand).map((x) => x.n),
    ...weightedPick(zones[1].slice(0, 6), 2, rand).map((x) => x.n),
    ...weightedPick(zones[2].slice(0, 6), 1, rand).map((x) => x.n)
  ].sort((a, b) => a - b);
  const small = backScore.filter((x) => x.n <= 6);
  const big = backScore.filter((x) => x.n > 6);
  const balancedBack = [
    ...weightedPick(small.slice(0, 4), 1, rand).map((x) => x.n),
    ...weightedPick(big.slice(0, 4), 1, rand).map((x) => x.n)
  ].sort((a, b) => a - b);

  // 3) 遗漏回补：前区遗漏最大的 10 个里按遗漏抽 5 + 后区遗漏前 6 抽 2
  const cold = weightedPick(
    [...frontScore].sort((a, b) => b.gap - a.gap).slice(0, 10),
    5,
    rand,
    (x) => Math.max(x.gap, 1)
  ).map((x) => x.n).sort((a, b) => a - b);
  const coldBack = weightedPick(
    [...backScore].sort((a, b) => b.gap - a.gap).slice(0, 6),
    2,
    rand,
    (x) => Math.max(x.gap, 1)
  ).map((x) => x.n).sort((a, b) => a - b);

  const combos = [
    { name: '热度组合', front: hot, back: hotBack, note: '参考分前 10 加权抽样，每期随期号轮换' },
    { name: '区间均衡', front: balanced, back: balancedBack, note: '前区三区分散，后区一小一大' },
    { name: '遗漏回补', front: cold, back: coldBack, note: '长期未出的号码加权抽样，每期不同' }
  ];

  // 4) 避开大众：在参考分前 12 的前区里穷举，挑与大众选号重合度最低的一组
  const low = core.bestLowCrowd(
    frontScore.slice(0, 12).map((x) => x.n),
    5,
    backScore.slice(0, 6).map((x) => x.n),
    2,
    lastFront,
    { mainMax: 35, mainPick: 5, sumRange: [70, 110] }
  );
  if (low) {
    combos.push({
      name: '避开大众',
      front: low.main,
      back: low.sub,
      note: '同样随机，但更少人与你平分奖池'
    });
  }

  // 5) 随手一组：不参与任何打分与筛选，按期号随机（同一期刷新结果不变）
  const casualRand = seededRand(hashSeed(`casual-${issue}`));
  const casualFront = weightedPick(
    Array.from({ length: 35 }, (_, i) => ({ n: i + 1, score: 1 })),
    5,
    casualRand
  ).map((x) => x.n).sort((a, b) => a - b);
  const casualBack = weightedPick(
    Array.from({ length: 12 }, (_, i) => ({ n: i + 1, score: 1 })),
    2,
    casualRand
  ).map((x) => x.n).sort((a, b) => a - b);
  combos.push({
    name: '随手一组',
    front: casualFront,
    back: casualBack,
    note: '不依据任何模型，纯随手选的，中奖概率与其他组合完全一样',
    personal: true
  });

  // 6) 组合集合优化：5 组后区对子互不相同，前区两两重叠不超过 2 个。
  // 后区全中概率从 1/66 提升到 5/66，前区重叠变少则同等注数覆盖更多号码。
  // optimize=false 时保留旧行为（后区可重复、前区不去重），供回测做对照
  if (optimize) {
    const mains = combos.map((c) => c.front);
    const pools = [
      frontScore.map((x) => x.n),
      [...zones[0], ...zones[1], ...zones[2]].map((x) => x.n),
      [...frontScore].sort((a, b) => b.gap - a.gap).map((x) => x.n),
      frontScore.map((x) => x.n),
      Array.from({ length: 35 }, (_, i) => i + 1)
    ];
    core.diversifyMains(mains, (i) => pools[i] || frontScore.map((x) => x.n), 2);
    const subs = core.distinctSubs(backScore, combos.length, 2, rand);
    combos.forEach((c, i) => {
      c.front = mains[i];
      c.back = subs[i];
    });
  }

  return combos.map((c) => ({
    ...c,
    sum: sumOf(c.front),
    oddEven: oddEven(c.front),
    zone: zoneRatio(c.front),
    score: round(
      c.front.reduce((a, n) => a + ((byN.get(n) || {}).score || 0), 0) / Math.max(c.front.length, 1),
      1
    ),
    crowd: core.crowdScore(c.front, c.back, lastFront, { mainMax: 35, mainPick: 5, sumRange: [70, 110] })
  }));
}

function build(draws, prev = null) {
  const latest = draws[draws.length - 1];
  const all = statWindow(draws, 0);
  const frontScore = scoreList(all.front, all.total);
  const backScore = scoreList(all.back, all.total);
  const date = nextDrawDate(latest.d);

  // 贝叶斯后验区间（仅全量窗口，供概率页区间展示）
  const frontB = core.bayesInterval(
    all.front.map((x) => x.c),
    all.total
  );
  const backB = core.bayesInterval(
    all.back.map((x) => x.c),
    all.total
  );
  all.front.forEach((x, i) => {
    x.lo = frontB[i].lo;
    x.hi = frontB[i].hi;
  });
  all.back.forEach((x, i) => {
    x.lo = backB[i].lo;
    x.hi = backB[i].hi;
  });

  // 逻辑回归模型：预测每个号码下一期出现概率，并做滚动回测
  const model = modelLib.fit(draws, {
    mainMax: 35,
    mainPick: 5,
    subMax: 12,
    subPick: 2,
    mainOf: (d) => d.f,
    subOf: (d) => d.b
  });
  const frontMp = new Map(model.main.next.map((x) => [x.n, x.p]));
  const backMp = new Map(model.sub.next.map((x) => [x.n, x.p]));
  frontScore.forEach((s) => {
    s.mp = frontMp.get(s.n) ?? s.p;
  });
  backScore.forEach((s) => {
    s.mp = backMp.get(s.n) ?? s.p;
  });
  // 上一版推荐在这一期开奖里的命中：prev.predict.issue 正好等于刚开出的期号才统计
  const prevPred = prev && prev.predict ? prev.predict : null;
  const lastHit =
    prevPred && Array.isArray(prevPred.combos) && String(prevPred.issue) === String(latest.i)
      ? {
          issue: latest.i,
          front: latest.f,
          back: latest.b,
          combos: prevPred.combos.map((c) => ({
            name: c.name,
            frontHits: (c.front || []).filter((n) => latest.f.includes(n)),
            backHits: (c.back || []).filter((n) => latest.b.includes(n))
          }))
        }
      : null;

  return {
    generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
    range: { from: draws[0].d, to: latest.d, total: draws.length },
    stats: { all, r100: statWindow(draws, 100), r30: statWindow(draws, 30) },
    // 卡方拟合优度：检验号码分布是否偏离均匀随机
    test: {
      front: core.chiSquare(
        all.front.map((x) => x.c),
        (all.total * 5) / 35
      ),
      back: core.chiSquare(
        all.back.map((x) => x.c),
        (all.total * 2) / 12
      )
    },
    // 滚动回测：参考分组合 vs 随机基线
    backtest: core.backtest(draws, {
      mainMax: 35,
      mainPick: 5,
      subMax: 12,
      subPick: 2,
      mainOf: (d) => d.f,
      subOf: (d) => d.b,
      minHistory: 200
    }),
    // 逻辑回归模型结果（含自身回测与 Brier 校准）
    model: {
      trainedAt: model.trainedAt,
      featureNames: model.featureNames,
      retrainEvery: model.retrainEvery,
      trainWindow: model.trainWindow,
      main: model.main,
      sub: model.sub
    },
    // 大众选号密度模型：只用于低重合度机选，不改变中奖概率
    popularity: crowdModel.fitPopularity(draws, {
      mainMax: 35,
      mainPick: 5,
      subMax: 12,
      subPick: 2,
      mainOf: (d) => d.f,
      subOf: (d) => d.b
    }),
    // 开奖后校准：滚动时间外验证模型能否识别「少人平分」的组合
    calibration: crowdModel.calibrateRolling(draws, {
      mainMax: 35,
      mainPick: 5,
      subMax: 12,
      subPick: 2,
      mainOf: (d) => d.f,
      subOf: (d) => d.b
    }),
    predict: (() => {
      const combos = buildCombos(frontScore, backScore, latest.f, latest.i);
      const distinctSub = new Set(combos.map((c) => c.back.join('-'))).size;
      return {
        issue: nextIssue(latest.i, date),
        date: `${date} ${WEEK[new Date(`${date}T00:00:00`).getDay()]}`,
        lastIssue: latest.i,
        lastDate: latest.d,
        front: frontScore,
        back: backScore,
        combos,
        // 覆盖优化指标：后区对子去重数、前区最大重叠、至少后区全中的概率
        coverage: {
          groups: combos.length,
          distinctSub,
          maxMainOverlap: core.maxOverlapOf(combos.map((c) => c.front)),
          subChance: round(distinctSub / 66, 4),
          baseSubChance: round(1 / 66, 4)
        },
        // 上期推荐在这一期的命中，证明推荐随开奖滚动
        lastHit
      };
    })(),
    draws
  };
}

async function main() {
  const draws = await fetchDraws();
  if (draws.length < 100) throw new Error(`数据不足（${draws.length} 期）`);
  // 读上一版产物，用于算「上期推荐命中」
  const SITE_JSON = path.join(__dirname, '..', '..', 'data', 'slotto.json');
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(SITE_JSON, 'utf8'));
  } catch (e) {
    prev = null;
  }
  const data = build(draws, prev);

  const out = `// 由 scripts/fetch-slotto.js 自动生成，勿手改
// 数据区间 ${data.range.from} ~ ${data.range.to}，共 ${data.range.total} 期
// 数据来源：中国体育彩票官网公开开奖公告

import { SlottoData } from '../types';

export const SLOTTO_DATA: SlottoData = ${JSON.stringify(data)};

export const SLOTTO_GENERATED_AT = '${data.generatedAt}';
`;
  // 云端没有小程序目录，跳过内嵌产物，只写线上 JSON
  if (fs.existsSync(path.dirname(OUT))) fs.writeFileSync(OUT, out);
  // 同步输出一份 JSON 到数据站点目录，供小程序运行时在线更新（deploy_site.sh 会一起发布）
  if (fs.existsSync(path.dirname(SITE_JSON))) fs.writeFileSync(SITE_JSON, JSON.stringify(data));
  console.log(
    `[fetch-slotto] ${data.range.from}~${data.range.to} 共 ${data.range.total} 期；下期 ${data.predict.issue}（${data.predict.date}）；文件 ${(out.length / 1024).toFixed(0)}KB`
  );
  console.log(
    `[fetch-slotto] 前区 Top5 ${data.predict.front
      .slice(0, 5)
      .map((x) => x.n)
      .join(',')}；后区 Top3 ${data.predict.back
      .slice(0, 3)
      .map((x) => x.n)
      .join(',')}`
  );
}

if (require.main === module) {
  main().catch((e) => {
    // 失败必须可见：非零退出码让调用方（云端 handler / 定时任务）判定为失败，而不是静默保留旧数据
    console.error('[fetch-slotto] 抓取失败，保留现有数据文件：', e.message);
    process.exitCode = 1;
  });
}

// 供回测脚本复用（不触发抓取）
module.exports = { statWindow, scoreList, buildCombos, build };
