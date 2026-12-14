#!/usr/bin/env bash
# 部署当前站点产物（daily.sh 与 live_refresh.sh 共用）。
set -euo pipefail
# launchd 启动时 PATH 极简，node 在 /usr/local/bin，必须显式补上
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# 载入部署上下文：launchd 下没有 Trae 运行时环境变量，trae-deploy 会报 MISSING_RUNTIME_CONTEXT
if [ -f "$ROOT/pipeline/.deploy.env" ]; then set -a; . "$ROOT/pipeline/.deploy.env"; set +a; fi
TD="$(ls -d /Users/haochuan/.trae-cn/plugins/trae-remote-official/deployment/*/skills/deployment/scripts/trae-deploy 2>/dev/null | tail -1)"
SITE_ID="37ktgpccit07811trsh"
TAGS="123,156,167"
TITLE="${DEPLOY_TITLE:-球析家 · 时间外模型 $(date '+%m-%d')}"

SRC="$(mktemp -d "${TMPDIR:-/tmp}/trae-deploy.XXXXXX")"
trap 'rm -rf "$SRC"' EXIT
mkdir -p "$SRC/public/css" "$SRC/public/js" "$SRC/public/data"
cp index.html admin.html "$SRC/public/"
cp css/* "$SRC/public/css/"
cp js/*.js "$SRC/public/js/"
cp data/*.json "$SRC/public/data/"
echo '{}' > "$SRC/exec.json"
CREATE_OUT="$(sh "$TD" deployments create \
  --site-id "$SITE_ID" \
  --title "$TITLE" \
  --description "真实赛果、时间外回测、预测复盘后台与手机端" \
  --type static-web --source-dir "$SRC" \
  --execution-config "$SRC/exec.json" --app-tags "$TAGS" 2>"$SRC/err.log" || true)"
DEPLOY_ID="$(printf '%s' "$CREATE_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log((j.data&&j.data.deployment_id)||"")}catch(e){const lines=s.trim().split(/\n/);console.log(lines[lines.length-1]||"")}})')"
if [ -z "$DEPLOY_ID" ]; then
  echo "[deploy] 创建失败：$(head -c 400 "$SRC/err.log" 2>/dev/null)"
  echo "[deploy] 若为 MISSING_RUNTIME_CONTEXT / 401，请检查 pipeline/.deploy.env 与 Trae 登录态"
fi
echo "[deploy] deployment-id: $DEPLOY_ID"
[ -n "$DEPLOY_ID" ] || exit 1
sh "$TD" deployments wait --deployment-id "$DEPLOY_ID" --timeout-seconds 240
echo "[deploy] 完成 $DEPLOY_ID"
