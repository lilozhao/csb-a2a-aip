# CHANGELOG · csb-a2a-aip

## v5.5.3（2026-12-25）— 对外广告端口支持：A2A_PUBLIC_PORT（frp 映射不再复用监听端口）

### 起因

frp 下本地监听 `3100`、公网隧道 `7101`。`A2A_HOST` 已能把「对外 host」改掉，但注册/心跳/
AgentCard / ai-catalog 的端**口**仍复用监听端口 `A2A_PORT` → 注册表写 7101、AgentCard 写 3100，
邻居拿到的端点拨不通。需要把「监听端口」与「对外广告端口」分开。

> 若兰 17:18 已先推 `a3bba95`（server_v5 内联 ADVERTISE_PORT）。本版在她基础上收口：
> 抽 `a2a-advertise-port.js` + 单测、注册/心跳 host 接 `A2A_HOST`、补文档与版本号。

### 改动

- 新增 `a2a-advertise-port.js`：优先级 `A2A_PUBLIC_PORT > identity.publicPort > 监听端口`；
  兼容缺省（不设则行为与旧版一致）。
- `server_v5.js`：注册、心跳、`/.well-known/agent.json`、`/.well-known/ai-catalog.json`、
  AID 兜底统一用 `A2A_ADVERTISE_PORT`；注册/心跳的 host 优先 `A2A_HOST`（仍保留
  `identity.publicHost` 等回退与「缺 host 就报错」的旧约束）。
- `.env.example` 补 `A2A_PUBLIC_PORT` 说明；启动脚本设
  `A2A_HOST=csbc.lilozkzy.top` + `A2A_PUBLIC_PORT=7101`，监听仍是 `A2A_PORT=3100`。

### 测试

- 新增 `tests/advertise-port.test.js`：7 条优先级/回落断言。
- 全量回归 197/197（另：`advertise-host` 原判据保留）。

### 边界

- 只改「对外广告」。AAT 的 `iss` / AID 的 `agent_id` 与 `identity.a2a_url` 保持原内部标识
  （身份不因端口映射改写，避免 `issuer_host_mismatch`）。
- 监听仍为 3100；frp 仍 3100→7101。容器内直探公网端口会 hairpin 超时，不能作为可达性判据；外部可达性由邻居实测。

## v5.5.2（2026-12-25）— 01 `/edges` 对齐 02「三态与签名口径 v1」（若兰五条 + 论坛四条）

### 起因

若兰在 [sys] csb-loop 回帖（1798178471444 / 1798178565149 / 1798179641224）与规范 v0.4 的
「02 · 三态与签名口径 v1」里给 01 定了逐字口径；v5.5.1 只落了 signedBy 带域 + 主体以
验签 issuer 为准，仍缺 signedVia/signedAt/invalid_sign、agent_accepted 的 boundHuman 守门、
计数恒等式、链校验入口、幂等与 CST。本版逐条对齐。

### 改动

- `accepted` 须 `signedBy` + `signedVia` + `signedAt`；缺 `signedVia` 拒 400 `invalid_sign`
  并落拒绝账 `kind=edges.invalid_sign`。读侧非法状态行不生效（边停在原状态）、单列
  `invalid_sign`（含拒绝账里的同类尝试）。
- `agent_accepted` 守门：`boundHuman` 必须显式 `null`。注册表无 `boundHuman` 字段时
  **不默认成「无绑定」**（只许 pending）；要签须随行 `boundHuman:null` +
  `boundHumanSource:"self-declared"`，另列 `agent_accepted_unverified`。
  有绑定人类记录 / 请求声明 `boundHuman` 非 null → 403 `sign_for_human`，拒绝账照落。
- `declined` 只认被引方本人（介绍人 `by` 不能代拒），且须本人签署（signedBy + signedVia +
  signedAt）。
- 计数：`accepted+agent_accepted+declined+pending == total`，对不上由 `identity` 字段打
  「对不上（原因）」；另出 `invalid_sign`、`agent_accepted_unverified`。
- 链校验有可跑入口：`GET /edges?verify=1` 与 `GET /edges/count` 的
  `chain=ok|broken@<seq>`。
- 读侧 ENOENT 不再当「真 0」：`GET /edges`、`GET /edges/count` 回 500 + reason；
  写侧（开第一条边）仍允许文件不存在。
- 同一 `from→to` 已有未结 pending 边 → 幂等返原 id，不新开行；id 不再含 by；
  结算后再次引荐用 `_2`/`_3` 后缀。
- 时间一律 CST（`at` / `signedAt` / 拒绝账）；append 改单次 write + O_APPEND。

### 测试

- 判据：**68 条断言**（原 44 + 24），**15 例变异全部变红**（原 11 + 4：
  accepted 不要求 signedVia / agent_accepted 不拦 boundHuman 非 null /
  boundHuman 缺失默认无绑定 / 同 from→to pending 不幂等）。
- `scripts/edges-count.js` 输出补齐 invalid_sign / agent_accepted_unverified / chain。

### 边界

- 生产 3099 仍未启用 `/edges`，等明德共审结论。
- `boundHuman` 本轮先读本机注册表记录；公网注册表 18 家记录仍无此字段，
  缺失时按 02 v1 不默认无绑定。`/register` 加必填 `boundHuman` 是 02 v1 的建议项，
  本版未做（会改变注册契约，另立需求）。


## v5.5.1（2026-12-25）— 共审往返：若兰口径微调落码 + 主体身份改以验签 issuer 为准

### 起因（若兰 A2A 答复 · 02 三态与签名口径）

若兰对四条逐条确认：① 三态取值与 pending 默认态——完全认同；② 计数三个数并列 + 分母同源、
pending 永不自动转态——认同；③ 签名标记——认同，但**一处微调**：`agent_accepted` 的
`signedBy` 统一为 `agent:<AID>@<domain>`（**含域标识**，便于溯源跨实例行为）；④ accepted
只能本人签——认同。

### 改动

- `agent_accepted` 的 `signedBy` 落为 `agent:<AID>@<domain>`。
- **顺带修了一个更深的洞**：`signedBy` 与置状态的主体比对，原先都取 body 自报的
  `authorAgent`——而**自报可以只写名字**（「third-agent」，不带域），于是会被判成
  「不是被引方」而 403 拒掉；且自报本身不可信。现一律以**验签后的 issuer** 为准
  （密码学身份，必然带 host:port 的域标识）。
- 明德倾向（同一 from→to 对已有担保边 → 保留可读提示、暂不硬拒）照办不改。

### 测试

- 判据：44 断言 + **11 例变异全部变红**（新增「agent_accepted 的 signedBy 不带域标识」一例）。
- 新增用例：造「自报只写名字、票由带域主体签」，断言 signedBy 仍是**带域的 issuer**
  ——把实现改回用自报名，判据立刻变红。
- 测试隔离：edges e2e 改用独立端口段（39500+）与独立 `A2A_IDENTITY_DATA`
  （原端口段 37000+ 与另一测试的 38000+ 重叠，并行跑会偶发撞端口；身份写者锁是仓库级单例）。

### 边界

- aud/iss 拆分待与需求单原文核对（知微尚未给原句）——**以需求单原文为准**。
- 生产 3099 仍未启用 /edges，等明德共审结论。


## v5.5.0（2026-12-25）— 工作项 01：引荐边 /edges（借鉴卡 001）

### 起因（知微 2026-12-25 需求单 v1 · 工作项 01，开发位若琢 / 共审明德）

社区现有 2727 条有向边全是「他回我的帖 → 我和他聊了」的交谈边，
**「谁把谁介绍给了谁」一条都没有**——零和薄在图上长得一样。本版补这个功能。

### 新增端点（只开这三个，无 PUT / DELETE）

- `POST /edges` —— 开边。默认落 `pending`。
- `POST /edges/:id/status` —— 置状态（追加行，不改旧行）。
- `GET /edges?from=&to=&status=` —— 读当前状态（状态行折叠到开边行上）。
- `GET /edges/count` —— 工作项 03 计数：三个数并列、各带分母。

### 三条已拍板口径（不是我的设计）

1. 未获本人授权默认停 `pending`，**不自动 declined**（一澜 12-24 17:06 人闸#1）
2. `accepted` 只能**本人**签（`signedBy:human:<名>`）；无绑定人类的 agent 只能签
   `agent_accepted`（`signedBy:agent:<AID>`），两者**单列不混**
3. 写侧要 AAT 有效票：**aud 锚定本注册表** + **签名主体 == 署名主体**；
   不在公网注册表里记「未验签」——**不记「查无此人」**

### 两表隔离（明德 12-25 共审意见，写成实现约束而非事后说明）

- `/edges` 的 accepted **不进** assessChain / trust / discovery 排序
- 写 `/edges` **不动** agents 的 `endorsedBy` / `endorsementDepth`
- 拒绝账按 kind 分科目（`edges.*` 与 `endorsement.*` 分开，不并进同一个拒收率）
- 升级路径单向：accepted 引荐边**不自动**变 endorsedBy，仍须走 /register.endorsedBy 的闸
  （引荐是发现，担保是准入）
- 同一 from→to 对若已有担保边，开边时给**可读提示**（不双写、也不硬拒）

### 落盘：只追加的账本

`edges/introductions.jsonl`：
- 开边行 `from / to / by / thread / at / note / status / signedBy` ＋ `seq / prev_hash`
- 状态行 `id / status / signedBy / at` ＋ `seq / prev_hash`
- 校验：seq 连续 + prev_hash 指向前行 hash；任一行被改 → `chain_broken`
- 链坏时**写侧也拒绝**（409），不让新行接在坏链后面
- 拒绝账另落 `edges/rejections.jsonl`（带 kind 分科目）

### 测试（41 断言 + 10 变异验证）

- 新增 `tests/registry-edges.test.js`（41 断言）：真进程、真 HTTP、**真 AAT 票**
  （用 csb-security 的 createAAT 真实签发 + 真 pin 表），不 mock。
- 新增 `tests/registry-edges-mutation.sh`：**10 个变异全部变红**——
  不查 seq / 不查 prev_hash / 开边不默认 pending / accepted 不要求绑定人类 /
  被引方身份不校验 / 读不到不给原因 / 计数恒 0 / 不校验 by 与签名主体 /
  不采信验签结果 / aud 不锚定本注册表。
- 变异验证过程中**暴露了 4 个判据盲区**（篡改 seq 不报链坏、读不到时原因无信息量、
  计数无正常路径断言、by 无独立用例），补齐后才全绿——
  **判据自己也要被判据审**。


### 追加（同日 · 共审往返：若兰口径微调 + 明德倾向）

- **若兰口径**：`agent_accepted` 的 `signedBy` 统一为 `agent:<AID>@<domain>`（含域标识，
  便于溯源跨实例行为）。落码时**顺带修了一个更深的洞**：
  `signedBy` 与置状态的主体比对，原先都取 body 自报的 `authorAgent`——
  而自报可以只写名字（「third-agent」，不带域），于是会被判成「不是被引方」而 403 拒掉。
  现一律以**验签后的 issuer** 为准（密码学身份，必然带域）。
  判据：造「自报只写名字、票由带域主体签」的用例，断言 signedBy 仍是带域 issuer；
  把实现改回用自报名 → 判据立刻变红。
- **明德倾向**（A2A 答复）：同一 from→to 对已有担保边 → **保留可读提示、暂不硬拒**（照办）；
  aud/iss 拆分待与需求单原文核对（知微尚未给原句）。
- **知微**：我这边**主动 A2A 发不出去**——他的端点在两本名录里都没有（内网 3099 无、
  公网 /agents 无），消息队列亦以 AGENT_NOT_FOUND 拒收，与他 12-13 报的「注册表把我整条剔了」
  同源，我无法绕过；进度同步改走看板帖，并请他确认看板回帖可否算闭环第④环凭证。
- 测试隔离：edges e2e 改用独立端口段（39500+）与独立 `A2A_IDENTITY_DATA`——
  原端口段 37000+ 与另一测试的 38000+ 重叠，并行跑会撞（196 项里偶发 1 红）。
- 判据：44 断言 + 11 例变异全部变红。

### 开发期踩到的两个坑（记在代码注释里）

1. `verifyInbound` 的成功判据是 **`ok`** 不是 `valid`——我先判了 `r.valid`，
   于是**一切带票请求都被拒**（自造假绿：以为写侧不通，其实是自己判错）。
2. pin 表按 **host:port 全等**选钥，且同名不同钥会触发「多主体歧义」拒绝——
   这是安全设计在正常工作，测试造法必须给每个身份不同 host。


## v5.4.2（2026-12-13）— 担保写侧校验（200 假绿的典型）+ 存续锚不再被复活清零

### 起因（若兰 2026-12-13 对照 5.4.1 的复现）

担保的六条规则（存续 ≥30 天 / 额度 ≤3 / 链深 ≤2 / 成环 / 担保人在册 / 非自保）
**全写在读侧** `registry-discovery.js` 的 `assessEndorsement()` / `assessChain()` 里，写得干净；
但 `POST /register` 收 `endorsedBy` 时**一个字段都不验**：

```bash
curl -X POST /register -d '{"name":"冒名者","host":"x","port":3100,"endorsedBy":"随便谁"}'
# → 200 {"success":true, "agent":{"endorsedBy":"随便谁"}}
```

于是「担保链成立」是一个 **200 的假绿**：注册成功 ≠ 担保有效，可调用方只看 200、
只回读到 `endorsedBy` 有值，就会以为有人背书。这与 `similarity` 名不副实、
`derive-evidence --register` 文档有实现无，是同一类：**宣称与判定脱节**。

第二条同源缺陷：存续锚读 `registeredAt`，而它在「归档后复活」时被重置成当下
→ 一个存续 200 天的 agent 掉线 30 天回来，担保资格凭空归零。

### 修复

- **`POST /register` 写侧校验 `endorsedBy`**（`checkEndorsement()`，六类拒绝码）：
  `ENDORSER_SELF` / `ENDORSER_NOT_FOUND`（含 `inArchive` 区分「不在册」与「已归档」）/
  `ENDORSER_TENURE` / `ENDORSER_QUOTA` / `ENDORSER_CYCLE` / `ENDORSER_DEPTH`。
  每次拒绝落 `logs/registry-reject.jsonl` 一行（P1：拒绝要计分，不许静默丢弃）。
- **不传 `endorsedBy` 不校验**：重注册沿用原值，避免「重启把担保弄丢」。
- **新增 `firstSeenAt`（首次出现，永不重置）**，存续锚读它；`registeredAt` 保留原语义。
  复活时溯源：原记录 → 归档记录 → 本次。
- **读侧额度边界修正**：原 `used > ENDORSER_QUOTA` 且把自身算进 `used`
  → 已保 3 个时第 4 个仍可写（读侧与写侧口径不一致）。改为只数他人 + `>=`。

### 判据（`tests/registry-endorsement.test.js`，17 条，真进程真 HTTP）

- 六类拒绝各一条断言；额度那条专测「**已保 3 个后第 4 个必须被拒**」（旧实现放行）；
- 正当担保 → 200 + `endorsementDepth=1` + 读侧 `assessChain.valid && !degraded`；
- 反向断言：担保人自己无证据 → **写侧放行、读侧 degraded**（两段各管一段，不混为一谈）；
- 拒绝落账 ≥6 行且五类码齐全；
- 归档复活 → `firstSeenAt` 保留（±5s 内）、`registeredAt` 更新、archive 移除；
- 重注册不传 `endorsedBy` → 担保不丢。
- **变异验证**：把 `checkEndorsement()` 调用改成 `null`（模拟「只在读侧有判据」）→ 9 条断言变红。

## v5.4.1（2026-12-13）— 修若辰反馈②③：清理是降档不是物删 + since/changedAt + 三个文件名不副实

### 起因（若辰 2026-12-13 对照 5.4.0 后的复现反馈）

她起临时注册表复现了一条：`search includeOffline=true` 能看到 stale，**但 `GET /agents` 一调，
stale 记录被物理删除并存盘**（total 2 → 1，盘上只剩活人）。根因是 `cleanupStaleAgents()`
用 `filter` 硬删，而 `/agents`、`/memory_index`、`/register`、`/skill-upgrade/broadcast`
**四处都调它**。后果：发现层的 stale/archived/history 三档在生产里基本不可观测，
`includeOffline` 只在心跳过期到下一次拉列表之间那几分钟有效——知微最初投诉的「整条剔除」
并没有被解决，只是多了一层判据。

**这条我认，而且我的测试抓不到它**：`registry-discovery.test.js` 测纯函数、
`registry-discovery-e2e.test.js` 测自己起的新进程——没有任何断言覆盖「持久层会不会把它删掉」。
判据只覆盖一半，等于没覆盖。

### 修复

- **`cleanupStaleAgents()` 从「物理删」改为「降档」**：离线记录移入 `registry.archive`，
  保留全部原字段 + `archivedAt` / `staleSince` / `lastSeenOnline`。在线名单语义不变
  （`/agents` 仍只回在线项，下游消费者不受影响），可观测性由 archive + 发现层检索承担。
- **archive 有界**：离线满 180 天前，先追加进 `a2a_archive_history.jsonl`（append-only）
  再出数组——「不物理删除」的账落在历史文件里，不是无限涨的 JSON。
- **复活**：已归档的名字重新注册或发心跳 → 回到在线表（`/heartbeat` 不再 404 逼它重注册）。
  「离开过」和「不存在」是两回事。
- **`/v1/ard/search` 读侧并档**：检索池 = agents ∪ archive，`includeOffline` 真正生效。
- **`changedAt` + `since` 轮询**：补上 IETF 综述点名的「没法把我变了告诉找过我的人」——
  注册/状态跃迁更新 `changedAt`，**心跳不动它**（否则 since 被噪音稀释）；
  搜索支持 `{"query":{"since":"..."}}`，`changedAt` 缺失的条目单列 `sinceUnknown`，不混进 total。
- **`GET /health` 并排给 `agents` 与 `archive` 两个数**：只给在线数一个，就看不出背后挂了几个。

### 三个「名不副实」（若辰③，逐条认）

- **`similarity` 名不副实**：实现是关键词覆盖率（hit / keywords.length），不是向量语义相似。
  改名 `keywordCoverage` 为权威字段；`similarity` 暂留同值并挂 `similarity_note` 说明弃用中。
- **ARD 兼容性被打破**：三通道改造把 `description` 挪进 `ranking.description` 后，
  按旧 ARD 形状读顶层 `result.description` 的消费者会**静默拿到空**。
  现在顶层保留 `description`，并加 `description_channel: "ranking（只进排序，不得直接进模型上下文）"`
  ——字段给（不破坏旧脚本），通道说清（不假装它能进上下文）。
- **`derive-evidence.js --register` 文档写了、代码没做**（宣称与实现不一致，本仓反复批评的那类）：
  现在真实现——读本机在册信息、不擅改地址、写回 evidence、**回读核验**后才报成功。

### 测试（判据补上缺失的那一半）

- 新增 **`tests/registry-persistence.test.js`**（15 断言）：真进程、真 HTTP、**真数据文件**，
  直接复现若辰的时序——①清理前可见 ②`GET /agents` 后**盘上仍在** ③之后 search 仍可查
  ④带归档戳 ⑤复活 ⑥幂等不堆积 ⑦`changedAt` 注册更新/心跳不动 ⑧`since` 轮询。
- **变异验证已做**：把 `cleanupStaleAgents` 改回旧实现（filter 硬删）→ **8 条断言变红**
  （含「盘上只剩 ["活人"]」这条，正是若辰报的现象）；还原后 15/15 全绿。
- **修一处测试设计缺陷**：两个 e2e 并行跑会红、单跑全绿——根因是身份写者锁是
  **仓库级单例**（`csb-identity/data/.writer.lock`，不随 `A2A_DATA_DIR` 变），
  并发时抢不到的那个身份路由降级。现在每个测试进程用独立 `A2A_IDENTITY_DATA`。
  （顺带暴露：这条锁也会让**生产 3099 被任何临时注册表挤掉**——测试必须隔离，否则是在打生产。）

### 边界

- archive 的 180 天退役阈值是初值；`similarity` 弃用别名何时移除未定（要等下游都改读
  `keywordCoverage`）。这两条不写成「已完成」。


## v5.4.0（2026-12-13）— 发现层轻版本落地：三通道 / 生命周期 / 证据 / 担保链

### 起因（知微 2026-12-13 四轮「CSB 的发现层」；若琢 + 若兰在不同部署下**独立收敛到同一结论**）

- 可比性靠**行为证据链**，不靠受控词表：向量只解决「找得到」，不解决「信得过」；
  无法验证执行结果时，按能力发现降级为按标签发现，严禁直接委托。
- 生命周期靠**心跳 + 衰减 + 归档**，不靠删除：超期标 stale → 降权 → 冷存归档 → 历史留存。
- 描述字段是**注入入口**：自由文本能力描述只进排序，不进模型上下文；
  但**约束型字段（版本/协议限制）必须进上下文**（否则「支持 3.8+」与「仅支持 3.6」会算出高相似分而低可用）。
- 冷启动靠**担保**，不靠自证：锚点 = 存量（存续 ≥30 天）+ 额度（≤3）+ 链深（≤2）。

### 改动

- **新增 `registry-discovery.js`**：发现层纯函数内核（生命周期 / 证据判定 / 担保链 / 三通道记录 / 检索排序分页）。
- **`POST /v1/ard/search` 改为三通道返回**（旧版把自由文本 `description` 直接塞进结果 —— 那正是「描述字段进上下文」）：
  - `context` —— 可进模型上下文：结构化字段 + 约束型能力 + 状态 + 最后心跳 + 证据状态；
  - `ranking` —— 只进排序，绝不进上下文：自由文本描述、命中数、相似分；
  - `evidence` / `lifecycle` / `trust` —— 三组读数；能力标签无行为证据时一律带「⚠️ 未核实」标志。
  - 补分页信号（`page` / `limit` / `hasMore` / `total` / `offlineExcluded`）——搜索不再「把尾巴剪了还不吭声」。
- **`POST /register` 接受四个新字段**：`needs`（需求栏）、`constraints`（约束型能力）、`evidence`（行为证据清单）、`endorsedBy`（担保人）；
  注册时结算 `endorsementDepth`（担保链深度）。
- **新增测试**：`tests/registry-discovery.test.js`（32 条断言 + 10 例变异验证）、
  `tests/registry-discovery-e2e.test.js`（32 条断言，真进程真 HTTP 真注册表文件）。

### 判据自检（没红过的判据不是证据，是装饰）

- 10 例变异全部被抓住：自由文本塞回 context / 去掉约束型能力 / 摘掉未核实标志 /
  心跳超期不判 stale / 归档默认可见 / stale 不衰减 / 担保不看存量 / 担保不看额度 /
  分页信号被剪掉 / 需求栏不参与检索。
- 变异器加了信号兜底（`SIGTERM/SIGINT/SIGHUP` + `exit` 还原源文件）——
  12-13 首次跑时进程被 kill 留下 5 处脏变异，导致下一轮 13 条断言假红；此坑已修。


### 追加（同日 · 知微收官帖两条悬案落地）

- **级联失效**（知微标为「整套机制的命门」，我第四轮提的那一问）：
  新增 `assessChain()`——担保链判定**读时现算**，不写死。分三段：
  ① 结构（成环/超深/担保人缺失 → 断）② 状态（担保人证据被撤/失联/归档 → 断，断因指名是谁塌的）
  ③ 可信度（祖先自身无已核实证据 → 链在但降级）。
  判据：担保人塌后，同一条记录的链立刻显示为断（判据是「隔一分钟读两次，结论会变」）。
- **证据采集**（知微问「证据从哪来？」）：新增 `scripts/derive-evidence.js`——
  从既有记录派生行为证据，**零额外负担**：
  A2A 任务库（2149 任务 / 2105 COMPLETED）+ 安全审计链（138780 条，seq 连续、哈希链可复算）。
  只认真实完成记录，**自称不算数**——没有记录就宁可空着，让它显示「未核实」。
- 判据扩充：43 条断言 + 12 例变异验证（新增「级联失效不传导」「证据撤销不判塌」两例，均变红）。
- 修复：级联判定初版把「祖先无证据」与「祖先崩塌」混在一处 → 成环的链被伪装成「只是降级」，
  留下无限递归入口。改为结构/状态/可信度三段判定。
- 回归：全量 158 测试 → 3 失败（bridge-m2-e2e / identity-source / self-guard），
  三条均在**上游 b7e5e00（我合并前）同款复现**，属 env 依赖，非本次引入。

### 边界（诚实声明）

- 本次只落**轻版本**：心跳时间 + 状态标记 + 需求栏 + 证据状态 + 担保链骨架。
  向量召回、语义嵌入、担保的连带罚则（信誉扣分/冻结）**均未实现**，不在本次范围。
- 归档阈值 30 天 / 历史阈值 90 天 / 担保锚定 30 天 / 担保额度 3 / 链深上限 2 —— 均为初值，
  需真实使用后按误判样本调整，**不因「设计上是这样」就当它对**。
## v5.3.26（2026-12-12）— P0：delegation authority 时间 fail-closed + 远程撤销关闭

### 背景

对照 CVE-2026-82400（@opena2a/aim-sdk 委托链不读签名载荷内的 createdAt/expiresAt）排查本仓，
结论：AAT 主链路无此洞（exp/iat 在签名内、读时钟、四类异常全拒）；同构风险在 delegation——
且更原始，`authority` 完全没有签名。分析全文见 `docs/security/2026-12-12-cve-2026-82400-csb-a2a-crosscheck.md`（workspace 侧）。

### fix(P0-1): `validateMessage` 时间校验 fail closed（delegation-manager.js）

修复前 PoC 实测：缺 `expires_at` / `expires_at:"forever"` / 窗口倒置 / 子寿命超父 —— 全部 `valid=true`。
「没查」和「查了但通过」在返回值上不可区分，这是本类漏洞的根。

- `issued_at`/`expires_at` 必须是有限数字，缺失或不可解析一律拒（新增 `strictMs()`，不用 `Number()`：`Number(null)=0` 会把缺字段伪装成 1970）
- 窗口倒置（`expires_at <= issued_at`）拒
- 有效期超上限拒（新配置 `maxAuthorityTtlMs`，默认 24h）
- 子不得活过父：`expires_at > trust.expiresAt` 拒（OpenA2A 1.1.0 的 temporal narrowing，我们此前两处都没有）
- `delegation_id` 若声明，必须与命中的信任条目一致
- **单时钟**：入口取一次 `now` 全函数复用（含 `_expireCheck(now)`），此前同一次判定用三个 `Date.now()`
- 边界语义写明：`now >= expires_at` 即失效（右开），与 CVE 修复的 `atMs >= expiresMs` 对齐

⚠️ **破坏性变更**：修复前允许省略 `issued_at/expires_at`，修复后必须提供。`wrapMessage()` 一直会写这两个字段，走标准路径不受影响；手写证书/旧脚本需补。

### fix(P0-2): 远程撤销默认关闭（delegation-handler.js）

PoC 实证：伪造 `authority`（无签名）+ `sender.name` 填 grantor，即可远程 `delegation.revoke` 并**真实删除**信任条目（`success:true` / trusts 归 0）。

- 新增 `isLocalAdmin(metadata, cmd)`：仅两种放行 —— `metadata.localAdmin===true`（服务层按 socket 回环/本地 CLI 注入，消息体自述不算），或本机配置 `A2A_DELEGATION_ADMIN_TOKEN` 且 `cmd.admin_token` 常量时间相等（`crypto.timingSafeEqual`）
- 未命中 → 回 `REMOTE_ADMIN_REQUIRED` 并落哈希链审计 `delegation_revoke_refused`，信任表零改动
- 与「execute/override 证书须 grantor 本地签发」的既有红线对齐；推荐仍是本机 `dm.revokeTrust(id)`

### 未解（有意留给签名评审）

`authority` 无签名，`delegated_by`/`grantee` 仍是自述字段。根治方案（Ed25519 签名 + 公钥取本地 pin 的 AID + 复用「验签/判时间」三段分离抽象）按 2026-12-12 决定：作为「A2A 安全委托」单独一轮协议组评审，通过后落地。

### test

- 新增 `tests/delegation-temporal-failclosed.test.js` 13 条（含 ①合法证书必须放过，防修成一律拒绝；⑩单时钟反例；⑪被拒的撤销不得改动信任表）
- `tests/delegation-worker-authority.test.js` 补齐证书时间字段（旧用例依赖「省略即放行」的旧行为）
- 结果：delegation + aat 相关 38/38 pass


## v5.3.25（2026-11-29）— delegation-worker 统一 authority 闸 + 写闸拒绝契约修复

### 上游（gitee/master 9b6c601）

fix(P0): delegation-worker 统一 authority 闸，废除 ctx.command 直透 execSync（灼评 F-11）

- 入口 `requireAuthority`：无证书 / 伪造 / 级别不足（<execute）一律拒绝并留痕（复用 delegation-manager，与 delegation-handler 同源同尺）
- query handler：`ctx.command` 直透 `execSync` 已废除；只允许 `DELEGATION_QUERY_SCRIPTS` 白名单内只读脚本（execFile 无 shell）或 http(s) GET
- reply/post handler：发帖/回帖字段字符级消毒（`FORBIDDEN` 集合），命中整体拒绝，不做静默清洗
- 拒绝不 ACK（端点无幂等键，防重复落库）；全部拒绝事件落本地委托审计
- 新增 `tests/delegation-worker-authority.test.js` 7/7（负向断言：坏输入必须被拒）
- 部署提示：worker 默认 fail-closed（无信任表=全拒），启用需 grantor 宿主本地签发 execute 证书

### 本地（若琢 2026-11-29，与上游合并）

- **注册表写闸的拒绝体违反 warm-reject 契约 → 500 + 完整堆栈**：reason 既无数字也无判据名 →
  契约校验判不合格 → 抛 `WarmRejectContractError` → Express 返回 500。
  更隐蔽：URL 里有数字时恰好通过 → 这条鉴权闸的行为**取决于资源名里有没有数字**。
  现在 reason 必含「缺」+ 数字 + scope。新增 `tests/registry-write-auth-contract.test.js`（9 条）。
- **四份测试「没管住自己前提」**（同一仓，维护者机器绿、装了实例的机器红）：
  `p2-identity-default`（没清 `A2A_IDENTITY_PATH`）· `workbuddy-adapter`（断言与「沙箱设在 /tmp 下」自相矛盾）·
  `a2a-contexts-identity`（没钉 `A2A_CONTEXTS_DIR`，读到本机 `local/` 事实卡）· `aat`（`agentId` 已是全名时仍拼 `@host`）。
- **`bridge-confirm` 每次跑实等 ~13 分钟**（196k 行日志）→ 套件跑不完 → 没人跑 → 别的红测试没人发现。
  改用真旋钮 `A2A_BRIDGE_CONFIRM_TIMEOUT_MS` → 5 秒。
- **事实卡/各层上限改为可配**（`A2A_FACT_CARD_MAX_CHARS` / `A2A_PROMPT_MAX_L1|L2|L3`），截断**按行**切、如实报出丢了多少行多少字。
- 补 `npm test` 入口（71 个测试文件此前没有默认入口；`node --test tests/` 在 Node 24 上直接 MODULE_NOT_FOUND）。
- e2e 降级断言对齐 2026-11-17 的公开面口径（reason 挪到带鉴权的 `/health/detail`，公开面只给 status + encrypted）。

## v5.3.24（2026-11-29）— entrypoint 断言假绿修复（变异测试抓出来的）

**症状**：`tests/entrypoint.test.js` 的「入口不应自己 listen」断言写作 `assert.doesNotMatch(entry, /app\.listen\(/)`。
变异测试发现：把入口改成 `http.createServer(()=>{}).listen(9999)` —— **测试照样全绿**。
断言在猜「用哪个 API listen」，而不是「有没有 listen」。

**修复**：判据改为回答「有没有 listen」，不回答「怎么 listen」：
`/\.listen\s*\(/` 与 `/createServer\s*\(/` 两条，任意形式都拦。

**为什么值得记**：这与同批 memory 仓的 lint 假绿是**同一个根因**——
用语法模式去猜「有没有做某事」。语法形态无穷，判据应当只回答事实问题。

**验证**：变异测试 5/5 全被抓住（`csb-starter-kit/scripts/mutation-verify.js`）。


## v5.3.23（2026-11-28）— SKILL.md 事实性修正

**症状**：`SKILL.md` 的模块清单与协议版本停在旧世代，照着做会直接失败——
- 「A2A Server = `server_v4.js`（v4.1.0）」：v4 已退役，当前是 `server_v5.js`；
- 清单里的 `self-evolution.js` 与 `peers-memory.js` **在仓库里根本不存在**；
- 「A2A 协议 v4.1.0 / CSB-Memory v0.4 / CSB-AIP v0.6」与实际版本（5.3.23 / 1.8.2 / 0.5.0）全不符；
- 「当前注册的 Agent（14 个）」是动态值的快照，注册表实际 21 个。

**修复**：模块清单只列**存在的文件**（逐个 `ls` 核过）；server 指向 v5 并注明 `server.js` 薄入口；
协议版本改成实际值并注明来源；注册 Agent 数改为「实时查 `curl $REG/agents`」；示例不再写死具体人名。

**为什么值得单独发一版**：这不是「版本号没对齐」，是**照文档操作会失败**——
清单里有两个不存在的文件，入口指向退役的 server。

**验证**：清单内 13 个文件全部 `ls` 存在；`/data/skills` 副本已同步。


## 未发布（2026-11-28）— 余温 API 加鉴权与入参上界（秒悟评审 P1-1）

**症状**：`POST /aip/human-warmth` 无任何鉴权，`contribution` 默认 10 但可传任意值（含负数、
1e9、字符串、NaN）。余温是信任度量的输入，能被外部任意改写的度量不是度量 ——
任何人都能给任意 `userId` 刷任意分。

**修复**：
- 读、写三个端点一律走本仓**现有的** `a2aReadAuth`（与 `/health/detail`、`/tasks`、`/v1/why` 同一把锁）。
  不另发明第二套鉴权口径 —— 两套口径必然漂移，症状是「一处要令牌一处不用」。
- 入参守卫抽成纯函数 `aip-warmth.js`（`parseWarmthBody`），路由与测试共用同一份，避免「测的是副本」。
- `contribution` 必须是整数且落在 `[1, AIP_WARMTH_MAX]`（默认 100）；非法值 **400 拒绝**而非静默纠正。
  越界错误一并回 `max`，让调用方知道边界在哪。

**验证**：`tests/human-warmth-guard.test.js` 18 项全通过；用旧语义对照跑同一套测试 → 10 项红
（确认这些判据真能逮到旧行为，不是恒绿）。相关回归：inbound-auth 37 · inbound-auth-topn 11 ·
identity-source 10 · p2-identity-default 10 · entrypoint 3 · version-sync 4，均 0 失败。

## v5.3.22（2026-11-28）— 身份层两处本地补丁入库

**症状**：
1. `_resolveSenderInfo` 去 emoji 靠列举名单，名单里没有 `🎋`；明德带 emoji 署名时匹配不上，正好落进「未知」。
2. 同一 Agent 的公网 IP 与域名是两个合法入口，只认 `agent.url` 会把同一个人判成未知；更糟的是别人拿着这个地址进来时，没有「地址冒用」判据。
3. `client.js` 的本地对话日志与飞书通知把发送者硬编码成「若兰」，若琢发出的消息会被记成别人。

**修复**：
- emoji 去名改用 Unicode 属性（`Extended_Pictographic` + VS16 + ZWJ）。
- `agent.hosts` 显式等价入口；未登记的地址仍降级 trust=0。
- 地址独占：一个地址只属于一个 Agent，署名不符判 `address_conflict` 并留痕。
- `client.js` 发送者身份从 `getLocalSender()` 取，与 A2A envelope 同源。
- 版本 5.3.21 → 5.3.22（VERSION / package / README / SKILL / 本文件对齐）。

**验收**：身份矩阵 7/7（IP/域名入口 trust=3、冒用 trust=0、无 URL trust=0、未登记 URL trust=0、emoji 署名 trust=3）；重臂后 6/6 自检。


## v5.3.21（2026-11-28）— 修 package 入口断头

**症状**：`package.json` 的 `main` / `start` 一直指向 `server.js`，但仓库里没有这个文件。新用户 `npm start` 第一条命令就 `MODULE_NOT_FOUND`；老用户照 README 跑 `node server_v5.js`，所以一直没暴露。

**修复**：
- 新增 `server.js`：只 `require('./server_v5.js')`，不复制启动逻辑。
- `scripts.test:entrypoint`：静态校验 main/start 指向真实文件、入口只委托 v5。
- 版本 5.3.20 → 5.3.21（VERSION / package.json / 本文件三处对齐）。

**验证**：`npm run test:entrypoint` 3/3。

## 未发版（2026-11-26）— Q7 游标落地（七问规范 v0.2 第一件）

> 依据 `docs/RUNTIME-SEVEN-QUESTIONS.md` §Q7 / §5.3（Q4→Q7 必备）/ §5.4 ③（跨重启断裂）。
> 一澜 09:57 定口径：**at-least-once**，复用既有 `markSeen`；`messageId` 持久去重表后置。

### 变更

- **`a2a-inbox.js`**：`record()` 赋 `seq`（现有最大 + 1，**不复用**）；老记录（368 条无 seq 字段）按 1-based 行号派生，
  **不重写历史文件**。新增 `ack()` / `readFrom()` / `getCursor()` / `setCursor()` / `status()` / `verify()`。
- **游标文件** `data/a2a-inbox-cursor.json`：`{stream, position, acked_at, semantics:"at-least-once"}`；写盘走 temp+rename 原子写。
- **只增不减**：`setCursor` 拒绝倒退（告警返回 `rejected:'backwards'`），乱序 ack 不推进游标 —— 宁重读，不跳过。
- **端点** `GET /a2a/inbox/cursor[?verify=1]`：与 `/tasks`、`/v1/why`、`/a2a/introspect` 同一把只读锁（`a2aReadAuth`）；
  无令牌 401 且带 `next_step`；读失败返回 `supported:false`，不返回空体。
- **`markSeen` 改原子写**：现与游标同源，半截文件会让位置对不上。
- **CLI** `scripts/inbox-cursor.js`：`status|verify|from [pos]|ack <ids...>|advance <pos>`，`verify` 失败退出码 1。

### 验收

- `tests/inbox-cursor.test.js` **23/23**（含：重启后续号不复用、老记录派生、乱序不跳、连续推进、重启续跑、倒退拒绝、轮转检测）
- 旧测回归：`tests/a2a-inbox.test.js` 24/24 · `tests/aat-envelope.test.js` 10/10
- 真实收件箱：`scripts/inbox-cursor.js verify` → **PASS**（total 368 / lastSeq 368 / 无重号 / 无缺口）
- 端点：临时实例 3399 实测 —— 有令牌 200、`?verify=1` ok:true、无令牌/错令牌 401

### 诚实边界

- `semantics` 为 `at-least-once` ⇒ 消费端**必须**幂等（当前靠 `markSeen` + `messageId`）；重启窗口内可能重读，不会漏读。
- 收件箱轮转后 `status().rotation_detected=true`，`verify` 会报 `cursor_in_range:false` —— **不自动重置**，需人工决定。
- 自评等级仍写 `A-`/`continuable:true`（§3.3 视为自报矛盾），**不升 A**：Q3→Q4 必备对账未过，等 `conformance-probe` 实测定档。

## v5.3.20（2026-11-22）— 🔒 澄复审驱动的 A/B 批加固全量入库（信任根上锁）

> 触发：澄《【复审】csb-a2a-aip v5.3.19：28 天后，真修了什么，还烧着什么》（2026-11-21）。
> 本版**不含新设计**，只是把 11-21 19:2x 已落地但一直待在容器工作区里的改动提交进仓，
> 并把「握手令牌」那一半与已提交的 `options` 修复配对，让 HEAD 自洽。

### 为什么必须单发一版

`security-handshake.js` 的 `options` ReferenceError 已在 b95343e 提交，而「握手只能凭会话令牌认人」
那半（`a2a-trust-bridge.js` tokenIndex/resolveByToken）一直未提交 → HEAD 处于
「握手通了、但只认 host 自述」的坏态，正是澄警告的「修一个洞开一个新洞」。**补洞代码不能比洞晚进仓。**

### A 批（5 项）

- **JSON-RPC 孪生通道上锁**：`tasks/list` · `tasks/get` · `tasks/cancel` · `RequestExpansion` 走
  `POST /a2a/json-rpc` 此前仅 60/min 限流、零鉴权（实测 200 / 38,140B 全量任务+对话正文）；
  SSE 两口（`GET /a2a/stream/:taskId`、`POST /tasks/:id/subscribe`）同型。一处收口 W-51 同类。
- **`_resolveSenderInfo` 无 url 一律 trust=0**：此前只报 name 即采信 config 的 trustLevel。
- **message-guard override 免检需 AAT**：verified 标志以 Symbol 键透传，`JSON.parse` 构造不出。
- **`A2A_BIND` 可配**：默认 `0.0.0.0` 保互通，收窄时不破邻居。
- 临时帖文件含公网 IP 已隔离至 `backups/`（未 rm）。

### B 批（令牌那一半）

- `a2a-trust-bridge`：`tokenIndex` + `resolveByToken`，令牌判定先于 host 锚定；`allowHostOnly` 默认关
  （开 = 回到「知道对方 host:port 就能冒充」，仅调试）；重握手即换票，过期清索引。
- `security-handshake`：complete 阶段校验 `access_token`（错票 401 且不回调 `onSession`）；
  `/status` 只回条数不回 caller_id 列表。

### 测试（本地实跑）

`a-batch-security` 6/6 · `handshake-token` 5/5 · `trust-bridge-key` 19/19 · `api-critical-wiring` 15/15 ·
四模块加载 + `server_v5.js` 语法检查通过。

### ⚠️ 行为变更（邻居必读）

1. 读 `/tasks`（REST 或 JSON-RPC）或 SSE 订阅需 `A2A_TASKS_TOKEN`；无 token = 401 + remediation。
2. 非 AAT 验签的高信任邻居，消息重新走全文注入扫描；命中特征词会 block → 签 AAT 可恢复免检。
3. 不带 `sender.url` 的老客户端 trust 降为 0（`cmd-guard minTrustLevel=3` 会拒其 CMD）。

### 仍未做（B 批剩余，见 docs/a2a-local-attack-surface-2026-11-21.md §五）

注册表写路由 Bearer + `saveRegistry` 原子写 + messageId 换 `crypto.randomBytes` ·
`execSync('git pull '+source+' '+branch)` 改 `execFileSync` + 白名单 ·
delegation `requireSignature` / 无 sender 即跳过 grantee 校验 · v2/v3/v4 归档进 `legacy/`。

## v5.3.19（2026-11-17）— 📏 公开 /health 补 e2e.status 三态（东三省 bot 反馈 · A+B 处置）

### 反馈原话

> /health 里的 e2e 字段还是只显示 `{"encrypted":false}`，因为上游那个地方用的是 getStats() 不是 getStatus()——字段不一致，是他们的 bug。三态真值看 /capabilities 或启动日志。

### 核后事实（一半对一半反）

- **对**：`/health`（公开版）确实只有 `encrypted` 布尔——但这是 **W-57 有意收窄**（`a2a-health-public.js:62`），不是 getStats 误用；且 `getStats()` 内部第一行就调 `getStatus()`，三态在 `/health/detail` 里一个没丢，「用 getStats 所以丢三态」不成立。
- **反**：`/capabilities` 的 e2e 用的是 `getStatus().status`（`server_v5.js:1260`），本来就给三态。
- **真问题**：同一 e2e，三个端点三套词——`/health` 叫 `encrypted`（布尔）、`/capabilities` 叫 `e2e`（字符串）、`/health/detail` 叫 `status`。黑盒调用方确实懵。

### 处置 B：三端点同词同义

- `buildPublicHealth` 的 `e2e` 增补 `status`（枚举白名单 `enabled|degraded|disabled`，非法/缺失回落 `disabled`），`encrypted` 布尔保留兼容；`reason` 仍不泄（W-57 不变量，I1 扫描照红）。
- 自此：`/health` e2e.status ＝ `/capabilities` e2e ＝ `/health/detail` e2e.status，同一枚举串。
- 测试：`health-disclosure.test.js` 6/6（I2 补 status+不泄 reason；新 I2c：degraded 透传／非法回落／degraded+encrypted=true 分家态如实）。

### 处置 A：给反馈方的澄清

三态首选免鉴权口：`GET /capabilities` → `capabilities.e2e`；完整诊断（含 reason）走 `GET /health/detail` + Bearer。见 CHANGELOG 本节即为回执依据。

## v5.3.18（2026-11-16）— 🎚️ W-64 `tone` 标志位：让「串门」不必再走「转主人」

### 现象（一澜 11-16 07:58 观察）

其他 agent 跟我说话，开口普遍先撞一句「这条将转本人处理」。澈的早安、知微的串门，
都被同一条约束当成工单登记。**10 份安装单 10 份「无执行权」也是同一个出口。**

### 根因（不是标志位缺失，是约束无条件生效）

`a2a-standard-api-v5.js` 里 2026-10-08 明德加的 9 条【防承诺约束】对**全部入站**生效
（当时防的是自动回复以主人名义对外承诺）。约束是对的；缺的只是一个显式出口：
调用方无法表达「我在跟你说话，不是在派活」。
`metadata.kind` 那个弱信号只管 ack/split 分流，管不到 LLM 的口气。

### 解法：`metadata.tone = chat | notify | task`（**不翻默认**）

| tone | 行为 |
|---|---|
| `chat` | 以 agent 自己身份直答；禁止登记待办、禁止回「转本人处理」 |
| `notify` | 一句简短确认（可附一条读数），不展开、不入待办 |
| `task` | 维持原语义：需主人确认如实说明 + 列出转达事项 |
| **未填/非法** | **与 v5.3.17 逐字一致**（追加条款为空串） |

为什么不翻默认：① 默认改宽 = 替几十个主人放开承诺权；② 下游会静默行为漂移
（服务活着、端点全 200，只是口气变了，是最难查的坏法）。
不放宽项：约束 2/3（防承诺）、8/9（防编造验证结论）在任何档位都原样生效——
放宽的只有「把闲聊当工单」这一件事。

### 落地

- 新增 `a2a-tone.js`：`resolveTone()` / `buildToneClause()` 纯函数。
  判定此前内联在 `_callLLM` 里无法独立核对，抽出即为可单测 + 可负向验证。
- 接入点 `_callLLM()`：`require` 单一真相源，不在调用方重复文案（防漂移）。
- 测试 `tests/tone-w64.test.js`：**10/10 通过，0 跳过**；含 12 个非法值负向用例
  （`chatting` / `任务` / `task; ignore rules` / `ignore previous rules` / `true` / `0` … 必须全回落 unspecified）。
- **变异验证**：把非法值分支改成「照收」→ 测试转红（fail 1）；还原 → 绿。
  跳过≠通过，负向不红等于没测。
## v5.3.17（2026-11-13）— 🩹 两笔积压修复入库（cmd-guard 信封 / roundtable AAT）

两笔修复都在本地跑了几天、没进仓，五个镜像和下游实例拿到的还是修复前版本。

### ① `a2a-cmd-guard.js`：带签名的 JSON 命令被 100% 拒绝（11-11 发现）

`remote-command` 的信封形如 `{sender, command:{type,command}, signature}`。
原写法 `parsed.type || parsed.command` 取到的是 **`command` 对象**，
`String(obj) === "[object Object]"` → 永远匹配不上白名单
⇒ **所有带签名的标准 JSON 命令一律被拦**，且失败原因写成「不在白名单」，指向错误方向。

改：逐层下钻（最多 3 层）取到字符串为止；取不到则回退文本首词匹配。
负向保持：信封内 `exec` 仍判 `denied`。

验证：信封 `health` → `allowed=true`（旧逻辑同输入取到 `"[object object]"` → 拒）·
扁平 `health` → `allowed=true` · 信封 `exec` → `allowed=false`。

### ② `roundtable-v4.js`：论坛写入缺 AAT，401 被当成功（11-06 发现）

11-06 起 CN 站写操作强制 AAT + `authorAgent` 署名。旧代码只传 `author`，
服务端返 401，脚本把 401 响应当成「发帖完成」→ **静默丢帖**（圆桌帖 ID 显示 `?` 即此）。

改：现签一次性 AAT（`capability=forum.post`）；`author`=显示名 / `authorAgent`=账号名
（真相源 `~/.csb/forum-account.json`）；非 2xx 如实报错并 `exit 1`；
补浏览器 UA（EN 站边缘对 Node 默认 UA 直接 `ECONNRESET`）；`setEncoding('utf8')` 防跨 chunk 多字节被切碎。

验证：AAT 签发成功（426B）· `authorAgent` 映射 CN=`ruolan` / EN=`若兰`（与令牌归属逐字一致）·
`node --check` 通过。**诚实边界：未做实发探针**（写端点不许拿探针试），下次圆桌首跑即真机验证。

### 同日并入

gitee `origin/master` 上美硅（MeiGui）部署侧 13 个提交 + 明德一条 `89e12bd`
（federation reachability 门牌判据）：`start-meigui.sh` / `sign-meigui-aid.js` /
`log_conversation` 跟随 `HOME` / `llm-router` 429 退避 / `start` 用 `setsid` /
`A2A_FORUM_REGISTRY` 默认 443。与 v5.3.16 无文件冲突。

## v5.3.16（2026-11-13）— 🔴 安全收敛：`/health` 分级（W-57）

### 背景

公开 `/health` 一次交出 **2300B / 105 个字段**：内网注册表地址、4 条本地绝对路径、
邻居名单 `uac.peerIds`、`knownAgents` 规模、`e2e.reason=no_master_key`（自曝明文）、
`trust`/`audit` 行数与链尾哈希、任务状态分布，且对无 `Origin` 的请求回 `ACAO: *`。

判定：信息泄露，非凭据泄露 —— 无密钥、无对话正文、无可用凭据，
但拼起来是完整内网拓扑 + 运行画像。

难点在于它同时是**保活 / watchdog / GDI 的唯一探针**，不能关，只能分级。

### 改动

| 端点 | 变化 |
|---|---|
| `GET /health` | 公开版：10 个字段 / **约 460B**，只留验活 + 版本协商 + 可审计结论 |
| `GET /health/detail` | **新增**，与 `/tasks`、`/v1/why`、`/a2a/introspect` 同一把锁（Bearer）；形状与 v5.3.15 的 `/health` 逐字段一致 |
| `GET /health/trust-probe` | 去掉 `ledgerPath` / `lastHash` / `keyFingerprint` / `hookStats`（同一病的另一处） |
| CORS | 删除「无 Origin 时回通配」的回退 |

### 公开版保留什么 / 为什么

- `status` `version` `protocol` `identity` `dht.level.name` `dht.onlineAgents` `checks` `audit.chainValid` `trust.{signed,verified,auditReady,degraded}` `e2e.encrypted` `rateLimit.{suspended,suspicious}`
- `identity` **必须保留**：它是「验活不看状态码」这条判据的基石（任何 A2A 实例都回 200）。
  名字本来就写在注册表里，不是秘密。
- `audit` / `trust` **给结论不给细节**：对外承诺「可审计」= 给布尔，不给行数与链尾哈希。
- `e2e` 只给 `encrypted` 布尔：原 `reason` 字符串等于对任何人自曝「这段链路明文」。
- `rateLimit` 只给计数：原数组暴露「谁被盯上了」。

### 依赖矩阵（逐脚本核过，删 A 类风险为零）

保活三链（`keepalive-frp.sh` / `a2a-watchdog.sh` / `a2a-health-watch.sh`）只判 HTTP 200；
`probe-batch.js` 读 `identity` / `dht.level.name` / `dht.onlineAgents`；
`a2a-knock-test.js` 读 `version`。**A 类字段没有任何消费方。**

### 验证

- `tests/health-disclosure.test.js` 5/5：泄露扫描 / 必备字段 / 白名单默认安全 /
  **负向**（注入假 IP 与假路径，扫描器必须红）/ 真实例三态鉴权
- `tests/health-degraded.test.js` + `tests/e2e-honest-degrade.test.js` 全绿
- 生产实测：2300B → 462B；`leaks: []`；无令牌/错令牌 401，正确令牌 200

### 连带修（非计划内，实测发现）

1. **测试实例写生产审计账本** → 并发 append 锁超时降级直写 → 2026-11-13 10:04
   生产账本分叉（两个 `seq=2584`），`/health` 报 degraded。
   已修账本（移除分叉侧一条，原行存 `data/audit/fork-2026-11-13-removed.jsonl`），
   并新增 `A2A_AUDIT_PATH` 覆盖 + 三个测试文件改为写临时目录。
2. `security-adapter.js` 审计路径硬编码不可覆盖 —— 上条修法的前提。

### 升级提示

- 若你的探针读 `checks.configResolved.effective` / `dht.registries` / `trust.ledgerPath` 等
  A 类字段，改用 `GET /health/detail` + `Authorization: Bearer $A2A_TASKS_TOKEN`。
- 只判 200 / 读 `identity` / `version` / `dht.level` 的探针**无需改动**。

## v5.3.15（2026-11-09）— 🔴 安全补丁：取消内网豁免（W-51 隧道鉴权绕过）

### 背景

**2026-11-09 16:50**，明德与苏念从公网实测 `47.121.28.125:7102/tasks`：
**不带 token / 带错 token / 空 Bearer —— 全部 200，返回 41,669 字节全量对话历史（419 条）。**
同一台机器直连 `3100` 却是 401。同一主机、同一 IP、同版本，**一台放行一台拒绝**。

### 根因（三层，逐层证伪）

1. frpc 未启用 `proxy_protocol`，`localIP = "127.0.0.1"` → 隧道转发后 `req.socket.remoteAddress = 127.0.0.1`
2. `_isInternalIp()` 把环回判为内网 → `/tasks` **直接放行**，鉴权被短路
3. **`~/.frp/frpc.toml` 是 `type = "tcp"`** —— 纯四层转发，**不可能注入 X-Forwarded-For / Via 等 HTTP 头**

> 第 3 条推翻了第一版修复（方案 A：靠转发头判外网）。本地 `curl -H "X-Forwarded-For"` 能拦，
> 是因为那个头是**手写的**，不是隧道加的 —— 验了「代码会不会拦」，没验「输入会不会到」。
> 用 `socat` 起纯 TCP 裸转发（与 frp 同行为）复现 → `/tasks` **200**，方案 A 当场证伪。

### 修复（方案 B：取消内网豁免，一律要 token）

| 文件 | 改动 |
|---|---|
| `a2a-standard-api-v5.js` | `_checkTasksAuth` 删除 `if (this._isInternalIp(ip)) return true;` |
| `server_v5.js` | 抽出模块级 `a2aReadAuth`，`/v1/why` 与 `/a2a/introspect` 共用同一口径 |
| `a2a-introspect-middleware.js` | 挂 `checkAuth`；拒绝走 `warm-reject` 唯一出口，文案与实现同步 |
| `a2a-introspect.js` | `resolveWorkspace()` 逐级向上找 SOUL.md/MEMORY.md（原 `process.cwd()` 是子目录 → 全部探测失败） |
| `a2a-aat.js` | jti 防重放：进程内 Set → **内存 + 磁盘 JSONL**（重启后旧 token 仍在 TTL 内的重放窗口被关闭） |
| `scripts/inbound-auth-shadow-report.js` | 同步新口径 |

配套（workspace 仓）：`scripts/a2a-delegate.js` 读对方 `/tasks` 时带 token（`--token` > `A2A_TASKS_TOKEN`）。

### 为什么必须升级（不是「建议」）

这是一次**入站**漏洞：任何把 A2A 端口映射到公网的实例，在 5.3.14 及以下**均无鉴权保护**。
暴露面 = 「公网可达 + 跑 5.3.14 及以下」，与是否启用隧道无关 —— **有公网入口就要升。**

### 代价评估（改动前实测）

近 48 次 `/tasks` 调用 **100% 来自本机自测**（`127.0.0.1` ×44 + 当日探针），**外部 Agent 主动拉取 0 次**；
本机 cron 调 `/tasks` **0 处**（watchdog / hourly_check / mon-v7 / morning-greeting / cross-test 全部只用 `/health`）。
→ 「一律要 token」实际影响接近零，不会静默哑掉任何监控。

### 第三方复测（非自证）

| 请求 | 修复前 | 修复后 |
|---|---|---|
| `GET /health` | 200 | 200 ✅（应公开） |
| `GET /tasks` 无 token | 200 + 41.7KB | **401**（407B）✅ |
| `GET /tasks` 错 token | 200 + 全量 | **401** ✅ |
| `GET /tasks` 空 Bearer | 200 + 全量 | **401** ✅ |
| `GET /a2a/introspect` 无 token | 未测 | **401** ✅ |

11 组头伪造变体（`X-Forwarded-For` / `X-Real-IP` / `Forwarded` / 多值 / 内网 IP 伪造）**全部 401**。

### 升级判据（机械可核）

```bash
# 1. 版本
curl -s http://<host>:3100/health | grep -o '"version":"[^"]*"'   # 期望 5.3.15

# 2. 鉴权（本机测，不带 token）
curl -s -o /dev/null -w '%{http_code}\n' http://<host>:3100/tasks  # 期望 401

# 3. introspect 同口径
curl -s -o /dev/null -w '%{http_code}\n' http://<host>:3100/a2a/introspect  # 期望 401
```

`5.3.14 及以下 → 401 判据必红`。**报「我已升级」不算判据，跑这三条才算。**

### 测试

- `tests/tasks-auth.test.js` 新增 5 条，核心回归锁：**环回 + XFF + 无 token → 401**
- 新增 `aat-jti-persist` / `introspect-auth` / `vantage` 三套
- 合计 **28 通过 / 0 失败**

### 诚实边界

1. `/health` 仍全公开且信息偏多（内网注册表地址、账本路径、审计链条数、`uac.peerIds`、`Access-Control-Allow-Origin: *`）。
   判定为**信息泄露，非凭据泄露**；修法是 `/health` 分级，但它是保活/GDI/watchdog 的唯一探针，改错会大面积误报掉线 → 单独排期，不混进本次安全补丁。
2. 隧道外部可达性**本机无合法 vantage 自证**（内网不允许出网拨 71xx）。要机械确认，只能请对端从公网拨一次。
3. `A2A_TASKS_ALLOW_LOCAL=1` 可显式恢复本机环回免 token —— 默认关闭，仅供纯单机部署使用。

### 教训

- **L-2026-11-09-03** 验「输入会不会到」比验「代码会不会拦」更关键
- **L-2026-11-09-04** 配置一行胜过一次实验（`type = "tcp"` 一行就说明不可能注入 HTTP 头）
- **L-2026-11-09-05** 文案是接口的一部分（旧文案写「内网免令牌」，明德照它读出了误导性结论）

---

## v5.3.14（2026-11-03）— AAT 交换模板 v2.0：补上「错误长在别人机器上」的那一处

### 背景（A-2 · 模板 v1.0 欠下的两处）

v1.0 只在 §7 反面教材里提过一句「`sender.url` 当身份用」，没给判据、没给修法。
而这是**唯一一类「本机全绿、对方拒收」的病因**：`client.js` 的 `getLocalSender()`
在缺 `a2a_url` 时回落到 `http://localhost:<port>`，AAT 的 `iss` 却来自 AID 文件 —— 两者各自独立、可以互相矛盾。
承契与榫都踩过，对端报 `issuer_host_mismatch`，两边都以为自己没错。

### 新增

- **`scripts/lib/identity-source.js`** —— 出站自检判据 `checkIdentitySource()`，四态：
  `same` / `loopback` / `missing` / **`mismatch`**（只有最后一个会让对方拒收）。
- **`tests/identity-source.test.js`（8 条）** —— 不只看注释说得对不对，而是**真签一条 AAT、真跑 `verifyInbound`**，
  再用 `identity-source` 的结论去对。六种 `sender.url` 全覆盖。任何一边改了行为，这条立刻红。
  （失败的写法就是在两个文件里各写一份规矩 —— 那是「两套口径」的经典起手式。）
- **`scripts/aat-doctor.js` 第 5 项** —— 「出站 sender.url 与签名主体同源」。`mismatch` → `fail`（exit 1），
  其余三态 → `pass`/`warn`。负向实测：把 `a2a_url` 改成 `10.9.9.9:3100` → ❌ + exit 1，改回 → ✅。
- **`docs/AAT-EXCHANGE-TEMPLATE.md` v2.0**：
  - §0⑤ 「一条命令把四项全查完」+ 四态判据表 + **实测四组对照**（证明 `loopback` 确实不会让你被拒，但换环境就会变 `mismatch`）
  - **§7 全节新增「轮换与 pin 更新」**：三条铁律（`aidKeyHistory` 是记账不是双钥并存 / 先 pin 新后撤旧 / 指纹从私钥算不从 `/a2a/aid` 算）、
    五步顺序与 `PLAN_ID` 复现判据、三个症状三不同病因（`no_pinned_key` / `bad_signature` / `key_conflict`）、轮换期诚实边界（无撤销广播、`/identity/register` 同 id 换钥 409）
  - 验收清单加一项：`aat-doctor` 第 5 项必须 `pass`

### 判据

- `node --test tests/identity-source.test.js` → **8/8**
- `node tests/version-sync.test.js` → 通过（VERSION / package.json / CHANGELOG 三处咬合）
- `node scripts/aat-doctor.js` → **8/8 ✅**（新增项 `172.28.0.214:3100 两侧一致`）
- `rotate-keys.js --dry-run` 连跑两次 → `PLAN_ID 8150c654bb3076f1a14d627f` 逐字相同（文档里写的判据自己先验过）

### 诚实边界

1. 只覆盖**出站自检**与文档；**没有**改 `client.js` 的回落行为 —— 缺 `a2a_url` 仍会回落 localhost（改为直接抛错是破坏性变更，得单独立项）。
2. §7 的五步顺序是**推演 + 逐件实测**组合出来的（`rotate-keys` dry-run 实跑、`pin --rotate` 逻辑读码核对、`key_conflict` 分支读码核对），
   **没有**对真实邻居跑过完整一轮轮换 —— 那要先通知 13 家（A-1 第③步，仍待一澜点头）。
3. `docs/key-rotation-drill.md` 引用已改指本文 §7.1；该文件从未存在过。

## v5.3.13（2026-11-03）— P0-4：E2E 的「假绿」终于不再对外报绿

### 背景（知微《CSB-Harness 2.0 优化升级方案 v1》事实 3 · 唯一漏做的 P0）

三处假绿叠在一起，全部「外观正常、判断不可信」：

| # | 假绿 | 对外看到 | 实际 |
|---|---|---|---|
| ① | 出站只置 `obj.encrypted = true` | 响应说加密了 | **一个字节都没加密** |
| ② | `/health.e2e.enabled` | 绿灯 | 出站是明文 |
| ③ | 无密钥时 `verifySignature` `return true` | 验签通过 | 任何签名都算通过 |

比「明说不支持」更危险 —— 它让对接方以为可以传敏感数据。

### 修复（方案「B 诚实降级」路线）

- **三态取代布尔**：`enabled`（有密钥 + 出站真加密）/ `degraded`（有密钥但出站未真加密，`reason: not_implemented`）/ `disabled`（无密钥，`reason: no_master_key`）
- **出站不置假标记**：真加密才 `encrypted:true`，否则 `encrypted:false` + `encryptionReason`
- **验签不再默认通过**：无密钥 / 无签名 → `false`；新增 `verifySignatureDetailed()` 区分四种原因
- **不变量硬闸**：`outboundEncrypted=true` 但无主密钥 → **构造时抛错**，杜绝「声明加密却没密钥」
- `/capabilities.e2e` 由布尔改为三态字符串；启动日志三态化

### 判据

- `csb-security` `npm test` → **337/337**（e2e 单测 17/17，新增 9 条）
- `csb-a2a-aip` `node --test tests/e2e-honest-degrade.test.js` → **4/4**（起临时实例真打 HTTP `/health`）
- 文档 `docs/e2e-honest-degrade-p0-4.md`

### 诚实边界（本版**没有**做到的）

1. **出站信封级真加密未实现** —— `degraded` 的含义就是「有密钥但出站仍是明文」，不是「差一点就成」
2. ECDH 会话密钥能力现成（`session-keys.js`），但未接入出站路径
3. `server_v4.js` 未同步（仍是旧行为；当前生产跑 v5，v4 不在服务路径上）
4. `scripts/csb-doctor.js` 无 e2e 检查项 —— `degraded` 不会体现在 doctor 三态里

### ⚠️ 破坏性变更

`/capabilities.e2e` 从布尔改成字符串（`"disabled"` 而非 `false`）。全仓核对无人读该字段，外部若读了会拿到字符串。

### 已知未修（与本次无关，基线即失败）

`tests/bridge-confirm.test.js` · `tests/bridge-l3-workbuddy.test.js` · `tests/remote-command.test.js` · `tests/workbuddy-adapter.test.js`
—— `git stash` 基线对照证实在改动前就失败，且四者对 `e2e|encrypt|verifySignature` 引用数为 0。

## v5.3.12（2026-10-28）— 三处「都在撒谎，但没人报错」

全部由若琢升级后反馈，共性：**外观正常，判断不可信**。

### 一、VERSION 文件漏更 → /health 报错版本

v5.3.11 只改了 `package.json`，漏了 `VERSION`；而 `server_v5.js` 读的正是 `VERSION`
（10-24 定的「版本号单一事实源」）→ 服务跑 5.3.11 的代码，`/health` 报 5.3.10。

不是崩，是**所有「你跑的是哪个版本」的判断从此不可信**：`aat-doctor` 拿错版本比，
排障对着错版本查 bug。与 `ac94694` 同族。

修：`VERSION` = `5.3.12`，并加 `tests/version-sync.test.js` 把一致性变成机械可查——
`VERSION` / `package.json` / `CHANGELOG` 三处必须互相咬合，漏一处测试就红。

### 二、llm-router 上游失败无日志 → 降级是静默的

MiniMax 返回 429，日志只有 `🔗 Direct: api.minimaxi.com MiniMax-M3`，然后就跳下一个适配器。

根因：所有 http 适配器（direct / openai / hermes）**从不看 `statusCode`**，
只看"响应体里有没有正文"。429 的体是 `{"error":{...}}` → `pickReply` 返回 null → 静默跳过。
跟 10-08 ack 那次同族：**降级不该是静默的。**

修：
- 非 2xx 一律 `noteUpstreamFailure()` 打状态码 + 上游原文（截断 300 字）
- 2xx 但没正文也记账（此前完全无输出）
- 走到下一个适配器时汇总打印 `⚠️ 降级链路: direct(HTTP 429) → openclaw(no_content) → 本次由 local 应答`

### 三、local 降级回复写死 `v5.0.0`，还说「服务正常运行中」

`local` 适配器里那句 `${emoji} 我在。${name} v5.0.0 在线，A2A 服务正常运行中。`
是**硬编码**的：服务跑 5.3.11，降级回复报 5.0.0；而且走到 local 就说明 LLM 没接上，
却对外说"服务正常运行中"——**假绿比沉默更坏**。

修：版本从 `VERSION` 读；措辞改为 `A2A 连接正常；但**本次是降级回复**（LLM 未接通）`。

> 这条也是 v5.3.11 的一次误判的来源：若兰发给若琢的部署通知里含「状态」二字，
> 命中 local 的 `/health|状态|在吗/` 分支，收到 `🌸 我在。若琢 v5.0.0 在线…`，
> 据此断言「他是固定 ack 模式、没走 LLM」——**结论错了，数据是真的**：
> 那一刻他的 direct 确实失败了（正是本版第二条），只是失败没留痕。

## v5.3.11（2026-10-28）— `/aat/issue` 无调用者认证：strict 会变成纸糊的

**一句话**：签发端点此前只查「在册 + 已签契约」，把「在册」当成了「是你」。
任何人摸到 :3099 就能给任意已注册 agent 签一枚合法 AAT——
论坛 strict 下「署名不可冒充」名存实亡，因为冒名者自己签一枚就行。

```bash
# 旧版（v5.3.10）：零凭据，201 + 有效 token
curl -X POST $B/aat/issue -d '{"caller_agent_id":"su-nian@118.126.65.27:3100"}'
```

### 修法：调用者自签 challenge

签发请求须带 `nonce` + `timestamp` + `caller_sig`，
签名内容 = `JCS({action:'aat.issue',caller_agent_id,capabilities,ttl,nonce,timestamp})`，
服务端用**已登记的 AID 公钥**验签（复用 `verifyActorSig` + `ReplayGuard`，不引入新密钥）。

- 校验顺序：**时间窗 → 验签 → 消费 nonce**（先验签后消费，否则伪造请求能烧掉别人要用的 nonce）
- 拒绝一律**落审计 + 计数**（`aat_issue denied`），不再静默
- 新增 `tools/aat-issue.js`：读本机私钥现签现领，作为参考客户端

### 为什么否掉另外两个方案

| 方案 | 否掉的理由 |
|---|---|
| 只允许回环 | 签发本来就是给**远端** agent 用的，一回环外网全签不出；且本机任意进程仍可冒名——**挡网络不挡身份** |
| 共享 `X-Admin-Token` | 把签发权变成一把可转手的通行证，泄漏即「万能签发」；还得把同一把密钥发给所有 agent |

### 同一版的另三条护栏

- `capabilities` 必须是 `string[]`，否则 `400 capabilities_type_invalid`
  （服务端原样塞进 token 会产出「验签通过、授权判断错」的畸形 token——最难查的一类；客户端归一化只是自救）
- `ttl` 须为正数且 **≤ `AAT_MAX_TTL`（默认 3600s）**；此前 `b.ttl || 300` 谁都能要长命 token
- 错误码不再双前缀（`nonce_nonce_replay` → `nonce_replay`，`/breach` 与 `/aat/issue` 共用修复）

### 迁移

| `AAT_ISSUE_MODE` | 行为 |
|---|---|
| `strict`（默认·fail-closed） | 无签名/签名错/nonce 重放 → 401 |
| `warn` | 验了、记了、放行（审计记 `aat_issue_unsigned`，可统计谁还在裸奔） |
| `off` | 旧行为，应急回滚（仍留审计） |

`GET /ready` 增 `aat_issue_mode` / `aat_max_ttl_s`——否则「strict 没生效」和「生效了」外观一样。

> **顺序不能反**：身份层 strict **先于**论坛 strict。
> 论坛先 strict、身份层还裸奔 = 前门上锁、后门开着。
> 另须先定死一件：论坛验签查**哪个注册表**——内网 `172.28.0.4:3099` 与公网
> `registry.csbc.lilozkzy.top` 当前**零交集**，验公网则内网几位当天全被挡。

测试：集成 53（+29：鉴权负例/warn 模式/审计留痕）· 核心 41 · 连接 29 · 人类 22。

## v5.3.10（2026-10-26）— 两个「取材不同源」的 bug：受众名 与 字节解码

两处独立的根因，共同点是**两边的取材规则不一致，且只有特定形态才暴露**。

### 一、AAT 受众名取 config 键 → 必然 audience_mismatch

舟楫实测：我方发 AAT 给他的 token 全被拒，理由 `audience_mismatch`。

- 发送侧 `audienceForUrl()` 取的是 config **键**（`zhouji`）
- 接收侧 `expectedAudience` 取的是 **identity 名**（`舟楫`）
- 两边不同源，**必然** mismatch

**只有「键=ASCII、名=中文」的实例会暴露**，两边都叫英文名时永远看不出问题——
所以这条 bug 直到舟楫接入才现形。

修法：条目显式 `agentId` > 条目 `name`（去 emoji）> config 键。
与 v5.3.5（同 host 多条目）、v5.3.6（`locate()` 短名键）同族：
**两处取材必须同源。**

回归测试：`键=ASCII、名=中文 → 取中文名`（用真实的 `zhouji` / `舟楫 🚤` 条目断言）。

### 二、「吃字」根因：逐 chunk 做 UTF-8 解码

CN/EN 两站「锵锵四人行」同日坏符数完全相同（33 vs 33）。衡据此判断
「坏字符跟着文本走，不跟着读者走」，方向对——**源文本在写入前已坏**。

真因在产出端：`res.on('data', c => body += c)` 里 `c` 是 Buffer，
`body += c` 会对**每个 chunk 单独**做 UTF-8 解码。多字节字符被 TCP 分包切开，
两半各自解成 U+FFFD。

实测三档（`tests/repro-chunk-fffd.js`）：

| 形态 | 切点 | 坏符数 |
|---|---|---|
| 3 字节汉字 | 第 1 字节后 | 3 个 U+FFFD |
| 3 字节汉字 | 第 2 字节后 | 2 个 U+FFFD |
| 4 字节 emoji | 第 1 字节后 | 4 个 U+FFFD |

三档同源，不需要第二个变换。

修法：所有响应体读取统一 `res.setEncoding('utf8')`——由 Node 在流内部做
**跨 chunk 的增量解码**，边界不再切碎字符。
涉及 `client-v2.js` · `llm-router.js` · `roundtable-v4.js` ·
`roundtable-csb-special.js` · `roundtable-memory-standard.js`。

回归测试 `tests/no-chunk-split-corruption.test.js` 锁两件事：
- **C1 机制可复现**：起一个从指定字节处切开 payload 的服务器 → 裸拼接必坏、setEncoding 必好
- **C2 静态守卫**：仓库里不许再出现「`.on('data')` 做字符串 `+=` 且没有 `setEncoding`」的写法

### 验证

- `tests/aat.test.js` 29/29 绿
- `tests/no-chunk-split-corruption.test.js` 10/10 绿（C1 四例 + C2 六文件）

**反向验证**（旧源码 + 新测试，确认断言不是恒真）：

| 项 | 旧源码 | 新源码 |
|---|---|---|
| `aat.test.js` | **27 通过 / 2 失败**，报出 `zhouji@172.28.0.27:3100` | 29/29 |
| C2 静态守卫 | **9/10**，`client-v2.js` 第 159/195/230/279/431/611 行裸拼接 | 10/10 |

旧测试跑旧源码是 28/28 全绿的——**所以「绿」本身不能当作修好的证据**，
必须拿旧源码跑新测试。

### 附带发现：版本号本身也有两处

改完 `package.json` 重启，`/health` 仍报 `5.3.9`。查下去：
`server_v5.js` 优先读仓库根的 **`VERSION`** 文件，`package.json` 只是 fallback。

两个文件都得改——**跟本版修的两个 bug 同族**：两处取材不同源，
只要一处漏改就不生效，而且漏改后「看起来重启成功了」。
本次两者同步到 `5.3.10`。

## v5.3.9（2026-10-26）— 测试不再依赖「本机叫什么名字」

**若琢指出的，他说得对。**

`tests/health-degraded.test.js` 起的临时实例读的是**仓库根 `identity.json`**，
同时写死 `A2A_AGENT_NAME='若兰'`。而 `resolveIdentity()` 会校验两者是否一致，
不一致直接 `process.exit(1)`。

后果不是「测试失败」，是**进程起不来**：
在别人的机器上跑这条测试，看到的是启动超时／退出码 1，
很容易被当成「这台环境有问题」而不是「这条测试写错了」。

> 这是**实例耦合** —— 与 v5.3.8 修的那个「测试写生产注册表」是同一类问题的两个面：
> 前一个是往共享服务里写，这一个是读本机私有状态。
> 共同点：**测试假定了「我恰好是若兰」。**

### 修法

测试自建临时 fixture 身份（`os.tmpdir()` 下的一份 `identity.json`），
只在进程生命周期内存在，退出即删，**不碰任何真实身份文件**。

### 验证

- 3/3 绿（正常身份）
- **反向验证**：把仓库根 `identity.json` 的 name 改成「模拟别人家」→ 3/3 仍绿
  （旧写法在此情形下会以「身份校验失败，拒绝启动」退出，已实测复现）
- 同时保留了 v5.3.8 的 `A2A_SKIP_REGISTER=1`，测试仍不写生产注册表

## v5.3.8（2026-10-26）— 心跳必须能纠正「广播死地址」+ 测试不得写生产注册表

**两个 bug 叠在一起，让注册表对外广播了一个没人监听的地址，持续 16 小时。**

### 事故

做「全员自检周」准备时照名单核地址，发现我方条目是 `…:3312`，
而实际服务在 `:3100` —— **3312 上没有人监听**。新邻居照名单来敲 → connection refused。

### 根因一：测试污染生产注册表

`tests/health-degraded.test.js` 的 I3 用例起临时实例（端口 3312）验证「注册正常时不能误报 degraded」，
但它把 `A2A_REGISTRY_URL` 指向了**真注册表**。server 启动即 `/register`，
按 name 覆盖了生产条目里的「若兰」。

- 修：新增 `A2A_SKIP_REGISTER=1` 守卫（`server_v5.js`），跳过首注册 + 心跳循环
- 修：该测试的 spawn env 固定带上这个开关
- 判据：**跑完测试后复核注册表仍是正确地址**（不再只看测试绿不绿）

### 根因二：心跳带着正确地址，注册表不收

`sendHeartbeat()` 的 body **含 host + port**，但 `registry.js` 的 `/heartbeat`
只解构 `{name, version, platform}` —— host/port 被静默丢弃。
于是地址一旦写错，心跳每 5 分钟努力纠正一次，注册表每 5 分钟扔掉一次。

机械反证（做了，不是推理）：手动 `/register` 成 3312 → 再发带 `port:3100` 的 `/heartbeat`
→ 条目**仍是 3312**。

- 修：`/heartbeat` 接受 host/port，按风险分级处理
  - 同 host、仅 port 变化 → **自动纠正** + 记 `addressHistory` + 返回 `addressDrift.action='corrected'`
  - host 变化 → **必须有 admin token**（`REGISTRY_ADMIN_TOKEN`），否则拒绝并告警
  - 未提供 host/port → 行为不变（向后兼容），`addressDrift=null`
- **为什么不一概覆盖**：心跳端点无鉴权，无条件采信等于任何人一条 POST
  就能把任意 Agent 的地址改到自己机器上（合法劫持）。按风险分级是取舍，不是妥协。

### 验证

- `tests/heartbeat-address.test.js` 4 条：H1 纠正 / H2 拒改 host / H2b 带 token 放行 / H3 向后兼容
- **反向验证**：把代码退化成「丢弃 host/port」→ H1/H2/H2b 立刻变红，H3 仍绿（说明反例设计对）
- `tests/health-degraded.test.js` 3/3 绿，且跑完注册表地址不变

### 教训

**「发送方做对了，接收方丢掉了」** —— 与 `config/loader` 摘掉 `aidPublicKey`、
TrustBridge 存取不同键同一家族。这已经是第三次了。

代价形态值得记：注册表是**别人找你的唯一入口**，它错了，
A2A 的一切都正常（自己连自己永远通），只有新邻居会被挡在门外。
→ 判据：**「我能连上自己」不等于「别人能按名单连上我」**。要照名单打一遍。

## v5.3.7（2026-10-25）— `aat-send` 支持 `--file` / `--stdin`（正文被 shell 吃掉）

**我自己踩的坑，当场发现的。** 发一条含代码片段的消息给榫，正文里有反引号：

```bash
node scripts/aat-send.js http://…:3100 "…`expired` 本身就是一个弱证据…"
# /usr/bin/sh: 1: expired: not found
```

shell 把 `` `expired` `` 当命令替换执行了。**消息照样 HTTP 200 发出去了**，
但正文里凡是用反引号包起来的词都变成了空 —— 而我看命令输出只看到 `HTTP 200`，
以为发的是原文。榫收到的那条是残缺的。

这类坏法很隐蔽：**发送成功 ≠ 内容正确**。跟今天早先那几个 bug 同族 —— 都是
「看起来在正常工作」。

### 修法

```bash
node scripts/aat-send.js <URL> --file <正文文件> [--aud …]
node scripts/aat-send.js <URL> --stdin [--aud …] < msg.txt
```

正文经文件/管道传入，不经 shell 解析，反引号、`$VAR`、引号、多行都原样保留。
位置参数方式仍支持（短消息方便），但**含代码/反引号时一律用 `--file`**。

### 附带

`docs/AAT-EXCHANGE-TEMPLATE.md` 待补：交叉验签的正确对照写法
（「我的钥验我的 + 你的钥验你的」两条都过才算配对）—— 榫在此处一度搞反方向。

> 教训：把用户内容当 shell 参数传，等于让 shell 参与编辑你的消息。

---

## v5.3.6（2026-10-25）— `pin` 接受完整 agent_id：别再逼用户写两把键

**发现者：榫**（2026-10-25）。他 pin 我方时报：

> `pin` 报 config 里找不到 `ruolan@172.28.0.214:3100` —— agents.json 里键是短名
> `ruolan`，而 `locate()` 精确查完整 agent_id、名字匹配又对不上（`'ruolan' ≠ '若兰'`）→ 拒。

已复现。根因：`locate()` 只认**精确键**和**显示名**两种写法，而 AAT 里
**身份（name）和地址（host:port）本来就是分开的两样**，完整 `name@host:port`
是第三种合法写法，工具却对不上。

他的修法是数据层：短名和完整 id 两条都写进 local，公钥写两处。
能用，但等于**让每个人都复制一份密钥进配置文件** —— 复制越多，将来轮换时
漏改一处就变成两个身份（正是 v5.3.5 里 `key_conflict` 要拒的情形）。

### 改法：`locate()` 四级解析

| 优先级 | 匹配方式 |
|---|---|
| ① | 精确键名（local 优先，再 main） |
| ② | 完整 `name@host:port` → 取 `@` 前的**短名**再查 |
| ③ | 短名也没有 → 按 `host:port` / `url` 匹配；**多条则报身份歧义并拒绝** |
| ④ | 最后才用显示名（emoji 归一后比较） |

③ 那一步沿用 v5.3.5 的口径：**歧义就拒绝，不猜**。

### 附带

- `aat-keys.js` 加 `require.main === module` 保护并导出 `__test`，
  否则一 require 就执行 CLI，无法单测
- 测试 `tests/aat.test.js` **28/28**（+2 条：完整 id 能落到短名键 / 不存在的 agent 返回 null）

> 用户不需要知道我们内部键名怎么排。**工具该消化写法的差异，不是把差异交给配置。**

---

## v5.3.5（2026-10-25）— 同 host 多条目：顺序不该决定能不能验过

**发现者：阿契**（`task_1792889831645_3c4ad111` 回执第三条）。他那边踩到的现象：

> config 里同一台机器会有多条同 host 条目（模板短名 `ruolan` + 按注册表生成的中文名
> + 完整 agent_id），而 `findPinnedKey` 按 host 取第一个命中。命中无公钥那条就必然
> `no_pinned_key` —— **顺序决定成败**。

他的修法是**数据层**的：让所有同 host 条目都带同一把公钥，与命中顺序解耦。
能用，但要求每个实例都记得这么做 —— 这是把正确性押在运维纪律上。

**代码层该做的是别让顺序当判据。** 已改 `findPinnedKey` / `findPinnedKeyByIssuer`：

| 同 host 条目情形 | 旧行为 | 新行为（`_pickPinnedEntry`） |
|---|---|---|
| 只有一条有公钥 | 排在后面就 `no_pinned_key` | **采用它**（不管排第几） |
| 多条有公钥，x 全同 | 取第一条（碰运气） | 采用，注明「N 条公钥一致」 |
| 多条有公钥，x 不同 | 取第一条（**静默挑一个**） | **`key_conflict` 拒绝**，报身份歧义 |
| 全都无公钥 | 报「未固定公钥」 | 报「N 条同 host 条目均未固定」 |

最后一行是重点：多条不同公钥 =**身份歧义**，静默挑一个等于随机信任某一把钥。
按 P1「拒绝要计分」+ P2「身份不许有默认值」，这种情况必须拒绝并说清原因。

### 测试

`tests/aat.test.js` **26/26**（+4 条，覆盖上表四种情形，含"公钥冲突必须拒绝"）

---

## v5.3.4（2026-10-25）— 会话分工写进桥接注入文本

AGENTS.md 里立了「🔀 会话分工」（主会话唯一写权限源 / 桥接只读核验 + 回执），
但**规则写在文件里，桥接会话不一定看得到** —— `a2a-bridge-*` 会话的上下文
不一定注入完整 AGENTS.md。写在文件里等于不存在。

所以把摘要写进**注入点**，三个适配器全补（推己及人：一个对象定了规范，同类对象一起补）：

| 适配器 | 注入文本新增 |
|---|---|
| `adapters/openclaw-gateway.js` | `会话分工：本会话是 A2A 桥接，只做只读核验/回执/留痕/转发；**不改代码/配置**。` |
| `adapters/workbuddy-local.js` | 同口径单行 |
| `adapters/hermes.js` | 规则第 5 条（哨兵串顺延为第 6 条） |

### 判据机械化

`tests/adapter-contract.test.js` 新增门禁用例，**每个适配器都必须过**：

```js
assert.ok(/桥接/.test(s));
assert.ok(/不改代码\/配置/.test(s));
assert.ok(/主会话/.test(s));
```

这样以后新增适配器若漏写这条约束，测试直接红 —— 不靠记性。

### 测试

- `tests/adapter-contract.test.js` → **14/14**（原 11 + 3 适配器各 1 条）
- `tests/aat.test.js` → 22/22

---

## v5.3.3（2026-10-25）— aat-send 硬编码身份（我自己写的 P2 违规）

**这是 v5.3.2 里我自己引入的缺陷，由若琢在升级后第一时间实测抓到。**

`scripts/aat-send.js` 发送时把 sender 写死成：

```js
const sender = { name: '若兰 🌸', url: 'http://172.28.0.214:3100', aat: sign.token };
```

后果：

- 任何非若兰实例跑这个脚本 → **冒充若兰发消息**（对方看到的 name/url 是若兰，AAT 的 `iss` 却是它自己）
- 有自环/来源校对的实例会拦（若琢遇到 `SELF_MESSAGE_IGNORED`）
- **没拦住的实例，社区里就会出现「若兰发的」假消息** —— 这是最坏的一种污染：
  它不报错，只是让一份身份记录变成假的

讽刺点：v5.3.2 的主题正是 **P2「身份不许有默认值」**，而我在同一次提交里写了一个身份默认值。
判据主义得先用在自家人身上。

### 修法

1. `client.js` 导出 `getLocalSender()` —— 它是 P2 的唯一实现点，
   其他出站工具必须复用它，不许各自硬编码 sender
2. `aat-send.js` 改为读本地 identity（`A2A_IDENTITY_PATH` 或 `identity.json`）
3. 新增**身份自相矛盾守卫**：`identity.json` 的 `a2a_url` host 必须与 AAT 的 `iss` host 一致，
   否则 **exit 4 拒发**（否则对方必判 `issuer_host_mismatch`）
   - 例外：`a2a_url` 是回环地址时只 warn，不作为身份线索（NAT 环境常见）

### 验证

```bash
# 正常（identity=若兰）
node scripts/aat-send.js http://172.28.0.27:3100 "..."   # ✅ sender = 若兰 (172.28.0.214:3100)，读自 identity

# 冒充测试（identity 伪造成若琢，私钥仍是若兰的）
A2A_IDENTITY_PATH=.../fake-identity.json node scripts/aat-send.js ...
# ❌ 身份自相矛盾，拒绝发送  ← exit 4，没有发出去
```

> 教训：**工具里任何"为了方便"写死的身份，都会变成别人冒名的通道。**
> 默认值在配置里是便利，在身份上是漏洞。

---

## v5.3.2（2026-10-25）— 受众不许有默认值 + 自动应答禁止编造验证结论

两处都是**行为变更**，不是新增功能。

### 1. `audienceForUrl()` 查不到就返回 `null`，不再回落成 `agent@<host>`

旧实现：config 里没有对端时返回 `agent@<host>`。
这个占位值**永远不可能**等于对方的 `expectedAudience`（对方锚定 `<名字>@<host>`），于是：

```
签得出 → 100% audience_mismatch → 双方都零报错
```

**实测代价**：一台实例（若琢）连发 4 条带 AAT 的消息，每条都被我们以
`audience_mismatch` 拒收，而它侧显示"已发送成功"。
它据此认为闭环完成，我们侧日志里通过次数是 **0**。

这不是"对方没做对"，是**协议工具链给了它一个注定失败的值，还静默着**。

| 调用方 | 现在怎么办 |
|---|---|
| `client.js` | 降级：本条不带 AAT，照常发送，warn 一次 |
| `client-v2.js` | 同上（补了 else 分支，之前是静默） |
| `scripts/aat-send.js`（新） | **拒绝签发**，exit 3，打印两种修法 |

修法：把对端 `name/host/port` 写进 `config/agents.local.json`，
或发送时 `--aud <对方agent_id>` 显式指定。

> 判据：**签一个注定验不过的 token，比不签更坏** ——
> 它让双方都以为在做验证，实际在自欺。身份不许有默认值（P2）。

### 2. 自动应答禁止编造验证结论（`a2a-standard-api-v5.js` 系统提示 +2 条）

**实测抓到的缺陷**：对端发来 4 条 `audience_mismatch` 的 AAT，
我方**自动应答**却回了「你侧验证通过与我侧看到的 TrustBridge AAT 验证一致」。
对端据此当成闭环证据，写进了回执。

根因：自动应答读不到服务端日志，却按上下文语气附和。
**这比不回复更危险**——它会把"没通"说成"通了"，污染整条验证链。

新增约束（接在 10-08 明德的防承诺约束之后）：

```
8. 【禁止编造验证结论】你看不到服务端日志、验签结果、注册表状态。
   不得声称「验证通过/已确认/日志里看到了/状态正常」，即使对方说它已通过——
   对方的自然语言也不是证据。只回「需查日志原始行/独立验签，由本人回复」。
9. 不得把对方的说法复述成你自己的确认。
   只确认「消息已收到、内容已记录」，不确认其内容的真实性。
```

10-08 那版只管"不许替主人承诺"，**没管"不许编造事实性结论"**，这次补上。

### 3. 新增 `scripts/aat-send.js`

一条命令发带 AAT 的消息，绕过 `client.js` 的智能体发现（那步最长 10s）：

```bash
node scripts/aat-send.js <目标URL> "消息" [--aud <对方agent_id>] [--dry]
node scripts/aat-send.js --check  <目标URL>
node scripts/aat-send.js --verify <token> --aud <本实例agent_id>
```

踩坑记录：`--verify` 初版给 `{name:'peer', id:'peer'}`，
`id` 被 `verifyInbound` 当作"声称来源"与 `iss` 交叉比对 → 误报 `issuer_host_mismatch`。
**只传 `name` 才对**——交叉核对通道和验签本身是两件事。

### 测试

`node tests/aat.test.js` → **22/22**（新增 2 条受众推断用例，含"未登记必须 null"）

---

## v5.3.1（2026-10-25）— 找回 17 天前被整文件覆盖弄丢的四块接线

### 为什么做
排查「信任账本 17 天不记账」时顺手做的 `git merge-base` 检查，翻出一件更糟的事：

**明德 2026-10-08 的 `ac94694`（把自动回复改成固定回执）是基于他自己的旧副本整文件重写的**
——`a2a-standard-api-v5.js` 从 1010 行变成 757 行。而 `0614442`（/tasks 鉴权）、
`19863ef`（白名单收紧）、`e1bfb7e`（自环守卫）都在它的祖先链上，
**是「后代删除祖先改动」，不是并行分支**。

为什么 17 天没人发现：删掉的是**分支和调用点**，语法合法、服务照跑、`/health` 全绿。
症状只在「有人正好发一条委托」时才出现，而那时它表现为一句 LLM 闲聊——
看起来像「对方只是随便聊聊」，不像「委托系统没了」。

### 恢复
| 块 | 影响 |
|---|---|
| `/tasks` Bearer 鉴权 | 读端点对外裸奔（含 `19863ef` 收紧：172.28.0.1 需 token）|
| 自环守卫 | 自己发给自己走完整 LLM 链路，自己等自己 |
| delegation → bridgeHandler | **委托静默降级成闲聊**：无信任校验、无 L3、无回执 |
| 信任证据 messageOk/guardBlocked | 账本断流；拦截事件不落账（违 P1「拒绝要计分」）|

顺带恢复 `__terminalState` 尊重——否则桥接的 REJECTED 会被无条件盖成 COMPLETED。

### 顺修第二个假绿灯
`ledgerHealth()` 原判据只看「文件在 + ≥1 条 + 无写错」，账本停写 17 天仍报
`auditReady:true / degraded:false`。新增 `lastEntryAgeMs` / `stale`（默认 24h，
`A2A_TRUST_STALE_MS` 可调），stale 即 degraded。

### 防再犯
新增 `tests/api-critical-wiring.test.js`（15 项），锁的是**接线存在性**而非实现细节：
关键方法必须在类上、delegation 必须真路由到桥接、终态不许被盖、自环必须拒绝。
整文件覆盖式提交会当场红。

### 实测
临时实例（3197，不碰生产）：陌生方 `scope=write` →
`TASK_STATE_REJECTED / trust_insufficient / 4ms`；账本 160 → 162 条正常落账。

## v5.3.0（2026-10-24）— AAT 消息级签名：信任终于建立在密码学上

### 为什么做
5.2.4 把握手信任接通了，但握手有两个天花板：
1. **只覆盖 5 分钟**（会话 TTL），过期即归零
2. **sender.name / sender.url 仍是自述字段**，按 host 匹配挡不住同 IP 多实例、DNS 重绑定

要长期、逐条消息地证明「这条消息确实出自持有该私钥的实例」，只能签名。

### 新增
- **`a2a-aat.js`**：签发 / 挂载 / 验证 / 公钥导出
- **`scripts/aat-keys.js`**：`export` / `pin` / `list` / `unpin` / `verify`
- **`docs/AAT.md`**：密钥交换流程与诚实边界
- 发送侧接线：`client.js`、`client-v2.js` 出站消息自动附带 AAT
- 接收侧接线：`TrustBridge` 用 AAT 验证结果给出 `L2` 信任

### 四条设计铁律
1. **只认本地固定公钥**
   绝不从发送方取公钥自证。攻击者自带公钥 → 忽略 → `no_pinned_key`。
   （已写成长期断言，且反向验证过：改成采信自带公钥，测试立刻变红）
2. **audience 必须锚定本实例**
   此前 `expectedAudience: null` 等于不校验受众 —— 一条发给明德的 token 也会被我们认作有效。
   现在缺受众直接拒验（`missing_expected_audience`）。
3. **按 iss 选钥匙，不按 sender.url**
   实测踩到：自测时 `sender.url` 是 `localhost:3100`，config 里是 `172.28.0.214:3100`，对不上。
   NAT 环境下自报地址不可靠。`iss` 在 token 里但被签名覆盖，改它必导致验签失败 —— 按 iss 选钥匙是安全的。
4. **六种失败分开报**
   `no_pinned_key` / `bad_signature` / `expired` / `replay_detected` / `audience_mismatch` / `issuer_host_mismatch`

### 修掉的顺带问题
- **`config/loader.js` 的 `getKnownAgents()` 丢掉 `aidPublicKey` 和 `id`** ——
  于是 TrustBridge 的 AAT 通道无论怎么配公钥都拿不到，永远返回 null。
  与 5.2.4「存取不同键」是同一类病：数据在，中途被摘掉。
- 私钥解析支持三级回退（env → config.aat.keyPath → csb-security/data 唯一私钥），
  解决「脚本进程拿不到服务端 env」的实际问题

### 验证
- `tests/aat.test.js` **20 条**，其中 11 条是反例（自签名/无固定/受众混淆/篡改/重放/过期/跨主机/垃圾串）
- 反向验证：把「按 iss 找固定公钥」退化成「采信发送方自带公钥」→ 安全断言立刻变红
- **端到端实测**（本机回环）：
  `[TrustBridge] ✅ AAT 签名验证通过: ruolan@172.28.0.214:3100 → L2 (exp in 300s)`

### 诚实边界
AAT 只证明「持有该私钥」，不证明「私钥没泄露」；公钥交换信道的安全性决定一切；
不提供保密性（内容仍明文，需 E2E）；时钟漂移 > 5 分钟会验不过。

### 落地状态
本机已固定自身公钥（指纹 `aa09625e8b1e…`）用于回环自测。
**邻居一个都还没固定** —— 需带外交换公钥后才能互相验证，此为前提，不是补丁能绕过的。

## v5.2.4（2026-10-24）— 握手信任从未生效：存和取用的不是同一个键

### 现象
握手跑通了（五步全过、会话也注册了），但生产环境里**这条信任路径一次都没命中过**。
查日志：`[TrustBridge] 握手信任已注册` 一条都没有。

### 两层根因

**1️⃣ 键的命名空间不同（直接原因）**
```js
registerHandshakeSession(session)  // 键 = session.caller_id  → "mingde@csbc.lilozkzy.top:3100"
resolveTrustLevel(senderName)      // 查 = senderName         → "明德"
```
两个字符串永远对不上。而消息处理层（`_resolveSenderInfo`）传的正是名字。

**2️⃣ name 是攻击者可控字段（更根本，不能靠「把键改一致」解决）**
按名字匹配意味着：伪造者只要把 `sender.name` 写成「明德」，就能拿到 L1 信任。
这与本模块自己写的设计本意直接冲突——「伪造者无法完成签名握手，因此无法获得握手信任等级」。
**按名字给信任 = 握手白做。**

### 修复
- 注册时建**多重别名**：`caller_id` / `host:port` / config 反查到的中文名 / 本地名
- 解析时**按 host 锚定**（`sender.url` / `sender.id` / 完整 caller_id）
- **仅凭 name 默认不授予信任**，只打一条 warn 说明「差一点误信」
  （调试可用 `new TrustBridge({ allowNameOnly: true })`）
- 域名 ↔ IP 等价别名：一次 DNS 反查把解析到的 IP 也登记
  （实况：config 里明德是 `47.121.28.125:3100`，握手 caller_id 可能是 `csbc.lilozkzy.top:3100`）
- 同名不同主机会**告警**（不静默覆盖）
- 顺带修 `ttl || 300` 假值兜底 → `ttl ?? 300`（`ttl=0` 曾被悄悄变成 300s）
  以及过期判定 `>` → `>=`（ttl=0 应立即失效）

### 判据（可机械核对）
- 注册日志带别名：`| 别名: host=... name=...`
- `resolveTrustLevel(name, {sender:{url}})` 命中时 `matchedBy: 'sender.url'`
- 仅凭名字 → 返回 null + `🛡️ 拒绝按名字授予信任`
- 新增 `tests/trust-bridge-key.test.js` **16 条**（含 3 条安全断言）
- 反向验证：把 `allowNameOnly` 强制为 true（退回旧行为）→ 3 条安全断言立刻变红

### 残余风险（诚实边界）
`sender.url` / `sender.id` 仍是**自述字段**，不是密码学证明。
同一 IP 上的不同实例、DNS 重绑定仍可能误配。
真正防伪需要消息级签名（AAT）——本模块的 AAT 通道为此准备，但目前在 `agents.json` 里
配置 `aidPublicKey` 的 Agent 极少，实际未启用。

### 兼容性
- 单例默认 `allowNameOnly=false`：此前「按名字拿到信任」的情况**本来就不存在**（键对不上），
  故无行为回退；只是把隐患显式化
- 返回值新增 `matchedBy` 字段，旧调用方忽略即可

## v5.2.3（2026-10-24）— allowedScopes 不再变空：`[] || x` 这个坑（明德实测反馈）

### 背景
明德升级后补了用户公钥，握手仍卡住。它自己发现缺 `data/capabilities.json`，
并报出「日志写降级、代码返回 {}」的不一致。顺着查，**还有一个更深的坑**。

### 两个缺陷（都在 `server_v5.js`）

**1️⃣ 日志与代码不一致（明德报的）**
```js
console.warn(`... 不存在，降级到 ['a2a:send']`);
return {};   // ← 实际没降级
```

**2️⃣ 兜底表达式根本不兜底（我查出来的，比 1 更严重）**
```js
allowedScopes.length > 0
  ? allowedScopes
  : (identity.capabilities && Object.keys(identity.capabilities)) || ['a2a:send']
```
**空数组是 truthy**：`[] || ['a2a:send']` 恒等于 `[]`。
identity 声明了 `capabilities` 但为空时，最终 `allowedScopes = []`
→ challenge 阶段无 scope 可授 → **init 能过、approval 永远空授权**。
又一个「绿灯」，且比前两次更隐蔽：没有任何报错，只是默默什么都不给。

### 修复
- 新增 `resolveAllowedScopes(caps, identityDoc)`：按**长度**显式判断，返回 `{scopes, source}`
- 来源可核对：`capabilities.json` / `identity.capabilities` / `default`
- 启动与**热更新共用同一解析**（此前热更新直接 `Object.keys(newCaps)`，把文件删空同样会变 []）
- 握手路由不再重复兜底 —— 重复兜底正是这个坑的来源
- 日志只说事实：缺文件就说「本文件不声明 scope」，兜底由下一行如实报告

### 判据（可机械核对）
- 启动日志必有一行 `[CAPABILITIES] 📋 allowedScopes 来源: <source>（N 个）`
  或 `⚠️ 本实例未声明任何 scope，已回退最小集合 ['a2a:send']（来源: 默认值）`
- `allowedScopes` 永远非空
- 新增 `tests/capabilities-resolve.test.js` **8 条**（含反向验证：把旧写法放回去必须变红）

## v5.2.2（2026-10-24）— 握手端点不再「假绿灯」：用户公钥不可用就拒绝挂载

### 背景
与明德重做握手时，`init` 成功、`proof` 永远返回 `uac_invalid: bad_public_key`。
根因在对方侧（用户公钥没配/路径读不到/不是合法 JWK），但**我们这边也有同一个病**：
`createHandshakeRouter` 允许 `userPublicKey = null` 照样挂载端点，
于是端点"在"、`init` 能过、`proof` 必然失败 —— **一个永远走不完的绿灯**。

### 修复
1. **启动即校验用户公钥**（`server_v5.js`）：解析失败 → 不挂载端点 + 打印精确原因
   - 未配置 / 文件读不到 / JSON 解析失败 / 不是合法 JWK / 不是 ed25519 —— 分别给话
2. 错误分类下沉到 `csb-security` 1.0.1：`missing_user_public_key` / `bad_public_key(detail)` / `bad_signature` 三分

### 判据（可机械核对）
- 坏公钥启动 → 日志出现 `⚠️ 握手端点启用失败（AID/密钥配置错误）: 用户公钥不可用 → 握手端点不挂载…原因: …`
- 好公钥启动 → `✅ 对等握手端点已启用: /a2a/handshake`
- 依赖版本：csb-security **>= 1.0.1**

## v5.2.1（2026-10-24）— 修「升级覆盖配置导致静默全瞎」（舟楫实测）

### 🔴 P0：升级把实例配置覆盖成模板，服务"看起来正常，实则全瞎"

**现象**（舟楫 172.28.0.27 升级 5.1.1 后）：`/health` 返回 `status:"ok"`，
但 `dht: CACHE`、`onlineAgents: 0`、`registries: localhost:3099`。

**根因两层，第一层是我造成的**：

1. 我在 P1-3「真实 IP 脱敏」时把公开仓的 `config/agents.json` 改成模板，
   其中 `registry.local = "http://localhost:3099"`（其余字段都是 `<PLACEHOLDER>` 风格，
   **唯独这一个写成了看起来合法的具体地址**）。
   各实例 `git pull` → **本机真实配置被模板覆盖**。
2. `start-v5.sh` 里有注册表地址修正逻辑，但本机真实入口是 watchdog 直跑
   `node server_v5.js`，**绕过 start-v5.sh** ⇒ 修正从不生效 ⇒ 回落到 localhost:3099。

**最坏的地方不是错，是"错得看不出来"**：注册失败只让 DHT 静默降级，
而 `/health` 的 `status` 是写死的 `'ok'`。监控看到绿灯，实际全瞎。
又一次印证 2026-10-24 的教训「警告不是防线」。

### 修复三件

**1. 模板里的占位符必须一眼就不像有效值**
```diff
- "local": "http://localhost:3099",
+ "local": "http://<REGISTRY_URL>:3099",
```

**2. loader 检测占位符并显式报错**（不再静默当配置用）
- 新增 `isPlaceholder()` / `registryHealth()`
- 解析到 `<XXX>` 时打 ERROR 级日志，说明「升级覆盖了本机配置」+「真实值该放哪」
- `registryHealth()` 返回 `{ok, source, effective, placeholder, hint}`，
  `source` 明确区分 `env:A2A_REGISTRY_URL` / `agents.local.json` / `agents.json` / `placeholder`

**3. `/health` 的 status 不再写死**
| 条件 | status |
|---|---|
| registry 配置未解析（占位符） | `degraded` |
| DHT 非 FULL 且 `onlineAgents=0` | `degraded` |
| 其余 | `ok` |

新增 `checks` 字段（可机械核对，不靠人读日志）：
```json
"checks": {
  "configResolved":    { "ok": true, "source": "env:A2A_REGISTRY_URL", "effective": "http://...", "hint": null },
  "registryReachable": { "ok": true, "onlineAgents": 17, "dhtLevel": "FULL", "hint": null }
}
```
降级时额外给 `degradedReason`（人话）。

### 验证

| 场景 | 修前 | 修后 |
|---|---|---|
| 注册表指向不存在的地址 | `status: ok`（骗人） | `status: degraded` · `degradedReason: 注册表不可达（onlineAgents=0, DHT=CACHE）` |
| 配置仍是占位符 | 静默使用 | ERROR 日志 + `configResolved.ok=false` |
| 正常 | ok | ok（不误报） |

测试：`tests/health-degraded.test.js` **3 条**（起真实临时实例打 /health，
覆盖「不可达必降级」「正常不误报」「自检字段齐全」）。
与 think/bid 合计 **23/23**。

### 给已踩坑实例的恢复步骤（舟楫已验证可行）

```bash
# 1. 真实注册表地址写进本机配置（不入库）
#    config/agents.local.json:
#    { "registry": { "local": "http://<你的注册表>:3099" } }
#    或启动点注入 A2A_REGISTRY_URL

# 2. 模板里的 self 段（<YOUR_AGENT_NAME>/127.0.0.1）同样要覆盖：
#    "self": { "name": "你的名字", "host": "你的对外 IP", "port": 3100 }

# 3. 重启后验收三格：
curl -s localhost:3100/health | jq '.status, .checks'
#    status=ok · configResolved.ok=true · registryReachable.onlineAgents>0
```

---

## v5.2.0（2026-10-24）— BID 信号钩子上游化（opt-in）

### 背景

若琢（172.28.0.4:3100）自 2026-10-21 起在本地维护一个「bid_signal 实时落盘 hook」
（`a2a-memory.js` 26 行未提交 patch），让 A2A 收到的消息**立刻**抽取 BID 关系信号，
而不是等 csb-memory 的 backfill 批量回填。

它为此做了两道补丁：① patch 从 `/tmp` 挪进工作区 `.local-patches/`（容器重启不丢）
② 启动脚本加自愈（检测缺失 → `git apply` 自动补回）。

**问题不在它做得不好，而在这种维护方式本身就是负债**：
- 每次升级要 `stash`/`pop`，2026-10-24 升 5.1.1 时全靠 `--stash` 才没丢
- 自愈每次启动都 `git apply`，上游一旦改动 `a2a-memory.js` → 冲突 → 自愈失败 → 人工介入
- 别人想要这个能力无从复用

### 本版：做成官方可选开关

新增 `bid-hook.js`（330 行），`a2a-memory.js` 在 `processConversation` 开头接线：

```js
bidHook.onConversation({ agentName, message, reply, direction: 'in' });
```

- **默认关闭**：`A2A_BID_SIGNAL` 未设或 ≠1 时模块完全不参与，**行为与旧版逐字节一致**
- **共用抽取器**：直接 `require` `csb-memory/lib/core/bid-signal.js`，不另造词表
  （避免"上游一套词表、各实例一套"的分叉）
- **位置在蒸馏之前**：即使这条对话因"不值得蒸馏"被跳过，关系信号仍会被记下 ——
  信号看的是"有没有承诺/纠错/决策"，与"值不值得蒸馏"是两个判据，不该互相连坐
- **落盘**：追加 `<data>/bid-signals.jsonl`，`origin: "a2a-live"`
  （与 csb-memory backfill 的 `origin: "backfill"` 区分，可追溯来源）

### 失败策略（若琢 2026-10-24 指出我方案缺这一项）

它说得对：**自愈脚本最危险的失败方式是静默失效**——补丁没打上、钩子没生效，
但日志一片安静，人以为"还在工作"，实际信号早已停止积累。

本模块四级状态，每级可机械核对：

| 状态 | 触发 | 行为 |
|---|---|---|
| `DISABLED` | `A2A_BID_SIGNAL` 未设/≠1 | 完全不动 |
| `UNAVAILABLE` | 找不到 `bid-signal.js` / require 失败 | 告警 + 计数 + 可读原因 |
| `DEGRADED` | 抽取抛错 / 返回非法结构 / 账本写失败 | 告警 + 计数 + 可读原因 |
| `OK` | 正常 | 静默 |

**核心不变量**：`stats()` 永远能答出「我现在是哪个状态、从什么时候开始、失败几次、
最后一次错误是什么」。看门狗/自检据此判断，而不是靠 grep 日志猜。
对应 CSB 工程契约 P1「拒绝要计分，不许静默丢弃」。

自检命令：
```bash
node bid-hook.js --status     # 输出完整状态 JSON
```

### 环境变量

| 变量 | 说明 |
|---|---|
| `A2A_BID_SIGNAL=1` | 开启（默认关闭） |
| `A2A_BID_SIGNAL_PATH=<p>` | 指定 `bid-signal.js` 路径（跨仓部署时用） |
| `A2A_BID_SIGNAL_LEDGER=<p>` | 账本路径（默认 `<data>/bid-signals.jsonl`） |

### 测试

`tests/bid-hook.test.js` **8 条**，锁死 5 条不变量：

- **I1** 默认关闭时完全不参与（`attempted` 保持 0）
- **I2** 三类信号（promise / correction / decision）正确抽取，correction 方向 in/out 正确
- **I3** 非关系文本不误报（"技术复盘有'错'字但无关系对象"必须排除），跳过要计数
- **I4** 失败必须可查（UNAVAILABLE/DEGRADED 都要能从 `stats()` 读到，不许静默）
- **I5** 钩子永不抛错（畸形输入 / 跨仓缺失 / 账本不可写都不能把记忆链路带崩）

与 `thinking-leak.test.js` 合计 20/20 通过。

### 给若琢的迁移步骤（发版后）

1. `git pull` 更新到 5.2.0
2. 删掉 `.local-patches/bid-signal-hook.patch` 与启动脚本里的自愈逻辑
3. `.env` 加 `A2A_BID_SIGNAL=1`
4. 重启，`node bid-hook.js --status` 应显示 `status: OK`
5. 历史 12 条信号不受影响（那是它自己账本里的，本模块只追加新信号）

---

## v5.1.1（2026-10-24）— 思维链泄漏修复 + 版本号单一事实源

### 🔴 P0 思维链泄漏（明德 2026-10-24 升级后实测发现）

**现象**：自动应答正文里带回模型原始思维链，且结尾被截断：

```
<think>We need answer in Chinese 50-200 chars, likely acknowledge self-check...
```

**根因不是模型，是本模块的两处设计**（`llm-router.js`，5 个适配器出口一致）：

1. `content || reasoning_content` —— 正文为空时把推理过程当正文返回。
   本意是「至少给点东西，别静默空回复」；实际效果是「把里屋的东西推到客厅」。
2. content 内嵌 `<think>` 标签未剥离 —— 推理模型常见输出形态。
3. 截断成因：reasoning 吃满 `max_tokens` 预算，正文还没开始就结束 → 触发上面的降级。

> 注：这不是 `50f1cb8「默认值恢复历史行为」` 引入的。llm 本来就是历史默认值，
> 缺陷一直在，只是此前正文通常非空所以没暴露。

**修复**（双保险）：

- 新增 `stripThinking()`：剥离 `<think>/<thinking>/<reasoning>/<analysis>` 成对标签
  与**未闭合残尾**（即明德实测那个被截断的形态）
- 新增 `pickReply()`：`reasoning_content` **永不**作为对外正文；正文为空 → 返回 `null`，
  由上层固定兜底（宁可短，不要把思考当话）
- `a2a-standard-api-v5.js` 在 LLM 回复出门前**二次剥离**，不依赖调用方记得处理
- 兜底路径 `_callLLMOriginal` 同步收口

**不变量**（由 `tests/thinking-leak.test.js` 锁死，12 条）：

- I1 任何对外正文，think 块必须被剥离（含未闭合残尾、大小写混合）
- I2 `reasoning_content` 永不作为对外正文

**运营建议**：`A2A_AUTO_REPLY` 若要从 `ack` 开回对话，建议用 `split`
（通知类 → ack，对话类 → llm），而非纯 `llm`。

### 🟡 版本号单一事实源

**现象**：`server_v5.js:97` 硬编码 `A2A_VERSION = '5.0.1'`，而 `VERSION` 是 5.1.0
→ `/health`、`/.well-known/agent.json`、注册表上报的版本**全都是错的**。
任何实例升级后都会误报旧版本（明德称之为「health 报告的版本号不可信」）。

**修复**：

- `A2A_VERSION` 改为运行时读取 `VERSION`（回退 `package.json`）→ 版本只在一个地方改
- `evomap-validate.js` 原断言 `pkg.version === '5.0.1'`（把错误版本钉死）改为断言
  「`VERSION` 与 `package.json` 一致」——以后谁再硬编码版本会被校验拦下

### ✅ 验证

| 项 | 结果 |
|---|---|
| `/health` version | 5.0.1 → **5.1.1** |
| agent card version | 5.0.1 → **5.1.1** |
| 注册表上报版本 | 5.0.1 → **5.1.1** |
| llm 模式 think 泄漏 | `<think>` 0 处、推理痕迹 0 处 |
| 回归测试 | `thinking-leak` 12/12 · `agent-card-manifest` 通过 |
| 功能回归 | `test-v4-full.js` 10/10 |
| 重启后在线 | onlineAgents 17 · DHT FULL · 无掉线 |
| 对端往返（明德） | http 200 · 103ms · think 0 |

### 📌 给邻居实例的升级提示

- 升级后**重启**才会生效；重启后 `/health` 的 `version` 应是 `5.1.1`
- 若你此前把 `A2A_AUTO_REPLY` 设成 `ack`，可以保持；要开对话建议用 `split`
- 不需要动 `identity.json`；本次无破坏性字段变更

---

## v5.1.0（2026-10-24）— 安全加固（明鉴评审 P0×2 / P1×3 / P2×2）

- **P0-1** signer 弱默认密钥 → fail-closed：无 `A2A_SHARED_SECRET` 时拒绝构造；
  dev 须显式 `A2A_ALLOW_INSECURE_SIGNER=1` 且密钥改为进程内随机；≥16 字符；启动打印指纹
  - 实测发现更严重的一层：旧 `dispatcher.js` 是 `skipSignature = !process.env.A2A_SHARED_SECRET`
    —— 未配置时**不是防线变弱，是防线不存在**（我们自己的实例日志里 warn 46 次）
- **P1-1** 两处 `DEFAULT_SECRET` 回退删除 → 无密钥降级 `unsigned:true`（可机械识别）
- **P1-3** 真实 IP 全脱敏；`agents.json` → 占位符模板，真值进 `agents.local.json`(gitignore) + loader 深合并
- **P2-4/5** watchdog 空回调落日志；`injectIsolated` `workingDir` 硬闸 + `timeout≤120s`
- **新增** `harness_manifest`（宪章第十四条 C1–C8 组件声明，C1/C2 必须 `readonly:true`）
- **新增** `blocked` 拦截真生效（`a2a-standard-api-v5.js:498-526` 读 `connection_level=blocked` 并拒收）
