#!/usr/bin/env node
/* 场地数据验证：用球场坐标计算「客队赴客场的旅行距离」，检验是否对客队表现有可观测影响。
 *
 * 为什么验证这个：场地名/城市本身没有预测含义，坐标真正能派上用场的独立变量是旅行距离
 * （疲劳、适应），且它是唯一不依赖天气 API、纯本地可算的场地衍生指标。
 *
 * 严谨性：用赔率隐含概率作基线，比较「客队实际得分 - 市场预期得分」，避免强队/弱队混淆。
 *
 * 用法：node pipeline/venue_validate.js
 */
'use strict';
const path = require('path');
const BT = require('./backtest');
const V = require('./venues');
const { ALIAS } = require('./intel');

global.window = global.window || {};
if (!global.window.FOOTBALL_MODEL) require(path.join(__dirname, '..', 'js', 'data.js'));
if (!global.window.FOOTBALL_MODEL) require(path.join(__dirname, '..', 'js', 'model.js'));
const MODEL = global.window.FOOTBALL_MODEL;

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const en2cn = (() => {
  const m = new Map();
  for (const [cn, en] of Object.entries(ALIAS)) { const k = norm(en); if (k && !m.has(k)) m.set(k, cn); }
  return m;
})();
function venueOf(enName) {
  const cn = en2cn.get(norm(enName));
  return cn ? V.lookup(cn) : null;
}
function hav(a, b) {
  const R = 6371, rad = d => d * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function stats(arr) {
  const n = arr.length;
  if (!n) return { n: 0, mean: null, se: null };
  const mean = arr.reduce((a, b) => a + b, 0) / n;
  const v = n > 1 ? arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  return { n, mean, se: Math.sqrt(v / n) };
}
const f2 = v => v == null ? '—' : v.toFixed(2);
const sg = v => v == null ? '' : (v > 0 ? '+' : '');

async function main() {
  const records = await BT.loadRealRecords(false);
  const rows = [];
  let noVenue = 0;
  for (const r of records) {
    const vh = venueOf(r.home), va = venueOf(r.away);
    if (!vh || !va) { noVenue++; continue; }
    const d = hav(vh, va);
    const mkt = MODEL.impliedFromOdds(r.odds.h, r.odds.d, r.odds.a);
    if (!mkt) continue;
    const res = r.actual.h > r.actual.a ? 'H' : r.actual.h === r.actual.a ? 'D' : 'A';
    const pts = res === 'A' ? 3 : res === 'D' ? 1 : 0;
    const expPts = 3 * mkt.away + 1 * mkt.draw;
    rows.push({
      d, league: r.league, awayGoals: r.actual.a, homeGoals: r.actual.h,
      pts, expPts, diff: pts - expPts,
    });
  }
  console.log(`=== 场地覆盖 ===`);
  console.log(`可算距离的比赛 ${rows.length} / ${records.length}（无坐标 ${noVenue}）`);
  const ds = rows.map(r => r.d).sort((a, b) => a - b);
  const q = p => ds[Math.floor(ds.length * p)];
  console.log(`距离分位：P50 ${q(0.5).toFixed(0)}km | P75 ${q(0.75).toFixed(0)}km | P90 ${q(0.9).toFixed(0)}km | 最大 ${ds[ds.length - 1].toFixed(0)}km`);

  console.log(`\n=== 按旅行距离分档（客队视角）===`);
  const buckets = [
    { label: '同城 <30km', lo: 0, hi: 30 },
    { label: '30~150km', lo: 30, hi: 150 },
    { label: '150~350km', lo: 150, hi: 350 },
    { label: '350~700km', lo: 350, hi: 700 },
    { label: '>700km', lo: 700, hi: 1e9 },
  ];
  const allDiff = rows.map(r => r.diff);
  const base = stats(allDiff);
  console.log(`全部 ${base.n} 场 客队得分偏差均值 ${sg(base.mean)}${f2(base.mean)}`);
  console.log('档位'.padEnd(14) + 'n     客队进球  客队失球  实际得分  预期得分  偏差      t');
  for (const b of buckets) {
    const sub = rows.filter(r => r.d >= b.lo && r.d < b.hi);
    if (!sub.length) continue;
    const ag = stats(sub.map(r => r.awayGoals));
    const hg = stats(sub.map(r => r.homeGoals));
    const p = stats(sub.map(r => r.pts));
    const e = stats(sub.map(r => r.expPts));
    const df = stats(sub.map(r => r.diff));
    const t = df.se > 0 ? df.mean / df.se : null;
    console.log(`${b.label.padEnd(14)}${String(sub.length).padStart(4)}   ${f2(ag.mean)}     ${f2(hg.mean)}     ${f2(p.mean)}     ${f2(e.mean)}     ${sg(df.mean)}${f2(df.mean)}   ${f2(t)}`);
  }

  console.log(`\n=== 极远 vs 极近（客队得分偏差）===`);
  const near = rows.filter(r => r.d < 150);
  const far = rows.filter(r => r.d > 700);
  if (near.length && far.length) {
    const a = stats(near.map(r => r.diff)), b = stats(far.map(r => r.diff));
    const diff = a.mean - b.mean, se = Math.hypot(a.se, b.se);
    console.log(`近程(<150km) n=${a.n} 偏差 ${sg(a.mean)}${f2(a.mean)} | 远程(>700km) n=${b.n} 偏差 ${sg(b.mean)}${f2(b.mean)} | 差 ${sg(diff)}${f2(diff)} t=${f2(se > 0 ? diff / se : null)}`);
  }

  console.log(`\n=== 分联赛（避免混淆）===`);
  for (const lg of [...new Set(rows.map(r => r.league))].sort()) {
    const sub = rows.filter(r => r.league === lg);
    const n2 = sub.filter(r => r.d < 200), f2g = sub.filter(r => r.d > 500);
    const A = stats(n2.map(r => r.diff)), B = stats(f2g.map(r => r.diff));
    if (!A.n || !B.n) continue;
    const dd = A.mean - B.mean, se = Math.hypot(A.se, B.se);
    const maxD = Math.max(...sub.map(r => r.d)).toFixed(0);
    console.log(`${lg} n=${sub.length} 最长 ${maxD}km | <200km n=${A.n} 偏差 ${sg(A.mean)}${f2(A.mean)} | >500km n=${B.n} 偏差 ${sg(B.mean)}${f2(B.mean)} | 差 ${sg(dd)}${f2(dd)} t=${f2(se > 0 ? dd / se : null)}`);
  }

  console.log(`\n=== 距离与客胜概率的线性关系（简单回归）===`);
  const xs = rows.map(r => r.d / 100), ys = rows.map(r => r.diff);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
  const slope = sxx > 0 ? sxy / sxx : 0;
  let sse = 0, sst = 0;
  for (let i = 0; i < xs.length; i++) { const pred = my + slope * (xs[i] - mx); sse += (ys[i] - pred) ** 2; sst += (ys[i] - my) ** 2; }
  const r2 = sst > 0 ? 1 - sse / sst : 0;
  console.log(`每 100km 客队得分偏差变化 ${slope >= 0 ? '+' : ''}${slope.toFixed(4)} 分（R²=${r2.toFixed(5)}）`);
  console.log(`解读：R² 接近 0 说明距离几乎不解释客队表现偏差；斜率绝对值远小于 0.05 分/100km 时无实际意义。`);
}

main().catch(e => { console.error('[venue] 失败：', e.message); process.exit(1); });
