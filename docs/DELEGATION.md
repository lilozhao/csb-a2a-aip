# 委托（delegation）与 authority 证书

> 代码：`delegation-manager.js`（证书/信任表）· `delegation-handler.js`（server_v5 入站闸）· `delegation-worker.js`（委托任务执行）
> 回归：`tests/delegation-temporal-failclosed.test.js`（13 条）· `tests/delegation-worker-authority.test.js`（7 条）

## 1. 模型

一次委托 = 消息里带一个 `authority` 头：

```json
{
  "delegated_by": "一澜",
  "scope": ["csb-protocol"],
  "level": "execute",
  "delegation_id": "del_1733..._a1b2c3d4",
  "issued_at": 1765000000000,
  "expires_at": 1765000600000
}
```

接收方 `validateMessage()` 判定：本地信任表里是否存在 `grantor=delegated_by` 且 scope 命中的条目，且时间与窗口自洽。生效级别 = `min(authority.level, trust.level)`。

签发（本机）：

```bash
node -e "const {DelegationManager}=require('./delegation-manager.js');const dm=new DelegationManager({storePath:'./delegations.local.json'});dm.loadFromFile('./delegations.local.json');dm.addTrust('一澜','若兰',{scope:['csb-protocol'],level:'execute',expiresAt:Date.now()+7*86400e3})"
```

## 2. 2026-12-12 P0 收紧（对照 CVE-2026-82400）

CVE-2026-82400 的教训是**校验器没读签名载荷里已有的时间字段**。我们的 delegation 更原始：`authority` 根本没有签名。P0 先把「假绿」的两条路堵掉。

### 2.1 时间校验改为 fail closed（`validateMessage`）

| 输入 | 修复前 | 修复后 |
|---|---|---|
| `expires_at` 缺失 | ✅ 放行（跳过检查） | ❌ 拒 |
| `expires_at: "forever"` | ✅ 放行（`NaN < now` 为 false） | ❌ 拒 |
| `issued_at > expires_at` | ✅ 放行 | ❌ 拒（窗口倒置） |
| `expires_at - issued_at > 24h` | ✅ 放行 | ❌ 拒（超上限） |
| `expires_at` 晚于父信任条目 | ✅ 放行 | ❌ 拒（子不得活过父） |
| `delegation_id` 与条目不符 | 不校验 | ❌ 拒 |
| 过期判定 | 两次 `Date.now()` | 单一 `now`，右开：`now >= expires_at` 即失效 |

**⚠️ 破坏性变更**：修复前 `validateMessage` 允许省略 `issued_at/expires_at`，修复后**必须提供**（无默认窗口——给默认等于又造一次「没查」）。`wrapMessage()` 一直会写这两个字段（`ttlMs` 默认 10 分钟），走标准路径不受影响；手写证书或旧脚本需补上。

### 2.2 远程撤销关闭（`delegation.revoke`）

撤销是破坏性动作，而 `delegated_by` 只是自述字段——PoC 证明伪造 `authority` + `sender.name` 就能远程删掉信任条目。P0 处置：

- **默认拒绝网络内撤销**，回 `REMOTE_ADMIN_REQUIRED`（审计同步落哈希链）。
- 放行只有两条路：
  1. `metadata.localAdmin === true` —— 只能由服务层按 socket 回环 / 本地 CLI 注入，**消息体自述一律不算**；
  2. 本机配置 `A2A_DELEGATION_ADMIN_TOKEN=*** 并携带 `cmd.admin_token`（常量时间比较）。
- 推荐做法仍是宿主机本地执行 `dm.revokeTrust(id)`。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `A2A_DELEGATION_ADMIN_TOKEN` | 未设 | 设置后才允许带 `admin_token` 的远程撤销；未设 = 远程撤销全拒 |

## 3. P0 未解的（有意留到签名评审）

**authority 无签名**：`delegated_by`、`grantee` 仍是自述字段。P0 之后，伪造者不能再靠「省略时间字段」或「远程撤销」得手，但如果他知道 grantor 名字且本地信任表里有一条 scope 命中的记录，仍可能构造出时间自洽的证书。

根治方案（对 `{delegated_by, grantee, scope, level, delegation_id, issued_at, expires_at, aud, nonce}` 做 Ed25519 签名，公钥取本地 pin 的 AID 而非消息内字段；并复用 AAT 已有的 `verifyDelegation` / `verifySignature` / `checkTemporal` 三段分离抽象）——按一澜 2026-12-12 决定：**作为「A2A 安全委托」单独一轮协议组评审，通过后再落地。**

在此之前不要把网络收到的 `authority` 当作授权凭据，只当作「对方声称的意图」记录。
