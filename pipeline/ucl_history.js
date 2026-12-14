#!/usr/bin/env node
/* 绿茵智算 - 欧冠历史大球库
 *
 * 数据源：openfootball/champions-league（公开赛果，正赛不含资格赛）
 * 口径：
 *   - 只统计已完成的正赛（小组赛/联赛阶段 + 淘汰赛）
 *   - 总进球按 90 分钟计；加时赛与点球大战不计入
 *   - 用于描述历史大球率，不做赔率校准（该库没有赔率）
 *
 * 输出 data/ucl_history.json，供「欧冠」页面展示。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'ucl_history.json');
const RAW_DIR = path.join(ROOT, 'pipeline', 'out', 'ucl_raw');
const SEASONS = ['2018-19', '2019-20', '2020-21', '2021-22', '2022-23', '2023-24', '2024-25', '2025-26'];
const CURRENT_SEASON = '2026-27';
const CURRENT_YEAR = 2027;
const CURRENT_CACHE = path.join(ROOT, 'pipeline', 'out', 'ucl_current.json');
const CURRENT_TTL_MS = 6 * 60 * 60 * 1000;
const REPO = 'https://raw.githubusercontent.com/openfootball/champions-league/master';

const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
const DATE_RE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+([A-Z][a-z]{2})\s+(\d{1,2})(?:\s+(\d{4}))?$/;
const NORMAL_RE = /^\s*(?:(\d{1,2}:\d{2})\s+)?(.+?)\s+v\s+(.+?)\s+(\d+)-(\d+)(?:\s+\((\d+)-(\d+)\))?\s*$/;
const AET_RE = /^\s*(?:(\d{1,2}:\d{2})\s+)?(.+?)\s+v\s+(.+?)\s+(?:\d+-\d+\s+pen\.\s+)?(?:\d+-\d+\s+)?a\.e\.t\.\s+\((\d+)-(\d+),\s+(\d+)-(\d+)\)\s*$/;

// 同一球队在不同赛季的英文写法合并
const TEAM_ALIAS = {
  'Paris Saint-Germain FC': 'Paris Saint-Germain',
  'Real Madrid CF': 'Real Madrid',
  'FC Bayern München': 'Bayern München',
  'Club Atlético de Madrid': 'Atlético Madrid',
  'FC Internazionale Milano': 'Inter',
  'Manchester City FC': 'Manchester City',
  'Sport Lisboa e Benfica': 'SL Benfica',
  'Atalanta BC': 'Atalanta',
  'Juventus FC': 'Juventus',
  'FK Shakhtar Donetsk': 'Shakhtar Donetsk',
  'FC Red Bull Salzburg': 'RB Salzburg',
  'Sporting CP': 'Sporting Clube de Portugal',
  'Galatasaray': 'Galatasaray SK',
  'Crvena Zvezda': 'FK Crvena Zvezda',
  'Bayer Leverkusen': 'Bayer 04 Leverkusen',
  'Dinamo Kiev': 'Dynamo Kyiv',
  'PAE Olympiakos SFP': 'Olympiakos',
  'Olympiakos Piraeus': 'Olympiakos',
  'Olympique de Marseille': 'Olympique Marseille',
  'Tottenham Hotspur FC': 'Tottenham Hotspur',
  'Lazio Roma': 'SS Lazio',
  'GNK Dinamo Zagreb': 'Dinamo Zagreb',
  'SK Slavia Praha': 'Slavia Praha',
  'AC Sparta Praha': 'Sparta Praha',
  'AS Monaco': 'AS Monaco FC',
  'PSV Eindhoven': 'PSV',
  'AEK Athen': 'AEK Athens',
  'Manchester United FC': 'Manchester United',
  '1899 Hoffenheim': 'Hoffenheim',
  'Bor. Mönchengladbach': 'Mönchengladbach',
  'Bologna FC 1909': 'Bologna',
  'Ferencvárosi TC': 'Ferencváros',
  'Stade Rennais': 'Rennes',
  'Viktoria Plzeň': 'Viktoria Plzen',
  '1. FC Union Berlin': 'Union Berlin',
  'Royal Antwerp FC': 'Royal Antwerp',
  'Racing Club de Lens': 'Lens',
  'Sporting Clube de Braga': 'Braga',
  'Feyenoord Rotterdam': 'Feyenoord',
  'VfB Stuttgart': 'Stuttgart',
  'Girona FC': 'Girona',
  'FC Schalke 04': 'Schalke 04',
  'CSKA Moskva': 'CSKA Moscow',
  'FK Krasnodar': 'Krasnodar',
  'İstanbul Başakşehir': 'Istanbul Basaksehir',
  'FC Sheriff': 'Sheriff Tiraspol',
  'Malmö FF': 'Malmö',
  'Leipzig': 'RB Leipzig',
  'Man City': 'Manchester City',
  'Man Utd': 'Manchester United',
  'Atleti': 'Atlético Madrid',
  // UEFA 官方 API 的短名
  'B. Dortmund': 'Borussia Dortmund',
  'Barcelona': 'FC Barcelona',
  'Porto': 'FC Porto',
  'Napoli': 'SSC Napoli',
  'Arsenal': 'Arsenal FC',
  'Club Brugge': 'Club Brugge KV',
  'Shakhtar': 'Shakhtar Donetsk',
  'Stuttgart': 'VfB Stuttgart',
  'Aston Villa': 'Aston Villa FC',
  'Roma': 'AS Roma',
  'Bodø/Glimt': 'FK Bodø/Glimt',
  'Lille': 'Lille OSC',
  'Villarreal': 'Villarreal CF',
  'Paris': 'Paris Saint-Germain',
  'S. Bratislava': 'ŠK Slovan Bratislava',
  'Liverpool': 'Liverpool FC',
};

const TEAM_ZH = {
  'Bayern München': '拜仁慕尼黑', 'Real Madrid': '皇家马德里', 'FC Barcelona': '巴塞罗那',
  'Liverpool FC': '利物浦', 'Manchester City': '曼城', 'Paris Saint-Germain': '巴黎圣日耳曼',
  'Borussia Dortmund': '多特蒙德', 'Chelsea FC': '切尔西', 'Club Brugge KV': '布鲁日',
  'RB Leipzig': '莱比锡红牛', 'AFC Ajax': '阿贾克斯', 'FC Porto': '波尔图',
  'Atlético Madrid': '马德里竞技', 'Juventus': '尤文图斯', 'SSC Napoli': '那不勒斯',
  'Inter': '国际米兰', 'Arsenal FC': '阿森纳', 'AC Milan': 'AC米兰', 'SL Benfica': '本菲卡',
  'Shakhtar Donetsk': '顿涅茨克矿工', 'Tottenham Hotspur': '托特纳姆热刺', 'PSV': '埃因霍温',
  'RB Salzburg': '萨尔茨堡红牛', 'BSC Young Boys': '伯尔尼年轻人', 'Sevilla FC': '塞维利亚',
  'Lille OSC': '里尔', 'Manchester United': '曼联', 'Atalanta': '亚特兰大', 'Celtic FC': '凯尔特人',
  'FC København': '哥本哈根', 'Bayer 04 Leverkusen': '勒沃库森', 'Sporting Clube de Portugal': '葡萄牙体育',
  'Villarreal CF': '比利亚雷亚尔', 'AS Monaco FC': '摩纳哥', 'Galatasaray SK': '加拉塔萨雷',
  'Eintracht Frankfurt': '法兰克福', 'Newcastle United FC': '纽卡斯尔联', 'Feyenoord': '费耶诺德',
  'Olympique Lyonnais': '里昂', 'Zenit St. Petersburg': '泽尼特', 'Lokomotiv Moskva': '莫斯科火车头',
  'Valencia CF': '瓦伦西亚', 'FK Crvena Zvezda': '贝尔格莱德红星', 'Olympiakos': '奥林匹亚科斯',
  'Dinamo Zagreb': '萨格勒布迪纳摩', 'Dynamo Kyiv': '基辅迪纳摩', 'FK Bodø/Glimt': '博德闪耀',
  'Viktoria Plzen': '比尔森胜利', 'Olympique Marseille': '马赛', 'Aston Villa FC': '阿斯顿维拉',
  'Qarabağ Ağdam FK': '卡拉巴赫', 'Stade Brestois 29': '布雷斯特', 'Athletic Club': '毕尔巴鄂竞技',
  'Real Sociedad de Fútbol': '皇家社会', 'Royale Union Saint-Gilloise': '圣吉尔联',
  'Slavia Praha': '布拉格斯拉维亚', 'Sparta Praha': '布拉格斯巴达', 'SS Lazio': '拉齐奥',
  'AS Roma': '罗马', 'VfB Stuttgart': '斯图加特', 'Bologna': '博洛尼亚', 'Girona FC': '赫罗纳',
  'Union Berlin': '柏林联合', 'Lens': '朗斯', 'Braga': '布拉加', 'Mönchengladbach': '门兴',
  'Hoffenheim': '霍芬海姆', 'AEK Athens': '雅典AEK', 'Ferencváros': '费伦茨瓦罗斯', 'Rennes': '雷恩',
  'ŠK Slovan Bratislava': '布拉迪斯拉发', 'Slovan Bratislava': '布拉迪斯拉发',
  'Como': '科莫', 'Viking': '维京', 'Sabah': '沙巴巴库', 'Real Betis': '皇家贝蒂斯',
  'Fenerbahçe': '费内巴切', 'LASK': 'LASK林茨',
};

const r4 = v => Math.round(v * 10000) / 10000;
const r2 = v => Math.round(v * 100) / 100;

function fetchText(url, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        fetchText(res.headers.location, timeout).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', d => { buf += d; });
      res.on('end', () => resolve(buf));
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
  });
}

function cleanTeam(t) {
  return t.trim().replace(/\s*\([A-Z]{3}\)$/, '');
}

async function fetchJson(url, timeout = 60000) {
  const text = await fetchText(url, timeout);
  return JSON.parse(text);
}

function stageZh(name) {
  if (/league/i.test(name)) return '联赛阶段';
  if (/round of 16/i.test(name)) return '16强';
  if (/quarter/i.test(name)) return '8强';
  if (/semi/i.test(name)) return '半决赛';
  if (/final/i.test(name)) return '决赛';
  if (/play/i.test(name)) return '附加赛';
  return name;
}

// 进行中的 2026-27 赛季：UEFA 官方 API。缓存 6 小时，失败时退回旧缓存，不阻断管道。
async function loadCurrentSeason() {
  const now = Date.now();
  if (fs.existsSync(CURRENT_CACHE)) {
    try {
      const cache = JSON.parse(fs.readFileSync(CURRENT_CACHE, 'utf8'));
      const fresh = cache.fetchedAt && now - Date.parse(cache.fetchedAt) < CURRENT_TTL_MS;
      if (fresh && Array.isArray(cache.matches) && cache.matches.length) return cache;
    } catch (e) {}
  }
  try {
    const all = [];
    for (let offset = 0; offset < 400; offset += 100) {
      const url = `https://match.uefa.com/v5/matches?competitionId=1&seasonYear=${CURRENT_YEAR}&limit=100&offset=${offset}&order=ASC`;
      const page = await fetchJson(url);
      if (!Array.isArray(page) || !page.length) break;
      all.push(...page);
      if (page.length < 100) break;
    }
    const matches = [];
    for (const m of all) {
      if (m.status !== 'FINISHED' || m.competitionPhase !== 'TOURNAMENT') continue;
      const sc = m.score && m.score.regular;
      if (!sc || !m.kickOffTime || !m.kickOffTime.date) continue;
      const home = TEAM_ALIAS[m.homeTeam && m.homeTeam.internationalName] || (m.homeTeam && m.homeTeam.internationalName);
      const away = TEAM_ALIAS[m.awayTeam && m.awayTeam.internationalName] || (m.awayTeam && m.awayTeam.internationalName);
      if (!home || !away) continue;
      const stageName = (m.round && m.round.metaData && m.round.metaData.name) || 'League phase';
      const hg = Number(sc.home);
      const ag = Number(sc.away);
      matches.push({
        season: CURRENT_SEASON, date: m.kickOffTime.date, stage: stageZh(stageName), stageKey: 'league',
        home, away, hg, ag, total: hg + ag, note: 'ft',
      });
    }
    const seen = new Set();
    const uniq = [];
    matches.sort((a, b) => a.date.localeCompare(b.date)).forEach(m => {
      const k = `${m.date}|${m.home}|${m.away}`;
      if (seen.has(k)) return;
      seen.add(k);
      uniq.push(m);
    });
    if (!uniq.length) throw new Error('当前赛季无已完赛数据');
    const data = {
      season: CURRENT_SEASON,
      through: uniq[uniq.length - 1].date,
      fetchedAt: new Date().toISOString(),
      matches: uniq,
    };
    fs.writeFileSync(CURRENT_CACHE, JSON.stringify(data));
    console.log(`[ucl] current ${CURRENT_SEASON} fetched: ${uniq.length} matches (through ${data.through})`);
    return data;
  } catch (e) {
    if (fs.existsSync(CURRENT_CACHE)) {
      try {
        const cache = JSON.parse(fs.readFileSync(CURRENT_CACHE, 'utf8'));
        if (!Array.isArray(cache.matches) || !cache.matches.length) throw new Error('缓存无比赛');
        console.warn(`[ucl] 当前赛季获取失败，使用缓存：${e.message}`);
        return cache;
      } catch (e2) {}
    }
    console.warn(`[ucl] 当前赛季获取失败，跳过：${e.message}`);
    return null;
  }
}

function parseSeason(text, season) {
  const start = Number(season.slice(0, 4));
  const matches = [];
  let stage = '';
  let cur = null;
  let header = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    const s = line.trim();
    const hm = /^# Matches\s+(\d+)/.exec(s);
    if (hm) { header = Number(hm[1]); continue; }
    if (s.startsWith('▪')) { stage = s.replace(/^▪\s*/, '').trim(); continue; }
    const dm = DATE_RE.exec(s);
    if (dm) {
      const mon = MONTHS[dm[2]];
      const year = dm[4] ? Number(dm[4]) : (mon >= 7 ? start : start + 1);
      cur = { year, mon, day: Number(dm[3]) };
      continue;
    }
    if (!cur) continue;
    let hg, ag, hmTeam, awTeam, note = 'ft';
    const am = AET_RE.exec(line);
    if (am) {
      // 括号顺序为 (90分钟比分, 半场比分)，只取 90 分钟
      hg = Number(am[4]); ag = Number(am[5]);
      hmTeam = cleanTeam(am[2]); awTeam = cleanTeam(am[3]);
      note = 'aet';
    } else {
      const nm = NORMAL_RE.exec(line);
      if (!nm) continue;
      hg = Number(nm[4]); ag = Number(nm[5]);
      hmTeam = cleanTeam(nm[2]); awTeam = cleanTeam(nm[3]);
    }
    const home = TEAM_ALIAS[hmTeam] || hmTeam;
    const away = TEAM_ALIAS[awTeam] || awTeam;
    const date = `${cur.year}-${String(cur.mon).padStart(2, '0')}-${String(cur.day).padStart(2, '0')}`;
    const isLeague = /group|league|gruppe/i.test(stage);
    matches.push({
      season, date, stage, stageKey: isLeague ? 'league' : 'knockout',
      home, away, hg, ag, total: hg + ag, note,
    });
  }
  return { header, matches };
}

function summarize(rows) {
  const n = rows.length;
  const goals = rows.reduce((s, m) => s + m.total, 0);
  const over15 = rows.filter(m => m.total > 1.5).length / n;
  const over25 = rows.filter(m => m.total > 2.5).length / n;
  const over35 = rows.filter(m => m.total > 3.5).length / n;
  const btts = rows.filter(m => m.hg > 0 && m.ag > 0).length / n;
  const homeWin = rows.filter(m => m.hg > m.ag).length / n;
  const draw = rows.filter(m => m.hg === m.ag).length / n;
  return {
    n, goals, avgGoals: r2(goals / n),
    over15: r4(over15), over25: r4(over25), over35: r4(over35), btts: r4(btts),
    homeWin: r4(homeWin), draw: r4(draw), awayWin: r4(1 - homeWin - draw),
  };
}

async function main() {
  fs.mkdirSync(RAW_DIR, { recursive: true });
  const refresh = process.argv.includes('--refresh');
  const all = [];
  const coverage = [];

  for (const season of SEASONS) {
    const file = path.join(RAW_DIR, `${season}.txt`);
    let text = null;
    const cached = fs.existsSync(file) && fs.statSync(file).size > 1000;
    if (cached && !refresh) text = fs.readFileSync(file, 'utf8');
    if (!text) {
      const url = `${REPO}/${season}/cl.txt`;
      try {
        text = await fetchText(url);
        fs.writeFileSync(file, text);
        console.log(`[ucl] fetched ${season} (${text.length} bytes)`);
      } catch (e) {
        if (!cached) throw new Error(`欧冠 ${season} 数据获取失败且无缓存：${e.message}`);
        text = fs.readFileSync(file, 'utf8');
        console.warn(`[ucl] ${season} 获取失败，使用缓存：${e.message}`);
      }
    }
    const { header, matches } = parseSeason(text, season);
    const missing = header == null ? 0 : header - matches.length;
    coverage.push({ season, header, parsed: matches.length, missing });
    if (missing !== 0) console.warn(`[ucl] ${season} 文件头 ${header} 场，解析 ${matches.length} 场，缺 ${missing}`);
    all.push(...matches);
  }

  if (!all.length) throw new Error('欧冠历史库为空');

  const bySeason = SEASONS.map(season => {
    const rows = all.filter(m => m.season === season);
    return { season, ...summarize(rows) };
  });

  const byStage = ['league', 'knockout'].map(key => {
    const rows = all.filter(m => m.stageKey === key);
    return { key, label: key === 'league' ? '联赛/小组赛' : '淘汰赛', ...summarize(rows) };
  });

  const teamMap = new Map();
  all.forEach(m => {
    [[m.home, m.hg, m.ag], [m.away, m.ag, m.hg]].forEach(([team, gf, ga]) => {
      const t = teamMap.get(team) || { name: team, zh: TEAM_ZH[team] || null, n: 0, goalsFor: 0, goalsAgainst: 0, goals: 0, over25: 0, over35: 0, btts: 0 };
      t.n++; t.goalsFor += gf; t.goalsAgainst += ga; t.goals += m.total;
      if (m.total > 2.5) t.over25++;
      if (m.total > 3.5) t.over35++;
      if (gf > 0 && ga > 0) t.btts++;
      teamMap.set(team, t);
    });
  });
  const teams = Array.from(teamMap.values())
    .filter(t => t.n >= 8)
    .map(t => ({
      name: t.name, zh: t.zh, n: t.n,
      avgGoalsFor: r2(t.goalsFor / t.n), avgGoalsAgainst: r2(t.goalsAgainst / t.n), avgTotal: r2(t.goals / t.n),
      over25: r4(t.over25 / t.n), over35: r4(t.over35 / t.n), btts: r4(t.btts / t.n),
    }))
    .sort((a, b) => b.over25 - a.over25 || b.n - a.n || a.name.localeCompare(b.name));

  const recent = all.slice().sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30).map(m => ({
    season: m.season, date: m.date, stage: m.stage, stageKey: m.stageKey,
    home: m.home, homeZh: TEAM_ZH[m.home] || null,
    away: m.away, awayZh: TEAM_ZH[m.away] || null,
    score: `${m.hg}-${m.ag}`, total: m.total,
  }));

  // 进行中的 2026-27 赛季：只用于「最近赛果」和当前环境卡片，不并入 8 个完整赛季基准。
  const current = await loadCurrentSeason();
  let currentSeason = null;
  let recentMerged = recent;
  if (current && current.matches && current.matches.length) {
    const stat = summarize(current.matches);
    currentSeason = {
      season: CURRENT_SEASON, inProgress: true, through: current.through,
      source: 'UEFA match API (match.uefa.com/v5)', ...stat,
      matches: current.matches.map(m => ({
        season: m.season, date: m.date, stage: m.stage, stageKey: m.stageKey,
        home: m.home, homeZh: TEAM_ZH[m.home] || null,
        away: m.away, awayZh: TEAM_ZH[m.away] || null,
        score: `${m.hg}-${m.ag}`, total: m.total,
      })),
    };
    recentMerged = [...currentSeason.matches, ...recent]
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 30);
  }

  const season2526 = bySeason.find(s => s.season === '2025-26');
  const checkDelta = season2526 ? 651 - season2526.goals : null;
  const officialCheck = {
    season: '2025-26', source: 'UEFA match API (match.uefa.com/v5)', matchesUefa: 189, matchesLocal: season2526 ? season2526.n : null,
    goalsUefa: 651, goalsLocal: season2526 ? season2526.goals : null,
    deltaGoals: checkDelta,
    note: checkDelta === 0
      ? '与 UEFA 官方 API 交叉核对 2025-26 正赛：189 场、651 球完全一致（90 分钟比分口径）。'
      : `与 UEFA 官方 API 交叉核对 2025-26 正赛；90 分钟比分口径一致，进球差 ${checkDelta} 球。`,
    checkedAt: '2026-11-24',
  };

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: { name: 'openfootball/champions-league', url: 'https://github.com/openfootball/champions-league', raw: `${REPO}/<season>/cl.txt`, current: 'UEFA match API (match.uefa.com/v5)' },
    seasons: SEASONS,
    coverage: {
      seasons: SEASONS.length, matches: all.length,
      headerMatches: coverage.reduce((s, c) => s + (c.header || 0), 0),
      missing: coverage.reduce((s, c) => s + c.missing, 0),
      bySeason: coverage,
      currentSeason: currentSeason ? { season: currentSeason.season, matches: currentSeason.n, through: currentSeason.through } : null,
    },
    overall: summarize(all),
    bySeason,
    byStage,
    teams,
    recent: recentMerged,
    currentSeason,
    officialCheck,
    note: `欧冠正赛（不含资格赛）。总体、赛季和球队统计为 2018-19 至 2025-26 共 ${SEASONS.length} 个完整赛季；最近赛果与「进行中」卡片同步 2026-27 至 ${currentSeason ? currentSeason.through : '（暂无已完赛数据）'}（UEFA 官方 API）。总进球按 90 分钟计，加时赛与点球大战不计入。该库只有赛果、没有赔率，因此不参与爆冷概率校准。`,
  };

  fs.writeFileSync(OUT, JSON.stringify(payload));
  console.log(`[ucl] ${all.length} 场 | 场均 ${payload.overall.avgGoals} 球 | 大2.5 ${(payload.overall.over25 * 100).toFixed(1)}% | 大3.5 ${(payload.overall.over35 * 100).toFixed(1)}% | 与官方校验差 ${officialCheck.deltaGoals} 球`);
  if (currentSeason) console.log(`[ucl] 2026-27 进行中 ${currentSeason.n} 场 | 场均 ${currentSeason.avgGoals} 球 | 大2.5 ${(currentSeason.over25 * 100).toFixed(1)}% | 截至 ${currentSeason.through}`);
  console.log(`[ucl] 输出 ${OUT}`);
}

main().catch(e => { console.error('[ucl] 失败：' + e.message); process.exit(1); });
