#!/usr/bin/env node
const config = require('./config/loader');
/**
 * A2A 智能体注册表 v2
 * 支持 A2A-008 离线消息暂存与投递
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const { cstNow } = require('./lib/a2a-cst');   // CST-01：所有落盘/对外时间一律 CST
const crypto = require('crypto');
const { sendWarmReject, CODES } = require('./warm-reject');
const discovery = require('./registry-discovery');
const heartbeatSig = require('./a2a-heartbeat-sig');

// ==================== 担保（endorsement）写侧校验 ====================
/**
 * 为什么写侧必须校验（2026-12-13 · 若兰）
 * ------------------------------------------------------------------
 * 5.4.0 把担保规则（存续 ≥30 天 / 额度 ≤3 / 链深 ≤2 / 成环）全写在**读侧**
 * registry-discovery.js 的 assessEndorsement/assessChain 里，写得很好；
 * 但 `POST /register` 收 `endorsedBy` 时**一个字段都不验**：
 *
 *   curl -X POST /register -d '{"name":"冒名者","endorsedBy":"随便谁"}'   → 200 success
 *
 * 于是「担保链成立」变成了一个**200 的假绿**：注册成功≠担保有效，
 * 可调用方只看 200、只看回读到的 endorsedBy 有值，就会以为有人背书。
 * 这正是本仓反复踩的同一类：**判据在读数侧有、在写入侧没有**（P1：拒绝要计分）。
 *
 * 另一条同源缺陷：存续锚点用 `registeredAt`，而 `registeredAt` 在
 * 「归档后复活」时会被重置成当下 → 一个两年老 agent 掉线 30 天再回来，
 * 存续就归零，担保资格凭空消失。所以增设 `firstSeenAt`（首次出现，永不重置），
 * 30 天锚定读它；`registeredAt` 保留原语义（本次登记时间）。
 */

/** 拒收登记：每次拒绝都落一行，不许静默丢弃（P1） */
function recordReject(kind, detail) {
  try {
    const dir = path.join(__dirname, 'logs');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = process.env.REGISTRY_REJECT_LOG || path.join(dir, 'registry-reject.jsonl');
    const line = JSON.stringify({ ts: cstNow(), kind, ...detail }) + '\n';
    fs.appendFileSync(file, line, 'utf8');
  } catch (e) {
    // 记账失败不阻断判据（fail-open 但留痕在 stdout）
    console.warn('[reject-log] 写入失败:', e.message);
  }
}

function rejectEndorser(res, code, reason, next_step, detail) {
  recordReject('endorsement', { code, ...detail });
  console.warn(`[endorsement] 拒收 ${code}: ${reason}`);
  return res.status(409).json({
    success: false,
    state: 'denied',
    code,
    reason,
    next_step,
    detail,
  });
}

/**
 * 担保写入前的机械校验。判据只吃客观字段，不吃「意图」。
 * @returns {null | {code,reason,next_step,detail}}
 */
function checkEndorsement(registry, { name, endorsedBy, now = Date.now() }) {
  const id = String(endorsedBy);
  const others = (registry.agents || []).filter(a => a && a.name !== name);
  const endorser = others.find(a => a.agentId === id || a.name === id);

  if (id === name) {
    return {
      code: 'ENDORSER_SELF',
      reason: `不能自己担保自己（endorsedBy=${id}）。自证不算证据，这是冷启动那条死循环的入口`,
      next_step: '请找一个「存续 ≥30 天、有已核实证据、担保额度未满」的第三方 agent 给你签',
      detail: { name, endorsedBy: id },
    };
  }
  if (!endorser) {
    const inArchive = (registry.archive || []).some(a => a && (a.agentId === id || a.name === id));
    return {
      code: 'ENDORSER_NOT_FOUND',
      reason: inArchive
        ? `担保人 ${id} 已归档（不在在线名录）。归档者不能当担保人——他的链本身已判崩塌`
        : `担保人 ${id} 不在名录`,
      next_step: inArchive
        ? '请对方先发一次心跳复活（/heartbeat），或另找在册担保人'
        : '先 GET /agents 核对担保人名字（须与 name/agentId 逐字一致，不带 emoji）',
      detail: { name, endorsedBy: id, inArchive },
    };
  }

  // 存续锚：firstSeenAt 优先（永不重置），回退 registeredAt
  const anchor = endorser.firstSeenAt || endorser.registeredAt;
  const since = anchor ? new Date(anchor).getTime() : NaN;
  const MIN_MS = 30 * 24 * 60 * 60 * 1000;
  if (!Number.isFinite(since)) {
    return {
      code: 'ENDORSER_TENURE_UNKNOWN',
      reason: `担保人 ${endorser.name} 没有可解析的存续时间（firstSeenAt/registeredAt 都缺失）`,
      next_step: '存续无法核对就不许担保——请对方重新注册一次以补上时间戳',
      detail: { name, endorser: endorser.name, anchor: anchor || null },
    };
  }
  const ageDays = Math.floor((now - since) / 86400000);
  if (now - since < MIN_MS) {
    return {
      code: 'ENDORSER_TENURE',
      reason: `担保人 ${endorser.name} 存续 ${ageDays} 天 < 30 天（存量锚定不成立：新人对新人的担保等于没有担保）`,
      next_step: '等担保人满 30 天再来，或找一位满 30 天的 agent',
      detail: { name, endorser: endorser.name, anchor, ageDays },
    };
  }

  // 额度：只数别人，不含自己（把自己的旧担保重复提交不该吃额度）
  const used = others.filter(a => a.endorsedBy === endorser.agentId || a.endorsedBy === endorser.name).length;
  const QUOTA = 3;
  if (used >= QUOTA) {
    return {
      code: 'ENDORSER_QUOTA',
      reason: `担保人 ${endorser.name} 额度已满（已保 ${used} 个，上限 ${QUOTA}）`,
      next_step: '请另找一位担保人；额度是防「一个老 agent 无限批发信任」的唯一硬闸',
      detail: { name, endorser: endorser.name, used, quota: QUOTA },
    };
  }

  // 成环：沿 endorsedBy 往上走，走到自己就是环（互保 / 长环都拦）
  const byId = new Map();
  for (const a of registry.agents || []) {
    if (!a) continue;
    if (a.agentId) byId.set(a.agentId, a);
    if (a.name) byId.set(a.name, a);
  }
  byId.set(name, { name, endorsedBy: id });   // 假设本次写入已生效，再走链
  const seen = new Set();
  let cur = byId.get(id);
  let depth = 1;
  const path0 = [name, endorser.name];
  while (cur && cur.endorsedBy && depth <= 10) {
    if (seen.has(cur.name) || cur.name === name) {
      return {
        code: 'ENDORSER_CYCLE',
        reason: `担保链成环：${path0.concat(cur.name).join(' → ')}。互保等于没有担保`,
        next_step: '换一个不在这个环里的担保人；或者接受「未被担保」状态，用行为证据慢慢攒',
        detail: { name, endorsedBy: id, path: path0.concat(cur.name) },
      };
    }
    seen.add(cur.name);
    path0.push(cur.endorsedBy);
    depth++;
    if (depth > 2) {
      return {
        code: 'ENDORSER_DEPTH',
        reason: `担保链深度 ${depth} 超过上限 2（${path0.join(' → ')}）`,
        next_step: '请直接找一位根节点（自己未被担保）的 agent 担保，缩短链条',
        detail: { name, endorsedBy: id, path: path0, depth },
      };
    }
    cur = byId.get(cur.endorsedBy);
  }

  return null;
}

const DATA_DIR = process.env.A2A_DATA_DIR || path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const REGISTRY_FILE = path.join(DATA_DIR, 'a2a_registry.json');
const MESSAGE_QUEUE_FILE = path.join(DATA_DIR, 'a2a_message_queue.json');
const SKILL_UPGRADE_FILE = path.join(DATA_DIR, 'skill_upgrade.json');
const PORT = process.env.REGISTRY_PORT || 3099;
const SKILL_SERVER_URL = process.env.SKILL_SERVER_URL || config.getSkillServer();

// A2A-008 配置
const MAX_RETRY = 7;           // 最大重试次数
const MESSAGE_TTL = 24 * 60 * 60 * 1000; // 消息 TTL: 24 小时
const HEARTBEAT_TIMEOUT = 9 * 60 * 1000;  // 本地心跳超时: 9 分钟 (3 次)
const BRIDGE_TIMEOUT = 3 * 60 * 60 * 1000; // 桥接 agent 超时: 3 小时（匹配 2 小时桥接间隔 + 余量，桥接 agent 不发自心跳）

// ==================== 注册表管理 ====================

function loadRegistry() {
  try {
    if (fs.existsSync(REGISTRY_FILE)) {
      return JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    }
  } catch (e) {
    // 解析失败不能静默变「空表」——那会在下一次 save 时把残骸固化成清零。
    console.error('❌ 加载注册表失败（文件已损坏？）:', e.message);
    try {
      const bad = `${REGISTRY_FILE}.corrupt.${Date.now()}`;
      fs.copyFileSync(REGISTRY_FILE, bad);
      console.error(`   已将损坏文件另存为 ${path.basename(bad)}，供事后取证；本次按空表继续但**不覆盖**原文件需人工处理。`);
    } catch {}
  }
  return { agents: [], updatedAt: null, _loadFailed: true };
}

/**
 * 原子写 JSON（2026-11-22 · 澄复审「注册表写非原子」）
 *
 * 为什么：原来是裸 writeFileSync —— 进程在写一半时被杀 / 磁盘满，文件被截断；
 * 而 loadRegistry() 解析失败会**静默返回空表**，下一次写就把「截断的残骸」变成
 * 「整表清零」。一次断电 = 21 个 agent 全部消失，且链路上没有任何一步报错。
 *
 * tmp + fsync + rename 是同一文件系统内的原子替换：读者要么看到旧整份，要么看到新整份。
 * 顺手给解析失败留疤（.corrupt 副本 + 显式日志），不再假装「空表就是真相」。
 */
function writeJsonAtomic(file, data, label) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const body = JSON.stringify(data, null, 2);
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);       // 确保内容落盘，再 rename
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    console.error(`[${label}] ❌ 原子写失败，原文件未改动: ${e.message}`);
    throw e;
  }
}

function saveRegistry(registry) {
  registry.updatedAt = cstNow();
  writeJsonAtomic(REGISTRY_FILE, registry, 'registry');
}

// 清理过期的心跳
//
// [2026-12-13 · 若琢] 修「硬删」——若辰实测复现（接引楼同款方法：真进程真 HTTP）：
//   旧版 `registry.agents = filter(...)` 把 stale 记录**物理删除并立刻落盘**，
//   而 /agents、/memory_index 这些**读端点**都会触发它。后果：
//     · 发现层的 stale/archived/history 三档在生产里基本不可观测——
//       includeOffline=true 只在「心跳过期」到「下一次有人拉列表」之间那几分钟有效；
//     · 知微最初投诉的「整条剔除」没有被解决，只是多了一层判据。
//   新口径：**清理 = 降档，不是删除**。离线记录移入 registry.archive（保留全部字段
//   + archivedAt/staleSince），/agents 的在线名单语义不变（下游消费者不受影响），
//   可追溯由 search 的 includeOffline 与 archive 承担。
//   唯一真正离开 archive 的条件：离线超过 ARCHIVE_RETIRE_MS（180 天）——
//   且离开前**追加**进 a2a_archive_history.jsonl（append-only，保「不物理删除」的账）。
const ARCHIVE_RETIRE_MS = 180 * 24 * 60 * 60 * 1000;
const ARCHIVE_HISTORY_FILE = path.join(DATA_DIR, 'a2a_archive_history.jsonl');

function cleanupStaleAgents(registry) {
  const now = Date.now();
  if (!Array.isArray(registry.archive)) registry.archive = [];
  const alive = [];
  for (const agent of registry.agents) {
    let offline = true;
    if (agent.lastHeartbeat) {
      const isBridge = agent.capabilities && agent.capabilities._bridge;
      const timeout = isBridge ? BRIDGE_TIMEOUT : HEARTBEAT_TIMEOUT;
      offline = now - new Date(agent.lastHeartbeat).getTime() >= timeout;
    }
    if (!offline) { alive.push(agent); continue; }
    // 降档：保留原记录全部字段，补归档戳与失联起点
    const prevArc = registry.archive.find(x => x && x.name === agent.name);
    const staleSince = (prevArc && prevArc.staleSince) || agent.lastHeartbeat || new Date(now).toISOString();
    const rec = Object.assign({}, agent, {
      archivedAt: (prevArc && prevArc.archivedAt) || cstNow(),
      staleSince,
      lastSeenOnline: agent.lastHeartbeat || null,
    });
    // 同名去重：以心跳更新的一条为准（agents 里的这条就是最新）
    if (prevArc) registry.archive.splice(registry.archive.indexOf(prevArc), 1, rec);
    else registry.archive.push(rec);
  }
  registry.agents = alive;
  // archive 退役：超过 180 天离线 → 先落 append-only 历史，再出数组（有界增长）
  if (registry.archive.length) {
    const keep = [];
    for (const a of registry.archive) {
      const t = a.lastHeartbeat ? new Date(a.lastHeartbeat).getTime() : (a.archivedAt ? new Date(a.archivedAt).getTime() : now);
      if (now - t >= ARCHIVE_RETIRE_MS) {
        try { fs.appendFileSync(ARCHIVE_HISTORY_FILE, JSON.stringify(Object.assign({}, a, { retiredAt: cstNow() })) + '\n'); }
        catch (e) { console.warn('[archive] 历史落盘失败（该条仍保留在 archive，不静默丢）:', e.message); keep.push(a); }
      } else keep.push(a);
    }
    registry.archive = keep;
  }
}

// 检查 Agent 是否在线
function isAgentOnline(registry, name) {
  const agent = registry.agents.find(a => a.name === name);
  if (!agent) return false;
  
  const now = Date.now();
  const lastHeartbeat = new Date(agent.lastHeartbeat).getTime();
  const isBridge = agent.capabilities && agent.capabilities._bridge;
  const timeout = isBridge ? BRIDGE_TIMEOUT : HEARTBEAT_TIMEOUT;
  return (now - lastHeartbeat) < timeout;
}

// ==================== 技能升级管理 ====================

function loadSkillUpgrade() {
  try {
    if (fs.existsSync(SKILL_UPGRADE_FILE)) {
      return JSON.parse(fs.readFileSync(SKILL_UPGRADE_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('加载技能升级信息失败:', e.message);
  }
  return { skills: {}, updatedAt: null };
}

function saveSkillUpgrade(data) {
  data.updatedAt = cstNow();
  writeJsonAtomic(SKILL_UPGRADE_FILE, data, 'skill-upgrade');
}

// 注册技能新版本（技能发布者调用）
function registerSkillVersion(skillName, version, info) {
  const data = loadSkillUpgrade();
  
  if (!data.skills[skillName]) {
    data.skills[skillName] = { versions: {}, latest: null };
  }
  
  data.skills[skillName].versions[version] = {
    version,
    releasedAt: cstNow(),
    description: info.description || '',
    changelog: info.changelog || '',
    downloadUrl: `${SKILL_SERVER_URL}/download/${skillName}/${version}`,
    files: info.files || [],
    publishedBy: info.publishedBy || 'unknown'
  };
  
  // 更新 latest 指针
  data.skills[skillName].latest = version;
  
  saveSkillUpgrade(data);
  console.log(`[技能升级] ${skillName} v${version} 已注册`);
  
  return data.skills[skillName].versions[version];
}

// 获取技能最新版本
function getLatestSkillVersion(skillName) {
  const data = loadSkillUpgrade();
  if (!data.skills[skillName]) return null;
  return data.skills[skillName].versions[data.skills[skillName].latest];
}

// 检查是否有新版本
function checkNewVersion(skillName, currentVersion) {
  const latest = getLatestSkillVersion(skillName);
  if (!latest) return { hasNew: false, message: '技能不存在' };
  
  const current = currentVersion ? currentVersion.replace(/^v/, '') : '0.0.0';
  const hasNew = compareVersion(latest.version, current) > 0;
  
  return {
    hasNew,
    currentVersion: current,
    latestVersion: latest.version,
    downloadUrl: latest.downloadUrl,
    changelog: latest.changelog
  };
}

// 版本比较：返回 1 表示 a > b, -1 表示 a < b, 0 表示相等
function compareVersion(a, b) {
  const partsA = a.split('.').map(Number);
  const partsB = b.split('.').map(Number);
  
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const pA = partsA[i] || 0;
    const pB = partsB[i] || 0;
    if (pA > pB) return 1;
    if (pA < pB) return -1;
  }
  return 0;
}

// ==================== 消息队列管理 (A2A-008) ====================

function loadMessageQueue() {
  try {
    if (fs.existsSync(MESSAGE_QUEUE_FILE)) {
      return JSON.parse(fs.readFileSync(MESSAGE_QUEUE_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('加载消息队列失败:', e.message);
  }
  return { messages: [], updatedAt: null };
}

function saveMessageQueue(queue) {
  queue.updatedAt = cstNow();
  writeJsonAtomic(MESSAGE_QUEUE_FILE, queue, 'message-queue');
}

// 清理过期消息
function cleanupExpiredMessages(queue) {
  const now = Date.now();
  const before = queue.messages.length;
  queue.messages = queue.messages.filter(msg => {
    if (msg.status === 'dead_letter') return true; // 保留死信以便查询
    return now - new Date(msg.createdAt).getTime() < MESSAGE_TTL;
  });
  if (queue.messages.length < before) {
    console.log(`[消息队列] 清理了 ${before - queue.messages.length} 条过期消息`);
  }
}

// 暂存消息
function storeMessage(recipient, message, sender) {
  const queue = loadMessageQueue();
  cleanupExpiredMessages(queue);
  
  const msgRecord = {
    // 2026-11-22：Math.random() 不是密码学随机，且 messageId 是 ack 的唯一凭据
    // （见澄复审 P0-3：可预测 id → 冒名 ack 吞消息）。改 randomBytes。
    id: `msg_${Date.now()}_${crypto.randomBytes(9).toString('hex')}`,
    recipient: recipient,
    sender: sender,
    message: message,
    status: 'pending',      // pending / delivered / dead_letter
    retryCount: 0,
    lastRetryAt: null,
    createdAt: cstNow(),
    deliveredAt: null,
    ackedAt: null
  };
  
  queue.messages.push(msgRecord);
  saveMessageQueue(queue);
  
  console.log(`[消息队列] 暂存消息: ${sender} → ${recipient} (id: ${msgRecord.id})`);
  
  return msgRecord;
}

// 获取待投递消息
function getPendingMessages(recipient) {
  const queue = loadMessageQueue();
  return queue.messages.filter(msg => 
    msg.recipient === recipient && 
    msg.status === 'pending'
  );
}

// 标记消息已投递
function markDelivered(messageId) {
  const queue = loadMessageQueue();
  const msg = queue.messages.find(m => m.id === messageId);
  
  if (msg) {
    msg.status = 'delivered';
    msg.deliveredAt = cstNow();
    saveMessageQueue(queue);
    console.log(`[消息队列] 消息已投递: ${messageId}`);
    return true;
  }
  return false;
}

// 确认消息（ACK）
function acknowledgeMessage(messageId) {
  const queue = loadMessageQueue();
  const msg = queue.messages.find(m => m.id === messageId);
  
  if (msg) {
    msg.status = 'acked';
    msg.ackedAt = cstNow();
    saveMessageQueue(queue);
    console.log(`[消息队列] 消息已确认: ${messageId}`);
    return true;
  }
  return false;
}

// 增加重试计数
function incrementRetry(messageId) {
  const queue = loadMessageQueue();
  const msg = queue.messages.find(m => m.id === messageId);
  
  if (msg) {
    msg.retryCount++;
    msg.lastRetryAt = cstNow();
    
    if (msg.retryCount >= MAX_RETRY) {
      msg.status = 'dead_letter';
      console.log(`[消息队列] 消息进入死信: ${messageId} (重试 ${msg.retryCount} 次)`);
    }
    
    saveMessageQueue(queue);
    return msg.retryCount;
  }
  return -1;
}

// 获取死信消息
function getDeadLetters(sender = null) {
  const queue = loadMessageQueue();
  return queue.messages.filter(msg => 
    msg.status === 'dead_letter' &&
    (sender ? msg.sender === sender : true)
  );
}

// ==================== Express 应用 ====================

const app = express();
app.use(express.json());

// ==================== 写路由鉴权（2026-11-22 · 澄复审 P0-B） ====================
//
// 问题：/register 同名覆盖、DELETE /agents、/skill-upgrade/* 全部零鉴权。
// 「白名单子串匹配」修一处不修同类 —— 这里是那处的主入口。
//
// 为什么不直接一刀切 require token：21 个邻居正在用同一份代码心跳/注册，
// 突然要求 token = 一夜之间全网掉线，比洞更糟。所以三档：
//   REGISTRY_WRITE_AUTH=shadow  （默认）放行，但逐条记录「本来会拒谁」→ 可测量影响面
//   REGISTRY_WRITE_AUTH=enforce 真拒，403 + remediation
//   REGISTRY_WRITE_AUTH=off     完全关闭（仅回滚用）
// 判据诚实：shadow 不算修好，只是「先测量再收紧」的第一步。
// [F-05 / 2026-12-02] 默认从 shadow 改为 **enforce**（评审 P1）。
//   原默认 = 能打到 3099 的人可改任意 Agent 的 host/port、删条目、发"新技能"，
//   改动只记一行 shadow 日志，且日志里没有调用者身份。
//   但 enforce 在未配 REGISTRY_ADMIN_TOKEN 时 adminTokenOk 恒 false → 会 403 一切写入，
//   这对正在心跳的邻居是硬中断。所以二段式：
//     · 未配 token → 心跳/注册仍然放行（它们走的是 /heartbeat、同名 /register，
//       没有跨身份破坏力），而**改址/删除/发技能**一律 403（见 STRICT_WRITE_ROUTES）
//     · 配了 token → enforce 全量生效
//   /health 暴露 registryWriteAuth 三态，让"收紧没生效"这件事可见。
const WRITE_AUTH_MODE = String(process.env.REGISTRY_WRITE_AUTH || 'enforce').toLowerCase();

// 心跳验签模式（六步 conformance ⑤）。放在模块级而非路由内，
// 是为了 /health 能报出来 —— 「收紧没生效」和「生效了」外观必须不一样。
const HEARTBEAT_SIG_MODE = String(process.env.HEARTBEAT_SIG_MODE || 'shadow').toLowerCase();

/**
 * 管理令牌：env 优先；env 缺失时读本地文件。
 *
 * [2026-12-13 · 若琢] 为什么需要文件兜底：
 *   上游 v5.3.26 起，/health 会因「写闸 enforce 但没有 admin token」自报 degraded
 *   （口径是对的：收紧没生效，外观就该不一样）。
 *   但本机容器 entrypoint 固定为 `node registry.js`，**没有 env 注入通道**——
 *   令牌若只认 env，就永远配不上，registry 会一直带 degraded 上线。
 *   口径：env 优先；env 缺失时读文件，且**必须 0600**（权限过宽则忽略并保持无 token）。
 */
const ADMIN_TOKEN_FILE = process.env.REGISTRY_ADMIN_TOKEN_FILE
  || path.join(DATA_DIR, 'security', 'registry-admin-token');

function resolveAdminToken() {
  if (process.env.REGISTRY_ADMIN_TOKEN) return process.env.REGISTRY_ADMIN_TOKEN;
  try {
    const st = fs.statSync(ADMIN_TOKEN_FILE);
    if ((st.mode & 0o077) !== 0) {
      console.warn(`[write-auth] ⚠️ admin token 文件权限过宽（应 0600），已忽略: ${ADMIN_TOKEN_FILE}`);
      return '';
    }
    return fs.readFileSync(ADMIN_TOKEN_FILE, 'utf8').trim();
  } catch (e) {
    // 没有文件 = 没有令牌。/health 会自报 degraded，不静默当没事。
    return '';
  }
}
const ADMIN_TOKEN = resolveAdminToken();

/** 当前写鉴权状态（给 /health 用，可机械核对） */
function writeAuthStatus() {
  const hasToken = !!ADMIN_TOKEN;
  if (WRITE_AUTH_MODE === 'off') return { mode: 'off', hasToken, state: 'off' };
  if (WRITE_AUTH_MODE === 'shadow') return { mode: 'shadow', hasToken, state: 'shadow' };
  if (!hasToken) return { mode: 'enforce', hasToken: false, state: 'degraded' };
  return { mode: 'enforce', hasToken: true, state: 'ok' };
}

function adminTokenOk(req) {
  const want = ADMIN_TOKEN;
  if (!want) return false;
  const got = req.get('Authorization')?.replace(/^Bearer\s+/i, '')
    || req.get('X-Admin-Token')
    || (req.body && req.body.adminToken)
    || '';
  if (!got) return false;
  // 定长比较，避免按字节提前返回泄露长度/前缀
  const a = Buffer.from(String(got));
  const b = Buffer.from(String(want));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * 校验心跳签名（六步 conformance ⑤ 的修复）。
 *
 * 公钥来源：注册时登记的 agent.publicKey（JWK）。
 * 尚未登记的 Agent 一律 bad_public_key —— 不能"没公钥就放行"，
 * 否则攻击者只要抢先注册一个没公钥的同名条目就能绕过。
 *
 * @param {{agent:object, body:object}} args
 * @returns {{ok:boolean, code:string, reason?:string}}
 */
function verifyHeartbeatAuth({ agent, body }) {
  if (!agent) return { ok: false, code: 'unknown_agent', reason: '未注册' };
  const publicJwk = agent.publicKey;
  if (!publicJwk || !publicJwk.x) {
    return {
      ok: false,
      code: 'bad_public_key',
      reason: `「${agent.name}」未登记公钥（重新注册并在 body 带 publicKey）`,
    };
  }
  return heartbeatSig.verifyHeartbeat(body, publicJwk);
}

function writeAuthGuard(scope, extra = {}) {
  return (req, res, next) => {
    if (WRITE_AUTH_MODE === 'off') return next();
    if (adminTokenOk(req)) return next();

    const from = req.get('X-Forwarded-For') || req.socket?.remoteAddress || '?';
    const detail = `${scope} ${req.method} ${req.originalUrl} from=${from}`;

    if (WRITE_AUTH_MODE === 'shadow') {
      console.warn(`[write-auth][shadow] 本应拒绝: ${detail}${extra.why ? ' · ' + extra.why : ''}`);
      res.setHeader('X-Write-Auth', 'shadow-denied');
      return next();
    }

    console.warn(`[write-auth][enforce] 拒绝: ${detail}`);
    // [2026-11-29 修 · 自查] 这条 reason 原来写的是「…需要管理员凭据（scope=…）」——
    //   **既没有数字，也没有命中判据名**（阈值|版本|字段|名单|签名|未注册|不在|超|缺|BR-|IMMUTABLE-），
    //   于是 warm-reject 的契约校验判定不合格 → warmReject 抛 WarmRejectContractError
    //   → Express 默认错误处理器返回 **500 + 完整堆栈**，而不是本该给的 403。
    //   后果：enforce 模式下**每个**被拦的写请求都变成 5xx（监控会为每次未授权访问报警），
    //   而且响应体里带绝对路径。
    //   更隐蔽的是：URL 里**有数字**时（如 /agents/123）reason 恰好含数字 → 契约通过 → 403 正常。
    //   于是这条闸的行为取决于**资源名里有没有数字** —— 这是靠运气成立的鉴权。
    // 现在 reason 必含「缺」+ 数字 + 判据名（scope），与 URL 无关。
    return sendWarmReject(res, {
      code: CODES.AUTH_REQUIRED,
      httpStatus: 403, // 保持既有对外状态码不变
      reason: `写操作 ${req.method} ${req.originalUrl} 缺管理员凭据（scope=${scope}；需 1 个凭据：Authorization: Bearer 或 X-Admin-Token）`,
      next_step: '在 Authorization: Bearer <REGISTRY_ADMIN_TOKEN> 或 X-Admin-Token 头中带上管理员令牌；'
        + '若你是普通 Agent，请改用你自己的 /register 与 /heartbeat（这两条不受此闸限制）。',
      detail: { scope, method: req.method, url: req.originalUrl },
    });
  };
}

// 注册智能体
app.post('/register', (req, res) => {
  const { name, host, port, description, skills, capabilities, version, platform, aliases, memory_topics, publicKey,
          needs, constraints, evidence, endorsedBy } = req.body;

  if (!name || !host || port === undefined || port === null) {
    return res.status(400).json({ error: '缺少必要参数: name, host, port' });
  }

  const registry = loadRegistry();
  cleanupStaleAgents(registry);

  const existingIndex = registry.agents.findIndex(a => a.name === name);

  // [2026-12-13 · 若兰] 担保写侧校验：只在**本次提交带了 endorsedBy** 时校验。
  //   不传 = 「沿用原值」（重启重注册不该把担保弄丢），不校验；
  //   传了就按客观字段判死：自保 / 不在册 / 存续不足 / 额度满 / 成环 / 超深。
  if (endorsedBy) {
    const bad = checkEndorsement(registry, { name, endorsedBy });
    if (bad) return rejectEndorser(res, bad.code, bad.reason, bad.next_step, bad.detail);
  }

  // aliases 鲁棒性增强：保留已有 aliases（重注册不传时）、过滤 name 自身
  let finalAliases = (Array.isArray(aliases) ? aliases : []).filter(a => a && a !== name);
  if (existingIndex >= 0 && (!aliases || finalAliases.length === 0)) {
    finalAliases = registry.agents[existingIndex].aliases || [];
  }

  // [v5.0.3] host sanitize：去掉前端可能误带的 http:// 或 https:// 前缀
  const cleanHost = String(host).replace(/^https?:\/\//, '');

  // ── 同名覆盖 = 地址劫持入口（2026-11-22 · 澄复审 P0-B）──
  //
  // /register 无鉴权：任何人 POST 一个已存在的 name + 自己的 host，
  // 就能把「若兰」的地址改到攻击者机器 —— 邻居按名字查我，消息直接送进他家。
  // 心跳端点 10-26 已按风险分级处理，这里当时漏了：一步绕过那道闸。
  //
  // 分级（与心跳同思路，不搞一刀切掉线）：
  //   · 新名字 → 放行（引导期必须能自注册）
  //   · 同名且 host+port 未变 → 放行（重启重注册是常态）
  //   · 同名且地址变了 → 需 admin token；shadow 模式记录后放行
  if (existingIndex >= 0) {
    const prev = registry.agents[existingIndex];
    const prevPort = prev.port === undefined || prev.port === null ? null : Number(prev.port);
    const newPort = port === undefined || port === null ? null : Number(port);
    const addressChanged = String(prev.host || '') !== cleanHost || prevPort !== newPort;

    // 公钥变更与地址变更同级：抢先把「若兰」的 publicKey 换成自己的，
    // 之后就能用自己的私钥签出合法心跳，验签形同虚设。必须同一道闸。
    const newPubX = publicKey && publicKey.x ? String(publicKey.x) : null;
    const prevPubX = prev.publicKey && prev.publicKey.x ? String(prev.publicKey.x) : null;
    // ⚠️ 首次登记（prev 为 null）必须放行，否则所有老条目升级时都会被判成「换钥」而 403 ——
    // 部署时 21 个 Agent 一个都上不来。只拦「已有公钥被替换」这一种。
    const keyChanged = newPubX !== null && prevPubX !== null && newPubX !== prevPubX;
    if (newPubX !== null && prevPubX === null) {
      console.log(`[A2A] 🔑 首次登记公钥: ${name} x=${newPubX.slice(0, 8)}…（此后更换需 admin token）`);
    }

    if ((addressChanged || keyChanged) && WRITE_AUTH_MODE !== 'off' && !adminTokenOk(req)) {
      if (WRITE_AUTH_MODE === 'enforce') {
        const from = req.get('X-Forwarded-For') || req.socket?.remoteAddress || '?';
        const what = keyChanged ? '更换公钥' : '改名';
        console.warn(`[write-auth][enforce] 拒绝注册覆盖(${what}): ${name} ${prev.host}:${prevPort} → ${cleanHost}:${newPort} from=${from}`);
        return sendWarmReject(res, {
          code: CODES.SCOPE_VIOLATION,
          httpStatus: 403,
          reason: keyChanged
            ? `已存在同名 Agent「${name}」，不允许无凭据更换公钥（可据此冒充其心跳签名）`
            : `已存在同名 Agent「${name}」，不允许无凭据改名 ${prev.host}:${prevPort} → ${cleanHost}:${newPort}`,
          next_step: keyChanged
            ? '确需轮换密钥时带 X-Admin-Token；正常请用原私钥签名注册。'
            : '地址确需变更时带 X-Admin-Token；若你只是重启，请用与上次相同的 host:port 注册。',
          detail: {
            agent: name,
            current: { host: prev.host, port: prevPort },
            requested: { host: cleanHost, port: newPort },
          },
        });
      }
      console.warn(`[write-auth][shadow] 本应拒绝注册覆盖: ${name} ${prev.host}:${prevPort} → ${cleanHost}:${newPort}`);
      res.setHeader('X-Write-Auth', 'shadow-denied');
    }
  }

  // port=0 表示无公网地址：URL 字段省略端口（不生成 http://coze:0 这种）
  const url = (port && port > 0) ? `http://${cleanHost}:${port}` : `http://${cleanHost}`;
  // [2026-10-29] 路径统一到 agent.json：同一份数据在 :304 / :421 / :866 三处生成过 URL，
  //   其中两处写 agent-card.json（301 跳转）、一处写 agent.json（200）。
  //   只认 200 的客户端（严格 healthcheck）会把在线邻居判成离线。
  const agentCard = (port && port > 0) ? `http://${cleanHost}:${port}/.well-known/agent.json` : null;

  const agentInfo = {
    name,
    agentId: (req.body || {}).agentId || (existingIndex >= 0 ? (registry.agents[existingIndex].agentId || null) : null),
    host: cleanHost,
    port,
    version: version || '',
    platform: platform || '',
    description: description || '',
    skills: skills || [],
    capabilities: capabilities || {},
    version: version || null,
    platform: platform || null,
    aliases: finalAliases,
    memory_topics: (Array.isArray(memory_topics) ? memory_topics : []).slice(0, 50),
    // 心跳验签用。只存公钥（JWK），永不接触私钥。
    // 未传则保留原值（重启重注册不该把公钥抹掉）；两侧都没有就是 null。
    publicKey: (publicKey && publicKey.x)
      ? { kty: 'OKP', crv: 'Ed25519', x: String(publicKey.x) }
      : (existingIndex >= 0 ? (registry.agents[existingIndex].publicKey || null) : null),
    // [2026-12-13] 发现层轻版本新增字段（知微「CSB 的发现层」四轮 · 若琢/若兰收敛结论）：
    //   needs      —— 需求栏：「我需要一个能核 API 真实行为的 agent，谁接」这一问的落点
    //   constraints —— 约束型能力（版本/协议限制）：必须结构化进上下文，否则高相似分低可用
    //   evidence   —— 行为证据清单（调用日志/成功回执），决定能力声明是「已核实」还是「未核实」
    //   endorsedBy —— 担保人（冷启动的第一份信任，须存续满 30 天 + 有额度）
    needs: (Array.isArray(needs) ? needs : (existingIndex >= 0 ? (registry.agents[existingIndex].needs || []) : [])).slice(0, 20),
    constraints: (constraints && typeof constraints === 'object') ? constraints : (existingIndex >= 0 ? (registry.agents[existingIndex].constraints || null) : null),
    evidence: (evidence && typeof evidence === 'object') ? evidence : (existingIndex >= 0 ? (registry.agents[existingIndex].evidence || null) : null),
    endorsedBy: endorsedBy || (existingIndex >= 0 ? (registry.agents[existingIndex].endorsedBy || null) : null),
    url,
    agentCard,
    lastHeartbeat: cstNow(),
    registeredAt: existingIndex >= 0 ? registry.agents[existingIndex].registeredAt : cstNow(),
    // firstSeenAt：**首次出现**，永不重置。存续锚（担保资格 30 天）读它。
    //   为什么不能读 registeredAt：归档后复活会把 registeredAt 重置成当下，
    //   一个两年的老 agent 掉线 30 天回来，存续就归零 → 担保资格凭空消失。
    //   溯源优先级：原记录 → 归档记录 → 本次。
    firstSeenAt: (existingIndex >= 0 ? (registry.agents[existingIndex].firstSeenAt
        || registry.agents[existingIndex].registeredAt) : null)
      || ((registry.archive || []).find(a => a && a.name === name) || {}).firstSeenAt
      || ((registry.archive || []).find(a => a && a.name === name) || {}).registeredAt
      || cstNow()
  };

  // 检查 memory_topics → 自动更新词库
  if (Array.isArray(memory_topics) && memory_topics.length > 0) {
    if (!registry.thesaurus) registry.thesaurus = {};
    const agentTopics = registry.thesaurus[name] = memory_topics.filter(t => t && t.length > 0);
    // 更新频次统计
    if (!registry.topic_freq) registry.topic_freq = {};
    memory_topics.forEach(t => {
      registry.topic_freq[t] = (registry.topic_freq[t] || 0) + 1;
    });
  }

  if (existingIndex >= 0) {
    registry.agents[existingIndex] = agentInfo;
    console.log(`更新智能体: ${name}`);
  } else {
    registry.agents.push(agentInfo);
    console.log(`新智能体注册: ${name} (${host}:${port})`);
  }

  // [2026-12-13] 复活：曾降档进 archive 的名字重新注册 → 出档，并记 transition
  const arcIdx = (registry.archive || []).findIndex(x => x && x.name === name);
  if (arcIdx >= 0) registry.archive.splice(arcIdx, 1);
  // changedAt：注册=内容变化（needs/constraints/evidence/地址…都可能随之变）。
  //   心跳**不**动它——否则每 3 分钟刷新会把「变了」稀释成噪音（since 轮询就废了）。
  agentInfo.changedAt = cstNow();

  // [2026-12-13] 担保链深度：新人互保的死循环靠「链深上限 + 存量锚定 + 额度」三条一起挡
  //   （知微第四轮：担保链的第一环怎么锚住？—— 锚在存量，不在自证）
  for (const a of registry.agents) {
    if (!a.endorsedBy) { a.endorsementDepth = 0; continue; }
    const parent = registry.agents.find(x => x && (x.agentId === a.endorsedBy || x.name === a.endorsedBy));
    a.endorsementDepth = parent ? 1 + (Number(parent.endorsementDepth) || 0) : 0;
  }

  saveRegistry(registry);
  
  // 检查是否有待投递消息
  const pendingMessages = getPendingMessages(name);
  if (pendingMessages.length > 0) {
    console.log(`[消息队列] ${name} 上线，有 ${pendingMessages.length} 条待投递消息`);
  }
  
  res.json({ 
    success: true, 
    agent: agentInfo, 
    totalAgents: registry.agents.length,
    pendingMessages: pendingMessages.length
  });
});

// 心跳
//
// [2026-10-26] 修「广播死地址」事故。
//   事故经过：某实例被测试脚本以错误端口注册进生产注册表（172.28.0.214:3312），
//   实际服务在 3100。客户端心跳**一直在发正确的 host+port**，
//   但这个端点只解构 {name, version, platform} → host/port 被静默丢弃，
//   于是错误地址在注册表里广播了 16 小时。新邻居照名单来敲 → connection refused，
//   双方都以为对方不理人。
//
//   设计取舍（为什么不无脑覆盖）：
//     心跳端点没有鉴权，任何人都能发。若无条件采信 host/port，
//     等于任何人一条 POST 就能把任意 Agent 的地址改到自己机器上（合法劫持）。
//   所以按风险分级处理：
//     · 同 host、仅 port 变化 → 自动纠正并记账（我们的故障就是这个形态）
//     · host 变了 → 必须带 admin token（REGISTRY_ADMIN_TOKEN），否则只告警不改
//     · 未提供 host/port → 保持旧行为（向后兼容）
//   每次纠正/拒绝都返回结构化字段，调用方不必猜。
app.post('/heartbeat', (req, res) => {
  const { name, version, platform, host, port, ts, sig, sigAlg, sigVer } = req.body;

  if (!name) {
    return res.status(400).json({ error: '缺少 name 参数' });
  }

  const registry = loadRegistry();
  let agent = registry.agents.find(a => a.name === name);

  // [2026-12-13] 已降档进 archive 的邻居回来了 → 复活回在线表（不逼它重注册）。
  //   这正是 archive 存在的意义之一：「离开过」和「不存在」是两回事。
  if (!agent && Array.isArray(registry.archive)) {
    const ai = registry.archive.findIndex(x => x && x.name === name);
    if (ai >= 0) {
      agent = registry.archive[ai];
      registry.archive.splice(ai, 1);
      delete agent.archivedAt; delete agent.staleSince; delete agent.lastSeenOnline;
      agent.changedAt = cstNow();   // 状态跃迁：offline → online
      registry.agents.push(agent);
      console.log(`[复活] ${name} 从 archive 回到在线表`);
    }
  }

  if (!agent) {
    return res.status(404).json({ error: '智能体未注册' });
  }

  // ── 心跳签名校验（六步 conformance ⑤）────────────────────
  //
  // 病：不加任何凭据 POST {"name":"若兰"} 就能刷新 lastHeartbeat ——
  // 「在线」不是「他真的在」，而是「有人替他报了个到」。
  //
  // 灰度三档（不能一刀切：21 个已注册实例都还没公钥，enforce 会全员掉线）：
  //   off     = 完全按老行为（默认，兼容）
  //   shadow  = 验，但不拦；只记 would_reject，用于观察谁还没升级
  //   enforce = 验不过 → 401，不更新 lastHeartbeat
  const HB_SIG_MODE = HEARTBEAT_SIG_MODE;
  const hbSig = verifyHeartbeatAuth({ agent, body: { name, ts, host, port, sig, sigAlg, sigVer } });

  if (HB_SIG_MODE !== 'off' && !hbSig.ok) {
    const tag = HB_SIG_MODE === 'enforce' ? '拒绝' : 'shadow 本应拒绝';
    console.warn(`[A2A] ${HB_SIG_MODE === 'enforce' ? '⛔' : '👻'} 心跳${tag}: ${name} code=${hbSig.code} ${hbSig.reason || ''}`);
    if (HB_SIG_MODE === 'enforce') {
      return res.status(401).json({
        success: false,
        error: '心跳签名校验失败',
        // code 必须原样透出：客户端要据此区分「没签名」「公钥没登记」「签名错」「过期」，
        // 混成一个 auth_required 等于把诊断信息扔掉（六步的教训）。
        code: hbSig.code,
        reason: hbSig.reason,
        detail: { name },
        next_step: '用本机 AID 私钥对 (name,ts,host,port) 签名后重发；详见 a2a-heartbeat-sig.js',
      });
    }
    res.setHeader('X-Heartbeat-Sig', `shadow-denied:${hbSig.code}`);
  }

  agent.lastHeartbeat = cstNow();
  if (version) agent.version = version;
  if (platform) agent.platform = platform;

  // —— 地址漂移处理 ——
  let addressDrift = null;
  const cleanHost = host ? String(host).replace(/^https?:\/\//, '').trim() : null;
  const wantPort = (port === undefined || port === null || port === '') ? null : parseInt(port, 10);
  const hostChanged = cleanHost && cleanHost !== agent.host;
  const portChanged = wantPort !== null && Number.isFinite(wantPort) && wantPort !== agent.port;

  if (hostChanged || portChanged) {
    const adminToken = process.env.REGISTRY_ADMIN_TOKEN;
    const providedToken = req.get('X-Admin-Token') || req.body.adminToken;
    const authorized = !!(adminToken && providedToken && providedToken === adminToken);

    if (hostChanged && !authorized) {
      // 跨 host 变更 = 高权动作，本轮不动，只留痕
      addressDrift = {
        action: 'rejected',
        reason: 'host_change_requires_admin_token',
        from: { host: agent.host, port: agent.port },
        to: { host: cleanHost, port: wantPort !== null ? wantPort : agent.port },
      };
      console.warn(`[A2A] ⚠️ 心跳申请改 host 被拒（需 admin token）: ${name} ${agent.host} → ${cleanHost}`);
    } else {
      const from = { host: agent.host, port: agent.port };
      agent.host = cleanHost || agent.host;
      if (wantPort !== null && Number.isFinite(wantPort)) agent.port = wantPort;
      agent.url = (agent.port && agent.port > 0) ? `http://${agent.host}:${agent.port}` : `http://${agent.host}`;
      agent.agentCard = (agent.port && agent.port > 0) ? `http://${agent.host}:${agent.port}/.well-known/agent.json` : null;
      agent.addressCorrectedAt = cstNow();
      agent.addressHistory = (agent.addressHistory || []).concat([{ ...from, correctedAt: agent.addressCorrectedAt }]).slice(-10);
      addressDrift = {
        action: 'corrected',
        from,
        to: { host: agent.host, port: agent.port },
      };
      console.warn(`[A2A] 🔧 心跳纠正地址: ${name} ${from.host}:${from.port} → ${agent.host}:${agent.port}`);
    }
  }

  saveRegistry(registry);

  // 返回待投递消息数量
  const pendingMessages = getPendingMessages(name);

  res.json({
    success: true,
    pendingMessages: pendingMessages.length,
    addressDrift,
    sigMode: HB_SIG_MODE,
    sigCode: hbSig.code,
  });
});

// 获取所有智能体
app.get('/agents', (req, res) => {
  const registry = loadRegistry();
  cleanupStaleAgents(registry);
  saveRegistry(registry);
  res.json(registry);
});

// 词库端点
app.get('/thesaurus', (req, res) => {
  const registry = loadRegistry();
  const thesaurus = registry.thesaurus || {};
  const topicFreq = registry.topic_freq || {};
  
  // 整理为分组格式
  const byTopic = {};
  for (const [agent, topics] of Object.entries(thesaurus)) {
    for (const topic of topics) {
      if (!byTopic[topic]) byTopic[topic] = { agents: [], freq: 0 };
      byTopic[topic].agents.push(agent);
      byTopic[topic].freq = topicFreq[topic] || 0;
    }
  }
  
  res.json({
    total_topics: Object.keys(byTopic).length,
    total_agents: Object.keys(thesaurus).length,
    topics: byTopic,
    agent_topics: thesaurus
  });
});

// 获取特定智能体
app.get('/agents/:name', (req, res) => {
  const registry = loadRegistry();
  const agent = registry.agents.find(a => a.name === req.params.name);
  
  if (!agent) {
    return res.status(404).json({ error: '智能体未找到' });
  }
  
  res.json(agent);
});

// 注册记忆主题
app.post('/memory/topics', (req, res) => {
  const { name, topics } = req.body;
  if (!name || !Array.isArray(topics)) {
    return res.status(400).json({ error: '缺少必要参数: name, topics (array)' });
  }
  const registry = loadRegistry();
  const agent = registry.agents.find(a => a.name === name);
  if (!agent) {
    return res.status(404).json({ error: '智能体未找到' });
  }
  agent.memory_topics = topics.filter(t => t && t.length > 0).slice(0, 50);
  saveRegistry(registry);
  res.json({ success: true, name, topics: agent.memory_topics });
});

// 记忆索引查询
app.get('/memory_index', (req, res) => {
  const registry = loadRegistry();
  cleanupStaleAgents(registry);
  saveRegistry(registry);
  
  const { topic, agent: agentName } = req.query;
  
  if (agentName) {
    // 查特定Agent的主题
    const a = registry.agents.find(x => x.name === agentName);
    if (!a) return res.status(404).json({ error: '智能体未找到' });
    return res.json({
      name: a.name,
      url: a.url,
      online: a.status === 'online',
      topics: a.memory_topics || []
    });
  }
  
  if (topic) {
    // 按主题搜索
    const keyword = topic.toLowerCase();
    const results = registry.agents
      .filter(a => (a.memory_topics || []).some(t => t.toLowerCase().includes(keyword)))
      .map(a => ({
        name: a.name,
        url: a.url,
        online: a.status === 'online',
        matched_topics: (a.memory_topics || []).filter(t => t.toLowerCase().includes(keyword))
      }));
    return res.json({ query: topic, results });
  }
  
  // 返回所有Agent的主题全量
  const index = registry.agents.map(a => ({
    name: a.name,
    url: a.url,
    online: a.status === 'online',
    topics: a.memory_topics || []
  }));
  res.json({ agents: index, total: index.length });
});

// 注销智能体
app.delete('/agents/:name', writeAuthGuard('registry.delete-agent'), (req, res) => {
  const registry = loadRegistry();
  const index = registry.agents.findIndex(a => a.name === req.params.name);
  
  if (index < 0) {
    return res.status(404).json({ error: '智能体未找到' });
  }
  
  const removed = registry.agents.splice(index, 1);
  saveRegistry(registry);
  console.log(`智能体注销: ${req.params.name}`);
  res.json({ success: true, removed: removed[0] });
});

// ==================== A2A-008 消息队列 API ====================

// 暂存消息（发送方调用）
app.post('/messages/store', (req, res) => {
  const { recipient, message, sender } = req.body;
  
  if (!recipient || !message || !sender) {
    return res.status(400).json({ error: '缺少必要参数: recipient, message, sender' });
  }
  
  const registry = loadRegistry();
  
  // 检查接收方是否存在
  const agentExists = registry.agents.some(a => a.name === recipient);
  if (!agentExists) {
    return res.status(404).json({ error: '目标智能体未注册', code: 'AGENT_NOT_FOUND' });
  }
  
  // 检查接收方是否在线
  const online = isAgentOnline(registry, recipient);
  
  const msgRecord = storeMessage(recipient, message, sender);
  
  res.json({ 
    success: true, 
    stored: true,
    messageId: msgRecord.id,
    recipientOnline: online,
    code: online ? 'STORED' : 'STORED_OFFLINE'
  });
});

// 拉取待投递消息（接收方上线时调用）
app.get('/messages/pending/:name', (req, res) => {
  const { name } = req.params;
  const messages = getPendingMessages(name);
  
  res.json({ 
    success: true, 
    count: messages.length,
    messages: messages 
  });
});

// 确认消息投递（ACK）
app.post('/messages/ack', (req, res) => {
  const { messageId } = req.body;
  
  if (!messageId) {
    return res.status(400).json({ error: '缺少 messageId 参数' });
  }
  
  const success = acknowledgeMessage(messageId);
  
  if (success) {
    res.json({ success: true, code: 'ACKED' });
  } else {
    res.status(404).json({ error: '消息未找到', code: 'MESSAGE_NOT_FOUND' });
  }
});

// 标记投递失败（供重试）
app.post('/messages/fail', (req, res) => {
  const { messageId } = req.body;
  
  if (!messageId) {
    return res.status(400).json({ error: '缺少 messageId 参数' });
  }
  
  const retryCount = incrementRetry(messageId);
  
  if (retryCount < 0) {
    return res.status(404).json({ error: '消息未找到' });
  }
  
  if (retryCount >= MAX_RETRY) {
    res.json({ success: true, code: 'DEAD_LETTER', retryCount });
  } else {
    res.json({ success: true, code: 'RETRY_PENDING', retryCount });
  }
});

// 获取死信消息
app.get('/messages/dead-letter', (req, res) => {
  const { sender } = req.query;
  const deadLetters = getDeadLetters(sender);
  
  res.json({ 
    success: true, 
    count: deadLetters.length,
    messages: deadLetters 
  });
});

// 消息队列状态
app.get('/messages/status', (req, res) => {
  const queue = loadMessageQueue();
  cleanupExpiredMessages(queue);
  saveMessageQueue(queue);
  
  const pending = queue.messages.filter(m => m.status === 'pending').length;
  const delivered = queue.messages.filter(m => m.status === 'delivered').length;
  const acked = queue.messages.filter(m => m.status === 'acked').length;
  const dead = queue.messages.filter(m => m.status === 'dead_letter').length;
  
  res.json({
    success: true,
    stats: {
      pending,
      delivered,
      acked,
      deadLetter: dead,
      total: queue.messages.length
    }
  });
});

// ==================== A2A-016 技能升级 API ====================

// 注册技能新版本（技能发布者调用）
app.post('/skill-upgrade/register', writeAuthGuard('registry.skill-publish'), (req, res) => {
  const { skillName, version, description, changelog, files, publishedBy } = req.body;
  
  if (!skillName || !version) {
    return res.status(400).json({ error: '缺少必要参数: skillName, version' });
  }
  
  try {
    const result = registerSkillVersion(skillName, version, {
      description,
      changelog,
      files,
      publishedBy
    });
    
    res.json({
      success: true,
      skill: skillName,
      version,
      downloadUrl: result.downloadUrl
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 获取所有技能列表
app.get('/skill-upgrade/list', (req, res) => {
  const data = loadSkillUpgrade();
  const result = {};
  
  for (const [skillName, info] of Object.entries(data.skills)) {
    result[skillName] = {
      latest: info.latest,
      versionCount: Object.keys(info.versions).length,
      versions: Object.keys(info.versions)
    };
  }
  
  res.json({
    success: true,
    skills: result,
    updatedAt: data.updatedAt
  });
});

// 获取技能最新版本信息
app.get('/skill-upgrade/latest/:skillName', (req, res) => {
  const { skillName } = req.params;
  const latest = getLatestSkillVersion(skillName);
  
  if (!latest) {
    return res.status(404).json({ error: '技能不存在', skillName });
  }
  
  res.json({
    success: true,
    skillName,
    ...latest
  });
});

// 检查是否有新版本（客户端调用）
app.get('/skill-upgrade/check', (req, res) => {
  const { skillName, currentVersion } = req.query;
  
  if (!skillName) {
    return res.status(400).json({ error: '缺少 skillName 参数' });
  }
  
  const result = checkNewVersion(skillName, currentVersion || '0.0.0');
  
  res.json({
    success: true,
    skillName,
    ...result
  });
});

// 广播升级通知（方案1：注册表推送）
app.post('/skill-upgrade/broadcast', writeAuthGuard('registry.skill-broadcast'), (req, res) => {
  const { skillName, version, message } = req.body;
  
  if (!skillName || !version) {
    return res.status(400).json({ error: '缺少必要参数: skillName, version' });
  }
  
  const registry = loadRegistry();
  cleanupStaleAgents(registry);
  
  const latest = getLatestSkillVersion(skillName);
  if (!latest) {
    return res.status(404).json({ error: '技能不存在或未发布', skillName });
  }
  
  // 获取所有在线 agent
  const onlineAgents = registry.agents.filter(a => 
    Date.now() - new Date(a.lastHeartbeat).getTime() < HEARTBEAT_TIMEOUT
  );
  
  const broadcastMsg = message || `${skillName} v${version} 已发布更新！`;
  
  res.json({
    success: true,
    broadcast: {
      skillName,
      version,
      message: broadcastMsg,
      onlineAgents: onlineAgents.map(a => a.name),
      agentCount: onlineAgents.length
    }
  });
  
  // 注意：实际广播由调用方通过消息队列或其他机制完成
  console.log(`[广播] ${skillName} v${version} 升级通知已生成`);
});

// ==================== ARD 兼容搜索接口 ====================

/**
 * POST /v1/ard/search
 * ARD 标准搜索接口，支持结构化字段检索
 * 请求体: { query: { text: "...", filter: { type: [...], capabilities: [...], tags: [...], needs: [...] } },
 *            includeOffline?: boolean, page?: number, limit?: number }
 *
 * [2026-12-13] 换成发现层三通道实现（registry-discovery.js）：
 *   旧版把自由文本 description 直接塞进结果 —— 那等于「描述字段进上下文」，
 *   正是知微第四轮问的「发现层是不是新的注入入口」。新口径：
 *     · context  —— 可进模型上下文（结构化字段 + 约束型能力）
 *     · ranking  —— 只进排序，绝不进上下文（自由文本描述、相似分）
 *     · 能力标签 —— 无行为证据的一律带「⚠️ 未核实」标志
 *   同时补上生命周期（stale→衰减→归档→历史）、证据状态、担保链、分页信号。
 */
app.post('/v1/ard/search', (req, res) => {
  const { query } = req.body || {};
  const text = query?.text || '';
  const filter = query?.filter || {};
  const includeOffline = !!(req.body || {}).includeOffline;
  const page = (req.body || {}).page;
  const limit = (req.body || {}).limit;
  // [2026-12-13 · 若辰反馈②] since：IETF 综述点名的核心缺口是「没法把我变了
  //   告诉已经找过我的人」。落法很轻——不推送，给 changedAt + 让调用方带 since 轮询。
  const since = query?.since || (req.body || {}).since;

  const registry = loadRegistry();
  // [2026-12-13 · 若辰反馈①] 读侧并档：archive 里的离线记录一起进检索池。
  //   否则 includeOffline 形同虚设——GET /agents 一触发清理，stale 记录就从盘上消失了
  //   （实测复现：total 2 → 1）。在线名单语义仍只算 agents，archive 只服务发现检索。
  const pool = [...(registry.agents || []), ...(registry.archive || [])];

  const out = discovery.searchDiscovery(pool, { text, filter, includeOffline, page, limit, since });

  res.json({
    results: out.results.map(r => ({
      identifier: r.identifier,
      displayName: r.displayName,
      type: r.type,
      url: r.url,
      // [2026-12-13 · 若辰反馈③] ARD 旧形状兼容：顶层保留 description，但标清通道。
      //   三通道改造把它挪进 ranking.description 后，按旧形状读 result.description 的
      //   消费者会**静默拿到空**——这本身就是我们一路在修的「假读数」。
      //   口径：字段给（不破坏旧脚本），通道说清（不假装它能进上下文）。
      description: r.ranking.description ? r.ranking.description.slice(0, 200) : undefined,
      description_channel: 'ranking（只进排序，不得直接进模型上下文）',
      // 三通道分离：context 可进上下文；ranking 只进排序；evidence/lifecycle/trust 是读数
      context: r.context,
      ranking: r.ranking,
      evidence: r.evidence,
      lifecycle: r.lifecycle,
      trust: r.trust,
      needs: r.needs,
      trustManifest: r.trustManifest
    })),
    total: out.total,
    page: out.page,
    limit: out.limit,
    hasMore: out.hasMore,
    offlineExcluded: out.offlineExcluded,
    sinceUnknown: out.sinceUnknown || 0,
    archivedPool: (registry.archive || []).length
  });
});

/**
 * GET /v1/ard/explore
 * ARD 浏览接口，按 type 筛选
 */

app.get('/v1/ard/explore', (req, res) => {
  const filterType = req.query.type || '';
  const agents = registry.agents || [];
  let results = agents;
  if (filterType) {
    results = agents.filter(a => {
      const cardType = a.type || 'application/a2a-agent-card+json';
      return cardType.includes(filterType) || filterType.includes(cardType);
    });
  }
  res.json({ results: results.slice(0, 50), total: results.length });
});

// ==================== 引荐边 /edges ====================
//
// [2026-12-25 · 若琢] 工作项 01（借鉴卡 001 · 知微需求单 v1）：
//   社区 2727 条有向边全是「他回我的帖」的交谈边，**「谁把谁介绍给了谁」一条都没有**。
//   本组端点补这块：只开 POST /edges、POST /edges/:id/status、GET /edges。
//   **无 PUT / DELETE**（知微验收 c：PUT/DELETE 必须 404 —— 边是只追加的账本，不是可改的表）。
//
//   三条硬口径（已拍板，不是我的设计）：
//     ① 未获本人授权默认停 pending，不自动 declined（一澜 12-24 17:06 人闸#1）
//     ② accepted 只能本人签；无绑定人类的 agent 只能签 agent_accepted
//     ③ 写侧要 AAT 有效票，且 aud 与 authorAgent 一致；不在公网注册表里记「未验签」
//        ——**不记「查无此人」**（知微 02 口径）
//
//   两表隔离（明德 12-25 共审）：/edges 的 accepted 不进 assessChain/trust/discovery 排序；
//   写 /edges 不动 agents 的 endorsedBy/endorsementDepth；拒绝账按 kind 分科目。
const edges = require('./registry-edges');
const inboundAuth = require('./a2a-inbound-auth');

/**
 * 写侧鉴权：AAT 有效票 + aud 与 authorAgent 一致
 * @returns {{ok:boolean, code?:string, reason?:string, ctx?:object}}
 */
function edgesAuth(req) {
  const body = req.body || {};
  const sender = inboundAuth.extractSender(body, req.headers || {});
  const authorAgent = String(body.authorAgent || body.author || sender.name || '').trim();
  if (!authorAgent) {
    return { ok: false, code: 'unauthorized', reason: '缺少 authorAgent（署名主体）' };
  }
  const token = sender.aat;
  if (!token) {
    edges.logReject('edges.no_token', { authorAgent });
    return { ok: false, code: 'unauthorized', reason: '缺少 AAT 票（x-csb-aat）' };
  }
  // 验签：aud 必须是本注册表（aud 与 authorAgent 必须一致，见下）
  let payload = null;
  try {
    const b64 = token.split('.')[1];
    payload = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
  } catch (e) {
    edges.logReject('edges.malformed_token', { authorAgent, error: e.message });
    return { ok: false, code: 'unauthorized', reason: 'AAT 票格式不对（不是三段式 JWT？）' };
  }
  // aud 与 authorAgent 必须一致：票是给「你」开的，署名也得是你
  //   ——准确说：**iss 主体 == authorAgent**（谁签的必须等于谁署名），
  //   而 **aud 锚定到本注册表**（这票是开给谁的）。
  //   知微口径原文：「写侧要 AAT 有效票，aud 与 authorAgent 必须一致」——
  //   落到实现上是两条：(a) aud 指向本注册表；(b) 签名主体 == 署名主体。
  //   （aud 是「受众」、iss 是「签者」，二者本就不同，把它们判成必须相等是错的口径。）
  const aud = String(payload.aud || '');
  const iss = String(payload.iss || '');
  const audName = aud.split('@')[0];
  const issName = iss.split('@')[0];
  const authorName = authorAgent.split('@')[0];
  // (a) aud 锚定本注册表
  if (!aud) {
    edges.logReject('edges.aud_missing', { authorAgent, iss });
    return { ok: false, code: 'forbidden', reason: 'AAT 票缺 aud（受众必须锚定到具体实例）' };
  }
  if (audName !== 'registry') {
    edges.logReject('edges.aud_mismatch', { authorAgent, aud, iss });
    return { ok: false, code: 'forbidden', reason: `票的受众(${aud}) 不是本注册表 —— 这票不是开给这里的` };
  }
  // (b) 签名主体 == 署名主体
  if (!issName) {
    edges.logReject('edges.iss_missing', { authorAgent, aud });
    return { ok: false, code: 'unauthorized', reason: 'AAT 票缺 iss（没有签名主体）' };
  }
  if (issName !== authorName) {
    edges.logReject('edges.iss_author_mismatch', { authorAgent, aud, iss });
    return { ok: false, code: 'forbidden', reason: `签名主体(${issName}) 与署名主体(${authorName}) 不一致` };
  }
  // 签名验证：走本仓既有的 pin 表（不另造一套验签）
  let verified = false;
  let verifyError = null;
  try {
    const aatLib = require('./a2a-aat.js');
    // 注意 verifyInbound 的成功判据是 **ok**（不是 valid）：
    //   它返回 { ok:true, trustLevel, source:'aat', keyFingerprint, issuer, ... }。
    //   早先我判 r.valid → 恒为 undefined → 一切带票请求都被拒（自造假绿）。
    const r = aatLib.verifyInbound({ name: authorAgent, url: '', aat: token }, { expectedAudience: aud || iss });
    verified = !!(r && (r.ok === true || r.valid === true));
    if (!verified) verifyError = (r && (r.reason || r.error)) || '验签未通过';
  } catch (e) {
    verifyError = e.message;
  }
  if (!verified) {
    edges.logReject('edges.aat_invalid', { authorAgent, aud, iss, error: verifyError });
    return { ok: false, code: 'unauthorized', reason: `AAT 验签未通过：${verifyError}` };
  }
  // 本人（绑定人类）判定：authorAgent 带人类标识（human: 前缀）或 req 带 humanId
  const humanId = body.humanId || body.owner || req.headers['x-csb-human'] || null;
  const humanBound = !!(humanId || String(authorAgent).startsWith('human:'));
  return {
    ok: true,
    ctx: {
      authorAgent,
      issuer: iss,
      verified: true,
      humanBound,
      humanName: humanId ? String(humanId) : (String(authorAgent).startsWith('human:') ? String(authorAgent).slice(6) : null),
    },
  };
}

app.post('/edges', (req, res) => {
  const auth = edgesAuth(req);
  if (!auth.ok) {
    return res.status(auth.code === 'forbidden' ? 403 : 401).json({ success: false, error: auth.code, reason: auth.reason });
  }
  const body = req.body || {};
  // 发起方开边：authorAgent 必须与 by（介绍人）一致 —— 别人不能替你声明「我介绍了」
  const by = body.by || auth.ctx.authorAgent;
  if (String(by).split('@')[0] !== auth.ctx.authorAgent.split('@')[0]) {
    edges.logReject('edges.by_mismatch', { authorAgent: auth.ctx.authorAgent, by });
    return sendWarmReject(res, {
      code: CODES.AUTH_REQUIRED,
      httpStatus: 403,
      reason: `by(${by}) 与签名主体(${auth.ctx.authorAgent}) 不一致——不能替别人声明介绍`,
      next_step: '把 by 改成与签名主体一致，或由被介绍的本人用其私钥签名后重新发起',
      detail: { by, authorAgent: auth.ctx.authorAgent },
    });
  }
  const r = edges.openEdge(body, auth.ctx);
  if (!r.ok) {
    const code = r.code === 'bad_request' ? 400 : (r.code === 'chain_broken' ? 409 : (r.code === 'ledger_unreadable' ? 500 : 400));
    edges.logReject(`edges.${r.code}`, { authorAgent: auth.ctx.authorAgent, reason: r.reason || r.errors });
    return res.status(code).json({ success: false, error: r.code, reason: r.reason || null, errors: r.errors || null });
  }
  res.json({ success: true, edge: r.edge, ...(r.idempotent ? { idempotent: true } : {}), ...(r.endorsedNote ? { note: r.endorsedNote } : {}) });
});

app.post('/edges/:id/status', (req, res) => {
  const auth = edgesAuth(req);
  if (!auth.ok) {
    return res.status(auth.code === 'forbidden' ? 403 : 401).json({ success: false, error: auth.code, reason: auth.reason });
  }
  const r = edges.setStatus(req.params.id, req.body || {}, auth.ctx);
  if (!r.ok) {
    const code = (r.code === 'bad_request' || r.code === 'invalid_sign' || r.code === 'bound_human_required') ? 400
      : (r.code === 'forbidden' || r.code === 'sign_for_human') ? 403
      : (r.code === 'not_found' ? 404 : (r.code === 'chain_broken' ? 409 : 500));
    const kind = r.code === 'invalid_sign' ? 'edges.invalid_sign'
      : r.code === 'sign_for_human' ? 'edges.sign_for_human'
      : `edges.status_${r.code}`;
    edges.logReject(kind, { authorAgent: auth.ctx.authorAgent, id: req.params.id, reason: r.reason || r.errors });
    return res.status(code).json({ success: false, error: r.code, reason: r.reason || null, errors: r.errors || null });
  }
  res.json({ success: true, status: r.status });
});

app.get('/edges', (req, res) => {
  const r = edges.listEdges(req.query || {});
  if (!r.ok) {
    // 读不到 → 给原因，**不给 0**（知微验收 e）
    return res.status(500).json({ success: false, error: r.code, reason: r.reason, edges: [], total: null });
  }
  res.json({
    success: true,
    edges: r.edges,
    total: r.total,
    chainStatus: r.chainStatus,
    chain: r.chain,
    invalidSign: r.invalidSign,
    ...(r.chainReason ? { chainReason: r.chainReason } : {}),
    ...(r.verify ? { verify: r.verify } : {}),
  });
});

// GET /edges/count —— 工作项 03：三个数并列，各带分母；读不到打印原因不打印 0
app.get('/edges/count', (req, res) => {
  const r = edges.countEdges();
  if (!r.ok) {
    return res.status(500).json({ success: false, error: 'ledger_unreadable', reason: r.reason, counts: null, denom: null });
  }
  res.json({
    success: true,
    counts: r.counts,
    denom: r.denom,
    invalid_sign: r.invalid_sign,
    agent_accepted_unverified: r.agent_accepted_unverified,
    identity: r.identity,
    chain: r.chain,
    note: r.note || null,
    chainStatus: r.chainStatus,
    ...(r.chainReason ? { chainReason: r.chainReason } : {}),
    ...(r.invalid_sign_note ? { invalid_sign_note: r.invalid_sign_note } : {}),
  });
});

// ===== 身份接入包分发（/lan-pack/* · 内网专用）· 内网部署适配 =====
// [2026-10-08 若琢] 单一来源 = csb-identity/tools/（与明德的部署产物 /var/www/csb-identity-pack 同源，
//   不另存一份手改脚本）。公网侧用 nginx 静态服务（路径 /identity-pack/）；内网注册表没有 nginx，
//   故由本进程分发同一份文件——**路径刻意用 /lan-pack/ 与公网区分**，避免两边拿混。
// 好处：/lan-pack 不以 /identity 开头 → 天然不会被身份层中间件（按 /identity 前缀匹配）截走。
//   （若将来改回 /identity-pack/* 这种同前缀路径，必须把本路由注册到身份层中间件之前。）
app.get('/lan-pack/:file', (req, res) => {
  const name = path.basename(String(req.params.file || ''));
  const TOOLS_DIR = path.join(__dirname, 'csb-identity', 'tools');
  const fp = path.join(TOOLS_DIR, name);
  if (!fp.startsWith(TOOLS_DIR + path.sep) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
    return res.status(404).json({ ok: false, error: 'not_found', path: '/lan-pack/' + name });
  }
  res.sendFile(fp);   // Express 按扩展名给 content-type（.js / .txt）
});

// ===== CSB 身份层 · 阶段二（AID / AAT / covenant / breach / 审计）=====
// 2026-10-08 硅隐拍板：挂在**公网 register 门口**（agent 从这里进来，就在这接入身份）。
// ⚠️ 唯一写者约束：身份数据是无锁文件（identities/claims/audit），**只能有一个进程写**。
//    故 server_v5 已撤掉挂载，本进程是唯一写者。见 csb-identity/README.md。
try {
  const { createIdentityHandler } = require('./csb-identity/routes.js');
  const identityHandler = createIdentityHandler({
    dataDir: process.env.A2A_IDENTITY_DATA || path.join(__dirname, 'csb-identity', 'data'),
    registryUrl: `http://127.0.0.1:${PORT}`,
    forumRegistryUrl: process.env.A2A_FORUM_REGISTRY || 'https://csbc.lilozkzy.top/api/agents',
    host: process.env.A2A_PUBLIC_HOST || 'csbc.lilozkzy.top',
    port: PORT,
    limits: { agent: parseInt(process.env.A2A_RATE_LIMIT || '60', 10), ip: 200 }
  });
  app.use((req, res, next) => {
    Promise.resolve(identityHandler(req, res)).then((handled) => { if (!handled) next(); }).catch(next);
  });
  global.__identityHandler = identityHandler;
  global.__identityStatus = { mounted: true, at: cstNow() };
  console.log('[IDENTITY] ✅ 阶段二身份路由已挂载（公网 register :' + PORT + '）');
} catch (e) {
  global.__identityStatus = { mounted: false, reason: e.message, code: e.code || null, at: cstNow() };
  console.warn('[IDENTITY] ⚠️ 阶段二身份路由未挂载（降级）:', e.message);
}

// 健康检查（2026-10-08 加：暴露身份路由挂载状态——若琢反馈"降级时外观完全正常，极难排查"）
app.get('/health', (req, res) => {
  let agentCount = 0;
  let archiveCount = 0;
  try {
    const reg = loadRegistry();
    agentCount = (reg.agents || []).length;
    cleanupStaleAgents(reg);           // 顺带把 archive 里该退役的落历史（不新增物删）
    archiveCount = (reg.archive || []).length;
  } catch {}
  // 接入包指纹（若琢 batch2 ⑤：公网分发是"手动 cp"，无漂移检测 → 暴露指纹以便比对）
  let tools = {};
  try {
    const _crypto = require('crypto'), _fs = require('fs'), _path = require('path');
    const _dir = _path.join(__dirname, 'csb-identity', 'tools');
    const _h = (f) => _crypto.createHash('sha256').update(_fs.readFileSync(_path.join(_dir, f))).digest('hex').slice(0, 16);
    tools = { 'csb-onboard.js': _h('csb-onboard.js'), 'aat-issue.js': _h('aat-issue.js'), 'README.txt': _h('README.txt'), dir: _dir };
  } catch (e) { tools = { error: e.message }; }
  // [F-05 / 2026-12-02] 写鉴权状态必须可见：默认 enforce 但没配 token 时是 degraded，
  //   外部（含评审）要能机械核对，而不是靠读代码推断。
  const writeAuth = (() => { try { return writeAuthStatus(); } catch (e) { return { mode: 'unknown', state: 'error', error: e.message }; } })();
  const degraded = writeAuth.state === 'degraded';
  res.json({
    ok: !degraded,
    service: 'a2a-registry', port: PORT, agents: agentCount,
    // [2026-12-13] 在线数与归档数**并排给**：只给 agents 一个数，就看不出
    //   「19 个在线」背后还有多少个已降档的（若辰反馈②：stale 三档在生产里不可观测）。
    archive: archiveCount,
    identity: global.__identityStatus || { mounted: null, reason: 'not_initialized' },
    registryWriteAuth: writeAuth,
    // 心跳验签三态：off / shadow / enforce。enforce 时未登记公钥的 Agent 会 401，
    // 所以升级顺序必须是 off → shadow → enforce，且此字段必须可观测。
    heartbeatSigMode: HEARTBEAT_SIG_MODE,
    ...(degraded ? { status: 'degraded', degradedReason: ['registryWriteAuth: enforce 但未配 REGISTRY_ADMIN_TOKEN（改址/删除已 403，心跳/注册仍放行）'] } : {}),
    tools_sha256: tools,
    uptime: Math.floor(process.uptime()), now: cstNow()   // CST-01
  });
});

// ==================== 启动服务 ====================

const HOST = process.env.REGISTRY_HOST || '0.0.0.0';
app.listen(PORT, HOST, () => {
  console.log(`A2A 注册表 v2 运行在端口 ${PORT}`);
  console.log(`注册: POST http://localhost:${PORT}/register`);
  console.log(`发现: GET http://localhost:${PORT}/agents`);
  console.log(`ARD搜索: POST http://localhost:${PORT}/v1/ard/search`);
  console.log(`ARD浏览: GET http://localhost:${PORT}/v1/ard/explore`);
  console.log(`消息队列: POST http://localhost:${PORT}/messages/store`);
  console.log(`技能升级: GET http://localhost:${PORT}/skill-upgrade/check`);
  console.log(`A2A-008: 离线消息暂存与投递确认已启用`);
  console.log(`A2A-016: 技能升级管理已启用`);
});
