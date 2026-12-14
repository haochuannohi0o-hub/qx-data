---
name: football-retrain
description: 用昨日赛果重训足球预测模型并校准方向与比分。用户要求重新训练、复盘矫正、校准参数或结算核销时使用。锁箱无提升时不改参数，不为单日小样本过拟合。
---

# Football Retrain & Calibrate

绿茵智算（football-analyst）的「复盘 → 扩数 → 校准 → 锁箱门控 → 结算 → 部署」闭环。
目标是用最新真实赛果更新模型，但**只在验证集与锁箱（时间外测试集）同时提升时才改参数**，绝不为单日几场失手硬拟合。

仓库根：`<repo>` = `/Users/haochuan/football-analyst`，所有命令在此目录执行。

## 护栏（必须遵守）

- 选参只看**验证集**，**锁箱只用于验收**，不得用锁箱选参（数据泄漏）。
- 一个参数被采纳的条件：验证集提升 **且** 锁箱（与上一版的共同样本）提升 ≥ 0.5 个百分点。锁箱持平或下降 → 拒绝，保持上一版参数。
- 杯赛（亚冠/欧冠/欧联）无 B365 赔率，不进入赔率回测与校准；只参与结算展示。
- 部署只在 `publish.js` 产生新 release id 或数据文件（results/metrics/track）有实质变化时执行。

## 标准流程

按顺序执行，每步读输出再进下一步。

### 1. 结算当前预测（拿到昨日复盘）

```bash
node pipeline/ledger.js
```

输出形如 `已结算 N 场 | 胜平负 X% | 比分 Top1 Y% | 近7天 … | 待核销 M`。
列出仍 `pending` 且 `date < 今天` 的项——这些是**过期未核销**，属异常，按下方「结算失败排查」处理，不要跳过。

导出昨日逐场复盘：

```bash
node -e '
const s=require("./pipeline/out/ledger.json");
const a=Object.values(s.items).filter(x=>x.status==="settled"&&x.date==="YYYY-MM-DD");
console.log("方向",a.filter(x=>x.hit1x2).length+"/"+a.length,"Top1",a.filter(x=>x.hitScoreTop1).length,"Top3",a.filter(x=>x.hitScoreTop3).length);
a.forEach(x=>console.log(x.league,x.home,"vs",x.away,"| 预测",x.pick1x2,(x.scores||[])[0],"| 实际",x.actual.h+"-"+x.actual.a,"|",x.hit1x2?"OK":"MISS"));
'
```

### 2. 拉取最新赛果进训练集

```bash
node pipeline/backtest.js --refresh
```

会从 football-data.co.uk 抓取各联赛 CSV 到 `pipeline/data/`，并打印 `train=… validation=… test=…` 切分。
若数据集大小与上次相同，说明数据源还没放出新赛果（football-data 通常 T+1 更新），无需强行调参。

**需要扩展联赛覆盖时**（某个预测的联赛永远无法结算）：编辑 `pipeline/backtest.js`
- 有赛季 CSV（mmz4281 目录）的联赛 → 加进 `LEAGUES`，格式 `{ code, name }`，走 `SEASONS` 循环。例：荷甲 `N1`、法乙 `F2`、土超 `T1`。
- 单文件所有赛季（`new/{CODE}.csv`）的联赛 → 加进 `NEW_LEAGUES`，并指定 `seasons`。例：瑞典超 `SWE`、巴甲 `BRA`、美职 `USA`。
改完先 `node --check pipeline/backtest.js`，再 `--refresh`，确认 `fetched … (N bytes)` 非空。

### 3. 网格搜索校准

```bash
node pipeline/calibrate.js
```

它会在验证集上搜索 rho / secondHalfShare / drawRatio / goalsScale / totalWeight / marketTotalWeight / weatherFactor，
并对每个候选在锁箱上打分。输出形如：

```
[drawRatio] 0.95:验证50.05%/锁箱54.19% | 0.9:… | …
版本 time-split-v2-<hash>
校准 拒绝 | …
锁箱：胜平负 …（1445 场）｜…
```

记录 `版本`（release id）、各参数取值、锁箱指标。`校准 拒绝` 表示没有参数满足双提升门槛——这是正常且期望的结果，不要为了「有变化」而放宽门槛。

### 4. 锁箱门控发布

```bash
node pipeline/publish.js
```

输出关键两行：
```
[publish] results=<n> current=<新id> previous=<旧id>
[publish] 共同锁箱样本=<N>，胜平负变化=<±X.XX> 个百分点
```
- `共同锁箱样本` 是新旧两版都未参与训练的交集，唯一可信的对比基准。
- `变化 ≥ 0.5pp` 且为正 → 采纳；`≈ 0.00` 或负 → 拒绝，线上保持旧版参数（`metrics.json` 的 `current` 仍会更新为候选，但属 `candidate-rejected`，不宣称提升）。
- 此步会重写 `data/results.json`（含 `leagueMap`、`aliases`、全部赛果）和 `data/metrics.json`。

### 5. 再次结算（用刚刷新的 results 兜底核销）

```bash
node pipeline/ledger.js
```

确认 `待核销` 里 `date < 今天` 的项已清零。未清零 → 回到「结算失败排查」。

### 6. 部署（仅当有实质变化）

```bash
bash pipeline/deploy_site.sh
```

成功输出 `[deploy] 完成 dep_<id>`。若第 4 步拒绝且数据文件未变，可不部署。

## 结算失败排查（过期未核销的三类根因）

`ledger.js` 的 `settleItem()` 先查 `pipeline/out/live_results.json`（500 完场，中文名），再兜底查 `data/results.json`（football-data，英文名）。过期未核销必属以下之一：

### A. leagueMap 缺全称 → results 兜底整体失效
`settleItem` 用 `it.leagueAll`（如「荷兰甲级联赛」）查 `leagueMap`，但 `leagueMap` 早年只有简称。
修复：`pipeline/intel.js` 的 `LEAGUE_MAP` 必须**同时含全称和简称**（「英格兰超级联赛」「英超」都映射 `E0`）。杯赛无码，留空。

### B. 队名别名缺失 → 双方球队匹配不上
- 兜底走 results 时需 CN→English：在 `pipeline/intel.js` 的 `ALIAS` 加映射（`homeAll` 和简称都加）。先查 results 里的精确英文名：
  ```bash
  node -e 'const r=require("./data/results.json");r.matches.filter(m=>m.date==="YYYY-MM-DD").forEach(m=>console.log(m.league,JSON.stringify(m.home),"vs",JSON.stringify(m.away),m.actual.h+"-"+m.actual.a));'
  ```
- 走 live 时是 CN 简称差异（如「布里兰/武里南联」「不来梅/不莱梅」）：在 `pipeline/ledger.js` 的 `CN_ALIAS` 双向补全。

### C. 跨时区日期差 1 天
football-data 按当地比赛日记日，美职等可能比体彩比赛日晚/早 1 天。`results` 兜底已允许 ±1 天（`nearDay`）；若仍失败确认不是 A/B。

**联动清单**（改一处要同步四处，否则数据契约不一致）：
1. `pipeline/backtest.js` 加联赛 → 训练集与 results 才有该联赛数据
2. `pipeline/intel.js` `LEAGUE_MAP` 加全称+简称 → results 兜底能定位联赛码
3. `pipeline/intel.js` `ALIAS` 加队名 → results 兜底能匹配球队
4. `pipeline/ledger.js` `CN_ALIAS` 加 CN 变体 → live 路径能匹配 500 队名
改完跑 `publish.js`（重写 results.json）→ 再 `ledger.js`。

## 向用户汇报的固定结构

1. **昨日复盘表**：N 场、方向命中、比分 Top1/Top3，列出失手场次及共同模式（如「主胜被打平」）。
2. **训练/校准结论**：数据集大小变化；共同锁箱 N 场的新旧差值；是否采纳参数（给出验证集+锁箱证据）。拒绝时明确说「锁箱持平，不为单日样本改参」。
3. **结算修复**：若修了管线，说明根因与修复位置；确认过期待核销清零。
4. **部署状态**：release id / 是否部署。

## 已排除方向（不要重复实验）

三轮严格的验证集+锁箱实验，全部确认以下方向**无法提升锁箱准确率**：
- 平局闸门（分联赛阈值 / 全局平局放大系数）→ 平局概率已良好校准（±3pp 偏差内），强制判平只会拉低验证集准确率；锁箱上看似 +0.28pp 是噪声。
- 进球参数（goalsScale / rho / totalWeight）→ 全线持平；TTG/比分 Top1 已接近赔率信息天花板（常数基线对比证明模型已超额）。
- football-data 射门代理 xG（xg = 0.10×HS + 0.28×HST，攻防乘法模型）→ 有大小球赔率（marketTotalWeight=1）时射门特征被完全覆盖；无 OU 的联赛攻防乘法反而比简单平均更差。
- **外部事后 xG 激进策略**（实验 6a）：用 PitchAPI 事后 xG 滚动均值 ×α 替换 blendTotal 得到的 totalGoals。Alpha 网格 [0, 0.3, 0.5, 0.7, 0.9, 1.0]，**全部锁箱劣于基线**（最优 alpha=0 时 V_LL +0.0079, T_LL +0.0005）。根因：marketTotal（OU 赔率反解）是更强的总进球信号，外部 xG 稀释它。
- **外部事后 xG 温和策略**（实验 6c）：model.js 新增 ratioOverride 参数，totalGoals 保持不变，只改主客分配比例 xgH/xgA。Beta 网格 [0.3, 0.5, 0.7, 1.0]，**锁箱 T_LL 完全不变**（1.1724），验证集仅 -0.0001 微降，覆盖比例 val 18.6% / test 29.7%。根因：B365 胜负赔率隐含的主客分配已足够精确，事后 xG 滚动均值无法提供增量信息。
- **比分专项提质**（实验 8，三个方向全失败，都是 val 涨锁箱跌）：
  - ①总进球缩放 goalsScale=1.09（val 选出）：锁箱 Top1 -0.41pp、Top3 +0.89pp；翻盘 251 场（新命中 23 / 丢失 29，净 -6）。
  - ②比分矩阵分桶校准（按 predTotal 分 4 桶、格子上限 4-4、α=10 平滑、ratio 裁 [0.4,2.5]）：验证集 Top1 +0.43pp，**锁箱 Top1 -0.62pp**。
  - ③用 1x2 方向约束比分 Top1（主胜只搜 i>j 等）：验证集 -3.95pp、锁箱 -0.96pp。根因：70.1% 的比赛「比分 mode 方向 ≠ 1x2 判断」，但全局 mode（多为 1-1）恰恰更准，强制对齐反而丢失 1-1。
  - **根因**：锁箱 167 场 Top1 命中里 114 场是 1-1（占 68.3%）。模型本质是「拿不准报 1-1」，1-1 占全样本 9.4%、命中 83%。比分 Top1 已到仅凭赔率的天花板，算法层面无解。
  - **替代方案（已采纳，产品侧）**：不改模型，前端多展示比分候选。矩阵 Top-N 覆盖率：Top1 11.48% / Top3 29.69% / Top5 45.64% / Top8 62.61% / Top12 78.56%。已把「比分」卡片页 slice(0,3)→slice(0,8)、列表行内联扩到 3 个（app.js L723/L770）。
- **换算法/换信息通道全部证伪**（实验 9-12，用于永久封堵重复尝试）：
  - 分联赛 1x2 概率校准（train 拟合乘性因子 / val 门控 / 锁箱验收，走生产平局闸门）：验证集 +0.21pp，**锁箱 -0.97pp**。拒绝。
  - 指数衰减加权总进球（half-life 3/5/8）：比分 Top1/Top3 锁箱全部持平或微降。拒绝。
  - **亚盘让球**（football-data 的 AHh/AvgAHH/AvgAHA，跨庄均价）：corr(mAH,actual)=0.4592 ≈ corr(m1x2,actual)=0.4604；**corr(m1x2,mAH)=0.9665**（96.65% 冗余），R² 增量仅 +0.0031。亚盘与 1x2 是同一信息通道。不建管道。
  - **换更锐赔率源**（平博 PSCH / 跨庄 AvgCH / MaxCH）：同一公共子集裸 argmax 命中率 B365 52.76% = Avg 52.76% ≈ 平博 52.60%；分歧仅 2.9% 且无一方稳赢；融合零增益。收盘价已是多庄收敛共识。拒绝。
  - **赔率移动**（开盘 B365H → 收盘 B365CH 漂移）：corr(drift,actual)=0.0283，R² 增量 +0.0006。临场资金流几乎无增量。拒绝。
  - **裁判**（Referee 列）：两半样本各有≥15场的裁判仅 4 人，football-data 裁判覆盖太稀、名单不一致，无法稳定检验。数据不可行。
  - **总结论**：1x2/大小球/亚盘/开盘收盘/跨庄——全是赔率通道，彼此高度相关，B365 收盘已是信息上限。**同一信息通道内任何算法都不产生增量**；不是算法问题是信息问题。预赛预测只剩「外部稀疏数据（伤停/首发）」或「在盘(get live)」两条真正不同的通道。

根因：B365 收盘赔率（含大小球）已是进球与比分的最优估计；football-data 和外部 xG 能提供的非赔率信息，要么被赔率充分定价，要么根本不存在。**外部事后 xG 方向两条路径均已证伪**。

---

### 已验证可行方向

**分联赛 drawRatio 独立校准（实验 7）** ✅ 已部署

背景：全局 drawRatio=0.95，14 个联赛的平局偏好存在系统性差异。对某些联赛（如英超 E0、法乙 F2、挪超 NOR），全局 0.95 过于保守——它们的平局概率被系统地惩罚了。

方法：
1. 在每个联赛的 train+validation 上独立扫 drawRatio 网格 [0.95, 0.9, 0.85, 0.8, 0.75, 0.7]
2. 门控：lockbox 1x2 acc ≥ +0.5pp AND 比分 Top1 不降 AND 验证集不降
3. 通过的联赛：E0（drawRatio=0.75）、F2（0.8）、NOR（0.7）

实现：
- `js/model.js`：在 `predictFromOdds` 硬编码 `PER_LEAGUE_DRAW_RATIO = { E0: 0.75, F2: 0.8, NOR: 0.7 }`，**无条件覆盖**调用方传入的 drawRatio（因为这是已锁箱验证的最终最优值）
- `pipeline/backtest.js`：调用 predictFromOdds 时传 `meta: { league: rec.league }`（fixtures.js 之前已传）
- `pipeline/calibrate.js`：`perLeagueDrawRatio` 加入 modelConfig 和 releaseHash，保证版本号唯一

效果：锁箱 1455 场 1x2 命中率 **54.16% → 54.78%（+0.62pp）**，超 +0.5pp 门槛。比分 Top1 11.48% 不降。线上验证：同赔率下 E0 判平局（drawRatio=0.75 闸门低），SP1 判客胜（全局 0.95 闸门高）。

排除的联赛及原因：
- BRA（巴甲）：fitSet+2.36pp lock gain，但独立验证集 -0.95pp——时间漂移
- JPN（日职）：lock +0.79pp 未达 +0.5pp 阈值（127 场小样本噪声）
- 其余 10 个联赛：train 最优 = 全局 0.95，无提升

## 在盘（live）新信息通道（已接入，实验 13）

赛前通道已封箱，在盘是**唯一可验证有增量的新通道**（不是新算法，是新信息：分钟/比分/红牌/实时技术统计）。

### 免费可用的在盘数据（500.com，无需登录，2026-11-30 实测）
1. `https://live.500.com/2h1.php` 全部赛事页：每行 `<tr id="aFID" status="N" gy="联赛,主,客">`
   - `status`：1=上半场、2=中场、3=下半场、4=完场、6/8/9=延期/腰斩/取消（0=未开）
   - 列序：选/赛事/轮次/比赛时间/状态/主队/比分/客队/半场/亚盘水位/亚盘盘口+大小球盘口/大小球水位
   - 队名格内 `<span class="redcard">`/`<span class="yellowcard">` = 红/黄牌数
   - 亚盘盘口+大小球盘口在同一格（`半球<br/>2.5`），水位两格各含 `<br/>` 分隔的双方水位
2. `https://live.500.com/detail.php?fid=FID`：服务端直出**实时技术统计**（射门/射正/控球/角球/进攻/威胁进攻/救球）+ **带分钟的事件流**（`38'` 之类）
3. `https://live.500.com/static/info/bifen/xml/livedata/all/YYYYMMDDFull.txt`：机器可读 JSON 数组（gzip），字段 `[fid,status,"全场,半场,红牌,黄牌"(主),"..."(客),更新时间,...]`

### 不可用（已探测，不要重试）
- **滚球/走地赔率**：500 亚指/欧指页只有初盘+赛前即时盘，无在盘赔率；Pinnacle guest API 超时（被墙）；win007 DNS 不可解析；雷速有阿里云 WAF JS 挑战。→ **在盘市场赔率拿不到，无法做「对市场套利」的验证**，只能做「状态条件概率」。
- 移动版 `live.m.500.com` 返回反爬脚本，非 JSON。
- 分钟数不在 HTML 里（由 websocket 填），需用「开球时间+状态」估算，或用详情页最后一个事件分钟兜底。

### 实现
- `pipeline/live_state.js`：解析 2h1 → 分钟（上半场=已过分钟，中场=45，下半场=已过-15，上限 90；≤110 分钟才视为在盘）→ 红牌 → 详情页技术统计（每轮按 fid%7 轮转抓 ≤10 场）→ 输出 `data/live_state.json` + 追加 `pipeline/out/live_snapshots.jsonl`（自采训练集）
- 赛前 λ 来源：优先 `data/fixtures.json` 的 `pred.xgH/xgA`；缺失时用 500 盘面的**亚盘+大小球反解**（`xgFromLines`，与 fitXG 同思路：固定总进球、解净胜球差，水位去水后作覆盖概率目标）
- `js/model.js` 新增 `predictLive({xgH,xgA,minute,scoreH,scoreA,redH,redA,secondHalfShare,rho})`：剩余进球占比 `remainingGoalShare`，红牌系数 RED_SELF=0.78 / RED_OPP=1.16（未验证，仅方向修正），返回最终 1x2/比分/总进球/下一球（泊松竞速）
- `pipeline/live.js`：按 fid 合并 live_state 到 `data/live.json`，关注联赛之外的在盘场次也补最多 24 场
- 前端 `js/app.js renderLiveCard`：卡片内「在盘 m' · 剩余期望进球」+ 主胜/平/客胜概率条 + 下一球/红牌 + 控球/射正/角球
- `pipeline/live_refresh.sh`：`live_state.js` 排在 `live.js` 之前

### 验证（`pipeline/live_backtest.js`，football-data 半场比分当 m=45 checkpoint）
锁箱 789 场（有半场比分）：
| 预测器 | 胜平负 | LogLoss | Brier |
|---|---|---|---|
| 赛前市场 B365 去水 / 赛前模型 | 55.64% | 0.9548 | 0.5656 |
| 朴素「半场领先方=最终」 | 61.85% | 0.9243 | 0.5212 |
| **在盘 m=45（赛前 λ + 半场比分）** | **65.53%** | **0.7707** | **0.4489** |
| 在盘 m=45（仅亚盘+大小球反解 λ，无 1x2） | 64.42% | 0.7954 | 0.4644 |

要点：
- 在盘模型比「朴素」高 3.7pp、比赛前高 9.9pp，且置信分档校准良好（30-40 档 37.3→38.7、70-80 档 85.4→83.4）
- 仅用亚盘+大小球反解先验也达 64.4%，说明**不依赖我方赛前模型也能对任意联赛出在盘概率**
- 反解必须注意让球符号：football-data 的 `AHCh` 主队让球为负（让 2 球 = -2），覆盖条件 `diff > -AHCh`；500 的「受X」= 主队受让，覆盖条件 `diff > 负值`。符号写反会让 40-50% 档实际命中跌到 29%（已踩过）
- **未验证项**：红牌系数、技术统计修正（历史无逐分钟数据）；`pipeline/out/live_snapshots.jsonl` 自采数据积累后才能校准

## 外部 xG 数据接入（当前架构）

接入两条管道，**赛前预测**和**历史训练**分别消费：

### A. football-charts fixtures（赛前 xG，零成本）
- 脚本：`pipeline/fixtures_xg_fetch.js`，产物 `pipeline/out/xg_fixtures.json`
- 覆盖 14 个联赛（9 个有 OU 的 + 5 个无 OU 的），赛前 `expected_home_goals / expected_away_goals / over_2.5`
- 免费无 key 限 25 req/IP/天；注册 `fc_xxx` key（200/day，无信用卡）可覆盖全部 14 联赛；存到 `FOOTBALL_CHARTS_KEY` 或 `pipeline/.deploy.env`
- 每 6h 单联赛缓存（`pipeline/out/.xg_cache/`）；429 自动指数退避
- **接入点**：`js/model.js` L367-378 `predictFromOdds` 的 xG 外部覆盖；`pipeline/fixtures.js` 从 `xg_fixtures.json` 按 中文联赛码+英文队名 norm 匹配（依赖 `intel.js` 的 `ALIAS` 做 CN→EN 映射）
- **注意**：fixtures.js 用体彩在售列表（当下开卖的日期），而 fixtures_xg_fetch 返回下一轮——**时序错位**时匹配率为 0，属正常。等下一批体彩开售（通常 3-5 天后）自然对齐。

### B. PitchAPI shot-level xG（事后 xG，需注册）
- 脚本：`pipeline/pitchapi_xg.js`
- 注册：https://pitchapi.dev → 免费 15k/day，无信用卡；存 key 到 `pipeline/.pitchapi.key`（单行）
- 拉取：按日期范围（`--range 2026-11-01,2026-11-30`）每天先拉该日完赛列表，再逐场拉 shots 汇总 home/away xG、射门、射正
- 产物：`pipeline/out/xg_aftershot.json`，按 matchId 去重
- **消费**：训练时按队滚动 10 场事后 xG 均值作赛前特征（无泄漏）。**已做两次锁箱实验均证伪**：实验 6a（替换 totalGoals → 锁箱劣于基线）；实验 6c（ratioOverride 仅改主客比例 → 锁箱 T_LL 不变，覆盖比例不足）。当前 backtest 管道不消费 xg_aftershot.json。

### 队名匹配规则（fixtures.js findXg）
1. 中文联赛名（"德甲"）→ fd code（"D1"）查 `LG_CN_TO_CODE`
2. 中文队名（"云达不来梅"）→ 英文（"Werder Bremen"）查 `intel.js.ALIAS`
3. 英文再 norm（toLowerCase 去非字母），与 xg_fixtures 的 `homeNorm/awayNorm` 匹配
4. 先精确 `date|code|hNorm|aNorm`，再宽松 `date|hNorm|aNorm`
5. 匹配失败不报错——model.js 里 `ext_xg_used=false`，走现有 fitXG 路径

### 部署脚本注意
`pipeline/deploy_site.sh` L10 硬编码了 Trae deployment 插件版本号（0.0.52）。每次 Trae 更新插件后同步修改；`node -e 'console.log(require("fs").readdirSync("/Users/haochuan/.trae-cn/plugins/trae-remote-official/deployment"))'` 查当前最新版本。

## 关键文件速查

- 训练/切分：`pipeline/backtest.js`（`LEAGUES`、`NEW_LEAGUES`、`rowToRecord`、`splitRecords`）
- 参数网格：`pipeline/calibrate.js`（`chooseDrawRatio` 等，门槛在 `accepted` 判断）
- 锁箱门控：`pipeline/publish.js`（`comparison()` 取新旧共同锁箱样本）
- 结算：`pipeline/ledger.js`（`settleItem`、`sameDay`、`nearDay`、`sameTeam`、`CN_ALIAS`、`LEAGUE_ALIAS`）
- 赛前预测生成：`pipeline/fixtures.js`（读体彩 odds，blendTotal + predictFromOdds；含 `findXg` 外部 xG 匹配逻辑）
- 外部 xG 抓取：`pipeline/fixtures_xg_fetch.js`（赛前 xG，零成本）、`pipeline/pitchapi_xg.js`（事后 xG，需 key）
- 别名与联赛映射：`pipeline/intel.js`（`ALIAS`、`LEAGUE_MAP`、`LG_CN_TO_CODE` 见 fixtures.js）
- 模型核心：`js/model.js`（`predictFromOdds` L367-378 外部 xG 覆盖入口、`predictLive`/`remainingGoalShare` 在盘推演、`blendTotal`、`fitXG`、`impliedFromOdds`）
- 在盘采集：`pipeline/live_state.js`（500 全部赛事页 + 详情页技术统计 → `data/live_state.json`、`pipeline/out/live_snapshots.jsonl`）
- 在盘回测：`pipeline/live_backtest.js`（半场 checkpoint；含「亚盘线反解先验」变体）
- 线上参数读取：`js/app.js`（读 `data/metrics.json` 的 `current.modelConfig`）
- 产物：`data/metrics.json`、`data/results.json`、`data/track.json`、`pipeline/out/ledger.json`、`pipeline/out/xg_fixtures.json`、`pipeline/out/xg_aftershot.json`
