#!/usr/bin/env node
/* 在盘状态采集 + 在盘推演
 *
 * 数据源（均为 500.com 免费页，无需登录）：
 *   1) https://live.500.com/2h1.php  —— 当日全部赛事：状态(上/中/下)、比分、半场比分、红/黄牌
 *   2) https://live.500.com/detail.php?fid=xxx —— 实时技术统计（控球/射门/射正/角球/威胁进攻）+ 带分钟的事件流
 *
 * 输出：
 *   data/live_state.json           —— 前端「直播」tab 用的在盘推演
 *   pipeline/out/live_snapshots.jsonl —— 逐次快照，供日后训练/验证在盘模型
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

global.window = {};
require(path.join(__dirname, '..', 'js', 'data.js'));
require(path.join(__dirname, '..', 'js', 'model.js'));
const MODEL = global.window.FOOTBALL_MODEL;

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'live_state.json');
const SNAP = path.join(__dirname, 'out', 'live_snapshots.jsonl');
const PAGE_ALL = 'https://live.500.com/2h1.php';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const STATS_MAX = 10;      // 每轮抓多少个详情页（500 详情页有风控，抓多了会被 567 拦截）
const STATS_MAX_WATCH = 8; // 关注联赛优先
const STATS_CONCURRENCY = 2;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 500 详情页的 567 是概率性风控：隔 1 秒左右重试一次，命中率明显提升；仍失败则跳过，下轮轮转再补
async function getDetail(fid) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const d = await get(`https://live.500.com/detail.php?fid=${fid}`).catch(() => null);
    if (d && d.status === 200) return parseDetail(d.body);
    if (attempt === 0) await sleep(800 + Math.floor(Math.random() * 700));
  }
  return null;
}

// 文字直播事件是累加的：本轮没抓到详情页时，沿用上一轮已累积的事件，避免事件列表"闪退"
const mergeEvents = (oldEvs, newEvs) => {
  if (!Array.isArray(newEvs)) return Array.isArray(oldEvs) ? oldEvs : null;
  const key = e => `${e.min}|${e.type}|${e.side}|${e.player || ''}|${e.inPlayer || ''}`;
  const map = new Map();
  (oldEvs || []).forEach(e => map.set(key(e), e));
  newEvs.forEach(e => map.set(key(e), e));
  return [...map.values()].sort((a, b) => parseInt(a.min, 10) - parseInt(b.min, 10));
};
// 关注联赛：详情页（技术统计 + 文字事件流）优先刷新
const WATCH_LEAGUE_RE = /亚冠|亚精英|欧冠|欧联|欧会|欧协|日职|澳超|英超|西甲|德甲|意甲|法甲|英冠|巴甲|中超|荷甲|葡超|苏超|土超|俄超|美职|挪超|比甲|意乙|英甲|世预|欧国联/;

const LEAGUE_ALIAS = { '亚冠杯': '亚冠精英', '欧冠杯': '欧冠', '欧联': '欧联杯', '欧罗巴': '欧联杯', '欧协联': '欧会杯' };
const TEAM_ALIAS = {
  '纽喷气机': '纽卡斯尔喷气机', '新城堡联': '纽卡斯尔喷气机', '新城堡联队': '纽卡斯尔喷气机',
  '柏雷素爾': '柏太阳神', '柏雷素尔': '柏太阳神', '柏雷素': '柏太阳神',
  '阿仙奴': '阿森纳', '巴塞隆拿': '巴塞罗那', '加拉塔萨': '加拉塔萨雷',
  '莱红牛': '莱比锡红牛', '比利亚雷': '比利亚雷亚尔', '萨巴赫': '沙巴巴库',
  '布里兰': '武里南联', '曼谷港务': '曼谷联', '曼谷玻璃': '曼谷联',
};
const canon = s => String(s || '').replace(/\s+/g, '');
const normTeam = n => TEAM_ALIAS[n] || n;
const normLeague = n => LEAGUE_ALIAS[n] || n;

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA, Referer: 'https://live.500.com/' }, timeout: 20000 }, res => {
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
    req.setTimeout(20000, () => req.destroy(new Error('请求超时')));
  });
}

const stripTags = s => String(s || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

// 盘口中文 → 数值（受X 记为负，即主队受让）
const HC_MAP = {
  '平手': 0, '平手/半球': 0.25, '半球': 0.5, '半球/一球': 0.75, '一球': 1, '一球/球半': 1.25,
  '球半': 1.5, '球半/两球': 1.75, '两球': 2, '两球/两球半': 2.25, '两球半': 2.5,
  '两球半/三球': 2.75, '三球': 3, '三球/三球半': 3.25, '三球半': 3.5, '三球半/四球': 3.75, '四球': 4,
};

// "平手/半球<br/>2.5" → { line: 0.25, total: 2.5 }
function parseOddsCell(html) {
  const parts = String(html).split(/<br\s*\/?>/i).map(x => canon(stripTags(x)));
  if (!parts.length) return null;
  const hcRaw = parts[0];
  const totalRaw = parts[1] || '';
  const hcName = hcRaw.replace(/^受/, '');
  const baseLine = HC_MAP[hcName];
  if (!Number.isFinite(baseLine)) return null;
  const tNums = totalRaw.split('/').map(Number).filter(Number.isFinite);
  if (!tNums.length) return null;
  const total = tNums.reduce((a, b) => a + b, 0) / tNums.length;
  if (!(total >= 0.5 && total <= 6.5)) return null;
  return { line: /^受/.test(hcRaw) ? -baseLine : baseLine, total, hcName };
}

// "0.85<br/>0.88" → 去水后的双方概率
function parseWaters(html) {
  const parts = String(html).split(/<br\s*\/?>/i).map(x => Number(stripTags(x)));
  if (parts.length < 2 || !parts.slice(0, 2).every(Number.isFinite)) return null;
  const [w1, w2] = parts.slice(0, 2).map(v => (v > 1 ? v : v + 1));
  if (!(w1 > 1) || !(w2 > 1)) return null;
  const i1 = 1 / w1, i2 = 1 / w2;
  return { home: i1 / (i1 + i2), away: i2 / (i1 + i2) };
}


// 由亚盘 + 大小球反解赛前 λ（与 fitXG 同思路：总进球固定，解净胜球差）
function xgFromLines(odds, waters, totalWaters) {
  if (!odds) return null;
  let total = odds.total;
  if (totalWaters) {
    const shift = (0.5 - totalWaters.home) * 0.8; // 大球偏热 → 总进球略高
    total = Math.max(1.2, Math.min(5.5, total + shift));
  }
  if (!waters) return { xgH: total / 2, xgA: total / 2 };
  const target = clampNum(waters.home, 0.05, 0.95);
  const line = odds.line;
  const pCover = (s) => {
    const lh = (total + s) / 2, la = (total - s) / 2;
    if (lh <= 0 || la <= 0) return s > 0 ? 1 : 0;
    let p = 0, acc = 0;
    for (let i = 0; i <= 9; i++) for (let j = 0; j <= 9; j++) {
      const pr = MODEL.poisson(i, lh) * MODEL.poisson(j, la);
      acc += pr;
      if (i - j > line) p += pr;
    }
    return acc > 0 ? p / acc : 0.5;
  };
  let lo = -3, hi = 3;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    if (pCover(mid) < target) lo = mid; else hi = mid;
  }
  const s = (lo + hi) / 2;
  return { xgH: Math.max(0.15, (total + s) / 2), xgA: Math.max(0.15, (total - s) / 2) };
}
const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// 队名清洗：去掉排名 [03]、红/黄牌数字、让球数字
function cleanTeam(html) {
  return stripTags(String(html)
    .replace(/<span class="(?:yellow|red)card"[^>]*>[\s\S]*?<\/span>/g, '')
    .replace(/<span class="gray"[^>]*>[\s\S]*?<\/span>/g, ''))
    .replace(/\[\d+\]/g, '').trim();
}


// ==== 1. 全部赛事页解析 ====
function parseBoard(html) {
  const rows = [];
  const re = /<tr id="a(\d+)"[^>]*status="(\d+)"[^>]*gy="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = re.exec(html))) {
    const fid = m[1], statusAttr = Number(m[2]);
    const gy = m[3].split(',');
    if (gy.length < 3) continue;
    const block = m[4];
    const cells = [...block.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => x[1]);
    if (cells.length < 9) continue;

    const league = normLeague(stripTags(cells[1]));
    const kickRaw = stripTags(cells[3]);            // 11-30 18:00
    const homeCell = cells[5], scoreCell = cells[6], awayCell = cells[7], htCell = cells[8];
    const hcWaters = parseWaters(cells[9]);
    const odds = parseOddsCell(cells[10]);
    const totalWaters = parseWaters(cells[11] || '');

    const hName = normTeam(cleanTeam(homeCell));
    const aName = normTeam(cleanTeam(awayCell));
    const scoreM = scoreCell.match(/class="clt1"[^>]*>\s*(\d+)\s*<[\s\S]*?class="clt3"[^>]*>\s*(\d+)\s*</);
    const score = scoreM ? { h: Number(scoreM[1]), a: Number(scoreM[2]) } : null;
    const htM = stripTags(htCell).match(/^(\d+)\s*-\s*(\d+)$/);
    const ht = htM ? { h: Number(htM[1]), a: Number(htM[2]) } : null;
    const countOf = (cell, cls) => {
      const x = cell.match(new RegExp(`class="${cls}"[^>]*>\\s*(\\d+)\\s*<`));
      return x ? Number(x[1]) : 0;
    };
    rows.push({
      fid, statusAttr, league, home: hName, away: aName, kickRaw,
      score, ht,
      red: { h: countOf(homeCell, 'redcard'), a: countOf(awayCell, 'redcard') },
      yellow: { h: countOf(homeCell, 'yellowcard'), a: countOf(awayCell, 'yellowcard') },
      odds, hcWaters, totalWaters,
    });
  }
  return rows;
}

// 开球时间 → 时间戳（500 的"今日"含次日凌晨场，按差值 >12h 回退一天）
function kickoffTs(kickRaw, now) {
  const m = String(kickRaw).match(/(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const cn = new Date(now + 8 * 3600e3);
  const year = cn.getUTCFullYear();
  let t = Date.parse(`${year}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}T${m[3].padStart(2, '0')}:${m[4]}:00+08:00`);
  if (!Number.isFinite(t)) return null;
  if (t - now > 12 * 3600e3) t -= 24 * 3600e3;
  if (now - t > 12 * 3600e3) t += 24 * 3600e3;
  return t;
}

// 分钟：上半场按已过时间，中场固定 45，下半场扣除 15 分钟中场休息
function estimateMinute(row, now) {
  const ko = kickoffTs(row.kickRaw, now);
  const elapsed = ko ? (now - ko) / 60000 : null;
  if (row.statusAttr === 2) return 45;
  if (elapsed == null) return row.statusAttr === 3 ? 60 : 30;
  if (row.statusAttr === 1) return Math.max(1, Math.min(45, Math.round(elapsed)));
  if (row.statusAttr === 3) return Math.max(46, Math.min(90, Math.round(elapsed - 15)));
  return Math.max(0, Math.min(90, Math.round(elapsed)));
}

// ==== 2. 详情页：实时技术统计 + 事件流 ====
const STAT_KEYS = ['射门', '射正', '射门不中', '角球', '越位', '红牌', '黄牌', '进攻', '威胁进攻', '任意球', '救球', '控球'];

// 事件图标 → 事件类型（页面底部图例：1入球 2乌龙 3点球 4黄牌 5红牌 6两黄变红 7入球无效 8换人 9换入 10换出）
const EVENT_TYPES = {
  1: '进球', 2: '乌龙', 3: '点球', 4: '黄牌', 5: '红牌',
  6: '两黄变红', 7: '入球无效', 8: '换人', 9: '换入', 10: '换出',
};

// 解析详情页中部的文字事件流（class="mtable"）：分钟 + 事件类型 + 主客 + 球员
function parseEvents(html) {
  const start = html.indexOf('class="mtable"');
  if (start < 0) return [];
  const end = html.indexOf('</table>', start);
  const seg = html.slice(start, end < 0 ? html.length : end);
  const out = [];
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = rowRe.exec(seg))) {
    const tds = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => x[1]);
    if (tds.length !== 5) continue;
    const minRaw = stripTags(tds[2]).replace(/[′']/g, '');
    if (!/^\d{1,3}(\+\d{1,2})?$/.test(minRaw)) continue;
    const leftIcon = (tds[0].match(/images\/row\/(\d+)\.gif/) || [])[1];
    const rightIcon = (tds[4].match(/images\/row\/(\d+)\.gif/) || [])[1];
    const icon = Number(leftIcon || rightIcon);
    if (!EVENT_TYPES[icon]) continue;
    const side = leftIcon ? 'h' : 'a';
    const cell = side === 'h' ? tds[1] : tds[3];
    // 名字在括号里；换人一格含两个名字（上场/下场）
    const names = [...cell.matchAll(/\(([^)]*)\)/g)].map(x => stripTags(x[1])).filter(Boolean);
    const plain = stripTags(cell.replace(/<img[^>]*>/g, ''));
    const ev = { min: minRaw, type: EVENT_TYPES[icon], side };
    if (names.length >= 2) { ev.inPlayer = names[0]; ev.outPlayer = names[1]; }
    else if (names.length === 1) ev.player = names[0];
    else if (plain) ev.player = plain;
    out.push(ev);
  }
  // 页面是自上而下按时间排的，统一按分钟升序
  return out.sort((x, y) => parseInt(x.min, 10) - parseInt(y.min, 10));
}

function parseDetail(html) {
  const stats = {};
  const re = /<tr>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = re.exec(html))) {
    const tds = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => x[1]);
    if (tds.length !== 5) continue;
    const label = stripTags(tds[2]);
    if (!STAT_KEYS.includes(label)) continue;
    const h = parseFloat(stripTags(tds[1]).replace('%', ''));
    const a = parseFloat(stripTags(tds[3]).replace('%', ''));
    if (Number.isFinite(h) && Number.isFinite(a)) stats[label] = { h, a };
  }
  const events = parseEvents(html);
  // 事件分钟：优先用解析出的事件，退回页面上的 38' 41' 61' 等
  const mins = events.length
    ? events.map(e => parseInt(e.min, 10)).filter(Number.isFinite)
    : [...html.matchAll(/(\d{1,3})['′]/g)].map(x => Number(x[1])).filter(n => n >= 1 && n <= 120);
  const lastEventMinute = mins.length ? Math.max(...mins) : null;
  return { stats, events, lastEventMinute, eventCount: mins.length };
}

async function pMap(items, fn, limit) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx], idx); } catch (e) { out[idx] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

// ==== 3. 关联赛前推演（取 xgH/xgA 作为在盘先验）====
function loadFixtures() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'fixtures.json'), 'utf8')); }
  catch (e) { return { matches: [] }; }
}

function findFixture(fixtures, row) {
  const bL = normLeague(row.league), bH = canon(row.home), bA = canon(row.away);
  return (fixtures.matches || []).find(m => {
    if (normLeague(m.league) !== bL) return false;
    const mH = canon(m.homeAll || m.home), mA = canon(m.awayAll || m.away);
    return (mH === bH || mH.includes(bH) || bH.includes(mH)) && (mA === bA || mA.includes(bA) || bA.includes(mA));
  }) || null;
}

async function main() {
  const now = Date.now();
  const prevState = (() => { try { return JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { return null; } })();
  const prevEvents = new Map();
  ((prevState && prevState.matches) || []).forEach(m => {
    if (Array.isArray(m.events) && m.events.length) prevEvents.set(String(m.fid), m.events);
  });
  const res = await get(PAGE_ALL);
  if (res.status !== 200) throw new Error('HTTP ' + res.status);
  const board = parseBoard(res.body);
  // status: 1=上半场 2=中场 3=下半场；开球超过 130 分钟视为数据滞后的"已完场"，不当作在盘
  const live = board.filter(r => {
    if (![1, 2, 3].includes(r.statusAttr)) return false;
    const ko = kickoffTs(r.kickRaw, now);
    return ko != null && now >= ko && (now - ko) <= 110 * 60000;
  });

  // 未开赛场次：竞彩未出赛程时，用 500 盘面的亚盘+大小球反解赛前 λ，补充赛前推演
  const upcoming = board.filter(r => {
    const ko = kickoffTs(r.kickRaw, now);
    return ko != null && ko > now && (ko - now) <= 36 * 3600e3;
  });

  // 详情页轮转抓取：关注联赛优先（文字直播/技术统计要新鲜），其余按 fid 取模打散
  const rot = Math.floor(now / 300000) % 7;
  const watchedPick = live.filter(r => WATCH_LEAGUE_RE.test(r.league)).slice(0, STATS_MAX_WATCH);
  const watchedFids = new Set(watchedPick.map(r => r.fid));
  const restPick = live
    .filter(r => !watchedFids.has(r.fid) && Number(r.fid) % 7 === rot)
    .slice(0, Math.max(0, STATS_MAX - watchedPick.length));
  const pick = [...watchedPick, ...restPick];

  const details = await pMap(pick, async r => getDetail(r.fid), STATS_CONCURRENCY);

  const detailMap = new Map();
  pick.forEach((r, i) => { if (details[i]) detailMap.set(r.fid, details[i]); });

  const fixtures = loadFixtures();
  const out = [];
  const snap = [];
  for (const r of live) {
    if (!r.score) continue;
    const fx = findFixture(fixtures, r);
    const det = detailMap.get(r.fid) || null;
    let minute = estimateMinute(r, now);
    if (det && det.lastEventMinute && det.lastEventMinute > minute) minute = Math.min(90, det.lastEventMinute);
    // 赛前 λ：优先用我方赛前推演（含 xG/情报），否则用 500 盘面的亚盘+大小球反解
    const fromLines = xgFromLines(r.odds, r.hcWaters, r.totalWaters);
    const xgH = fx && fx.pred && Number.isFinite(fx.pred.xgH) ? fx.pred.xgH : (fromLines ? fromLines.xgH : null);
    const xgA = fx && fx.pred && Number.isFinite(fx.pred.xgA) ? fx.pred.xgA : (fromLines ? fromLines.xgA : null);
    // 赛前预测比分：优先用我方赛前推演；没有推演的场次用盘口反解 λ 在 0-0/0 分钟重算一次，保证列表都能展示"原本预测"
    let pre = null;
    if (fx && fx.pred) {
      pre = {
        xgH, xgA, pick1x2: fx.pred.pick1x2, confidence: fx.pred.confidence,
        totalExpected: fx.pred.totalExpected,
        score: fx.pred.scores && fx.pred.scores[0] ? fx.pred.scores[0].score : null,
        source: 'fixtures',
      };
    } else if (Number.isFinite(xgH) && Number.isFinite(xgA)) {
      const pv = MODEL.predictLive({
        xgH, xgA, minute: 0, scoreH: 0, scoreA: 0, redH: 0, redA: 0,
        secondHalfShare: 0.6, rho: -0.03,
      });
      pre = {
        xgH, xgA, pick1x2: pv.pick1x2, confidence: pv.confidence,
        totalExpected: pv.totalExpected,
        score: pv.scores && pv.scores[0] ? pv.scores[0].score : null,
        source: 'lines',
      };
    }
    const base = {
      fid: r.fid, league: r.league, home: r.home, away: r.away,
      minute, score: r.score, ht: r.ht, red: r.red, yellow: r.yellow,
      stats: det ? det.stats : null,
      events: mergeEvents(prevEvents.get(String(r.fid)), det ? det.events : null),
      lines: r.odds ? { hc: r.odds.hcName, total: r.odds.total } : null,
      xgH: Number.isFinite(xgH) ? +xgH.toFixed(2) : null,
      xgA: Number.isFinite(xgA) ? +xgA.toFixed(2) : null,
      xgSource: fx && fx.pred ? 'fixtures' : (fromLines ? 'lines' : null),
      fixtureId: fx ? fx.id : null,
      pre,
    };
    if (Number.isFinite(xgH) && Number.isFinite(xgA)) {
      const lv = MODEL.predictLive({
        xgH, xgA, minute,
        scoreH: r.score.h, scoreA: r.score.a,
        redH: r.red.h, redA: r.red.a,
        secondHalfShare: 0.6, rho: -0.03,
      });
      base.live = {
        r1x2: lv.r1x2, pick1x2: lv.pick1x2, confidence: lv.confidence,
        nextGoal: lv.nextGoal, scores: lv.scores.slice(0, 5),
        totalExpected: lv.totalExpected, remH: lv.remH, remA: lv.remA,
      };
    } else {
      base.live = null;
    }
    out.push(base);
    snap.push({
      at: new Date(now).toISOString(), fid: r.fid, league: r.league, home: r.home, away: r.away,
      minute, h: r.score.h, a: r.score.a, htH: r.ht ? r.ht.h : null, htA: r.ht ? r.ht.a : null,
      redH: r.red.h, redA: r.red.a, xgH, xgA, xgSource: base.xgSource,
      lines: base.lines,
      stats: det ? det.stats : null,
      live: base.live ? { p: base.live.r1x2, pick: base.live.pick1x2 } : null,
    });
  }

  out.sort((x, y) => (y.minute || 0) - (x.minute || 0));

  // 赛前推演：亚盘 + 大小球反解 λ 后用同一套泊松算胜平负/比分/总进球
  const prematch = [];
  for (const r of upcoming) {
    const fromLines = xgFromLines(r.odds, r.hcWaters, r.totalWaters);
    if (!fromLines || !Number.isFinite(fromLines.xgH) || !Number.isFinite(fromLines.xgA)) continue;
    const pv = MODEL.predictLive({
      xgH: fromLines.xgH, xgA: fromLines.xgA, minute: 0,
      scoreH: 0, scoreA: 0, redH: 0, redA: 0,
      secondHalfShare: 0.6, rho: -0.03,
    });
    const ko = kickoffTs(r.kickRaw, now);
    const cn = new Date(ko + 8 * 3600e3).toISOString();
    prematch.push({
      fid: r.fid,
      league: r.league,
      home: r.home,
      away: r.away,
      kickoff: new Date(ko).toISOString(),
      date: cn.slice(5, 10),
      time: cn.slice(11, 16),
      lines: r.odds ? { hc: r.odds.hcName, total: r.odds.total } : null,
      xgH: +fromLines.xgH.toFixed(2),
      xgA: +fromLines.xgA.toFixed(2),
      pred: {
        r1x2: pv.r1x2, pick1x2: pv.pick1x2, confidence: pv.confidence,
        totalExpected: pv.totalExpected, scores: pv.scores.slice(0, 6), ttg: pv.ttg,
      },
      predSource: 'lines',
    });
  }
  prematch.sort((a, b) => a.kickoff.localeCompare(b.kickoff));
  fs.writeFileSync(path.join(ROOT, 'data', 'prematch.json'), JSON.stringify({
    generatedAt: new Date(now).toISOString(), count: prematch.length, matches: prematch,
  }));

  const payload = {
    generatedAt: new Date(now).toISOString(),
    count: out.length,
    withModel: out.filter(x => x.live).length,
    withStats: out.filter(x => x.stats).length,
    prematchCount: prematch.length,
    matches: out,
  };
  fs.writeFileSync(OUT, JSON.stringify(payload));
  fs.mkdirSync(path.dirname(SNAP), { recursive: true });
  if (snap.length) fs.appendFileSync(SNAP, snap.map(s => JSON.stringify(s)).join('\n') + '\n');
  console.log(`[live_state] 在盘 ${out.length} 场 | 可推演 ${payload.withModel} | 含技术统计 ${payload.withStats} | 赛前 ${prematch.length}`);
}

main().catch(e => { console.error('[live_state] FAIL:', e.message); process.exit(1); });
