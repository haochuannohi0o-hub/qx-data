#!/usr/bin/env bash
# 彩票开奖数据自动同步：抓取 → 校验 → 仅在期号变化时发布
# launchd: cn.hachuan.lotto.sync，每天 21:45 / 22:40 各跑一次
# （大乐透 周一/三/六 21:25、双色球 周二/四/日 21:15 开奖，官方数据约 10-20 分钟后可抓）
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

APP="/Users/haochuan/Desktop/灏川/灏川/football-miniapp"
ANALYST="/Users/haochuan/Desktop/灏川/灏川/football-analyst"
CHECK="/Users/haochuan/Desktop/灏川/灏川/.trae/skills/lotto-data-sync/scripts/check.js"
LOG="$ANALYST/pipeline/out/lotto_sync.log"

mkdir -p "$(dirname "$LOG")"
echo "===== $(date '+%Y-%m-%d %H:%M:%S') 开始 =====" >> "$LOG"

cd "$APP" || exit 1
node scripts/fetch-dball.js >> "$LOG" 2>&1
node scripts/fetch-slotto.js >> "$LOG" 2>&1

# 校验产物并对比线上期号；只有出现「需要发布: 是」才部署，避免旧数据覆盖线上
RESULT="$(node "$CHECK" 2>&1)"
printf '%s\n' "$RESULT" >> "$LOG"

if printf '%s' "$RESULT" | grep -q "需要发布: 是"; then
  echo "[lotto] 检测到新期号，开始发布" >> "$LOG"
  bash "$ANALYST/pipeline/deploy_site.sh" >> "$LOG" 2>&1
  echo "[lotto] 发布结束，退出码 $?" >> "$LOG"
else
  echo "[lotto] 期号无变化或校验未通过，跳过发布" >> "$LOG"
fi
echo "===== $(date '+%Y-%m-%d %H:%M:%S') 结束 =====" >> "$LOG"
