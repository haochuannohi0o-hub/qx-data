/* 绿茵智算 - 读取同域赛事快照（管道生成），必要时回退直连接口
 */
window.SPORTTERY = (function () {
  const API = 'https://webapi.sporttery.cn/gateway/jc/football/getMatchCalculatorV1.qry?poolCode=hhad,had,crs,hafu,ttg&channel=c';
  const CACHE_MS = 10 * 60 * 1000; // 10 分钟缓存

  let cache = null;       // {time, matches, source}
  let loading = null;     // promise

  // 半场走势数字编码 → 文案
  const HAFU_CODE = { '1': '胜/胜', '2': '胜/平', '3': '胜/负', '4': '平/胜', '5': '平/平', '6': '平/负', '7': '负/胜', '8': '负/平', '9': '负/负' };

  function normOdds(o) {
    if (!o) return null;
    const num = v => { const n = parseFloat(v); return n && n > 1 ? n : null; };
    return { h: num(o.h), d: num(o.d), a: num(o.a) };
  }

  function normalize(raw) {
    const had = normOdds(raw.had);
    const hhad = raw.hhad ? { goalLine: raw.hhad.goalLineValue || raw.hhad.goalLine, ...normOdds(raw.hhad) } : null;
    const crs = (raw.crs && Object.keys(raw.crs).length) ? raw.crs : null;
    const hafuRaw = (raw.hafu && Object.keys(raw.hafu).length) ? raw.hafu : null;
    const hafu = hafuRaw ? Object.entries(hafuRaw).map(([k, v]) => ({ key: k, label: HAFU_CODE[k] || k, odds: parseFloat(v) })).filter(x => isFinite(x.odds)).sort((a, b) => a.odds - b.odds) : null;
    // 总进球赔率：s0..s7 对应 0..7+ 球
    const ttg = (() => {
      if (!raw.ttg || !Object.keys(raw.ttg).length) return null;
      const o = {};
      for (let i = 0; i <= 7; i++) {
        const v = parseFloat(raw.ttg['s' + i]);
        if (isFinite(v) && v > 1) o[i] = v;
      }
      return Object.keys(o).length ? o : null;
    })();
    return {
      id: raw.matchId,
      numStr: raw.matchNumStr,
      week: raw.matchWeek,
      // matchDate 才是真实开球日；businessDate 是"竞彩投放日"，凌晨场会差一天（周三005 04:00 实际是周四凌晨）
      date: raw.matchDate || raw.businessDate,
      time: raw.matchTime,
      league: raw.leagueAbbName,
      leagueAll: raw.leagueAllName,
      home: raw.homeTeamAbbName,
      away: raw.awayTeamAbbName,
      homeAll: raw.homeTeamAllName,
      awayAll: raw.awayTeamAllName,
      homeRank: raw.homeRank,
      awayRank: raw.awayRank,
      status: raw.matchStatus,
      had, hhad, crs, hafu, ttg,
    };
  }

  function parseValue(value) {
    const out = [];
    (value.matchInfoList || []).forEach(g => {
      (g.subMatchList || []).forEach(m => {
        if (m.isHide) return;
        out.push(normalize(m));
      });
    });
    out.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    return out;
  }

  // 接口失败时的兜底：用内置样本赛程生成示例数据
  function fallbackSample() {
    const M = window.FOOTBALL_MODEL;
    const D = window.FOOTBALL_DATA;
    return D.fixtures.map((f, i) => {
      const r = M.predict(f.homeTeam, f.awayTeam);
      const odd = p => (1 / p).toFixed(2);
      return {
        id: 'sample_' + f.id,
        numStr: '示例' + String(i + 1).padStart(3, '0'),
        week: '示例',
        date: f.date.slice(0, 10),
        time: f.date.slice(11, 16) + ':00',
        league: f.league,
        home: f.homeTeam.name,
        away: f.awayTeam.name,
        homeAll: f.homeTeam.name,
        awayAll: f.awayTeam.name,
        homeRank: '', awayRank: '',
        status: 'Sample',
        had: { h: +odd(r.r1x2.home), d: +odd(r.r1x2.draw), a: +odd(r.r1x2.away) },
        hhad: null, crs: null, hafu: null,
        _sample: true,
      };
    });
  }

  async function fetchSnapshot(force) {
    const stamp = force ? Date.now() : Math.floor(Date.now() / CACHE_MS);
    const res = await fetch('data/fixtures.json?t=' + stamp, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    if (!j || !Array.isArray(j.matches) || !j.matches.length) throw new Error('快照为空');
    return { matches: j.matches, source: 'snapshot', lastUpdate: j.generatedAt || '' };
  }

  // 直连官方接口（浏览器受 CORS 限制时通常不可用，手动刷新会优先尝试）
  async function fetchLive() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(API + '&_=' + Date.now(), { cache: 'no-store', signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      if (!j || !j.success || !j.value) throw new Error(j ? j.errorMessage : '空响应');
      return { matches: parseValue(j.value), source: 'live', lastUpdate: j.value.lastUpdateTime || new Date().toLocaleString('zh-CN') };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchOnce(force) {
    let snapErr = null, liveErr = null;
    if (force) {
      // 手动刷新：先要实时，再退回最新快照
      try { return await fetchLive(); } catch (e) { liveErr = e; }
      try { return await fetchSnapshot(true); } catch (e) { snapErr = e; }
    } else {
      try { return await fetchSnapshot(false); } catch (e) { snapErr = e; }
      try { return await fetchLive(); } catch (e) { liveErr = e; }
    }
    const msg = snapErr ? '赛事快照为空，且直连接口失败' : String((liveErr && liveErr.message) || liveErr || '赛事数据加载失败');
    return { matches: fallbackSample(), source: 'sample', lastUpdate: new Date().toLocaleString('zh-CN'), error: msg };
  }

  function load(force) {
    if (!force && cache && (Date.now() - cache.time) < CACHE_MS) return Promise.resolve(cache);
    if (loading) return loading;
    loading = fetchOnce(force).then(r => { cache = { time: Date.now(), ...r }; loading = null; return cache; })
      .catch(e => { loading = null; throw e; });
    return loading;
  }

  function getMatches() { return cache ? cache.matches : []; }
  function getCache() { return cache; }

  return { load, getMatches, getCache, parseValue, normalize };
})();
