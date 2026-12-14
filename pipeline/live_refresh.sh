#!/usr/bin/env bash
# 比赛日轻量刷新：只更新赛程/即时比分/核销/实时比分，并在内容有变化时重新部署。
set -euo pipefail
# launchd 启动时 PATH 极简，node 在 /usr/local/bin，必须显式补上
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
LOG="$ROOT/pipeline/out/live_refresh.log"
LOCK="$ROOT/pipeline/out/.live.lock"
HASH_FILE="$ROOT/pipeline/out/.fixtures_hash"

# 全天运行：无赛事的时段页面应显示"暂无赛程"，而不是把前一天的快照当成进行中

if ! mkdir "$LOCK" 2>/dev/null; then
  age=$(( $(date +%s) - $(stat -f %m "$LOCK" 2>/dev/null || date +%s) ))
  [ "$age" -gt 600 ] && rmdir "$LOCK" 2>/dev/null || true
  if ! mkdir "$LOCK" 2>/dev/null; then exit 0; fi
fi
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT
mkdir -p pipeline/out
exec >> "$LOG" 2>&1
echo "---- live refresh $(date '+%Y-%m-%d %H:%M:%S') ----"

node pipeline/live_state.js
node pipeline/live.js
node pipeline/asia_history.js
node pipeline/live_results.js
node pipeline/fixtures.js
node pipeline/ledger.js

# 伤停情报：3 小时最多抓一次，临场名单更新后能跟上，又不至于把数据源打爆
INJ_STAMP="$ROOT/pipeline/out/.injuries_stamp"
INJ_AGE=$(( $(date +%s) - $(stat -f %m "$INJ_STAMP" 2>/dev/null || echo 0) ))
if [ ! -f "$INJ_STAMP" ] || [ "$INJ_AGE" -gt 10800 ]; then
  node pipeline/injuries.js || echo "[live] 伤停抓取失败，保留上一轮数据"
  node pipeline/injury_adjust.js || echo "[live] 伤停修正失败，保留上一轮修正"
  touch "$INJ_STAMP"
fi

# 彩票：开奖窗口（21-23 点）每 5 分钟补一次，其余时间 3 小时；脚本内部自己判间隔
bash pipeline/lottery_refresh.sh || echo "[live] 彩票刷新失败，保留旧数据"

HASH="$(node -e 'const f=require("./data/fixtures.json");const l=require("./data/live.json");const p=require("./data/prematch.json");let i={matches:[]};try{i=require("./data/injuries.json")}catch(e){};let a={matches:[]};try{a=require("./data/injury-adjust.json")}catch(e){};let d={generatedAt:""},s={generatedAt:""};try{d=require("./data/dball.json")}catch(e){};try{s=require("./data/slotto.json")}catch(e){};const h=require("crypto").createHash("sha1").update(JSON.stringify({f:f.matches,l:l.matches,p:p.matches,i:i.matches,a:a.matches,d:d.generatedAt,s:s.generatedAt})).digest("hex");console.log(h)')"
OLD="$(cat "$HASH_FILE" 2>/dev/null || echo '')"
# 内容没变时也要每 10 分钟发一次心跳，否则页面上的更新时间会冻结，前端会误报"数据未更新"
OLD_TS=$(stat -f %m "$HASH_FILE" 2>/dev/null || echo 0)
AGE=$(( $(date +%s) - OLD_TS ))
if [ "$HASH" = "$OLD" ] && [ "$AGE" -lt 600 ]; then
  echo "[live] 数据无变化且 10 分钟内已发布，跳过部署"
  exit 0
fi
DEPLOY_TITLE="Get Rich上岸！ · 实时赛果 $(date '+%m-%d %H:%M')" bash pipeline/deploy_site.sh
echo "$HASH" > "$HASH_FILE"
