/* 绿茵智算 - AI 分析语言生成 & 对话解析
 * 基于模型推演结果生成中文分析，并理解用户自然语言问题
 */
window.FOOTBALL_AI = (function () {
  const DATA = window.FOOTBALL_DATA;
  const MODEL = window.FOOTBALL_MODEL;

  // 常用别名映射
  const ALIASES = {
    ars: ['阿森纳', '枪手', '阿仙奴'],
    mci: ['曼城', '蓝月', '蓝月亮'],
    liv: ['利物浦', '红军'],
    che: ['切尔西', '蓝军', '车路士'],
    mun: ['曼联', '红魔', '我抬'],
    tot: ['热刺', '托特纳姆', '刺'],
    new: ['纽卡斯尔', '纽卡', '喜鹊'],
    avl: ['阿斯顿维拉', '维拉'],
    whu: ['西汉姆', '西汉姆联', '铁锤帮'],
    bha: ['布莱顿', '白礼顿'],
    rma: ['皇家马德里', '皇马', '银河战舰'],
    bar: ['巴塞罗那', '巴萨', '巴塞'],
    atm: ['马德里竞技', '马竞', '床单军团'],
    rso: ['皇家社会', '皇社'],
    vil: ['比利亚雷亚尔', '黄潜', '维拉利尔'],
    bet: ['皇家贝蒂斯', '贝蒂斯'],
    int: ['国际米兰', '国米', '蓝黑'],
    mil: ['AC米兰', '米兰', '红黑'],
    juv: ['尤文图斯', '尤文', '老妇人'],
    nap: ['那不勒斯', '拿坡里'],
    rom: ['罗马', '红狼'],
    laz: ['拉齐奥', '蓝鹰'],
    bay: ['拜仁', '拜仁慕尼黑', '南部之星'],
    bvb: ['多特', '多特蒙德', '大黄蜂'],
    lev: ['勒沃库森', '药厂'],
    rbl: ['莱比锡', '莱比锡红牛'],
    stg: ['斯图加特'],
    psg: ['巴黎', '巴黎圣日耳曼', '大巴黎', '圣日耳曼'],
    mon: ['摩纳哥'],
    mar: ['马赛'],
    lil: ['里尔'],
    shg: ['上海海港', '海港', '上港'],
    sdt: ['山东泰山', '泰山', '鲁能'],
    bjg: ['北京国安', '国安'],
    cdr: ['成都蓉城', '蓉城'],
    zjy: ['浙江', '浙江队'],
    kaw: ['川崎前锋', '川崎'],
    urb: ['浦和红钻', '浦和'],
    vis: ['神户胜利船', '神户'],
    uls: ['蔚山现代', '蔚山'],
    jeo: ['全北现代', '全北'],
    incho: ['仁川联', '仁川'],
    por: ['波尔图'],
    ben: ['本菲卡'],
    ajx: ['阿贾克斯', '阿积士'],
    psv: ['埃因霍温'],
  };

  // 构建关键词索引
  const keywordIndex = [];
  for (const t of DATA.teams) {
    const keys = new Set([t.name, t.short, ...(ALIASES[t.id] || [])]);
    keys.forEach(k => keywordIndex.push({ id: t.id, kw: k.toLowerCase() }));
  }
  keywordIndex.sort((a, b) => b.kw.length - a.kw.length);

  function findTeams(text) {
    const low = text.toLowerCase();
    const hits = []; // {id, pos}
    for (const item of keywordIndex) {
      const pos = low.indexOf(item.kw);
      if (pos !== -1) {
        // 避免与已命中的更长关键词重叠
        const overlap = hits.some(h => pos >= h.pos && pos < h.pos + h.len);
        if (!overlap) hits.push({ id: item.id, pos, len: item.kw.length });
      }
    }
    hits.sort((a, b) => a.pos - b.pos);
    // 去重：同一球队只取最早出现
    const seen = new Set();
    const ordered = [];
    for (const h of hits) {
      if (!seen.has(h.id)) { seen.add(h.id); ordered.push(DATA.teamById[h.id]); }
    }
    return ordered;
  }

  // ===== 兜底：未命中内置球队时，从文本片段中提取队名并用基准评级预测 =====
  // 问题/修饰词（清洗片段用），按长度降序避免短词先替换残留
  const STOP_WORDS = [
    '胜率多少','胜率','多少','概率','预测','怎么看','怎么样','如何','分析一下','分析',
    '半场走势','胜平负','比分','这场','这场球','那场','的比赛','一下','看看',
    '帮我','麻烦','请问','大吗','能赢吗','会赢吗','稳吗','靠谱吗','建议','推荐',
    '谁赢','哪个赢','谁会赢','主场','客场','对阵','比赛','足球','球赛','今天','今晚','明天',
    '吗','呢','啊','吧','呀','的','是','在','踢','打','对',
    '？','?','！','!','。','，','、','：',':','…','~','～',' ','　'
  ].sort((a, b) => b.length - a.length);

  function cleanTeamName(seg) {
    let s = (seg || '').trim();
    s = s.replace(/^[\s\u3000，。、！？：:…~～\-\.·]+|[\s\u3000，。、！？：:…~～\-\.·]+$/g, '');
    for (const w of STOP_WORDS) {
      if (w && s.includes(w)) s = s.split(w).join('');
    }
    s = s.replace(/\s+/g, '').trim();
    return s.length >= 2 ? s : null;
  }

  // 未知球队：用联赛基准实力估算（中性中游），并标记 _unknown 以便提示
  function defaultTeam(name) {
    return {
      id: 'unk_' + name,
      name,
      short: name.length > 3 ? name.slice(0, 3) : name,
      league: '未知联赛',
      country: '未知',
      attack: 1.35,
      defense: 1.25,
      form: 1.5,
      rating: 65,
      _unknown: true,
    };
  }

  function pickFromSegment(seg, unknown) {
    const k = findTeams(seg);
    if (k.length) return k[0];
    const n = cleanTeamName(seg);
    if (n) { unknown.push(n); return defaultTeam(n); }
    return null;
  }

  // 解析对阵：返回 {home, away, unknown[]} 或 null
  function resolveMatchup(text) {
    const unknown = [];
    // 1) 按对阵分隔符切分主客两段（兼容 vs / VS / ＶＳ / 对 / 对阵）
    const segs = text.split(/\s*(?:vs\.?|versus|ＶＳ|ｖｓ|对阵|对)\s*/i);
    if (segs.length >= 2) {
      const home = pickFromSegment(segs[0], unknown);
      const away = pickFromSegment(segs[1], unknown);
      if (home && away) return { home, away, unknown };
    }
    // 2) 无分隔符：整句直接匹配两支已知球队
    const known = findTeams(text);
    if (known.length >= 2) return { home: known[0], away: known[1], unknown: [] };
    // 3) 兜底：按空白/标点切成片段，凑齐两段可识别队名
    const frags = text.split(/[\s，,、。！？?；;]+/).map(f => f.trim()).filter(f => f.length >= 2);
    const picked = [];
    for (const f of frags) {
      if (picked.length >= 2) break;
      const t = pickFromSegment(f, unknown);
      if (t) picked.push(t);
    }
    if (picked.length >= 2) return { home: picked[0], away: picked[1], unknown };
    return null;
  }

  // ===== 匹配真实赛事（队名 / 日期）=====
  function findRealMatch(text) {
    const S = window.SPORTTERY;
    if (!S) return { found: [] };
    const matches = S.getMatches();
    const found = [];
    for (const m of matches) {
      const names = [m.home, m.away, m.homeAll, m.awayAll].filter(Boolean);
      if (names.some(n => n && text.includes(n))) found.push(m);
    }
    return { found };
  }

  // 用真实历史赛果统计球队近 10 场场均总进球，并与交锋总进球融合
  function totalGoalsFor(m, intel) {
    const S = window.STORE;
    const res = S && S.getResults ? S.getResults() : null;
    let homeTotal = null, awayTotal = null, h2hTotal = null;
    if (res && Array.isArray(res.matches)) {
      const alias = res.aliases || {};
      const avg = name => {
        const eng = alias[name] || name;
        const list = res.matches.filter(x => (x.home === eng || x.away === eng) && x.actual).sort((a, b) => a.date.localeCompare(b.date)).slice(-10);
        if (!list.length) return null;
        return list.reduce((s, x) => s + x.actual.h + x.actual.a, 0) / list.length;
      };
      homeTotal = avg(m.homeAll || m.home);
      awayTotal = avg(m.awayAll || m.away);
    }
    if (intel && Array.isArray(intel.h2h) && intel.h2h.length) {
      const arr = [];
      intel.h2h.forEach(s => {
        const mm = String(s).match(/\s(\d+)-(\d+)\s/);
        if (mm) arr.push(Number(mm[1]) + Number(mm[2]));
      });
      if (arr.length) h2hTotal = arr.reduce((a, b) => a + b, 0) / arr.length;
    }
    return MODEL.blendTotal({ homeTotal, awayTotal, h2hTotal });
  }

  // 由真实赛事对象生成推演结果（胜平负倾向由整体预期换算）
  function predictRealMatch(m) {
    const STORE = window.STORE;
    const intel = STORE ? STORE.getIntel(m) : null;
    const intelMissing = !(STORE && STORE.intelComplete(intel));
    if (m.pred) {
      const p = Object.assign({}, m.pred);
      p._intel = intel;
      p._intelMissing = intelMissing;
      p.modelRelease = p.modelRelease || (window.HISTORY ? HISTORY.releaseId() : 'legacy-unversioned');
      return p;
    }
    const modelConfig = window.HISTORY ? HISTORY.modelConfig() : {};
    const r = MODEL.predictFromOdds({
      homeName: m.homeAll || m.home,
      awayName: m.awayAll || m.away,
      hOdd: m.had && m.had.h, dOdd: m.had && m.had.d, aOdd: m.had && m.had.a,
      hcGoalLine: m.hhad && m.hhad.goalLine,
      hcH: m.hhad && m.hhad.h, hcD: m.hhad && m.hhad.d, hcA: m.hhad && m.hhad.a,
      meta: { league: m.league, date: m.date, time: m.time },
      totalGoals: totalGoalsFor(m, intel),
      intelMissing, rho: modelConfig.rho, secondHalfShare: modelConfig.secondHalfShare,
    });
    r._intel = intel;
    r._intelMissing = intelMissing;
    r.modelRelease = window.HISTORY ? HISTORY.releaseId() : 'legacy-unversioned';
    return r;
  }

  function fmtDate(d) { return d.slice(5, 16).replace('T', ' '); }

  // 生成完整分析文本（供聊天返回）
  function analysisText(result) {
    const { home, away, xgH, xgA, r1x2, pick1x2, confidence, scores, halfFull } = result;
    const topScore = scores[0];
    const topHF = halfFull[0];

    const lines = [];
    lines.push(`【赛事推演】${home.name} vs ${away.name}`);
    const tp = result.topPick || {};
    lines.push(`⚡ AI 首选：${tp.pick1x2 || pick1x2}（信心 ${tp.tier || '—'}）｜最可能比分 ${tp.topScore || topScore.score}｜半场走势 ${tp.topHalfFull || topHF.label}`);
    if (result._intelMissing) lines.push(`   · ℹ️ 球队情报数据暂缺，信心档位已下调，结果偏保守`);
    lines.push(`模型倾向：${pick1x2}（置信度 ${MODEL.pct(confidence)}%）`);
    lines.push('');
    lines.push('【胜平负趣味概率】');
    lines.push(`主胜 ${MODEL.pct(r1x2.home)}% ｜ 平局 ${MODEL.pct(r1x2.draw)}% ｜ 客胜 ${MODEL.pct(r1x2.away)}%`);
    lines.push(`→ 首选：${pick1x2}`);
    lines.push('');
    lines.push('【比分参考 · 前 5】');
    lines.push(scores.slice(0, 5).map(s => `${s.score} ${MODEL.pct(s.p)}%`).join('  ·  '));
    lines.push(`→ 重点比分：${topScore.score}`);
    lines.push('');
    lines.push('【半场走势参考 · 前 3】');
    lines.push(halfFull.slice(0, 3).map(h => `${h.label} ${MODEL.pct(h.p)}%`).join('  ·  '));
    lines.push(`→ 重点走势：${topHF.label}`);
    lines.push('');
    lines.push('【预期进球】');
    lines.push(`${xgH.toFixed(2)} - ${xgA.toFixed(2)}`);
    lines.push('');
    lines.push('【推演依据 · 真实数据】');
    const intel = result._intel;
    if (intel && intel.rank) lines.push(`• 联赛排名：${home.name} 第 ${intel.rank.home} 位 / ${away.name} 第 ${intel.rank.away} 位`);
    if (intel && intel.form && intel.form.home) {
      lines.push(`• 近 5 场：${home.name} ${intel.form.home.join(' ')} ｜ ${away.name} ${intel.form.away.join(' ')}（W 胜 / D 平 / L 负）`);
    }
    if (intel && Array.isArray(intel.h2h) && intel.h2h.length) {
      lines.push(`• 历史交锋（真实比分）：${intel.h2h.slice(0, 4).join('；')}`);
      lines.push('  → 交锋只用于校准进球强度，不会把历史比分直接当成预测比分。');
    }
    lines.push(`• 主客场：主队优势已计入胜平负概率，期望进球 ${xgH.toFixed(2)} - ${xgA.toFixed(2)}，合计 ${(xgH + xgA).toFixed(2)}。`);
    lines.push('• 比分：取概率矩阵中概率最高的结果，不是复述历史比分。');
    const missing = [];
    if (!intel || !intel.injuries) missing.push('伤停');
    if (!intel || !intel.lineup) missing.push('预计首发');
    if (!intel || !intel.venue) missing.push('场地');
    missing.push('天气', '战术');
    lines.push(`• 暂未接入：${missing.join('、')}。没有可靠公开结构化数据，未参与计算，也不编造。`);
    lines.push('• 说明：这是确定性统计推演（市场概率 + 真实场均进球 + 泊松比分矩阵），不是大语言模型自由生成。');
    lines.push('');
    lines.push('⚠️ 以上为数据模型统计推演，仅供娱乐与数据研究参考。');
    return lines.join('\n');
  }

  // 用于详情页的"参考方案"结构化数据
  function referencePlan(result) {
    const { r1x2, scores, halfFull } = result;
    const r12 = [
      { label: '主胜', p: r1x2.home },
      { label: '平局', p: r1x2.draw },
      { label: '客胜', p: r1x2.away },
    ].sort((a, b) => b.p - a.p);
    return {
      oneXtwo: r12,
      scores: scores.slice(0, 3),
      halfFull: halfFull.slice(0, 3),
    };
  }

  function listUpcoming(n = 5) {
    const S = window.SPORTTERY;
    if (S && S.getMatches().length) return S.getMatches().filter(m => m.had).slice(0, n);
    return DATA.fixtures.slice().sort((a, b) => a.date.localeCompare(b.date)).slice(0, n);
  }

  function fixtureBrief(f) {
    if (f.had) {
      const r = predictRealMatch(f);
      return `${f.league} ${f.home} vs ${f.away} → 倾向${r.pick1x2}(${MODEL.pct(r.confidence)}%)`;
    }
    const r = MODEL.predict(f.homeTeam, f.awayTeam, window.HISTORY ? HISTORY.modelConfig() : {});
    return `${f.date.slice(5, 16)} ${f.league}：${f.homeTeam.name} vs ${f.awayTeam.name} → 倾向${r.pick1x2}(${MODEL.pct(r.confidence)}%)`;
  }

  // 多轮对话上下文（批量列表、上一场结果、最近对话）
  const session = { lastBatch: [], lastBatchLabel: '', lastResult: null, lastMatch: null, turns: [] };

  function dayOffset(text) {
    if (/(今天|今日|今晚)/.test(text)) return 0;
    if (/(明天|明日|明晚)/.test(text)) return 1;
    if (/后天/.test(text)) return 2;
    return null;
  }

  function dateStr(offset) {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function playableMatches() {
    const S = window.SPORTTERY;
    return S ? S.getMatches().filter(m => m.pred || m.had) : [];
  }

  function batchList(date, label) {
    const all = playableMatches();
    let list = all.filter(m => m.date === date);
    let title = label;
    if (!list.length) {
      const future = all.filter(m => m.date >= dateStr(0)).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
      if (future.length) {
        const d = future[0].date;
        list = future.filter(m => m.date === d);
        title = `${d}（${label}暂无赛事，已顺延）`;
      }
    }
    return { list: list.sort((a, b) => String(a.time).localeCompare(String(b.time))), title };
  }

  function batchReply(list, title) {
    const shown = list.slice(0, 12);
    const lines = shown.map((m, i) => {
      const r = predictRealMatch(m);
      const s = r.scores && r.scores[0] ? r.scores[0] : { score: '—', p: 0 };
      const hf = r.halfFull && r.halfFull[0] ? r.halfFull[0].label : '—';
      return `${i + 1}. ${(m.time || '').slice(0, 5)} ${m.league} ${m.home} vs ${m.away} → ${r.pick1x2}(${MODEL.pct(r.confidence)}%)｜比分 ${s.score}(${MODEL.pct(s.p)}%)｜半场 ${hf}`;
    });
    session.lastBatch = shown;
    session.lastBatchLabel = title;
    const more = list.length > shown.length ? `\n（共 ${list.length} 场，先列前 ${shown.length} 场）` : '';
    return {
      text: `${title} 共 ${list.length} 场，AI 趣味推演如下：\n${lines.join('\n')}${more}\n\n回复「第 3 场」可看详细分析，也可以继续问某支球队。`,
      batch: shown,
    };
  }

  // 主对话函数：输入用户文本，返回 { text, result?, fixture? }
  function chatInternal(userText) {
    const text = (userText || '').trim();
    if (!text) {
      return { text: '你好，我是 Get Rich上岸！ AI 助手 ⚽\n我可以结合球队近况、实力评级与整体预期做趣味推演。你可以这样问：\n• 「今天的几场球赛都给我预测比分」\n• 「拜仁 vs 科隆胜率多少」\n• 「第 2 场详情」\n我会给出最可能赛果（胜平负倾向 / 比分 / 半场走势）与信心档位，仅供娱乐与数据研究参考。' };
    }

    // 多轮：回复序号 → 展开上一批列表中的某一场
    const pickNo = text.match(/^(?:第\s*)?(\d{1,2})\s*场?$/);
    if (pickNo && session.lastBatch.length) {
      const idx = Number(pickNo[1]) - 1;
      const m = session.lastBatch[idx];
      if (m) {
        const result = predictRealMatch(m);
        return { text: `为你展开第 ${idx + 1} 场：${m.league} ${m.home} vs ${m.away}\n` + analysisText(result), result, match: m };
      }
      return { text: `上一批只有 ${session.lastBatch.length} 场，请回复 1 到 ${session.lastBatch.length} 之间的序号。` };
    }

    // 多轮：要求更详细 → 重述上一场
    if (/(详细|展开|具体|细说|多一点|再说说)/.test(text) && session.lastResult) {
      return { text: '好，补充更详细的分析：\n' + analysisText(session.lastResult), result: session.lastResult, match: session.lastMatch };
    }

    // 批量：今天/明天全部比赛的推演
    const off = dayOffset(text);
    const wantsAll = /(都|全部|所有|几场|每场|各场|一起|整轮)/.test(text);
    const wantsPred = /(比分|预测|推演|赛果|分析|结果|怎么样|怎么看)/.test(text);
    const wantsList = /(今天|今晚|明日|明天|最近|赛程|有什么|哪些|列表|全部)/.test(text);
    if ((off !== null && wantsPred) || (wantsAll && wantsPred)) {
      const { list, title } = batchList(dateStr(off === null ? 0 : off), off === 1 ? '明天' : off === 2 ? '后天' : '今天');
      if (list.length) return batchReply(list, title);
      return { text: '这个时间段暂时没有可推演的赛事。可以问我「最近有什么比赛」。' };
    }

    // 1) 优先匹配真实赛事（队名 / 日期）
    const real = findRealMatch(text);
    if (real.found.length === 1) {
      const m = real.found[0];
      const result = predictRealMatch(m);
      const head = `为你分析 ${m.league} ${m.date} ${(m.time || '').slice(0, 5)}：${m.home} vs ${m.away}\n`;
      return { text: head + analysisText(result), result, match: m };
    }
    if (real.found.length > 1) {
      session.lastBatch = real.found.slice(0, 12);
      session.lastBatchLabel = '相关赛事';
      const list = real.found.slice(0, 8).map((m, i) => `${i + 1}. ${m.league} ${m.home} vs ${m.away}（${m.date} ${(m.time || '').slice(0, 5)}）`).join('\n');
      return { text: `找到 ${real.found.length} 场相关赛事，回复序号或更具体的队名：\n${list}` };
    }

    // 2) 解析对阵（内置球队优先，未收录球队走基准评级兜底）
    const matchup = resolveMatchup(text);
    if (matchup) {
      const result = MODEL.predict(matchup.home, matchup.away, window.HISTORY ? HISTORY.modelConfig() : {});
      let prefix = '';
      if (matchup.unknown.length) {
        prefix = `ℹ️ 提示：「${matchup.unknown.join('、')}」暂未收录详细数据，已按联赛基准实力（评级 65）估算，结果偏粗略。如需更精准，可到「自定义预测」页手动调整该队评级。\n\n`;
      }
      return { text: prefix + analysisText(result), result, fixture: null };
    }

    const teams = findTeams(text);
    if (teams.length === 1) {
      const t = teams[0];
      const matches = DATA.fixtures
        .filter(f => f.home === t.id || f.away === t.id)
        .sort((a, b) => a.date.localeCompare(b.date));
      if (matches.length === 0) {
        return { text: `我找到球队【${t.name}】，但当前赛程样本里没有它的比赛。你可以指定对手，例如「${t.name} vs 曼城」，我来为你推演。` };
      }
      if (matches.length === 1) {
        const f = matches[0];
        const home = f.homeTeam, away = f.awayTeam;
        const result = MODEL.predict(home, away, window.HISTORY ? HISTORY.modelConfig() : {});
        return { text: `为你分析 ${f.date.slice(5, 16)} ${f.league}：${home.name} vs ${away.name}\n\n` + analysisText(result), result, fixture: f };
      }
      // 多场：列出并询问
      const list = matches.map((f, i) => `${i + 1}. ${f.date.slice(5, 16)} ${f.homeTeam.name} vs ${f.awayTeam.name}`).join('\n');
      return { text: `【${t.name}】近期有 ${matches.length} 场比赛：\n${list}\n\n回复序号或直接说「第1场」，我来详细分析。` };
    }

    // 无球队：列表或欢迎
    if (wantsList) {
      const up = listUpcoming(5);
      return { text: '近期赛程（模型倾向仅供参考）：\n' + up.map(fixtureBrief).join('\n') + '\n\n告诉我你想看哪一场，或直接问「主队 vs 客队」。' };
    }
    return { text: '我可以帮你推演任意比赛的胜平负倾向、比分和半场走势。请说出队名，例如「拜仁 vs 科隆胜率多少」；不在赛程里的球队也可直接问（将用基准实力估算）。' };
  }

  function chat(userText) {
    const q = (userText || '').trim();
    const response = chatInternal(q);
    response.modelRelease = window.HISTORY ? HISTORY.releaseId() : 'legacy-unversioned';
    if (response.result) {
      response.result.modelRelease = response.modelRelease;
      session.lastResult = response.result;
      session.lastMatch = response.match || response.fixture || null;
    }
    if (q) {
      session.turns.push({ role: 'user', text: q });
      session.turns.push({ role: 'ai', text: response.text });
      if (session.turns.length > 20) session.turns = session.turns.slice(-20);
    }
    return response;
  }

  function resetContext() {
    session.lastBatch = [];
    session.lastBatchLabel = '';
    session.lastResult = null;
    session.lastMatch = null;
    session.turns = [];
  }

  return { chat, resetContext, analysisText, referencePlan, findTeams, listUpcoming, fixtureBrief };
})();
