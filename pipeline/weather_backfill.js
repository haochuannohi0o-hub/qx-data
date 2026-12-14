#!/usr/bin/env node
/* 历史天气回填：为每个比赛日查询主队球场所在网格的天气。
 *
 * 数据源（免费、无 key、可追溯）：
 *   - open-meteo archive  https://archive-api.open-meteo.com/v1/archive   历史日汇总（有约 5 天延迟）
 *   - open-meteo forecast https://api.open-meteo.com/v1/forecast          用 past_days 补最近几天
 *
 * 输出 data/weather_history.json：
 *   { byMatch: { matchId: { date, precip, wind, tMax, tMin, code, desc } }, coverage }
 *
 * 说明与局限（不隐藏）：
 *   - CSV 只有比赛日期、没有开球时间，只能用「当日汇总」（降水合计 / 风速日最大），
 *     会比 90 分钟的实际比赛时段更粗；若日汇总都看不出效应，细化到小时也不会有。
 *   - 天气只可能影响进球量，不影响胜平负方向（方向来自赔率），故回测中仅作用于总进球。
 *
 * 用法：
 *   node pipeline/weather_backfill.js            # 全量回填（约 2 分钟）
 *   node pipeline/weather_backfill.js --force    # 忽略原始缓存重拉
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');
const OUT_DIR = path.join(__dirname, 'out');
const OUT = path.join(ROOT, 'data', 'weather_history.json');
const RAW_CACHE = path.join(OUT_DIR, 'weather_raw_cache.json');
const VENUES = require('./venues.js');
const { ALIAS } = require('./intel.js');
const BT = require('./backtest');

const WEATHER_DESC = {
  0: '晴', 1: '晴间多云', 2: '多云', 3: '阴', 45: '雾', 48: '霜雾',
  51: '小毛雨', 53: '毛雨', 55: '强毛雨', 61: '小雨', 63: '中雨', 65: '大雨',
  66: '冻雨', 67: '强冻雨', 71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '强阵雨', 82: '暴雨', 85: '阵雪', 86: '强阵雪',
  95: '雷雨', 96: '雷雨伴冰雹', 99: '强雷雨伴冰雹',
};

function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'football-analyst/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, url).href;
        return resolve(get(next, redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} ${url.slice(0, 90)}`));
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const normName = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// 英文队名（CSV）→ 中文键（venues.js）
function buildEnToCn() {
  const map = new Map();
  for (const [cn, en] of Object.entries(ALIAS)) {
    const k = normName(en);
    if (k && !map.has(k)) map.set(k, cn);
  }
  return map;
}

// 一次请求取某球场在 [start, end] 的日汇总；缺的日期返回 null
async function fetchRange(api, lat, lon, start, end, extra = '') {
  const url = `${api}?latitude=${lat}&longitude=${lon}` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max,weather_code` +
    `&timezone=UTC&start_date=${start}&end_date=${end}${extra}`;
  const j = JSON.parse(await get(url));
  const d = j && j.daily;
  const out = {};
  if (!d || !Array.isArray(d.time)) return out;
  for (let i = 0; i < d.time.length; i++) {
    const date = d.time[i];
    const precip = d.precipitation_sum ? d.precipitation_sum[i] : null;
    const wind = d.wind_speed_10m_max ? d.wind_speed_10m_max[i] : null;
    if (precip == null && wind == null) continue;
    const code = d.weather_code ? d.weather_code[i] : null;
    out[date] = {
      date, precip, wind,
      tMax: d.temperature_2m_max ? d.temperature_2m_max[i] : null,
      tMin: d.temperature_2m_min ? d.temperature_2m_min[i] : null,
      code, desc: WEATHER_DESC[code] || '未知',
    };
  }
  return out;
}

async function main() {
  const force = process.argv.includes('--force');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  // 直接用 CSV 真实赛果列表（含 id），避免依赖尚未生成的 results.json，保证可跑在校准之前
  const matches = await BT.loadRealRecords(false);
  if (!matches.length) throw new Error('CSV 无比赛记录，请先运行 node pipeline/backtest.js --refresh --fetch-only');

  const en2cn = buildEnToCn();
  // 按球场分组：key = "lat,lon"
  const groups = new Map();
  let noVenue = 0;
  for (const m of matches) {
    const cn = en2cn.get(normName(m.home));
    const v = cn ? VENUES.lookup(cn) : null;
    if (!v) { noVenue++; continue; }
    const key = `${v.lat},${v.lon}`;
    if (!groups.has(key)) groups.set(key, { lat: v.lat, lon: v.lon, dates: new Set(), ids: [] });
    const g = groups.get(key);
    g.dates.add(m.date);
    g.ids.push({ id: m.id, date: m.date });
  }
  const allDates = matches.map(m => m.date).sort();
  const start = allDates[0], end = allDates[allDates.length - 1];
  console.error(`[backfill] 比赛 ${matches.length} 场 | 球场分组 ${groups.size} 个 | 日期范围 ${start} ~ ${end} | 无球场 ${noVenue}`);

  // 原始缓存（按球场存日汇总），避免重复请求
  let raw = {};
  if (!force && fs.existsSync(RAW_CACHE)) {
    try { raw = JSON.parse(fs.readFileSync(RAW_CACHE, 'utf8')); } catch (e) { raw = {}; }
  }

  let done = 0, failed = 0;
  for (const [key, g] of groups) {
    // 增量：只补该球场尚未缓存的日期
    const missing = [...g.dates].filter(d => !(raw[key] && raw[key][d]));
    if (!missing.length) { done++; continue; }
    const reqStart = missing.sort()[0], reqEnd = missing.sort()[missing.length - 1];
    const days = Object.assign({}, raw[key] || {});
    try {
      // 历史归档（覆盖到约 5 天前）
      Object.assign(days, await fetchRange('https://archive-api.open-meteo.com/v1/archive', g.lat, g.lon, reqStart, reqEnd));
    } catch (e) { console.error(`  ! archive ${key}: ${e.message}`); }
    await sleep(180);
    try {
      // 最近 30 天用预报接口的 past_days 补齐（归档有延迟）
      Object.assign(days, await fetchRange('https://api.open-meteo.com/v1/forecast', g.lat, g.lon, reqStart, reqEnd, '&past_days=30&forecast_days=1'));
    } catch (e) { console.error(`  ! forecast ${key}: ${e.message}`); }
    await sleep(180);
    if (Object.keys(days).length) raw[key] = days; else failed++;
    done++;
    if (done % 20 === 0) {
      fs.writeFileSync(RAW_CACHE, JSON.stringify(raw));
      console.error(`  [${done}/${groups.size}] 球场已处理`);
    }
  }
  fs.writeFileSync(RAW_CACHE, JSON.stringify(raw));

  // 组装 byMatch
  const byMatch = {};
  let covered = 0;
  for (const [key, g] of groups) {
    const days = raw[key] || {};
    for (const { id, date } of g.ids) {
      const w = days[date];
      if (w) { byMatch[id] = w; covered++; }
    }
  }
  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'open-meteo archive + forecast(past_days)',
    note: '日汇总（降水合计/风速日最大），CSV 无开球时间，故未细化到小时',
    coverage: { total: matches.length, covered, rate: matches.length ? covered / matches.length : 0, stadiumGroups: groups.size, failedGroups: failed },
    byMatch,
  };
  fs.writeFileSync(OUT, JSON.stringify(payload));
  console.log(`[backfill] 覆盖 ${covered}/${matches.length} = ${(payload.coverage.rate * 100).toFixed(1)}%`);
  console.log(`[backfill] 写入 ${OUT}`);
  console.log(`[backfill] 原始缓存 ${RAW_CACHE}`);
}

if (require.main === module) main().catch(e => { console.error('[backfill] 失败：', e.message); process.exit(1); });
module.exports = { buildEnToCn, fetchRange };
