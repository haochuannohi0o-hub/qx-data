#!/usr/bin/env node
/* 天气效应描述性检验：把已回填的历史天气与真实总进球对齐，按强度分组看差异。
 *
 * 目的：在动模型之前，先回答「天气对总进球有没有可观测的效应」。
 * 若分组差异不显著，则无需入模（符合项目原则：无可验证提升就不改）。
 *
 * 用法：node pipeline/weather_probe.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RESULTS = path.join(ROOT, 'data', 'results.json');
const WEATHER = path.join(ROOT, 'data', 'weather_history.json');

const results = JSON.parse(fs.readFileSync(RESULTS, 'utf8'));
const wx = JSON.parse(fs.readFileSync(WEATHER, 'utf8')).byMatch || {};

// 只保留有天气的比赛
const rows = [];
for (const m of results.matches) {
  const w = wx[m.id];
  if (!w || w.precip == null || w.wind == null) continue;
  if (!m.actual || !Number.isFinite(m.actual.h) || !Number.isFinite(m.actual.a)) continue;
  rows.push({ date: m.date, league: m.league, total: m.actual.h + m.actual.a, precip: w.precip, wind: w.wind });
}

function stats(arr) {
  const n = arr.length;
  if (!n) return { n: 0, mean: null, sd: null, se: null };
  const mean = arr.reduce((a, b) => a + b, 0) / n;
  const varr = n > 1 ? arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  const sd = Math.sqrt(varr);
  return { n, mean, sd, se: n ? sd / Math.sqrt(n) : null };
}
function tTest(a, b) {
  const A = stats(a), B = stats(b);
  if (!A.n || !B.n) return { diff: null, t: null };
  const diff = A.mean - B.mean;
  const se = Math.sqrt(A.se ** 2 + B.se ** 2);
  return { diff, t: se > 0 ? diff / se : null, A, B };
}
const fmt = v => v == null ? '—' : v.toFixed(2);
const sign = v => v == null ? '' : v > 0 ? '+' : '';

console.log(`=== 样本与总体 ===`);
console.log(`有天气的比赛：${rows.length} / ${results.matches.length}`);
const all = stats(rows.map(r => r.total));
console.log(`总进球：均值 ${fmt(all.mean)}，标准差 ${fmt(all.sd)}，标准误 ${fmt(all.se)}`);

console.log(`\n=== 按降水分档（mm/日）===`);
const rainBuckets = [
  { label: '0（无雨）', test: p => p === 0 },
  { label: '0~1（微量）', test: p => p > 0 && p < 1 },
  { label: '1~5（小雨）', test: p => p >= 1 && p < 5 },
  { label: '>=5（明显降雨）', test: p => p >= 5 },
];
for (const b of rainBuckets) {
  const arr = rows.filter(r => b.test(r.precip));
  const s = stats(arr.map(r => r.total));
  const tt = b.label.includes('无雨') ? null : tTest(arr.map(r => r.total), rows.filter(r => r.precip === 0).map(r => r.total));
  console.log(`${b.label.padEnd(16)} n=${String(s.n).padStart(4)}  均值 ${fmt(s.mean)}  与无雨差 ${tt ? sign(tt.diff) + fmt(tt.diff) : '基准'}${tt && tt.t != null ? `  t=${fmt(tt.t)}` : ''}`);
}

console.log(`\n=== 按风速分档（m/s，日最大）===`);
const windBuckets = [
  { label: '<5（微风）', test: w => w < 5 },
  { label: '5~8（有风）', test: w => w >= 5 && w < 8 },
  { label: '>=8（大风）', test: w => w >= 8 },
];
for (const b of windBuckets) {
  const arr = rows.filter(r => b.test(r.wind));
  const s = stats(arr.map(r => r.total));
  const tt = b.label.includes('<5') ? null : tTest(arr.map(r => r.total), rows.filter(r => r.wind < 5).map(r => r.total));
  console.log(`${b.label.padEnd(16)} n=${String(s.n).padStart(4)}  均值 ${fmt(s.mean)}  与微风差 ${tt ? sign(tt.diff) + fmt(tt.diff) : '基准'}${tt && tt.t != null ? `  t=${fmt(tt.t)}` : ''}`);
}

console.log(`\n=== 按现有 impact 规则（与站点展示一致）===`);
const impactOf = (p, w) => (p >= 5 || w >= 8) ? '明显压低' : ((p >= 1 || w >= 5) ? '轻微压低' : '影响可忽略');
const groups = { '影响可忽略': [], '轻微压低': [], '明显压低': [] };
rows.forEach(r => groups[impactOf(r.precip, r.wind)].push(r.total));
const base = groups['影响可忽略'];
for (const k of ['影响可忽略', '轻微压低', '明显压低']) {
  const s = stats(groups[k]);
  const tt = k === '影响可忽略' ? null : tTest(groups[k], base);
  console.log(`${k.padEnd(8)} n=${String(s.n).padStart(4)} (${(s.n / rows.length * 100).toFixed(1)}%)  均值 ${fmt(s.mean)}  与可忽略差 ${tt ? sign(tt.diff) + fmt(tt.diff) : '基准'}${tt && tt.t != null ? `  t=${fmt(tt.t)}` : ''}`);
}

console.log(`\n=== 混淆检查：分联赛看「明显压低 vs 可忽略」===`);
const leagues = [...new Set(rows.map(r => r.league))].sort();
for (const lg of leagues) {
  const sub = rows.filter(r => r.league === lg);
  const a = sub.filter(r => impactOf(r.precip, r.wind) === '明显压低').map(r => r.total);
  const b = sub.filter(r => impactOf(r.precip, r.wind) === '影响可忽略').map(r => r.total);
  const tt = tTest(a, b);
  console.log(`${lg}  明显 n=${String(a.length).padStart(3)} 均值 ${fmt(tt.A && tt.A.mean)} | 可忽略 n=${String(b.length).padStart(3)} 均值 ${fmt(tt.B && tt.B.mean)} | 差 ${sign(tt.diff)}${fmt(tt.diff)}${tt.t != null ? `  t=${fmt(tt.t)}` : ''}`);
}

console.log(`\n=== 混淆检查：剔除冬季（11-2月）后 ===`);
const isWinter = d => { const mm = Number(String(d).slice(5, 7)); return mm >= 11 || mm <= 2; };
const nonWinter = rows.filter(r => !isWinter(r.date));
const a2 = nonWinter.filter(r => impactOf(r.precip, r.wind) === '明显压低').map(r => r.total);
const b2 = nonWinter.filter(r => impactOf(r.precip, r.wind) === '影响可忽略').map(r => r.total);
const tt2 = tTest(a2, b2);
console.log(`非冬季：明显 n=${a2.length} 均值 ${fmt(tt2.A && tt2.A.mean)} | 可忽略 n=${b2.length} 均值 ${fmt(tt2.B && tt2.B.mean)} | 差 ${sign(tt2.diff)}${fmt(tt2.diff)}${tt2.t != null ? `  t=${fmt(tt2.t)}` : ''}`);

const winter = rows.filter(r => isWinter(r.date));
const a3 = winter.filter(r => impactOf(r.precip, r.wind) === '明显压低').map(r => r.total);
const b3 = winter.filter(r => impactOf(r.precip, r.wind) === '影响可忽略').map(r => r.total);
const tt3 = tTest(a3, b3);
console.log(`冬季  ：明显 n=${a3.length} 均值 ${fmt(tt3.A && tt3.A.mean)} | 可忽略 n=${b3.length} 均值 ${fmt(tt3.B && tt3.B.mean)} | 差 ${sign(tt3.diff)}${fmt(tt3.diff)}${tt3.t != null ? `  t=${fmt(tt3.t)}` : ''}`);
