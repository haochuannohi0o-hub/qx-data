#!/usr/bin/env node
/* 绿茵智算 - 爆冷历史库与概率校验
 *
 * 口径（全站统一）：
 *   热门 = 主客队中市场隐含胜率更高的一方（平局不参与比较）
 *   爆冷 = 冷门方直接取胜；平局不算爆冷，也不算热门取胜
 *   方向 = 冷门方是主队 → 主胜冷；冷门方是客队 → 客胜冷
 *
 * 只做两件事：
 *   1) 把五大联赛历史爆冷样本按联赛 / 热门价位 / 球队统计出来（供前端展示依据）
 *   2) 用训练/验证/锁箱时间切分检验「历史校准能否改善概率」；不能改善就如实退回市场基线
 */
'use strict';
const fs = require('fs');
const path = require('path');
const BT = require('./backtest');

const MODEL = global.window.FOOTBALL_MODEL;
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'upset.json');
const RESULTS = path.join(ROOT, 'data', 'results.json');

const LEAGUE_NAME = { E0: '英超', SP1: '西甲', D1: '德甲', I1: '意甲', F1: '法甲' };
const PRICE_BANDS = [
  { lo: 1.0, hi: 1.5, label: '强热门 ≤1.50' },
  { lo: 1.5, hi: 1.8, label: '较热 1.50-1.80' },
  { lo: 1.8, hi: 2.1, label: '中等 1.80-2.10' },
  { lo: 2.1, hi: 2.5, label: '偏弱 2.10-2.50' },
  { lo: 2.5, hi: 99, label: '接近 2.50+' },
];
const PROB_BINS = [
  { lo: 0, hi: 0.1 }, { lo: 0.1, hi: 0.15 }, { lo: 0.15, hi: 0.2 },
  { lo: 0.2, hi: 0.25 }, { lo: 0.25, hi: 0.3 }, { lo: 0.3, hi: 0.35 },
  { lo: 0.35, hi: 0.5 },
];

const r4 = v => Math.round(v * 10000) / 10000;
const r2 = v => Math.round(v * 100) / 100;

function enrich(records) {
  const out = [];
  for (const rec of records) {
    const mkt = MODEL.impliedFromOdds(rec.odds.h, rec.odds.d, rec.odds.a);
    if (!mkt) continue;
    const favSide = mkt.home >= mkt.away ? 'H' : 'A';
    const dogSide = favSide === 'H' ? 'A' : 'H';
    const pDog = dogSide === 'H' ? mkt.home : mkt.away;
    const pFav = favSide === 'H' ? mkt.home : mkt.away;
    const actual = BT.resOf(rec.actual.h, rec.actual.a);
    out.push({
      ...rec,
      mkt,
      favSide, dogSide, pDog, pFav,
      favName: favSide === 'H' ? rec.home : rec.away,
      dogName: dogSide === 'H' ? rec.home : rec.away,
      favOdds: favSide === 'H' ? rec.odds.h : rec.odds.a,
      dogOdds: dogSide === 'H' ? rec.odds.h : rec.odds.a,
      result: actual,
      upset: actual === dogSide ? 1 : 0,
      direction: dogSide === 'H' ? '主胜冷' : '客胜冷',
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

function summarize(rows) {
  const n = rows.length;
  const upsets = rows.reduce((s, r) => s + r.upset, 0);
  const implied = rows.reduce((s, r) => s + r.pDog, 0);
  return {
    n,
    upsets,
    rate: n ? r4(upsets / n) : null,
    implied: n ? r4(implied / n) : null,
    delta: n ? r4(upsets / n - implied / n) : null,
  };
}

function zScore(rows) {
  const obs = rows.reduce((s, r) => s + r.upset, 0);
  const exp = rows.reduce((s, r) => s + r.pDog, 0);
  const varr = rows.reduce((s, r) => s + r.pDog * (1 - r.pDog), 0);
  return varr > 0 ? r2((obs - exp) / Math.sqrt(varr)) : null;
}

function evalProb(rows, fn) {
  let brier = 0, logLoss = 0;
  for (const r of rows) {
    const p = Math.max(1e-6, Math.min(1 - 1e-6, fn(r)));
    brier += (p - r.upset) ** 2;
    logLoss += -(r.upset * Math.log(p) + (1 - r.upset) * Math.log(1 - p));
  }
  return { n: rows.length, brier: r4(brier / rows.length), logLoss: r4(logLoss / rows.length) };
}

function main() {
  const records = BT.loadCachedRecords();
  if (records.length < 200) throw new Error('历史样本不足，无法生成爆冷库');
  const rows = enrich(records);
  const split = BT.splitRecords(records);
  const splitIds = {
    train: new Set(split.describe.train.recordIds),
    validation: new Set(split.describe.validation.recordIds),
    test: new Set(split.describe.test.recordIds),
  };
  const part = { train: [], validation: [], test: [] };
  rows.forEach(r => {
    if (splitIds.train.has(r.id)) part.train.push(r);
    else if (splitIds.validation.has(r.id)) part.validation.push(r);
    else if (splitIds.test.has(r.id)) part.test.push(r);
  });

  const byLeague = Object.keys(LEAGUE_NAME).map(code => {
    const sub = rows.filter(r => r.league === code);
    const homeDog = sub.filter(r => r.dogSide === 'H');
    const awayDog = sub.filter(r => r.dogSide === 'A');
    return {
      league: LEAGUE_NAME[code], code,
      ...summarize(sub),
      z: zScore(sub),
      homeUpsets: homeDog.reduce((s, r) => s + r.upset, 0),
      homeDogN: homeDog.length,
      awayUpsets: awayDog.reduce((s, r) => s + r.upset, 0),
      awayDogN: awayDog.length,
      examples: sub.filter(r => r.upset).slice(-6).reverse().map(r => ({
        date: r.date, home: r.home, away: r.away, score: `${r.actual.h}-${r.actual.a}`,
        favName: r.favName, dogName: r.dogName, pDog: r4(r.pDog), direction: r.direction,
      })),
    };
  });

  const byPrice = PRICE_BANDS.map(b => {
    const sub = rows.filter(r => r.favOdds >= b.lo && r.favOdds < b.hi);
    return { label: b.label, lo: b.lo, hi: b.hi, ...summarize(sub), z: zScore(sub) };
  });

  const teamMap = new Map();
  rows.forEach(r => {
    const t = r.dogName;
    const s = teamMap.get(t) || { name: t, league: LEAGUE_NAME[r.league] || r.league, n: 0, upsets: 0, implied: 0, varr: 0 };
    s.n++; s.upsets += r.upset; s.implied += r.pDog; s.varr += r.pDog * (1 - r.pDog);
    teamMap.set(t, s);
  });
  const teams = Array.from(teamMap.values())
    .filter(t => t.n >= 10)
    .map(t => ({
      name: t.name, league: t.league, n: t.n, upsets: t.upsets,
      rate: r4(t.upsets / t.n), implied: r4(t.implied / t.n),
      delta: r4(t.upsets / t.n - t.implied / t.n),
      z: t.varr > 0 ? r2((t.upsets - t.implied) / Math.sqrt(t.varr)) : null,
    }))
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));

  // ---- 时间外检验：历史校准能否优于市场基线 ----
  const base = {
    validation: evalProb(part.validation, r => r.pDog),
    test: evalProb(part.test, r => r.pDog),
  };
  const candidates = [];

  const trains = part.train;
  const k = trains.reduce((s, r) => s + r.upset, 0) / trains.reduce((s, r) => s + r.pDog, 0);
  candidates.push({
    type: 'global', factor: r4(k),
    validation: evalProb(part.validation, r => r.pDog * k),
    test: evalProb(part.test, r => r.pDog * k),
  });

  const binCal = PROB_BINS.map(b => {
    const sub = trains.filter(r => r.pDog >= b.lo && r.pDog < b.hi);
    const n = sub.length;
    const obs = sub.reduce((s, r) => s + r.upset, 0);
    const exp = sub.reduce((s, r) => s + r.pDog, 0);
    const shrink = 8;
    return { ...b, n, p: n ? r4((obs + shrink * (exp / n)) / (n + shrink)) : null };
  });
  const binProb = (r) => {
    const b = binCal.find(x => x.p != null && r.pDog >= x.lo && r.pDog < x.hi);
    return b ? b.p : r.pDog;
  };
  candidates.push({
    type: 'bins', bins: binCal.map(b => ({ lo: b.lo, hi: b.hi, n: b.n, p: b.p })),
    validation: evalProb(part.validation, binProb),
    test: evalProb(part.test, binProb),
  });

  const leagueFactors = {};
  Object.keys(LEAGUE_NAME).forEach(code => {
    const sub = trains.filter(r => r.league === code);
    leagueFactors[code] = sub.length ? r4(sub.reduce((s, r) => s + r.upset, 0) / sub.reduce((s, r) => s + r.pDog, 0)) : 1;
  });
  const lgProb = (r) => r.pDog * (leagueFactors[r.league] || 1);
  candidates.push({
    type: 'league', factors: leagueFactors,
    validation: evalProb(part.validation, lgProb),
    test: evalProb(part.test, lgProb),
  });

  const accepted = candidates.filter(c =>
    c.validation.logLoss <= base.validation.logLoss - 0.0001 &&
    c.test.logLoss <= base.test.logLoss - 0.0001
  ).sort((a, b) => a.validation.logLoss - b.validation.logLoss || a.test.logLoss - b.test.logLoss)[0];

  let calibration = { type: 'none' };
  if (accepted) {
    if (accepted.type === 'global') calibration = { type: 'global', factor: accepted.factor };
    else if (accepted.type === 'bins') calibration = { type: 'bins', bins: accepted.bins };
    else if (accepted.type === 'league') calibration = { type: 'league', factors: accepted.factors };
  }

  let aliases = {};
  try { aliases = JSON.parse(fs.readFileSync(RESULTS, 'utf8')).aliases || {}; } catch (e) {}

  const allUpsets = rows.filter(r => r.upset).map(r => ({
    date: r.date, league: LEAGUE_NAME[r.league] || r.league, code: r.league,
    home: r.home, away: r.away, score: `${r.actual.h}-${r.actual.a}`,
    favName: r.favName, dogName: r.dogName, pDog: r4(r.pDog), direction: r.direction,
  })).reverse();

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: 'football-data.co.uk · B365 closing',
    definition: {
      favorite: '主客队中市场隐含胜率更高的一方（平局不参与比较）',
      upset: '冷门方直接取胜；平局既不算爆冷，也不算热门取胜',
      direction: '冷门方为主队 → 主胜冷；冷门方为客队 → 客胜冷',
      probability: '冷门方取胜概率（去水后的市场隐含概率）',
    },
    coverage: {
      leagues: Object.values(LEAGUE_NAME),
      note: '历史库仅覆盖五大联赛；欧冠/亚冠/欧联等赛事无历史样本，概率按市场基线展示。',
      from: rows[0].date, to: rows[rows.length - 1].date,
    },
    overview: { ...summarize(rows), z: zScore(rows) },
    byLeague,
    byPrice,
    teams,
    aliases,
    leagueMap: { 英超: 'E0', 西甲: 'SP1', 德甲: 'D1', 意甲: 'I1', 法甲: 'F1' },
    validation: {
      split: { train: part.train.length, validation: part.validation.length, test: part.test.length },
      baseline: base,
      candidates: candidates.map(c => ({
        type: c.type, factor: c.factor, factors: c.factors,
        validation: c.validation, test: c.test,
      })),
      status: accepted ? `accepted:${accepted.type}` : 'market-baseline',
      conclusion: accepted
        ? `历史校准在验证集与锁箱同向改善（${accepted.type}），已启用。`
        : '历史校准未能在验证集与锁箱同时改善概率，退回市场基线；球队/赛程差异按噪声处理。',
    },
    calibration,
    upsets: allUpsets,
  };
  fs.writeFileSync(OUT, JSON.stringify(payload));
  console.log(`[upset] ${rows.length} 场 | 爆冷 ${payload.overview.upsets} 场（${(payload.overview.rate * 100).toFixed(1)}%）| 市场隐含 ${(payload.overview.implied * 100).toFixed(1)}% | 校准 ${payload.validation.status}`);
  console.log(`[upset] 输出 ${OUT}`);
}

main();
