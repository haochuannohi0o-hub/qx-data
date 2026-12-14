#!/usr/bin/env bash
# 彩票开奖数据自动刷新（双色球 / 大乐透）
#
# 开奖时间：双色球 周二四日 21:15，大乐透 周一三六 21:25；
# 官网一般 21:30-21:45 出公告，所以 21:00-23:00 这段每 10 分钟补一次，
# 其他时间 3 小时一次即可（只补漏，不至于把回源站打爆）。
#
# 产物：football-analyst/data/dball.json、data/slotto.json（随部署上线），
# 以及小程序内置兜底数据 src/packageDball|packageSlotto 的 TS 文件。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORKSPACE="$(cd "$(dirname "$0")/../.." 2>/dev/null && pwd || echo '')"
# 小程序目录：脚本物理路径的兄弟目录优先（与 sync-data.js 的 ../../football-analyst 口径一致）
MINIAPP=""
for cand in "$WORKSPACE/football-miniapp" "$HOME/football-miniapp"; do
  if [ -n "$cand" ] && [ -d "$cand/scripts" ]; then MINIAPP="$cand"; break; fi
done
if [ -z "$MINIAPP" ]; then
  echo "[lottery] 找不到 football-miniapp，跳过"
  exit 0
fi
STAMP_DIR="$ROOT/pipeline/out"
mkdir -p "$STAMP_DIR"

HOUR=$(date +%H)
NOW=$(date +%s)

if [ "$HOUR" -ge 21 ] && [ "$HOUR" -lt 23 ]; then
  MIN_GAP=300      # 开奖窗口：5 分钟（live-fast 每 2 分钟调一次，这里做节流）
else
  MIN_GAP=10800    # 平时：3 小时
fi

need_run() {
  local stamp="$1"
  [ -f "$stamp" ] || return 0
  local age=$(( NOW - $(stat -f %m "$stamp" 2>/dev/null || stat -c %Y "$stamp" 2>/dev/null || echo 0) ))
  [ "$age" -gt "$MIN_GAP" ]
}

run_one() {
  local name="$1" script="$2" stamp="$3"
  if ! need_run "$stamp"; then
    echo "[lottery] ${name} 未到间隔，跳过"
    return 0
  fi
  if [ ! -f "$script" ]; then
    echo "[lottery] 找不到 ${script}，跳过"
    return 0
  fi
  if node "$script" >>"$STAMP_DIR/lottery.log" 2>&1; then
    touch "$stamp"
    echo "[lottery] ${name} 已更新 $(date '+%m-%d %H:%M')"
  else
    echo "[lottery] ${name} 拉取失败，保留旧数据（详见 pipeline/out/lottery.log）"
  fi
}

# 抓取脚本已收进本仓库 pipeline/lottery，单一来源，不再依赖小程序目录
LOTTO_DIR="$ROOT/pipeline/lottery"
run_one "双色球" "$LOTTO_DIR/fetch-dball.js" "$STAMP_DIR/.dball_stamp"
run_one "大乐透" "$LOTTO_DIR/fetch-slotto.js" "$STAMP_DIR/.slotto_stamp"
