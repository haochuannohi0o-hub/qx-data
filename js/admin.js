/* 独立预测后台：不加载主预测应用，只读取当前账号或管理员可见的数据。 */
(function () {
  const state = { predictions: [], questions: [], filtered: [], loadSeq: 0 };
  const $ = id => document.getElementById(id);
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (v, digits = 2) => v == null || !isFinite(v) ? '暂无' : (v * 100).toFixed(digits) + '%';
  const shortRelease = id => String(id || '—').replace('time-split-v2-', 'v2-');
  function dateTime(value) {
    if (!value) return '—';
    const d = new Date(value); return isNaN(d) ? String(value) : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  function localDay(d) { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; }
  function showError(error) { $('data-error').textContent = error ? (error.message || String(error)) : ''; $('data-error').classList.toggle('hidden', !error); }

  async function loadData() {
    const user = ACCOUNT.getUser();
    if (!user) return;
    const seq = ++state.loadSeq;
    showError(null);
    try {
      const [predictions, questions] = await Promise.all([HISTORY.listPredictions(), HISTORY.listQuestions()]);
      if (seq !== state.loadSeq) return;
      state.predictions = predictions; state.questions = questions;
      buildFilterOptions(); applyFilters(); renderOverview(); renderQuestions(); renderModels();
      $('scope-badge').textContent = ACCOUNT.isAdmin() ? '管理员 · 全站汇总' : '我的记录';
      $('scope-note').textContent = `${ACCOUNT.isAdmin() ? '全站可见记录' : '当前账号记录'} · 从本版本上线后开始统计，旧版历史不会补记。`;
    } catch (e) { showError(e); }
  }
  function renderAuth() {
    const user = ACCOUNT.getUser();
    $('login-view').classList.toggle('hidden', !!user);
    $('dashboard').classList.toggle('hidden', !user);
    $('header-logout').classList.toggle('hidden', !user);
    $('header-user').textContent = user ? (user.email || user.id) : '未登录';
    if (!user) { state.loadSeq++; state.predictions = []; state.questions = []; }
    else loadData();
  }
  function kpi(label, value, note) { return `<article class="kpi"><span>${esc(label)}</span><strong>${esc(value)}</strong><small>${esc(note || '')}</small></article>`; }
  function renderOverview() {
    const p = state.predictions, q = state.questions, now = Date.now();
    const within = (row, days) => now - new Date(row.created_at).getTime() <= days * 86400000;
    const settled = p.filter(x => x.settlement.status === 'settled');
    const unique = new Set(p.map(x => x.match_key)).size;
    const activeDays = new Set([...p, ...q].map(x => localDay(x.created_at))).size;
    const cards = [
      kpi('累计提问', q.length, `近 7 天 ${q.filter(x => within(x, 7)).length}`),
      kpi('主动预测', p.length, `近 7 天 ${p.filter(x => within(x, 7)).length}`),
      kpi('独立比赛', unique, `${activeDays} 个活跃天数`),
      kpi('已核销', settled.length, `待核销 ${p.filter(x => x.settlement.status === 'pending').length}`),
      kpi('近 30 天提问', q.filter(x => within(x, 30)).length, `近 30 天预测 ${p.filter(x => within(x, 30)).length}`),
    ];
    if (ACCOUNT.isAdmin()) cards.push(kpi('涉及账号', new Set([...p, ...q].map(x => x.user_id)).size, '按有记录账号去重'));
    $('kpi-grid').innerHTML = cards.join('');
    renderLiveMetrics(settled); renderSettlement(p); renderActivity(p, q);
  }
  function metricCard(label, hits, n) {
    return `<article class="accuracy-card"><span>${esc(label)}</span><strong>${n ? pct(hits / n) : '暂无'}</strong><small>${n ? `${hits} / ${n} 场命中` : '没有已核销样本'}</small></article>`;
  }
  function renderLiveMetrics(settled) {
    const hit = fn => settled.filter(fn).length;
    const hf = settled.filter(x => x.settlement.hitHalfFull !== null);
    $('live-metrics').innerHTML = [
      metricCard('胜平负首选', hit(x => x.settlement.hit1x2), settled.length),
      metricCard('比分 Top1', hit(x => x.settlement.hitScoreTop1), settled.length),
      metricCard('比分 Top3', hit(x => x.settlement.hitScoreTop3), settled.length),
      metricCard('半场走势首选', hf.filter(x => x.settlement.hitHalfFull).length, hf.length),
    ].join('');
  }
  function renderSettlement(rows) {
    const statuses = [
      ['settled', '已核销'], ['pending', '待核销'], ['uncovered', '赛果源未覆盖'], ['ambiguous', '匹配歧义'],
    ];
    const counts = statuses.map(([key, label]) => ({ key, label, n: rows.filter(x => x.settlement.status === key).length }));
    const settled = counts[0].n, rate = rows.length ? settled / rows.length : null;
    $('settlement-stats').innerHTML = `<div class="settlement-rate"><strong>${pct(rate, 1)}</strong><span>快照核销率</span></div><div class="settlement-list">${counts.map(x => `<div><span><i class="status-dot ${x.key}"></i>${x.label}</span><b>${x.n}</b></div>`).join('')}</div>`;
  }
  function renderActivity(predictions, questions) {
    const days = [], today = new Date();
    for (let i = 13; i >= 0; i--) { const d = new Date(today); d.setDate(today.getDate() - i); days.push(localDay(d)); }
    const data = days.map(day => ({ day, q: questions.filter(x => localDay(x.created_at) === day).length, p: predictions.filter(x => localDay(x.created_at) === day).length }));
    const max = Math.max(1, ...data.flatMap(x => [x.q, x.p]));
    $('activity-chart').innerHTML = data.map(x => `<div class="activity-day" title="${esc(x.day)}：提问 ${x.q}，预测 ${x.p}"><div class="activity-bars"><i class="bar-q" style="height:${Math.max(x.q ? 5 : 0, x.q / max * 100)}%"></i><i class="bar-p" style="height:${Math.max(x.p ? 5 : 0, x.p / max * 100)}%"></i></div><span>${esc(x.day.slice(5))}</span></div>`).join('');
  }
  function buildFilterOptions() {
    const league = $('filter-league').value, release = $('filter-release').value;
    const leagues = Array.from(new Set(state.predictions.map(x => x.league).filter(Boolean))).sort();
    const releases = Array.from(new Set(state.predictions.map(x => x.model_release).filter(Boolean))).sort();
    $('filter-league').innerHTML = '<option value="">全部联赛</option>' + leagues.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join('');
    $('filter-release').innerHTML = '<option value="">全部版本</option>' + releases.map(x => `<option value="${esc(x)}">${esc(shortRelease(x))}</option>`).join('');
    $('filter-league').value = league; $('filter-release').value = release;
  }
  function applyFilters() {
    const from = $('filter-from').value, to = $('filter-to').value, league = $('filter-league').value, release = $('filter-release').value, status = $('filter-status').value;
    state.filtered = state.predictions.filter(x => {
      const day = x.match_date || localDay(x.created_at);
      return (!from || day >= from) && (!to || day <= to) && (!league || x.league === league) && (!release || x.model_release === release) && (!status || x.settlement.status === status);
    });
    renderPredictions();
  }
  function hitBadge(label, hit) { return `<span class="hit-badge ${hit ? 'hit' : 'miss'}">${esc(label)} ${hit ? '中' : '未中'}</span>`; }
  function renderPredictions() {
    const rows = state.filtered.slice(0, 300);
    $('prediction-count').textContent = `共 ${state.filtered.length} 条${state.filtered.length > 300 ? ' · 显示前 300 条' : ''}`;
    $('prediction-empty').classList.toggle('hidden', !!rows.length);
    $('prediction-rows').innerHTML = rows.map(x => {
      const p = x.prediction || {}, s = x.settlement, scores = (p.scoreTop || []).map(v => v.score).join(' / ') || '—';
      const actual = s.status === 'settled' ? `<b>${esc(s.score)}</b><small>${s.half ? `半场 ${s.half.h}-${s.half.a}` : '半场暂无'}</small>` : '<span class="muted">尚无实际赛果</span>';
      const hits = s.status === 'settled' ? `${hitBadge('胜平负', s.hit1x2)}${hitBadge('比分1', s.hitScoreTop1)}${hitBadge('比分3', s.hitScoreTop3)}${s.hitHalfFull === null ? '' : hitBadge('半场走势', s.hitHalfFull)}` : '—';
      return `<tr><td data-label="比赛"><b>${esc(x.home_name)} vs ${esc(x.away_name)}</b><small>${esc(x.league || '—')} · ${esc(x.match_date || '日期待定')} · ${dateTime(x.captured_at)}记录</small></td><td data-label="赛前首选"><b>${esc(p.pick1x2 || '—')} ${pct(p.confidence, 1)}</b><small>比分 ${esc(scores)}<br>半场走势 ${esc(p.halfFull && p.halfFull.label || '—')}</small></td><td data-label="实际赛果">${actual}</td><td data-label="命中项"><div class="hit-list">${hits}</div></td><td data-label="状态"><span class="status-pill ${esc(s.status)}">${esc(s.label)}</span><small title="${esc(x.model_release)}">${esc(shortRelease(x.model_release))}</small></td></tr>`;
    }).join('');
  }
  function renderQuestions() {
    const list = $('question-list'); list.textContent = '';
    const rows = state.questions.slice(0, 300);
    $('question-count').textContent = `共 ${state.questions.length} 条${state.questions.length > 300 ? ' · 显示前 300 条' : ''}`;
    $('question-empty').classList.toggle('hidden', !!rows.length);
    rows.forEach(row => {
      const details = document.createElement('details'); details.className = 'question-item';
      const summary = document.createElement('summary');
      const question = document.createElement('span'); question.textContent = row.question;
      const time = document.createElement('time'); time.textContent = dateTime(row.created_at);
      summary.append(question, time);
      const answer = document.createElement('pre'); answer.textContent = row.answer;
      const meta = document.createElement('small'); meta.textContent = `${shortRelease(row.model_release)}${row.match_key ? ' · ' + row.match_key : ''}`;
      details.append(summary, answer, meta); list.appendChild(details);
    });
  }
  function versionCard(title, version) {
    if (!version) return `<article class="panel version-card"><p class="eyebrow">${esc(title)}</p><h2>暂无上一版本</h2><p class="muted">首个时间外版本不虚构环比提升。</p></article>`;
    const m = version.test.metrics;
    return `<article class="panel version-card"><p class="eyebrow">${esc(title)}</p><h2>${esc(shortRelease(version.releaseId))}</h2><p class="version-id">${esc(version.releaseId)}</p><div class="version-metrics"><div><span>胜平负</span><b>${pct(m.accuracy1x2)}</b></div><div><span>比分 Top1</span><b>${pct(m.scoreTop1Coverage)}</b></div><div><span>比分 Top3</span><b>${pct(m.scoreTop3Coverage)}</b></div><div><span>半场走势</span><b>${pct(m.halfFullTop1Hit)}</b></div></div><p class="muted">锁箱 ${version.test.n} 场 · Log Loss ${m.logLoss == null ? '—' : m.logLoss.toFixed(4)} · Brier ${m.brier == null ? '—' : m.brier.toFixed(4)}</p></article>`;
  }
  function renderModels() {
    const data = STORE.getMetrics(), current = data.current, previous = data.previous;
    if (!current) { $('model-versions').textContent = '模型版本指标暂不可用'; return; }
    const cmp = data.comparison;
    let deltaHTML = '<p>首个可信时间外版本，暂无可比较的上一版。</p>';
    if (cmp && cmp.commonN && cmp.deltas) {
      const labels = [['accuracy1x2', '胜平负'], ['scoreTop1Coverage', '比分 Top1'], ['scoreTop3Coverage', '比分 Top3'], ['halfFullTop1Hit', '半场走势']];
      deltaHTML = `<p>两版共同锁箱样本 <b>${cmp.commonN}</b> 场，以下均为当前版减上一版：</p><div class="delta-grid">${labels.map(([key, label]) => { const d = cmp.deltas[key] * 100; return `<div><span>${label}</span><strong class="${d > 0 ? 'positive' : d < 0 ? 'negative' : ''}">${d > 0 ? '+' : ''}${d.toFixed(2)}</strong><small>个百分点</small></div>`; }).join('')}</div>`;
    } else if (previous) deltaHTML = '<p>两版没有共同锁箱比赛，暂不计算准确率提升。</p>';
    const split = current.split || {};
    const splitHTML = ['train', 'validation', 'test'].map(key => { const s = split[key] || {}; const label = { train: '训练集 60%', validation: '验证集 20%', test: '锁箱测试 20%' }[key]; return `<div><span>${label}</span><b>${s.n || 0} 场</b><small>${esc(s.from || '—')} 至 ${esc(s.to || '—')}</small></div>`; }).join('');
    const rejected = current.rejected || [];
    const history = (data.history || []).slice(-10).reverse();
    const historyHTML = `<section class="panel"><p class="eyebrow">DAILY TRAINING</p><h2>每日训练记录</h2><p class="muted">每天按最新赛果重新拟合；只有验证集改善才会切换参数，否则保留原参数。</p>${history.length ? `<div class="history-list">${history.map(h => `<div class="history-row"><b>${esc(h.date)}</b><span>${h.testN || 0} 场锁箱</span><span>胜平负 ${pct(h.metrics && h.metrics.accuracy1x2)}</span><small>${esc((h.releaseId || '').slice(0, 20))}</small></div>`).join('')}</div>` : '<p class="muted">暂无训练记录，等待每日管道运行。</p>'}</section>`;
    $('model-versions').innerHTML = `<div class="version-grid">${versionCard('CURRENT · 当前版', current)}${versionCard('PREVIOUS · 上一版', previous)}</div><section class="panel comparison-panel"><p class="eyebrow">SAME-MATCH COMPARISON</p><h2>较上一版变化</h2>${deltaHTML}</section>${historyHTML}<section class="panel"><p class="eyebrow">TIME SPLIT</p><h2>时间切分与验收</h2><p class="muted">${esc(data.methodology || '')}</p><div class="split-grid">${splitHTML}</div><h3>被拒绝的候选</h3>${rejected.length ? `<ul class="rejected-list">${rejected.map(x => `<li><b>${esc(x.candidate)}</b>：${esc(x.reason)}</li>`).join('')}</ul>` : '<p class="muted">无额外拒绝记录；未改善的候选不会发布。</p>'}</section><section class="panel legacy-note"><h3>旧版口径提醒</h3><p>旧版 2252 场同样本训练评估：胜平负 54.13%。它与当前时间外锁箱指标不可直接相减。</p></section>`;
  }
  function exportJSON() {
    const stripOdds = rows => rows.map(({ odds, odds_hash, ...rest }) => rest);
    const payload = { exportedAt: new Date().toISOString(), scope: ACCOUNT.isAdmin() ? 'admin-visible' : 'mine', filters: { from: $('filter-from').value, to: $('filter-to').value, league: $('filter-league').value, release: $('filter-release').value, status: $('filter-status').value }, predictions: stripOdds(state.filtered), questions: state.questions };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `预测复盘_${localDay(new Date())}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function bind() {
    $('admin-login-form').addEventListener('submit', async e => {
      e.preventDefault(); $('login-message').textContent = '正在发送…';
      try { await ACCOUNT.signIn($('admin-email').value); $('login-message').textContent = '登录链接已发送，请在邮箱中打开。'; }
      catch (err) { $('login-message').textContent = err.message || '发送失败'; }
    });
    $('header-logout').addEventListener('click', async () => { if (!confirm('确定退出当前账号？')) return; try { await ACCOUNT.signOut(); } catch (e) { showError(e); } });
    $('refresh-data').addEventListener('click', async () => { await STORE.load(true); await HISTORY.flush(); await loadData(); renderModels(); });
    $('export-data').addEventListener('click', exportJSON);
    $('clear-mine').addEventListener('click', async () => {
      if (!confirm('确定清空当前账号的全部问答和预测历史？此操作不可恢复。')) return;
      try { await HISTORY.clearMine(); await loadData(); } catch (e) { showError(e); }
    });
    document.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => {
      document.querySelectorAll('[data-tab]').forEach(x => x.classList.toggle('active', x === button));
      document.querySelectorAll('.tab-panel').forEach(x => x.classList.add('hidden'));
      $('tab-' + button.dataset.tab).classList.remove('hidden');
    }));
    ['filter-from', 'filter-to', 'filter-league', 'filter-release', 'filter-status'].forEach(id => $(id).addEventListener('change', applyFilters));
    $('reset-filters').addEventListener('click', () => { ['filter-from', 'filter-to', 'filter-league', 'filter-release', 'filter-status'].forEach(id => { $(id).value = ''; }); applyFilters(); });
  }
  (async function init() {
    bind(); ACCOUNT.onChange(renderAuth);
    if (!ACCOUNT.isConfigured()) $('login-message').textContent = '跨设备同步尚未配置：需要 Supabase Project URL 与 anon public key。';
    await HISTORY.init(); renderAuth();
  })().catch(showError);
})();
