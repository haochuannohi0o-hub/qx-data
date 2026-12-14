/* 绿茵智算 - 界面渲染与交互（娱乐向赛事推演） */
(function () {
  const DATA = window.FOOTBALL_DATA;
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
      state.resultCache[m.id] = r;
      return r;
    }
    const r = MODEL.predictFromOdds({
      homeName: m.homeAll || m.home, awayName: m.awayAll || m.away,
      hOdd: m.had && m.had.h, dOdd: m.had && m.had.d, aOdd: m.had && m.had.a,
      hcGoalLine: m.hhad && m.hhad.goalLine,
      hcH: m.hhad && m.hhad.h, hcD: m.hhad && m.hhad.d, hcA: m.hhad && m.hhad.a,
      meta: { league: m.league, date: m.date, time: m.time },
      intelMissing, rho: modelConfig.rho, secondHalfShare: modelConfig.secondHalfShare,
    });
    r.modelRelease = window.HISTORY ? HISTORY.releaseId() : 'legacy-unversioned';
    r._intel = intel;
    r._intelMissing = intelMissing;
    state.resultCache[m.id] = r;
    return r;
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
      const qq = q.trim().toLowerCase();
      if (qq) list = list.filter(m => (m.home + m.away + m.league).toLowerCase().includes(qq));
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
    el.innerHTML = `<span class="metric-strong">样本外回测 ${accuracy == null ? '暂无' : (accuracy * 100).toFixed(2) + '%'}</span><span>${current.test.n} 场 · ${esc(deltaText)}</span><span id="live-status">本账号实盘：${ACCOUNT.getUser() ? '统计中…' : '登录后查看'}</span>`;
    const user = ACCOUNT.getUser();
    if (user && window.HISTORY) {
      HISTORY.listPredictions({ scope: 'mine' }).then(rows => {
        if (ACCOUNT.getUser() && ACCOUNT.getUser().id !== user.id) return;
        const live = document.getElementById('live-status'); if (!live) return;
        const settled = rows.filter(r => r.settlement.status === 'settled');
        const hits = settled.filter(r => r.settlement.hit1x2).length;
        live.textContent = `本账号实盘：${settled.length ? (hits / settled.length * 100).toFixed(2) + '% · ' + settled.length + ' 场' : '暂无已核销样本'}`;
      }).catch(() => { const live = document.getElementById('live-status'); if (live) live.textContent = '本账号实盘：读取失败'; });
    }
  }

  function renderAccount() {
    const btn = document.getElementById('account-btn'), user = ACCOUNT.getUser();
    btn.textContent = user ? '账号已同步' : '登录同步';
    const form = document.getElementById('login-form'), box = document.getElementById('account-user');
    form.classList.toggle('hidden', !!user); box.classList.toggle('hidden', !user);
    if (user) {
      box.innerHTML = '<div class="account-user-row"><span id="account-email"></span><button class="btn ghost sm" id="logout-btn" type="button">退出</button></div><a href="admin.html" class="btn primary">打开我的预测后台</a>';
      document.getElementById('account-email').textContent = user.email || user.id;
      document.getElementById('logout-btn').addEventListener('click', async () => {
        if (!window.confirm('确定退出当前账号？未同步的少量记录会保留在本机。')) return;
        try { await ACCOUNT.signOut(); } catch (e) { document.getElementById('account-message').textContent = e.message; }
      });
    }
  }

  function setupAccount() {
    const modal = document.getElementById('account-modal');
    document.getElementById('account-btn').addEventListener('click', () => { renderAccount(); modal.classList.remove('hidden'); });
    document.getElementById('account-close').addEventListener('click', () => modal.classList.add('hidden'));
    modal.addEventListener('click', e => { if (e.target === modal) modal.classList.add('hidden'); });
    document.getElementById('login-form').addEventListener('submit', async e => {
      e.preventDefault();
      const msg = document.getElementById('account-message'), email = document.getElementById('login-email').value;
      msg.textContent = '正在发送…';
      try { await ACCOUNT.signIn(email); msg.textContent = '登录链接已发送，请在邮箱中打开。'; }
      catch (err) { msg.textContent = err.message || '发送失败'; }
    });
    ACCOUNT.onChange(() => { renderAccount(); renderModelStatus(); });
    HISTORY.init().then(() => { renderAccount(); renderModelStatus(); }).catch(e => { document.getElementById('account-message').textContent = e.message || '同步初始化失败'; });
  }

  // ---------- 筛选栏（独立持久容器，不随表格重建，避免输入失焦 / 条件被清空） ----------
  function updateFilterHint() {
    const hint = document.getElementById('filter-hint');
    if (hint) hint.textContent = `匹配 ${filtered().length} 场`;
  }

  function renderFiltersBar() {
    const ls = leagues();
    filtersEl.innerHTML = `<div class="filters">
      <select id="league-filter"><option value="">全部联赛</option>${ls.map(l => `<option value="${esc(l)}" ${state.filters.league === l ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      <input id="search-filter" type="text" placeholder="搜索球队 / 联赛（如 拜仁、德甲）…" value="${esc(state.filters.q)}" />
      <span class="filter-hint" id="filter-hint"></span>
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
    if (groups.length) {
      html += `<div class="group-tools"><button id="toggle-all" class="btn ghost sm">收起全部 ▲</button></div>`;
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
        html += `<tr data-id="${m.id}">
          <td class="col-info">${esc(m.league)}<span class="lg">${esc((m.time || '').slice(0, 5))} 开赛</span></td>
          <td class="col-team">
            <span class="home">${esc(m.home)}</span> <span class="rank">${esc(m.homeRank || '')}</span>
            <span class="vs">VS</span>
            <span class="away">${esc(m.away)}</span> <span class="rank">${esc(m.awayRank || '')}</span>
          </td>
          <td>${r ? `<div class="ai-toppick" data-ai="${m.id}" data-pick="${esc(r.topPick.pick1x2)}" data-score="${esc(r.topPick.topScore)}" data-hf="${esc(r.topPick.topHalfFull)}" data-tier="${esc(r.topPick.tier)}">
            <div class="tp-pick tier-${esc(r.topPick.tier)}">${esc(r.topPick.pick1x2)} <span class="tp-tier">${esc(r.topPick.tier)}</span></div>
            <div class="tp-sub">比分 <b>${esc(r.topPick.topScore)}</b> <span class="muted">${pct(r.topPick.topScoreP)}%</span></div>
            <div class="tp-sub">半场走势 <b>${esc(r.topPick.topHalfFull)}</b></div>
            <div class="tp-conf">倾向度 ${pct(r.confidence)}%${r.calibrated ? ' · 已校准' : ''}</div>
          </div>` : '<span class="muted">推演数据未就绪</span>'}</td>
        </tr>`;
      });
      html += `</tbody></table></div></div>`;
    });
    html += '</div>';
    app.innerHTML = html;
    // 日期分组展开/收起
    let allCollapsed = false;
    const toggleAll = document.getElementById('toggle-all');
    if (toggleAll) toggleAll.addEventListener('click', () => {
      allCollapsed = !allCollapsed;
      app.querySelectorAll('.date-group').forEach(gr => gr.classList.toggle('collapsed', allCollapsed));
      toggleAll.textContent = allCollapsed ? '展开全部 ▼' : '收起全部 ▲';
    });
    app.querySelectorAll('.date-head').forEach(h => h.addEventListener('click', () => {
      h.parentElement.classList.toggle('collapsed');
    }));
    app.querySelectorAll('[data-ai]').forEach(el => el.addEventListener('click', () => {
      const m = SP.getMatches().find(x => String(x.id) === el.dataset.ai);
      if (m) openModal(m);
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
    html += '<div class="mini-grid">';
    list.forEach(m => {
      const r = getResult(m);
      let items = '';
      if (type === 'score') {
        items = r.scores.slice(0, 3).map((s, i) => `<div class="mini-item ${i === 0 ? 'top' : ''}"><b>${s.score}</b> ${pct(s.p)}%</div>`).join('');
      } else {
        items = r.halfFull.slice(0, 3).map((h, i) => `<div class="mini-item ${i === 0 ? 'top' : ''}"><b>${h.label}</b> ${pct(h.p)}%</div>`).join('');
      }
      html += `<div class="mini-card" data-id="${m.id}">
        <div class="mini-head"><span>${esc(m.league)}</span><span>${esc((m.time || '').slice(0, 5))}</span></div>
        <div class="mini-teams">${esc(m.home)} <span class="muted">vs</span> ${esc(m.away)}</div>
        <div class="mini-list">${items}</div>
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
  function toppickCard(r) {
    const tp = r.topPick || {};
    return `<div class="toppick-card">
      <div class="tpc-title">⚡ AI 首选 · 最可能赛果</div>
      <div class="tpc-grid">
        <div class="tpc-item"><div class="tpc-k">胜平负倾向</div><div class="tpc-v tier-${esc(tp.tier)}">${esc(tp.pick1x2)} <span>${esc(tp.tier)}</span></div></div>
        <div class="tpc-item"><div class="tpc-k">最可能比分</div><div class="tpc-v">${esc(tp.topScore)} <span class="muted">${pct(tp.topScoreP)}%</span></div></div>
        <div class="tpc-item"><div class="tpc-k">半场走势</div><div class="tpc-v">${esc(tp.topHalfFull)} <span class="muted">${pct(tp.topHalfFullP)}%</span></div></div>
        <div class="tpc-item"><div class="tpc-k">推演信心</div><div class="tpc-v">${pct(r.confidence)}%</div></div>
      </div>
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
    return `<div class="panel"><h3>球队情报 <span class="muted">（来自 football-data.org，缺失即暂缺）</span></h3>
      <table class="intel-table">
        <tr><th>场地</th><td colspan="2">${mi(venue)}</td></tr>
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
      <div class="panel"><h3>胜平负趣味概率</h3>${bar}</div>
      <div class="grid2">
        <div class="panel"><h3>比分概率 Top 9 <span class="muted">（模型推演）</span></h3><div class="score-grid">${scoreCells}</div></div>
        <div class="panel"><h3>半场走势 9 结果 <span class="muted">（模型推演）</span></h3><div class="halffull">${hfCells}</div></div>
      </div>
      <div class="panel"><h3>趣味参考</h3>
        <div class="recommend">
          <div class="rec-item"><div class="rt">胜平负倾向</div><div class="rv">${plan.oneXtwo[0].label}</div><div class="rp">${rec1x2}</div></div>
          <div class="rec-item"><div class="rt">比分</div><div class="rv">${plan.scores[0].score}</div><div class="rp">${recScore}</div></div>
          <div class="rec-item"><div class="rt">半场走势</div><div class="rv">${plan.halfFull[0].label}</div><div class="rp">${recHF}</div></div>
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

  // ---------- 自定义预测 ----------
  function renderPredictor() {
    app.innerHTML = `<div class="view">
      <div class="predictor-card">
        <div class="team-pick"><label>主队</label><select id="home-select"></select></div>
        <div class="vs">VS</div>
        <div class="team-pick"><label>客队</label><select id="away-select"></select></div>
        <button id="run-predict" class="btn primary">开始推演</button>
      </div>
      <div id="predictor-result"></div>
    </div>`;
    const hs = document.getElementById('home-select'), as = document.getElementById('away-select');
    const groups = {};
    DATA.teams.forEach(t => { (groups[t.league] = groups[t.league] || []).push(t); });
    Object.keys(groups).sort().forEach(lg => {
      const hg = document.createElement('optgroup'); hg.label = lg;
      const ag = document.createElement('optgroup'); ag.label = lg;
      groups[lg].forEach(t => {
        hs.appendChild(new Option(t.name, t.id));
        as.appendChild(new Option(t.name, t.id));
      });
    });
    hs.value = 'ars'; as.value = 'mun';
    function run(shouldRecord = false) {
      const h = DATA.teamById[hs.value], a = DATA.teamById[as.value];
      if (!h || !a || h.id === a.id) { document.getElementById('predictor-result').innerHTML = '<div class="empty">请选择两支不同球队</div>'; return; }
      const modelConfig = window.HISTORY ? HISTORY.modelConfig() : {};
      const r = MODEL.predict(h, a, modelConfig);
      r.modelRelease = window.HISTORY ? HISTORY.releaseId() : 'legacy-unversioned';
      const fake = { league: '自定义', date: '自定义对阵', time: '', home: h.name, away: a.name, homeAll: h.name, awayAll: a.name };
      document.getElementById('predictor-result').innerHTML = analysisHTML(r, fake);
      if (shouldRecord && window.HISTORY) HISTORY.recordPrediction(fake, r, 'custom');
    }
    document.getElementById('run-predict').addEventListener('click', () => run(true));
    run(false);
  }

  // ---------- AI 助手 ----------
  function renderChat() {
    app.innerHTML = `<div class="view chat-view">
      <div id="chat-log" class="chat-log"></div>
      <div class="chips" id="chat-chips"></div>
      <form id="chat-form" class="chat-form">
        <input id="chat-input" type="text" placeholder="问：拜仁 vs 科隆胜率多少 / 皇马半场走势怎么看" autocomplete="off" />
        <button class="btn primary" type="submit">发送</button>
      </form>
    </div>`;
    const log = document.getElementById('chat-log');
    const form = document.getElementById('chat-form');
    const input = document.getElementById('chat-input');
    const chipsBox = document.getElementById('chat-chips');
    function add(role, text) { const d = document.createElement('div'); d.className = 'msg ' + role; d.textContent = text; log.appendChild(d); log.scrollTop = log.scrollHeight; }

    // 快捷问题：取前两场真实赛事 + 通用
    const real = SP.getMatches().slice(0, 2);
    const chips = [
      ...real.map(m => `${m.home} vs ${m.away} 胜率多少`),
      ...real.map(m => `${m.home} vs ${m.away} 比分怎么看`),
      '皇马 vs 巴萨 半场走势',
    ].filter(Boolean).slice(0, 5);
    chips.forEach(c => {
      const b = document.createElement('button'); b.className = 'chip'; b.textContent = c;
      b.addEventListener('click', () => { input.value = c; form.requestSubmit(); });
      chipsBox.appendChild(b);
    });

    add('ai', AI.chat('').text);
    form.addEventListener('submit', e => {
      e.preventDefault();
      const q = input.value.trim(); if (!q) return;
      add('user', q); input.value = '';
      const t = document.createElement('div'); t.className = 'msg ai'; t.textContent = 'AI 正在推演…'; log.appendChild(t); log.scrollTop = log.scrollHeight;
      setTimeout(() => {
        const response = AI.chat(q);
        t.remove(); add('ai', response.text);
        if (window.HISTORY) HISTORY.recordQuestion(q, response);
      }, 350);
    });
  }

  // 只刷新内容区（#app），不重建筛选栏 → 搜索时输入框不丢焦点、条件不被清空
  function renderContent() {
    if (state.view === 'spf') renderSPF();
    else if (state.view === 'score') renderMiniCards('score');
    else if (state.view === 'halffull') renderMiniCards('halffull');
    else if (state.view === 'chat') renderChat();
    else if (state.view === 'predictor') renderPredictor();
    updateFilterHint();
  }

  function render() {
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === state.view));
    // AI 助手 / 自定义预测 页不需要筛选栏
    const showFilters = (state.view === 'spf' || state.view === 'score' || state.view === 'halffull');
    filtersEl.style.display = showFilters ? '' : 'none';
    renderContent();
  }

  // ---------- 启动 ----------
  document.querySelectorAll('.nav-btn').forEach(b => b.addEventListener('click', () => { state.view = b.dataset.view; render(); }));
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
  document.getElementById('refresh-btn').addEventListener('click', async () => {
    document.getElementById('status-text').textContent = '刷新中…';
    state.resultCache = {};
    try {
      await Promise.all([
        SP.load(true),
        (window.STORE ? window.STORE.load(true) : Promise.resolve()),
      ]);
    } catch (e) {}
    renderFiltersBar(); // 联赛列表可能变化，重建筛选栏
    renderStatus(); renderModelStatus(); render();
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
    setupAccount();
  })();
})();
