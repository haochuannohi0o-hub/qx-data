#!/usr/bin/env node
/* 近期赛果（中文）：football-data.co.uk 的 CSV 有滞后，无法核销近几天的预测。
 * 这里从 500.com 完场页补齐最近几天的比分，并在详情页补半场比分，
 * 写入 pipeline/out/live_results.json，供 ledger.js 每日核销。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(__dirname, 'out');
const OUT = path.join(OUT_DIR, 'live_results.json');
const PAGE = 'https://live.500.com/wanchang.php?e=';
const DETAIL = 'https://live.500.com/detail.php?fid=';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const KEEP_DAYS = 8;

const read = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const shiftDay = (iso, n) => new Date(new Date(iso + 'T00:00:00Z').getTime() + n * 864e5).toISOString().slice(0, 10);

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA, 'Referer': 'https://live.500.com/' } }, res => {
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

// 完场页：一行一场，gy="联赛,主队,客队"。
// 版式：<td>主队</td><td><div class="pk">全场比分</div></td><td>客队</td><td class="red">半场比分</td>
// 注意：class="red" 的比分是半场比分，全场比分在中间的 pk 区块里。
function parsePage(html, pageDate) {
  const rows = [];
  const re = /<tr id="a(\d+)" gy="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = re.exec(html))) {
    const id = m[1], gy = m[2], block = m[3];
    if (!/class="red">完<\/span>/.test(block)) continue;
    const pk = block.match(/<div class="pk">([\s\S]*?)<\/div>/);
    if (!pk) continue;
    const hs = pk[1].match(/class="clt1"[^>]*>\s*(\d+)\s*</);
    const as = pk[1].match(/class="clt3"[^>]*>\s*(\d+)\s*</);
    if (!hs || !as) continue;
    const ht = block.match(/<td align="center" class="red">\s*(\d+)\s*-\s*(\d+)\s*<\/td>/);
    const tm = block.match(/(\d{2}-\d{2})\s+(\d{2}:\d{2})/);
    const parts = gy.split(',');
    if (parts.length < 3 || !parts[0]) continue;
    rows.push({
      id, league: parts[0], home: parts[1], away: parts[2],
      page: pageDate, time: tm ? tm[1] + ' ' + tm[2] : null,
      h: Number(hs[1]), a: Number(as[1]),
      ht: ht ? { h: Number(ht[1]), a: Number(ht[2]) } : null,
    });
  }
  return rows;
}

// 详情页：半场：1-0
function parseHalf(html) {
  const m = html.match(/半场：\s*(\d+)\s*-\s*(\d+)/);
  return m ? { h: Number(m[1]), a: Number(m[2]) } : null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 详情页有频率限制（连续请求会返回 567），串行 + 间隔，遇到限流立即停
async function fetchHalf(id) {
  const r = await get(DETAIL + id);
  if (r.status === 200) {
    const ht = parseHalf(r.body);
    if (ht) return { ht };
  }
  return { blocked: r.status !== 200 };
}

async function main() {
  const results = read(path.join(ROOT, 'data/results.json'), {});
  const fixtures = read(path.join(ROOT, 'data/fixtures.json'), { matches: [] });
  const wanted = new Set([
    ...Object.keys(results.leagueMap || {}),
    ...(fixtures.matches || []).map(x => x.league),
  ]);
  // 500.com 与站点的联赛名差异（亚冠杯=亚冠精英）
  const LEAGUE_ALIAS = { '亚冠杯': '亚冠精英', '亚冠联2': '亚冠二级', '欧冠杯': '欧冠', '欧联': '欧联杯', '欧罗巴': '欧联杯', '欧协联': '欧会杯' };
  const keep = x => wanted.has(x.league) || wanted.has(LEAGUE_ALIAS[x.league]);
  const prev = read(OUT, { matches: [] });
  const cache = new Map((prev.matches || []).map(x => [`${x.league}|${x.page}|${x.home}|${x.away}`, x]));

  const base = today();
  const dates = [];
  // 每次重拉保留窗口内的全部完场页，确保历史比分口径修正后能覆盖旧缓存
  for (let i = 0; i <= KEEP_DAYS; i++) dates.push(shiftDay(base, -i));

  for (const d of dates) {
    let res;
    try { res = await get(PAGE + d); }
    catch (e) { console.error(`[live] ${d} 拉取失败：${e.message}`); continue; }
    if (res.status !== 200) { console.error(`[live] ${d} HTTP ${res.status}`); continue; }
    const rows = parsePage(res.body, d).filter(keep);
    rows.forEach(r => {
      const key = `${r.league}|${r.page}|${r.home}|${r.away}`;
      const old = cache.get(key);
      if (old && old.ht && !r.ht) r.ht = old.ht; // 保留已补到的半场比分
      cache.set(key, r);
    });
    console.error(`[live] ${d} 完场 ${rows.length} 场（关注联赛）`);
    await sleep(250);
  }

  // 补半场比分：只补缺失的，串行限速（详情页有频控）；剩余的下次继续补
  const need = Array.from(cache.values()).filter(x => !x.ht);
  let miss = 0, blocked = false;
  for (const x of need) {
    if (blocked) break;
    const r = await fetchHalf(x.id);
    if (r.ht) x.ht = r.ht;
    else { miss++; blocked = !!r.blocked; }
    await sleep(500);
  }

  const floor = shiftDay(base, -KEEP_DAYS);
  const matches = Array.from(cache.values())
    .filter(x => x.page >= floor)
    .sort((a, b) => String(a.page).localeCompare(String(b.page)) || String(a.time).localeCompare(String(b.time)));

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ updatedAt: new Date().toISOString(), source: 'live.500.com', matches }));
  const withHalf = matches.filter(x => x.ht).length;
  console.log(`[live] 近期完场 ${matches.length} 场 | 含半场 ${withHalf} 场${miss ? `（${miss} 场详情未取到）` : ''} | 日期 ${dates[dates.length - 1]}~${dates[0]}`);
}

module.exports = { parsePage, parseHalf };
if (require.main === module) main().catch(e => { console.error('[live] FAIL:', e.message); process.exit(1); });
