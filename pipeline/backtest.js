#!/usr/bin/env node
/* 绿茵智算：真实赛果回测。固定 B365 收盘赔率，按比赛日做 60/20/20 时间切分。 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

global.window = {};
require(path.join(__dirname, '..', 'js', 'data.js'));
require(path.join(__dirname, '..', 'js', 'model.js'));
const MODEL = global.window.FOOTBALL_MODEL;
const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');
const OUT_DIR = path.join(__dirname, 'out');
const SEASONS = ['2526', '2627'];
const LEAGUES = [
  { code: 'E0', name: '英超' }, { code: 'SP1', name: '西甲' },
  { code: 'D1', name: '德甲' }, { code: 'I1', name: '意甲' }, { code: 'F1', name: '法甲' },
  { code: 'N1', name: '荷甲' }, { code: 'F2', name: '法乙' }, { code: 'T1', name: '土超' },
];
// football-data.co.uk/new/{CODE}.csv — 单文件所有赛季，日历年制
const NEW_LEAGUES = [
  { code: 'JPN', name: 'J1联赛', seasons: ['2025', '2026', '2026/2027'] },
  { code: 'BRA', name: '巴甲', seasons: ['2025', '2026'] },
  { code: 'CHN', name: '中超', seasons: ['2025', '2026'] },
  { code: 'NOR', name: '挪超', seasons: ['2025', '2026'] },
  { code: 'USA', name: '美职联', seasons: ['2025', '2026'] },
  { code: 'SWE', name: '瑞典超', seasons: ['2025', '2026'] },
];
const BUCKETS = [
  { lo: 0, hi: 0.4, label: '<40%' }, { lo: 0.4, hi: 0.55, label: '40-55%' },
  { lo: 0.55, hi: 0.7, label: '55-70%' }, { lo: 0.7, hi: 1.01, label: '>70%' },
];
const REL_BINS = [
  { lo: 0.3, hi: 0.4, label: '30-40%' }, { lo: 0.4, hi: 0.5, label: '40-50%' },
  { lo: 0.5, hi: 0.6, label: '50-60%' }, { lo: 0.6, hi: 0.7, label: '60-70%' },
  { lo: 0.7, hi: 0.8, label: '70-80%' }, { lo: 0.8, hi: 1.01, label: '>80%' },
];
// 置信度分层（按模型首选方向的概率）：用于验证「高置信场次命中率更高」并选主推门槛
const CONF_STRATA = [
  { lo: 0, hi: 0.45, label: '<45%' }, { lo: 0.45, hi: 0.50, label: '45-50%' },
  { lo: 0.50, hi: 0.55, label: '50-55%' }, { lo: 0.55, hi: 0.60, label: '55-60%' },
  { lo: 0.60, hi: 0.65, label: '60-65%' }, { lo: 0.65, hi: 1.01, label: '≥65%' },
];
const CONF_THRESHOLDS = [0.50, 0.55, 0.60, 0.65, 0.70];
const SEED = [
  { league: 'F1', date: '03/01/2026', home: 'Lille', away: 'Rennes', odds: { h: 1.9, d: 3.7, a: 4.0 }, actual: { h: 0, a: 2 }, half: { h: 0, a: 0 } },
  { league: 'E0', date: '01/11/2025', home: 'Burnley', away: 'Arsenal', odds: { h: 10.0, d: 6.0, a: 1.27 }, actual: { h: 0, a: 2 }, half: { h: 0, a: 2 } },
  { league: 'SP1', date: '25/09/2025', home: 'Oviedo', away: 'Barcelona', odds: { h: 10.0, d: 5.75, a: 1.25 }, actual: { h: 1, a: 3 }, half: { h: 1, a: 0 } },
  { league: 'SP1', date: '23/05/2026', home: 'Alaves', away: 'Vallecano', odds: { h: 2.45, d: 3.4, a: 2.8 }, actual: { h: 1, a: 2 }, half: { h: 1, a: 0 } },
  { league: 'SP1', date: '15/09/2026', home: 'Alaves', away: 'Valencia', odds: { h: 1.7, d: 3.5, a: 5.5 }, actual: { h: 0, a: 1 }, half: { h: 0, a: 0 } },
  { league: 'E0', date: '13/12/2025', home: 'Arsenal', away: 'Wolves', odds: { h: 1.13, d: 8.5, a: 21.0 }, actual: { h: 2, a: 1 }, half: { h: 0, a: 0 } },
  { league: 'D1', date: '10/01/2026', home: 'Leverkusen', away: 'Stuttgart', odds: { h: 1.95, d: 4.1, a: 3.4 }, actual: { h: 1, a: 4 }, half: { h: 0, a: 4 } },
  { league: 'SP1', date: '20/09/2025', home: 'Valencia', away: 'Ath Bilbao', odds: { h: 3.0, d: 3.0, a: 2.55 }, actual: { h: 2, a: 0 }, half: { h: 0, a: 0 } },
  { league: 'F1', date: '21/02/2026', home: 'Toulouse', away: 'Paris FC', odds: { h: 1.85, d: 3.4, a: 4.5 }, actual: { h: 1, a: 1 }, half: { h: 0, a: 1 } },
  { league: 'SP1', date: '18/01/2026', home: 'Celta', away: 'Vallecano', odds: { h: 2.05, d: 3.2, a: 4.0 }, actual: { h: 3, a: 0 }, half: { h: 1, a: 0 } },
  { league: 'E0', date: '12/04/2026', home: "Nott'm Forest", away: 'Aston Villa', odds: { h: 2.63, d: 3.3, a: 2.7 }, actual: { h: 1, a: 1 }, half: { h: 1, a: 1 } },
  { league: 'F1', date: '17/05/2026', home: 'Nantes', away: 'Toulouse', odds: { h: 2.5, d: 3.5, a: 2.5 }, actual: { h: 0, a: 0 }, half: { h: 0, a: 0 } },
  { league: 'E0', date: '14/03/2026', home: 'Burnley', away: 'Bournemouth', odds: { h: 4.1, d: 3.8, a: 1.83 }, actual: { h: 0, a: 0 }, half: { h: 0, a: 0 } },
  { league: 'D1', date: '01/03/2026', home: 'Hamburg', away: 'RB Leipzig', odds: { h: 3.3, d: 3.5, a: 2.15 }, actual: { h: 1, a: 2 }, half: { h: 1, a: 1 } },
].map(r => ({ ...r, src: 'football-data.co.uk', oddsSource: 'B365 closing' }));

function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, url).href;
        return resolve(get(next, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} for ${url}`)); }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}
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
function isoDate(d) {
  const p = String(d || '').split('/');
  return p.length === 3 ? `${p[2]}-${p[1].padStart(2, '0')}-${p[0].padStart(2, '0')}` : String(d || '');
}
function normName(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
function recordId(rec) { return `${rec.league}|${isoDate(rec.date)}|${normName(rec.home)}|${normName(rec.away)}`; }
function rowToRecord(row, leagueCode, leagueMeta) {
  const isNew = leagueMeta && leagueMeta.isNew;
  const h = parseFloat(row.B365CH), d = parseFloat(row.B365CD), a = parseFloat(row.B365CA);
  const fth = parseInt(isNew ? row.HG : row.FTHG, 10);
  const fta = parseInt(isNew ? row.AG : row.FTAG, 10);
  if (![h, d, a].every(v => isFinite(v) && v > 1) || !isFinite(fth) || !isFinite(fta)) return null;
  const homeTeam = isNew ? row.Home : row.HomeTeam;
  const awayTeam = isNew ? row.Away : row.AwayTeam;
  let half = null, ou25 = null;
  if (!isNew) {
    const hth = parseInt(row.HTHG, 10), hta = parseInt(row.HTAG, 10);
    half = isFinite(hth) && isFinite(hta) ? { h: hth, a: hta } : null;
    const ouOver = parseFloat(row['B365C>2.5']), ouUnder = parseFloat(row['B365C<2.5']);
    ou25 = ouOver > 1 && ouUnder > 1 ? { over: ouOver, under: ouUnder } : null;
  }
  const rec = {
    league: leagueCode, date: row.Date, home: homeTeam, away: awayTeam,
    odds: { h, d, a }, actual: { h: fth, a: fta }, half, ou25,
    src: isNew ? 'football-data.co.uk/new' : 'football-data.co.uk',
    oddsSource: 'B365 closing',
  };
  rec.id = recordId(rec);
  return rec;
}
function prepareRecords(records) {
  const map = new Map();
  records.forEach(r => {
    const rec = { ...r, date: isoDate(r.date), id: r.id || recordId(r), src: r.src || 'football-data.co.uk', oddsSource: r.oddsSource || 'B365 closing' };
    if (rec.home && rec.away && rec.date && rec.actual && !map.has(rec.id)) map.set(rec.id, rec);
  });
  return Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}
// 只读本地已缓存 CSV（供 pipeline/upset.js 等同步步骤使用，不联网）
function loadCachedRecords() {
  const all = [];
  for (const season of SEASONS) for (const lg of LEAGUES) {
    const file = path.join(DATA_DIR, `${lg.code}_${season}.csv`);
    if (!fs.existsSync(file) || fs.statSync(file).size <= 1000) continue;
    parseCSV(fs.readFileSync(file, 'utf8')).forEach(row => { const rec = rowToRecord(row, lg.code); if (rec) all.push(rec); });
  }
  for (const lg of NEW_LEAGUES) {
    const file = path.join(DATA_DIR, `${lg.code}.csv`);
    if (!fs.existsSync(file) || fs.statSync(file).size <= 10000) continue;
    parseCSV(fs.readFileSync(file, 'utf8')).forEach(row => {
      if (!lg.seasons.includes(row.Season)) return;
      const rec = rowToRecord(row, lg.code, { isNew: true });
      if (rec) all.push(rec);
    });
  }
  return prepareRecords(all);
}
async function loadRealRecords(refresh) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const all = [];
  for (const season of SEASONS) for (const lg of LEAGUES) {
    const file = path.join(DATA_DIR, `${lg.code}_${season}.csv`);
    let text = null;
    if (!refresh && fs.existsSync(file) && fs.statSync(file).size > 1000) text = fs.readFileSync(file, 'utf8');
    else {
      const url = `https://www.football-data.co.uk/mmz4281/${season}/${lg.code}.csv`;
      try {
        text = await get(url); fs.writeFileSync(file, text);
        console.error(`  fetched ${lg.code} ${season} (${text.length} bytes)`);
      } catch (e) {
        // 网络失败回退本地缓存：保证训练集规模不被偶发 ETIMEDOUT 砍掉
        if (fs.existsSync(file) && fs.statSync(file).size > 1000) {
          text = fs.readFileSync(file, 'utf8');
          console.error(`  ! ${lg.code} ${season} 拉取失败（${e.message}），用本地缓存 (${text.length} bytes)`);
        } else {
          console.error(`  ! 跳过 ${lg.code} ${season}: ${e.message}（无本地缓存）`);
          continue;
        }
      }
    }
    parseCSV(text).forEach(row => { const rec = rowToRecord(row, lg.code); if (rec) all.push(rec); });
  }
  for (const lg of NEW_LEAGUES) {
    const file = path.join(DATA_DIR, `${lg.code}.csv`);
    let text = null;
    if (!refresh && fs.existsSync(file) && fs.statSync(file).size > 10000) text = fs.readFileSync(file, 'utf8');
    else {
      const url = `https://football-data.co.uk/new/${lg.code}.csv`;
      try {
        text = await get(url); fs.writeFileSync(file, text);
        console.error(`  fetched ${lg.code} (${lg.name}) (${text.length} bytes)`);
      } catch (e) {
        if (fs.existsSync(file) && fs.statSync(file).size > 10000) {
          text = fs.readFileSync(file, 'utf8');
          console.error(`  ! ${lg.code} 拉取失败（${e.message}），用本地缓存 (${text.length} bytes)`);
        } else {
          console.error(`  ! 跳过 ${lg.code}: ${e.message}（无本地缓存）`);
          continue;
        }
      }
    }
    let n = 0;
    parseCSV(text).forEach(row => {
      if (!lg.seasons.includes(row.Season)) return;
      const rec = rowToRecord(row, lg.code, { isNew: true });
      if (rec) { all.push(rec); n++; }
    });
    console.error(`    ${lg.code}: ${n} 场有效（Season: ${lg.seasons.join(', ')}）`);
  }
  return prepareRecords(all);
}
function splitRecords(records) {
  const all = prepareRecords(records);
  const dates = Array.from(new Set(all.map(r => r.date))).sort();
  const trainEnd = Math.max(1, Math.floor(dates.length * 0.6));
  const validEnd = Math.max(trainEnd + 1, Math.floor(dates.length * 0.8));
  const trainDates = new Set(dates.slice(0, trainEnd));
  const validDates = new Set(dates.slice(trainEnd, validEnd));
  const testDates = new Set(dates.slice(validEnd));
  const split = {
    train: all.filter(r => trainDates.has(r.date)),
    validation: all.filter(r => validDates.has(r.date)),
    test: all.filter(r => testDates.has(r.date)),
  };
  const describe = {};
  Object.keys(split).forEach(k => {
    const rows = split[k];
    describe[k] = { n: rows.length, from: rows[0] ? rows[0].date : null, to: rows.length ? rows[rows.length - 1].date : null, recordIds: rows.map(r => r.id) };
  });
  return { ...split, describe };
}
function resOf(h, a) { return h > a ? 'H' : h === a ? 'D' : 'A'; }
function resLabel(r) { return r === 'H' ? '主胜' : r === 'D' ? '平局' : '客胜'; }
function probabilityMetrics(records, cal) {
  let n = 0, hit = 0, logLoss = 0, brier = 0, absErr = 0;
  const bins = REL_BINS.map(b => ({ ...b, n: 0, predSum: 0, actualWins: 0 }));
  for (const rec of records) {
    const raw = MODEL.impliedFromOdds(rec.odds.h, rec.odds.d, rec.odds.a);
    if (!raw) continue;
    const p = MODEL.applyCalibration(raw, cal || null);
    const actual = resOf(rec.actual.h, rec.actual.a);
    const pick = Math.max(p.home, p.draw, p.away);
    const side = pick === p.home ? 'H' : pick === p.away ? 'A' : 'D';
    const win = side === actual ? 1 : 0;
    n++; hit += win; absErr += Math.abs(pick - win);
    const actualP = actual === 'H' ? p.home : actual === 'D' ? p.draw : p.away;
    logLoss += -Math.log(Math.max(1e-15, actualP));
    brier += (p.home - (actual === 'H' ? 1 : 0)) ** 2 + (p.draw - (actual === 'D' ? 1 : 0)) ** 2 + (p.away - (actual === 'A' ? 1 : 0)) ** 2;
    const b = bins.find(x => pick >= x.lo && pick < x.hi) || bins[bins.length - 1];
    b.n++; b.predSum += pick; b.actualWins += win;
  }
  const rel = bins.map(b => ({ label: b.label, n: b.n, predicted: b.n ? b.predSum / b.n : 0, actual: b.n ? b.actualWins / b.n : 0, gap: b.n ? Math.abs(b.actualWins / b.n - b.predSum / b.n) : 0 }));
  return {
    n,
    metrics: { accuracy1x2: n ? hit / n : null, logLoss: n ? logLoss / n : null, brier: n ? brier / n : null },
    reliability: { bins: rel, mae: n ? absErr / n : null, ece: n ? rel.reduce((s, b) => s + b.n / n * b.gap, 0) : null },
  };
}
function ttgProbs(arr) {
  if (!Array.isArray(arr) || arr.length < 8) return null;
  const p = [(arr[0] || 0) + (arr[1] || 0), (arr[2] || 0) + (arr[3] || 0), (arr[4] || 0) + (arr[5] || 0) + (arr[6] || 0), arr[7] || 0];
  const s = p.reduce((a, b) => a + b, 0) || 1;
  return p.map(x => x / s);
}
function ttgBucket(total) { return total <= 1 ? 0 : total <= 3 ? 1 : total <= 6 ? 2 : 3; }

function runBacktest(records, cal, modelParams = {}) {
  let n = 0, hit1x2 = 0, scoreTop1 = 0, scoreTop3 = 0, scoreTotal = 0, hfHit = 0, hfTotal = 0;
  let absErrSum = 0, logLoss = 0, brier = 0, scoreLogLoss = 0, hfLogLoss = 0;
  let ttgHit = 0, ttgTotal = 0, ttgLogLoss = 0, totalMaeSum = 0;
  const leagueStats = {}; // 按联赛聚合：1x2、Top1、Top3、scoreLL、predTotal、actualTotal
  const buckets = BUCKETS.map(b => ({ ...b, n: 0, predSum: 0, actualWins: 0 }));
  const relBins = REL_BINS.map(b => ({ ...b, n: 0, predSum: 0, actualWins: 0 }));
  const confStrata = CONF_STRATA.map(b => ({ ...b, n: 0, hit: 0, ttgN: 0, ttgHit: 0 }));
  const confThr = CONF_THRESHOLDS.map(t => ({ threshold: t, n: 0, hit: 0, ttgN: 0, ttgHit: 0 }));
  const details = [], recordIds = [];
  const rolling = new Map(); // 球队 → 最近 10 场总进球（只用当日之前的比赛，避免泄漏）
  const avgOf = arr => (arr && arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const leagueBucket = (lg) => {
    if (!leagueStats[lg]) leagueStats[lg] = { n: 0, hit1x2: 0, scoreTop1: 0, scoreTop3: 0, scoreLL: 0, predTotal: 0, actualTotal: 0 };
    return leagueStats[lg];
  };
  for (const rec of records) {
    let r;
    try {
      const totalGoals = MODEL.blendTotal({
        homeTotal: avgOf(rolling.get(rec.home)),
        awayTotal: avgOf(rolling.get(rec.away)),
      });
      // 大小球 2.5 收盘赔率 → 去水概率 → 泊松总进球期望（与历史口径按权重融合）
      let marketTotal = null;
      if (rec.ou25) {
        const io = 1 / rec.ou25.over, iu = 1 / rec.ou25.under;
        marketTotal = MODEL.totalFromOver25(io / (io + iu));
      }
      r = MODEL.predictFromOdds({
        homeName: rec.home, awayName: rec.away,
        hOdd: rec.odds.h, dOdd: rec.odds.d, aOdd: rec.odds.a,
        meta: { league: rec.league },
        calibration: cal || null, intelMissing: false, totalGoals,
        marketTotal, marketTotalWeight: modelParams.marketTotalWeight,
        rho: modelParams.rho, secondHalfShare: modelParams.secondHalfShare,
        drawRatio: modelParams.drawRatio, goalsScale: modelParams.goalsScale,
        totalWeight: modelParams.totalWeight,
        weatherScale: typeof modelParams.weatherOf === 'function' ? (modelParams.weatherOf(rec) || 1) : 1,
        perLeagueTotalScale: modelParams.perLeagueTotalScale || null,
      });
    } catch (e) { continue; }
    if (!r || !r.r1x2) continue;
    n++; if (rec.id) recordIds.push(rec.id);
    const actualR = resOf(rec.actual.h, rec.actual.a);
    const predR = r.pick1x2 === '主胜' ? 'H' : r.pick1x2 === '平局' ? 'D' : 'A';
    if (predR === actualR) hit1x2++;
    const actualP = actualR === 'H' ? r.r1x2.home : actualR === 'D' ? r.r1x2.draw : r.r1x2.away;
    logLoss += -Math.log(Math.max(1e-15, actualP));
    brier += (r.r1x2.home - (actualR === 'H' ? 1 : 0)) ** 2 + (r.r1x2.draw - (actualR === 'D' ? 1 : 0)) ** 2 + (r.r1x2.away - (actualR === 'A' ? 1 : 0)) ** 2;
    const actualScore = `${rec.actual.h}-${rec.actual.a}`;
    const topScores = r.scores.slice(0, 3).map(s => s.score);
    const scoreP = r.matrix[rec.actual.h] && r.matrix[rec.actual.h][rec.actual.a];
    scoreLogLoss += -Math.log(Math.max(1e-15, scoreP || 1e-15));
    scoreTotal++;
    if (topScores[0] === actualScore) scoreTop1++;
    if (topScores.includes(actualScore)) scoreTop3++;
    if (rec.half) {
      const actualHF = resOf(rec.half.h, rec.half.a) + actualR;
      hfTotal++; hfLogLoss += -Math.log(Math.max(1e-15, r.hfRaw[actualHF] || 1e-15));
      if (r.halfFull[0].key === actualHF) hfHit++;
    }
    // 总进球：分 0-1 / 2-3 / 4-6 / 7+ 四档评估
    const tProbs = ttgProbs(r.ttg);
    let ttgWin = null;
    if (tProbs) {
      const actualTotal = rec.actual.h + rec.actual.a;
      const bkt = ttgBucket(actualTotal);
      ttgTotal++;
      ttgLogLoss += -Math.log(Math.max(1e-15, tProbs[bkt]));
      if (tProbs.indexOf(Math.max(...tProbs)) === bkt) { ttgHit++; ttgWin = 1; } else ttgWin = 0;
      totalMaeSum += Math.abs((r.totalExpected || 0) - actualTotal);
    }
    const mkt = MODEL.impliedFromOdds(rec.odds.h, rec.odds.d, rec.odds.a);
    const fav = Math.max(mkt.home, mkt.draw, mkt.away);
    const favSide = fav === mkt.home ? 'H' : fav === mkt.away ? 'A' : 'D';
    const b = buckets.find(x => fav >= x.lo && fav < x.hi) || buckets[buckets.length - 1];
    b.n++; b.predSum += fav; if (favSide === actualR) b.actualWins++;
    const pickProb = Math.max(r.r1x2.home, r.r1x2.draw, r.r1x2.away);
    const pickWin = predR === actualR ? 1 : 0;
    const rb = relBins.find(x => pickProb >= x.lo && pickProb < x.hi) || relBins[relBins.length - 1];
    rb.n++; rb.predSum += pickProb; rb.actualWins += pickWin; absErrSum += Math.abs(pickProb - pickWin);
    // 置信度分层累计：每档的胜平负命中 / 进球 Top1 命中
    const cs = confStrata.find(x => pickProb >= x.lo && pickProb < x.hi) || confStrata[confStrata.length - 1];
    cs.n++; cs.hit += pickWin;
    if (ttgWin != null) { cs.ttgN++; cs.ttgHit += ttgWin; }
    confThr.forEach(t => {
      if (pickProb >= t.threshold) {
        t.n++; t.hit += pickWin;
        if (ttgWin != null) { t.ttgN++; t.ttgHit += ttgWin; }
      }
    });
    leagueStats[rec.league] = leagueBucket(rec.league);
    leagueStats[rec.league].n++;
    if (predR === actualR) leagueStats[rec.league].hit1x2++;
    if (topScores[0] === actualScore) leagueStats[rec.league].scoreTop1++;
    if (topScores.includes(actualScore)) leagueStats[rec.league].scoreTop3++;
    const lp = r.matrix[rec.actual.h] && r.matrix[rec.actual.h][rec.actual.a];
    leagueStats[rec.league].scoreLL += -Math.log(Math.max(1e-15, lp || 1e-15));
    leagueStats[rec.league].predTotal += r.xgH + r.xgA;
    leagueStats[rec.league].actualTotal += rec.actual.h + rec.actual.a;
    if (details.length < 50) details.push({ id: rec.id, match: `${rec.home} vs ${rec.away}`, league: rec.league, date: rec.date, odds: rec.odds, actual: rec.actual, pred1x2: r.pick1x2, confidence: +r.confidence.toFixed(4), topScore: r.scores[0].score, topHF: r.halfFull[0].label, hit1x2: predR === actualR, hitScoreTop1: topScores[0] === actualScore, hitScoreTop3: topScores.includes(actualScore) });
    // 赛后才把本场总进球并入滚动窗口，保证只用当日之前的数据
    const tot = rec.actual.h + rec.actual.a;
    [rec.home, rec.away].forEach(t => {
      const arr = rolling.get(t) || [];
      arr.push(tot);
      rolling.set(t, arr.slice(-10));
    });
  }
  const rel = relBins.map(b => ({ label: b.label, n: b.n, predicted: b.n ? b.predSum / b.n : 0, actual: b.n ? b.actualWins / b.n : 0, gap: b.n ? Math.abs(b.actualWins / b.n - b.predSum / b.n) : 0 }));
  return {
    n, recordIds,
    counts: { n1x2: n, nScore: scoreTotal, nHalfFull: hfTotal },
    metrics: {
      accuracy1x2: n ? hit1x2 / n : null,
      scoreTop1Coverage: scoreTotal ? scoreTop1 / scoreTotal : null,
      scoreTop3Coverage: scoreTotal ? scoreTop3 / scoreTotal : null,
      halfFullTop1Hit: hfTotal ? hfHit / hfTotal : null,
      ttgTop1Hit: ttgTotal ? ttgHit / ttgTotal : null,
      ttgLogLoss: ttgTotal ? ttgLogLoss / ttgTotal : null,
      totalMae: ttgTotal ? totalMaeSum / ttgTotal : null,
      logLoss: n ? logLoss / n : null, brier: n ? brier / n : null,
      scoreLogLoss: scoreTotal ? scoreLogLoss / scoreTotal : null,
      halfFullLogLoss: hfTotal ? hfLogLoss / hfTotal : null,
    },
    buckets: buckets.map(b => ({ label: b.label, n: b.n, predictedFavWin: b.n ? b.predSum / b.n : 0, actualFavWin: b.n ? b.actualWins / b.n : 0, bias: b.n ? b.actualWins / b.n - b.predSum / b.n : 0 })),
    reliability: { bins: rel, mae: n ? absErrSum / n : null, ece: n ? rel.reduce((s, b) => s + b.n / n * b.gap, 0) : null },
    // 置信度分层：按模型首选方向的概率分档，观察命中率是否随置信单调提升
    confidence: {
      strata: confStrata.map(b => ({
        label: b.label, n: b.n, share: n ? b.n / n : null,
        accuracy1x2: b.n ? b.hit / b.n : null,
        ttgTop1Hit: b.ttgN ? b.ttgHit / b.ttgN : null,
      })),
      thresholds: confThr.map(t => ({
        threshold: t.threshold, n: t.n, share: n ? t.n / n : null,
        accuracy1x2: t.n ? t.hit / t.n : null,
        ttgTop1Hit: t.ttgN ? t.ttgHit / t.ttgN : null,
      })),
    },
    leagues: Object.entries(leagueStats).map(([k, v]) => ({
      league: k, n: v.n,
      accuracy1x2: v.n ? v.hit1x2 / v.n : null,
      scoreTop1Coverage: v.n ? v.scoreTop1 / v.n : null,
      scoreTop3Coverage: v.n ? v.scoreTop3 / v.n : null,
      scoreLogLoss: v.n ? v.scoreLL / v.n : null,
      predAvgTotal: v.n ? v.predTotal / v.n : null,
      actualAvgTotal: v.n ? v.actualTotal / v.n : null,
    })).sort((a, b) => b.n - a.n),
    sample: details,
  };
}
function fmt(p) { return p == null ? '暂无' : (p * 100).toFixed(2) + '%'; }
function printTable(report, label) {
  console.log(`\n===== ${label} · n=${report.n} =====`);
  console.log(`胜平负 ${fmt(report.metrics.accuracy1x2)} | 比分 Top1 ${fmt(report.metrics.scoreTop1Coverage)} | Top3 ${fmt(report.metrics.scoreTop3Coverage)} | 半全场 ${fmt(report.metrics.halfFullTop1Hit)} | 进球 Top1 ${fmt(report.metrics.ttgTop1Hit)}`);
  console.log(`LogLoss ${report.metrics.logLoss == null ? '—' : report.metrics.logLoss.toFixed(4)} | Brier ${report.metrics.brier == null ? '—' : report.metrics.brier.toFixed(4)} | MAE ${fmt(report.reliability.mae)} | ECE ${fmt(report.reliability.ece)}`);
}
async function main() {
  const argv = process.argv.slice(2), seedMode = argv.includes('--seed'), refresh = argv.includes('--refresh'), fetchOnly = argv.includes('--fetch-only');
  const calIdx = argv.indexOf('--cal');
  const cal = calIdx >= 0 && argv[calIdx + 1] ? JSON.parse(fs.readFileSync(path.resolve(argv[calIdx + 1]), 'utf8')) : null;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const records = prepareRecords(seedMode ? SEED : await loadRealRecords(refresh));
  if (!records.length) throw new Error('无可用记录');
  const split = splitRecords(records);
  if (fetchOnly) {
    fs.writeFileSync(path.join(OUT_DIR, 'dataset_summary.json'), JSON.stringify({ n: records.length, split: split.describe, oddsSource: 'B365 closing only; incomplete rows excluded' }, null, 2));
    console.log(`[real] 已缓存 ${records.length} 条，训练/验证/测试 ${split.train.length}/${split.validation.length}/${split.test.length}`);
    return;
  }
  const raw = { validation: runBacktest(split.validation, null), test: runBacktest(split.test, null) };
  const calibrated = cal ? { validation: runBacktest(split.validation, cal), test: runBacktest(split.test, cal) } : null;
  printTable(raw.test, seedMode ? 'seed 锁箱测试 · 未校准' : '真实锁箱测试 · 未校准');
  if (calibrated) printTable(calibrated.test, '真实锁箱测试 · 已校准');
  const report = { schemaVersion: 2, generatedAt: new Date().toISOString(), mode: seedMode ? 'seed' : 'real', source: 'football-data.co.uk', oddsSource: 'B365CH/B365CD/B365CA only; no cross-book fallback', sampleSize: records.length, split: split.describe, raw, calibrated };
  fs.writeFileSync(path.join(OUT_DIR, 'backtest_report.json'), JSON.stringify(report, null, 2));
  console.log(`\n报告：${path.join(OUT_DIR, 'backtest_report.json')}`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
else module.exports = { runBacktest, probabilityMetrics, loadRealRecords, loadCachedRecords, prepareRecords, splitRecords, recordId, isoDate, normName, SEED, BUCKETS, LEAGUES, SEASONS, resOf, resLabel, CONF_STRATA, CONF_THRESHOLDS };
