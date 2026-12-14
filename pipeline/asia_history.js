#!/usr/bin/env node
/* 亚洲赛果历史库：补 J1 / 澳超 / 亚冠精英 的球队近况数据。
 *
 * 数据源：500.com 完场页（按日期），GB18030 编码。
 * 口径：只取已完赛且比分为数字的比赛；日期用 500 的完场页日期。
 * 输出 pipeline/out/asia_results.json，供 fixtures.js 计算球队近 10 场总进球。
 * 缓存：pipeline/out/asia_raw/<date>.html，历史页只拉一次，最近 2 天每次刷新。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out', 'asia_results.json');
const RAW = path.join(__dirname, 'out', 'asia_raw');
const BASE = 'https://live.500.com/wanchang.php?e=';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BACKFILL_DAYS = Number(process.env.ASIA_BACKFILL_DAYS || 80);
const KEEP_DAYS = 160;
// 500 联赛名 → 站点使用的规范名
const LEAGUE = { '亚冠杯': '亚冠精英', '亚冠精英': '亚冠精英', '日职': '日职联', '澳超': '澳超' };

const shiftDay = (iso, n) => new Date(new Date(iso + 'T00:00:00Z').getTime() + n * 864e5).toISOString().slice(0, 10);
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA, Referer: 'https://live.500.com/' } }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        let body;
        try { body = new TextDecoder('gb18030').decode(Buffer.concat(chunks)); }
        catch (e) { body = Buffer.concat(chunks).toString('utf8'); }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    req.setTimeout(25000, () => req.destroy(new Error('请求超时')));
  });
}

// 完场页：全场比分在中间的 pk 区块（clt1/clt3），红字格是半场，不取。
function parsePage(html, pageDate) {
  const rows = [];
  const re = /<tr id="a(\d+)" gy="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = re.exec(html))) {
    const gy = m[2].split(',');
    if (gy.length < 3) continue;
    const league = LEAGUE[gy[0]];
    if (!league) continue;
    const block = m[3];
    const pk = block.match(/<div class="pk">([\s\S]*?)<\/div>/);
    if (!pk) continue;
    const hs = pk[1].match(/class="clt1"[^>]*>\s*(\d+)\s*</);
    const as = pk[1].match(/class="clt3"[^>]*>\s*(\d+)\s*</);
    if (!hs || !as) continue;
    rows.push({ date: pageDate, league, home: gy[1], away: gy[2], h: Number(hs[1]), a: Number(as[1]) });
  }
  return rows;
}

async function loadPage(date, force) {
  fs.mkdirSync(RAW, { recursive: true });
  const file = path.join(RAW, `${date}.html`);
  if (!force && fs.existsSync(file) && fs.statSync(file).size > 1000) return parsePage(fs.readFileSync(file, 'utf8'), date);
  const res = await get(BASE + date);
  if (res.status !== 200) throw new Error('HTTP ' + res.status);
  fs.writeFileSync(file, res.body);
  return parsePage(res.body, date);
}

async function main() {
  const base = today();
  const prev = readJson(OUT, { matches: [] });
  const map = new Map((prev.matches || []).map(x => [`${x.date}|${x.home}|${x.away}`, x]));
  const dates = [];
  for (let i = 0; i < BACKFILL_DAYS; i++) dates.push(shiftDay(base, -i));
  let fetched = 0, failed = 0;
  for (const d of dates) {
    // 最近 2 天强制刷新，其余有缓存就复用
    const force = d >= shiftDay(base, -1);
    try {
      const rows = await loadPage(d, force);
      rows.forEach(r => map.set(`${r.date}|${r.home}|${r.away}`, r));
      fetched++;
    } catch (e) {
      failed++;
      if (failed <= 3) console.error(`[asia] ${d} 拉取失败：${e.message}`);
    }
    if (force) await sleep(300);
  }
  const floor = shiftDay(base, -KEEP_DAYS);
  const matches = Array.from(map.values())
    .filter(x => x.date >= floor)
    .sort((a, b) => a.date.localeCompare(b.date) || a.home.localeCompare(b.home));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ updatedAt: new Date().toISOString(), source: 'live.500.com', matches }));
  const by = {};
  matches.forEach(x => { by[x.league] = (by[x.league] || 0) + 1; });
  console.log(`[asia] ${matches.length} 场 | ${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(' · ')} | 页面 ${fetched} 成功 ${failed} 失败`);
}

main().catch(e => { console.error('[asia] FAIL:', e.message); process.exit(1); });
