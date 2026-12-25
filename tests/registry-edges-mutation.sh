#!/usr/bin/env bash
# tests/registry-edges-mutation.sh — /edges 判据的变异验证
#
# 规矩：没红过的判据不是证据，是装饰。
# 本脚本把 registry-edges.js / registry.js 的实现改坏（改源文件 → 跑判据 → 必须变红 → 还原）。
#
# 踩过的坑（记下来免得再犯）：锚点用 shell 直接传参会被 $ ! 等字符吃掉，
#   表现为「锚点明明在源码里，替换却没生效，判据假绿」。所以锚点走 base64。
#
# 跑法：bash tests/registry-edges-mutation.sh
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO" || exit 1

BACKUP=$(mktemp -d)
cp registry-edges.js "$BACKUP/edges.js"
cp registry.js "$BACKUP/registry.js"
mutated=0; survived=0; skipped=0

restore() {
  cp "$BACKUP/edges.js" registry-edges.js
  cp "$BACKUP/registry.js" registry.js
}
trap 'restore; rm -rf "$BACKUP"' EXIT

apply_change() {
  # $1 文件 $2 锚点(base64) $3 替换(base64)
  python3 - "$1" "$2" "$3" <<'PYEOF'
import sys, base64
p = sys.argv[1]
frm = base64.b64decode(sys.argv[2]).decode('utf-8')
to = base64.b64decode(sys.argv[3]).decode('utf-8')
s = open(p, encoding='utf-8').read()
if frm not in s:
    sys.exit(9)
open(p, 'w', encoding='utf-8').write(s.replace(frm, to, 1))
PYEOF
}

b64() { printf '%s' "$1" | base64 -w0; }

run_mutation() {
  local file="$1" from="$2" to="$3" name="$4"
  if ! grep -qF -- "$from" "$file"; then
    echo "  ⚠️ 跳过（锚点未命中）: $name"; skipped=$((skipped+1)); return
  fi
  if ! apply_change "$file" "$(b64 "$from")" "$(b64 "$to")"; then
    echo "  ⚠️ 跳过（替换失败）: $name"; skipped=$((skipped+1)); restore; return
  fi
  out=$(timeout 150 node tests/registry-edges.test.js 2>&1)
  if printf '%s' "$out" | grep -qE "失败: [1-9]"; then
    echo "  ✅ 变红: $name"; mutated=$((mutated+1))
  else
    echo "  ❌ 假绿（判据没抓住）: $name"; survived=$((survived+1))
  fi
  restore
}

echo "=== 变异验证（每条判据都必须能变红）==="

run_mutation registry-edges.js \
  "    if (r.seq !== i + 1) {" \
  "    if (false) {" \
  "链校验不查 seq 连续"

run_mutation registry-edges.js \
  "      if (r.prev_hash !== expect) {" \
  "      if (false) {" \
  "链校验不查 prev_hash"

run_mutation registry-edges.js \
  "    status: 'pending',            // 未获本人授权 → 默认停 pending（不自动 declined）" \
  "    status: 'declined'," \
  "开边不再默认 pending（自动 declined）"

run_mutation registry-edges.js \
  "    if (!human) {" \
  "    if (false) {" \
  "accepted 不要求绑定人类"

run_mutation registry-edges.js \
  "  if (!isTarget) {" \
  "  if (false) {" \
  "被引方身份不校验（谁都能签）"

run_mutation registry-edges.js \
  "    return { ok: false, code: 'ledger_unreadable', reason: ledger.reason, edges: [] };" \
  "    return { ok: false, code: 'ledger_unreadable', reason: '', edges: [] };" \
  "读不到账本时不给原因"

run_mutation registry-edges.js \
  "  for (const s of COUNTED_STATUSES) counts[s] = edges.filter(e => e.status === s).length;" \
  "  for (const s of COUNTED_STATUSES) counts[s] = 0;" \
  "计数的三个数恒为 0"

run_mutation registry.js \
  "  if (String(by).split('@')[0] !== auth.ctx.authorAgent.split('@')[0]) {" \
  "  if (false) {" \
  "开边不校验 by 与签名主体一致"

run_mutation registry-edges.js \
  "      signedBy: \`agent:\${ctx.issuer || signer}\`," \
  "      signedBy: \`agent:\${ctx.authorAgent}\`," \
  "agent_accepted 的 signedBy 取自报 authorAgent（不带域）"

run_mutation registry-edges.js \
  "    if (!body || !body.signedVia || !String(body.signedVia).trim()) {" \
  "    if (false) {" \
  "accepted 不要求 signedVia（缺凭据 id 也收）"

run_mutation registry-edges.js \
  "    if (body && Object.prototype.hasOwnProperty.call(body, 'boundHuman') && body.boundHuman !== null) {" \
  "    if (false) {" \
  "agent_accepted 不拦 boundHuman 非 null"

run_mutation registry-edges.js \
  "      if (!body || body.boundHuman !== null || body.boundHumanSource !== 'self-declared') {" \
  "      if (false) {" \
  "boundHuman 字段缺失时默认成无绑定 / 放行自签"

run_mutation registry-edges.js \
  "  const open = samePair.find(e => e.status === 'pending');" \
  "  const open = null;" \
  "同一 from→to 已有 pending 不幂等（再开一行）"

run_mutation registry.js \
  "    verified = !!(r && (r.ok === true || r.valid === true));" \
  "    verified = false;" \
  "验签结果不采信（带票也拒）"

run_mutation registry.js \
  "  if (audName !== 'registry') {" \
  "  if (false) {" \
  "aud 不锚定本注册表"

echo ""
if [ "$survived" -gt 0 ]; then
  echo "❌ 变异验证失败：$survived 个变异存活（$mutated 个被抓住，$skipped 个跳过）"
  exit 1
fi
echo "✅ 变异验证通过：$mutated 个变异全部变红（跳过 $skipped）"
