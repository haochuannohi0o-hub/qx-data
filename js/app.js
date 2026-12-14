/* 绿茵智算 - 界面渲染与交互（娱乐向赛事推演） */
(function () {
  const MODEL = window.FOOTBALL_MODEL;
  const AI = window.FOOTBALL_AI;
  const SP = window.SPORTTERY;

  const app = document.getElementById('app');
  const filtersEl = document.getElementById('filters');
  const state = { view: 'spf', filters: { league: '', q: '' }, resultCache: {} };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function pct(p) { return MODEL.pct(p); }
  // 总进球 Top2：卡片上的主推论。比分单点概率普遍不到 12%，退到参考位
  function goalTop2(ttg) {
    if (!Array.isArray(ttg) || !ttg.length) return [];
    return ttg
      .map((p, i) => ({ n: Math.min(i, 7), p }))
      .sort((a, b) => b.p - a.p)
      .slice(0, 2);
  }

  // 取某场比赛的 AI 推演结果（带缓存）
  function getResult(m) {
    if (state.resultCache[m.id]) return state.resultCache[m.id];
    const STORE = window.STORE;
    const intel = STORE ? STORE.getIntel(m) : null;
    const intelMissing = !(STORE && STORE.intelComplete(intel));
    const modelConfig = window.HISTORY ? HISTORY.modelConfig() : {};
    if (m.pred) {
      const r = Object.assign({}, m.pred);
      r._intel = intel;
      r._intelMissing = intelMissing;
      r.modelRelease = r.modelRelease || (window.HISTORY ? HISTORY.releaseId() : 'legacy-unversioned');
      applyInjuryAdjust(r, m);
      state.resultCache[m.id] = r;
      return r;
    }
    // 天气只调进球量：当日预报风速达到阈值时，把总进球预期乘大风系数（默认不生效）
    const wx = intel && intel.weather;
    const wf = Number(modelConfig.weatherFactor);
    const wth = Number(modelConfig.weatherThreshold) || 20;
    const weatherScale = (wx && Number(wx.wind) >= wth && wf > 0 && wf < 1) ? wf : 1;
    // 总进球赔率 → 去水后的总进球期望，用于大小球校准
    let marketTotal = null;
    if (m.ttg) {
      const ps = Object.keys(m.ttg).map(k => ({ k: Number(k), p: 1 / m.ttg[k] })).filter(x => x.p > 0);
      if (ps.length >= 6) {
        const sum = ps.reduce((a, x) => a + x.p, 0);
        const over = ps.filter(x => x.k >= 3).reduce((a, x) => a + x.p, 0) / sum;
        marketTotal = MODEL.totalFromOver25(over);
      }
    }
    const r = MODEL.predictFromOdds({
      homeName: m.homeAll || m.home, awayName: m.awayAll || m.away,
      hOdd: m.had && m.had.h, dOdd: m.had && m.had.d, aOdd: m.had && m.had.a,
      hcGoalLine: m.hhad && m.hhad.goalLine,
      hcH: m.hhad && m.hhad.h, hcD: m.hhad && m.hhad.d, hcA: m.hhad && m.hhad.a,
      meta: { league: m.league, date: m.date, time: m.time },
      intelMissing, rho: modelConfig.rho, secondHalfShare: modelConfig.secondHalfShare,
      goalsScale: modelConfig.goalsScale,
      totalWeight: modelConfig.totalWeight,
      marketTotal, marketTotalWeight: modelConfig.marketTotalWeight,
      drawRatio: modelConfig.drawRatio,
      weatherScale,
    });
    r.modelRelease = window.HISTORY ? HISTORY.releaseId() : 'legacy-unversioned';
    r._intel = intel;
    r._intelMissing = intelMissing;
    applyInjuryAdjust(r, m);
    state.resultCache[m.id] = r;
    return r;
  }

  // ---------- 伤停修正 ----------
  // 后台按缺阵名单把 xG 调整后重算了泊松矩阵，这里只做覆盖：原始值留在 rawR1x2 / rawXg
  function applyInjuryAdjust(r, m) {
    const STORE = window.STORE;
    const a = STORE && STORE.getInjuryAdj ? STORE.getInjuryAdj(m) : null;
    if (!a || !r || !r.r1x2 || !a.probAdj) return r;
    r.rawR1x2 = { home: r.r1x2.home, draw: r.r1x2.draw, away: r.r1x2.away };
    r.rawXg = { h: r.xgH, a: r.xgA };
    r.r1x2 = { home: a.probAdj.home, draw: a.probAdj.draw, away: a.probAdj.away };
    if (a.pickAdj) r.pick1x2 = a.pickAdj;
    if (a.confAdj) r.confidence = a.confAdj;
    if (a.xgAdj) { r.xgH = a.xgAdj.h; r.xgA = a.xgAdj.a; }
    if (a.totalAdj != null) r.totalExpected = a.totalAdj;
    if (Array.isArray(a.ttgAdj) && a.ttgAdj.length) r.ttg = a.ttgAdj;
    if (Array.isArray(a.scoresAdj) && a.scoresAdj.length) {
      r.scores = a.scoresAdj.map(s => ({ score: s.score, p: s.p }));
    }
    if (Array.isArray(a.halfFullAdj) && a.halfFullAdj.length) {
      r.halfFull = a.halfFullAdj.map(h => ({ label: h.label, p: h.p }));
    }
    // 首选卡片跟着重算，避免标题写着旧比分/旧倾向
    if (r.topPick) {
      const top = (r.scores && r.scores[0]) || null;
      const hf = (r.halfFull && r.halfFull[0]) || null;
      r.topPick = Object.assign({}, r.topPick, {
        pick1x2: r.pick1x2,
        confidence: r.confidence,
        topScore: top ? top.score : r.topPick.topScore,
        topScoreP: top ? top.p : r.topPick.topScoreP,
        topHalfFull: hf ? hf.label : r.topPick.topHalfFull,
        tier: r.confidence >= 0.55 ? '高' : r.confidence >= 0.40 ? '中' : '低',
      });
    }
    r.injuryAdj = a;
    return r;
  }

  // ---------- 爆冷 ----------
  // 口径：热门 = 主客队中隐含胜率更高的一方；爆冷 = 冷门方直接取胜（平局不计）。
  function upsetInfo(m, r) {
    const U = (window.STORE && STORE.getUpset) ? STORE.getUpset() : null;
    if (!U || !U.overview || !r || !r.r1x2) return null;
    const r1x2 = r.r1x2;
    const favHome = r1x2.home >= r1x2.away;
    const favSide = favHome ? 'home' : 'away';
    const dogSide = favHome ? 'away' : 'home';
    const pDog = Math.max(0, Math.min(1, r1x2[dogSide] || 0));
    const pFav = r1x2[favSide] || 0;
    // 历史校准只有在验证集与锁箱同时改善时才会启用；否则保持市场基线。
    const cal = U.calibration || { type: 'none' };
    let pAdj = pDog;
    if (cal.type === 'global') pAdj = pDog * cal.factor;
    else if (cal.type === 'bins' && Array.isArray(cal.bins)) {
      const b = cal.bins.find(x => x.p != null && pDog >= x.lo && pDog < x.hi);
      if (b) pAdj = b.p;
    } else if (cal.type === 'league' && cal.factors) {
      const code = (U.leagueMap || {})[m.league];
      if (code && cal.factors[code]) pAdj = pDog * cal.factors[code];
    }
    pAdj = Math.max(0.01, Math.min(0.7, pAdj));
    const tier = pAdj >= 0.32 ? '高' : pAdj >= 0.24 ? '中' : '低';
    const dogName = dogSide === 'home' ? (m.homeAll || m.home) : (m.awayAll || m.away);
    const favName = favSide === 'home' ? (m.homeAll || m.home) : (m.awayAll || m.away);
    const leagueStat = (U.byLeague || []).find(x => x.league === m.league) || null;
    const fairFav = pFav > 0 ? 1 / pFav : 0;
    const priceStat = (U.byPrice || []).find(x => fairFav >= x.lo && fairFav < x.hi) || null;
    const aliases = U.aliases || {};
    const dogEn = aliases[dogName] || aliases[dogSide === 'home' ? m.home : m.away] || dogName;
    const teamStat = (U.teams || []).find(t => t.name === dogEn) || null;
    return {
      pDog, pAdj, tier, pFav, fairFav, favSide, dogSide, favName, dogName,
      direction: dogSide === 'home' ? '主胜冷' : '客胜冷',
      leagueStat, priceStat, teamStat,
      calibrated: cal.type !== 'none',
      validation: U.validation || null,
      U,
    };
  }

  function upsetStatText(s) {
    if (!s) return '<span class="missing">无历史样本</span>';
    return `${s.n} 场 · 爆冷 ${pct(s.rate)}% <span class="muted">（市场隐含 ${pct(s.implied)}%，偏差 ${(s.delta * 100).toFixed(1)}pp）</span>`;
  }

  function upsetBlock(m, u) {
    if (!u) return '';
    return `<div class="upset-cell">
      <div class="up-main"><span class="lb lb-upset">爆冷</span> <b>${pct(u.pAdj)}%</b> <span class="up-tier ${esc(u.tier)}">${esc(u.tier)}</span></div>
      <div class="up-sub">方向 <b>${esc(u.direction)}</b> · 冷门方 <b>${esc(u.dogName)}</b> · 热门 <b>${esc(u.favName)}</b> ${pct(u.pFav)}%</div>
      <div class="up-sub muted">${u.leagueStat ? `${esc(u.leagueStat.league)}历史 ${pct(u.leagueStat.rate)}%（${u.leagueStat.n} 场）` : '该赛事无历史样本，按市场概率'}</div>
    </div>`;
  }

  function renderUpset() {
    const U = (window.STORE && STORE.getUpset) ? STORE.getUpset() : null;
    const list = filtered().filter(m => m.pred || m.had);
    if (!U || !U.overview) { app.innerHTML = '<div class="empty">爆冷历史库尚未生成（等待每日管道产出 data/upset.json）</div>'; return; }
    const ov = U.overview, v = U.validation || {};
    const groups = groupByDate(list);
    let html = `<div class="upset-intro">
      <div class="ui-title">爆冷雷达 <span class="muted">历史库 ${ov.n} 场 · ${esc(U.coverage.from)} 至 ${esc(U.coverage.to)}</span></div>
      <div class="ui-stats">
        <span class="ui-chip">历史爆冷 <b>${pct(ov.rate)}%</b>（${ov.upsets} 场）</span>
        <span class="ui-chip">市场隐含 <b>${pct(ov.implied)}%</b></span>
        <span class="ui-chip ${ov.delta < 0 ? 'neg' : ''}">偏差 <b>${(ov.delta * 100).toFixed(1)}pp</b></span>
        <span class="ui-chip">${v.status === 'market-baseline' ? '时间外检验：无稳定增量 · 按市场基线' : '时间外检验：已启用历史校准'}</span>
        <button class="ui-history-btn" type="button" data-upset-history>历史爆冷全库（${ov.upsets}）</button>
      </div>
      <div class="ui-note">口径：热门 = 主客队中隐含胜率更高的一方；爆冷 = 冷门方直接取胜，平局不计。历史库仅覆盖五大联赛，欧冠/亚冠等赛事直接采用市场概率并标注无历史样本。</div>
    </div>`;
    if (!groups.length) { html += '<div class="empty">暂无匹配赛事</div>'; app.innerHTML = html; bindUpsetEvents(); return; }
    html += '<div class="table-wrap">';
    groups.forEach(g => {
      html += `<div class="date-group" data-date="${esc(g.date)}">
        <div class="date-head" data-toggle-date="${esc(g.date)}">
          <span class="toggle-arrow">▼</span>
          <span class="dh-title">${esc(g.week)} ${esc(g.date)}</span>
          <span class="dh-count">共 ${g.matches.length} 场</span>
        </div>
        <div class="table-scroll"><table class="odds-table">
          <thead><tr><th>赛事</th><th>球队</th><th>爆冷预测</th></tr></thead><tbody>`;
      g.matches.forEach(m => {
        const r = getResult(m);
        const u = upsetInfo(m, r);
        html += `<tr data-id="${m.id}">
          <td class="col-info">${esc(m.league)}<span class="lg">${esc((m.time || '').slice(0, 5))} 开赛</span></td>
          <td class="col-team">
            <span class="home">${esc(m.home)}</span> <span class="rank">${esc(m.homeRank || '')}</span>
            <span class="vs">VS</span>
            <span class="away">${esc(m.away)}</span> <span class="rank">${esc(m.awayRank || '')}</span>
          </td>
          <td>${u ? upsetBlock(m, u) : '<span class="muted">爆冷数据未就绪</span>'}</td>
        </tr>`;
      });
      html += '</tbody></table></div></div>';
    });
    html += '</div>';
    app.innerHTML = html;
    bindUpsetEvents();
  }

  function bindUpsetEvents() {
    app.querySelectorAll('.date-head').forEach(h => h.addEventListener('click', () => h.parentElement.classList.toggle('collapsed')));
    app.querySelectorAll('[data-upset-history]').forEach(b => b.addEventListener('click', openUpsetHistory));
    app.querySelectorAll('.odds-table tbody tr').forEach(tr => {
      const id = tr.getAttribute('data-id');
      const m = SP.getMatches().find(x => String(x.id) === id);
      if (m) tr.addEventListener('click', () => openUpsetDetail(m));
    });
  }

  function openUpsetDetail(m) {
    const r = getResult(m);
    const u = upsetInfo(m, r);
    if (!u) { openModal(m); return; }
    const bar = `<div class="prob-bar">
      <span class="pb-home" style="width:${(r.r1x2.home * 100).toFixed(1)}%"></span>
      <span class="pb-draw" style="width:${(r.r1x2.draw * 100).toFixed(1)}%"></span>
      <span class="pb-away" style="width:${(r.r1x2.away * 100).toFixed(1)}%"></span>
    </div>
    <div class="prob-legend">
      <span class="ph">主胜 <b>${pct(r.r1x2.home)}%</b></span>
      <span class="pd">平局 <b>${pct(r.r1x2.draw)}%</b></span>
      <span class="pa">客胜 <b>${pct(r.r1x2.away)}%</b></span>
    </div>`;
    const examples = (u.leagueStat && u.leagueStat.examples) || [];
    const exHtml = examples.length ? `<div class="panel"><h3>同联赛近期爆冷样例</h3><div class="up-hist">${examples.map(e => `<div class="up-hist-row"><span class="d">${esc(e.date)}</span><span class="up-hist-main">${esc(e.home)} <b>${esc(e.score)}</b> ${esc(e.away)}</span><span class="up-hist-meta">热门 ${esc(e.favName)} 未胜 · ${esc(e.direction)} · 赛前冷门 ${pct(e.pDog)}%</span></div>`).join('')}</div></div>` : '';
    const body = `<div class="detail-head">
      <div class="detail-teams">
        <div class="detail-team"><div class="dn">${esc(m.home)}</div><div class="dl">主队${u.dogSide === 'home' ? ' · 冷门方' : ' · 热门方'}</div></div>
        <div class="detail-meta">${esc(m.league)}<br>${esc(m.date)} ${esc((m.time || '').slice(0, 5))}</div>
        <div class="detail-team"><div class="dn">${esc(m.away)}</div><div class="dl">客队${u.dogSide === 'away' ? ' · 冷门方' : ' · 热门方'}</div></div>
      </div>
      <div class="pick-badge">爆冷 ${pct(u.pAdj)}% · ${esc(u.direction)}</div>
    </div>
    <div class="upset-hero">
      <div class="uh-top">
        <div>
          <div class="uh-prob">${pct(u.pAdj)}%</div>
          <div class="uh-sub">冷门方 <b>${esc(u.dogName)}</b> 直接取胜的概率 · 方向 <b>${esc(u.direction)}</b> · 爆冷指数 ${esc(u.tier)}</div>
        </div>
        <div class="uh-dir">热门 <b>${esc(u.favName)}</b> ${pct(u.pFav)}%</div>
      </div>
      <div class="uh-grid">
        <div class="uh-item"><div class="uh-k">联赛历史</div><div class="uh-v">${upsetStatText(u.leagueStat)}</div></div>
        <div class="uh-item"><div class="uh-k">热门价位段</div><div class="uh-v">${u.priceStat ? `${esc(u.priceStat.label)} · ${upsetStatText(u.priceStat)}` : '<span class="missing">无样本</span>'}</div></div>
        <div class="uh-item"><div class="uh-k">冷门方历史（作为冷门）</div><div class="uh-v">${u.teamStat ? `${u.teamStat.n} 场 · 爆冷 ${pct(u.teamStat.rate)}% <span class="muted">（隐含 ${pct(u.teamStat.implied)}%，偏差 ${(u.teamStat.delta * 100).toFixed(1)}pp）</span>` : '<span class="missing">无足够历史样本</span>'}</div></div>
      </div>
      <div class="uh-note">概率说明：${u.calibrated ? '已套用通过时间外检验的爆冷专项校准。' : '爆冷专项校准未能在验证集与锁箱同时改善，因此直接使用模型胜平负概率（基础为去水后的市场隐含概率，1X2 校准另行通过验证）。'}${u.teamStat ? ' 球队样本量有限，仅作参考，不进入概率计算。' : ''}</div>
    </div>
    <div class="panel"><h3><span class="lb lb-pick">胜平负</span> 概率分布</h3>${bar}</div>
    ${exHtml}
    <div class="panel"><h3>校验依据</h3><ul class="reason">
      <li>爆冷定义：市场热门方未取胜且冷门方直接赢球；平局不计入爆冷。</li>
      <li>历史库：${u.U.overview.n} 场五大联赛（${esc(u.U.coverage.from)} 至 ${esc(u.U.coverage.to)}），共 ${u.U.overview.upsets} 场爆冷，实际 ${pct(u.U.overview.rate)}% vs 市场隐含 ${pct(u.U.overview.implied)}%。</li>
      <li>时间外检验：训练 ${u.U.validation.split.train} / 验证 ${u.U.validation.split.validation} / 锁箱 ${u.U.validation.split.test}；${esc(u.U.validation.conclusion)}</li>
      <li>历史库仅覆盖五大联赛；其他赛事无样本时直接展示市场概率，不做跨联赛外推。</li>
    </ul></div>`;
    document.getElementById('modal-title').textContent = `爆冷分析 · ${m.league}`;
    document.getElementById('modal-body').innerHTML = body;
    document.getElementById('modal').classList.remove('hidden');
  }

  function openUpsetHistory() {
    const U = STORE.getUpset ? STORE.getUpset() : null;
    if (!U || !Array.isArray(U.upsets)) return;
    const lgRows = (U.byLeague || []).map(L => `<span class="ui-chip">${esc(L.league)} <b>${pct(L.rate)}%</b> <i>${L.upsets}/${L.n}</i></span>`).join('');
    const priceRows = (U.byPrice || []).filter(x => x.n).map(x => `<span class="ui-chip">${esc(x.label)} <b>${pct(x.rate)}%</b> <i>${x.upsets}/${x.n}</i></span>`).join('');
    const list = U.upsets.map(x => `<div class="up-hist-row">
      <span class="d">${esc(x.date)}</span>
      <span class="lg">${esc(x.league)}</span>
      <span class="up-hist-main">${esc(x.home)} <b>${esc(x.score)}</b> ${esc(x.away)}</span>
      <span class="up-hist-meta">热门 ${esc(x.favName)} 未胜 · ${esc(x.direction)} · 赛前冷门 ${pct(x.pDog)}%</span>
    </div>`).join('');
    const body = `<div class="upset-intro">
      <div class="ui-title">历史爆冷全库 <span class="muted">${U.overview.upsets} 场 · ${esc(U.coverage.from)} 至 ${esc(U.coverage.to)}</span></div>
      <div class="ui-stats">${lgRows}</div>
      <div class="ui-stats">${priceRows}</div>
      <div class="ui-note">按比赛日倒序。统计口径与「爆冷」页一致；球队名称沿用数据源英文名，便于追溯原始 CSV。</div>
    </div><div class="up-hist">${list}</div>`;
    document.getElementById('modal-title').textContent = '历史爆冷全库';
    document.getElementById('modal-body').innerHTML = body;
    document.getElementById('modal').classList.remove('hidden');
  }

  // ---------- 欧冠历史大球库 ----------
  function uclTeamRows(teams, low) {
    return teams.map(t => `<div class="ucl-team-row${low ? ' low' : ''}">
      <span class="utr-name">${esc(t.zh || t.name)}<i>${esc(t.name)}</i></span>
      <span class="utr-bar"><span style="width:${(t.over25 * 100).toFixed(1)}%"></span></span>
      <b>${pct(t.over25)}%</b>
      <span class="utr-meta">${t.n} 场 · 场均 ${t.avgTotal.toFixed(2)} 球 · 大3.5 ${pct(t.over35)}%</span>
    </div>`).join('');
  }

  // ---------- 实时比分页 ----------
  let livePollTimer = null;
  const LIVE_POLL_MS = 15000;
  const liveState = { tab: 'board', league: 'all', dateFrom: '', dateTo: '', preset: '1', refreshing: false, refreshMsg: '' };
  function shiftIso(iso, n) {
    const d = new Date((iso || new Date().toISOString().slice(0, 10)) + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function startLivePolling() {
    stopLivePolling();
    livePollTimer = setInterval(async () => {
      try { await STORE.refreshLive(); if (state.view === 'live') renderLive(); } catch (e) {}
    }, LIVE_POLL_MS);
  }
  function stopLivePolling() {
    if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; }
  }
  function renderLive() {
    const L = STORE.getLive();
    const a = app;
    if (!L) { a.innerHTML = '<div class="empty">实时数据尚未生成</div>'; return; }
    const updateAt = new Date(L.generatedAt || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
    const ageMin = Math.max(0, (Date.now() - Date.parse(L.generatedAt || 0)) / 60000);
    const expired = ageMin > 180;
    const staleNote = expired
      ? `⚠ 数据已过期：最后一次更新是 ${new Date(L.generatedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}（本机休眠或抓取任务停摆），下面是当时的快照`
      : ageMin > 10 ? `⚠ 服务端数据已 ${Math.floor(ageMin)} 分钟未更新，自动刷新可能未生效，可点「手动刷新」重新拉取` : '';
    const tabs = `
      <div class="live-itabs">
        <button class="live-itab${liveState.tab === 'board' ? ' on' : ''}" data-ltab="board">⚡ 实时比分 · ${(L.inplayCount || 0) + (L.upcomingCount || 0)}</button>
        <button class="live-itab${liveState.tab === 'history' ? ' on' : ''}" data-ltab="history">📜 历史比分 · ${L.historyCount || 0}</button>
        <button class="live-refresh" data-lrefresh${liveState.refreshing ? ' disabled' : ''}>${liveState.refreshing ? '刷新中…' : '🔄 手动刷新'}</button>
      </div>
      ${staleNote ? `<div class="live-stale${expired ? ' hard' : ''}">${staleNote}</div>` : ''}
      ${liveState.refreshMsg ? `<div class="live-err">${esc(liveState.refreshMsg)}</div>` : ''}`;
    if (liveState.tab === 'board') {
      if (!L.matches || !L.matches.length) { a.innerHTML = tabs + '<div class="empty">暂无赛程</div>'; bindLiveControls(); return; }
      a.innerHTML = `${tabs}
        <div class="live-header"><div class="live-meta">
          <span class="lb ${expired ? '' : 'lb-live'}">${expired ? '· 快照 ·' : '· LIVE ·'}</span>
          进行中 <b>${L.inplayCount}</b> · 已完场 <b>${L.finishedCount}</b> · 未开赛 <b>${L.upcomingCount}</b>
          <span class="live-upd">数据 ${updateAt}${ageMin >= 1 ? `（${Math.floor(ageMin)} 分钟前）` : ''} · 每 ${LIVE_POLL_MS / 1000}s 自动拉取</span>
        </div></div>
        <div class="live-grid${expired ? ' is-stale' : ''}">${L.matches.map(renderLiveCard).join('')}</div>`;
    } else {
      renderLiveHistory(L, tabs, updateAt);
    }
    bindLiveControls();
  }
  function bindLiveControls() {
    const a = app;
    a.querySelectorAll('[data-ltab]').forEach(b => b.addEventListener('click', () => { liveState.tab = b.dataset.ltab; liveState.refreshMsg = ''; renderLive(); }));
    a.querySelectorAll('[data-lpreset]').forEach(b => b.addEventListener('click', () => {
      liveState.preset = b.dataset.lpreset;
      const n = Number(b.dataset.lpreset);
      liveState.dateTo = shiftIso('', 0);
      liveState.dateFrom = shiftIso('', -(n - 1));
      renderLive();
    }));
    const lgSel = a.querySelector('[data-lleague]'); if (lgSel) lgSel.addEventListener('change', () => { liveState.league = lgSel.value; renderLive(); });
    const df = a.querySelector('[data-lfrom]'); if (df) df.addEventListener('change', () => { liveState.dateFrom = df.value; liveState.preset = ''; renderLive(); });
    const dt = a.querySelector('[data-lto]'); if (dt) dt.addEventListener('change', () => { liveState.dateTo = dt.value; liveState.preset = ''; renderLive(); });
    // 手动刷新：重新拉 data/live.json，并检查服务端数据是否仍在更新
    const rb = a.querySelector('[data-lrefresh]');
    if (rb && !liveState.refreshing) rb.addEventListener('click', async () => {
      liveState.refreshing = true;
      liveState.refreshMsg = '';
      renderLive();
      try {
        const before = JSON.stringify((STORE.getLive() || {}).matches || []);
        await STORE.refreshLive();
        const L2 = STORE.getLive();
        const at = L2 && L2.generatedAt ? Date.parse(L2.generatedAt) : 0;
        const lag = at ? (Date.now() - at) / 60000 : 999;
        const srvTime = at ? new Date(at).toLocaleTimeString('zh-CN', { hour12: false }) : '--:--:--';
        const changed = before !== JSON.stringify((L2 || {}).matches || []);
        liveState.refreshMsg = lag > 10
          ? `已重新拉取，但服务端数据仍是 ${Math.floor(lag)} 分钟前的（本地抓取/发布任务可能未运行）`
          : `已刷新 · 服务端数据 ${srvTime}${changed ? ' · 比分有更新' : ' · 比分无变化'}`;
      } catch (e) {
        liveState.refreshMsg = '刷新失败：' + (e && e.message ? e.message : '网络异常，请稍后重试');
      }
      liveState.refreshing = false;
      renderLive();
    });
  }
  function renderLiveHistory(L, tabs, updateAt) {
    const a = app;
    const leagues = L.leagues || [];
    let list = (L.history || []).slice();
    if (liveState.league !== 'all') list = list.filter(m => m.league === liveState.league);
    if (liveState.dateFrom) list = list.filter(m => m.date >= liveState.dateFrom);
    if (liveState.dateTo) list = list.filter(m => m.date <= liveState.dateTo);
    const n1 = liveState.preset === '1', n3 = liveState.preset === '3', n5 = liveState.preset === '5';
    const resOf = (m) => (m.h > m.a ? '主胜' : m.h < m.a ? '客胜' : '平局');
    const withPred = list.filter(m => m.pred && m.pred.pick);
    const pickHitN = withPred.filter(m => m.pred.pick === resOf(m)).length;
    const tbody = list.map(m => {
      const total = m.h + m.a;
      const over25 = total > 2.5 ? 'over' : total < 2.5 ? 'under' : '';
      const winner = m.h > m.a ? 'home' : m.h < m.a ? 'away' : 'draw';
      const htText = m.ht ? `${m.ht.h}-${m.ht.a}` : '-';
      // 赛前胜平负方向与实际赛果比对：命中/未中单独一列，与比分命中区分
      const pick = m.pred && m.pred.pick ? m.pred.pick : null;
      const predHit = pick ? pick === resOf(m) : null;
      const predCell = pick
        ? `<span class="lh-pred ${predHit ? 'on' : 'off'}">${esc(pick)} ${predHit ? '✓' : '✗'}</span>`
        : '<span class="muted">—</span>';
      return `<tr><td class="lh-date">${esc(m.date)}</td><td class="lh-lg">${esc(m.league)}</td><td class="lh-home">${esc(m.home)}</td><td class="lh-score ${winner}">${m.h}-${m.a}</td><td class="lh-away">${esc(m.away)}</td><td class="lh-ht">${htText}</td><td class="lh-res ${winner}">${winner === 'home' ? '主胜' : winner === 'away' ? '客胜' : '平局'}</td><td class="lh-predcell">${predCell}</td><td class="lh-total ${over25}">${total}</td></tr>`;
    }).join('');
    a.innerHTML = `${tabs}
      <div class="live-filter-bar">
        <select class="lf-league" data-lleague>
          <option value="all"${liveState.league === 'all' ? ' selected' : ''}>全部联赛</option>
          ${leagues.map(l => `<option value="${esc(l)}"${liveState.league === l ? ' selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
        <input class="lf-date" type="date" data-lfrom value="${esc(liveState.dateFrom)}">
        <span class="lf-dash">—</span>
        <input class="lf-date" type="date" data-lto value="${esc(liveState.dateTo)}">
        <div class="lf-presets">
          <button class="lf-preset${n1 ? ' on' : ''}" data-lpreset="1">近一日</button>
          <button class="lf-preset${n3 ? ' on' : ''}" data-lpreset="3">近三日</button>
          <button class="lf-preset${n5 ? ' on' : ''}" data-lpreset="5">近五日</button>
        </div>
        <span class="lf-upd">${updateAt} · 共 ${list.length} 场${
          withPred.length
            ? ` · 胜平负命中 ${pickHitN}/${withPred.length}（${Math.round((pickHitN / withPred.length) * 100)}%）`
            : ''
        }</span>
      </div>
      ${list.length ? `<div class="lh-wrap"><table class="lh-table"><thead><tr><th>日期</th><th>联赛</th><th>主队</th><th>比分</th><th>客队</th><th>半场</th><th>结果</th><th>赛前预测</th><th>进球</th></tr></thead><tbody>${tbody}</tbody></table></div>` : '<div class="empty">无符合条件的历史赛果</div>'}`;
  }
  function renderLiveCard(m) {
    const stLabel = m.status === 'finished' ? '完场' : m.status === 'inplay' ? '进行中' : '未开赛';
    const stCls = m.status;
    const scoreText = m.score ? `${m.score.h}-${m.score.a}` : 'VS';
    // 在盘卡片里的「赛前预测」同样走伤停修正后的口径
    const preR = m.pred ? getResult(m) : null;
    const predScore = preR ? ((preR.scores && preR.scores[0] && preR.scores[0].score) || preR.score || null) : (m.pred && m.pred.score) || null;
    const pickText = preR ? (preR.pick1x2 || m.pred.pick1x2) + (predScore ? ' · ' + predScore : '') : '暂无推演';
    const updLabel = m.status === 'upcoming'
      ? `开球 ${m.dayOffset ? '明日 ' : ''}${m.time || '--:--'}`
      : (m.time ? ` ${m.time} 开球` : '');
    const L = m.live;
    let liveBlock = '';
    if (L && L.r1x2) {
      const p = L.r1x2;
      const best = Math.max(p.home, p.draw, p.away);
      const cls = k => (p[k] === best ? ' on' : '');
      const ngv = L.nextGoal;
      const ng = ngv
        ? `<span class="lcp-ng">${ngv.none >= ngv.home && ngv.none >= ngv.away
          ? `再进球 ${pct(1 - ngv.none)}`
          : (ngv.home >= ngv.away ? `下一球 主 ${pct(ngv.home)}` : `下一球 客 ${pct(ngv.away)}`)}</span>`
        : '';
      const cards = (L.red && (L.red.h || L.red.a)) ? `<span class="lcp-card">红牌 ${L.red.h}-${L.red.a}</span>` : '';
      const st = L.stats && L.stats.possession
        ? `<div class="lcp-stats">控球 ${L.stats.possession.h}-${L.stats.possession.a} · 射正 ${L.stats.onTarget ? L.stats.onTarget.h + '-' + L.stats.onTarget.a : '-'} · 角球 ${L.stats.corners ? L.stats.corners.h + '-' + L.stats.corners.a : '-'}</div>`
        : '';
      liveBlock = `<div class="lc-live">
          <div class="lcp-min">在盘 ${L.minute ? L.minute + "'" : '—'} · 剩余期望进球 ${(L.remaining.h + L.remaining.a).toFixed(2)}</div>
          <div class="lcp-bar">
            <span class="lcp-h${cls('home')}">主胜 ${pct(p.home)}</span>
            <span class="lcp-d${cls('draw')}">平 ${pct(p.draw)}</span>
            <span class="lcp-a${cls('away')}">客胜 ${pct(p.away)}</span>
          </div>
          <div class="lcp-meta">${ng}${cards}</div>
          ${st}
        </div>`;
    }
    return `<div class="live-card live-${stCls}"><div class="lc-head"><span class="lc-league">${esc(m.league)}</span><span class="lc-state ${stCls}">${stLabel}</span></div><div class="lc-teams"><div class="lc-team">${esc(m.home)}</div><div class="lc-score ${m.score ? 'has-score' : ''}">${scoreText}</div><div class="lc-team">${esc(m.away)}</div></div>${liveBlock}<div class="lc-foot"><span class="lc-pick">预测 ${esc(pickText)}</span><span class="lc-time">${esc(updLabel.trim())}</span></div></div>`;
  }

  function renderUcl() {
    const U = (window.STORE && STORE.getUclHistory) ? STORE.getUclHistory() : null;
    if (!U || !U.overall) { app.innerHTML = '<div class="empty">欧冠历史库尚未生成（等待每日管道产出 data/ucl_history.json）</div>'; return; }
    const o = U.overall;
    const pool = (U.teams || []).filter(t => t.n >= 16);
    const top = pool.slice().sort((a, b) => b.over25 - a.over25 || b.n - a.n).slice(0, 10);
    const low = pool.slice().sort((a, b) => a.over25 - b.over25 || b.n - a.n).slice(0, 10);
    const seasonRows = (U.bySeason || []).map(s => `<tr>
      <td>${esc(s.season)}</td><td>${s.n}</td><td>${s.avgGoals.toFixed(2)}</td>
      <td>${pct(s.over25)}%</td><td>${pct(s.over35)}%</td>
    </tr>`).join('');
    const stageRows = (U.byStage || []).map(s => `<div class="ucl-stage-row">
      <span>${esc(s.label)}</span>
      <b>${pct(s.over25)}%</b>
      <i>${s.n} 场 · 场均 ${s.avgGoals.toFixed(2)} 球</i>
    </div>`).join('');
    const recent = (U.recent || []).map(m => `<div class="up-hist-row">
      <span class="d">${esc(m.date)}</span>
      <span class="lg">${esc(m.season)}</span>
      <span class="up-hist-main">${esc(m.homeZh || m.home)} <b>${esc(m.score)}</b> ${esc(m.awayZh || m.away)}</span>
      <span class="up-hist-meta">${esc(m.stage)} · 总进球 ${m.total}</span>
    </div>`).join('');

    const cs = U.currentSeason;
    const currentCard = (cs && cs.n) ? `<div class="ucl-card"><h3>${esc(cs.season)} 进行中 <span class="muted">截至 ${esc(cs.through)}</span></h3>
      <div class="ui-stats">
        <span class="ui-chip">已赛 <b>${cs.n}</b> 场</span>
        <span class="ui-chip">场均 <b>${cs.avgGoals.toFixed(2)}</b> 球</span>
        <span class="ui-chip">大2.5 <b>${pct(cs.over25)}%</b></span>
        <span class="ui-chip">大3.5 <b>${pct(cs.over35)}%</b></span>
        <span class="ui-chip">双方进球 <b>${pct(cs.btts)}%</b></span>
      </div>
      <div class="ucl-tip">进行中赛季样本仅 ${cs.n} 场，只用于最近赛果与当前环境参考，不并入下方 8 个完整赛季基准。</div>
    </div>` : '';

    let html = `<div class="upset-intro">
      <div class="ui-title">欧冠历史大球库 <span class="muted">${U.seasons.length} 个完整赛季 · ${o.n} 场正赛${cs && cs.n ? ` · 最近赛果同步至 ${esc(cs.through)}` : ''}</span></div>
      <div class="ui-stats">
        <span class="ui-chip">场均进球 <b>${o.avgGoals.toFixed(2)}</b></span>
        <span class="ui-chip">大2.5 <b>${pct(o.over25)}%</b></span>
        <span class="ui-chip">大3.5 <b>${pct(o.over35)}%</b></span>
        <span class="ui-chip">双方进球 <b>${pct(o.btts)}%</b></span>
        <span class="ui-chip">五大联赛基准 <b>2.65</b></span>
        <span class="ui-chip">主胜 <b>${pct(o.homeWin)}%</b></span>
      </div>
      <div class="ui-note">${esc(U.note)}</div>
      <div class="ui-note">数据校验：${U.coverage.seasons} 个赛季文件头 ${U.coverage.headerMatches} 场，解析 ${U.coverage.matches} 场，缺失 ${U.coverage.missing} 场；${esc(U.officialCheck.note)}</div>
    </div>`;

    html += `<div class="ucl-grid">
      ${currentCard}
      <div class="ucl-card"><h3>按赛季</h3><table class="ucl-table">
        <thead><tr><th>赛季</th><th>场次</th><th>场均</th><th>大2.5</th><th>大3.5</th></tr></thead>
        <tbody>${seasonRows}</tbody>
      </table></div>
      <div class="ucl-card"><h3>阶段对比</h3>${stageRows}
        <div class="ucl-tip">2024-25 起欧冠改为 36 队联赛阶段，联赛阶段的大球率明显高于淘汰赛。</div>
      </div>
    </div>`;

    html += `<div class="ucl-grid">
      <div class="ucl-card"><h3>最容易打出大球 <span class="muted">≥16 场</span></h3>${uclTeamRows(top, false)}</div>
      <div class="ucl-card"><h3>最不容易打出大球 <span class="muted">≥16 场</span></h3>${uclTeamRows(low, true)}</div>
    </div>`;

    html += `<div class="panel"><h3>最近欧冠赛果 <span class="muted">按比赛日倒序${cs && cs.n ? ' · 已同步 2026-27' : ''}</span></h3><div class="up-hist">${recent}</div></div>`;
    app.innerHTML = html;
  }

  // ---------- 模糊搜索 ----------
  const TEAM_ALIAS = {
    '皇马': '皇家马德里', '巴萨': '巴塞罗那', '曼城': '曼彻斯特城', '曼联': '曼彻斯特联',
    '国米': '国际米兰', '米兰': 'AC米兰', '巴黎': '巴黎圣日耳曼', '热刺': '托特纳姆热刺',
    '马竞': '马德里竞技', '拜仁': '拜仁慕尼黑', '多特': '多特蒙德', '尤文': '尤文图斯',
    '纽卡': '纽卡斯尔联', '维拉': '阿斯顿维拉', '诺丁汉': '诺丁汉森林', '西汉姆': '西汉姆联',
    '莱红牛': '莱比锡红牛', '拉科': '拉科鲁尼亚', '弗洛西诺': '弗洛西诺内',
  };
  const ALIAS_BOTH = (() => {
    const map = {};
    Object.entries(TEAM_ALIAS).forEach(([k, v]) => { map[k] = v; if (!map[v]) map[v] = k; });
    return map;
  })();

  function normText(s) { return String(s || '').toLowerCase().replace(/[\s·.\-_/（）()]/g, ''); }

  function isSubsequence(q, s) {
    if (!q) return false;
    let i = 0;
    for (let j = 0; j < s.length && i < q.length; j++) if (s[j] === q[i]) i++;
    return i === q.length;
  }

  function lev(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 9;
    const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = dp[0]; dp[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = dp[j];
        dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return dp[b.length];
  }

  // 返回 0 表示不匹配；分数越高越相关
  function searchScore(m, q) {
    const hay = normText([m.home, m.away, m.league, m.homeAll, m.awayAll].filter(Boolean).join(' '));
    const queries = new Set([q]);
    if (ALIAS_BOTH[q]) queries.add(ALIAS_BOTH[q]);
    let best = 0;
    queries.forEach(t => {
      if (!t) return;
      if (hay.includes(t)) best = Math.max(best, 100 - Math.min(30, hay.indexOf(t) * 0.05));
      else if (t.length >= 2 && isSubsequence(t, hay)) best = Math.max(best, 70 - Math.min(25, (hay.length - t.length) * 0.3));
      else if (t.length >= 2) {
        const names = [m.home, m.away, m.league].filter(Boolean).map(normText);
        if (names.some(n => Math.abs(n.length - t.length) <= 2 && lev(n, t) <= 1)) best = Math.max(best, 55);
      }
    });
    return best;
  }

  function groupByDate(matches) {
    const map = {};
    matches.forEach(m => { const k = m.date; (map[k] = map[k] || []).push(m); });
    return Object.keys(map).sort().map(d => ({ date: d, week: (map[d][0].week || ''), matches: map[d] }));
  }

  function filtered() {
    let list = SP.getMatches();
    const { league, q } = state.filters;
    if (league) list = list.filter(m => m.league === league);
    if (q) {
      const qq = normText(q);
      if (qq) {
        list = list
          .map(m => ({ m, s: searchScore(m, qq) }))
          .filter(x => x.s > 0)
          .sort((a, b) => b.s - a.s)
          .map(x => x.m);
      }
    }
    return list;
  }

  function leagues() {
    return Array.from(new Set(SP.getMatches().map(m => m.league))).sort();
  }

  // ---------- 状态栏 ----------
  function renderStatus() {
    const c = SP.getCache();
    const el = document.getElementById('status-text');
    if (!c) { el.innerHTML = '正在加载赛事数据…'; return; }
    if (c.source === 'snapshot' || c.source === 'live') {
      const stamp = c.lastUpdate ? new Date(c.lastUpdate).toLocaleString('zh-CN') : c.lastUpdate;
      el.innerHTML = `<span class="ok">● 已接入真实赛事</span>　共 ${c.matches.length} 场　快照 ${esc(stamp || '—')}　（每 10 分钟检查更新）`;
    } else {
      el.innerHTML = `<span class="warn">● 当前为示例数据</span>　${esc(c.error || '赛事暂未连接')}，点击右上角「刷新」重试。AI 推演仍可正常使用。`;
    }
  }

  function renderModelStatus() {
    const el = document.getElementById('model-status');
    if (!el || !window.STORE) return;
    const metrics = STORE.getMetrics(), current = metrics.current;
    if (!current || !current.test) { el.textContent = '模型指标暂不可用'; return; }
    const accuracy = current.test.metrics.accuracy1x2;
    let deltaText = '首个时间外版本，暂无可比上一版';
    const cmp = metrics.comparison;
    if (cmp && cmp.commonN && cmp.deltas && cmp.deltas.accuracy1x2 != null) {
      const d = cmp.deltas.accuracy1x2 * 100;
      deltaText = `较上一版 ${d > 0 ? '+' : ''}${d.toFixed(2)} 个百分点 · 共同 ${cmp.commonN} 场`;
    } else if (metrics.previous) deltaText = '两版暂无共同锁箱样本，不计算提升';
    const ttgText = current.test.metrics.ttgTop1Hit == null ? '' : ` · 进球 Top1 ${(current.test.metrics.ttgTop1Hit * 100).toFixed(0)}%`;
    el.innerHTML = `<span class="metric-strong">样本外回测 ${accuracy == null ? '暂无' : (accuracy * 100).toFixed(2) + '%'}</span><span>${current.test.n} 场（五大联赛）· ${esc(deltaText)}${ttgText}</span>${trackSpan()}${trackLeagueBlock()}`;
    el.classList.toggle('has-track', !!el.querySelector('.model-leagues'));
    el.querySelectorAll('[data-league-detail]').forEach(btn => {
      btn.addEventListener('click', () => openLeagueDetail(btn.getAttribute('data-league-detail')));
    });
  }

  // 按联赛的实盘偏差（胜平负 / 比分 / 进球数 / 半全场 四个维度），每个联赛单独「详情」弹窗
  function devPct(v) { return v == null ? '—' : (v * 100).toFixed(0) + '%'; }
  function devChip(hit) {
    if (hit == null) return '<span class="ml-dot ml-na">无数据</span>';
    return hit ? '<span class="ml-dot hit">命中</span>' : '<span class="ml-dot miss">偏差</span>';
  }
  function trackLeagueBlock() {
    const t = STORE.getTrack ? STORE.getTrack() : null;
    const s = t && t.summary;
    if (!s || !s.settled || !(s.byLeague || []).length) return '';
    const overall = `<div class="ml-overall">累计 ${s.settled} 场 · 胜平负偏差 <b>${devPct(s.deviation1x2 != null ? s.deviation1x2 : (s.hit1x2 == null ? null : 1 - s.hit1x2))}</b> · 比分偏差 <b>${devPct(s.hitScoreTop1 == null ? null : 1 - s.hitScoreTop1)}</b> · 进球偏差 <b>${devPct(s.hitTTG == null ? null : 1 - s.hitTTG)}</b> · 半全场偏差 <b>${devPct(s.hitHalfFull == null ? null : 1 - s.hitHalfFull)}</b></div>`;
    const metChip = (label, v, n, total) => {
      const dim = n === 0 ? 'ml-na' : (v > 0.5 ? 'miss' : 'hit');
      return `<span class="ml-met-chip ${dim}">${label} <b>${devPct(v)}</b>${n != null && n !== total ? `<i>(${n})</i>` : ''}</span>`;
    };
    const rows = s.byLeague.map(L => `<div class="ml-row">
      <div class="ml-row-top">
        <span class="ml-lg">${esc(L.league)}</span><span class="ml-n">${L.n} 场</span>
        <button class="ml-toggle" type="button" data-league-detail="${esc(L.league)}">详情</button>
      </div>
      <div class="ml-row-mets">
        ${metChip('胜平负', L.deviation1x2, L.n, L.n)}
        ${metChip('比分', L.deviationScoreTop1, L.n, L.n)}
        ${metChip('进球', L.deviationTTG, L.nTTG, L.n)}
        ${metChip('半全场', L.deviationHalfFull, L.nHalfFull, L.n)}
      </div>
    </div>`).join('');
    return `<div class="model-leagues">
      <div class="ml-head"><span>实盘偏差 · 按联赛（偏差 = 1 − 命中率）</span></div>
      ${overall}
      <div class="ml-list">${rows}</div>
    </div>`;
  }

  function leagueItemHTML(x) {
    const met = (label, pred, actual, hit) => `<div class="ml-met">
      <span class="ml-met-k">${label}</span>
      <span class="ml-met-v">${esc(pred == null || pred === '' ? '—' : pred)} → ${esc(actual == null || actual === '' ? '—' : actual)}</span>
      ${devChip(hit)}
    </div>`;
    return `<div class="ml-item">
      <div class="ml-item-top"><span class="ml-item-date">${esc(x.date)}</span><span class="ml-item-main">${esc(x.home)} vs ${esc(x.away)}</span></div>
      <div class="ml-metrics">
        ${met('胜平负', x.pred1x2, x.actual1x2, x.hit1x2)}
        ${met('比分', x.predScore, x.actualScore, x.hitScoreTop1)}
        ${met('进球数', x.predTTG, x.actualTTG, x.hitTTG)}
        ${met('半全场', x.predHalfFull, x.actualHalfFull, x.hitHalfFull)}
      </div>
    </div>`;
  }

  // 弹窗：某联赛逐场「预测 vs 实际」
  function openLeagueDetail(league) {
    const t = STORE.getTrack ? STORE.getTrack() : null;
    const L = t && t.summary && (t.summary.byLeague || []).find(x => x.league === league);
    if (!L) return;
    const groups = {};
    (L.matches || []).forEach(x => { (groups[x.date] = groups[x.date] || []).push(x); });
    const sum = `<div class="lmd-sum">${esc(L.league)} · ${L.n} 场 · 胜平负偏差 <b>${devPct(L.deviation1x2)}</b> · 比分偏差 <b>${devPct(L.deviationScoreTop1)}</b> · 进球偏差 <b>${devPct(L.deviationTTG)}</b> · 半全场偏差 <b>${devPct(L.deviationHalfFull)}</b></div>`;
    const body = sum +
      (Object.keys(groups).length
        ? Object.keys(groups).sort().reverse().map(d => `<div class="ml-date">${esc(d)} · ${groups[d].length} 场</div>${groups[d].map(leagueItemHTML).join('')}`).join('')
        : '<div class="ml-empty">该联赛暂无已结算场次</div>');
    document.getElementById('modal-title').textContent = `${L.league} · 预测 vs 实盘`;
    document.getElementById('modal-body').innerHTML = body;
    document.getElementById('modal').classList.remove('hidden');
  }

  // 每日预测与真实赛果的累计对照（来自 data/track.json）
  function trackSpan() {
    const t = STORE.getTrack ? STORE.getTrack() : null;
    const s = t && t.summary;
    if (!s || !s.settled) return '<span class="metric-track">实盘对照：暂无已结算场次，每日自动累积</span>';
    const pct = v => (v == null ? '—' : (v * 100).toFixed(1) + '%');
    const r7 = s.recent7 && s.recent7.n ? ` · 近7天 ${pct(s.recent7.hit1x2)}` : '';
    return `<span class="metric-track">实盘对照 ${s.settled} 场 · 胜平负 ${pct(s.hit1x2)} · 比分 Top1 ${pct(s.hitScoreTop1)}${r7}</span>`;
  }

  function initHistory() {
    if (!window.HISTORY) return;
    HISTORY.init().then(() => renderModelStatus()).catch(() => {});
  }

  // ---------- 筛选栏（独立持久容器，不随表格重建，避免输入失焦 / 条件被清空） ----------
  function updateFilterHint() {
    const hint = document.getElementById('filter-hint');
    if (hint) hint.textContent = `匹配 ${filtered().length} 场`;
  }

  function renderFiltersBar() {
    const ls = leagues();
    filtersEl.innerHTML = `<div class="filters">
      <label class="search-field">
        <svg class="search-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="6.4" /><path d="M16.2 16.2L20.5 20.5" /></svg>
        <input id="search-filter" type="text" placeholder="搜索球队 / 联赛，支持错别字" value="${esc(state.filters.q)}" />
      </label>
      <div class="filter-row">
        <select id="league-filter"><option value="">全部联赛</option>${ls.map(l => `<option value="${esc(l)}" ${state.filters.league === l ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
        <span class="filter-hint" id="filter-hint"></span>
      </div>
    </div>`;
    const lf = document.getElementById('league-filter');
    const sf = document.getElementById('search-filter');
    // 只刷新内容区（#app），不重建筛选栏本身 → 输入框不丢焦点、条件不被清空
    lf.addEventListener('change', e => { state.filters.league = e.target.value; updateFilterHint(); renderContent(); });
    sf.addEventListener('input', e => { state.filters.q = e.target.value; updateFilterHint(); renderContent(); });
    updateFilterHint();
  }

  function renderSPF() {
    const groups = groupByDate(filtered());
    let html = '';
    // 实盘真实水平：直接读 track.json 的已结算样本，不用宣传口径
    const tk = (window.STORE && STORE.getTrack) ? STORE.getTrack() : null;
    const tkS = tk && tk.summary;
    if (tkS && tkS.settled) {
      html += `<div class="track-note">模型实盘 ${tkS.settled} 场：方向命中 ${pct(tkS.hit1x2)}% · 比分 Top1 ${pct(tkS.hitScoreTop1)}% · 进球数 Top2 为主推，比分仅作参考</div>`;
    }
    if (!groups.length) { html += '<div class="empty">暂无匹配赛事</div>'; app.innerHTML = html; return; }
    html += '<div class="table-wrap">';
    groups.forEach((g, gi) => {
      html += `<div class="date-group" data-date="${esc(g.date)}">
        <div class="date-head" data-toggle-date="${esc(g.date)}">
          <span class="toggle-arrow">▼</span>
          <span class="dh-title">${esc(g.week)} ${esc(g.date)}</span>
          <span class="dh-count">共 ${g.matches.length} 场</span>
        </div>
        <div class="table-scroll"><table class="odds-table">
          <thead><tr>
            <th>赛事</th><th>球队</th><th>AI 趣味倾向</th>
          </tr></thead><tbody>`;
      g.matches.forEach(m => {
        const r = (m.pred || m.had) ? getResult(m) : null;
        const u = r ? upsetInfo(m, r) : null;
        const gt2 = r ? goalTop2(r.ttg) : [];
        const goalText = gt2.length
          ? gt2.map((g) => `${g.n >= 7 ? '7+' : g.n} 球 ${pct(g.p)}%`).join(' · ')
          : '';
        const stText = m.status === 'finished'
          ? `完场${m.live ? ' ' + m.live.h + '-' + m.live.a : ''}`
          : m.status === 'inplay'
            ? `进行中${m.live ? ' ' + m.live.h + '-' + m.live.a : ''}`
            : `${(m.time || '').slice(0, 5)} 开赛`;
        const stCls = m.status === 'finished' ? ' done' : m.status === 'inplay' ? ' live' : '';
        html += `<tr data-id="${m.id}">
          <td class="col-info">${esc(m.league)}<span class="lg${stCls}">${esc(stText)}</span></td>
          <td class="col-team">
            <span class="home">${esc(m.home)}</span> <span class="rank">${esc(m.homeRank || '')}</span>
            <span class="vs">VS</span>
            <span class="away">${esc(m.away)}</span> <span class="rank">${esc(m.awayRank || '')}</span>
          </td>
          <td>${r ? `<div class="ai-toppick" data-ai="${m.id}" data-pick="${esc(r.topPick.pick1x2)}" data-score="${esc(r.topPick.topScore)}" data-hf="${esc(r.topPick.topHalfFull)}" data-tier="${esc(r.topPick.tier)}">
            <div class="tp-pick tier-${esc(r.topPick.tier)}"><span class="lb lb-pick">${esc(r.topPick.pick1x2)}</span> <span class="tp-tier">${esc(r.topPick.tier)}</span></div>
            ${goalText ? `<div class="tp-sub"><span class="lb lb-goal">进球</span> <b class="hl-goal">${goalText}</b></div>` : ''}
            <div class="tp-sub tp-score-ref"><span class="lb lb-score">比分参考</span> ${(r.scores || []).slice(0, 3).map(s => `${esc(s.score)} ${pct(s.p)}%`).join(' · ')}</div>
            <div class="tp-sub"><span class="lb lb-half">半场</span> <b class="hl-half">${esc(r.topPick.topHalfFull)}</b></div>
            <div class="tp-conf"><span class="lb lb-conf">倾向</span> <b class="hl-conf">${pct(r.confidence)}%</b>${r.calibrated ? ' · 已校准' : ''}${r.injuryAdj ? ' · 伤停修正' : ''}</div>
            ${u ? `<div class="tp-sub tp-upset" data-upset="${m.id}"><span class="lb lb-upset">爆冷</span> <b class="hl-upset">${pct(u.pAdj)}%</b> <span class="muted">${esc(u.direction)} · ${esc(u.tier)}</span></div>` : ''}
            ${m.settle ? `<div class="tp-sub" data-settle="${m.id}"><span class="lb">结算</span> <b>${esc(m.settle.actualScore)}</b> <span class="muted">${m.settle.hit1x2 ? '胜平负命中' : '胜平负未中'} · ${m.settle.hitTop3 ? '比分进前三' : '比分未进前三'}</span></div>` : ''}
          </div>` : '<span class="muted">推演数据未就绪</span>'}</td>
        </tr>`;
      });
      html += `</tbody></table></div></div>`;
    });
    html += '</div>';
    app.innerHTML = html;
    // 日期分组展开/收起
    app.querySelectorAll('.date-head').forEach(h => h.addEventListener('click', () => {
      h.parentElement.classList.toggle('collapsed');
    }));
    app.querySelectorAll('[data-ai]').forEach(el => el.addEventListener('click', () => {
      const m = SP.getMatches().find(x => String(x.id) === el.dataset.ai);
      if (m) openModal(m);
    }));
    // 爆冷小标签：打开爆冷分析，不触发行点击的完整推演
    app.querySelectorAll('[data-upset]').forEach(el => el.addEventListener('click', e => {
      e.stopPropagation();
      const m = SP.getMatches().find(x => String(x.id) === el.dataset.upset);
      if (m) openUpsetDetail(m);
    }));
    app.querySelectorAll('.odds-table tbody tr').forEach(tr => {
      // 点击行空白处也打开推演详情
      tr.addEventListener('click', (e) => {
        if (e.target.closest('[data-ai]')) return;
        const id = tr.getAttribute('data-id');
        const m = SP.getMatches().find(x => String(x.id) === id);
        if (m && m.had) openModal(m);
      });
    });
  }

  // ---------- 比分 / 半场走势 卡片 ----------
  function renderMiniCards(type) {
    const list = filtered().filter(m => m.pred || m.had);
    let html = '';
    if (!list.length) { html += '<div class="empty">暂无可分析赛事</div>'; app.innerHTML = html; return; }
    html += `<div class="mini-grid ${type}">`;
    list.forEach(m => {
      const r = getResult(m);
      let items = '';
      if (type === 'score') {
        items = r.scores.slice(0, 8).map((s, i) => `<div class="mini-item ${i === 0 ? 'top' : ''}"><b>${s.score}</b> ${pct(s.p)}%</div>`).join('');
      } else {
        items = r.halfFull.slice(0, 3).map((h, i) => `<div class="mini-item ${i === 0 ? 'top' : ''}"><b>${h.label}</b> ${pct(h.p)}%</div>`).join('');
      }
      html += `<div class="mini-card" data-id="${m.id}">
        <div class="mini-head"><span>${esc(m.league)}</span><span class="${m.status === 'finished' ? 'done' : m.status === 'inplay' ? 'live' : ''}">${esc(m.status === 'finished' ? `完场${m.live ? ' ' + m.live.h + '-' + m.live.a : ''}` : m.status === 'inplay' ? `进行中${m.live ? ' ' + m.live.h + '-' + m.live.a : ''}` : (m.time || '').slice(0, 5))}</span></div>
        <div class="mini-teams">${esc(m.home)} <span class="muted">vs</span> ${esc(m.away)}</div>
        <div class="mini-list">${items}</div>
        ${type === 'score' ? `<div class="mini-goals">总进球 <b>${goalsData(r).top.label}</b> ${pct(goalsData(r).top.p)}% <span class="muted">期望 ${goalsData(r).expected.toFixed(2)}</span></div>` : ''}
      </div>`;
    });
    html += '</div>';
    app.innerHTML = html;
    app.querySelectorAll('.mini-card').forEach(c => c.addEventListener('click', () => {
      const m = SP.getMatches().find(x => String(x.id) === c.dataset.id);
      if (m) openModal(m);
    }));
  }

  // ---------- AI 预测详情弹层 ----------
  function orMissing(v) { return (v == null || v === '' || (Array.isArray(v) && !v.length)) ? null : v; }
  function mi(v) { return v == null ? '<span class="missing">数据暂缺</span>' : esc(v); }
  function formBadges(arr) {
    if (!arr || !arr.length) return '<span class="missing">数据暂缺</span>';
    return arr.slice(0, 5).map(x => {
      const r = String(x).toUpperCase();
      const cls = r === 'W' ? 'w' : r === 'D' ? 'd' : r === 'L' ? 'l' : '';
      return `<span class="form-badge ${cls}">${esc(r)}</span>`;
    }).join('');
  }
  // ---------- 总进球预测 ----------
  const TTG_BUCKETS = [
    { label: '0-1 球', from: 0, to: 1 },
    { label: '2-3 球', from: 2, to: 3 },
    { label: '4-6 球', from: 4, to: 6 },
    { label: '7+ 球', from: 7, to: 7 },
  ];
  function goalsData(r) {
    let dist = r.ttg;
    if (!Array.isArray(dist)) {
      dist = [0, 0, 0, 0, 0, 0, 0, 0];
      const lh = r.xgH || 0, la = r.xgA || 0;
      for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) dist[Math.min(7, i + j)] += MODEL.poisson(i, lh) * MODEL.poisson(j, la);
    }
    const buckets = TTG_BUCKETS.map(b => {
      let p = 0;
      for (let k = b.from; k <= b.to; k++) p += dist[k] || 0;
      return { label: b.label, p };
    });
    const top = buckets.slice().sort((a, b) => b.p - a.p)[0];
    const expected = Number.isFinite(r.totalExpected) ? r.totalExpected : ((r.xgH || 0) + (r.xgA || 0));
    return { buckets, top, expected };
  }
  function goalsPanel(r) {
    const g = goalsData(r);
    const rows = g.buckets.map(b => `<div class="ttg-row ${b.label === g.top.label ? 'top' : ''}">
      <span class="ttg-k">${esc(b.label)}</span>
      <span class="ttg-bar"><i style="width:${(b.p * 100).toFixed(1)}%"></i></span>
      <span class="ttg-p">${pct(b.p)}%</span>
    </div>`).join('');
    return `<div class="panel"><h3><span class="lb lb-score">进球数</span> 总进球预测 <span class="muted">（期望 ${g.expected.toFixed(2)} 球）</span></h3><div class="ttg-grid">${rows}</div></div>`;
  }

  function toppickCard(r) {
    const tp = r.topPick || {};
    const gt2 = goalTop2(r.ttg);
    const goalText = gt2.length
      ? gt2.map(g => `${g.n >= 7 ? '7+' : g.n} 球 ${pct(g.p)}%`).join(' · ')
      : '—';
    const scoreRef = (r.scores || []).slice(0, 3).map(s => `${esc(s.score)} ${pct(s.p)}%`).join(' · ');
    return `<div class="toppick-card">
      <div class="tpc-title">⚡ AI 首选 · 最可能赛果</div>
      <div class="tpc-grid">
        <div class="tpc-item tpc-1x2"><div class="tpc-k">胜平负倾向</div><div class="tpc-v tier-${esc(tp.tier)}">${esc(tp.pick1x2)} <span>${esc(tp.tier)}</span></div></div>
        <div class="tpc-item tpc-goal"><div class="tpc-k">进球数 Top2</div><div class="tpc-v">${goalText}</div></div>
        <div class="tpc-item tpc-half"><div class="tpc-k">半场走势</div><div class="tpc-v">${esc(tp.topHalfFull)} <span class="muted">${pct(tp.topHalfFullP)}%</span></div></div>
        <div class="tpc-item tpc-conf"><div class="tpc-k">推演信心</div><div class="tpc-v">${pct(r.confidence)}%</div></div>
      </div>
      <div class="tpc-note muted">比分参考 ${scoreRef}（单点波动大，仅作参考）</div>
      ${r.calibrated ? '<div class="tpc-note">✓ 已套用真实赛果回测校准</div>' : '<div class="tpc-note muted">校准数据暂未生成（待每日回测）</div>'}
      ${r._intelMissing ? '<div class="tpc-note warn">ℹ️ 球队情报数据暂缺，信心档位已下调</div>' : ''}
    </div>`;
  }
  function intelPanel(r) {
    const it = r._intel || {};
    const venue = orMissing(it.venue);
    const rankH = orMissing(it.rank && it.rank.home);
    const rankA = orMissing(it.rank && it.rank.away);
    const h2h = orMissing(it.h2h);
    const lineupH = orMissing(it.lineup && it.lineup.home);
    const lineupA = orMissing(it.lineup && it.lineup.away);
    const injuries = orMissing(it.injuries);
    const wx = it.weather;
    const wxText = wx
      ? `${esc(wx.desc)} ${wx.tMin}~${wx.tMax}℃　降水 ${wx.precip}mm　风速 ${wx.wind}m/s　<span class="muted">${esc(wx.impact)}</span>`
      : mi(null);
    return `<div class="panel"><h3>球队情报 <span class="muted">（football-data.co.uk + open-meteo，缺失即暂缺）</span></h3>
      <table class="intel-table">
        <tr><th>场地</th><td colspan="2">${mi(venue)}${it.tripKm ? `　<span class="muted">客队行程约 ${it.tripKm} km（参考，历史检验无稳定预测效应）</span>` : ''}</td></tr>
        <tr><th>天气</th><td colspan="2">${wxText}</td></tr>
        <tr><th>联赛排名</th><td>主 ${mi(rankH)}</td><td>客 ${mi(rankA)}</td></tr>
        <tr><th>近 5 场</th><td>${formBadges(it.form && it.form.home)}</td><td>${formBadges(it.form && it.form.away)}</td></tr>
        <tr><th>历史交锋</th><td colspan="2">${Array.isArray(h2h) && h2h.length ? h2h.map(h => esc(h)).join(' ｜ ') : mi(h2h)}</td></tr>
        <tr><th>预计首发</th><td>${Array.isArray(lineupH) && lineupH.length ? lineupH.map(p=>esc(p)).join('、') : mi(lineupH)}</td><td>${Array.isArray(lineupA) && lineupA.length ? lineupA.map(p=>esc(p)).join('、') : mi(lineupA)}</td></tr>
        <tr><th>伤停</th><td colspan="2">${Array.isArray(injuries) && injuries.length ? injuries.map(p=>esc(p)).join('、') : mi(injuries)}</td></tr>
      </table>
    </div>`;
  }
  function analysisHTML(r, m) {
    const { home, away, r1x2, scores, halfFull, xgH, xgA, pick1x2, confidence } = r;
    const plan = AI.referencePlan(r);
    const bar = `<div class="prob-bar">
      <span class="pb-home" style="width:${(r1x2.home * 100).toFixed(1)}%"></span>
      <span class="pb-draw" style="width:${(r1x2.draw * 100).toFixed(1)}%"></span>
      <span class="pb-away" style="width:${(r1x2.away * 100).toFixed(1)}%"></span>
    </div>
    <div class="prob-legend">
      <span class="ph">主胜 <b>${pct(r1x2.home)}%</b></span>
      <span class="pd">平局 <b>${pct(r1x2.draw)}%</b></span>
      <span class="pa">客胜 <b>${pct(r1x2.away)}%</b></span>
    </div>`;

    const scoreCells = scores.slice(0, 9).map((s, i) => `<div class="score-cell ${i === 0 ? 'top' : ''}"><div class="sc">${s.score}</div><div class="pr">${pct(s.p)}%</div></div>`).join('');
    const hfCells = halfFull.map((h, i) => `<div class="hf-cell ${i === 0 ? 'top' : ''}"><div class="hf">${h.label}</div><div class="hp">${pct(h.p)}%</div></div>`).join('');
    const rec1x2 = plan.oneXtwo.map(x => `${x.label} ${pct(x.p)}%`).join(' ｜ ');
    const recScore = plan.scores.map(s => `${s.score}(${pct(s.p)}%)`).join(' / ');
    const recHF = plan.halfFull.map(h => `${h.label}(${pct(h.p)}%)`).join(' / ');

    const it = r._intel;
    const ev = [];
    if (it && it.rank) ev.push(`<li>联赛排名：${esc(home.name)} 第 ${it.rank.home} 位 / ${esc(away.name)} 第 ${it.rank.away} 位</li>`);
    if (it && it.form && it.form.home) ev.push(`<li>近 5 场：${esc(home.name)} ${it.form.home.join(' ')} ｜ ${esc(away.name)} ${it.form.away.join(' ')}（W 胜 / D 平 / L 负）</li>`);
    if (it && Array.isArray(it.h2h) && it.h2h.length) ev.push(`<li>历史交锋：${esc(it.h2h.slice(0, 4).join('；'))} <span class="muted">（只校准进球强度，不照抄比分）</span></li>`);
    if (it && it.weather) ev.push(`<li>天气：${esc(it.weather.desc)} ${it.weather.tMin}~${it.weather.tMax}℃、降水 ${it.weather.precip}mm、风速 ${it.weather.wind}m/s（${esc(it.weather.impact)}）</li>`);
    ev.push(`<li>期望进球：${xgH.toFixed(2)} - ${xgA.toFixed(2)}，合计 ${(xgH + xgA).toFixed(2)}（由真实场均进球与交锋校准）</li>`);
    ev.push(`<li>比分取概率矩阵最大值：${scores[0].score}（${pct(scores[0].p)}%）</li>`);
    const miss = [];
    if (!r.injuryAdj) miss.push('伤停');
    if (!it || !it.lineup) miss.push('预计首发');
    if (!it || !it.venue) miss.push('场地');
    if (!it || !it.weather) miss.push('天气');
    miss.push('战术');
    ev.push(`<li>暂未接入：${miss.join('、')}；无可靠公开结构化数据，未参与计算</li>`);
    if (r.injuryAdj) {
      const a = r.injuryAdj;
      ev.push(`<li>伤停修正：缺阵权重 ${a.homeHit}（主） vs ${a.awayHit}（客），净胜球修正 ${a.shift > 0 ? '+' : ''}${a.shift} 球；xG ${r.rawXg ? r.rawXg.h + '-' + r.rawXg.a : '-'} → ${a.xgAdj.h}-${a.xgAdj.a}</li>`);
    }

    return `
      <div class="detail-head">
        <div class="detail-teams">
          <div class="detail-team"><div class="dn">${esc(home.name)}</div><div class="dl">主队 · 评级 ${home.rating}</div></div>
          <div class="detail-meta">${esc(m.league)}<br>${esc(m.date)} ${esc((m.time || '').slice(0, 5))}</div>
          <div class="detail-team"><div class="dn">${esc(away.name)}</div><div class="dl">客队 · 评级 ${away.rating}</div></div>
        </div>
        <div class="pick-badge">AI 倾向 ${pick1x2} ${pct(confidence)}%</div>
      </div>
      ${toppickCard(r)}
      ${goalsPanel(r)}
      ${r.injuryAdj ? `<div class="adj-note">已按伤停修正：主胜 ${pct(r.rawR1x2.home)}% → ${pct(r1x2.home)}% · 客胜 ${pct(r.rawR1x2.away)}% → ${pct(r1x2.away)}%　（${r.injuryAdj.shift < 0 ? esc(m.home) : esc(m.away)} 缺口更大，模型数值已按缺阵权重下调）</div>` : ''}
      <div class="panel"><h3><span class="lb lb-pick">胜平负</span> 趣味概率</h3>${bar}</div>
      <div class="panel"><h3>推演依据 <span class="muted">（真实数据）</span></h3><ul class="reason">${ev.join('')}</ul></div>
      <div class="grid2">
        <div class="panel"><h3><span class="lb lb-score">比分</span> 概率 Top 9 <span class="muted">（模型推演）</span></h3><div class="score-grid">${scoreCells}</div></div>
        <div class="panel"><h3><span class="lb lb-half">半场</span> 走势 9 结果 <span class="muted">（模型推演）</span></h3><div class="halffull">${hfCells}</div></div>
      </div>
      <div class="panel"><h3>趣味参考</h3>
        <div class="recommend">
          <div class="rec-item rec-1x2"><div class="rt">胜平负倾向</div><div class="rv">${plan.oneXtwo[0].label}</div><div class="rp">${rec1x2}</div></div>
          <div class="rec-item rec-score"><div class="rt">比分</div><div class="rv">${plan.scores[0].score}</div><div class="rp">${recScore}</div></div>
          <div class="rec-item rec-half"><div class="rt">半场走势</div><div class="rv">${plan.halfFull[0].label}</div><div class="rp">${recHF}</div></div>
          <div class="rec-item rec-goals"><div class="rt">总进球</div><div class="rv">${goalsData(r).top.label}</div><div class="rp">期望 ${goalsData(r).expected.toFixed(2)} 球</div></div>
        </div>
      </div>
      ${intelPanel(r)}
      <div class="panel"><h3>推演依据</h3>
        <ul class="reason">
          <li>胜平负倾向由球队实力、近期状态与整体预期综合换算得出。</li>
          <li>据此反解泊松预期进球：主队 ${xgH.toFixed(2)} ｜ 客队 ${xgA.toFixed(2)}。</li>
          <li>比分与半场走势基于该预期进球，用泊松模型 + 低比分修正推演。</li>
          <li>模型版本：${esc(r.modelRelease || 'legacy-unversioned')}；本快照保存后不会用新版重算。</li>
          <li>以上内容仅供娱乐与数据研究，不构成任何建议。</li>
        </ul>
      </div>`;
  }

  function openModal(m) {
    const r = getResult(m);
    document.getElementById('modal-title').textContent = `${m.league} AI 趣味推演`;
    document.getElementById('modal-body').innerHTML = analysisHTML(r, m);
    document.getElementById('modal').classList.remove('hidden');
    if (window.HISTORY) HISTORY.recordPrediction(m, r, 'detail');
  }
  function closeModal() { document.getElementById('modal').classList.add('hidden'); }

  // ---------- AI 助手 ----------
  const CHAT_KEY = 'football.chat.v1';
  function loadChat() {
    try { const a = JSON.parse(localStorage.getItem(CHAT_KEY) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function saveChat(list) {
    try { localStorage.setItem(CHAT_KEY, JSON.stringify(list.slice(-60))); } catch (e) {}
  }

  function renderChat() {
    app.innerHTML = `<div class="view chat-view">
      <div class="chat-head"><span class="chat-title"><i class="ai-dot"></i>AI 助手</span><button id="chat-clear" type="button">清空</button></div>
      <div id="chat-log" class="chat-log"></div>
      <div class="chips" id="chat-chips"></div>
      <form id="chat-form" class="chat-form">
        <input id="chat-input" type="text" placeholder="试试：今天的几场球赛都给我预测比分" autocomplete="off" />
        <button class="send-btn" type="submit" aria-label="发送">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12h13" /><path d="M12.5 6l6 6-6 6" /></svg>
        </button>
      </form>
    </div>`;
    const log = document.getElementById('chat-log');
    const form = document.getElementById('chat-form');
    const input = document.getElementById('chat-input');
    const chipsBox = document.getElementById('chat-chips');
    if (!state.chat) state.chat = loadChat();

    function buildMessage(role, text) {
      const row = document.createElement('div');
      row.className = 'msg-row ' + role;
      if (role === 'ai') {
        const av = document.createElement('span');
        av.className = 'ai-avatar';
        av.textContent = 'AI';
        row.appendChild(av);
      }
      const d = document.createElement('div');
      d.className = 'msg ' + role;
      d.textContent = text;
      row.appendChild(d);
      return row;
    }

    function add(role, text) {
      const row = buildMessage(role, text);
      log.appendChild(row);
      log.scrollTop = log.scrollHeight;
      state.chat.push({ role, text, ts: Date.now() });
      saveChat(state.chat);
    }

    state.chat.forEach(m => log.appendChild(buildMessage(m.role, m.text)));
    if (!state.chat.length) add('ai', AI.chat('').text);

    document.getElementById('chat-clear').addEventListener('click', () => {
      state.chat = [];
      saveChat([]);
      if (AI.resetContext) AI.resetContext();
      renderChat();
    });

    // 快捷问题：批量 / 单场 / 半场
    const real = SP.getMatches().slice(0, 2);
    const chips = [
      '今天的几场球赛都给我预测比分',
      ...real.map(m => `${m.home} vs ${m.away} 胜率多少`),
      '明天有哪些比赛',
      '皇马 vs 巴萨 半场走势',
    ].filter(Boolean).slice(0, 5);
    chips.forEach(c => {
      const b = document.createElement('button'); b.className = 'chip'; b.textContent = c;
      b.addEventListener('click', () => { input.value = c; form.requestSubmit(); });
      chipsBox.appendChild(b);
    });

    form.addEventListener('submit', e => {
      e.preventDefault();
      const q = input.value.trim(); if (!q) return;
      add('user', q); input.value = '';
      const t = buildMessage('ai', 'AI 正在推演…'); log.appendChild(t); log.scrollTop = log.scrollHeight;
      setTimeout(() => {
        const response = AI.chat(q);
        t.remove(); add('ai', response.text);
        if (window.HISTORY) HISTORY.recordQuestion(q, response);
      }, 350);
    });
    log.scrollTop = log.scrollHeight;
  }

  // 只刷新内容区（#app），不重建筛选栏 → 搜索时输入框不丢焦点、条件不被清空
  function renderContent() {
    if (state.view === 'spf') renderSPF();
    else if (state.view === 'live') renderLive();
    else if (state.view === 'upset') renderUpset();
    else if (state.view === 'ucl') renderUcl();
    else if (state.view === 'score') renderMiniCards('score');
    else if (state.view === 'halffull') renderMiniCards('halffull');
    else if (state.view === 'chat') renderChat();
    updateFilterHint();
  }

  function render() {
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === state.view));
    document.querySelectorAll('.tab-item').forEach(b => b.classList.toggle('active', b.dataset.view === state.view));
    document.body.classList.toggle('chat-mode', state.view === 'chat');
    // 赛事数据 / 模型指标：只在第一页展示，且默认收起
    const isFirstPage = state.view === 'spf';
    infoStrip.style.display = isFirstPage ? 'flex' : 'none';
    if (!isFirstPage) closeInfoPanels();
    // AI 助手 / 自定义预测 页不需要筛选栏
    const showFilters = (state.view === 'spf' || state.view === 'upset' || state.view === 'score' || state.view === 'halffull');
    filtersEl.style.display = showFilters ? '' : 'none';
    if (state.view === 'live') startLivePolling(); else stopLivePolling();
    renderContent();
  }

  // ---------- 赛事数据 / 模型指标 折叠 ----------
  const infoStrip = document.getElementById('info-strip');
  const INFO_PANELS = [['status-bar', 'info-btn-status'], ['model-bar', 'info-btn-model']];

  function setInfoPanel(panelId, open) {
    const panel = document.getElementById(panelId);
    const btn = document.getElementById(INFO_PANELS.find(p => p[0] === panelId)[1]);
    if (!panel || !btn) return;
    panel.classList.toggle('open', open);
    btn.classList.toggle('open', open);
    btn.setAttribute('aria-expanded', String(open));
  }

  function closeInfoPanels() { INFO_PANELS.forEach(([id]) => setInfoPanel(id, false)); }

  INFO_PANELS.forEach(([panelId, btnId]) => {
    document.getElementById(btnId).addEventListener('click', () => {
      const willOpen = !document.getElementById(panelId).classList.contains('open');
      closeInfoPanels();
      if (willOpen) setInfoPanel(panelId, true);
    });
  });

  // ---------- 启动 ----------
  document.querySelectorAll('.nav-btn, .tab-item').forEach(b => b.addEventListener('click', () => { state.view = b.dataset.view; render(); }));
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
  document.getElementById('refresh-btn').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget, status = document.getElementById('status-text');
    const before = (SP.getCache() && SP.getCache().matches.length) || 0;
    btn.disabled = true;
    btn.classList.add('is-loading');
    status.textContent = '正在向官方接口请求最新赛程…';
    state.resultCache = {};
    try {
      await Promise.all([
        SP.load(true),
        (window.STORE ? window.STORE.load(true) : Promise.resolve()),
      ]);
    } catch (e) {}
    btn.disabled = false;
    btn.classList.remove('is-loading');
    renderFiltersBar(); // 联赛列表可能变化，重建筛选栏
    renderStatus(); renderModelStatus(); render();
    const c = SP.getCache();
    const nowText = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const stamp = c && c.lastUpdate ? new Date(c.lastUpdate).toLocaleString('zh-CN', { hour12: false }) : '—';
    const diff = c ? c.matches.length - before : 0;
    const diffText = diff ? `（较上次 ${diff > 0 ? '+' : ''}${diff}）` : '';
    if (c && c.source === 'live') {
      status.innerHTML = `<span class="ok">● 已从官方接口刷新</span>　共 ${c.matches.length} 场${diffText}　本次刷新 ${esc(nowText)}　数据更新 ${esc(stamp)}`;
    } else if (c && c.source === 'snapshot') {
      status.innerHTML = `<span class="warn">● 官方接口无法直连，已重新拉取真实赛程快照</span>　共 ${c.matches.length} 场${diffText}　本次刷新 ${esc(nowText)}　快照生成 ${esc(stamp)}`;
    } else if (c) {
      status.innerHTML = `<span class="warn">● 刷新失败</span>　${esc(c.error || '赛事暂未连接')}　本次尝试 ${esc(nowText)}`;
    }
  });

  (async function init() {
    renderStatus();
    try {
      await Promise.all([
        SP.load(),
        (window.STORE ? window.STORE.load() : Promise.resolve()),
      ]);
    } catch (e) {}
    renderFiltersBar(); // 渲染搜索框 / 联赛筛选（持久容器，只建一次）
    renderStatus();
    renderModelStatus();
    render();
    initHistory();
  })();
})();
