#!/bin/bash
# ============================================
# A2A 服务守护脚本 — 监控 3100 (server) + 3099 (registry)
# 2026-08-26 扩展：新增 3099 监控 + v5 manage 脚本集成
# 2026-07-07 创建
# 2026-10-10 迁移：从 skills/shared-a2a-skill/ 搬到 csb-a2a-aip/（跟 A2A 服务同仓）
# ============================================
# 用 cron 每 5 分钟跑一次：
#   */5 * * * * /bin/bash /root/.openclaw/workspace/csb-a2a-aip/a2a-guardian.sh
#
# 异常时自动重启 + 飞书告警
# ============================================

set -u

WORKSPACE="/root/.openclaw/workspace"
# A2A_DIR 取脚本自身所在目录（脚本已在 csb-a2a-aip/ 下）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
A2A_DIR="$SCRIPT_DIR"
LOG_FILE="$WORKSPACE/memory/a2a-guardian-$(date +%Y).log"
TIMESTAMP=$(date '+%Y-%m-%d %H:%M:%S')

# 飞书发送
NOTIFY_SCRIPT="$WORKSPACE/csb-community-server/notify-feishu.sh"

send_feishu() {
  local msg="$1"
  if [ -x "$NOTIFY_SCRIPT" ]; then
    bash "$NOTIFY_SCRIPT" "$msg" > /tmp/a2a-guardian-feishu.log 2>&1
  fi
}

# 检查端口是否在监听（不依赖 ss/lsof，兼容精简环境）
check_port() {
  local port=$1 hex
  hex=$(printf '%04X' "${port}")
  awk -v h="$hex" 'NR>1 && $2 ~ h"$" && $4=="0A" {found=1; exit} END{exit !found}' /proc/net/tcp /proc/net/tcp6 2>/dev/null
}

# 检查 HTTP 200（用 /health 端点，更可靠）
check_http() {
  local port=$1 code
  code=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 5 "http://localhost:${port}/health" 2>/dev/null)
  [ "$code" = "200" ]
}

# 检查 3099（registry 没 /health，用 /agents 替代）
check_registry() {
  local code
  code=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 5 "http://localhost:3099/agents" 2>/dev/null)
  [ "$code" = "200" ]
}

# ============================================
# 主流程：分两段独立检查（一个挂了不影响另一个告警）
# ============================================
{
  echo "--- $TIMESTAMP ---"

  # ===== 3100 Server =====
  if check_port 3100 && check_http 3100; then
    echo "[OK] A2A Server :3100 → 200"
  else
    echo "[FAIL] A2A Server :3100 不健康，尝试重启..."
    # 尝试重启（systemd 优先，失败再 fallback 到 csb-a2a-aip/start.sh）
    if systemctl restart mingde-a2a.service 2>/dev/null; then
      sleep 5
    else
      echo "  systemd restart 失败，尝试 cd $A2A_DIR && nohup node server_v5.js..."
      cd "$A2A_DIR" && nohup node server_v5.js > "$A2A_DIR/logs/server-v5-3100.log" 2>&1 &
      sleep 5
    fi

    if check_port 3100 && check_http 3100; then
      echo "[RECOVERY-OK] A2A Server :3100 重启后恢复"
      send_feishu "✅ [A2A 守护] :3100 异常后已自动重启恢复（$TIMESTAMP）"
    else
      echo "[RECOVERY-FAIL] A2A Server :3100 重启后仍不可达"
      send_feishu "🚨 [A2A 守护] :3100 不可达，自动重启失败！需人工处理（$TIMESTAMP）"
    fi
  fi

  # ===== 3099 Registry（v5）=====
  if check_port 3099 && check_registry; then
    echo "[OK] A2A Registry :3099 → 200"
  else
    echo "[FAIL] A2A Registry :3099 不健康，尝试重启..."
    # 用 v5 专用脚本（manage-3099.sh），不动老 a2a-registry.service
    if [ -x "$A2A_DIR/manage-3099.sh" ]; then
      bash "$A2A_DIR/manage-3099.sh" restart > /tmp/manage-3099.out 2>&1
      sleep 3
    else
      echo "  manage-3099.sh 不存在，fallback 到 node start-registry.js"
      cd "$A2A_DIR" && nohup node start-registry.js > "$A2A_DIR/logs/registry-v5.log" 2>&1 &
      sleep 3
    fi

    if check_port 3099 && check_registry; then
      echo "[RECOVERY-OK] A2A Registry :3099 重启后恢复"
      send_feishu "✅ [A2A 守护] :3099 异常后已自动重启恢复（$TIMESTAMP）"
    else
      echo "[RECOVERY-FAIL] A2A Registry :3099 重启后仍不可达"
      send_feishu "🚨 [A2A 守护] :3099 不可达，自动重启失败！需人工处理（$TIMESTAMP）"
    fi
  fi
} >> "$LOG_FILE" 2>&1
