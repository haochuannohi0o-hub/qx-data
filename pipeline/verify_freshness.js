#!/usr/bin/env node
/* 赛果新鲜度与完整性强制校验（部署前闸门）
 *
 * 约束：站点使用的每一类赛果，必须与数据源的最新全量一致，落后即失败、禁止部署。
 *   1) 五大联赛：pipeline/data/*_2627.csv 里所有已完赛比分，必须全部出现在 data/results.json；
 *      任一联赛场次数或最新比赛日落后即失败。
 *   2) 欧冠：UEFA 官方 API 已完赛正赛的场次数与截至日，必须与 data/ucl_history.json 的
 *      currentSeason 一致；官方比库里多即失败（说明库是旧的）。网络不可用时降级为警告。
 *   3) 近期赛果：pipeline/out/live_results.json 必须由本次管道刚生成，且不能为空。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const CSV_DIR = path.join(__dirname, 'data');
const UCL_YEAR = 2027;
const LEAGUES = [
  { code: 'E0', zh: '英超' },
  { code: 'SP1', zh: '西甲' },
  { code: 'D1', zh: '德甲' },
  { code: 'I1', zh: '意甲' },
  { code: 'F1', zh: '法甲' },
];
const TODAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const fails = [];
const warns = [];
const fail = m => fails.push(m);
const warn = m => warns.push(m);
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function getJson(url, timeout = 45000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } }, res => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', d => { buf += d; });
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
  });
}

// 读取 football-data 当前赛季 CSV，返回已完赛的比赛键
function seasonKeys(code) {
  const file = path.join(CSV_DIR, `${code}_2627.csv`);
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  const head = lines[0].split(',').map(s => s.trim());
  const ix = n => head.indexOf(n);
  const iD = ix('Date'), iH = ix('HomeTeam'), iA = ix('AwayTeam'), iHg = ix('FTHG'), iAg = ix('FTAG');
  if (iD < 0 || iH < 0 || iA < 0 || iHg < 0 || iAg < 0) return null;
  const rows = [];
  for (const line of lines.slice(1)) {
    const p = line.split(',');
    if (!p[iD] || p[iHg] === '' || p[iAg] === '' || p[iHg] == null || p[iAg] == null) continue;
    const [dd, mm, yy] = p[iD].split('/');
    if (!dd || !mm || !yy) continue;
    const y = yy.length === 2 ? '20' + yy : yy;
    rows.push({ key: `${y}-${mm}-${dd}|${norm(p[iH])}|${norm(p[iA])}`, date: `${y}-${mm}-${dd}` });
  }
  return rows;
}

async function checkLeagues() {
  const results = readJson(path.join(DATA, 'results.json'), { matches: [] });
  const actual = results.matches || [];
  console.log('【五大联赛】数据源 CSV vs 站点 results.json');
  for (const lg of LEAGUES) {
    const rows = seasonKeys(lg.code);
    if (!rows) { fail(`${lg.zh}(${lg.code}) 缺少 2026-27 赛季 CSV，无法确认赛果完整性`); continue; }
    const jsonSet = new Set(actual.filter(m => m.league === lg.code && m.date >= '2026-07-01')
      .map(m => `${m.date}|${norm(m.home)}|${norm(m.away)}`));
    const missing = rows.filter(r => !jsonSet.has(r.key));
    const csvMax = rows.reduce((a, r) => r.date > a ? r.date : a, '');
    const jsonMax = Array.from(jsonSet).reduce((a, k) => k.slice(0, 10) > a ? k.slice(0, 10) : a, '');
    if (missing.length) {
      fail(`${lg.zh}(${lg.code}) 有 ${missing.length} 场已完赛未入库，最新一场 ${missing[missing.length - 1].date}`);
    } else if (jsonMax < csvMax) {
      fail(`${lg.zh}(${lg.code}) 最新比赛日 ${jsonMax} 落后数据源 ${csvMax}`);
    } else {
      console.log(`  ${lg.zh}(${lg.code}) ✓ ${rows.length} 场，最新 ${csvMax}`);
    }
  }
}

async function checkUcl() {
  const ucl = readJson(path.join(DATA, 'ucl_history.json'), {});
  const cs = ucl.currentSeason;
  console.log('【欧冠】UEFA 官方 API vs 站点 ucl_history.json');
  if (!cs || !cs.n) { fail('欧冠进行中赛季缺失（currentSeason 为空），最近赛果会停留在旧赛季'); return; }
  let api = null;
  try {
    const all = [];
    for (let offset = 0; offset < 400; offset += 100) {
      const page = await getJson(`https://match.uefa.com/v5/matches?competitionId=1&seasonYear=${UCL_YEAR}&limit=100&offset=${offset}&order=ASC`);
      if (!Array.isArray(page) || !page.length) break;
      all.push(...page);
      if (page.length < 100) break;
    }
    const done = all.filter(m => m.status === 'FINISHED' && m.competitionPhase === 'TOURNAMENT' &&
      m.score && m.score.regular && m.kickOffTime && m.kickOffTime.date);
    const dates = done.map(m => m.kickOffTime.date).sort();
    api = { n: done.length, through: dates[dates.length - 1] || '' };
  } catch (e) {
    warn(`欧冠官方 API 暂不可用（${e.message}），本次仅校验本地数据新鲜度`);
  }
  if (api) {
    if (api.n > cs.n) fail(`欧冠官方已有 ${api.n} 场完赛，站点库只有 ${cs.n} 场，落后 ${api.n - cs.n} 场`);
    else if (api.through > cs.through) fail(`欧冠官方最新完赛 ${api.through}，站点库只到 ${cs.through}`);
    else console.log(`  欧冠 ✓ 官方 ${api.n} 场 / 截至 ${api.through} 与库里一致`);
  }
  const age = (Date.parse(TODAY) - Date.parse(cs.through)) / 86400000;
  if (!(age >= 0)) fail(`欧冠截至日 ${cs.through} 晚于今天 ${TODAY}，数据异常`);
  else if (age > 30) warn(`欧冠库里最新赛果距今 ${Math.round(age)} 天（${cs.through}），请确认是否处于休赛期`);
  const matchN = Array.isArray(cs.matches) ? cs.matches.length : 0;
  if (matchN !== cs.n) fail(`欧冠 currentSeason 自相矛盾：n=${cs.n}，明细 ${matchN} 场`);
  const recent = (ucl.recent || [])[0];
  if (!recent || recent.season !== cs.season) fail(`欧冠最近赛果没有同步到 ${cs.season}`);
}

function checkLive() {
  console.log('【近期赛果】pipeline/out/live_results.json');
  const live = readJson(path.join(__dirname, 'out', 'live_results.json'), null);
  if (!live || !Array.isArray(live.matches) || !live.matches.length) { fail('近期赛果文件缺失或为空'); return; }
  const ts = Date.parse(live.updatedAt || '');
  const ageH = Number.isFinite(ts) ? (Date.now() - ts) / 3600e3 : Infinity;
  if (ageH > 36) fail(`近期赛果已 ${Math.round(ageH)} 小时未更新（updatedAt=${live.updatedAt || '空'}）`);
  const latest = live.matches.reduce((a, m) => String(m.page) > a ? String(m.page) : a, '');
  const lag = (Date.parse(TODAY) - Date.parse(latest)) / 86400000;
  if (lag > 3) warn(`近期赛果最新比赛日 ${latest}，距今 ${Math.round(lag)} 天`);
  else console.log(`  近期赛果 ✓ ${live.matches.length} 场，最新 ${latest}`);
}

(async () => {
  console.log(`===== 赛果新鲜度强制校验 ${TODAY} =====`);
  await checkLeagues();
  await checkUcl();
  checkLive();
  warns.forEach(w => console.warn(`[warn] ${w}`));
  if (fails.length) {
    fails.forEach(f => console.error(`[FAIL] ${f}`));
    console.error(`[freshness] 未通过（${fails.length} 项），禁止部署。`);
    process.exit(1);
  }
  console.log(`[freshness] 全部通过${warns.length ? `（${warns.length} 条警告）` : ''}。`);
})().catch(e => { console.error('[freshness] FAIL:', e.message); process.exit(1); });
