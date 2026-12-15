#!/usr/bin/env bash
# 真实赛果 → 时间外选参 → 发布指标/赛果 → 情报 → 校验 → 部署。
set -euo pipefail
# launchd 启动时 PATH 极简，node 在 /usr/local/bin，必须显式补上
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p pipeline/out
LOG="$ROOT/pipeline/out/daily.log"
STAMP="$ROOT/pipeline/out/.last_success"
LOCK="$ROOT/pipeline/out/.run.lock"
# 同一时间只允许一个实例（定时任务 / 系统计划可能撞车）
# FORCE_RUN=1 时强制清掉残留锁（云端实例被杀会留下死锁）
if [ "${FORCE_RUN:-0}" = "1" ]; then
  rmdir "$LOCK" 2>/dev/null || true
fi
if ! mkdir "$LOCK" 2>/dev/null; then
  _mtime=$(stat -c %Y "$LOCK" 2>/dev/null || stat -f %m "$LOCK" 2>/dev/null || date +%s)
  age=$(( $(date +%s) - _mtime ))
  if [ "$age" -gt 1200 ]; then
    rmdir "$LOCK" 2>/dev/null || true
  fi
  if ! mkdir "$LOCK" 2>/dev/null; then
    echo "[daily] 已有实例在运行（${age}s），跳过本次"
    exit 0
  fi
fi
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT
# 防重复：55 分钟内已成功跑过则跳过（定时任务与系统计划可能同时触发）
if [ -f "$STAMP" ] && [ "${FORCE_RUN:-0}" != "1" ]; then
  last="$(cat "$STAMP" 2>/dev/null || echo 0)"
  now="$(date +%s)"
  if [ $((now - last)) -lt 3300 ]; then
    echo "[daily] 最近一次成功运行在 $(( (now - last) / 60 )) 分钟前，跳过本次"
    exit 0
  fi
fi
exec > >(tee -a "$LOG") 2>&1
echo "==================== daily run $(date '+%Y-%m-%d %H:%M:%S %Z') ===================="
TD="$(ls -d /Users/haochuan/.trae-cn/plugins/trae-remote-official/deployment/*/skills/deployment/scripts/trae-deploy 2>/dev/null | tail -1)" || true
SITE_ID="37ktgpccit07811trsh"
TAGS="123,156,167"
fail() { echo "[daily] FAIL: $1"; exit 1; }

echo "[1/13] refresh results ..."
node pipeline/backtest.js --refresh --fetch-only || fail "赛果刷新失败"
echo "[2/13] weather backfill (incremental) ..."
node pipeline/weather_backfill.js || fail "天气回填失败"
echo "[3/13] chronological validation ..."
node pipeline/calibrate.js || fail "时间外校准失败"
echo "[4/13] publish metrics/results ..."
node pipeline/publish.js || fail "发布产物失败"
echo "[5/13] upset history library ..."
node pipeline/upset.js || fail "爆冷历史库生成失败"
echo "[6/13] UCL history library ..."
node pipeline/ucl_history.js || fail "欧冠历史库生成失败"
echo "[7/13] intel ..."
node pipeline/intel.js --refresh || fail "情报更新失败"
echo "[8/13] live board + asia results + fixtures ..."
node pipeline/live.js || fail "实时比分抓取失败"
node pipeline/asia_history.js || fail "亚洲赛果历史库生成失败"
node pipeline/fixtures.js || fail "赛程快照生成失败"
echo "[8/13] injuries (auto) ..."
# 伤停抓取失败不影响主流程：保留上一轮 injuries.json，前端照旧展示并标明抓取时间
node pipeline/injuries.js || echo "[daily] 伤停抓取失败，保留上一轮数据"
node pipeline/injury_adjust.js || echo "[daily] 伤停修正失败，保留上一轮修正"
echo "[8/13] lottery (auto) ..."
bash pipeline/lottery_refresh.sh || echo "[daily] 彩票开奖刷新失败，保留上一轮数据"
echo "[9/13] recent live results ..."
node pipeline/live_results.js || fail "近期赛果拉取失败"
echo "[10/13] ledger (预测 vs 赛果) ..."
node pipeline/ledger.js || fail "预测对照失败"
echo "[11/13] results freshness gate ..."
node pipeline/verify_freshness.js || fail "赛果不是最新/最全，禁止部署"
for f in js/*.js pipeline/*.js; do node --check "$f" || fail "JS 语法错误: $f"; done
node -e 'const fs=require("fs"); for(const f of process.argv.slice(1)) JSON.parse(fs.readFileSync(f,"utf8")); const m=require("./data/metrics.json"); const r=require("./data/results.json"); if(!m.current||!m.current.test||!Array.isArray(r.matches)) process.exit(1)' data/*.json || fail "JSON/数据契约非法"

if [ "${SKIP_DEPLOY:-0}" = "1" ]; then
  date +%s > "$STAMP"
  echo "[12/13] SKIP_DEPLOY=1，管道完成，未部署。"
  exit 0
fi
echo "[12/13] deploy ..."
SRC="$(mktemp -d "${TMPDIR:-/tmp}/trae-deploy.XXXXXX")"
mkdir -p "$SRC/public/css" "$SRC/public/js" "$SRC/public/data"
cp index.html admin.html "$SRC/public/"
cp css/* "$SRC/public/css/"
cp js/*.js "$SRC/public/js/"
cp data/*.json "$SRC/public/data/"
echo '{}' > "$SRC/exec.json"
CREATE_OUT="$(sh "$TD" deployments create \
  --site-id "$SITE_ID" \
  --title "球析家 · 时间外模型 $(date '+%m-%d')" \
  --description "真实赛果、时间外回测、预测复盘后台与手机端" \
  --type static-web --source-dir "$SRC" \
  --execution-config "$SRC/exec.json" --app-tags "$TAGS" 2>/dev/null || true)"
DEPLOY_ID="$(printf '%s' "$CREATE_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log((j.data&&j.data.deployment_id)||"")}catch(e){const lines=s.trim().split(/\n/);console.log(lines[lines.length-1]||"")}})')"
echo "[daily] deployment-id: $DEPLOY_ID"
[ -n "$DEPLOY_ID" ] || fail "未拿到 deployment-id"
sh "$TD" deployments wait --deployment-id "$DEPLOY_ID" --timeout-seconds 240 || fail "部署等待失败"
rm -rf "$SRC"
date +%s > "$STAMP"
echo "[daily] 全部完成 $(date '+%Y-%m-%d %H:%M:%S %Z')"
