#!/usr/bin/env node
/* per-league 比分命中 + 总进球偏差诊断
 * 用法：node pipeline/probe_league_score.js [model_json_path]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { backtestRun, DATA_DIR, LEAGUES, NEW_LEAGUES, SEASONS } = require('./backtest');

const ROOT = path.join(__dirname, '..');

// 拿全量历史（不用 train/test split，直接全量跑看联赛分布）
const recs = [];
const seen = new Set();
const modelCfg = process.argv[2]
  ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).modelConfig || {}
  : JSON.parse(fs.readFileSync(path.join(ROOT, 'pipeline', 'out', 'model_candidate.json'), 'utf8')).modelConfig || {};

const resFile = path.join(ROOT, 'data', 'results.json');
const results = JSON.parse(fs.readFileSync(resFile, 'utf8'));
const resMap = new Map(results.matches.map(m => [`${m.league}|${m.home}|${m.away}|${m.date}`, m]));

const oddsFile = path.join(ROOT, 'data', 'prematch.json');
const prematch = JSON.parse(fs.readFileSync(oddsFile, 'utf8'));
const oddsMap = new Map(prematch.matches.map(m => [`${m.league}|${m.home}|${m.away}|${m.date}`, m]));

const fixturesFile = path.join(ROOT, 'data', 'fixtures.json');
const fixtures = JSON.parse(fs.readFileSync(fixturesFile, 'utf8'));
const fixturesMap = new Map(fixtures.matches.map(m => [m.id, m]));

// 直接用 backtestRun 的 split.test 里的 test 集
(async () => {
  const result = await backtestRun({
    refresh: false,
    outDir: path.join(ROOT, 'pipeline', 'out'),
    params: {
      rho: modelCfg.rho,
      secondHalfShare: modelCfg.secondHalfShare,
      drawRatio: modelCfg.drawRatio,
      goalsScale: modelCfg.goalsScale,
      totalWeight: modelCfg.totalWeight,
      marketTotalWeight: modelCfg.marketTotalWeight,
      weatherFactor: modelCfg.weatherFactor,
    },
    recordDetails: true,
    split: 'test',
  });

  // result.details 是逐场的预测 vs 实际
  const details = result.details || [];
  console.log(`诊断场次: ${details.length}`);

  // 按联赛分桶
  const buckets = {};
  for (const d of details) {
    const lg = d.league;
    if (!buckets[lg]) buckets[lg] = { n: 0, top1: 0, top3: 0, correctScoreP: 0, predTotal: 0, actualTotal: 0, scoreLL: 0 };
    const b = buckets[lg];
    b.n++;
    if (d.actualScore === d.top1) b.top1++;
    if ((d.top3 || []).includes(d.actualScore)) b.top3++;
    b.predTotal += (d.predXgH || 0) + (d.predXgA || 0);
    b.actualTotal += (d.actualH || 0) + (d.actualA || 0);
    if (Number.isFinite(d.scoreLL)) b.scoreLL += d.scoreLL;
  }

  // 打印
  console.log('\n=== 分联赛比分诊断（锁箱集） ===');
  console.log(['联赛'.padEnd(10), 'N'.padStart(4), 'Top1'.padStart(6) + '%', 'Top3'.padStart(6) + '%', 'Pred总进球'.padStart(11), '实际总进球'.padStart(11), 'λ差%'.padStart(8), 'scoreLL'.padStart(8)].join(' '));
  const sorted = Object.entries(buckets).sort((a, b) => b[1].n - a[1].n);
  for (const [lg, b] of sorted) {
    const predAvg = b.predTotal / b.n;
    const actAvg = b.actualTotal / b.n;
    const diffPct = ((predAvg - actAvg) / Math.max(actAvg, 0.1)) * 100;
    console.log(`${lg.padEnd(10)} ${b.n.toString().padStart(4)} ${(b.top1/b.n*100).toFixed(1).padStart(6)}% ${(b.top3/b.n*100).toFixed(1).padStart(6)}% ${predAvg.toFixed(2).padStart(11)} ${actAvg.toFixed(2).padStart(11)} ${diffPct.toFixed(1).padStart(7)}% ${(b.scoreLL/b.n).toFixed(3).padStart(8)}`);
  }

  // 全局
  const g = { n: 0, top1: 0, top3: 0, predTotal: 0, actualTotal: 0 };
  for (const b of Object.values(buckets)) {
    g.n += b.n; g.top1 += b.top1; g.top3 += b.top3; g.predTotal += b.predTotal; g.actualTotal += b.actualTotal;
  }
  console.log(`${'ALL'.padEnd(10)} ${g.n.toString().padStart(4)} ${(g.top1/g.n*100).toFixed(1).padStart(6)}% ${(g.top3/g.n*100).toFixed(1).padStart(6)}% ${(g.predTotal/g.n).toFixed(2).padStart(11)} ${(g.actualTotal/g.n).toFixed(2).padStart(11)}`);
})();
