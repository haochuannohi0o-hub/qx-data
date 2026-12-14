#!/usr/bin/env node
/* 实时比分抓取：500.com 即时主页
 *
 * 抓取 https://live.500.com/，解析每场的联赛、主客队、比分、开球时间。
 * 区分状态：已完场（有完场标识）、进行中（有比分但未完场标识）、未开赛（无比分）。
 * 输出 data/live.json，供前端「直播」tab 轮询。
 * 缓存 pipeline/out/live_board.json，3 分钟内复用，避免频繁请求。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'live.json');
// 注意：fixtures.js 用的 live_board.json 是另一套字段（h/a），不能共用，否则会串数据
const BOARD_CACHE = path.join(__dirname, 'out', 'live_board_live.json');
const BOARD_TTL_MS = 60 * 1000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE = 'https://live.500.com/';
// 首页只收录部分联赛（亚冠+欧冠），"全部赛事"页才含当日全部比赛，用于补漏
const PAGE_ALL = 'https://live.500.com/2h1.php';
// 补漏时只补这些联赛，避免业余/青年联赛把卡片刷爆
const WATCH_LEAGUE_RE = /亚冠|亚精英|欧冠|欧联|欧会|欧协|日职|澳超|英超|西甲|德甲|意甲|法甲|英冠|巴甲|中超|荷甲|葡超|苏超|土超|俄超|美职|挪超|比甲|意乙|英甲|世预|欧国联/;

const LEAGUE_ALIAS = { '亚冠杯': '亚冠精英', '欧冠杯': '欧冠', '欧联': '欧联杯', '欧罗巴': '欧联杯', '欧协联': '欧会杯' };
const TEAM_ALIAS = {
  '纽喷气机': '纽卡斯尔喷气机', '新城堡联': '纽卡斯尔喷气机', '新城堡联队': '纽卡斯尔喷气机',
  '柏雷素爾': '柏太阳神', '柏雷素尔': '柏太阳神', '柏雷素': '柏太阳神',
  '阿森纳': '阿森纳', '阿仙奴': '阿森纳', '巴塞罗那': '巴塞罗那', '巴塞隆拿': '巴塞罗那',
  '加拉塔萨': '加拉塔萨雷', '博德闪耀': '博德闪耀', 'LASK林茨': 'LASK林茨',
  '莱红牛': '莱比锡红牛', '比利亚雷': '比利亚雷亚尔', '萨巴赫': '沙巴巴库',
  '布里兰': '武里南联', '曼谷港务': '曼谷联', '曼谷玻璃': '曼谷联',
};

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
function canon(s) { return String(s || '').replace(/\s+/g, ''); }
function normTeam(name) { return TEAM_ALIAS[name] || name; }
function normLeague(name) { return LEAGUE_ALIAS[name] || name; }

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

function parseBoard(html) {
  const rows = [];
  const re = /<tr id="a(\d+)"[^>]*gy="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = re.exec(html))) {
    const fid = m[1];
    const gy = m[2].split(',');
    if (gy.length < 3) continue;
    const league = normLeague(gy[0]);
    const home = normTeam(gy[1]);
    const away = normTeam(gy[2]);
    const block = m[3];

    // 状态：完场 / 进行中 / 未开赛
    const isFinished = /完场|class="red">完/.test(block) || /class="red"[^>]*>\s*完\s*</.test(block);
    // 尝试取比分
    let hs = '', as = '';
    const pk = block.match(/<div class="pk">([\s\S]*?)<\/div>/);
    if (pk) {
      const m1 = pk[1].match(/class="clt1"[^>]*>([^<]*)/);
      const m3 = pk[1].match(/class="clt3"[^>]*>([^<]*)/);
      hs = m1 ? m1[1].trim() : '';
      as = m3 ? m3[1].trim() : '';
    }
    const hasScore = /^\d+$/.test(hs) && /^\d+$/.test(as);
    const animating = /live_animate|animation|LiveFlash/.test(block);
    const score = hasScore ? { h: Number(hs), a: Number(as) } : null;

    // 开球时间
    const tm = block.match(/(\d{1,2}-\d{1,2})\s+(\d{2}:\d{2})/);
    const time = tm ? tm[2] : '';

    // 状态判断：有完场标记 → 完场；有比分但正在动画 → 进行中；有比分无动画 → 大概率完场
    let status;
    if (isFinished || (hasScore && !animating)) status = 'finished';
    else if (hasScore) status = 'inplay';
    else status = 'upcoming';

    rows.push({ fid, league, home, away, score, time, status });
  }
  return rows;
}

// "全部赛事"页（2h1.php）：解析当日全部比赛，并按开球时间推算状态
function parseAllBoard(html, today) {
  const rows = [];
  const re = /<tr id="a(\d+)"[^>]*gy="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g;
  const now = Date.now();
  let m;
  while ((m = re.exec(html))) {
    const fid = m[1];
    const gy = m[2].split(',');
    if (gy.length < 3 || !gy[1] || !gy[2]) continue;
    const block = m[3];
    const pk = block.match(/<div class="pk">([\s\S]*?)<\/div>/);
    if (!pk) continue;
    const hs = pk[1].match(/class="clt1"[^>]*>\s*(\d+)\s*</);
    const as = pk[1].match(/class="clt3"[^>]*>\s*(\d+)\s*</);
    const tm = block.match(/(\d{1,2})-(\d{1,2})&nbsp;(\d{1,2}):(\d{2})/);
    if (!tm) continue;
    const kickoff = Date.parse(`${today}T${tm[3].padStart(2, '0')}:${tm[4]}:00+08:00`);
    if (!Number.isFinite(kickoff)) continue;
    const mins = (now - kickoff) / 60000;
    // 开球 135 分钟内视为进行中，超过 3 小时直接丢弃（历史赛果走历史页）
    if (mins > 180) continue;
    const hasScore = hs && as && /^\d+$/.test(hs[1]) && /^\d+$/.test(as[1]);
    let status;
    if (mins < 0) status = 'upcoming';
    else if (mins <= 135) status = 'inplay';
    else status = 'finished';
    rows.push({
      fid,
      league: normLeague(gy[0]),
      home: normTeam(gy[1]),
      away: normTeam(gy[2]),
      score: status !== 'upcoming' && hasScore ? { h: Number(hs[1]), a: Number(as[1]) } : null,
      time: `${tm[3].padStart(2, '0')}:${tm[4]}`,
      status,
    });
  }
  return rows;
}

// 首页收录的联赛不全（只热门），用全量页补掉漏掉的关注联赛比赛；
// 同一场两边都有时，比分以"全部赛事"页为准——首页比分会滞后（实测首页 2-1 时全量页已 3-1）。
// 去重优先用 fid：两页对同一场比赛的客队译名会不一样（曼谷联 / 泰国港口局），按队名去重会留下重复卡片
function mergeBoard(base, extra) {
  const key = m => (m.fid ? `fid:${m.fid}` : `${canon(m.league)}|${canon(m.home)}|${canon(m.away)}`);
  const map = new Map();
  base.forEach(m => map.set(key(m), m));
  for (const e of extra) {
    const k = key(e);
    const cur = map.get(k);
    if (cur) {
      if (e.status !== 'upcoming' && e.score) {
        cur.score = e.score;
        if (e.status === 'finished') cur.status = 'finished';
      }
      // 全量页的队名更接近官方译名，覆盖首页
      cur.home = e.home;
      cur.away = e.away;
      continue;
    }
    if (!WATCH_LEAGUE_RE.test(e.league)) continue;
    map.set(k, e);
  }
  return [...map.values()];
}

function mergeWithFixtures(board, fixturePath) {
  let fixtures = null;
  try { fixtures = JSON.parse(fs.readFileSync(fixturePath, 'utf8')); } catch (e) {}
  if (!fixtures || !Array.isArray(fixtures.matches)) return board.map(b => ({ ...b, pred: null }));

  const out = [];
  for (const b of board) {
    // 用联赛名 + 主客队（canon 化后）匹配
    const fb = fixtures.matches.find(m => {
      const mL = normLeague(m.league);
      const mH = canon(m.homeAll || m.home);
      const mA = canon(m.awayAll || m.away);
      const bH = canon(b.home);
      const bA = canon(b.away);
      const bL = normLeague(b.league);
      if (mL !== bL) return false;
      return (mH === bH || mH.includes(bH) || bH.includes(mH)) &&
             (mA === bA || mA.includes(bA) || bA.includes(mA));
    });
    out.push({
      ...b,
      fixtureId: fb ? fb.id : null,
      pred: fb && fb.pred ? {
        pick1x2: fb.pred.pick1x2,
        score: fb.pred.scores && fb.pred.scores[0] ? fb.pred.scores[0].score : null,
        totalExpected: fb.pred.totalExpected,
        confidence: fb.pred.confidence,
      } : null,
    });
  }
  return out;
}

async function main() {
  const now = Date.now();
  const cached = readJson(BOARD_CACHE, null);
  const cacheOk = cached && Array.isArray(cached.rows) && cached.rows.length
    && cached.rows.every(r => typeof r.status === 'string'); // 校验字段，避免复用别的脚本写的缓存
  let rows;
  if (cacheOk && Date.now() - Date.parse(cached.at || 0) < BOARD_TTL_MS) {
    rows = cached.rows;
  } else {
    try {
      const res = await get(PAGE);
      if (res.status !== 200) throw new Error('HTTP ' + res.status);
      rows = parseBoard(res.body);
      fs.mkdirSync(path.dirname(BOARD_CACHE), { recursive: true });
      fs.writeFileSync(BOARD_CACHE, JSON.stringify({ at: new Date().toISOString(), rows }));
    } catch (e) {
      console.warn('[live] 即时页抓取失败：' + e.message);
      rows = (cached && cached.rows) || [];
    }
  }

  // 首页只收录热门联赛（亚冠+欧冠），从"全部赛事"页补齐漏掉的关注联赛场次
  const todayCn = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  try {
    const all = await get(PAGE_ALL);
    if (all.status !== 200) throw new Error('HTTP ' + all.status);
    rows = mergeBoard(rows, parseAllBoard(all.body, todayCn));
  } catch (e) {
    console.warn('[live] 全量赛事页补漏失败：' + e.message);
  }

  const fixturesPath = path.join(ROOT, 'data', 'fixtures.json');
  const merged = mergeWithFixtures(rows, fixturesPath);

  // 在盘推演：按 fid 合并 live_state.json（由 live_state.js 生成，含分钟/红牌/技术统计）
  const liveState = readJson(path.join(ROOT, 'data', 'live_state.json'), null);
  if (liveState && Array.isArray(liveState.matches)) {
    const toLive = s => {
      const st = s.stats || null;
      return {
        minute: s.minute, score: s.score, ht: s.ht, red: s.red, yellow: s.yellow,
        r1x2: s.live.r1x2, pick1x2: s.live.pick1x2, confidence: s.live.confidence,
        nextGoal: s.live.nextGoal, totalExpected: s.live.totalExpected,
        remaining: { h: s.live.remH, a: s.live.remA },
        topScores: s.live.scores,
        events: Array.isArray(s.events) ? s.events : [],
        stats: st ? {
          possession: st['控球'] || null, shots: st['射门'] || null, onTarget: st['射正'] || null,
          corners: st['角球'] || null, danger: st['威胁进攻'] || null,
        } : null,
      };
    };
    const byFid = new Map(liveState.matches.map(m => [String(m.fid), m]));
    // 赛前预测：优先 fixtures 的正式推演，缺失时用盘口反解 λ 重算的赛前预测补上
    const predFromPre = pre => pre ? {
      pick1x2: pre.pick1x2,
      score: pre.score || null,
      totalExpected: pre.totalExpected,
      confidence: pre.confidence,
    } : null;
    merged.forEach(m => {
      const s = byFid.get(String(m.fid));
      if (!s) return;
      if (s.live) m.live = toLive(s);
      if (!m.pred && s.pre) m.pred = predFromPre(s.pre);
    });
    // 关注联赛之外的在盘场次：也带上推演，最多补 24 场（关注联赛优先）
    const have = new Set(merged.map(m => String(m.fid)));
    const extra = liveState.matches.filter(s => s.live && !have.has(String(s.fid)));
    extra.sort((a, b) => (WATCH_LEAGUE_RE.test(b.league) ? 1 : 0) - (WATCH_LEAGUE_RE.test(a.league) ? 1 : 0));
    extra.slice(0, 24).forEach(s => {
      merged.push({
        fid: String(s.fid), league: s.league, home: s.home, away: s.away,
        score: s.score, time: '', status: 'inplay', pred: predFromPre(s.pre),
        fixtureId: s.fixtureId || null, live: toLive(s),
      });
    });
  }

  // 历史赛果：live_results（500 完场近 10 天） + asia_results（亚冠/J1/澳超 近 80 天）
  const LR_PATH = path.join(ROOT, 'pipeline', 'out', 'live_results.json');
  const ASIA_PATH = path.join(ROOT, 'pipeline', 'out', 'asia_results.json');
  const liveResults = readJson(LR_PATH, { matches: [] });
  const asiaResults = readJson(ASIA_PATH, { matches: [] });
  const historyMap = new Map();
  const addHist = (m, src) => {
    const key = `${m.date || m.page}|${canon(normLeague(m.league))}|${canon(normTeam(m.home))}|${canon(normTeam(m.away))}`;
    if (historyMap.has(key)) return;
    const ht = m.ht || null;
    historyMap.set(key, {
      date: m.date || m.page || '',
      league: normLeague(m.league),
      home: normTeam(m.home),
      away: normTeam(m.away),
      h: Number(m.h), a: Number(m.a),
      ht: ht && Number.isFinite(ht.h) && Number.isFinite(ht.a) ? { h: Number(ht.h), a: Number(ht.a) } : null,
      source: src,
    });
  };
  (liveResults.matches || []).forEach(m => addHist(m, '500'));
  (asiaResults.matches || []).forEach(m => addHist(m, '500-asia'));
  // 数据校验：数据源（500 历史页）偶发重复/异常比分，直接进统计会把命中率全带偏
  // 规则：整数且非负、总进球 ≤ 9、半场不能大于全场、日期不能在未来；
  // 另外同对阵同比分在不同日期各出现一次，视为同一场被重复计入，只留最新一条
  const rejects = [];
  const todayStr = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const check = (m) => {
    const H = Number(m.h);
    const A = Number(m.a);
    if (!Number.isInteger(H) || !Number.isInteger(A) || H < 0 || A < 0) return '比分不是合法整数';
    if (H + A > 9) return `总进球 ${H + A} 个，超出正常范围`;
    if (m.ht && (m.ht.h > H || m.ht.a > A)) return '半场进球大于全场';
    if (m.date && m.date > todayStr) return '日期在未来';
    return null;
  };
  const historyAll = Array.from(historyMap.values())
    .filter(m => Number.isFinite(m.h) && Number.isFinite(m.a) && m.date);
  const seenMatch = new Map();
  const history = [];
  for (const m of historyAll.sort((a, b) => (b.date + (b.home || '')).localeCompare(a.date + (a.home || '')))) {
    const why = check(m);
    if (why) {
      rejects.push({ date: m.date, league: m.league, home: m.home, away: m.away, score: `${m.h}-${m.a}`, reason: why });
      continue;
    }
    // 同对阵同比分重复出现（跨日期）：保留最新一条
    const sig = `${m.league}|${m.home}|${m.away}|${m.h}-${m.a}`;
    if (seenMatch.has(sig)) {
      rejects.push({ date: m.date, league: m.league, home: m.home, away: m.away, score: `${m.h}-${m.a}`, reason: `与 ${seenMatch.get(sig)} 重复` });
      continue;
    }
    seenMatch.set(sig, m.date);
    history.push(m);
  }
  if (rejects.length) {
    fs.writeFileSync(
      path.join(ROOT, 'data', 'history_rejects.json'),
      JSON.stringify({ updatedAt: new Date().toISOString(), count: rejects.length, items: rejects.slice(0, 300) }, null, 2)
    );
  }

  // 赛前预测归档：历史比分也要能对照「原本预测的比分」，所以把见过的预测按 联赛+主客 存下来
  const ARCHIVE = path.join(ROOT, 'data', 'pred_archive.json');
  const archive = readJson(ARCHIVE, { entries: {} });
  if (!archive.entries || typeof archive.entries !== 'object') archive.entries = {};
  const predKey = (league, home, away) =>
    `${normLeague(league)}|${canon(normTeam(home))}|${canon(normTeam(away))}`;
  // 总进球分布取最可能值（ttg 数组下标即进球数，最后一位是 7+），比"预测比分反推总进球"更对口
  const ttgOf = (pred) => {
    const t = pred && pred.ttg;
    if (!Array.isArray(t) || !t.length) return { ttgTop: null, ttgP: null };
    let idx = 0;
    for (let i = 1; i < t.length; i += 1) if (Number(t[i]) > Number(t[idx])) idx = i;
    const p = Number(t[idx]);
    return { ttgTop: Math.min(idx, 7), ttgP: Number.isFinite(p) ? Number(p.toFixed(4)) : null };
  };
  const putPred = (league, home, away, pred, date) => {
    if (!pred) return;
    const score = pred.score || null;
    const pick = pred.pick1x2 || pred.pick || null;
    const { ttgTop, ttgP } = ttgOf(pred);
    if (!score && !pick) return;
    archive.entries[predKey(league, home, away)] = {
      score, pick, ttgTop, ttgP, confidence: pred.confidence,
      // 记日期：同两队可能多回合交手，没日期会把上回合的预测算到这场头上
      date: date || null,
      at: new Date().toISOString(),
    };
  };
  const fixturesData = readJson(path.join(ROOT, 'data', 'fixtures.json'), { matches: [] });
  // 历史赛程归档里也带赛前推演，可回填最近几天的历史比分
  const fixturesArchive = readJson(path.join(ROOT, 'pipeline', 'out', 'fixtures_archive.json'), { matches: [] });
  (fixturesArchive.matches || []).forEach(m => {
    if (!m.pred) return;
    const score = m.pred.scores && m.pred.scores[0] ? m.pred.scores[0].score : null;
    putPred(m.league, m.homeAll || m.home, m.awayAll || m.away, { ...m.pred, score }, m.date);
  });
  // 盘口反解的赛前预测（prematch.json）覆盖大量非竞彩场次，先归档；后面 fixtures/live 的正式推演会覆盖它
  const prematchData = readJson(path.join(ROOT, 'data', 'prematch.json'), { matches: [] });
  (prematchData.matches || []).forEach(m => {
    if (!m.pred) return;
    const score = m.pred.scores && m.pred.scores[0] ? m.pred.scores[0].score : null;
    putPred(m.league, m.home, m.away, { ...m.pred, score }, m.date);
  });
  (fixturesData.matches || []).forEach(m => {
    if (!m.pred) return;
    const score = m.pred.scores && m.pred.scores[0] ? m.pred.scores[0].score : null;
    putPred(m.league, m.homeAll || m.home, m.awayAll || m.away, { ...m.pred, score }, m.date);
  });
  merged.forEach(m => putPred(m.league, m.home, m.away, m.pred, m.date));
  const archiveEntries = Object.entries(archive.entries);
  // 历史比分与归档的队名来自不同源（体彩 vs 500），先精确匹配，失败再用包含关系兜底
  // 同两队多回合交手时按日期就近取，避免把上一回合的预测算到这一场
  const dayGap = (a, b) => {
    const ta = Date.parse(String(a || '').slice(0, 10));
    const tb = Date.parse(String(b || '').slice(0, 10));
    if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 999;
    return Math.abs(ta - tb) / 86400000;
  };
  const findPred = (league, home, away, date) => {
    const exact = archive.entries[predKey(league, home, away)];
    if (exact && dayGap(exact.date, date) <= 1) return exact;
    const L = normLeague(league), H = canon(normTeam(home)), A = canon(normTeam(away));
    const cands = archiveEntries.filter(([key, v]) => {
      const [kl, kh, ka] = key.split('|');
      if (kl !== L) return false;
      if (!((kh === H || kh.includes(H) || H.includes(kh)) && (ka === A || ka.includes(A) || A.includes(ka)))) return false;
      return dayGap(v.date, date) <= 3;
    });
    if (!cands.length) return exact || null;
    cands.sort((x, y) => dayGap(x[1].date, date) - dayGap(y[1].date, date));
    return cands[0][1];
  };
  history.forEach(hd => {
    const p = findPred(hd.league, hd.home, hd.away, hd.date);
    if (p) hd.pred = { score: p.score || null, pick: p.pick || null, ttgTop: p.ttgTop ?? null };
  });
  // 归档裁剪：只保留最近 4000 条，避免文件无限膨胀
  const aKeys = Object.keys(archive.entries);
  if (aKeys.length > 4000) {
    aKeys.sort((a, b) => String(archive.entries[a].at).localeCompare(String(archive.entries[b].at)));
    aKeys.slice(0, aKeys.length - 4000).forEach(k => delete archive.entries[k]);
  }
  fs.writeFileSync(ARCHIVE, JSON.stringify({ updatedAt: new Date().toISOString(), entries: archive.entries }));

  // 排序：进行中 → 完场（当天）→ 未开赛
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const nowHM = new Date(Date.now() + 8 * 3600e3).toISOString().slice(11, 16);
  // 未开赛且开球时间早于当前时刻 = 次日凌晨场（500 的"今日"把凌晨场算在前一天），前端要标"明日"
  merged.forEach(m => { m.dayOffset = m.status === 'upcoming' && m.time && m.time < nowHM ? 1 : 0; });
  merged.sort((a, b) => {
    const rank = s => s === 'inplay' ? 0 : s === 'finished' ? 1 : 2;
    const d = rank(a.status) - rank(b.status);
    if (d) return d;
    return String(a.time || '').localeCompare(String(b.time || ''));
  });

  const out = {
    generatedAt: new Date().toISOString(),
    matchCount: merged.length,
    inplayCount: merged.filter(m => m.status === 'inplay').length,
    finishedCount: merged.filter(m => m.status === 'finished').length,
    upcomingCount: merged.filter(m => m.status === 'upcoming').length,
    matches: merged,
    historyCount: history.length,
    leagues: [...new Set(history.map(m => m.league))].sort(),
    history,
  };
  fs.writeFileSync(OUT, JSON.stringify(out));
  console.log(`[live] ${merged.length} 场 | 进行中 ${out.inplayCount} | 完场 ${out.finishedCount} | 未开赛 ${out.upcomingCount} | 历史 ${history.length} 场 ${out.leagues.length} 联赛`);
}

main().catch(e => { console.error('[live] FAIL:', e.message); process.exit(1); });
