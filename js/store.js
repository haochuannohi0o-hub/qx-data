/* 绿茵智算 - 静态数据加载层
 * 加载同域 data/calibration.json 与 data/intel.json（由本地管道每日生成）。
 * 全部缺失时降级为空对象，不抛错，站点保持基础推演可用。
 */
window.STORE = (function () {
  let calibration = null;   // null = 未加载；{} = 已加载但无校准
  let intel = null;         // null = 未加载；{} = 已加载但无情报
  let metrics = null;
  let results = null;
  let track = null;
  let upset = null;
  let ucl = null;
  let live = null;          // 实时比分快照
  let injuryAdj = null;     // 伤停修正（data/injury-adjust.json）
  let adjIndex = null;
  let lastUpdate = null;
  let readyPromise = null;

  async function safeFetch(path) {
    try {
      const res = await fetch(path, { cache: 'no-store' });
      if (!res.ok) return null;
      return await res.json();
    } catch (e) {
      return null;
    }
  }

  function load(force = false) {
    if (force) readyPromise = null;
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
      const [cal, intelData, metricsData, resultsData, trackData, upsetData, uclData, liveData, adjData] = await Promise.all([
        safeFetch('data/calibration.json'), safeFetch('data/intel.json'),
        safeFetch('data/metrics.json'), safeFetch('data/results.json'),
        safeFetch('data/track.json'), safeFetch('data/upset.json'), safeFetch('data/ucl_history.json'),
        safeFetch('data/live.json'), safeFetch('data/injury-adjust.json'),
      ]);
      calibration = cal || {};
      intel = intelData || {};
      metrics = metricsData || {};
      results = resultsData || {};
      track = trackData || {};
      upset = upsetData || {};
      ucl = uclData || {};
      live = liveData || null;
      injuryAdj = adjData || {};
      adjIndex = null;
      lastUpdate = (metricsData && metricsData.generatedAt) || (cal && cal.updated) || (intelData && intelData.updated) || null;
      return { calibration, intel, metrics, results, track, upset, ucl, live };
    })();
    return readyPromise;
  }

  function getCalibration() { return calibration || null; }
  function getIntelRaw() { return intel || {}; }
  function getMetrics() { return metrics || {}; }
  function getResults() { return results || {}; }
  function getTrack() { return track || {}; }
  function getUpset() { return upset || {}; }
  function getUclHistory() { return ucl || {}; }
  function getLive() { return live; }
  async function refreshLive() {
    const res = await safeFetch('data/live.json?t=' + Date.now());
    // 失败时保留上一次数据，避免网络抖动把直播页刷空
    if (!res) throw new Error('无法获取 data/live.json');
    live = res;
    return live;
  }

  // ---------- 伤停修正 ----------
  // injury-adjust.json 按「场次编号 + 日期队名」双索引；日期在快照里是 YYYY-MM-DD，
  // 修正表里是 MM-DD，统一取后 5 位比对。
  function buildAdjIndex() {
    const map = new Map();
    const rows = (injuryAdj && injuryAdj.matches) || [];
    for (const a of rows) {
      if (!a) continue;
      if (a.fid) map.set('id:' + String(a.fid).replace(/^L/, ''), a);
      map.set('nm:' + a.date + '|' + a.home + '|' + a.away, a);
    }
    return map;
  }

  function getInjuryAdj(match) {
    if (!match || !injuryAdj) return null;
    if (!adjIndex) adjIndex = buildAdjIndex();
    const id = String(match.id || '').replace(/^L/, '');
    if (id) {
      const byId = adjIndex.get('id:' + id);
      if (byId) return byId;
    }
    const d = String(match.date || '').slice(-5);
    return adjIndex.get('nm:' + d + '|' + match.home + '|' + match.away) || null;
  }

  function getInjuryAdjMeta() {
    return injuryAdj ? { generatedAt: injuryAdj.generatedAt || null, count: injuryAdj.count || 0 } : null;
  }

  // 取某场比赛的情报：优先 matchId，缺失则合并主客队的 team 级情报
  function getIntel(match) {
    const all = intel || {};
    if (!match) return null;
    const byId = all.matches ? all.matches[match.id] : all[match.id];
    const entry = byId ? JSON.parse(JSON.stringify(byId)) : {};
    // team 级兜底
    const teams = all.teams || {};
    const homeT = teams[match.home] || teams[match.homeAll] || {};
    const awayT = teams[match.away] || teams[match.awayAll] || {};
    if (!entry.rank) entry.rank = {};
    if (entry.rank.home == null && homeT.rank != null) entry.rank.home = homeT.rank;
    if (entry.rank.away == null && awayT.rank != null) entry.rank.away = awayT.rank;
    if (!entry.form) entry.form = {};
    if (!entry.form.home && homeT.form) entry.form.home = homeT.form;
    if (!entry.form.away && awayT.form) entry.form.away = awayT.form;
    if (!entry.venue) entry.venue = homeT.venue || null;
    // 字段显式化：缺失的给 null，便于前端标「数据暂缺」
    ['venue', 'h2h', 'lineup', 'injuries'].forEach(k => { if (entry[k] === undefined) entry[k] = null; });
    if (!entry.rank) entry.rank = { home: null, away: null };
    if (!entry.form) entry.form = { home: null, away: null };
    return entry;
  }

  // 情报是否完整（用于决定是否下调信心档位）
  function intelComplete(entry) {
    if (!entry) return false;
    const hasForm = (entry.form && entry.form.home && entry.form.home.length) ||
                    (entry.form && entry.form.away && entry.form.away.length);
    const hasRank = entry.rank && (entry.rank.home != null || entry.rank.away != null);
    return hasForm || hasRank;
  }

  return { load, getCalibration, getIntelRaw, getIntel, getMetrics, getResults, getTrack, getUpset, getUclHistory, getLive, getInjuryAdj, getInjuryAdjMeta, refreshLive, intelComplete, get lastUpdate() { return lastUpdate; } };
})();
