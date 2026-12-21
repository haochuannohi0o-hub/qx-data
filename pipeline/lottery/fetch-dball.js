/**
 * 抓取双色球近 5 年开奖数据（中国福彩官网公开接口），
 * 构建期算好频次 / 遗漏 / 热度 / 本期参考，写入 src/packageDball/data/dball.ts。
 * 用法：node scripts/fetch-dball.js
 * 抓取失败时保留现有文件，不阻断构建。
 */
const fs = require('fs');
const path = require('path');
const core = require('./lotto-core');
const modelLib = require('./lotto-model');
const crowdModel = require('./crowd-model');

const API = 'https://www.cwl.gov.cn/cwl_admin/front/cwlkj/search/kjxx/findDrawNotice';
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
  return cands.find((p) => p && fs.existsSync(path.join(p, 'src', 'packageDball'))) || null;
}
const MINIAPP_DIR = findMiniappDir();
const OUT = MINIAPP_DIR
  ? path.join(MINIAPP_DIR, 'src', 'packageDball', 'data', 'dball.ts')
  : path.join(__dirname, '.dball.ts.skip');
const YEARS = 5;
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  Referer: 'https://www.cwl.gov.cn/ygkj/wqkjgg/',
  Accept: 'application/json, text/plain, */*'
};

const round = (n, d = 1) => Number(Number(n || 0).toFixed(d));
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

async function fetchPage(pageNo) {
  const qs = new URLSearchParams({
    name: 'ssq',
    issueCount: '',
    issueStart: '',
    issueEnd: '',
    dayStart: '',
    dayEnd: '',
    pageNo: String(pageNo),
    pageSize: '100',
    week: '',
    systemType: 'PC',
    // 官网分页接口有 CDN 缓存：新一期开奖后 page1 仍可能是旧快照，
    // 会和后续页错位（表现为少一期 + 重复一期），带时间戳破缓存
    _t: String(Date.now())
  });
  const res = await fetch(`${API}?${qs.toString()}`, { headers: HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.state !== 0) throw new Error(json.message || '接口返回异常');
  return json;
}

async function fetchDraws() {
  const cutoff = new Date();
  cutoff.setFullYear(cutoff.getFullYear() - YEARS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);

  let page = 1;
  let pageNum = 1;
  const rows = [];
  while (page <= pageNum && page <= 40) {
    const json = page === 1 ? await fetchPage(1) : await fetchPage(page);
    pageNum = json.pageNum || 1;
    for (const r of json.result || []) {
      const date = String(r.date || '').slice(0, 10);
      if (!date || date < cutoffStr) continue;
      const red = String(r.red || '')
        .split(',')
        .map((x) => Number(x))
        .filter((x) => x > 0);
      const blue = Number(r.blue);
      if (red.length !== 6 || !blue) continue;
      const g1 = (r.prizegrades || []).find((g) => Number(g.type) === 1) || {};
      const g2 = (r.prizegrades || []).find((g) => Number(g.type) === 2) || {};
      rows.push({
        i: String(r.code || ''),
        d: date,
        r: red.sort((a, b) => a - b),
        b: blue,
        s: Number(r.sales || 0),
        p: Number(r.poolmoney || 0),
        w: Number(g1.typenum || 0),
        wm: Number(g1.typemoney || 0),
        // 二等奖注数：大众选号密度模型的主要观测（比一等奖注数样本大、噪声小）
        w2: Number(g2.typenum || 0),
        wm2: Number(g2.typemoney || 0),
        rg: String(r.content || '').replace(/\s+/g, '')
      });
    }
    const oldest = (json.result || []).slice(-1)[0];
    if (oldest && String(oldest.date || '').slice(0, 10) < cutoffStr) break;
    page += 1;
  }
  // 按期号升序（旧 → 新）
  return rows.sort((a, b) => a.i.localeCompare(b.i));
}

// 号码统计：频次取窗口内，遗漏取全量（截至最新一期）
function statWindow(all, win) {
  const list = win ? all.slice(-win) : all;
  const total = list.length || 1;
  const build = (max, pick) => {
    const out = [];
    for (let n = 1; n <= max; n += 1) {
      let count = 0;
      let last = -1;
      let gap = 0;
      let maxGap = 0;
      list.forEach((draw, idx) => {
        if (pick(draw).includes(n)) {
          count += 1;
          last = idx;
          gap = 0;
        } else {
          gap += 1;
          if (gap > maxGap) maxGap = gap;
        }
      });
      // 当前遗漏按全量数据算（截至最新一期）
      let curGap = 0;
      for (let k = all.length - 1; k >= 0; k -= 1) {
        if (pick(all[k]).includes(n)) break;
        curGap += 1;
      }
      const recent = all.slice(-20).filter((d) => pick(d).includes(n)).length;
      out.push({
        n,
        c: count,
        p: round(count / total, 4),
        gap: curGap,
        maxGap,
        recent
      });
    }
    return out;
  };
  return {
    total: list.length,
    red: build(33, (d) => d.r),
    blue: build(16, (d) => [d.b])
  };
}

function norm(arr, key, invert = false) {
  const vals = arr.map((x) => x[key]);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  return arr.map((x) => {
    const v = (x[key] - min) / span;
    return invert ? 1 - v : v;
  });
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

const WEEKDAY_CN = ['日', '一', '二', '三', '四', '五', '六'];
// 双色球每周二、四、日 21:15 开奖
function nextDrawDate(lastDate) {
  const d = new Date(`${lastDate}T00:00:00`);
  for (let k = 1; k <= 7; k += 1) {
    const t = new Date(d.getTime() + k * 86400000);
    const w = t.getDay();
    if (w === 2 || w === 4 || w === 0) {
      return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
    }
  }
  return lastDate;
}

function nextIssue(code, nextDate) {
  const year = Number(String(code).slice(0, 4));
  const seq = Number(String(code).slice(4)) + 1;
  const newYear = Number(nextDate.slice(0, 4));
  const yearPart = newYear > year ? newYear : year;
  const finalSeq = newYear > year ? 1 : seq;
  return `${yearPart}${String(finalSeq).padStart(3, '0')}`;
}

const sumOf = (arr) => arr.reduce((a, b) => a + b, 0);
const oddEven = (arr) => `${arr.filter((n) => n % 2 === 1).length}:${arr.filter((n) => n % 2 === 0).length}`;
const zoneRatio = (arr) =>
  [
    arr.filter((n) => n <= 11).length,
    arr.filter((n) => n > 11 && n <= 22).length,
    arr.filter((n) => n > 22).length
  ].join(':');

// 期号当随机种子：历史权重占绝对主导，不引入期号轮换的话，单期开奖几乎改不动排名，
// 会出现「期号变了、推荐组合几十期一模一样」的观感。这里在参考分靠前的号码里按期号加权抽样，
// 既尊重统计，又保证每期不同。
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

// 按权重不放回抽样：权重取 score（或 gap），零分也给一点底，避免永远抽不到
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

function buildCombos(redScore, blueScore, lastRed = [], issue = '', optimize = true) {
  const byN = new Map(redScore.map((x) => [x.n, x]));
  const rand = seededRand(String(issue).slice(-6) || 1);
  const pickTop = (pool, k) => pool.slice(0, k).map((x) => x.n);

  // 1) 热度组合：参考分前 12 里加权抽 6（每期随期号变化）
  const hot = weightedPick(redScore.slice(0, 12), 6, rand).map((x) => x.n).sort((a, b) => a - b);

  // 2) 区间均衡：三个区间各取 2 个分数最高的区间候选
  const zones = [
    redScore.filter((x) => x.n <= 11),
    redScore.filter((x) => x.n > 11 && x.n <= 22),
    redScore.filter((x) => x.n > 22)
  ];
  const balanced = [
    ...weightedPick(zones[0].slice(0, 6), 2, rand).map((x) => x.n),
    ...weightedPick(zones[1].slice(0, 6), 2, rand).map((x) => x.n),
    ...weightedPick(zones[2].slice(0, 6), 2, rand).map((x) => x.n)
  ].sort((a, b) => a - b);

  // 3) 遗漏回补：遗漏最大的 10 个里按遗漏加权抽 6
  const cold = weightedPick(
    [...redScore].sort((a, b) => b.gap - a.gap).slice(0, 10),
    6,
    rand,
    (x) => Math.max(x.gap, 1)
  ).map((x) => x.n).sort((a, b) => a - b);

  const bestBlue = blueScore[0] ? blueScore[0].n : 1;
  const secondBlue = blueScore[1] ? blueScore[1].n : bestBlue;

  const combos = [
    { name: '热度组合', reds: hot, blue: bestBlue, note: '参考分前 12 加权抽样，每期随期号轮换' },
    { name: '区间均衡', reds: balanced, blue: secondBlue, note: '三区各 2 个，和值更居中' },
    { name: '遗漏回补', reds: cold, blue: bestBlue, note: '长期未出的号码加权抽样，每期不同' }
  ];

  // 4) 避开大众：在参考分前 12 的红球里穷举，挑与大众选号重合度最低的一组
  const low = core.bestLowCrowd(
    redScore.slice(0, 12).map((x) => x.n),
    6,
    blueScore.slice(0, 6).map((x) => x.n),
    1,
    lastRed,
    { mainMax: 33, mainPick: 6, sumRange: [80, 120] }
  );
  if (low) {
    combos.push({
      name: '避开大众',
      reds: low.main,
      blue: low.sub[0],
      note: '同样随机，但更少人与你平分奖池'
    });
  }

  // 5) 随手一组：不参与任何打分与筛选，按期号随机（同一期刷新结果不变）
  const casualRand = seededRand(`casual-${issue}`);
  const casualReds = weightedPick(
    Array.from({ length: 33 }, (_, i) => ({ n: i + 1, score: 1 })),
    6,
    casualRand
  ).map((x) => x.n).sort((a, b) => a - b);
  combos.push({
    name: '随手一组',
    reds: casualReds,
    blue: Math.floor(casualRand() * 16) + 1,
    note: '不依据任何模型，纯随手选的，中奖概率与其他组合完全一样',
    personal: true
  });

  // 6) 组合集合优化：5 组蓝球互不相同，红球两两重叠不超过 2 个。
  // 打分本身没有超额收益，但「至少中一个蓝球」的概率从 1/16 提升到 5/16，
  // 红球重叠变少则同等注数覆盖更多号码，这两件事可以被回测直接验证。
  // optimize=false 时保留旧行为（蓝球重复、主区不去重），供回测做对照。
  if (optimize) {
    const mains = combos.map((c) => c.reds);
    const pools = [
      redScore.map((x) => x.n),
      [...zones[0], ...zones[1], ...zones[2]].map((x) => x.n),
      [...redScore].sort((a, b) => b.gap - a.gap).map((x) => x.n),
      redScore.map((x) => x.n),
      Array.from({ length: 33 }, (_, i) => i + 1)
    ];
    core.diversifyMains(mains, (i) => pools[i] || redScore.map((x) => x.n), 2);
    const subs = core.distinctSubs(blueScore, combos.length, 1, rand);
    combos.forEach((c, i) => {
      c.reds = mains[i];
      c.blue = subs[i][0];
    });
  }

  return combos.map((c) => ({
    ...c,
    sum: sumOf(c.reds),
    oddEven: oddEven(c.reds),
    zone: zoneRatio(c.reds),
    score: round(
      c.reds.reduce((a, n) => a + ((byN.get(n) || {}).score || 0), 0) / Math.max(c.reds.length, 1),
      1
    ),
    // 大众重合度：越低越不容易与他人平分奖池（不改变中奖概率）
    crowd: core.crowdScore(c.reds, [c.blue], lastRed, { mainMax: 33, mainPick: 6, sumRange: [80, 120] })
  }));
}

function build(draws, prev = null) {
  const latest = draws[draws.length - 1];
  const all = statWindow(draws, 0);
  const redScore = scoreList(all.red, all.total);
  const blueScore = scoreList(all.blue, all.total);
  const date = nextDrawDate(latest.d);

  // 贝叶斯后验区间（仅全量窗口，供概率页区间展示）
  const redB = core.bayesInterval(
    all.red.map((x) => x.c),
    all.total
  );
  const blueB = core.bayesInterval(
    all.blue.map((x) => x.c),
    all.total
  );
  all.red.forEach((x, i) => {
    x.lo = redB[i].lo;
    x.hi = redB[i].hi;
  });
  all.blue.forEach((x, i) => {
    x.lo = blueB[i].lo;
    x.hi = blueB[i].hi;
  });

  // 逻辑回归模型：预测每个号码下一期出现概率，并做滚动回测
  const model = modelLib.fit(draws, {
    mainMax: 33,
    mainPick: 6,
    subMax: 16,
    subPick: 1,
    mainOf: (d) => d.r,
    subOf: (d) => [d.b]
  });
  const redMp = new Map(model.main.next.map((x) => [x.n, x.p]));
  const blueMp = new Map(model.sub.next.map((x) => [x.n, x.p]));
  redScore.forEach((s) => {
    s.mp = redMp.get(s.n) ?? s.p;
  });
  blueScore.forEach((s) => {
    s.mp = blueMp.get(s.n) ?? s.p;
  });

  // 上一版推荐在这一期开奖里的命中：prev.predict.issue 正好等于刚开出的期号才统计
  const prevPred = prev && prev.predict ? prev.predict : null;
  const lastHit =
    prevPred && Array.isArray(prevPred.combos) && String(prevPred.issue) === String(latest.i)
      ? {
          issue: latest.i,
          red: latest.r,
          blue: latest.b,
          combos: prevPred.combos.map((c) => ({
            name: c.name,
            redHits: (c.reds || []).filter((n) => latest.r.includes(n)),
            blueHit: c.blue === latest.b
          }))
        }
      : null;

  return {
    generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
    range: { from: draws[0].d, to: latest.d, total: draws.length },
    stats: { all, r100: statWindow(draws, 100), r30: statWindow(draws, 30) },
    // 卡方拟合优度：检验号码分布是否偏离均匀随机
    test: {
      red: core.chiSquare(
        all.red.map((x) => x.c),
        (all.total * 6) / 33
      ),
      blue: core.chiSquare(
        all.blue.map((x) => x.c),
        all.total / 16
      )
    },
    // 滚动回测：参考分组合 vs 随机基线
    backtest: core.backtest(draws, {
      mainMax: 33,
      mainPick: 6,
      subMax: 16,
      subPick: 1,
      mainOf: (d) => d.r,
      subOf: (d) => [d.b],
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
      mainMax: 33,
      mainPick: 6,
      subMax: 16,
      subPick: 1,
      mainOf: (d) => d.r,
      subOf: (d) => [d.b]
    }),
    // 开奖后校准：滚动时间外验证模型能否识别「少人平分」的组合
    calibration: crowdModel.calibrateRolling(draws, {
      mainMax: 33,
      mainPick: 6,
      subMax: 16,
      subPick: 1,
      mainOf: (d) => d.r,
      subOf: (d) => [d.b]
    }),
    predict: (() => {
      const combos = buildCombos(redScore, blueScore, latest.r, latest.i);
      const distinctSub = new Set(combos.map((c) => c.blue)).size;
      return {
        issue: nextIssue(latest.i, date),
        date: `${date} ${['日', '一', '二', '三', '四', '五', '六'][new Date(`${date}T00:00:00`).getDay()]}`,
        lastIssue: latest.i,
        lastDate: latest.d,
        red: redScore,
        blue: blueScore,
        combos,
        // 覆盖优化的可核对指标：副区去重数、主区最大重叠、至少中蓝球的概率
        coverage: {
          groups: combos.length,
          distinctSub,
          maxMainOverlap: core.maxOverlapOf(combos.map((c) => c.reds)),
          subChance: round(distinctSub / 16, 4),
          baseSubChance: round(1 / 16, 4)
        },
        // 上期推荐的实际命中：证明推荐会跟着开奖滚动，而不是一张固定的表
        lastHit
      };
    })(),
    draws
  };
}

async function main() {
  const draws = await fetchDraws();
  if (draws.length < 100) throw new Error(`数据不足（${draws.length} 期）`);
  // 读上一版产物，用于算出「上期推荐命中」并展示给用户
  const SITE_JSON = path.join(__dirname, '..', '..', 'data', 'dball.json');
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(SITE_JSON, 'utf8'));
  } catch (e) {
    prev = null;
  }
  const data = build(draws, prev);

  const out = `// 由 scripts/fetch-dball.js 自动生成，勿手改
// 数据区间 ${data.range.from} ~ ${data.range.to}，共 ${data.range.total} 期
// 数据来源：中国福利彩票官网公开开奖公告

import { DballData } from '../types';

export const DBALL_DATA: DballData = ${JSON.stringify(data)};

export const DBALL_GENERATED_AT = '${data.generatedAt}';
`;
  // 云端没有小程序目录，跳过内嵌产物，只写线上 JSON
  if (fs.existsSync(path.dirname(OUT))) fs.writeFileSync(OUT, out);
  if (fs.existsSync(path.dirname(SITE_JSON))) fs.writeFileSync(SITE_JSON, JSON.stringify(data));
  console.log(
    `[fetch-dball] ${data.range.from}~${data.range.to} 共 ${data.range.total} 期；下期 ${data.predict.issue}（${data.predict.date}）；文件 ${(out.length / 1024).toFixed(0)}KB`
  );
  console.log(
    `[fetch-dball] 红球参考分 Top6 ${data.predict.red
      .slice(0, 6)
      .map((x) => x.n)
      .join(',')}；蓝球 Top3 ${data.predict.blue
      .slice(0, 3)
      .map((x) => x.n)
      .join(',')}`
  );
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[fetch-dball] 抓取失败，保留现有数据文件：', e.message);
    process.exitCode = 0;
  });
}

// 供回测脚本复用（不触发抓取）
module.exports = { statWindow, scoreList, buildCombos, build };
