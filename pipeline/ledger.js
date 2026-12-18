#!/usr/bin/env node
/* 每日预测对照：把模型赛前推演与真实赛果逐一核对，累计命中率。
 * 不依赖任何用户记录，只对照模型自己的预测。
 * 赛果优先取 pipeline/out/live_results.json（近几天），再用 data/results.json 兜底。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(__dirname, 'out');
const STATE = path.join(OUT_DIR, 'ledger.json');
const LIVE = path.join(OUT_DIR, 'live_results.json');
const TRACK = path.join(ROOT, 'data', 'track.json');

const read = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
const canon = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const shiftDay = (iso, n) => new Date(new Date(iso + 'T00:00:00Z').getTime() + n * 864e5).toISOString().slice(0, 10);
const codeOf = (h, a) => (h > a ? 'H' : h < a ? 'A' : 'D');
const labelOf = (h, a) => (h > a ? '胜' : h < a ? '负' : '平');
const TTG_BUCKETS = [
  { label: '0-1 球', from: 0, to: 1 },
  { label: '2-3 球', from: 2, to: 3 },
  { label: '4-6 球', from: 4, to: 6 },
  { label: '7+ 球', from: 7, to: 99 },
];
// 由 ttg 分布数组选出概率最高的进球区间
function ttgTop(ttg) {
  if (!Array.isArray(ttg) || ttg.length < 8) return null;
  let best = null, bestP = -1;
  TTG_BUCKETS.forEach(b => {
    let p = 0;
    for (let k = b.from; k <= Math.min(b.to, 7); k++) p += ttg[k] || 0;
    if (p > bestP) { bestP = p; best = b.label; }
  });
  return best;
}
function ttgBucketLabel(total) {
  const t = Number(total);
  if (!Number.isFinite(t)) return null;
  const b = TTG_BUCKETS.find(x => t >= x.from && t <= x.to);
  return b ? b.label : null;
}

// 体彩简称 / 500.com 官方名的常见差异
const CN_ALIAS = {
  '曼城': '曼彻斯特城', '曼联': '曼彻斯特联', '国米': '国际米兰', '马竞': '马德里竞技',
  '拜仁': '拜仁慕尼黑', '多特': '多特蒙德', '巴黎': '巴黎圣日耳曼', '热刺': '托特纳姆热刺',
  '尤文': '尤文图斯', '纽卡': '纽卡斯尔联', '西汉姆': '西汉姆联', '莱红牛': '莱比锡红牛',
  '药厂': '勒沃库森', '门兴': '门兴格拉德巴赫', '不来梅': '云达不来梅',
  '弗洛西诺': '弗洛西诺内', '萨普斯堡': '萨尔普斯堡', '利勒斯特': '利勒斯特罗姆',
  '维拉': '阿斯顿维拉', '雅典AEK': 'AEK雅典', 'AEK雅典': '雅典AEK',
  '纽喷气机': '纽卡斯尔喷气机', '新城堡联': '纽卡斯尔喷气机',
  '布里兰': '武里南联', '武里南联': '布里兰', '武里南': '布里兰',
  '巴黎圣曼': '巴黎圣日耳曼', '大巴黎': '巴黎圣日耳曼', '巴黎圣日尔曼': '巴黎圣日耳曼',
  '曼谷港务': '泰国港口局', '泰国港口局': '曼谷港务', '曼谷联': '泰国港口局',
  '不莱梅': '云达不来梅', '云达不莱梅': '云达不来梅', '云达不来梅': '云达不莱梅',
};

// 500.com 与体彩的联赛名差异：统一归一化到同一个规范名后再比较。
// 欧冠：两边同名；亚冠精英在 500.com 叫「亚冠杯」；欧联在 500.com 叫「欧罗巴」。
const LEAGUE_ALIAS = {
  '亚冠杯': '亚冠精英', '亚冠联2': '亚冠二级', '欧冠杯': '欧冠',
  '欧联': '欧联杯', '欧罗巴': '欧联杯', '欧罗巴联赛': '欧联杯', '欧足联欧洲联赛': '欧联杯', '欧联杯': '欧联杯',
  '欧协联': '欧会杯', '欧会杯': '欧会杯', '欧洲协会联赛': '欧会杯', '欧足联欧洲协会联赛': '欧会杯',
};
const lgCanon = s => LEAGUE_ALIAS[String(s || '').trim()] || String(s || '').trim();

function nameVariants(name) {
  const raw = String(name || '').trim();
  const alias = CN_ALIAS[raw];
  return new Set([canon(raw), canon(alias)].filter(Boolean));
}
function sameTeam(a, b) {
  const A = nameVariants(a), B = nameVariants(b);
  for (const x of A) if (B.has(x)) return true;
  // 简称/全称前缀差异（如「加拉塔萨」vs「加拉塔萨雷」「布拉迪斯」vs「布拉迪斯拉发」）
  // 仅当双方都 >=3 字才做双向包含，避免「米兰」「罗马」这类 2 字简称歧义
  for (const x of A) for (const y of B) {
    if (x.length >= 3 && y.length >= 3 && (x.includes(y) || y.includes(x))) return true;
  }
  return false;
}
function sameDay(live, date) {
  if (live.page === date) return true;
  if (live.time && `${live.page.slice(0, 4)}-${live.time.slice(0, 5)}` === date) return true;
  // 体彩按「比赛日」（欧洲当地）记日期，凌晨开赛（北京 02:00-05:00）会落到次日完场页：
  // 仅允许完场页比体彩日期晚 1 天，不做对称容差以降低误配
  const pd = Date.parse(live.page), id = Date.parse(date);
  if (Number.isFinite(pd) && Number.isFinite(id)) return (pd - id) / 86400000 === 1;
  return false;
}
// football-data 按当地比赛日记日，跨时区赛事（如美职）可能与体彩比赛日相差 1 天。
// 已精确匹配联赛 + 双方球队，允许 ±1 天容差，避免误配风险极低。
function nearDay(a, b) {
  if (a === b) return true;
  const pa = Date.parse(a), pb = Date.parse(b);
  if (!Number.isFinite(pa) || !Number.isFinite(pb)) return false;
  return Math.abs(pa - pb) / 86400000 <= 1;
}

// 用一条赛果结算一条待核销预测；返回是否命中到赛果
function settleItem(it, live, results, leagueMap, aliases) {
  const lr = live.find(x =>
    sameDay(x, it.date) &&
    (lgCanon(x.league) === lgCanon(it.league) || (leagueMap[it.leagueAll] && leagueMap[it.leagueAll] === leagueMap[x.league])) &&
    sameTeam(it.homeAll || it.home, x.home) && sameTeam(it.awayAll || it.away, x.away));
  let actual = null, half = null;
  if (lr) { actual = { h: lr.h, a: lr.a }; half = lr.ht || null; }
  else {
    const code = leagueMap[it.leagueAll || it.league] || it.leagueAll || it.league;
    const home = aliases[it.homeAll || it.home] || it.homeAll || it.home;
    const away = aliases[it.awayAll || it.away] || it.awayAll || it.away;
    const m = (results.matches || []).find(x =>
      x.league === code && nearDay(x.date, it.date) &&
      canon(x.home) === canon(home) && canon(x.away) === canon(away) && x.actual);
    if (m) { actual = { h: m.actual.h, a: m.actual.a }; half = m.half || null; }
  }
  if (!actual) return false;
  const actualR = codeOf(actual.h, actual.a);
  const score = `${actual.h}-${actual.a}`;
  it.status = 'settled';
  it.actual = actual;
  if (half) it.half = half;
  it.hit1x2 = (it.pick1x2 === '主胜' ? 'H' : it.pick1x2 === '平局' ? 'D' : 'A') === actualR;
  it.hitScoreTop1 = it.scores[0] === score;
  it.hitScoreTop3 = it.scores.includes(score);
  it.hitHalfFull = half ? it.halfFull === `${labelOf(half.h, half.a)}/${labelOf(actual.h, actual.a)}` : null;
  // 进球数：实际总进球落入预测的最高概率区间
  it.actualTotal = actual.h + actual.a;
  it.actualTTG = ttgBucketLabel(it.actualTotal);
  it.predTTGTop = ttgTop(it.predTTG) || it.predTTGTop || null;
  it.hitTTG = (it.predTTGTop && it.actualTTG) ? it.predTTGTop === it.actualTTG : null;
  it.settledAt = new Date().toISOString();
  return true;
}

function rate(arr, fn) { return arr.length ? +(arr.filter(fn).length / arr.length).toFixed(4) : null; }
function summarize(settled) {
  const hfSettled = settled.filter(x => x.hitHalfFull != null);
  const ttgSettled = settled.filter(x => x.hitTTG != null);
  return {
    settled: settled.length,
    hit1x2: rate(settled, x => x.hit1x2),
    hitScoreTop1: rate(settled, x => x.hitScoreTop1),
    hitScoreTop3: rate(settled, x => x.hitScoreTop3),
    hitHalfFull: rate(hfSettled, x => x.hitHalfFull),
    hitTTG: rate(ttgSettled, x => x.hitTTG),
  };
}

function main() {
  const fixtures = read(path.join(ROOT, 'data/fixtures.json'), { matches: [] });
  const results = read(path.join(ROOT, 'data/results.json'), { matches: [] });
  const live = read(LIVE, { matches: [] }).matches || [];
  const state = read(STATE, { items: {} });
  const aliases = results.aliases || {};
  const leagueMap = results.leagueMap || {};
  const day = today();

  // 1) 把本次赛前快照登记为待核销（已结算的永不覆盖）
  (fixtures.matches || []).forEach(m => {
    const p = m.pred;
    if (!p || !m.id) return;
    const key = String(m.id);
    const prev = state.items[key];
    if (prev) return; // 已登记的快照不覆盖（赛前预测冻结）
    state.items[key] = {
      key, league: m.league, leagueAll: m.leagueAll, date: m.date,
      home: m.home, away: m.away, homeAll: m.homeAll, awayAll: m.awayAll,
      pick1x2: p.pick1x2, confidence: p.confidence,
      scores: (p.scores || []).slice(0, 3).map(s => s.score),
      halfFull: p.topPick && p.topPick.topHalfFull,
      predTTG: p.ttg || null, predTTGTop: ttgTop(p.ttg),
      totalExpected: p.totalExpected,
      release: p.modelRelease, status: 'pending',
    };
  });

  // 2) 用真实赛果核销（只处理今天之前的比赛）
  Object.values(state.items).forEach(it => {
    if (it.status === 'settled' || it.date >= day) return;
    settleItem(it, live, results, leagueMap, aliases);
  });

  // 2b) 赛果口径修正后自愈：近 10 天已结算场次按当前数据重算。
  // settleItem 找不到赛果时不会改动原记录，因此不会把已结算的场次打回待核销。
  Object.values(state.items).forEach(it => {
    if (it.status !== 'settled' || it.date >= day) return;
    if (String(it.date) < shiftDay(day, -10)) return;
    settleItem(it, live, results, leagueMap, aliases);
  });

  const all = Object.values(state.items);
  const settled = all.filter(x => x.status === 'settled')
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const summary = {
    settled: settled.length,
    pending: all.filter(x => x.status === 'pending').length,
    ...summarize(settled),
  };
  const from = shiftDay(day, -6);
  const recent7 = settled.filter(x => String(x.date) >= from);
  summary.recent7 = { n: recent7.length, hit1x2: rate(recent7, x => x.hit1x2), hitScoreTop1: rate(recent7, x => x.hitScoreTop1) };

  // 按置信度拆分：精选（>= 回测在验证集上选出的门槛）与全量。
  // 门槛来自 data/metrics.json 的 current.highConfidence.threshold；缺失时回退 0.55。
  const metricsFile = read(path.join(ROOT, 'data', 'metrics.json'), null);
  const confT = metricsFile && metricsFile.current && metricsFile.current.highConfidence && Number(metricsFile.current.highConfidence.threshold);
  const STRONG_CONF = confT && confT > 0 && confT < 1 ? confT : 0.55;
  const strongList = settled.filter(x => Number(x.confidence) >= STRONG_CONF);
  const weakList = settled.filter(x => !(Number(x.confidence) >= STRONG_CONF));
  summary.strong = { threshold: STRONG_CONF, ...summarize(strongList) };
  summary.weak = { threshold: STRONG_CONF, ...summarize(weakList) };
  summary.all = summarize(settled);

  // 把单场结算整理成「预测 vs 实际」明细，覆盖四个维度
  function detailOf(x) {
    const a = x.actual || {};
    const halfLabel = (x.half) ? `${labelOf(x.half.h, x.half.a)}/${labelOf(a.h, a.a)}` : null;
    return {
      date: x.date, home: x.home, away: x.away,
      confidence: x.confidence == null ? null : +Number(x.confidence).toFixed(4),
      strong: Number(x.confidence) >= STRONG_CONF,
      pred1x2: x.pick1x2, actual1x2: labelOf(a.h, a.a), hit1x2: !!x.hit1x2,
      predScore: (x.scores || [])[0] || null, actualScore: `${a.h}-${a.a}`, hitScoreTop1: !!x.hitScoreTop1, hitScoreTop3: !!x.hitScoreTop3,
      predHalfFull: x.halfFull || null, actualHalfFull: halfLabel, hitHalfFull: x.hitHalfFull == null ? null : !!x.hitHalfFull,
      predTTG: x.predTTGTop || null, actualTTG: x.actualTTG || null, actualTotal: x.actualTotal,
      hitTTG: x.hitTTG == null ? null : !!x.hitTTG,
    };
  }
  // 联赛汇总：四个维度的命中率与偏差
  function leagueRow(list) {
    const ttgList = list.filter(x => x.hitTTG != null);
    const hfList = list.filter(x => x.hitHalfFull != null);
    const r = (arr, fn) => arr.length ? +(arr.filter(fn).length / arr.length).toFixed(4) : null;
    const dev = v => (v == null ? null : +(1 - v).toFixed(4));
    const hit1x2 = r(list, x => x.hit1x2);
    const hitScoreTop1 = r(list, x => x.hitScoreTop1);
    const hitScoreTop3 = r(list, x => x.hitScoreTop3);
    const hitTTG = r(ttgList, x => x.hitTTG);
    const hitHalfFull = r(hfList, x => x.hitHalfFull);
    return {
      n: list.length,
      nTTG: ttgList.length, nHalfFull: hfList.length,
      hit1x2, deviation1x2: dev(hit1x2),
      hitScoreTop1, deviationScoreTop1: dev(hitScoreTop1),
      hitScoreTop3, deviationScoreTop3: dev(hitScoreTop3),
      hitTTG, deviationTTG: dev(hitTTG),
      hitHalfFull, deviationHalfFull: dev(hitHalfFull),
    };
  }

  // 按联赛的实盘偏差（偏差 = 1 - 命中率）
  const byLeague = {};
  settled.forEach(x => { (byLeague[x.league] = byLeague[x.league] || []).push(x); });
  summary.byLeague = Object.entries(byLeague)
    .map(([league, list]) => ({
      league, ...leagueRow(list),
      matches: list.slice(0, 30).map(detailOf),
    }))
    .sort((a, b) => b.n - a.n || a.league.localeCompare(b.league));

  const payload = { updatedAt: new Date().toISOString(), summary, recent: settled.slice(0, 30) };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify({ updatedAt: payload.updatedAt, items: state.items }, null, 1));
  fs.writeFileSync(TRACK, JSON.stringify(payload, null, 1));
  const pct = v => (v == null ? '—' : (v * 100).toFixed(1) + '%');
  console.log(`[ledger] 已结算 ${summary.settled} 场 | 胜平负 ${pct(summary.hit1x2)} | 比分 Top1 ${pct(summary.hitScoreTop1)} | 近7天 ${summary.recent7.n} 场 ${pct(summary.recent7.hit1x2)} | 待核销 ${summary.pending}`);
}

module.exports = { settleItem, summarize, nameVariants };
if (require.main === module) {
  try { main(); } catch (e) { console.error('[ledger] FAIL:', e.message); process.exit(1); }
}
