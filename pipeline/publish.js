#!/usr/bin/env node
/* 发布真实赛果、锁箱指标和共同样本版本差值；不重算用户历史预测。 */
'use strict';
const fs = require('fs');
const path = require('path');
const BT = require('./backtest');
const { ALIAS, LEAGUE_MAP } = require('./intel');
const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const DATA = path.join(ROOT, 'data');
// 天气：比较两版指标时同样应用大风系数，避免把「天气带来的进球改善」误判为无变化
const WEATHER = (() => { try { return require(path.join(DATA, 'weather_history.json')).byMatch || {}; } catch (e) { return {}; } })();
function withWeatherOf(cfg) {
  if (!cfg) return cfg;
  const f = Number(cfg.weatherFactor);
  const th = Number(cfg.weatherThreshold) || 20;
  if (!(f > 0 && f < 1)) return cfg;
  return {
    ...cfg,
    weatherOf: rec => {
      const w = WEATHER[rec.id];
      return (w && Number.isFinite(w.wind) && w.wind >= th) ? f : 1;
    },
  };
}
const LEGACY = {
  label: 'legacy-in-sample', note: '旧版同样本训练评估，仅作历史参照，不与时间外新版直接比较。',
  n: 2252, metrics: { accuracy1x2: 1219 / 2252, scoreTop1Coverage: 0.1217, scoreTop3Coverage: 0.3313, halfFullTop1Hit: 0.3375, mae: 0.4655, ece: 0.035 },
};
function readJSON(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; } }
function slimSplit(split) {
  const out = {};
  for (const k of ['train', 'validation', 'test']) out[k] = { n: split[k].n, from: split[k].from, to: split[k].to };
  return out;
}
function slimVersion(candidate) {
  return {
    releaseId: candidate.releaseId, generatedAt: candidate.generatedAt,
    evaluation: 'chronological-60-20-20-holdout', oddsSource: candidate.oddsSource,
    modelConfig: candidate.modelConfig, split: slimSplit(candidate.split),
    testRecordIds: candidate.reports.test.recordIds,
    test: {
      n: candidate.reports.test.n, counts: candidate.reports.test.counts,
      metrics: candidate.reports.test.metrics,
      reliability: { mae: candidate.reports.test.reliability.mae, ece: candidate.reports.test.reliability.ece },
      confidence: candidate.reports.test.confidence,
      leagues: candidate.reports.test.leagues,
    },
    highConfidence: candidate.highConfidence || null,
    rejected: candidate.selection.rejected,
  };
}
function comparison(currentCandidate, previousVersion, records) {
  if (!previousVersion || !previousVersion.modelConfig || !Array.isArray(previousVersion.testRecordIds)) return null;
  const oldIds = new Set(previousVersion.testRecordIds), newIds = new Set(currentCandidate.reports.test.recordIds);
  const common = records.filter(r => oldIds.has(r.id) && newIds.has(r.id));
  if (!common.length) return { baselineReleaseId: previousVersion.releaseId, commonN: 0, deltas: null, note: '两版没有共同的锁箱比赛，暂不计算变化。' };
  const now = BT.runBacktest(common, currentCandidate.modelConfig.calibration, withWeatherOf(currentCandidate.modelConfig));
  const before = BT.runBacktest(common, previousVersion.modelConfig.calibration, withWeatherOf(previousVersion.modelConfig));
  const keys = ['accuracy1x2', 'scoreTop1Coverage', 'scoreTop3Coverage', 'halfFullTop1Hit', 'ttgTop1Hit', 'totalMae', 'logLoss', 'brier'];
  const deltas = {};
  keys.forEach(k => { deltas[k] = now.metrics[k] == null || before.metrics[k] == null ? null : now.metrics[k] - before.metrics[k]; });
  return { baselineReleaseId: previousVersion.releaseId, commonN: common.length, current: now, previous: before, deltas, note: '只使用两版共同且均未参与各自训练的比赛；准确率差值单位为百分点。' };
}
async function main() {
  const candidate = readJSON(path.join(OUT, 'model_candidate.json'));
  if (!candidate || candidate.schemaVersion !== 2) throw new Error('缺少有效 model_candidate.json，请先运行 calibrate.js');
  const records = await BT.loadRealRecords(false);
  const old = readJSON(path.join(DATA, 'metrics.json'), {});
  const current = slimVersion(candidate);
  const previous = old.current && old.current.releaseId === current.releaseId ? (old.previous || null) : (old.current || null);
  const delta = comparison(candidate, previous, records);
  const generatedAt = new Date().toISOString();
  const history = Array.isArray(old.history) ? old.history.slice(-59) : [];
  const today = generatedAt.slice(0, 10);
  const entry = {
    date: today,
    releaseId: current.releaseId,
    modelConfig: current.modelConfig,
    testN: current.test.n,
    highConfidence: current.highConfidence && current.highConfidence.test && current.highConfidence.test.atThreshold
      ? { threshold: current.highConfidence.threshold, n: current.highConfidence.test.atThreshold.n, accuracy1x2: current.highConfidence.test.atThreshold.accuracy1x2 }
      : null,
    metrics: {
      accuracy1x2: current.test.metrics.accuracy1x2,
      scoreTop1Coverage: current.test.metrics.scoreTop1Coverage,
      scoreTop3Coverage: current.test.metrics.scoreTop3Coverage,
      halfFullTop1Hit: current.test.metrics.halfFullTop1Hit,
      ttgTop1Hit: current.test.metrics.ttgTop1Hit,
      ttgLogLoss: current.test.metrics.ttgLogLoss,
      totalMae: current.test.metrics.totalMae,
      logLoss: current.test.metrics.logLoss,
      brier: current.test.metrics.brier,
    },
  };
  const last = history[history.length - 1];
  if (last && last.releaseId === entry.releaseId && last.date === entry.date) history[history.length - 1] = entry;
  else history.push(entry);
  const metrics = {
    schemaVersion: 2, generatedAt, methodology: '固定 B365 收盘赔率；按比赛日 60% 训练 / 20% 验证 / 20% 锁箱测试；不在测试集选参。',
    current, previous, comparison: delta, legacy: LEGACY, history,
  };
  const results = {
    schemaVersion: 1, updated: generatedAt, source: 'football-data.co.uk', oddsSource: 'B365 closing',
    coverage: { leagues: Object.keys(LEAGUE_MAP), note: '仅五大联赛可自动核销；其他赛事显示赛果源未覆盖。' },
    aliases: ALIAS, leagueMap: LEAGUE_MAP,
    matches: records.map(r => ({ id: r.id, league: r.league, date: r.date, home: r.home, away: r.away, actual: r.actual, half: r.half, source: r.src, revisedAt: generatedAt })),
  };
  fs.writeFileSync(path.join(DATA, 'metrics.json'), JSON.stringify(metrics, null, 2) + '\n');
  fs.writeFileSync(path.join(DATA, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 2) + '\n');
  console.log(`[publish] results=${results.matches.length} current=${current.releaseId} previous=${previous ? previous.releaseId : '无'}`);
  if (delta && delta.commonN) console.log(`[publish] 共同锁箱样本=${delta.commonN}，胜平负变化=${(delta.deltas.accuracy1x2 * 100).toFixed(2)} 个百分点`);
  else console.log('[publish] 当前为首个可信时间外版本，或暂无共同锁箱样本；不虚构提升。');
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
