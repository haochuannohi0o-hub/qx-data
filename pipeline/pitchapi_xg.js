#!/usr/bin/env node
/* PitchAPI shot-level xG 抓取（事后 xG 汇总）——并发版。
 * 依赖：pipeline/.pitchapi.key（单行）或 PITCHAPI_KEY env。
 * 免费：15k/day，无信用卡。
 * 用法：node pipeline/pitchapi_xg.js --limit 500   # 测试
 *       node pipeline/pitchapi_xg.js                # 全量（建议并发 3）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'pipeline', 'out', 'xg_aftershot.json');
const CACHE_D = path.join(ROOT, 'pipeline', 'out', '.xg_pitchapi_cache');
if (!fs.existsSync(CACHE_D)) fs.mkdirSync(CACHE_D, { recursive: true });

function readKey() {
  const f = path.join(ROOT, 'pipeline', '.pitchapi.key');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  return process.env.PITCHAPI_KEY || '';
}
const KEY = readKey();
if (!KEY) { console.error('❌ 未找到 PITCHAPI key'); process.exit(1); }

function httpsGet(url, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.get({ host: u.hostname, path: u.pathname + u.search, headers: { 'X-API-KEY': KEY, 'Accept': 'application/json' } },
      res => {
        if (res.statusCode === 429) { res.resume(); return reject(new Error('429_RATE_LIMIT')); }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
        let raw = []; res.on('data', c => raw.push(c));
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(raw).toString())); } catch (e) { reject(e); } });
      });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('timeout')); });
  });
}

async function getLeagueIds() {
  const cache = path.join(CACHE_D, 'leagues.json');
  if (fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache));
  const data = await httpsGet('https://api.pitchapi.dev/v1/leagues');
  const out = data.data.leagues; fs.writeFileSync(cache, JSON.stringify(out)); return out;
}
async function leagueMatches(lid, season) {
  const seasonKey = season.replace(/\//g, '-');
  const cache = path.join(CACHE_D, `${lid}_${seasonKey}.json`);
  if (fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache));
  const url = `https://api.pitchapi.dev/v1/leagues/${lid}/matches?season=${encodeURIComponent(season)}`;
  const data = await httpsGet(url);
  const out = (data.data && data.data.matches) || [];
  fs.writeFileSync(cache, JSON.stringify(out)); return out;
}

const TARGETS = [
  { cn: '英超', name: 'Premier League', country: 'ENG', fd: 'E0', seasons: ['2026/2027', '2025/2026'] },
  { cn: '德甲', name: 'Bundesliga', country: 'GER', fd: 'D1', seasons: ['2026/2027', '2025/2026'] },
  { cn: '意甲', name: 'Serie A', country: 'ITA', fd: 'I1', seasons: ['2026/2027', '2025/2026'] },
  { cn: '法甲', name: 'Ligue 1', country: 'FRA', fd: 'F1', seasons: ['2026/2027', '2025/2026'] },
  { cn: '荷甲', name: 'Eredivisie', country: 'NED', fd: 'N1', seasons: ['2026/2027', '2025/2026'] },
  { cn: '法乙', name: 'Ligue 2', country: 'FRA', fd: 'F2', seasons: ['2026/2027', '2025/2026'] },
  { cn: 'MLS', name: 'MLS', country: 'USA', fd: 'USA', seasons: ['2026', '2025'] },
  { cn: '巴甲', name: 'Serie A', country: 'BRA', fd: 'BRA', seasons: ['2026', '2025'] },
  { cn: 'J1', name: 'J. League', country: 'JPN', fd: 'JPN', seasons: ['2026', '2025'] },
  { cn: '挪超', name: 'Eliteserien', country: 'NOR', fd: 'NOR', seasons: ['2026', '2025'] },
  { cn: '瑞超', name: 'Allsvenskan', country: 'SWE', fd: 'SWE', seasons: ['2026', '2025'] },
];

// 并发池：max 5 请求同时飞
async function runPool(items, worker, concurrency = 5) {
  const results = new Array(items.length);
  let next = 0, done = 0;
  function runner(i) {
    if (next >= items.length) return;
    const idx = next++;
    return worker(items[idx], idx).then(r => { results[idx] = r; done++; if (done % 100 === 0) process.stdout.write(`\r  ... ${done}/${items.length}`); return runner(); }, runner);
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, (_, i) => runner()));
  console.log('');
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const li = args.indexOf('--limit');
  const MAX = li >= 0 ? parseInt(args[li + 1], 10) : Infinity;

  console.log('→ 拉取 PitchAPI 联赛列表...');
  const leagues = await getLeagueIds();
  const found = [];
  for (const t of TARGETS) {
    let match = leagues.find(l => l.name === t.name && l.country_code === t.country);
    if (match) found.push({ ...t, leagueId: match.id });
  }
  console.log(`  命中 ${found.length}/${TARGETS.length} 联赛`);

  const existing = new Map();
  try { const j = JSON.parse(fs.readFileSync(OUT)); for (const m of j.matches || []) existing.set(m.matchId, m); } catch (_) {}

  const todo = [];
  for (const f of found) {
    for (const season of f.seasons) {
      const matches = await leagueMatches(f.leagueId, season);
      for (const m of matches) {
        if (m.status !== 'finished' || existing.has(m.id)) continue;
        todo.push({ matchId: m.id, leagueCn: f.cn, fd: f.fd, date: (m.match_date || m.date || '').slice(0, 10),
                    homeAll: m.home_team?.name || '', awayAll: m.away_team?.name || '',
                    homeId: m.home_team?.id, awayId: m.away_team?.id });
      }
      console.log(`  ${f.cn} ${season}: 新增 ${matches.filter(x=>x.status==='finished'&&!existing.has(x.id)).length}`);
    }
  }

  const work = todo.slice(0, MAX);
  console.log(`\n需拉 shots: ${work.length} 场（并发 5）...`);
  const t0 = Date.now();
  let ratelimit = 0;
  const results = await runPool(work, async (t) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const shotData = await httpsGet(`https://api.pitchapi.dev/v1/matches/${t.matchId}/shots`);
        let hXg = 0, aXg = 0, hSh = 0, aSh = 0, hSt = 0, aSt = 0, hIn = 0, aIn = 0;
        for (const p of (shotData.data.periods || [])) {
          for (const s of (p.shots || [])) {
            const isHome = s.team_id === t.homeId;
            const exg = Number(s.expected_goals) || 0;
            if (isHome) { hXg += exg; hSh++; if (s.is_on_target) hSt++; if (s.is_inside_box) hIn++; }
            else { aXg += exg; aSh++; if (s.is_on_target) aSt++; if (s.is_inside_box) aIn++; }
          }
        }
        return {
          league: t.fd, leagueCn: t.leagueCn, date: t.date, homeAll: t.homeAll, awayAll: t.awayAll, matchId: t.matchId,
          xG_home: +hXg.toFixed(3), xG_away: +aXg.toFixed(3), xG_total: +(hXg + aXg).toFixed(3),
          home_shots: hSh, away_shots: aSh, home_on_target: hSt, away_on_target: aSt, home_inside_box: hIn, away_inside_box: aIn,
          updatedAt: new Date().toISOString(),
        };
      } catch (e) {
        if (e.message === '429_RATE_LIMIT') { ratelimit++; await new Promise(r => setTimeout(r, 5000)); continue; }
        if (attempt === 1) return null; // 最终失败
      }
    }
    return null;
  }, 5);

  let added = 0, failed = 0;
  for (const r of results) {
    if (r) { existing.set(r.matchId, r); added++; }
    else failed++;
  }
  const out = { updatedAt: new Date().toISOString(), source: 'pitchapi.dev shot-level xG', matches: [...existing.values()] };
  fs.writeFileSync(OUT, JSON.stringify(out));
  const dt = ((Date.now() - t0) / 1000).toFixed(0);
  console.log(`\n✓ 本次新增 ${added} 场 / 失败 ${failed} 场 / 累计 ${out.matches.length} 场 → ${path.relative(ROOT, OUT)}（耗时 ${dt}s）`);
}
main().catch(e => { console.error(e); process.exit(1); });
