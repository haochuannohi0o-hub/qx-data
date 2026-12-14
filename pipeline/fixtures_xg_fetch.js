#!/usr/bin/env node
/* 从 football-charts.com 拉赛前 xG 预测。
 * 用法：node pipeline/fixtures_xg_fetch.js [--date YYYY-MM-DD]
 * 产物：pipeline/out/xg_fixtures.json（赛前 xG 库，供 model.js 读）
 * 免费无 key：25 req/天/IP；若注册 fc_xxx key 可增到 200 req/天。
 * 拉到的是足球图表自家 dc_v2 模型赛前预测：expected_home_goals / expected_away_goals / over_2.5 等。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'pipeline', 'out', 'xg_fixtures.json');
const CACHE_D = path.join(ROOT, 'pipeline', 'out', '.xg_cache');
if (!fs.existsSync(CACHE_D)) fs.mkdirSync(CACHE_D, { recursive: true });

const KEY = process.env.FOOTBALL_CHARTS_KEY || '';
const TTL_MS = 6 * 60 * 60 * 1000; // 单联赛缓存 6h，避免重复请求

// 目标联赛 + 对应 football-charts slug（见 api.football-charts.com/api/v1/leagues/）
const TARGETS = [
  // slug      cn名          football-data code  赛季（新联赛用日历年）
  { slug: 'premier',  cn: '英超',   fd: 'E0',  season: '2026-2027' },
  { slug: 'germany1', cn: '德甲',   fd: 'D1',  season: '2026-2027' },
  { slug: 'italy1',   cn: '意甲',   fd: 'I1',  season: '2026-2027' },
  { slug: 'france1',  cn: '法甲',   fd: 'F1',  season: '2026-2027' },
  { slug: 'holland1', cn: '荷甲',   fd: 'N1',  season: '2026-2027' },
  { slug: 'france2',  cn: '法乙',   fd: 'F2',  season: '2026-2027' },
  { slug: 'turkey1',  cn: '土超',   fd: 'T1',  season: '2026-2027' },
  { slug: 'spain1',   cn: '西甲',   fd: 'SP1', season: '2026-2027' },
  { slug: 'japan1',   cn: 'J1',     fd: 'JPN', season: '2026' },
  { slug: 'brazil1',  cn: '巴甲',   fd: 'BRA', season: '2026' },
  { slug: 'china',    cn: '中超',   fd: 'CHN', season: '2026' },
  { slug: 'norway',   cn: '挪超',   fd: 'NOR', season: '2026' },
  { slug: 'usa1',     cn: '美职',   fd: 'USA', season: '2026' },
  { slug: 'sweden1',  cn: '瑞超',   fd: 'SWE', season: '2026' },
];

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = { 'Accept': 'application/json', 'User-Agent': 'football-analyst/1.0' };
    if (KEY) headers['Authorization'] = `Bearer ${KEY}`;
    const req = https.get({ host: u.hostname, path: u.pathname + u.search, headers }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      let raw = [];
      res.on('data', c => raw.push(c));
      res.on('end', () => {
        try {
          const buf = Buffer.concat(raw);
          const txt = res.headers['content-encoding'] === 'gzip' || res.headers['content-encoding'] === 'deflate'
            ? zlib.gunzipSync(buf).toString() : buf.toString();
          resolve(JSON.parse(txt));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('timeout')); });
  });
}

async function fetchLeague(tgt, attempt = 0) {
  const cacheKey = path.join(CACHE_D, `${tgt.slug}.json`);
  try {
    const stat = fs.statSync(cacheKey);
    if (Date.now() - stat.mtimeMs < TTL_MS) {
      return { data: JSON.parse(fs.readFileSync(cacheKey)), cached: true };
    }
  } catch (_) {}
  const url = `https://api.football-charts.com/api/v1/leagues/${tgt.slug}/fixtures/?season=${encodeURIComponent(tgt.season)}&limit=15`;
  try {
    const data = await httpGet(url);
    fs.writeFileSync(cacheKey, JSON.stringify(data));
    return { data, cached: false };
  } catch (e) {
    if (e.message.includes('HTTP 429') && attempt < 3) {
      const wait = 1000 * Math.pow(2, attempt);
      console.log(`    429 限流 ${tgt.cn}，${wait/1000}s 后重试 (${attempt+1}/3)`);
      await new Promise(r => setTimeout(r, wait));
      return fetchLeague(tgt, attempt + 1);
    }
    throw e;
  }
}

function normName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function main() {
  const allMatches = [];
  let cachedN = 0, fetchedN = 0, failN = 0;
  for (const tgt of TARGETS) {
    try {
      const { data, cached } = await fetchLeague(tgt);
      const matches = (data.matches || []).filter(m => m.status === 'scheduled' || m.status === 'in_progress');
      for (const m of matches) {
        const p = (m.model_predictions && m.model_predictions.dc_v2 && m.model_predictions.dc_v2.raw) || {};
        const rec = {
          league: tgt.fd, cn: tgt.cn, slug: tgt.slug, season: tgt.season,
          date: m.match_date, homeAll: m.home_team, awayAll: m.away_team,
          homeNorm: normName(m.home_team), awayNorm: normName(m.away_team),
          slug_id: m.slug, match_id: m.id || null,
          status: m.status,
          xG_home: p.expected_home_goals, xG_away: p.expected_away_goals,
          xG_total: p.expected_home_goals != null && p.expected_away_goals != null
            ? p.expected_home_goals + p.expected_away_goals : null,
          over_05: p.over_0_5, over_15: p.over_1_5, over_25: p.over_2_5, over_35: p.over_3_5,
          btts_yes: p.btts_yes, ht_xG: p.expected_ht_goals,
          updatedAt: new Date().toISOString(),
        };
        allMatches.push(rec);
      }
      if (cached) cachedN++; else fetchedN++;
      console.log(`  ${tgt.cn.padEnd(6)} ${data.count} matches → ${matches.length} fixtures${cached?' (缓存)':''}`);
    } catch (e) {
      failN++;
      console.error(`  ${tgt.cn.padEnd(6)} FAIL: ${e.message}`);
    }
  }
  const out = { updatedAt: new Date().toISOString(), source: 'football-charts dc_v2', matches: allMatches };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\n  ✓ ${allMatches.length} fixtures written → ${path.relative(ROOT, OUT)}  (缓存${cachedN} 拉取${fetchedN} 失败${failN})`);
  if (!KEY) {
    console.log(`  ⚠️ 无 API key 时单 IP 每天 25 次，多联赛会被 429。`);
    console.log(`     注册免费 fc_xxx key（200/day，无信用卡）→ 存到 FOOTBALL_CHARTS_KEY 环境变量或 pipeline/.deploy.env`);
    console.log(`     https://www.football-charts.com/developers#key`);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
