/* 预测快照、问答与赛果核销。云端由 RLS 隔离，未登录仅保留少量待同步记录。 */
window.HISTORY = (function () {
  const PENDING_KEY = 'football.pending.v2';
  let ready = null, syncing = false;
  function results() { return window.STORE ? STORE.getResults() : {}; }
  function metrics() { return window.STORE ? STORE.getMetrics() : {}; }
  function releaseId() { return (metrics().current && metrics().current.releaseId) || 'legacy-unversioned'; }
  function hash(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  function norm(s) { return String(s || '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, ''); }
  function canonical(name) {
    const n = String(name || '').trim(), aliases = results().aliases || {};
    return aliases[n] || n;
  }
  function leagueCode(league) {
    const r = results(), codes = Object.values(r.leagueMap || {});
    return (r.leagueMap || {})[league] || (codes.includes(league) ? league : null);
  }
  function dateOf(match) {
    const d = String(match && match.date || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
  }
  function namesOf(match, result) {
    return {
      home: (match && (match.homeAll || match.home)) || (match && match.homeTeam && match.homeTeam.name) || (result && result.home && result.home.name) || '未命名主队',
      away: (match && (match.awayAll || match.away)) || (match && match.awayTeam && match.awayTeam.name) || (result && result.away && result.away.name) || '未命名客队',
    };
  }
  function matchKeyOf(match, result) {
    const names = namesOf(match, result), league = match && (match.league || match.leagueAll);
    return [leagueCode(league) || norm(league || 'custom'), dateOf(match) || 'no-date', norm(canonical(names.home)), norm(canonical(names.away))].join('|');
  }
  function pendingRead() { try { return JSON.parse(localStorage.getItem(PENDING_KEY)) || { predictions: [], questions: [] }; } catch (e) { return { predictions: [], questions: [] }; } }
  function pendingWrite(value) { try { localStorage.setItem(PENDING_KEY, JSON.stringify({ predictions: value.predictions.slice(-20), questions: value.questions.slice(-20) })); } catch (e) {} }
  function queuePrediction(row) {
    const p = pendingRead();
    if (!p.predictions.some(x => x.dedup_key === row.dedup_key)) p.predictions.push(row);
    pendingWrite(p);
  }
  function queueQuestion(row) { const p = pendingRead(); p.questions.push(row); pendingWrite(p); }
  function modelConfig() { return (metrics().current && metrics().current.modelConfig) || {}; }
  function makeSnapshot(match, result, source) {
    if (!result || !result.r1x2) return null;
    const names = namesOf(match, result), date = dateOf(match), matchKey = matchKeyOf(match, result);
    const odds = result.market && result.market.odds ? result.market.odds : null;
    const oddsHash = hash(odds ? [odds.h, odds.d, odds.a].join('|') : 'no-odds');
    const time = match && match.time ? String(match.time).slice(0, 5) : null;
    let kickoff = null;
    if (date && /^\d{2}:\d{2}$/.test(time || '')) {
      const d = new Date(`${date}T${time}:00+08:00`); if (!isNaN(d)) kickoff = d.toISOString();
    }
    return {
      dedup_key: [matchKey, releaseId(), oddsHash, source || 'detail'].join('|'), match_key: matchKey,
      source: source || 'detail', source_match_id: match && match.id != null ? String(match.id) : null,
      league: match && (match.league || match.leagueAll) || '自定义', match_date: date, kickoff,
      home_name: names.home, away_name: names.away, odds, odds_hash: oddsHash, model_release: releaseId(),
      prediction: {
        pick1x2: result.pick1x2, confidence: result.confidence, probabilities: result.r1x2,
        scoreTop: (result.scores || []).slice(0, 3).map(s => ({ score: s.score, p: s.p })),
        halfFull: result.halfFull && result.halfFull[0] ? { key: result.halfFull[0].key, label: result.halfFull[0].label, p: result.halfFull[0].p } : null,
        expectedGoals: { home: result.xgH, away: result.xgA }, modelParams: { rho: modelConfig().rho ?? -0.13, secondHalfShare: modelConfig().secondHalfShare ?? 0.5, goalsScale: modelConfig().goalsScale ?? 1 },
      },
      captured_at: new Date().toISOString(),
    };
  }
  async function insertSnapshot(row) {
    const client = ACCOUNT.getClient(), user = ACCOUNT.getUser();
    if (!client || !user) { queuePrediction(row); return { queued: true, snapshot: row }; }
    const { error } = await client.from('prediction_snapshots').upsert({ ...row, user_id: user.id }, { onConflict: 'user_id,dedup_key', ignoreDuplicates: true });
    if (error) { queuePrediction(row); return { queued: true, error, snapshot: row }; }
    return { queued: false, snapshot: row };
  }
  async function recordPrediction(match, result, source) {
    const row = makeSnapshot(match, result, source);
    if (!row) return null;
    try { return await insertSnapshot(row); } catch (e) { queuePrediction(row); return { queued: true, error: e, snapshot: row }; }
  }
  async function recordQuestion(question, response) {
    if (!question || !response || !response.text) return;
    let snapshot = null;
    if (response.result) {
      const match = response.match || response.fixture || { league: '自定义问答', date: null };
      snapshot = makeSnapshot(match, response.result, 'chat');
      if (snapshot) await insertSnapshot(snapshot);
    }
    const row = {
      question: String(question), answer: String(response.text), match_key: snapshot ? snapshot.match_key : null,
      model_release: snapshot ? snapshot.model_release : releaseId(), snapshot_id: null, source: 'chat', created_at: new Date().toISOString(),
    };
    const client = ACCOUNT.getClient(), user = ACCOUNT.getUser();
    if (!client || !user) { queueQuestion(row); return; }
    try { const { error } = await client.from('question_logs').insert({ ...row, user_id: user.id }); if (error) queueQuestion(row); }
    catch (e) { queueQuestion(row); }
  }
  async function flush() {
    const client = ACCOUNT.getClient(), user = ACCOUNT.getUser();
    if (!client || !user || syncing) return;
    syncing = true;
    try {
      const p = pendingRead();
      if (p.predictions.length) {
        const { error } = await client.from('prediction_snapshots').upsert(p.predictions.map(x => ({ ...x, user_id: user.id })), { onConflict: 'user_id,dedup_key', ignoreDuplicates: true });
        if (!error) p.predictions = [];
      }
      if (p.questions.length) {
        const { error } = await client.from('question_logs').insert(p.questions.map(x => ({ ...x, user_id: user.id })));
        if (!error) p.questions = [];
      }
      pendingWrite(p);
    } catch (e) {} finally { syncing = false; }
  }
  function init() {
    if (ready) return ready;
    ready = (async () => {
      if (window.STORE) await STORE.load();
      await ACCOUNT.init();
      ACCOUNT.onChange(({ user }) => { if (user) setTimeout(flush, 0); });
      if (ACCOUNT.getUser()) await flush();
    })();
    return ready;
  }
  async function listPredictions(options = {}) {
    const client = ACCOUNT.getClient(), user = ACCOUNT.getUser();
    if (!client || !user) return [];
    let query = client.from('prediction_snapshots').select('*').order('created_at', { ascending: false }).limit(5000);
    if (options.scope === 'mine') query = query.eq('user_id', user.id);
    const { data, error } = await query;
    if (error) throw error;
    return (data || []).map(reconcile);
  }
  async function listQuestions() {
    const client = ACCOUNT.getClient();
    if (!client || !ACCOUNT.getUser()) return [];
    const { data, error } = await client.from('question_logs').select('*').order('created_at', { ascending: false }).limit(5000);
    if (error) throw error;
    return data || [];
  }
  function resOf(h, a) { return h > a ? 'H' : h === a ? 'D' : 'A'; }
  function reconcile(snapshot) {
    const r = results(), code = leagueCode(snapshot.league), home = canonical(snapshot.home_name), away = canonical(snapshot.away_name);
    if (!code || !home || !away || !snapshot.match_date) return { ...snapshot, settlement: { status: 'uncovered', label: '赛果源未覆盖' } };
    const candidates = (r.matches || []).filter(m => m.league === code && m.date === snapshot.match_date && norm(m.home) === norm(home) && norm(m.away) === norm(away));
    if (candidates.length > 1) return { ...snapshot, settlement: { status: 'ambiguous', label: '赛果匹配歧义' } };
    if (!candidates.length) return { ...snapshot, settlement: { status: 'pending', label: '待赛果核销' } };
    const match = candidates[0], p = snapshot.prediction || {}, actualR = resOf(match.actual.h, match.actual.a);
    const score = `${match.actual.h}-${match.actual.a}`, top = p.scoreTop || [];
    const hfKey = match.half ? resOf(match.half.h, match.half.a) + actualR : null;
    return { ...snapshot, settlement: {
      status: 'settled', label: '已核销', resultId: match.id, actual: match.actual, half: match.half, score,
      hit1x2: (p.pick1x2 === '主胜' ? 'H' : p.pick1x2 === '平局' ? 'D' : 'A') === actualR,
      hitScoreTop1: !!(top[0] && top[0].score === score), hitScoreTop3: top.some(s => s.score === score),
      hitHalfFull: hfKey && p.halfFull ? p.halfFull.key === hfKey : null,
    } };
  }
  async function clearMine() {
    const client = ACCOUNT.getClient(), user = ACCOUNT.getUser();
    if (!client || !user) throw new Error('请先登录');
    const q = await client.from('question_logs').delete().eq('user_id', user.id);
    if (q.error) throw q.error;
    const p = await client.from('prediction_snapshots').delete().eq('user_id', user.id);
    if (p.error) throw p.error;
    pendingWrite({ predictions: [], questions: [] });
  }
  return { init, recordPrediction, recordQuestion, listPredictions, listQuestions, reconcile, clearMine, flush, releaseId, modelConfig };
})();
