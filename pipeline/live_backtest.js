#!/usr/bin/env node
/* 在盘模型（半场 checkpoint）回测
 *
 * 用足球数据里真实存在的半场比分（HTHG/HTAG）作为 m=45 的在盘状态，
 * 检验「赛前 xG + 当前比分 + 剩余时间缩放」的在盘推演是否优于：
 *   A. 赛前市场（B365 收盘去水）
 *   B. 赛前模型（predictFromOdds 输出）
 *   C. 朴素「当前比分即最终比分」
 *
 * 只用本地缓存 CSV，不联网；时间切分与 backtest.js 一致（60/20/20）。
 */
'use strict';
const path = require('path');
global.window = {};
require(path.join(__dirname, '..', 'js', 'data.js'));
require(path.join(__dirname, '..', 'js', 'model.js'));
const MODEL = global.window.FOOTBALL_MODEL;
const fs = require('fs');
const { loadCachedRecords, splitRecords, resOf } = require('./backtest.js');

// 直接用本地 CSV 解析亚盘收盘线路，检验「盘口反解 λ」这条自给自足链路
function loadAhRecords() {
  const dir = path.join(__dirname, 'data');
  const files = fs.readdirSync(dir).filter(f => /^[A-Z0-9]+_\d{4}\.csv$/.test(f));
  const out = [];
  for (const f of files) {
    const league = f.split('_')[0];
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    const head = lines[0].split(',');
    const idx = Object.fromEntries(head.map((h, i) => [h.trim(), i]));
    for (const line of lines.slice(1)) {
      const c = line.split(',');
      const num = k => (idx[k] != null ? Number(c[idx[k]]) : NaN);
      const ch = num('AHCh'), hh = num('B365CAHH'), ha = num('B365CAHA');
      const fth = num('FTHG'), fta = num('FTAG'), hth = num('HTHG'), hta = num('HTAG');
      const o = num('B365C>2.5'), u = num('B365C<2.5');
      if (![ch, hh, ha, fth, fta, hth, hta, o, u].every(Number.isFinite)) continue;
      out.push({
        id: `${league}|${c[idx.Date]}|${c[idx.HomeTeam]}|${c[idx.AwayTeam]}`,
        league, date: c[idx.Date], ah: { line: ch, home: hh, away: ha, over: o, under: u },
        half: { h: hth, a: hta }, actual: { h: fth, a: fta },
      });
    }
  }
  return out;
}

// 亚盘线 + 大小球 2.5 → 去水概率 → 反解 (λH, λA)
function xgFromMarket(rec) {
  const { line: ahCh, home, away, over, under } = rec.ah;
  // football-data 的 AHCh：主队让球为负（让 2 球 = -2），覆盖条件 diff > -AHCh
  const line = -ahCh;
  const ih = 1 / home, ia = 1 / away;
  const pHome = ih / (ih + ia);
  const io = 1 / over, iu = 1 / under;
  const pOver = io / (io + iu);
  const total = MODEL.totalFromOver25(pOver);
  const pCover = s => {
    const lh = (total + s) / 2, la = (total - s) / 2;
    if (lh <= 0 || la <= 0) return s > 0 ? 1 : 0;
    let p = 0, acc = 0;
    for (let i = 0; i <= 9; i++) for (let j = 0; j <= 9; j++) {
      const pr = MODEL.poisson(i, lh) * MODEL.poisson(j, la);
      acc += pr; if (i - j > line) p += pr;
    }
    return acc > 0 ? p / acc : 0.5;
  };
  let lo = -3, hi = 3;
  for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; if (pCover(mid) < pHome) lo = mid; else hi = mid; }
  const s = (lo + hi) / 2;
  return { xgH: Math.max(0.15, (total + s) / 2), xgA: Math.max(0.15, (total - s) / 2) };
}


// 与 data/metrics.json 的 modelConfig 保持一致
const CFG = { rho: -0.03, secondHalfShare: 0.6, drawRatio: 0.95, totalWeight: 0.6, marketTotalWeight: 1, goalsScale: 1 };

function devig(rec) {
  const raw = MODEL.impliedFromOdds(rec.odds.h, rec.odds.d, rec.odds.a);
  return raw;
}

function marketTotalOf(rec) {
  if (!rec.ou25) return null;
  const io = 1 / rec.ou25.over, iu = 1 / rec.ou25.under;
  return MODEL.totalFromOver25(io / (io + iu));
}

function preMatch(rec) {
  return MODEL.predictFromOdds({
    homeName: rec.home, awayName: rec.away,
    hOdd: rec.odds.h, dOdd: rec.odds.d, aOdd: rec.odds.a,
    meta: { league: rec.league },
    totalGoals: null,
    marketTotal: marketTotalOf(rec),
    marketTotalWeight: CFG.marketTotalWeight,
    rho: CFG.rho, secondHalfShare: CFG.secondHalfShare,
    drawRatio: CFG.drawRatio, goalsScale: CFG.goalsScale, totalWeight: CFG.totalWeight,
  });
}

function metrics(rows) {
  const n = rows.length;
  if (!n) return null;
  let hit = 0, ll = 0, brier = 0;
  const bins = {};
  for (const r of rows) {
    const p = r.p, actual = r.actual;
    const side = p.home >= p.draw && p.home >= p.away ? 'H' : (p.away >= p.draw && p.away >= p.home ? 'A' : 'D');
    if (side === actual) hit++;
    const pa = actual === 'H' ? p.home : actual === 'D' ? p.draw : p.away;
    ll += -Math.log(Math.max(1e-15, pa));
    brier += (p.home - (actual === 'H' ? 1 : 0)) ** 2 + (p.draw - (actual === 'D' ? 1 : 0)) ** 2 + (p.away - (actual === 'A' ? 1 : 0)) ** 2;
    const conf = Math.max(p.home, p.draw, p.away);
    const b = Math.min(4, Math.floor((conf - 0.3) / 0.1));
    if (conf >= 0.3) { bins[b] = bins[b] || { n: 0, p: 0, w: 0 }; bins[b].n++; bins[b].p += conf; bins[b].w += (side === actual ? 1 : 0); }
  }
  return {
    n, acc: hit / n, logLoss: ll / n, brier: brier / n,
    calib: Object.entries(bins).map(([k, v]) => ({ band: `${30 + k * 10}-${40 + k * 10}%`, n: v.n, pred: v.p / v.n, actual: v.w / v.n })),
  };
}

function run(records) {
  const rows = { live: [], pre: [], mkt: [], naive: [] };
  for (const rec of records) {
    if (!rec.half) continue;
    let pre;
    try { pre = preMatch(rec); } catch (e) { continue; }
    if (!pre || !pre.r1x2) continue;
    const actual = resOf(rec.actual.h, rec.actual.a);
    const live = MODEL.predictLive({
      xgH: pre.xgH, xgA: pre.xgA,
      minute: 45, scoreH: rec.half.h, scoreA: rec.half.a,
      secondHalfShare: CFG.secondHalfShare, rho: CFG.rho,
    });
    const mk = devig(rec);
    rows.live.push({ p: live.r1x2, actual });
    rows.pre.push({ p: pre.r1x2, actual });
    if (mk) rows.mkt.push({ p: { home: mk.home, draw: mk.draw, away: mk.away }, actual });
    // 朴素：当前比分领先方直接判胜（平局则判平），用平滑概率评估 logloss
    const lead = rec.half.h > rec.half.a ? 'H' : rec.half.h === rec.half.a ? 'D' : 'A';
    const np = lead === 'H' ? { home: 0.9, draw: 0.05, away: 0.05 }
      : lead === 'A' ? { home: 0.05, draw: 0.05, away: 0.9 }
        : { home: 0.4, draw: 0.2, away: 0.4 };
    rows.naive.push({ p: np, actual });
  }
  return rows;
}

function show(label, m) {
  if (!m) return console.log(`\n== ${label}: 无样本`);
  console.log(`\n== ${label} · n=${m.n}`);
  console.log(`  胜平负 ${(m.acc * 100).toFixed(2)}% | LogLoss ${m.logLoss.toFixed(4)} | Brier ${m.brier.toFixed(4)}`);
  console.log('  置信分档: ' + m.calib.map(c => `${c.band} n=${c.n} 预测${(c.pred * 100).toFixed(1)}/实际${(c.actual * 100).toFixed(1)}`).join(' | '));
}

function main() {
  const records = loadCachedRecords();
  const split = splitRecords(records);
  console.log(`样本 ${records.length} 条，训练/验证/锁箱 ${split.train.length}/${split.validation.length}/${split.test.length}`);
  for (const [name, set] of [['验证集', split.validation], ['锁箱', split.test]]) {
    const rows = run(set);
    const M = k => metrics(rows[k]);
    show(`${name} · 在盘 m=45（半场比分）`, M('live'));
    show(`${name} · 赛前模型`, M('pre'));
    show(`${name} · 赛前市场 B365 去水`, M('mkt'));
    show(`${name} · 朴素（半场领先方=最终）`, M('naive'));
    const l = M('live'), p = M('pre');
    if (l && p) console.log(`  → 在盘 vs 赛前模型：胜平负 ${((l.acc - p.acc) * 100).toFixed(2)}pp，LogLoss ${(l.logLoss - p.logLoss).toFixed(4)}`);
  }

  // ==== 自给自足链路：只用亚盘 + 大小球反解 λ（不依赖我方赛前推演）====
  const ah = loadAhRecords().sort((a, b) => a.date.localeCompare(b.date));
  if (ah.length) {
    const dates = [...new Set(ah.map(r => r.date))].sort();
    const cut = Math.floor(dates.length * 0.8);
    const testDates = new Set(dates.slice(cut));
    const rows = [];
    for (const rec of ah) {
      if (!testDates.has(rec.date)) continue;
      const xg = xgFromMarket(rec);
      const lv = MODEL.predictLive({
        xgH: xg.xgH, xgA: xg.xgA, minute: 45,
        scoreH: rec.half.h, scoreA: rec.half.a,
        secondHalfShare: CFG.secondHalfShare, rho: CFG.rho,
      });
      rows.push({ p: lv.r1x2, actual: resOf(rec.actual.h, rec.actual.a) });
    }
    show(`锁箱 · 在盘 m=45 · 亚盘线反解先验（n=${rows.length}）`, metrics(rows));
  }
}

main();
