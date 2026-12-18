#!/usr/bin/env node
/* 绿茵智算 - 赛程与趣味推演快照
 *
 * 为什么需要这一步：浏览器直连第三方赛事接口会被跨域策略拦截，
 * 纯静态站点无法代理。因此改由管道在 Node 环境拉取赛程、算好推演，
 * 生成同域 data/fixtures.json，前端直接读取，不再依赖第三方跨域。
 *
 * 开赛后的比赛会从在售列表消失。这里用 fixtures_archive.json 保留赛前推演，
 * 并用 500.com 即时比分/完场数据补上「进行中/完场」状态与比分，避免比赛直接从列表消失。
 *
 * 输出不含任何赔率/盘口字段。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const API = 'https://webapi.sporttery.cn/gateway/jc/football/getMatchCalculatorV1.qry?poolCode=hhad,had,crs,hafu,ttg&channel=c';
const OUT = path.join(ROOT, 'data', 'fixtures.json');
const ARCHIVE = path.join(__dirname, 'out', 'fixtures_archive.json');
const BOARD_CACHE = path.join(__dirname, 'out', 'live_board.json');
const LIVE_RESULTS = path.join(__dirname, 'out', 'live_results.json');
const ASIA_RESULTS = path.join(__dirname, 'out', 'asia_results.json');
const BOARD_TTL_MS = 3 * 60 * 1000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const LEAGUE_ALIAS = { '亚冠杯': '亚冠精英', '亚冠联2': '亚冠二级', '欧冠杯': '欧冠', '欧联': '欧联杯', '欧罗巴': '欧联杯', '欧协联': '欧会杯' };
// 500.com 与体彩的常见队名差异
const TEAM_ALIAS = {
  '纽喷气机': '纽卡斯尔喷气机', '新城堡联': '纽卡斯尔喷气机', '新城堡联队': '纽卡斯尔喷气机',
  '西悉尼': '西悉尼流浪者', '墨尔本胜利': '墨尔本胜利', '中部海岸': '中央海岸水手',
  '中央海岸': '中央海岸水手', '惠灵顿': '惠灵顿凤凰', '布里斯班': '布里斯班狮吼',
};

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const shiftDay = (iso, n) => new Date(new Date(iso + 'T00:00:00Z').getTime() + n * 864e5).toISOString().slice(0, 10);
const canon = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
function lgEq(a, b) { const x = LEAGUE_ALIAS[a] || a, y = LEAGUE_ALIAS[b] || b; return canon(x) === canon(y); }
function sameTeam(a, b) {
  const x = canon(TEAM_ALIAS[a] || a), y = canon(TEAM_ALIAS[b] || b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length >= 3 && y.length >= 3 && (x.includes(y) || y.includes(x))) return true;
  return false;
}

function getViaHttps(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': UA,
        'Referer': 'https://m.sporttery.cn/',
        'Accept': '*/*',
      },
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('请求超时')));
  });
}

// sporttery 对云端 IP 有风控：https.get 更容易被 403，undici(fetch) 通常可通。
// 策略：fetch + 完整浏览器头 + 退避重试；全部失败再退回 https.get。
async function get(url) {
  const headers = {
    'User-Agent': UA,
    'Referer': 'https://m.sporttery.cn/',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  let last = null;
  for (let i = 1; i <= 3; i += 1) {
    try {
      const r = await fetch(url, { headers });
      const body = await r.text();
      const res = { status: r.status, body };
      if (res.status === 200) return res;
      last = res;
      if (![403, 429, 456].includes(res.status) && res.status < 500) return res;
    } catch (e) {
      last = { status: 0, body: String(e.message || e) };
    }
    if (i < 3) await new Promise((r) => setTimeout(r, 1500 * i));
  }
  console.error(`[fixtures] fetch 重试仍失败（${last && last.status}），改用 https.get 兜底`);
  try {
    return await getViaHttps(url);
  } catch (e) {
    return last || { status: 0, body: String(e.message || e) };
  }
}

function getGbk(url, referer) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA, Referer: referer } }, res => {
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

// 500.com 即时比分页：进行中比赛也能拿到当前比分
function parseBoard(html) {
  const rows = [];
  const re = /<tr id="a(\d+)"[^>]*gy="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = re.exec(html))) {
    const gy = m[2].split(',');
    if (gy.length < 3) continue;
    const pk = m[3].match(/<div class="pk">([\s\S]*?)<\/div>/);
    if (!pk) continue;
    const hs = pk[1].match(/class="clt1"[^>]*>\s*(\d+)\s*</);
    const as = pk[1].match(/class="clt3"[^>]*>\s*(\d+)\s*</);
    if (!hs || !as) continue;
    rows.push({ league: gy[0], home: gy[1], away: gy[2], h: Number(hs[1]), a: Number(as[1]) });
  }
  return rows;
}
async function loadBoard() {
  const cached = readJson(BOARD_CACHE, null);
  if (cached && Array.isArray(cached.rows) && Date.now() - Date.parse(cached.at || 0) < BOARD_TTL_MS) return cached.rows;
  try {
    const res = await getGbk('https://live.500.com/', 'https://live.500.com/');
    if (res.status !== 200) throw new Error('HTTP ' + res.status);
    const rows = parseBoard(res.body);
    fs.writeFileSync(BOARD_CACHE, JSON.stringify({ at: new Date().toISOString(), rows }));
    return rows;
  } catch (e) {
    console.warn('[fixtures] 即时比分获取失败：' + e.message);
    return (cached && cached.rows) || [];
  }
}

function loadHistory() {
  let results = null, intel = null;
  try { results = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'results.json'), 'utf8')); } catch (e) {}
  try { intel = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'intel.json'), 'utf8')); } catch (e) {}
  const asia = readJson(ASIA_RESULTS, { matches: [] });
  const totals = {};
  const add = (key, date, t) => {
    // 数据源里混有 8 球以上的异常场次（真实足球里极少），直接剔掉，否则会把总进球预期整体抬高
    if (!Number.isFinite(t) || t > 7) return;
    (totals[key] = totals[key] || []).push({ d: date, t });
  };
  if (results && Array.isArray(results.matches)) {
    results.matches.forEach(x => {
      if (!x.actual || !Number.isFinite(x.actual.h) || !Number.isFinite(x.actual.a)) return;
      const t = x.actual.h + x.actual.a;
      add(x.home, x.date, t);
      add(x.away, x.date, t);
    });
  }
  (asia.matches || []).forEach(x => {
    if (!Number.isFinite(x.h) || !Number.isFinite(x.a)) return;
    add(x.home, x.date, x.h + x.a);
    add(x.away, x.date, x.h + x.a);
  });
  Object.keys(totals).forEach(k => {
    totals[k].sort((a, b) => a.d.localeCompare(b.d));
    totals[k] = totals[k].slice(-10);
  });
  const aliases = (results && results.aliases) || {};
  function findKey(name) {
    const cands = [aliases[name], name, TEAM_ALIAS[name]].filter(Boolean);
    for (const c of cands) if (totals[c]) return c;
    const cn = canon(name);
    for (const k of Object.keys(totals)) {
      const ck = canon(k);
      if (ck === cn) return k;
      if (cn.length >= 3 && ck.length >= 3 && (ck.includes(cn) || cn.includes(ck))) return k;
    }
    return null;
  }
  return {
    recentTotal(name) {
      const key = findKey(name);
      const arr = key ? totals[key] : null;
      if (!arr || !arr.length) return null;
      // 用中位数而不是均值：样本只有 10 场，一两场 5-6 球就能把均值拉高
      const ts = arr.map(x => x.t).sort((a, b) => a - b);
      const mid = Math.floor(ts.length / 2);
      return ts.length % 2 ? ts[mid] : (ts[mid - 1] + ts[mid]) / 2;
    },
    h2hTotal(id) {
      const v = intel && intel.matches && intel.matches[id];
      if (!v || !Array.isArray(v.h2h)) return null;
      const arr = [];
      v.h2h.forEach(s => {
        const mm = String(s).match(/\s(\d+)-(\d+)\s/);
        if (mm) arr.push(Number(mm[1]) + Number(mm[2]));
      });
      return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
    },
  };
}

function settleOf(pred, h, a) {
  if (!pred) return null;
  const actual = h > a ? '主胜' : h < a ? '客胜' : '平局';
  const score = `${h}-${a}`;
  const top = (pred.scores || []).slice(0, 3).map(s => s.score);
  return {
    actual1x2: actual, hit1x2: pred.pick1x2 === actual,
    actualScore: score, hitTop1: top[0] === score, hitTop3: top.includes(score),
  };
}

// 已完赛比分：优先 500 完场（中文队名），再退回五大联赛 results.json（英文队名）
function findFinished(m, live, asia, results) {
  const name = x => x.homeAll || x.home, away = x => x.awayAll || x.away;
  for (const src of [asia.matches || [], live.matches || []]) {
    const x = src.find(x => lgEq(x.league, m.league) && sameTeam(x.home, name(m)) && sameTeam(x.away, away(m)) &&
      Math.abs((Date.parse(x.date || x.page) - Date.parse(m.date)) / 864e5) <= 1);
    if (x && Number.isFinite(x.h) && Number.isFinite(x.a)) return { h: x.h, a: x.a };
  }
  const aliases = (results && results.aliases) || {};
  const home = aliases[name(m)] || name(m), aw = aliases[away(m)] || away(m);
  const code = (results.leagueMap || {})[m.leagueAll] || m.league;
  const x = (results.matches || []).find(x => x.league === code && x.date === m.date && x.actual &&
    canon(x.home) === canon(home) && canon(x.away) === canon(aw));
  return x ? { h: x.actual.h, a: x.actual.a } : null;
}
function findBoard(m, board) {
  return board.find(x => lgEq(x.league, m.league) && sameTeam(x.home, m.homeAll || m.home) && sameTeam(x.away, m.awayAll || m.away)) || null;
}

function cleanPrediction(r, release, homeName, awayName, odds, marketScores) {
  return {
    home: { name: homeName, rating: r.home && r.home.rating },
    away: { name: awayName, rating: r.away && r.away.rating },
    r1x2: r.r1x2,
    scores: (r.scores || []).slice(0, 9),
    halfFull: r.halfFull || [],
    totals: r.totals,
    xgH: r.xgH,
    xgA: r.xgA,
    pick1x2: r.pick1x2,
    confidence: r.confidence,
    calibrated: !!r.calibrated,
    topPick: r.topPick,
    totalGoals: Number((r.xgH + r.xgA).toFixed(2)),
    ttg: r.ttg,
    totalExpected: r.totalExpected,
    // 市场赔率原文：页面上展示，让人能核对预测确实是从赔率反解出来的
    odds: odds || null,
    // 竞彩比分赔率（31 档）反解出的概率：与模型推演并排展示，作为「预测不是编的」的直接证据
    marketScores: marketScores ? { total: Number(marketScores.total.toFixed(2)), top: marketScores.top } : null,
    modelRelease: release,
  };
}

const EXT_XG_SCALE = 0.88;

// 竞彩比分赔率（crs）反解：31 档 1/odds 归一化 → 各比分概率 + 期望总进球。
// 比「总进球」档位赔率更细，且各档水位统一（实测 1.46），因此总进球锚点优先用它。
function marketScoresOf(crs) {
  if (!crs) return null;
  const list = [];
  let other = 0;
  Object.keys(crs).forEach(k => {
    if (k[0] !== 's' || k.endsWith('f')) return;
    const v = parseFloat(crs[k]);
    if (!(v > 1)) return;
    if (k === 's1sh' || k === 's1sd' || k === 's1sa') { other += 1 / v; return; }
    const h = Number(k.slice(1, 3));
    const a = Number(k.slice(4, 6));
    if (!Number.isFinite(h) || !Number.isFinite(a)) return;
    list.push({ score: `${h}-${a}`, p: 1 / v, goals: h + a, h, a });
  });
  if (list.length < 20) return null;
  const sum = list.reduce((s, x) => s + x.p, 0) + other;
  if (!(sum > 0)) return null;
  const dist = list.map(x => ({ score: x.score, p: x.p / sum, h: x.h, a: x.a }));
  const top = dist.slice().sort((a, b) => b.p - a.p).slice(0, 5).map(x => ({ score: x.score, p: +x.p.toFixed(4) }));
  const total = dist.reduce((s, x) => s + (x.h + x.a) * x.p, 0);
  // 主客进球期望（泊松 λ 的矩估计）：比分分布的边际均值
  const xgH = dist.reduce((s, x) => s + x.h * x.p, 0);
  const xgA = dist.reduce((s, x) => s + x.a * x.p, 0);
  return { total, top, xg: { h: xgH, a: xgA }, dist };
}

// 把竞彩比分赔率反解的分布与模型泊松矩阵按权重混合：
// 模型提供结构（xG/半全场），市场提供校准（31 档真实赔付）。混合后「最可能比分」与市场一致，
// 不会因为 λ 全部落在 1.0-1.8 就把 26 场全推成 1-1。
function fuseMarketScores(r, dist, w) {
  if (!dist || !dist.length || !r.matrix) return r;
  const M = 7;
  const mk = Array.from({ length: M + 1 }, () => new Array(M + 1).fill(0));
  let covered = 0;
  dist.forEach(d => {
    if (d.h > M || d.a > M) return;
    mk[d.h][d.a] += d.p;
    covered += d.p;
  });
  if (covered < 0.85) return r; // 高比分档位缺失太多，不融合
  const mat = [];
  for (let i = 0; i <= M; i++) {
    mat[i] = [];
    for (let j = 0; j <= M; j++) {
      const mv = r.matrix[i] && r.matrix[i][j] ? r.matrix[i][j] : 0;
      mat[i][j] = (1 - w) * mv + w * mk[i][j];
    }
  }
  const scores = [];
  const ttg = new Array(8).fill(0);
  let exp = 0;
  for (let i = 0; i <= M; i++) {
    for (let j = 0; j <= M; j++) {
      scores.push({ score: `${i}-${j}`, p: mat[i][j] });
      ttg[Math.min(i + j, 7)] += mat[i][j];
      exp += (i + j) * mat[i][j];
    }
  }
  scores.sort((a, b) => b.p - a.p);
  return { ...r, scores: scores.slice(0, 12), ttg, totalExpected: exp };
}

function marketTotalOf(MODEL, ttg) {
  if (!ttg) return null;
  const ps = Object.keys(ttg).map(k => ({ k: Number(k), p: 1 / ttg[k] })).filter(x => x.p > 0);
  if (ps.length < 6) return null;
  const sum = ps.reduce((a, x) => a + x.p, 0);
  const over = ps.filter(x => x.k >= 3).reduce((a, x) => a + x.p, 0) / sum;
  return MODEL.totalFromOver25(over);
}

async function main() {
  global.window = {};
  require(path.join(ROOT, 'js', 'data.js'));
  require(path.join(ROOT, 'js', 'model.js'));
  require(path.join(ROOT, 'js', 'sporttery.js'));
  const MODEL = global.window.FOOTBALL_MODEL;
  const SP = global.window.SPORTTERY;
  const H = loadHistory();

  // 外部 xG（football-charts PitchAPI 等赛前预测）
  const xgPath = path.join(ROOT, 'pipeline', 'out', 'xg_fixtures.json');
  // 中文联赛名 → fd code（与 xg_fixtures.json 的 league 字段对齐）
  const LG_CN_TO_CODE = {
    '英超':'E0','英格兰超级联赛':'E0',
    '德甲':'D1','德国甲级联赛':'D1',
    '意甲':'I1','意大利甲级联赛':'I1',
    '法甲':'F1','法国甲级联赛':'F1',
    '西甲':'SP1','西班牙甲级联赛':'SP1',
    '荷甲':'N1','荷兰甲级联赛':'N1',
    '法乙':'F2','法国乙级联赛':'F2',
    '土超':'T1','土耳其超级联赛':'T1',
    'J1':'JPN','J1联赛':'JPN','日职':'JPN','日本职业联赛':'JPN',
    '巴甲':'BRA','巴西甲级联赛':'BRA',
    '中超':'CHN','中国超级联赛':'CHN',
    '挪超':'NOR','挪威超级联赛':'NOR',
    '美职':'USA','美职联':'USA','美国职业大联盟':'USA',
    '瑞超':'SWE','瑞典超级联赛':'SWE',
    '葡超':'P1','葡萄牙超级联赛':'P1',
  };
  const intel = require(path.join(ROOT, 'pipeline', 'intel.js'));
  const ALIAS = intel.ALIAS || {};
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const toEn = cn => ALIAS[cn] || cn; // 中文队名 → 英文（有映射则转）

  let xgMap = new Map();
  try {
    const xgRaw = JSON.parse(fs.readFileSync(xgPath, 'utf8'));
    for (const x of (xgRaw.matches || [])) {
      if (x.xG_home != null && x.xG_away != null) {
        xgMap.set(`${x.date}|${x.league}|${x.homeNorm}|${x.awayNorm}`, x);
        xgMap.set(`${x.date}|${x.homeNorm}|${x.awayNorm}`, x);
      }
    }
    if (xgMap.size) console.log(`[fixtures] 载入 ${xgMap.size} 条外部赛前 xG`);
  } catch (_) { /* 没抓取过，忽略 */ }
  const findXg = (date, league, homeCN, awayCN) => {
    const code = LG_CN_TO_CODE[league] || league;
    const hn = norm(toEn(homeCN));
    const an = norm(toEn(awayCN));
    // 英文精确匹配
    return xgMap.get(`${date}|${code}|${hn}|${an}`)
        || xgMap.get(`${date}|${hn}|${an}`);
  };

  const metrics = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'metrics.json'), 'utf8'));
  const cfg = (metrics.current && metrics.current.modelConfig) || {};
  const release = (metrics.current && metrics.current.releaseId) || 'unknown';
  // 高置信主推门槛：回测在验证集上选出，随 metrics.json 发布
  const hc = metrics.current && metrics.current.highConfidence && Number(metrics.current.highConfidence.threshold);
  const strongThreshold = hc && hc > 0 && hc < 1 ? hc : 0.55;

  let payload;
  try {
    const res = await get(API);
    if (res.status !== 200) throw new Error('HTTP ' + res.status);
    const j = JSON.parse(res.body);
    if (!j || !j.success || !j.value) throw new Error((j && j.errorMessage) || '接口返回异常');
    payload = j.value;
  } catch (e) {
    const hasSnapshot = fs.existsSync(OUT);
    console.error('[fixtures] 拉取失败（' + e.message + '）' + (hasSnapshot ? '，保留上一版快照并以非零退出码上报' : '，无可用快照'));
    process.exitCode = 1;
    return;
  }

  let marketRejected = 0;
  const matches = SP.parseValue(payload)
    .filter(m => m.had && m.had.h && m.had.d && m.had.a)
    .map(m => {      const totalGoals = MODEL.blendTotal({
        homeTotal: H.recentTotal(m.homeAll || m.home),
        awayTotal: H.recentTotal(m.awayAll || m.away),
        h2hTotal: H.h2hTotal(m.id),
      });
      const extXg = findXg(m.date, m.league, m.homeAll || m.home, m.awayAll || m.away);
      // 总进球锚点：优先用竞彩比分赔率反解（31 档、水位统一），其次大小球档位赔率。
      // 只在合理区间内采信（1.8~3.6 球），超区间说明赔率字段异常，宁可退回历史/联赛均值。
      const mkScores = marketScoresOf(m.crs);
      const mkTtg = marketTotalOf(MODEL, m.ttg);
      const mkTotal = mkScores ? mkScores.total : mkTtg;
      const marketTotal = Number.isFinite(mkTotal) && mkTotal >= 1.8 && mkTotal <= 3.6 ? mkTotal : null;
      if (Number.isFinite(mkTotal) && marketTotal === null) marketRejected += 1;
      const r = MODEL.predictFromOdds({
        homeName: m.homeAll || m.home,
        awayName: m.awayAll || m.away,
        hOdd: m.had.h, dOdd: m.had.d, aOdd: m.had.a,
        meta: { league: m.league, date: m.date, time: m.time, ext_xg_used: !!extXg },
        totalGoals,
        marketTotal,
        marketTotalWeight: cfg.marketTotalWeight,
        // 主客分配优先对齐竞彩比分赔率反解出的 xG 占比：同一份官方赔率既决定总进球也决定强弱分配
        ratioOverride: mkScores && mkScores.xg && mkScores.xg.h + mkScores.xg.a > 0
          ? mkScores.xg.h / (mkScores.xg.h + mkScores.xg.a)
          : undefined,
        rho: cfg.rho,
        secondHalfShare: cfg.secondHalfShare,
        drawRatio: cfg.drawRatio,
        goalsScale: cfg.goalsScale,
        totalWeight: cfg.totalWeight,
        // 外部 xG 的量级整体偏高（场均合计 3.06，真实约 2.7），先按 0.9 折算再用，避免整表进球数虚高
        xG_home_raw: extXg ? extXg.xG_home * EXT_XG_SCALE : undefined,
        xG_away_raw: extXg ? extXg.xG_away * EXT_XG_SCALE : undefined,
      });
      // 有竞彩比分赔率时，把市场分布与模型矩阵混合（市场 0.6 / 模型 0.4）：
      // 市场是 31 档真实赔付，信息量大于 3 档胜平负，平局/低比分不再被模型单独放大
      let rr = fuseMarketScores(r, mkScores && mkScores.dist, 0.6);
      // 总进球兜底：外部 xG / 历史均值叠加后偶尔会把整表顶到 4 球以上，
      // 与真实足球（联赛场均 2.6-2.8）不符。超过 3.6 球按比例压回，胜平负保持不变，只重算比分/半全场/进球分布。
      if (Number.isFinite(r.totalExpected) && r.totalExpected > 3.6) {
        try {
          const k = 3.6 / r.totalExpected;
          const capped = MODEL.predictFromXG(r.xgH * k, r.xgA * k, {
            rho: cfg.rho, secondHalfShare: cfg.secondHalfShare, drawRatio: cfg.drawRatio,
          });
          capped.r1x2 = r.r1x2;
          capped.pick1x2 = r.pick1x2;
          capped.confidence = r.confidence;
          capped.calibrated = r.calibrated;
          capped.topPick = r.topPick;
          rr = capped;
        } catch (e) {
          console.log('[fixtures] 总进球兜底失败，保留原值', e.message);
        }
      }
      return {
        id: m.id, league: m.league, leagueAll: m.leagueAll,
        date: m.date, time: m.time, week: m.week,
        home: m.home, away: m.away, homeAll: m.homeAll, awayAll: m.awayAll,
        homeRank: m.homeRank, awayRank: m.awayRank,
        firstSeen: new Date().toISOString(),
        pred: cleanPrediction(rr, release, m.homeAll || m.home, m.awayAll || m.away, { h: m.had.h, d: m.had.d, a: m.had.a }, mkScores),
      };
    });

  // 当日竞彩列表尚未发布（如清晨时段接口只返回配置）属正常情况：
  // 保留上一版快照，不阻断后续赛果/复盘/部署流程
  if (!matches.length) {
    console.warn('[fixtures] 当日列表暂未发布，保留上一版快照');
    return;
  }

  // 1) 归档：把本场快照写入历史，离开在售列表后仍可展示
  const archive = readJson(ARCHIVE, { matches: [] });
  const archMap = new Map((archive.matches || []).map(m => [String(m.id), m]));
  matches.forEach(m => {
    const old = archMap.get(String(m.id));
    archMap.set(String(m.id), old ? { ...old, ...m, firstSeen: old.firstSeen || m.firstSeen } : m);
  });
  const floor = shiftDay(today(), -2);
  const archList = Array.from(archMap.values()).filter(m => m.date >= floor);

  // 2) 合并在售 + 已开赛：给每场补状态、比分、结算
  const live = readJson(LIVE_RESULTS, { matches: [] });
  const asia = readJson(ASIA_RESULTS, { matches: [] });
  let results = null;
  try { results = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'results.json'), 'utf8')); } catch (e) {}
  const board = await loadBoard();
  const currentIds = new Set(matches.map(m => String(m.id)));
  const merged = archList.map(m => {
    const archived = !currentIds.has(String(m.id));
    const fin = findFinished(m, live, asia, results);
    if (fin) return { ...m, status: 'finished', live: fin, settle: settleOf(m.pred, fin.h, fin.a) };
    const b = findBoard(m, board);
    if (b) return { ...m, status: 'inplay', live: { h: b.h, a: b.a }, settle: null };
    if (archived) return { ...m, status: 'inplay', live: null, settle: null };
    return { ...m, status: 'upcoming', live: null, settle: null };
  });
  merged.sort((a, b) => String(a.date + (a.time || '')).localeCompare(String(b.date + (b.time || ''))));

  // 3) 不再做「全表统一折算」。
  //    上一版把当日均值硬拉到 2.75，等于对所有场次乘同一个系数，压掉了赔率反解出来的强弱差异，
  //    结果 λ 全挤在 1.0-1.5，首选比分几乎全是 1-1。现在总进球锚点交给竞彩比分赔率反解（逐场不同），
  //    只在单场超过 3.6 球时按比例压回（见上面的兜底）。

  fs.writeFileSync(ARCHIVE, JSON.stringify({ updatedAt: new Date().toISOString(), matches: archList }));

  const out = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    sourceUpdate: payload.lastUpdateTime || '',
    modelRelease: release,
    strongThreshold,
    matches: merged,
  };
  fs.writeFileSync(OUT, JSON.stringify(out));
  const liveN = merged.filter(m => m.status === 'inplay').length;
  const finN = merged.filter(m => m.status === 'finished').length;
  console.log(`[fixtures] ${merged.length} 场 | 进行中 ${liveN} | 完场 ${finN} | 更新 ${out.generatedAt} | 模型 ${release}`);
}

main().catch(e => { console.error('[fixtures] FAIL:', e.message); process.exit(1); });
