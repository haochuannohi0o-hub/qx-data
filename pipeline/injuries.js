#!/usr/bin/env node
/* 赛前伤停自动抓取（365Scores 公开接口，无需 key）
 *
 * 产出 data/injuries.json，供小程序详情页「赛前情报 · 伤停」直接消费。
 * 全部字段来自数据源，不做人工补充：
 *   - 缺阵 / 存疑名单：来自比赛阵容模块（Missing / Doubtful）
 *   - 是否主力：按球员本赛季出场率（Appearances x/y）分档，可再用近 N 场首发率校正
 *   - 首发率 / 出场时球队胜率：逐场回看该队最近 N 场首发名单 + 比分算出来
 *
 * 用法：
 *   node pipeline/injuries.js            # 抓取并写入 data/injuries.json
 *   node pipeline/injuries.js --days=3   # 抓取覆盖未来 3 天（默认按本地赛程日期）
 *   node pipeline/injuries.js --verbose
 *
 * 失败策略：任何一场抓不到就跳过该场（不编造），整轮失败时保留旧文件并返回 0，
 * 避免把 daily.sh 里的后续步骤带崩。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const OUT_DIR = path.join(__dirname, 'out');
const OUT = path.join(ROOT, 'data', 'injuries.json');
const CACHE_FILE = path.join(OUT_DIR, 'injury-cache.json');

const VERBOSE = process.argv.includes('--verbose');
const DAYS_ARG = (process.argv.find((a) => a.startsWith('--days=')) || '').split('=')[1];
const MAX_DAYS = Math.max(1, Math.min(7, Number(DAYS_ARG) || 3));

// 最近 N 场回看：只用来估算首发率与出场胜率，样本太小不给百分比
const HISTORY_GAMES = 8;
const MIN_SAMPLE = 3;

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HEADERS = {
  'User-Agent': UA,
  'Accept': 'application/json, text/plain, */*',
  'Origin': 'https://www.365scores.com',
  'Referer': 'https://www.365scores.com/'
};
const API = 'https://webws.365scores.com/web';

// 体彩中文队名 → 英文（先查本文件的 365Scores 写法，再复用 intel.js 的 football-data 写法）
let FD_ALIAS = {};
try {
  FD_ALIAS = require('./intel.js').ALIAS || {};
} catch (e) {
  FD_ALIAS = {};
}
const enOf = (cn) => TEAM_EN[cn] || FD_ALIAS[cn] || '';

// 体彩中文联赛名 → 365Scores competitionDisplayName 关键片段（用于同一时间的多场歧义消解）
const LEAGUE_HINT = {
  欧冠: 'Champions League',
  欧联: 'Europa League',
  欧罗巴: 'Europa League',
  欧会: 'Conference League',
  英超: 'Premier League',
  英冠: 'Championship',
  英甲: 'League One',
  西甲: 'LaLiga',
  西乙: 'LaLiga 2',
  德甲: 'Bundesliga',
  德乙: 'Bundesliga 2',
  意甲: 'Serie A',
  意乙: 'Serie B',
  法甲: 'Ligue 1',
  法乙: 'Ligue 2',
  荷甲: 'Eredivisie',
  荷乙: 'Eerste Divisie',
  葡超: 'Liga Portugal',
  比甲: 'Pro League',
  土超: 'Super Lig',
  苏超: 'Premiership',
  俄超: 'Premier League',
  巴甲: 'Brasileiro',
  巴西杯: 'Copa do Brasil',
  阿甲: 'Liga Profesional',
  日职: 'J1 League',
  日乙: 'J2 League',
  韩职: 'K League',
  澳超: 'A-League',
  美职: 'MLS',
  墨西联: 'Liga MX',
  亚冠精英: 'AFC Champions League',
  亚冠: 'AFC Champions League',
  中超: 'Super League',
  中甲: 'League One'
};

// 体彩中文队名 → 365Scores 英文队名。
// 只用于“认人”，不做情报内容；未收录的球队直接跳过（宁可空着也不错配）。
const TEAM_EN = {
  // 欧冠 / 欧战
  维京: 'Viking',
  费耶诺德: 'Feyenoord',
  里斯本: 'Sporting CP',
  布鲁日: 'Club Brugge',
  巴黎圣曼: 'Paris Saint-Germain',
  巴黎圣日耳曼: 'Paris Saint-Germain',
  雅典AEK: 'AEK Athens',
  加拉塔萨: 'Galatasaray',
  莱红牛: 'RB Leipzig',
  曼城: 'Manchester City',
  曼联: 'Manchester United',
  巴萨: 'Barcelona',
  巴塞罗那: 'Barcelona',
  罗马: 'Roma',
  那不勒斯: 'Napoli',
  维拉: 'Aston Villa',
  阿斯顿维拉: 'Aston Villa',
  阿森纳: 'Arsenal',
  皇马: 'Real Madrid',
  皇家马德里: 'Real Madrid',
  拜仁: 'Bayern Munich',
  拜仁慕尼黑: 'Bayern Munich',
  国米: 'Inter',
  国际米兰: 'Inter',
  多特: 'Borussia Dortmund',
  多特蒙德: 'Borussia Dortmund',
  马竞: 'Atletico Madrid',
  马德里竞技: 'Atletico Madrid',
  利物浦: 'Liverpool',
  热刺: 'Tottenham',
  托特纳姆热刺: 'Tottenham',
  切尔西: 'Chelsea',
  尤文: 'Juventus',
  尤文图斯: 'Juventus',
  本菲卡: 'Benfica',
  波尔图: 'Porto',
  阿贾克斯: 'Ajax',
  埃因霍温: 'PSV',
  摩纳哥: 'Monaco',
  里尔: 'Lille',
  马赛: 'Marseille',
  里昂: 'Lyon',
  凯尔特人: 'Celtic',
  流浪者: 'Rangers',
  奥林匹亚科斯: 'Olympiacos',
  哥本哈根: 'Copenhagen',
  勒沃库森: 'Bayer Leverkusen',
  法兰克福: 'Eintracht Frankfurt',
  亚特兰大: 'Atalanta',
  毕尔巴鄂: 'Athletic Club',
  毕尔巴鄂竞技: 'Athletic Club',
  比利亚雷亚尔: 'Villarreal',
  比利亚雷: 'Villarreal',
  卡拉巴赫: 'Qarabag',
  布鲁日: 'Club Brugge',
  西班牙人: 'Espanyol',
  门兴: 'Borussia Monchengladbach',
  门兴格拉德巴赫: 'Borussia Monchengladbach',
  诺丁汉森林: 'Nottingham Forest',
  诺丁汉: 'Nottingham Forest',
  // 葡超
  布拉加: 'Braga',
  吉马良斯: 'Vitoria Guimaraes',
  摩雷伦斯: 'Moreirense',
  阿尔维卡: 'Alverca',
  卡萨皮亚: 'Casa Pia',
  埃斯托里尔: 'Estoril',
  里奥阿维: 'Rio Ave',
  圣克拉拉: 'Santa Clara',
  阿罗卡: 'Arouca',
  法马利康: 'Famalicao',
  国民: 'Nacional',
  通德拉: 'Tondela',
  吉维森特: 'Gil Vicente',
  // 荷甲
  阿尔克马尔: 'AZ Alkmaar',
  阿尔克马: 'AZ Alkmaar',
  特温特: 'Twente',
  乌得勒支: 'Utrecht',
  海伦芬: 'Heerenveen',
  奈梅亨: 'NEC Nijmegen',
  鹿特丹斯巴达: 'Sparta Rotterdam',
  鹿斯巴达: 'Sparta Rotterdam',
  前进之鹰: 'Go Ahead Eagles',
  兹沃勒: 'PEC Zwolle',
  格罗宁根: 'Groningen',
  布雷达: 'NAC Breda',
  福图纳: 'Fortuna Sittard',
  特尔斯达: 'Telstar',
  赫拉克勒斯: 'Heracles',
  // 日职
  广岛三箭: 'Sanfrecce Hiroshima',
  神户胜利船: 'Vissel Kobe',
  川崎前锋: 'Kawasaki Frontale',
  横滨水手: 'Yokohama F. Marinos',
  浦和红钻: 'Urawa Red Diamonds',
  鹿岛鹿角: 'Kashima Antlers',
  柏太阳神: 'Kashiwa Reysol',
  大阪钢巴: 'Gamba Osaka',
  大阪樱花: 'Cerezo Osaka',
  名古屋鲸: 'Nagoya Grampus',
  东京FC: 'FC Tokyo',
  东京绿茵: 'Tokyo Verdy',
  町田泽维亚: 'Machida Zelvia',
  京都不死鸟: 'Kyoto Sanga',
  湘南海洋: 'Shonan Bellmare',
  清水心跳: 'Shimizu S-Pulse',
  冈山绿雉: 'Fagiano Okayama',
  新潟天鹅: 'Albirex Niigata',
  福冈黄蜂: 'Avispa Fukuoka',
  // 韩职
  蔚山现代: 'Ulsan',
  全北现代: 'Jeonbuk Motors',
  浦项制铁: 'Pohang Steelers',
  首尔FC: 'FC Seoul',
  大邱FC: 'Daegu FC',
  仁川联: 'Incheon United',
  江原FC: 'Gangwon FC',
  水原FC: 'Suwon FC',
  光州FC: 'Gwangju FC',
  金泉尚武: 'Gimcheon Sangmu',
  济州联: 'Jeju United',
  大田市民: 'Daejeon Hana Citizen',
  // 澳超
  墨尔本城: 'Melbourne City',
  墨尔本胜利: 'Melbourne Victory',
  悉尼FC: 'Sydney FC',
  西悉尼: 'Western Sydney Wanderers',
  布里斯班: 'Brisbane Roar',
  阿德莱德: 'Adelaide United',
  珀斯光荣: 'Perth Glory',
  中央海岸: 'Central Coast Mariners',
  纽卡斯尔喷气: 'Newcastle Jets',
  惠灵顿: 'Wellington Phoenix',
  麦克阿瑟: 'Macarthur FC',
  奥克兰FC: 'Auckland FC',
  // 亚冠 / 沙特
  利雅得新月: 'Al Hilal',
  利雅得胜利: 'Al Nassr',
  吉达联合: 'Al Ittihad',
  吉达国民: 'Al Ahli',
  萨德: 'Al Sadd',
  塔什干棉农: 'Pakhtakor',
  // 巴西杯
  弗拉门戈: 'Flamengo',
  帕尔梅拉斯: 'Palmeiras',
  科林蒂安: 'Corinthians',
  圣保罗: 'Sao Paulo',
  博塔弗戈: 'Botafogo',
  弗鲁米嫩塞: 'Fluminense',
  格雷米奥: 'Gremio',
  米内罗竞技: 'Atletico Mineiro',
  克鲁塞罗: 'Cruzeiro',
  巴伊亚: 'Bahia',
  福塔莱萨: 'Fortaleza',
  瓦斯科: 'Vasco da Gama',
  桑托斯: 'Santos',
  // 土超
  费内巴切: 'Fenerbahce',
  贝西克塔斯: 'Besiktas',
  特拉布宗: 'Trabzonspor'
};

// 常见伤情英文 → 中文；未收录的原样保留，不猜
const REASON_CN = {
  'Knee injury': '膝伤',
  'Ankle injury': '脚踝伤',
  'Muscle injury': '肌肉伤',
  'Hamstring injury': '腿筋伤',
  'Thigh injury': '大腿伤',
  'Calf injury': '小腿伤',
  'Groin injury': '腹股沟伤',
  'Back injury': '背伤',
  'Head injury': '头部伤',
  'Shoulder injury': '肩伤',
  'Foot injury': '脚伤',
  'Leg injury': '腿伤',
  'Hip injury': '髋伤',
  'Achilles injury': '跟腱伤',
  'Broken leg': '腿部骨折',
  'Broken arm': '手臂骨折',
  'Fracture': '骨折',
  'Overload': '负荷过大',
  'Fatigue': '疲劳',
  'Illness': '疾病',
  'Surgery': '术后',
  'Unknown': '伤情未明',
  'Red Card': '红牌停赛',
  'Second Yellow Card': '两黄停赛',
  'Yellow Cards': '累计黄牌停赛',
  '-': '伤情未明'
};
const RETURN_CN = {
  'Day to day': '每日观察',
  'Doubtful for the match': '本场存疑',
  Unknown: '未知',
  'Out for the season': '赛季报销',
  'Season': '赛季报销'
};
const MONTH_CN = {
  January: '1月',
  February: '2月',
  March: '3月',
  April: '4月',
  May: '5月',
  June: '6月',
  July: '7月',
  August: '8月',
  September: '9月',
  October: '10月',
  November: '11月',
  December: '12月'
};
const POS_CN = { Goalkeeper: '门将', Defender: '后卫', Midfielder: '中场', Attacker: '前锋' };

const returnCn = (s) => {
  const raw = String(s || '').trim();
  if (!raw) return '';
  if (RETURN_CN[raw]) return RETURN_CN[raw];
  const m = /^(Early|Mid|Late)\s+([A-Za-z]+)\s+(\d{4})$/.exec(raw);
  if (m) {
    const part = m[1] === 'Early' ? '上旬' : m[1] === 'Mid' ? '中旬' : '下旬';
    return `${MONTH_CN[m[2]] || m[2]}${part}`;
  }
  return raw;
};
const reasonCn = (s) => {
  const raw = String(s || '').trim();
  if (!raw) return '';
  return REASON_CN[raw] || raw;
};

const pad = (n) => String(n).padStart(2, '0');
const mmdd = (d) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const ddmmYYYY = (d) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
const log = (...a) => {
  if (VERBOSE) console.log('[injury]', ...a);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(url, tries = 3) {
  let lastErr = null;
  for (let i = 0; i < tries; i += 1) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      const res = await fetch(url, { headers: HEADERS, signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      await sleep(600 * (i + 1));
    }
  }
  throw lastErr;
}

// 简单并发池，避免一次打太多请求被限流
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(limit, items.length || 1)).fill(0).map(async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------- 本地赛程 ----------
function loadFixtures() {
  const list = [];
  const seen = new Set();
  const push = (home, away, league, kickoff, date, fid) => {
    if (!home || !away || !kickoff || Number.isNaN(kickoff.getTime())) return;
    const key = `${home}|${away}|${kickoff.toISOString()}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({
      home,
      away,
      league: league || '',
      kickoff,
      date,
      fid: fid || null,
      homeEn: enOf(home),
      awayEn: enOf(away)
    });
  };

  const fxFile = path.join(DATA_DIR, 'fixtures.json');
  if (fs.existsSync(fxFile)) {
    const fx = JSON.parse(fs.readFileSync(fxFile, 'utf8'));
    for (const m of fx.matches || []) {
      // fixtures 的 date/time 是北京时间
      const kickoff = new Date(`${m.date}T${(m.time || '00:00:00').slice(0, 8)}+08:00`);
      push(m.home, m.away, m.league, kickoff, mmdd(kickoff), m.id ? String(m.id) : null);
    }
  }

  const pmFile = path.join(DATA_DIR, 'prematch.json');
  if (fs.existsSync(pmFile)) {
    const pm = JSON.parse(fs.readFileSync(pmFile, 'utf8'));
    for (const m of pm.matches || []) {
      const kickoff = new Date(m.kickoff);
      push(m.home, m.away, m.league, kickoff, m.date || mmdd(kickoff), m.fid ? String(m.fid) : null);
    }
  }
  return list;
}

// ---------- 365Scores 赛程 ----------
async function loadScoreboard(days) {
  const games = [];
  const byDate = new Map();
  for (const d of days) byDate.set(ddmmYYYY(d), d);
  for (const key of byDate.keys()) {
    const url = `${API}/games/allscores/?appTypeId=5&langId=1&timezoneName=Asia/Shanghai&userCountryId=0&sports=1&startDate=${key}&endDate=${key}&showOdds=false`;
    try {
      const json = await getJSON(url);
      const arr = json.games || [];
      log('scoreboard', key, arr.length);
      for (const g of arr) games.push(g);
    } catch (e) {
      console.warn(`[injury] 赛程拉取失败 ${key}: ${e.message}`);
    }
  }
  return games;
}

const nameKey = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');

// 英文队名比对：先整体包含，再逐词前缀匹配（Man City / Manchester City，Inter / Inter Milan）
function nameHit(alias, candidate) {
  const a = nameKey(alias);
  const b = nameKey(candidate);
  if (!a || !b) return false;
  if (b.includes(a) || a.includes(b)) return true;
  const at = (a.match(/[a-z0-9]+/g) || []).filter((x) => x.length > 1);
  const bt = b.match(/[a-z0-9]+/g) || [];
  if (!at.length) return false;
  return at.every((t) => bt.some((x) => x.startsWith(t) || t.startsWith(x)));
}

function leagueHit(cnLeague, enComp) {
  const hint = LEAGUE_HINT[cnLeague];
  if (!hint || !enComp) return false;
  return String(enComp).toLowerCase().includes(hint.toLowerCase());
}

// 时间窗口 + 队名认人；认不出就跳过，绝不用“同时间唯一”来猜
function matchGame(fixture, games) {
  const t = fixture.kickoff.getTime();
  const near = games.filter((g) => {
    const gt = new Date(g.startTime).getTime();
    return Math.abs(gt - t) <= 25 * 60 * 1000;
  });
  if (!near.length) return null;
  if (near.length === 1 && !fixture.homeEn && !fixture.awayEn) return null;
  let best = null;
  let bestScore = 0;
  for (const g of near) {
    const hn = (g.homeCompetitor && g.homeCompetitor.name) || '';
    const an = (g.awayCompetitor && g.awayCompetitor.name) || '';
    let score = 0;
    if (fixture.homeEn && nameHit(fixture.homeEn, hn)) score += 3;
    if (fixture.awayEn && nameHit(fixture.awayEn, an)) score += 3;
    if (leagueHit(fixture.league, g.competitionDisplayName)) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = g;
    }
  }
  // 至少认出一个队名（3 分），否则视为没匹配上
  return bestScore >= 3 ? best : null;
}

// ---------- 缓存 ----------
function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch (e) {
    return { fixture: {}, history: {} };
  }
}
function saveCache(cache) {
  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
}

// ---------- 单场详情 ----------
async function gameDetail(gameId, cache) {
  const hit = cache.fixture[gameId];
  const now = Date.now();
  if (hit && now - hit.t < 20 * 60 * 1000) return hit.d;
  const url = `${API}/game/?gameId=${gameId}&appTypeId=5&langId=1&timezoneName=Asia/Shanghai&userCountryId=0`;
  const json = await getJSON(url);
  const g = json.game;
  if (!g) throw new Error('game 字段缺失');
  cache.fixture[gameId] = { t: now, d: g };
  return g;
}

const STATUS_START = 1;
const STATUS_MISSING = 3;
const STATUS_DOUBTFUL = 5;

// 从 game 里抽出某队的伤停球员（含赛季出场数据）
function sidePlayers(game, side) {
  const comp = game[side];
  if (!comp) return { competitorId: null, out: [], doubt: [], lineup: [] };
  const members = new Map();
  for (const m of game.members || []) members.set(m.id, m);
  const lineup = comp.lineups && Array.isArray(comp.lineups.members) ? comp.lineups.members : [];
  const out = [];
  const doubt = [];
  for (const row of lineup) {
    const isOut = row.status === STATUS_MISSING || row.statusText === 'Missing';
    const isDoubt = row.status === STATUS_DOUBTFUL || row.statusText === 'Doubtful';
    if (!isOut && !isDoubt) continue;
    const info = members.get(row.id) || {};
    const season = (row.seasonStats || []).find((s) => /Appearances/.test(s.text || ''));
    let appearRate = null;
    let appearText = '';
    if (season) {
      const m = /Appearances\s*\((\d+)\s*\/\s*(\d+)\)/.exec(season.text);
      if (m) {
        const got = Number(m[1]);
        const total = Number(m[2]);
        appearText = `${got}/${total}`;
        if (total > 0) appearRate = got / total;
      }
    }
    const reason =
      reasonCn((row.injury && row.injury.reason) || '') ||
      (row.suspension ? `${reasonCn(row.suspension.name) || '停赛'}` : '') ||
      '伤情未明';
    const ret = returnCn(row.injury && row.injury.expectedReturn);
    const player = {
      name: info.name || info.shortName || '',
      athleteId: info.athleteId || null,
      pos: POS_CN[(row.position && row.position.name) || ''] || '',
      reason,
      ret,
      appearRate,
      appearText
    };
    if (isOut) out.push(player);
    else doubt.push(player);
  }
  return {
    competitorId: comp.id,
    name: comp.name,
    score: comp.score,
    out,
    doubt,
    lineup
  };
}

// 近 N 场里该球员是否首发 + 该场结果
async function teamRecord(competitorId, recentIds, athleteIds, cache) {
  const res = new Map();
  for (const id of athleteIds) res.set(id, { n: 0, start: 0, w: 0, d: 0, l: 0, sw: 0, sd: 0, sl: 0 });
  const targets = recentIds.slice(0, HISTORY_GAMES);
  const games = await mapLimit(targets, 5, async (gid) => {
    const key = String(gid);
    const hit = cache.history[key];
    if (hit && (hit.ended || Date.now() - hit.t < 30 * 60 * 1000)) return { gid: key, ...hit };
    try {
      const g = await gameDetail(gid, cache);
      const comp = [g.homeCompetitor, g.awayCompetitor].find((c) => c && c.id === competitorId);
      const empty = { t: Date.now(), ended: false, score: null, starters: [] };
      if (!comp) return { gid: key, ...empty };
      const memberToAthlete = new Map();
      for (const m of g.members || []) memberToAthlete.set(m.id, m.athleteId);
      const lineup = comp.lineups && Array.isArray(comp.lineups.members) ? comp.lineups.members : [];
      const starters = lineup
        .filter((r) => r.status === STATUS_START || r.statusText === 'Starting')
        .map((r) => memberToAthlete.get(r.id))
        .filter(Boolean);
      const ended = /Ended|Finished|FT/i.test(g.statusText || '') || g.statusGroup === 3;
      const rec = {
        t: Date.now(),
        ended,
        score: ended ? { own: comp.score, opp: (g.homeCompetitor.id === competitorId ? g.awayCompetitor : g.homeCompetitor).score } : null,
        starters: ended ? starters : []
      };
      cache.history[key] = rec;
      return { gid: key, ...rec };
    } catch (e) {
      log('历史场次失败', gid, e.message);
      return null;
    }
  });

  for (const g of games) {
    if (!g || !g.score) continue;
    for (const aid of athleteIds) {
      const rec = res.get(aid);
      rec.n += 1;
      const started = g.starters.includes(aid);
      if (started) rec.start += 1;
      const diff = g.score.own - g.score.opp;
      if (diff > 0) {
        rec.w += 1;
        if (started) rec.sw += 1;
      } else if (diff === 0) {
        rec.d += 1;
        if (started) rec.sd += 1;
      } else {
        rec.l += 1;
        if (started) rec.sl += 1;
      }
    }
  }
  return res;
}

const roleOf = (appearRate, startRate) => {
  // 长期伤号近期没有首发，用「本赛季出场率」兜底，取两者较大值判断常规地位
  const vals = [appearRate, startRate].filter((v) => v != null);
  if (!vals.length) return '主力';
  const base = Math.max(...vals);
  if (base >= 0.55) return '主力';
  if (base >= 0.25) return '轮换';
  return '替补';
};

const pctText = (v, n) => (n >= MIN_SAMPLE && v != null ? Number((v * 100).toFixed(0)) : null);

async function buildMatch(fixture, game, cache) {
  const detail = await gameDetail(game.id, cache);
  const home = sidePlayers(detail, 'homeCompetitor');
  const away = sidePlayers(detail, 'awayCompetitor');

  const recentHome = (detail.homeCompetitor && detail.homeCompetitor.recentMatches) || [];
  const recentAway = (detail.awayCompetitor && detail.awayCompetitor.recentMatches) || [];

  const homeIds = [...home.out, ...home.doubt].map((p) => p.athleteId).filter(Boolean);
  const awayIds = [...away.out, ...away.doubt].map((p) => p.athleteId).filter(Boolean);

  const [homeRec, awayRec] = await Promise.all([
    homeIds.length ? teamRecord(home.competitorId, recentHome, homeIds, cache) : new Map(),
    awayIds.length ? teamRecord(away.competitorId, recentAway, awayIds, cache) : new Map()
  ]);

  const finish = (players, rec) =>
    players.map((p) => {
      const r = (p.athleteId && rec.get(p.athleteId)) || null;
      const startRate = r && r.n ? r.start / r.n : null;
      // 胜率只统计「他首发」的场次，避免把替补未出场/输球的比赛算进来
      const startedGames = r ? r.sw + r.sd + r.sl : 0;
      const winRate = startedGames ? r.sw / startedGames : null;
      return {
        name: p.name,
        pos: p.pos,
        reason: p.reason,
        ret: p.ret,
        // 是否主力：优先用近 N 场首发率，其次用本赛季出场率，都没有才退回默认
        role: roleOf(p.appearRate, startRate),
        startRate: startRate == null ? null : Number(startRate.toFixed(2)),
        startPct: pctText(startRate, r ? r.n : 0),
        seasonPct: p.appearRate == null ? null : Number((p.appearRate * 100).toFixed(0)),
        winPct: pctText(winRate, startedGames),
        wdl: startedGames ? `${r.sw}胜${r.sd}平${r.sl}负` : '',
        appearText: p.appearText || '',
        sample: r ? r.n : 0,
        started: startedGames
      };
    });

  return {
    fid: fixture.fid,
    date: fixture.date,
    league: fixture.league,
    home: fixture.home,
    away: fixture.away,
    kickoff: fixture.kickoff.toISOString(),
    sourceGameId: game.id,
    homeOut: finish(home.out, homeRec),
    homeDoubt: finish(home.doubt, homeRec),
    awayOut: finish(away.out, awayRec),
    awayDoubt: finish(away.doubt, awayRec)
  };
}

async function main() {
  // 只处理还没结束的场次：开赛 3 小时后名单已无意义
  const cutoff = Date.now() - 3 * 3600 * 1000;
  const fixtures = loadFixtures().filter((f) => f.kickoff.getTime() >= cutoff);
  if (!fixtures.length) {
    console.warn('[injury] 本地没有待开赛赛程，跳过');
    return;
  }
  const base = fixtures[0].kickoff.getTime();
  const maxTs = fixtures.reduce((a, f) => Math.max(a, f.kickoff.getTime()), base);
  const span = Math.min(MAX_DAYS + 2, Math.ceil((maxTs - Date.now()) / 86400000) + 2);
  const days = [];
  for (let i = 0; i <= span; i += 1) days.push(new Date(Date.now() + i * 86400000));

  const games = await loadScoreboard(days);
  console.log(`[injury] 本地赛程 ${fixtures.length} 场 / 数据源赛程 ${games.length} 场`);

  const cache = loadCache();
  const matched = [];
  let miss = 0;
  for (const f of fixtures) {
    const g = matchGame(f, games);
    if (!g) {
      miss += 1;
      continue;
    }
    matched.push({ f, g });
  }
  console.log(`[injury] 匹配到 ${matched.length} 场，未匹配 ${miss} 场`);

  const rows = await mapLimit(matched, 4, async ({ f, g }) => {
    try {
      return await buildMatch(f, g, cache);
    } catch (e) {
      console.warn(`[injury] ${f.home}-${f.away} 抓取失败: ${e.message}`);
      return null;
    }
  });

  const out = rows.filter(Boolean);
  if (!out.length) {
    console.warn('[injury] 本轮没有拿到任何伤停数据，保留旧文件');
    return;
  }

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: '365Scores',
    count: out.length,
    matches: out
  };
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2));
  saveCache(cache);

  const withInjury = out.filter(
    (m) => m.homeOut.length + m.awayOut.length + m.homeDoubt.length + m.awayDoubt.length > 0
  ).length;
  console.log(
    `[injury] 写入 data/injuries.json：${out.length} 场，其中 ${withInjury} 场有伤停记录 · ${new Date()
      .toTimeString()
      .slice(0, 5)}`
  );
}

main().catch((e) => {
  console.error('[injury] 抓取失败，保留旧文件：', e.message);
  process.exitCode = 0;
});
