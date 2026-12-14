#!/usr/bin/env node
/* 伤停修正：把 injuries.json 的缺阵名单折算成 xG 调整，再重算胜平负
 *
 * 口径（全部可复核，不做黑箱）：
 *   1. 每名缺阵球员的「缺阵权重」= 角色权重 × 位置权重 × 出勤率
 *        角色：主力 1.0 / 轮换 0.55 / 替补 0.25（存疑再 ×0.5）
 *        位置：前锋 1.0 / 中场 0.85 / 后卫 0.7 / 门将 0.6
 *        出勤：近 8 场首发率，没有则用本赛季出场率，都没有按 0.5
 *   2. 单队缺口 hit = min(Σ权重, 4)，两支球队相减得到净缺口 d
 *   3. 净缺口折算成净胜球 shift = clamp(d × 0.09, -0.4, 0.4) 球，
 *      主队 xG +shift/2、客队 xG -shift/2（总进球基本不变，只改强弱分配）
 *   4. 用模型同一套泊松矩阵重算胜平负 / 比分 / 半全场 / 总进球
 *
 * 没有伤停数据的场次不出记录；|d| < 0.5 视为噪声，不修正。
 * 输出 data/injury-adjust.json，前端据此展示「修正前 → 修正后」。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(DATA, 'injury-adjust.json');
const INJ = path.join(DATA, 'injuries.json');

const ROLE_W = { 核心: 1, 主力: 1, 轮换: 0.55, 替补: 0.25 };
const POS_W = { 门将: 0.6, 后卫: 0.7, 中场: 0.85, 前锋: 1 };
const HIT_CAP = 4; // 单队最多按 4 个主力计
const GOAL_PER_HIT = 0.09; // 每个净缺口单位对应的净胜球
const SHIFT_CAP = 0.4;
const MIN_NET = 0.5; // 低于这个净缺口视为噪声

const readJson = (p, dflt) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return dflt;
  }
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fix = (n, d = 4) => +Number(n || 0).toFixed(d);
const mmdd = (s) => String(s || '').slice(5, 10);

// 单人权重：越高说明缺阵影响越大
function playerWeight(p, doubt) {
  const role = ROLE_W[p.role] != null ? ROLE_W[p.role] : 0.7;
  const pos = POS_W[p.pos] != null ? POS_W[p.pos] : 0.8;
  const pct = p.startPct != null ? p.startPct : p.seasonPct != null ? p.seasonPct : 50;
  const rate = clamp(Number(pct) / 100, 0.1, 1);
  return role * pos * rate * (doubt ? 0.5 : 1);
}

function sideHit(out, doubt) {
  let hit = 0;
  let main = 0;
  for (const p of out) {
    hit += playerWeight(p, false);
    if (p.role === '核心' || p.role === '主力') main += 1;
  }
  for (const p of doubt) {
    hit += playerWeight(p, true);
    if (p.role === '核心' || p.role === '主力') main += 1;
  }
  return { hit: Math.min(hit, HIT_CAP), main };
}

async function main() {
  const inj = readJson(INJ, null);
  if (!inj || !Array.isArray(inj.matches) || !inj.matches.length) {
    console.log('[injury-adjust] 没有伤停数据，跳过');
    return;
  }

  // 载入模型（浏览器风格的全局挂载）
  global.window = {};
  require(path.join(ROOT, 'js', 'data.js'));
  require(path.join(ROOT, 'js', 'model.js'));
  const MODEL = global.window.FOOTBALL_MODEL;
  const metrics = readJson(path.join(DATA, 'metrics.json'), {});
  const cfg = (metrics.current && metrics.current.modelConfig) || {};

  // 现有预测：竞彩主表 + 盘口反解表，按场次编号 / 日期+队名建索引
  const fixtures = readJson(path.join(DATA, 'fixtures.json'), { matches: [] });
  const prematch = readJson(path.join(DATA, 'prematch.json'), { matches: [] });
  const index = new Map();
  const put = (key, m) => {
    if (!key) return;
    if (!index.has(key)) index.set(key, m);
  };
  for (const m of fixtures.matches || []) {
    if (!m || !m.pred) continue;
    put(`id:${m.id}`, m);
    put(`nm:${mmdd(m.date)}|${m.home}|${m.away}`, m);
  }
  for (const m of prematch.matches || []) {
    if (!m || !m.pred) continue;
    put(`id:${m.fid}`, m);
    put(`nm:${m.date}|${m.home}|${m.away}`, m);
  }

  const rows = [];
  for (const m of inj.matches) {
    const base =
      (m.fid && index.get(`id:${m.fid}`)) ||
      index.get(`nm:${m.date}|${m.home}|${m.away}`) ||
      null;
    if (!base || !base.pred) continue;
    const p = base.pred;
    // 原始 xG：优先取 pred 里的值；prematch 没 xG 时用胜平负反推（与同步脚本同一口径）
    let xgH = Number(p.xgH);
    let xgA = Number(p.xgA);
    if (!(xgH > 0) || !(xgA > 0)) {
      const T = Math.max(1.2, Number(p.totalExpected) || 2.6);
      const ph = Math.max(0.05, Number((p.r1x2 && p.r1x2.home) || 0.33));
      const pa = Math.max(0.05, Number((p.r1x2 && p.r1x2.away) || 0.33));
      const ratio = Math.pow(ph / pa, 0.65);
      xgH = (T * ratio) / (1 + ratio);
      xgA = T - xgH;
    }

    const h = sideHit(m.homeOut || [], m.homeDoubt || []);
    const a = sideHit(m.awayOut || [], m.awayDoubt || []);
    const net = h.hit - a.hit; // 正数 = 主队缺得更多
    if (Math.abs(net) < MIN_NET) continue;

    const shift = clamp(-net * GOAL_PER_HIT, -SHIFT_CAP, SHIFT_CAP); // 主队视角的净胜球修正
    const xgH2 = clamp(xgH + shift / 2, 0.15, 4.5);
    const xgA2 = clamp(xgA - shift / 2, 0.15, 4.0);
    const after = MODEL.predictFromXG(xgH2, xgA2, {
      rho: cfg.rho,
      secondHalfShare: cfg.secondHalfShare
    });

    rows.push({
      fid: base.id != null ? String(base.id) : m.fid || null,
      date: m.date,
      league: m.league,
      home: m.home,
      away: m.away,
      homeHit: fix(h.hit, 2),
      awayHit: fix(a.hit, 2),
      homeMain: h.main,
      awayMain: a.main,
      net: fix(net, 2),
      shift: fix(shift, 3),
      xgRaw: { h: fix(xgH, 2), a: fix(xgA, 2) },
      xgAdj: { h: fix(after.xgH, 2), a: fix(after.xgA, 2) },
      probRaw: {
        home: fix(p.r1x2.home),
        draw: fix(p.r1x2.draw),
        away: fix(p.r1x2.away)
      },
      probAdj: {
        home: fix(after.r1x2.home),
        draw: fix(after.r1x2.draw),
        away: fix(after.r1x2.away)
      },
      pickRaw: p.pick1x2 || null,
      pickAdj: after.pick1x2,
      confAdj: fix(after.confidence),
      scoresAdj: (after.scores || []).slice(0, 6).map((s) => ({ score: s.score, p: fix(s.p) })),
      halfFullAdj: (after.halfFull || []).slice(0, 4).map((c) => ({ label: c.label, p: fix(c.p) })),
      ttgAdj: (after.ttg || []).map((x) => fix(x)),
      totalAdj: fix(after.totalExpected, 2)
    });
  }

  if (!rows.length) {
    console.log('[injury-adjust] 本场赛程无需修正（无伤停或净缺口不足）');
  }
  fs.writeFileSync(
    OUT,
    JSON.stringify(
      {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        source: 'injuries.json',
        goalPerHit: GOAL_PER_HIT,
        count: rows.length,
        matches: rows
      },
      null,
      2
    )
  );
  const changed = rows.filter((r) => Math.abs(r.probAdj.home - r.probRaw.home) >= 0.01).length;
  console.log(`[injury-adjust] ${rows.length} 场入选修正，其中 ${changed} 场主胜概率变化 ≥1 个百分点`);
}

main().catch((e) => {
  console.error('[injury-adjust] 失败：', e.message);
  process.exitCode = 0;
});
