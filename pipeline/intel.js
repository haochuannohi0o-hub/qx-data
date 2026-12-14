#!/usr/bin/env node
/* 绿茵智算 - 球队情报采集管道
 *
 * 双数据源（真实、可追溯，绝不编造）：
 *   1) football-data.co.uk CSV（免费、无 key）→ 计算联赛排名 / 近5场近况 / 历史交锋
 *   2) football-data.org（需 key，可选）→ 补球场场地；阵容/伤停免费层不提供 → 始终 null（前端标「数据暂缺」）
 *
 * 用法：
 *   node pipeline/intel.js            # 生成 data/intel.json（无 key 也能跑，CSV 计算排名/近况/交锋）
 *   node pipeline/intel.js --mock     # 生成结构合法的 mock intel.json（缺失字段为 null），用于前端联调
 *   node pipeline/intel.js --refresh  # 强制重新拉取体彩赛事 / CSV
 *   环境变量 FD_KEY 或文件 pipeline/.key 提供 football-data.org key（可选，仅增强场地）
 *
 * 无法映射的联赛/球队（日职、韩职、荷乙、德乙等不在 CSV 范围）→ 字段为 null，前端显式「数据暂缺」。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');
const OUT_DIR = path.join(__dirname, 'out');
const SITE_INTEL = path.join(ROOT, 'data', 'intel.json');
const OUT_INTEL = path.join(OUT_DIR, 'intel.json');
const KEY_FILE = path.join(__dirname, '.key');
const VENUES = require('./venues.js');

// 体彩队名（中文全称 / 简称）→ football-data.co.uk CSV 英文名
// 仅作身份映射，不是情报内容；未命中的球队情报字段为 null。
const ALIAS = {
  '拜仁慕尼黑':'Bayern Munich','拜仁':'Bayern Munich','科隆':'FC Koln','特鲁瓦':'Troyes','勒阿弗尔':'Le Havre',
  '毕尔巴鄂竞技':'Ath Bilbao','毕尔巴鄂':'Ath Bilbao','西班牙人':'Espanol','曼彻斯特城':'Man City','曼城':'Man City',
  '富勒姆':'Fulham','科莫':'Como','卡利亚里':'Cagliari','门兴格拉德巴赫':"M'gladbach",'门兴':"M'gladbach",
  '多特蒙德':'Dortmund','多特':'Dortmund','埃尔沃斯堡':'Elversberg','埃沃斯堡':'Elversberg','弗赖堡':'Freiburg',
  '法兰克福':'Ein Frankfurt','霍芬海姆':'Hoffenheim','柏林联合':'Union Berlin','莱比锡红牛':'RB Leipzig','莱红牛':'RB Leipzig',
  '伯恩茅斯':'Bournemouth','诺丁汉森林':"Nott'm Forest",'诺丁汉':"Nott'm Forest",'托特纳姆热刺':'Tottenham','热刺':'Tottenham',
  '伊普斯维奇':'Ipswich','伊普斯':'Ipswich','阿斯顿维拉':'Aston Villa','维拉':'Aston Villa','桑德兰':'Sunderland',
  '考文垂':'Coventry','水晶宫':'Crystal Palace','切尔西':'Chelsea','利兹联':'Leeds','利兹':'Leeds','帕尔马':'Parma',
  '罗马':'Roma','纽卡斯尔联':'Newcastle','纽卡斯尔':'Newcastle','阿森纳':'Arsenal','沙尔克04':'Schalke 04','沙尔克04 ':'Schalke 04',
  '斯图加特':'Stuttgart','塞维利亚':'Sevilla','皇家贝蒂斯':'Betis','贝蒂斯':'Betis','摩纳哥':'Monaco','欧塞尔':'Auxerre',
  '尤文图斯':'Juventus','尤文':'Juventus','威尼斯':'Venezia','巴塞罗那':'Barcelona','巴萨':'Barcelona',
  '比利亚雷亚尔':'Villarreal','比利亚雷':'Villarreal','博洛尼亚':'Bologna','乌迪内斯':'Udinese','萨索洛':'Sassuolo',
  '热那亚':'Genoa','奥格斯堡':'Augsburg','美因茨':'Mainz','桑坦德竞技':'Santander','桑坦德':'Santander',
  '皇家社会':'Sociedad','皇家社':'Sociedad','利物浦':'Liverpool','曼彻斯特联':'Man United','曼联':'Man United',
  '云达不来梅':'Werder Bremen','不来梅':'Werder Bremen','汉堡':'Hamburg','AC米兰':'Milan','AC米':'Milan',
  '弗洛西诺内':'Frosinone','弗洛西诺':'Frosinone','亚特兰大':'Atalanta','国际米兰':'Inter','国际米':'Inter','国米':'Inter',
  '马赛':'Marseille','勒芒':'Le Mans','赫塔费':'Getafe','马德里竞技':'Ath Madrid','马竞':'Ath Madrid',
  '阿拉维斯':'Alaves','昂热':'Angers','布伦特福德':'Brentford','布雷斯特':'Brest','布莱顿':'Brighton',
  '克雷莫纳':'Cremonese','埃尔切':'Elche','埃弗顿':'Everton','佛罗伦萨':'Fiorentina','赫罗纳':'Girona',
  '海登海姆':'Heidenheim','赫尔城':'Hull','拉科鲁尼亚':'La Coruna','拉齐奥':'Lazio','朗斯':'Lens',
  '莱万特':'Levante','勒沃库森':'Leverkusen','里尔':'Lille','洛里昂':'Lorient','里昂':'Lyon','马拉加':'Malaga',
  '马略卡':'Mallorca','梅斯':'Metz','蒙扎':'Monza','南特':'Nantes','那不勒斯':'Napoli','尼斯':'Nice',
  '奥萨苏纳':'Osasuna','奥维耶多':'Oviedo','帕德博恩':'Paderborn','巴黎FC':'Paris FC','巴黎圣日耳曼':'Paris SG',
  '大巴黎':'Paris SG','巴黎':'Paris SG','比萨':'Pisa','皇家马德里':'Real Madrid','皇马':'Real Madrid',
  '雷恩':'Rennes','都灵':'Torino','图卢兹':'Toulouse','维罗纳':'Verona','西汉姆':'West Ham','西汉姆联':'West Ham',
  '沃尔夫斯堡':'Wolfsburg','狼队':'Wolves','圣保利':'St Pauli','斯特拉斯堡':'Strasbourg','莱切':'Lecce',
  // 补充：历史缺失的常规球队映射（补齐情报与天气覆盖）
  '瓦伦西亚':'Valencia','塞尔塔':'Celta','巴列卡诺':'Vallecano','伯恩利':'Burnley',
  // 新扩展联赛（荷甲/法乙/土超/瑞超/挪超/巴甲/美职）队名映射，供赛果兜底核销
  '鹿特丹斯巴达':'Sparta Rotterdam','鹿斯巴达':'Sparta Rotterdam',
  '阿尔克马尔':'AZ Alkmaar','阿尔克马':'AZ Alkmaar',
  '萨尔普斯堡':'Sarpsborg 08','萨普斯堡':'Sarpsborg 08',
  '利勒斯特罗姆':'Lillestrom','利勒斯特':'Lillestrom',
  '厄尔格里特':'Orgryte','厄格里特':'Orgryte','卡尔马':'Kalmar',
  '索肖':'Sochaux','敦刻尔克':'Dunkerque',
  '博塔弗戈':'Botafogo RJ','圣保罗':'Sao Paulo',
  '圣路易斯城':'St. Louis City','圣路易城':'St. Louis City','洛杉矶FC':'Los Angeles FC',
};
const LEAGUE_MAP = {
  '英格兰超级联赛':'E0','英超':'E0',
  '西班牙甲级联赛':'SP1','西甲':'SP1',
  '德国甲级联赛':'D1','德甲':'D1',
  '意大利甲级联赛':'I1','意甲':'I1',
  '法国甲级联赛':'F1','法甲':'F1',
  '荷兰甲级联赛':'N1','荷甲':'N1',
  '法国乙级联赛':'F2','法乙':'F2',
  '土耳其超级联赛':'T1','土超':'T1',
  '瑞典超级联赛':'SWE','瑞超':'SWE',
  '日本职业联赛':'JPN','J1联赛':'JPN','日职联':'JPN',
  '巴西甲级联赛':'BRA','巴甲':'BRA',
  '中国超级联赛':'CHN','中超':'CHN',
  '挪威超级联赛':'NOR','挪超':'NOR',
  '美国职业大联盟':'USA','美职联':'USA','美职':'USA',
};

function readKey() {
  if (process.env.FD_KEY && process.env.FD_KEY.trim()) return process.env.FD_KEY.trim();
  try { const k = fs.readFileSync(KEY_FILE, 'utf8').trim(); if (k) return k; } catch (e) {}
  return null;
}

function get(url, headers = {}, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, url).href;
        return resolve(get(next, headers, redirects - 1));
      }
      if (res.statusCode !== 200) {
        let body = ''; res.on('data', c => { body += c; });
        res.on('end', () => reject(new Error(`HTTP ${res.statusCode} ${url} ${body.slice(0,120)}`)));
        res.resume(); return;
      }
      let data = ''; res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- 体彩当日赛事 ----
async function getSportteryMatches(refresh) {
  const cache = path.join(DATA_DIR, 'sporttery_today.json');
  if (!refresh && fs.existsSync(cache) && (Date.now() - fs.statSync(cache).mtimeMs) < 6 * 3600 * 1000) {
    return JSON.parse(fs.readFileSync(cache, 'utf8'));
  }
  const url = 'https://webapi.sporttery.cn/gateway/jc/football/getMatchCalculatorV1.qry?poolCode=hhad,had,crs,hafu,ttg&channel=c';
  const text = await get(url, {
    'Referer': 'https://m.sporttery.cn/',
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
  });
  const j = JSON.parse(text);
  const out = [];
  for (const g of (j.value && j.value.matchInfoList) || []) {
    for (const m of g.subMatchList || []) {
      if (m.isHide) continue;
      out.push({
        id: m.matchId, numStr: m.matchNumStr,
        league: m.leagueAbbName, leagueAll: m.leagueAllName,
        home: m.homeTeamAbbName, away: m.awayTeamAbbName,
        homeAll: m.homeTeamAllName, awayAll: m.awayTeamAllName,
        matchDate: m.matchDate || null, matchTime: m.matchTime || null,
      });
    }
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(cache, JSON.stringify(out));
  return out;
}

// ---- CSV（football-data.co.uk）读取 + 排名/近况/交锋计算 ----
function parseCSV(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return [];
  const header = lines[0].split(',');
  return lines.slice(1).map(line => {
    const cells = line.split(','); const o = {};
    header.forEach((h, i) => { o[h.trim()] = (cells[i] ?? '').trim(); });
    return o;
  });
}
function csvDate(d) { // dd/mm/yyyy → yyyy-mm-dd
  const p = String(d).split('/'); return p.length === 3 ? `${p[2]}-${p[1]}-${p[0]}` : d;
}
function loadCsvMatches() {
  const all = [];
  for (const f of fs.readdirSync(DATA_DIR)) {
    const m = f.match(/^(E0|SP1|D1|I1|F1)_(\d{4})\.csv$/);
    if (!m) continue;
    const rows = parseCSV(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
    for (const r of rows) {
      const fth = parseInt(r.FTHG, 10), fta = parseInt(r.FTAG, 10);
      if (!isFinite(fth) || !isFinite(fta)) continue;
      all.push({
        league: m[1], season: m[2], date: csvDate(r.Date),
        home: r.HomeTeam, away: r.AwayTeam, fth, fta,
      });
    }
  }
  all.sort((a, b) => a.date.localeCompare(b.date));
  return all;
}
function mapName(name) {
  if (!name) return null;
  const n = name.trim();
  return ALIAS[n] || null;
}

function computeLeagueIntel(csvMatches) {
  // 按联赛分组，累计每队积分、近况
  const byLeague = {};
  for (const m of csvMatches) {
    (byLeague[m.league] = byLeague[m.league] || []).push(m);
  }
  const state = {}; // league -> team -> {pts, played, last5:[]}
  for (const lg in byLeague) {
    const teams = {};
    const ensure = t => teams[t] || (teams[t] = { pts: 0, played: 0, last5: [] });
    for (const m of byLeague[lg]) {
      const h = ensure(m.home), a = ensure(m.away);
      let ph = 0, pa = 0;
      if (m.fth > m.fta) ph = 3; else if (m.fth === m.fta) { ph = 1; pa = 1; } else pa = 3;
      h.pts += ph; a.pts += pa; h.played++; a.played++;
      const hr = ph === 3 ? 'W' : ph === 1 ? 'D' : 'L';
      const ar = pa === 3 ? 'W' : pa === 1 ? 'D' : 'L';
      h.last5.push(hr); a.last5.push(ar);
      if (h.last5.length > 5) h.last5.shift();
      if (a.last5.length > 5) a.last5.shift();
    }
    // 排名按积分（净胜球近似忽略，足够参考）
    const ranked = Object.entries(teams).sort((x, y) => y[1].pts - x[1].pts || y[1].last5.filter(r=>r==='W').length - x[1].last5.filter(r=>r==='W').length);
    const rankMap = {};
    ranked.forEach(([t], i) => { rankMap[t] = i + 1; });
    state[lg] = { teams, rankMap };
  }
  return state;
}

function lastH2H(csvMatches, teamA, teamB, n = 4) {
  const out = [];
  for (let i = csvMatches.length - 1; i >= 0 && out.length < n; i--) {
    const m = csvMatches[i];
    if ((m.home === teamA && m.away === teamB) || (m.home === teamB && m.away === teamA)) {
      out.push(`${m.date.slice(5)} ${m.home} ${m.fth}-${m.fta} ${m.away}`);
    }
  }
  return out.reverse();
}

// ---- football-data.org 场地（可选，需 key）----
async function fetchVenue(fdKey, englishName) {
  if (!fdKey) return null;
  try {
    // 搜索队伍
    const url = `https://api.football-data.org/v4/teams?name=${encodeURIComponent(englishName)}`;
    const j = JSON.parse(await get(url, { 'X-Auth-Token': fdKey }));
    const team = (j.teams || [])[0];
    return team && team.venue ? team.venue : null;
  } catch (e) { return null; }
}

// ---- 天气（open-meteo，免费无 key，按球场坐标 + 比赛日）----
// 球面距离（km），用于展示客队行程；历史检验表明它对客队表现无可观测影响，仅作参考
function haversine(a, b) {
  const R = 6371, rad = d => d * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const WEATHER_DESC = {
  0: '晴', 1: '晴间多云', 2: '多云', 3: '阴', 45: '雾', 48: '霜雾',
  51: '小毛雨', 53: '毛雨', 55: '强毛雨', 61: '小雨', 63: '中雨', 65: '大雨',
  66: '冻雨', 67: '强冻雨', 71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '强阵雨', 82: '暴雨', 85: '阵雪', 86: '强阵雪',
  95: '雷雨', 96: '雷雨伴冰雹', 99: '强雷雨伴冰雹',
};
const weatherCache = new Map();
// 与模型保持一致：只对大风（默认 >=20 m/s，8 级）折减进球预期；降水经历史检验无稳定效应，不参与
function weatherCfg() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'metrics.json'), 'utf8'));
    const c = (m.current && m.current.modelConfig) || {};
    const factor = Number(c.weatherFactor);
    const threshold = Number(c.weatherThreshold);
    return { factor: Number.isFinite(factor) && factor > 0 ? factor : 1, threshold: Number.isFinite(threshold) ? threshold : 20 };
  } catch (e) { return { factor: 1, threshold: 20 }; }
}
async function fetchWeather(venue, date) {
  if (!venue || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return null;
  const key = `${venue.lat},${venue.lon},${date}`;
  if (weatherCache.has(key)) return weatherCache.get(key);
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${venue.lat}&longitude=${venue.lon}` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max,weather_code` +
    `&timezone=Asia%2FShanghai&start_date=${date}&end_date=${date}`;
  let result = null;
  try {
    const j = JSON.parse(await get(url, { 'User-Agent': 'football-analyst/1.0' }));
    const d = j && j.daily;
    if (d && Array.isArray(d.time) && d.time.length) {
      const precip = d.precipitation_sum[0], wind = d.wind_speed_10m_max[0], code = d.weather_code[0];
      const cfg = weatherCfg();
      const windy = Number.isFinite(wind) && wind >= cfg.threshold;
      const impact = (windy && cfg.factor < 1)
        ? `8 级大风，进球预期已按 ${(cfg.factor * 100).toFixed(0)}% 折减`
        : '对进球影响可忽略';
      result = {
        date, tMax: d.temperature_2m_max[0], tMin: d.temperature_2m_min[0],
        precip, wind, code, desc: WEATHER_DESC[code] || '未知', impact,
        applied: !!(windy && cfg.factor < 1), factor: windy && cfg.factor < 1 ? cfg.factor : 1,
      };
    }
  } catch (e) { result = null; }
  weatherCache.set(key, result);
  return result;
}

// ---- 主流程 ----
async function buildIntel(refresh, fdKey) {
  const [sporttery, csvMatches] = await Promise.all([
    getSportteryMatches(refresh),
    Promise.resolve(loadCsvMatches()),
  ]);
  if (!csvMatches.length) {
    throw new Error('CSV 缓存为空，请先运行 node pipeline/backtest.js 拉取足球数据');
  }
  const leagueState = computeLeagueIntel(csvMatches);
  const matches = {};
  const teams = {};
  let mapped = 0, total = 0;

  for (const sm of sporttery) {
    total++;
    const lgCode = LEAGUE_MAP[sm.league];
    const homeEn = mapName(sm.homeAll) || mapName(sm.home);
    const awayEn = mapName(sm.awayAll) || mapName(sm.away);
    const entry = { venue: null, tripKm: null, weather: null, rank: { home: null, away: null }, form: { home: null, away: null }, h2h: null, lineup: null, injuries: null };
    // 场地与天气：按主队球场坐标查（不依赖联赛映射，覆盖五大联赛与欧战常见球队）
    const venueInfo = VENUES.lookup(sm.homeAll, sm.home);
    if (venueInfo) {
      entry.venue = `${venueInfo.stadium}（${venueInfo.city}）`;
      entry.weather = await fetchWeather(venueInfo, sm.matchDate);
      const awayVenue = VENUES.lookup(sm.awayAll, sm.away);
      if (awayVenue) entry.tripKm = Math.round(haversine(venueInfo, awayVenue));
    }
    if (lgCode && leagueState[lgCode] && homeEn && awayEn && leagueState[lgCode].teams[homeEn] && leagueState[lgCode].teams[awayEn]) {
      const st = leagueState[lgCode];
      entry.rank.home = st.rankMap[homeEn] ?? null;
      entry.rank.away = st.rankMap[awayEn] ?? null;
      entry.form.home = (st.teams[homeEn].last5 || []).slice();
      entry.form.away = (st.teams[awayEn].last5 || []).slice();
      entry.h2h = lastH2H(csvMatches.filter(m => m.league === lgCode), homeEn, awayEn);
      if (fdKey && !entry.venue) {
        const vh = await fetchVenue(fdKey, homeEn); await sleep(6500);
        const va = await fetchVenue(fdKey, awayEn); await sleep(6500);
        entry.venue = vh || va || null;
      }
      teams[sm.homeAll] = { rank: entry.rank.home, form: entry.form.home, venue: entry.venue };
      teams[sm.awayAll] = { rank: entry.rank.away, form: entry.form.away, venue: entry.venue };
      mapped++;
    }
    matches[sm.id] = entry;
  }
  return {
    updated: new Date().toISOString(),
    source: 'football-data.co.uk (rank/form/h2h) + venues/open-meteo (venue/weather)' + (fdKey ? ' + football-data.org' : ''),
    coverage: { mapped, total, rate: total ? mapped / total : 0 },
    matches, teams,
  };
}

function mockIntel() {
  return {
    updated: new Date().toISOString(),
    source: 'mock',
    matches: {
      mock_001: {
        venue: '示例球场', rank: { home: 3, away: 7 },
        form: { home: ['W', 'W', 'D', 'L', 'W'], away: ['L', 'D', 'W', 'L', 'D'] },
        h2h: ['2026-09 主队 2-1 客队', '2026-03 客队 0-0 主队'],
        lineup: null, injuries: null,
      },
      mock_002: { venue: null, rank: { home: null, away: null }, form: { home: null, away: null }, h2h: null, lineup: null, injuries: null },
    },
    teams: {},
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const refresh = argv.includes('--refresh');
  const mock = argv.includes('--mock');
  const fdKey = readKey();

  let intel;
  if (mock) {
    console.error('[intel] --mock 模式：生成结构合法的 mock 情报');
    intel = mockIntel();
  } else {
    if (!fdKey) console.error('[intel] 未检测到 football-data.org key，仅用免费 CSV 计算排名/近况/交锋（场地/阵容/伤停为 null）');
    else console.error('[intel] 检测到 key，将补充球场场地（限流 10 req/min）');
    intel = await buildIntel(refresh, fdKey);
    console.error(`[intel] 赛事映射覆盖：${intel.coverage.mapped}/${intel.coverage.total}（${(intel.coverage.rate * 100).toFixed(0)}%）；未覆盖字段为 null`);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(SITE_INTEL, JSON.stringify(intel, null, 2) + '\n');
  fs.writeFileSync(OUT_INTEL, JSON.stringify(intel, null, 2) + '\n');
  console.log(`已写入站点：${SITE_INTEL}`);
  console.log(`已写入留档：${OUT_INTEL}`);
  if (mock) {
    console.log('mock 校验：mock_001 完整；mock_002 全字段为 null（前端将显示「数据暂缺」）');
  }
}

if (require.main === module) main().catch(e => { console.error('[intel] 失败：', e.message); process.exit(1); });
module.exports = { main, buildIntel, mockIntel, mapName, ALIAS, LEAGUE_MAP };
