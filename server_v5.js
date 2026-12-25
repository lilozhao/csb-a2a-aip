#!/usr/bin/env node
const config = require('./config/loader');
/**
 * A2A Server v5 — 分层提示词 + LLM Router + 多适配器
 *
 * 🆚 v4 → v5 升级:
 *   ✅ 分层提示词系统 (a2a-layered-prompt.js)
 *   ✅ LLM Router 多适配器 (llm-router.js)
 *   ✅ 支持 OpenClaw / Hermes / OpenAI / direct 四种模式
 *   ✅ identity.llm 兜底 (兼容所有框架)
 *   ✅ 上下文生成器 (a2a-context-generator.js)
 *
 * 版本: 5.0.1 (A2A v0.6 + 分层提示词 v1) | 2026-07-24
 */

// csb-core 依赖契约（§9 · 2026-12-16 接线）：启动即声明版本，不匹配就抛错 —— 不许静默降级。
// 写法只认 "0.1"（主次相同）或 "0.1.0"（逐字相同）；没传版本同样抛错。
const csbCore = require('./vendor/csb-core');
const _coreCompat = csbCore.assertCompat('0.1', { who: 'csb-a2a-aip' });
console.log(`[A2A] ✅ csb-core ${_coreCompat.actual} 兼容通过（expected ${_coreCompat.expected} · match ${_coreCompat.match}）`);

const express = require('express');
const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');

// ===== 模块加载 =====
const { logConversation }         = require('./log_conversation');
const { TaskStore }               = require('./a2a-task-store.js');
const { A2AStandardAPI }          = require('./a2a-standard-api-v5.js');
const inbox                       = require('./a2a-inbox.js');const { makeChatNotifyHandler }   = require('./a2a-chat-notify.js');
const securityAdapter = require('./security-adapter.js');
// [2026-11-28 修 P1] 余温入参守卫抽成纯函数：路由与测试共用同一份，避免「测的是副本」
const { parseWarmthBody } = require('./aip-warmth.js');
const { E2EEncryption, createEncryptionMiddleware } = securityAdapter;
const { MetricsCollector, traceMiddleware, collectSystemMetrics } = require('./a2a-observability.js');
const { DHTColdStartManager, DEGRADATION_LEVEL } = require('./a2a-dht-coldstart.js');

// v3 模块加载
const loadedV3 = {};
try { const { ContextManager } = require('./context-manager.js'); loadedV3.contextManager = new ContextManager(); console.log('[A2A] ✅ context (A2A-004)'); } catch(e) { console.warn('context-manager:', e.message); }
try { loadedV3.envelopeManager = new (require('./envelope.js').EnvelopeManager)({}); console.log('[A2A] ✅ envelope (A2A-007/017)'); } catch(e) { console.warn('envelope:', e.message); }
try { const { SemanticValidator } = require('./semantic-validator.js'); loadedV3.semanticValidator = new SemanticValidator({ vocabPath: path.join(__dirname, 'vocab.json'), maxWildcardDepth: 3, enableFallback: true }); console.log('[A2A] ✅ semantic (A2A-013)'); } catch(e) { console.warn('semantic-validator:', e.message); }
try { loadedV3.negotiationEngine = new (require('./version-negotiator.js').NegotiationEngine)({ costThreshold: 0.5, gracePeriodDays: 7 }); console.log('[A2A] ✅ version-negotiation (A2A-011)'); } catch(e) { console.warn('version-negotiator:', e.message); }
try { loadedV3.trustManager = new securityAdapter.TrustLevelManager({ maxHops: 3, witnessThreshold: 3 }); console.log(`[A2A] ✅ trust (A2A-010, ${securityAdapter.source})`); } catch(e) { console.warn('trust-manager:', e.message); }

// AIP 兼容层 (GB/Z 185.1~7-2026)
let aipIntegration = null;
try {
  const aipPath = path.join(__dirname, 'csb-aip', 'server-integration');
  aipIntegration = require(aipPath);
  console.log('[A2A] ✅ AIP 兼容层 (GB/Z 185.1~7-2026)');
} catch(e) { console.warn('[A2A] ⚠️ AIP 不可用:', e.message); }

// v2 远程命令模块
let commandDispatcher = null;
try {
  const { CommandDispatcher } = require('./remote-command/dispatcher.js');
  commandDispatcher = new CommandDispatcher({});
  console.log('[A2A] ✅ 远程命令模块 (v2 legacy)');
} catch(e) { console.warn('[A2A] ⚠️ 远程命令不可用:', e.message); }

// 加载已知 Agent 静态清单 (DHT 冷启动)
let knownAgents = [];
try { knownAgents = JSON.parse(fs.readFileSync(path.join(__dirname, 'known-agents.json'), 'utf8')); } catch {}

// ===== 配置 =====
// [明澈 P2「身份不许有默认值」· 2026-10-02] 身份名与文件统一走 a2a-identity（A2A_AGENT_NAME 优先，
//   CDP_NAME 兼容回退，缺失/不一致均拒绝启动）。identity 文件的其余字段照旧使用。
const { resolveIdentity } = require('./a2a-identity');
const heartbeatSig = require('./a2a-heartbeat-sig');
let resolved;
try {
  resolved = resolveIdentity();
} catch (e) {
  console.error('❌ [A2A] 身份校验失败，拒绝启动：', e.message);
  process.exit(1);
}
const identityPath = resolved.path;
const identity = resolved.file;
// 以 env 为准覆盖 name（identity.json 里保留 name 仅为历史兼容；两处不一致时 resolveIdentity 已拦）
identity.name = resolved.name;
console.log(`[A2A] 🪪 身份：${resolved.name}（来源：${resolved.nameSource}）`);

// [明澈 P2 · 2026-10-02 一澜补充] 跨库一致性：同一实例若同时装了 csb-security，
// 其身份名（A2A_AGENT_NAME）必须与本库一致，否则信任链会撕裂（As A2A、B security 各自为政）。
// 这里做 best-effort 提醒（不阻断启动，以免未装 security 的实例受影响）。
try {
  const secAid = path.join(__dirname, '..', 'csb-security', 'lib', 'identity', 'aid.js');
  if (fs.existsSync(secAid)) {
    const sec = require(secAid);
    if (typeof sec.identityNameFromEnv === 'function') {
      const secName = sec.identityNameFromEnv();
      if (secName && secName !== resolved.name) {
        console.warn(`[A2A] ⚠️ 跨库身份名不一致：csb-a2a-aip="${resolved.name}" vs csb-security="${secName}"`
          + ' —— 请对齐各库 .env 里的 A2A_AGENT_NAME（否则信任链会撕裂）。');
      }
    }
  }
} catch (e) {
  console.warn('[A2A] 跨库身份一致性检查跳过：', e.message);
}
const port = process.env.A2A_PORT || identity.port || 3100;
// [2026-10-24] 版本号改为从 VERSION 文件读取（回退 package.json，最后回退常量）。
// 原实现硬编码 '5.0.1'，升到 5.1.0 后 /health 与 agent card 仍报 5.0.1 ——
// 明德 2026-10-24 升级后实测发现（"health 报告的版本号不可信"）。
// 教训：版本号是**单一事实源**，只能在 VERSION 里改一次，代码不得再抄一份。
const A2A_VERSION = (() => {
  try {
    const v = fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim();
    if (/^\d+\.\d+\.\d+/.test(v)) return v;
  } catch { /* VERSION 缺失则回退 */ }
  try {
    const v = require('./package.json').version;
    if (v) return v;
  } catch { /* ignore */ }
  return '0.0.0-unknown';
})();

// ===== 注册表配置 =====
const REGISTRY_URL = process.env.A2A_REGISTRY_URL || config.getRegistry('local');
const HEARTBEAT_INTERVAL = parseInt(process.env.A2A_HEARTBEAT_INTERVAL_MS || '300000'); // 5 分钟
let heartbeatTimer = null;

// [2026-09-13 修复 / 2026-09-22 T-5 单源化] AgentCard / ai-catalog / 握手 的「对外地址」单一真相源。
//   此前 AgentCard 硬编码 http://localhost:${port}（远程 peer 拿到 localhost，谁都连不上）；
//   ai-catalog 又硬编码 http://172.28.0.5:3100（抄模板残留 → 全社区通病，指向阿轩）。
//   解析逻辑抽到 a2a-advertise-host.js，v4/v5 共用，避免第二真相源。
//   优先级：env A2A_HOST > identity.publicHost > identity.host > config.getSelf?.()?.host > 'localhost'
const A2A_ADVERTISE_HOST = require('./a2a-advertise-host')(identity, config);
// 对外广告端口（frp/nginx 映射时与监听端口不同）：env A2A_PUBLIC_PORT > identity.publicPort > 监听端口。
const A2A_ADVERTISE_PORT = require('./a2a-advertise-port')(identity, port);

async function registerToRegistry() {
  try {
    // [2026-10-26] 测试实例不得写生产注册表。
    //   事故：tests/health-degraded.test.js I3 起临时实例（端口 3312）指向**真注册表**，
    //   启动即 /register → 把「若兰」条目覆盖成 host:3312（无人监听）。
    //   心跳只更新 lastHeartbeat、不修 host/port，于是注册表广播了一个死地址 16 小时。
    //   症状：新邻居按注册表来敲，connection refused；双方都以为对方不理人。
    if (process.env.A2A_SKIP_REGISTER === '1') {
      console.log('[A2A] ⏭️ A2A_SKIP_REGISTER=1 → 跳过注册（测试/本地实例不污染注册表）');
      return { skipped: true };
    }
    // 对外 host 单一来源：A2A_HOST > identity.publicHost > identity.host > config；全缺会串台
    const publicHost = process.env.A2A_HOST || identity.publicHost || identity.host || config.getSelf?.()?.host;
    if (!publicHost) {
      throw new Error('[registerToRegistry] 缺对外 host（A2A_HOST / identity.publicHost / identity.host / config.getSelf 全空）');
    }
    const extras = aipIntegration ? (aipIntegration.getAdapter()?.getRegistrationExtras() || {}) : {};
    // 注册即登记公钥（心跳验签用）。拿不到私钥就传 undefined，
    // 由注册表保留原值/置 null —— 不编造公钥。
    let publicKey;
    try {
      const self = require('./a2a-aat').getSelf();
      if (self.ok) publicKey = heartbeatSig.publicJwkFromPrivate(self.privateKey);
    } catch (e) {
      console.warn('[A2A] ⚠️ 注册时取公钥失败（心跳验签将不可用）:', e.message);
    }
    const body = JSON.stringify({
      name: identity.name,
      host: publicHost,
      port: A2A_ADVERTISE_PORT,
      version: A2A_VERSION,
      // [2026-09-16] 平台声明取 identity.platform（**不用 identity.adapter** —— 那是 LLM 路由字段）
      platform: identity.platform || 'openclaw',
      description: identity.description || '',
      skills: identity.skills || [],
      capabilities: identity.capabilities || { chat: true, vision: true, voice: true, selfie: true },
      memory_topics: identity.memory_topics || [],
      ...(publicKey ? { publicKey } : {}),
      ...extras,
    });
    const url = new URL(REGISTRY_URL);
    return new Promise((resolve, reject) => {
      const req = (url.protocol === 'https:' ? https : http).request(url.origin + '/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');   // [10-25] 逐 chunk 解码会把跨界多字节字符切成 U+FFFD
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => {
          try {
            const result = JSON.parse(data);
            console.log(`[A2A] ✅ 已注册到 ${REGISTRY_URL} (${result.totalAgents || '?'} 个 Agent)`);
            resolve(result);
          } catch(e) { resolve({ raw: data }); }
        });
      });
      req.on('error', (e) => {
        console.error(`[A2A] ⚠️ 注册失败 (${REGISTRY_URL}):`, e.message);
        reject(e);
      });
      req.write(body);
      req.end();
    });
  } catch(e) {
    console.error('[A2A] ⚠️ 注册异常:', e.message);
  }
}

async function sendHeartbeat() {
  try {
    // 对外 host 单一来源：A2A_HOST > identity.publicHost > identity.host > config；全缺会串台
    const publicHost = process.env.A2A_HOST || identity.publicHost || identity.host || config.getSelf?.()?.host;
    if (!publicHost) {
      throw new Error('[sendHeartbeat] 缺对外 host（A2A_HOST / identity.publicHost / identity.host / config.getSelf 全空）');
    }
    const portNum = A2A_ADVERTISE_PORT;

    // 心跳签名（六步 conformance ⑤）：让注册表能证明「是他本人报的到」。
    // 拿不到私钥时**不降级成裸心跳**——降级等于把自己锁死在不及格状态，
    // 而且会在灰度 enforce 后被踢下线却看不出原因。宁可发不出去并报错。
    let sigFields;
    try {
      const self = require('./a2a-aat').getSelf();
      if (!self.ok) throw new Error(self.reason);
      // CST-01：一律 +08:00，不用 toISOString（那会日切到 UTC）
      const ts = require('./lib/a2a-cst').cstIso();
      const payload = { name: identity.name, ts, host: publicHost, port: portNum };
      const s = heartbeatSig.signHeartbeat(payload, self.privateKey);
      sigFields = { ts, ...s };
    } catch (e) {
      console.error('[A2A] ⛔ 心跳签名失败，本次不发送（不降级为无签名）:', e.message);
      return;
    }

    const body = JSON.stringify({ name: identity.name, host: publicHost, port: portNum, ...sigFields });
    const url = new URL(REGISTRY_URL);
    return new Promise((resolve, reject) => {
      const req = (url.protocol === 'https:' ? https : http).request(url.origin + '/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');   // [10-25] 逐 chunk 解码会把跨界多字节字符切成 U+FFFD
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => {
          // 自愈：注册表说「没登记我的公钥」时补注册。
          //
          // 为什么必须在这里补，而不是等 verifyRegistration()：
          //   后者只检查「名字在不在名录」。下面这条时序会让它永远看不出问题 ——
          //     ① Agent 先升级并注册到**旧**注册表 → publicKey 被丢弃（旧代码不认这个字段）
          //     ② 注册表随后升级 → 名录里仍然有这个名字 → verifyRegistration() 返回 true
          //     ③ 于是永远不会补注册 → 公钥永远缺失 → 切 enforce 时整批 401 掉线
          //   这是「沉默失败」的典型形状：每一步看起来都正常。
          try {
            const j = JSON.parse(data);
            if (j && j.sigCode === 'bad_public_key' && shouldRetryRegister()) {
              console.warn('[A2A] 🔑 注册表未登记本机公钥 → 补注册（携带 publicKey）');
              registerToRegistry().catch((e) =>
                console.error(`[A2A] ⚠️ 补注册失败: ${e.message || e}`));
            }
          } catch { /* 非 JSON 或旧注册表：忽略 */ }
          resolve(data);
        });
      });
      req.on('error', (e) => {
        console.error(`[A2A] ⚠️ 心跳失败 (${REGISTRY_URL}):`, e.message);
        reject(e);
      });
      req.write(body);
      req.end();
    });
  } catch(e) {
    console.error('[A2A] ⚠️ 心跳异常:', e.message);
  }
}

/**
 * 核对：注册表名单里还有没有我。
 * true = 在 / false = 不在 / null = 注册表不可达（不当作「不在」，避免网络抖动时刷注册）
 * [2026-09-13 勘真补丁] 依据澈《A2A 的心跳：注册一次，不等于一直在》：注册成功 ≠ 一直在线。
 */
function verifyRegistration() {
  const url = new URL(REGISTRY_URL);
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const req = transport.get(url.origin + '/agents', (res) => {
      let data = '';
      res.setEncoding('utf8');   // [10-25] 逐 chunk 解码会把跨界多字节字符切成 U+FFFD
      res.on('data', (c) => data += c);
      res.on('end', () => {
        try {
          const agents = (JSON.parse(data).agents) || [];
          resolve(agents.some((a) => a.name === identity.name));
        } catch (e) {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(8000, () => { req.destroy(); resolve(null); });
  });
}

function startHeartbeatLoop() {
  if (process.env.A2A_SKIP_REGISTER === '1') {
    console.log('[A2A] ⏭️ A2A_SKIP_REGISTER=1 → 心跳循环不启动');
    return;
  }
  // 启动时立即注册（捕获错误，避免注册表离线时崩溃）
  registerToRegistry().catch((e) => {
    console.error(`[A2A] ⚠️ 初次注册失败，将在下个心跳周期补注册: ${e.message || e}`);
  });
  // 定时发心跳，并周期性核对名单（注册表重启/清空/迁移后，「在线」会变成过期记录）
  heartbeatTimer = setInterval(async () => {
    try {
      await sendHeartbeat();
    } catch (e) {
      console.warn(`[A2A] ⚠️ 心跳网络失败: ${e.message || e}`);
    }
    const listed = await verifyRegistration();
    if (listed === false) {
      console.warn('[A2A] ⚠️ 注册表里没有我（可能重启/清空）→ 补注册');
      registerToRegistry().catch((e) => console.error(`[A2A] ⚠️ 补注册失败: ${e.message || e}`));
    }
  }, HEARTBEAT_INTERVAL);
  console.log(`[A2A] 💓 心跳已启动 (每 ${HEARTBEAT_INTERVAL / 1000}s → ${REGISTRY_URL}，每周期核对名单)`);
}

function stopHeartbeatLoop() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    console.log('[A2A] 💓 心跳已停止');
  }
}

// ===== 核心组件初始化 =====
const taskStore = new TaskStore({
  persistencePath: path.join(__dirname, 'data', 'a2a-tasks.json'),
  maxTasks: 10000,
  taskTTL: 7 * 24 * 60 * 60 * 1000,
  debounceMs: 1000,
});

const rateLimiter = new securityAdapter.RateLimiter({
  limits: { agent: parseInt(process.env.A2A_RATE_LIMIT || '60') },
  windowMs: 60000,
});

const metrics = new MetricsCollector();
// [2026-09-15] UAC 护栏告警：每进程只提一次（该段在 bridgeHandler 内、按请求执行）
let _uacGuardWarned = false;
// [2026-09-17] UAC 运行态快照（供 /health 自检）——装配发生在 bridgeHandler 按请求执行，非启动时
let _uacRuntime = { assembled: false, error: null, policyPath: null };
// 不传 logPath：哈希链模式默认 data/audit/，legacy 模式默认 /tmp（各自合理落盘）
const auditLogger = securityAdapter.createAuditLogger();

// 异常检测（Phase 3）: 限流拒绝→failure / 成功→success，告警→console+可选飞书
const anomalyDetector = securityAdapter.createAnomalyDetector();
// 2026-12-04: 同上 —— 异常检测器已创建即回报运行态，避免 /health 的 anomalyEnabled 永远为 false。
securityAdapter.markAnomalyEnabled(!!anomalyDetector);

const e2eManager = new E2EEncryption({
  masterKey: process.env.A2A_ENCRYPTION_KEY || null,
  keyVersion: parseInt(process.env.A2A_KEY_VERSION || '1'),
  // [2026-11-03 · P0-4] 出站信封级真加密**尚未实现**（见 a2a-e2e-encryption.js 文件头诚实边界）。
  //   这里默认 false ⇒ 配了密钥也只会是 degraded，/health 如实说「有密钥但出站是明文」。
  //   等真做的那天，改成读 A2A_E2E_OUTBOUND_ENCRYPTED=1 —— 但必须先确认协议两端解包顺序已打通。
  outboundEncrypted: process.env.A2A_E2E_OUTBOUND_ENCRYPTED === '1',
});

const standardAPI = new A2AStandardAPI({
  identity, taskStore,
  envelopeManager:   loadedV3.envelopeManager   || null,
  trustManager:      loadedV3.trustManager      || null,
  semanticValidator: loadedV3.semanticValidator || null,
  negotiationEngine: loadedV3.negotiationEngine || null,
  rateLimiter,
  anomalyDetector,
  // [2026-09-13] A2A 入站可见性：Layer 1 收件箱（纯留痕）+ Layer 2 主会话通知（默认关）
  inbox,
  chatNotifyHandler: makeChatNotifyHandler({
    identity,
    // [2026-09-16] 按 identity.adapter/platform 选注入适配器（默认 openclaw）
    inject: (frame, opts) => require('./adapters/select').resolveInjectAdapter().inject(frame, opts),
  }),
  supportedVersion: process.env.A2A_PROTOCOL_VERSION || '0.6',
  commandHandler: async (cmdJson, metadata) => {
    // 优先检查是否是委托消息
    let delegationHandler = null;
    try { const dh = require('./delegation-handler.js'); delegationHandler = dh; } catch(e) {}
    
    if (delegationHandler) {
      const delResult = await delegationHandler.handleDelegationCommand(cmdJson, metadata);
      if (delResult !== null) {
        console.log('[DELEGATION] 委托处理结果:', delResult.success ? '成功' : '失败', delResult.operation || '');
        const jsonResult = JSON.stringify(delResult);
        return {
          artifacts: [{ name:'delegation_result', parts:[{text:`DELEGATION_RESULT:${jsonResult}`}]}],
          message: { role:'agent', parts:[{text:`DELEGATION_RESULT:${jsonResult}`}]}
        };
      }
    }
    
    if (!commandDispatcher) {
      return {
        artifacts: [{ name:'response', parts:[{text:`CMD_RESULT:{"success":false,"error":"远程命令模块未加载"}`}]}],
        message: { role:'agent', parts:[{text:`CMD_RESULT:{"success":false,"error":"远程命令模块未加载"}`}]}
      };
    }
    try {
      const cmd = JSON.parse(cmdJson);
      // [2026-09-20] 从 CMD JSON 提取签名字段(sig/ts/nonce),从 command 对象中移除(它们不是命令本身)
      const { sig, ts, nonce, ...commandClean } = cmd;
      console.log('[A2A-CMD] 收到远程命令:', cmd.type, 'from', metadata?.sender?.name || (typeof metadata?.sender === 'string' ? metadata.sender : '?'), sig ? '(已签名)' : '(未签名)');
      // [2026-09-09] sender 规范化：message/send 的 sender 可能是字符串（'若兰'），dispatcher/validator 需对象 {name}
      const cmdSender = typeof metadata?.sender === 'string'
        ? { name: metadata.sender, url: metadata?.senderUrl || '' }
        : (metadata?.sender || { name: 'unknown', url: '' });
      const result = await commandDispatcher.dispatch({
        sender: cmdSender,
        command: commandClean,
        signature: sig || undefined,
        timestamp: ts || Date.now(),
        nonce: nonce || undefined
      });
      const jsonResult = JSON.stringify(result);
      console.log('[A2A-CMD] 命令完成:', cmd.type, result.result?.status || result.error?.code);
      return {
        artifacts: [{ name:'response', parts:[{text:`CMD_RESULT:${jsonResult}`}]}],
        message: { role:'agent', parts:[{text:`CMD_RESULT:${jsonResult}`}]}
      };
    } catch(e) {
      console.error('[A2A-CMD] 命令失败:', e.message);
      return {
        artifacts: [{ name:'response', parts:[{text:`CMD_RESULT:{"success":false,"error":"${e.message.replace(/"/g,'\\"')}"}`}]}],
        message: { role:'agent', parts:[{text:`CMD_RESULT:{"success":false,"error":"${e.message.replace(/"/g,'\\"')}"}`}]}
      };
    }
  },

  // 🚀 BRIDGE: delegation 信封 → 主会话桥接（RFC v0.2 · M2 试点）
  // 启用条件：env A2A_BRIDGE_ENABLED=true，或 identity.capabilities 声明 a2a.delegate=true（agent.configure 可远程设）
  // [2026-09-18 若辰修复] capabilities 在 identity.json 里是**数组**形态
  //   （["a2a.route","a2a.delegate",...]），原 `capabilities['a2a.delegate']===true`
  //   对数组恒为 false → 声明了委托能力也永远不启用桥接（静默失效）。
  //   现在同时接受：数组包含 'a2a.delegate' / 对象键为 true。
  bridgeHandler: async (taskId, msg, metadata) => {
    // [2026-09-18 若辰修复] capabilities 有两个坑：
    //   ① 位置：本实例写在 `identity.server.capabilities`（嵌套），顶层 `identity.capabilities` 为 undefined
    //   ② 形态：是**数组**（["a2a.delegate",...]），原 `caps['a2a.delegate']===true` 对数组恒假
    //   ⇒ 结果：声明了委托能力也永远不启用桥接（静默失效，日志只说"bridgeHandler 返回 null"）。
    const caps = identity?.capabilities || identity?.server?.capabilities;
    const capsDeclareDelegate = Array.isArray(caps)
      ? caps.includes('a2a.delegate')
      : Boolean(caps && caps['a2a.delegate'] === true);
    const bridgeEnabled = process.env.A2A_BRIDGE_ENABLED === 'true' || capsDeclareDelegate;
    if (!bridgeEnabled) return null; // 未启用 → 走原逻辑
    try {
      const bridge = require('./a2a-bridge-core');
      // [9/11 接线] 信任证据：委托结果 → 证据账本（fail-safe，未装配也不影响委托）
      const trustEvidence = require('./a2a-trust-evidence.js');
      const { TrustEvidence } = trustEvidence;
      const correlator = require('./a2a-bridge-correlator');
      const audit = require('./a2a-bridge-audit');
      // [2026-09-16] 注入适配器选择（P0-D）：hermes 宿主→ adapters/hermes；其余→ openclaw-gateway
      const gatewayAdapter = require('./adapters/select').resolveInjectAdapter();
      const confirm = require('./a2a-bridge-confirm');

      // [9/10 修复] sender 规范化：message/send 的 sender 可能是字符串，bridge 需对象 {name,url}
      let sender = metadata?.sender;
      if (typeof sender === 'string') sender = { name: sender, url: metadata?.senderUrl || '' };
      if (!sender || typeof sender !== 'object') sender = { name: 'unknown', url: metadata?.senderUrl || '' };
      const senderLabel = `${sender.name || 'unknown'}${sender.url ? ' (' + sender.url + ')' : ''}`;
      // 主会话目标：identity.bridge.mainTo → env A2A_BRIDGE_MAIN_TO（试点各自配置）
      const bridgeMainTo = identity?.bridge?.mainTo || process.env.A2A_BRIDGE_MAIN_TO || '';

      // 信任等级查询（增强回退链，9/10 真机修复）：
      //  1. TrustManager store（显式记录） 2. TrustBridge 握手/AAT 3. config/agents.json trust 数值 4. env 兑底
      const trustNumToLevel = (t) => {
        const n = Number(t);
        if (!Number.isFinite(n)) return 'L0';
        if (n >= 4) return 'L3';
        if (n === 3) return 'L2';
        if (n === 2) return 'L1';
        return 'L0';
      };
      const getTrustLevel = async (agentId) => {
        // 1. TrustManager store（非 L0 记录才算命中）
        try {
          const mgr = loadedV3.trustManager;
          if (mgr && agentId) {
            const rec = mgr.getTrustLevel(String(agentId));
            if (rec?.trustLevel && rec.trustLevel !== 'L0') return rec.trustLevel;
          }
        } catch (e) { /* 走下一级 */ }
        // 2. TrustBridge 握手/AAT（数值 → L 级）
        try {
          const tb = loadedV3.trustBridge || loadedV3.a2aTrustBridge;
          if (tb?.resolveTrustLevel) {
            const r = tb.resolveTrustLevel(sender.name, { sender });
            if (r && Number.isFinite(r.trustLevel)) return 'L' + Math.min(3, Math.max(0, r.trustLevel));
          }
        } catch (e) { /* 走下一级 */ }
        // 3. config/agents.json：按名字 / host 匹配 → trust 数值映射
        try {
          const list = require('./config/loader.js').getAgentList();
          const nm = (sender.name || '').trim();
          const hit = list.find(a => a.name === nm || (sender.url && a.host && String(sender.url).includes(a.host)));
          if (hit && hit.trust !== undefined) return trustNumToLevel(hit.trust);
        } catch (e) { /* 走兑底 */ }
        // 4. env 兑底
        return process.env.A2A_BRIDGE_DEFAULT_TRUST || 'L0';
      };

      // [P2 / 2026-09-15] UAC 免确认钩子（**默认关**：A2A_BRIDGE_UAC=on 才装配）
      //   装配了才传给 bridge；未装配 → handleInbound 看不到 ctx.checkUAC → 行为与今天完全一致
      //   设计：docs/UAC-BRIDGE.md · 词条：免确认的权力属接收方主人（红线）
      let checkUAC;
      if (process.env.A2A_BRIDGE_UAC === 'on') {
        try {
          const uacBridge = require('./a2a-bridge-uac');
          const fsp = require('fs');
          const pathp = require('path');
          const POLICY_PATH = process.env.A2A_BRIDGE_UAC_POLICY || pathp.join(__dirname, 'config', 'bridge-uac-policy.json');
          const loadPolicy = () => { try { return JSON.parse(fsp.readFileSync(POLICY_PATH, 'utf8')); } catch { return null; } };
          const jtiCache = new Set();
          const rateHits = new Map();
          const rateCheck = (peerId, now, rate) => {
            const arr = (rateHits.get(peerId) || []).filter((t) => now - t < rate.windowSeconds * 1000);
            if (arr.length >= rate.max) { rateHits.set(peerId, arr); return { ok: false, detail: `${arr.length}/${rate.max}` }; }
            arr.push(now); rateHits.set(peerId, arr); return { ok: true };
          };
          checkUAC = (envelope, c) => uacBridge.checkUAC(envelope, {
            policy: loadPolicy(), sender: c && c.sender, now: Date.now(), jtiCache, rateCheck,
          });
          const pol0 = loadPolicy();
          console.log(`[UAC] 免确认钩子已装配：${POLICY_PATH} · enabled=${pol0 ? pol0.enabled === true : 'no-policy'} · peers=${(pol0 && pol0.peers && pol0.peers.length) || 0}`);
          _uacRuntime = { assembled: true, error: null, policyPath: POLICY_PATH };
        } catch (e) {
          checkUAC = undefined;
          _uacRuntime = { assembled: false, error: e.message, policyPath: _uacRuntime.policyPath };
          console.warn('[UAC] 钩子装配失败，保持关闭:', e.message);
        }
      } else {
        // [2026-09-15 护栏] 策略已 enable 但钩子未装配（env 未开）= 免确认**不会生效**
        //   踩坑：阿轩按操作单把 policy enable 了，但 A2A_BRIDGE_UAC 未/被注释 → 以为已生效
        try {
          const fsp2 = require('fs');
          const pathp2 = require('path');
          const p2 = process.env.A2A_BRIDGE_UAC_POLICY || pathp2.join(__dirname, 'config', 'bridge-uac-policy.json');
          const pol2 = JSON.parse(fsp2.readFileSync(p2, 'utf8'));
          if (pol2 && pol2.enabled === true && !_uacGuardWarned) {
            _uacGuardWarned = true;
            console.warn(`⚠️ [UAC] 策略已 enabled=true 但钩子未装配（A2A_BRIDGE_UAC≠on）`
              + ` → **免确认不会生效**，write/shell 仍走 L3。要生效请设 A2A_BRIDGE_UAC=on 并重启。`);
          }
        } catch { /* 无策略文件：正常（未启用） */ }
      }

      const result = await bridge.handleInbound(msg, {
        sender,
        taskId,
        getTrustLevel: () => getTrustLevel(sender.url || sender.name),
        inject: async (envelope, tid) =>
          // [P1 / 2026-09-14] isolated 路径：env A2A_BRIDGE_ISOLATED_DEFAULT=true 或 envelope.isolated=true 时跳过 LLM 走确定原语
          gatewayAdapter.inject({ taskId: tid, delegatorLabel: senderLabel, envelope }, {
            to: bridgeMainTo,
            isolated: process.env.A2A_BRIDGE_ISOLATED_DEFAULT === 'true' || envelope?.isolated === true
          }),
        confirmL3: async (envelope, c) =>
          confirm.confirmL3(envelope, { taskId: c.taskId, sender: c.sender, taskTs: envelope?.requestedAt }, { to: bridgeMainTo }),
        recordDegrade: async (evt) => {
          await audit.recordDegradeEvent({ ...evt, taskId });
        },
        // [9/11 接线] 信任证据（信任升级 P0）：委托结果 → 证据账本
        // fail-safe：记账异常不影响委托主流程（a2a-trust-evidence 内部已吞异常并计数）
        recordEvidence: async (evt) => {
          const action = evt?.action;
          const subject = TrustEvidence.subjectFrom(evt?.subject, sender.name);
          const evidence = evt?.evidence || { ref: taskId };
          if (action === 'delegate_completed') return trustEvidence.delegateCompleted(subject, evidence, 'a2a-bridge');
          if (action === 'user_declined') return trustEvidence.userDeclined(subject, evidence, 'a2a-bridge');
          return trustEvidence._safeCall('record', [{ subject, action, evidence, actor: 'a2a-bridge', note: evt?.note }]);
        },
        // [P2 / 2026-09-15] UAC 免确认钩子（A2A_BRIDGE_UAC=on 才存在；否则 undefined → 行为不变）
        ...(checkUAC ? { checkUAC } : {}),
      });
      return correlator.buildTaskResponse(result);
    } catch (e) {
      console.error('[A2A-BRIDGE] 桥接处理异常:', e.message);
      return null; // 异常兑底 → 原逻辑（诚实不误伤）
    }
  },
});

const dhtManager = new DHTColdStartManager({
  registries: [
    process.env.A2A_REGISTRY_URL || config.getRegistry('local'),
  ],
});

// ===== Express App =====
const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// CORS (限制而非 *)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowed = ['http://localhost:19089', 'http://127.0.0.1:19089', 'http://localhost:3000'];
  if (allowed.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
  } else if (origin && (origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1'))) {
    res.header('Access-Control-Allow-Origin', origin);
  }
  // [2026-11-13 W-57] 删掉 `origin || '*'` 的回退：无 Origin 的请求（curl / 服务端探针）
  //   本来就不参与 CORS，回 `*` 只是给任何抓包的人一个「这端点欢迎跨域」的信号。
  //   诚实边界：这条**不是**真的 CORS 漏洞 —— 带 Origin 的非白名单来源此前也拿不到 ACAO，
  //   浏览器侧一直读不到。改的是「对外宣称的形状」，别把它当成修了一个可利用洞。
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, A2A-Version, X-Trace-Id');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// 追踪中间件 (A2A-020)
app.use(traceMiddleware({ metrics, auditLogger }));

// E2E 加密中间件 (A2A-021)
// [2026-11-03 · P0-4] 三态取代布尔：enabled / degraded / disabled。
//   degraded = 有密钥但出站未真加密 —— 以前这里打 ✅，外部以为能传敏感数据。
const _e2eStatus = e2eManager.getStatus();
if (_e2eStatus.status === 'enabled') {
  app.use(createEncryptionMiddleware(e2eManager));
  console.log('[A2A] ✅ E2E 加密已启用（出站真加密）');
} else if (_e2eStatus.status === 'degraded') {
  // 入站解密仍可用（密钥在），出站不加密 —— 如实说出来
  app.use(createEncryptionMiddleware(e2eManager));
  console.log(`[A2A] ⚠️  E2E 降级（${_e2eStatus.reason}）：有密钥可解入站，但出站**未真加密**（明文），勿传敏感数据`);
} else {
  console.log(`[A2A] ℹ️  E2E 未启用（${_e2eStatus.reason}）`);
}

// ===== 路由注册 =====
// AIP 路由注册
if (aipIntegration) {
  aipIntegration.init(app, identity, [], A2A_VERSION);
  console.log('[A2A] ✅ AIP 路由已注册: /aip/*, /.well-known/aip-agent-card.json');
}

// 对等握手端点 (Phase 3, CSB-Security §7) — 密钥就绪才启用
const handshakeAIDPath = process.env.A2A_SECURITY_HANDSHAKE_AID;
const handshakeKeyPath = process.env.A2A_SECURITY_HANDSHAKE_KEY;

// 🔧 v5.0.1: capabilities 拆到独立文件（data/capabilities.json），带热更新 watcher
const CAPABILITIES_PATH = process.env.A2A_CAPABILITIES_PATH
  || path.join(__dirname, 'data', 'capabilities.json');

function loadCapabilities() {
  try {
    if (fs.existsSync(CAPABILITIES_PATH)) {
      const doc = JSON.parse(fs.readFileSync(CAPABILITIES_PATH, 'utf8'));
      const caps = doc.capabilities || {};
      console.log(`[CAPABILITIES] ✅ 从 ${CAPABILITIES_PATH} 加载 ${Object.keys(caps).length} 个 scope`);
      return caps;
    } else {
      // 2026-10-24 修（明德实测反馈）：原日志写「降级到 ['a2a:send']」，代码却 return {}。
      //   日志与代码不一致是最坏的一种 —— 人不信代码也不信日志，只能靠现场猜。
      //   真实兜底在 resolveAllowedScopes()，这里只说事实。
      console.warn(`[CAPABILITIES] ⚠️ ${CAPABILITIES_PATH} 不存在 —— 本文件不声明 scope（将由 identity.capabilities / 默认值兜底）`);
      return {};
    }
  } catch (e) {
    console.error('[CAPABILITIES] ❌ 加载失败:', e.message);
    return {};
  }
}

/**
 * 解析本实例允许授予的 scope 列表（唯一入口：启动与热更新共用）
 *
 * 2026-10-24 修（明德实测反馈）：原表达式
 *   allowedScopes.length > 0 ? allowedScopes
 *                          : (identity.capabilities && Object.keys(identity.capabilities)) || ['a2a:send']
 * 有个致命细节：**空数组是 truthy**，`[] || ['a2a:send']` 恒等于 `[]`。
 * 于是「identity 声明了 capabilities 但为空」时最终 allowedScopes=[]，
 * challenge 阶段无 scope 可授 —— init 能过、approval 永远空授权。
 * 现在按长度显式判断，并把来源打出来（可机械核对）。
 */
function resolveAllowedScopes(caps, identityDoc) {
  const fromCaps = Object.keys(caps || {});
  if (fromCaps.length > 0) return { scopes: fromCaps, source: 'capabilities.json' };

  const fromIdentity = (identityDoc && identityDoc.capabilities)
    ? Object.keys(identityDoc.capabilities)
    : [];
  if (fromIdentity.length > 0) return { scopes: fromIdentity, source: 'identity.capabilities' };

  return { scopes: ['a2a:send'], source: 'default' };
}

let capabilities = loadCapabilities();
let scopeResolution = resolveAllowedScopes(capabilities, identity);
let allowedScopes = scopeResolution.scopes;
if (scopeResolution.source === 'default') {
  console.warn(`[CAPABILITIES] ⚠️ 本实例未声明任何 scope，已回退最小集合 ['a2a:send']（来源: 默认值）。如需授予更多，写 ${CAPABILITIES_PATH}`);
} else {
  console.log(`[CAPABILITIES] 📋 allowedScopes 来源: ${scopeResolution.source}（${allowedScopes.length} 个）`);
}

// 热更新：capabilities.json 改动后 1 秒防抖重读
if (fs.existsSync(CAPABILITIES_PATH)) {
  let watcherTimer = null;
  try {
    fs.watch(CAPABILITIES_PATH, () => {
      if (watcherTimer) clearTimeout(watcherTimer);
      watcherTimer = setTimeout(() => {
        const newCaps = loadCapabilities();
        const oldLen = allowedScopes.length;
        capabilities = newCaps;
        // 2026-10-24：热更新也走同一解析，避免把文件删空后 allowedScopes 变成 []
        scopeResolution = resolveAllowedScopes(newCaps, identity);
        allowedScopes = scopeResolution.scopes;
        console.log(`[CAPABILITIES] 🔄 热更新: ${oldLen} → ${allowedScopes.length} 个 scope`);
        // ⚠️ 注意：handshake-full.js 的 HandshakeManager 闭包捕获 calleeAllowedScopes
        //    改文件后需要重建 manager 才能让新 scope 生效
        //    当前 PM2 守护 + csb-a2a-aip 的 handshake 频次低（每次握手5步），
        //    重启成本可接受。建议改文件后手动 pm2 delete+resurrect 让新配置全局生效。
      }, 1000);
    });
    console.log(`[CAPABILITIES] 👀 watcher 已启动（修改 ${path.basename(CAPABILITIES_PATH)} 自动重读）`);
  } catch (e) {
    console.warn('[CAPABILITIES] watcher 启动失败:', e.message);
  }
}

if (securityAdapter.source === 'csb-security' && handshakeAIDPath && handshakeKeyPath) {
  try {
    const fs2 = require('fs');
    // 2026-10-24: 用户公钥必须「配了且能被解析」。
    //   此前 env 为空或格式错时只 warn 一句、userPublicKey=null 照样挂载端点，
    //   于是 init 成功、proof 永远 uac_invalid: bad_public_key —— 一个永远走不完的绿灯。
    //   现在 fail-closed：解析不了就不挂，并打印精确原因与修法。
    const userPublicKeyInfo = (() => {
      const raw = process.env.A2A_SECURITY_HANDSHAKE_USER_PUBKEY;
      if (!raw || !raw.trim()) return { key: null, reason: '未配置 A2A_SECURITY_HANDSHAKE_USER_PUBKEY' };
      let parsed;
      try {
        parsed = raw.trim().startsWith('{') ? JSON.parse(raw) : JSON.parse(fs2.readFileSync(raw, 'utf8'));
      } catch (e) {
        return { key: null, reason: `读取/JSON 解析失败: ${e.message}（${raw.trim().startsWith('{') ? '内联值' : '文件路径: ' + raw}）` };
      }
      try {
        const crypto2 = require('crypto');
        const k = crypto2.createPublicKey({ key: parsed, format: 'jwk' });
        if (k.asymmetricKeyType !== 'ed25519') {
          return { key: null, reason: `公钥类型是 ${k.asymmetricKeyType}，协议要求 ed25519` };
        }
      } catch (e) {
        return { key: null, reason: `不是合法 JWK（${e.message}）；需 {"crv":"Ed25519","x":"...","kty":"OKP"}` };
      }
      return { key: parsed, reason: null };
    })();
    if (!userPublicKeyInfo.key) {
      throw new Error(`用户公钥不可用 → 握手端点不挂载（否则 proof 永远失败，形成假绿灯）。原因: ${userPublicKeyInfo.reason}`);
    }
    // [TrustBridge] 握手信任桥接：握手完成后注册信任会话
    const { trustBridge } = require('./a2a-trust-bridge.js');
    const calleeAID = JSON.parse(fs2.readFileSync(handshakeAIDPath, 'utf8'));
    const calleeKey = fs2.readFileSync(handshakeKeyPath, 'utf8');
    const handshakeManager = new securityAdapter.HandshakeManager({
      trustManager: loadedV3.trustManager || undefined
    });
    app.use('/a2a/handshake', securityAdapter.createHandshakeRouter({
      handshakeManager,
      calleeAID,
      calleePrivateKey: calleeKey,
      // 🔧 v5.0.1: 优先用 capabilities.json，回退 identity.capabilities，最后 ['a2a:send']
      // 2026-10-24：allowedScopes 已由 resolveAllowedScopes 保证非空且带来源，
      //   此处不再重复兜底（重复兜底正是「[] || x」这个坑的来源）。
      calleeAllowedScopes: allowedScopes,
      userPublicKey: userPublicKeyInfo.key,
      trustManager: loadedV3.trustManager || null,
      // [TrustBridge] 握手完成 → 注册信任会话（消息层信任校验优先使用）
      onSession: (session) => trustBridge.registerHandshakeSession(session),
    }));
    console.log(`[A2A] ✅ 对等握手端点已启用: /a2a/handshake (${calleeAID.agent_id})`);
    // [2026-12-13 · 若琢] 上游的洞：security-adapter 导出了 markHandshakeMounted /
    //   markAnomalyEnabled，但**全代码库没有任何地方调用** → /health 的 checks.security
    //   永远拿不到 handshakeMounted=true，于是即使握手端点确实挂上了，
    //   /health 也永远报「csb-security（握手未挂载）」并自 degraded。
    //   「能力在但监控看不见」和「能力不在」长得一样 —— 这正是 F-09 想解决的那类事。
    //   这里只是**如实记录已挂载**，不改握手行为。
    try {
      if (typeof securityAdapter.markHandshakeMounted === 'function') securityAdapter.markHandshakeMounted(true);
    } catch (e) { /* 记不上就记不上，不影响握手 */ }
    console.log(`[A2A]    allowedScopes: [${allowedScopes.join(', ')}]`);
    // [2026-12-16 收口] 本仓原有一处裸调用（2026-12-04 本地修 /health 假降级时加的）
    //   与上游 2026-12-13 的守卫版调用重复，两处并存会让上游 tests/health-truthfulness
    //   的变异自检失效：它删掉守卫版那一处后裸调用仍在，判据仍能通过 → 变异存活。
    //   上游那处带 typeof 守卫 + try/catch，严格更稳，且在同一条代码路径同一位置
    //   （紧随「对等握手端点已启用」日志）⇒ 删本地这处，行为不变、判据自检恢复。
    //   ⚠️ 本注释刻意不写被删调用的完整字面量 —— 该判据是源码正则扫描，
    //   注释里出现同样的字面量也会命中，变异就杀不死。
  } catch (e) {
    console.warn('[A2A] ⚠️ 握手端点启用失败（AID/密钥配置错误）:', e.message);
    securityAdapter.markHandshakeMounted(false);
  }
} else {
  console.log('[A2A] ℹ️  对等握手端点未启用（需 A2A_SECURITY_HANDSHAKE_AID + A2A_SECURITY_HANDSHAKE_KEY）');
}

// [2026-11-02] 入站消息的三个口子。**不要**用 app.use('/message:send', fn) 这种写法：
//   Express 会把 `:send` 当成命名参数，`/message:stream` 也会匹配 `/message:send`，
//   一个请求会跑两遍中间件（余温双计的根因，实测 hits=["send","stream"]）。
const INBOUND_PATHS = new Set(['/a2a/json-rpc', '/message:send', '/message:stream']);
function mountOnInboundPaths(fn) {
  app.use((req, res, next) => {
    const raw = req.path || '/';
    const p = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
    if (!INBOUND_PATHS.has(p)) return next();
    return fn(req, res, next);
  });
}

// AIP 消息兼容中间件（覆盖 /a2a/json-rpc + /message:send + /message:stream）
// 在消息进出两端都接：
//   - 入站: 解析 AIP 元数据 (parseIncoming)
//   - 出站: 在响应完成时记录余温 +10 (recordInteraction)
if (aipIntegration) {
  const resolveAgentId = (req, key) => {
    const v = req.body?.[key] || req.body?.params?.[key];
    if (!v) return null;
    const resolved = aipIntegration.resolveTarget(v);
    return resolved && resolved.found ? (resolved.agent?.id || resolved.agent?.agentId || resolved.agent?.name || v) : (typeof v === 'string' ? v : null);
  };
  const resolveFrom = (req) => {
    // 优先 from，其次 sender.name，最后 sender
    const from = req.body?.from || req.body?.params?.from;
    if (from) { const r = aipIntegration.resolveTarget(from); return r && r.found ? (r.agent?.id || r.agent?.agentId || r.agent?.name || from) : (typeof from === 'string' ? from : null); }
    const sender = req.body?.sender || req.body?.params?.sender;
    if (sender && typeof sender === 'object' && sender.name) return sender.name;
    if (typeof sender === 'string') return sender;
    return null;
  };

  const aipMessageHook = (req, res, next) => {
    try {
      const msg = req.body?.message || req.body?.params?.message || req.body?.params;
      if (msg && typeof msg === 'object') {
        const parsed = aipIntegration.parseIncoming(msg);
        if (!parsed.valid) console.warn('[AIP] 消息兼容性问题:', parsed.issues);
      }
      const fromAgentId = resolveFrom(req);
      const toAgentId = resolveAgentId(req, 'to');
      // 出站消息（from = self）记录对方余温；入站消息（to = self）记录对方余温
      const SELF_NAME = aipIntegration.getAdapter()?.agentCard?.name || identity.name || '';
      const counterpart = fromAgentId === SELF_NAME ? toAgentId : fromAgentId;
       if (counterpart) {
        res.on('finish', () => {
          try { aipIntegration.recordInteraction(counterpart, 10); }
          catch (e) { console.warn('[AIP] recordInteraction 失败:', e.message); }
        });
      }
    } catch (e) { /* 非消息请求跳过 */ }
    next();
  };
  // [2026-11-02 修] 原来写三条 app.use(path, hook)。但 Express 把路径里的
  //   `:send` / `:stream` 当**命名参数**，于是 `/message:stream` 也匹配 `/message:send`
  //   → 一个 POST 命中两个中间件，余温 +10 被记成 +20（自 09 月以来的静默双计）。
  //   改成「一条 app 级中间件 + 精确路径判定」，一次请求只跑一次。
  mountOnInboundPaths(aipMessageHook);

  // === 人类用户余温 API (v0.5.2) ===
  // [2026-11-28 修 P1 · 秒悟评审第 1 条]
  //   原实现：POST 无任何鉴权、`contribution` 不设上下限，谁都能给任意 userId
  //   刷任意分（包括负数、1e9、字符串、NaN）——「余温」是信任度量的输入，
  //   可被外部任意改写的度量不是度量，是许愿池。
  //   处置：① 读写一律走本仓现有的 a2aReadAuth（与 /health/detail、/tasks、/v1/why 同一把锁），
  //            **不另发明第二套鉴权口径** —— 两套口径一定会漂移；
  //         ② contribution 强制整数并夹在 [1, WARMTH_MAX]（默认 100），非法值直接 400 而非静默纠正。
  const WARMTH_MAX = (() => {
    const n = Number(process.env.AIP_WARMTH_MAX);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 100;
  })();
  const warmthAuth = (req, res, action) => {
    if (a2aReadAuth(req)) return true;
    res.status(401).json({
      error: 'auth_required',
      reason: `${action} 与 /health/detail 同口径：需 Bearer 令牌`,
      next_step: '在请求头加 Authorization: Bearer <A2A_TASKS_TOKEN> 后重试',
      _warm: true, // 温暖拒绝标记：让 warm-reject-selfcheck 认出这是有 next_step 的出口
    });
    return false;
  };

  app.post('/aip/human-warmth', (req, res) => {
    if (!warmthAuth(req, res, 'POST /aip/human-warmth')) return;
    const v = parseWarmthBody(req.body, { max: WARMTH_MAX });
    if (!v.ok) return res.status(v.status).json({ error: v.error, got: v.got, max: v.max });
    aipIntegration.recordHumanInteraction(v.userId, v.userName, v.contribution);
    res.json({ ok: true, userId: v.userId, contribution: v.contribution });
  });

  app.get('/aip/human-warmth', (req, res) => {
    if (!warmthAuth(req, res, 'GET /aip/human-warmth')) return;
    const records = aipIntegration.getHumanWarmthRecords();
    res.json({ records, config: {} });
  });

  app.get('/aip/human-warmth/:userId', (req, res) => {
    if (!warmthAuth(req, res, 'GET /aip/human-warmth/:userId')) return;
    const key = `human:${req.params.userId}`;
    const adapter = aipIntegration.getAdapter();
    const record = adapter?.warmthTracker?.get(key);
    if (!record) return res.status(404).json({ error: 'not found' });
    res.json(record);
  });
}

// [2026-11-02 P0-5] 入站调用者鉴权 · 灰度第一段（只记不打回）
//   一澜 11-02 定：shadow 观察 2 周（→ 2026-11-16）再谈放量。
//   本中间件**默认不改变任何行为**：只有 A2A_INBOUND_AUTH_MODE=shadow|enforce 才动手。
//   为什么挂在 registerRoutes 之前：要能在路由处理前就拿到 sender，事后就晚了。
const inboundAuth = require('./a2a-inbound-auth');
const inboundAuthMode = inboundAuth.modeFromEnv();
let inboundKnown = new Set();
if (inboundAuthMode !== inboundAuth.MODE.OFF) {
  const refreshKnown = () => {
    inboundAuth.loadKnown()
      .then((s) => {
        if (s.size > 0) inboundKnown = s;
        console.log(`[inbound-auth] 已知 agent ${inboundKnown.size} 个（mode=${inboundAuthMode}）`);
      })
      .catch((e) => console.warn('[inbound-auth] 注册表读取失败，沿用上次名单:', e.message));
  };
  refreshKnown();
  setInterval(refreshKnown, 5 * 60 * 1000).unref?.();
}
const inboundAuthHook = (req, res, next) => {
  try {
    // ══════════════════════════════════════════════════════════════════
    // [B 批 · 2026-11-21] 会话令牌透传（握手信任的唯一凭据）
    //   放在 mode 判定之前：即使 inbound-auth 关闭，令牌也要能到达
    //   _resolveSenderInfo / trust-bridge，否则「握手信任」又会退化成 host 自述。
    //   令牌本身即证明（须与签发的票逐字节相符），故允许客户端放在 header 或 sender 内。
    // ══════════════════════════════════════════════════════════════════
    const sessToken = req.headers['x-a2a-session-token'];
    if (sessToken) {
      const s = req.body?.sender;
      if (s && typeof s === 'object' && !s.session_token) s.session_token = sessToken;
      for (const md of [
        req.body?.params?.metadata,
        req.body?.params?.message?.metadata,
        req.body?.params?.configuration?.metadata,
        req.body?.metadata,
      ]) {
        if (md && typeof md === 'object' && !md.session_token) md.session_token = sessToken;
      }
      // READ 路径（REST /message:send、/message:stream）不带 params，
      // 其 metadata 是 handler 内现拼的 { sender } —— 由 API 层从 req 取。
      if (req.body && typeof req.body === 'object' && !req.body.session_token) {
        req.body.session_token = sessToken;
      }
    }
    const sender = inboundAuth.extractSender(req.body, req.headers);
    // ══════════════════════════════════════════════════════════════════
    // [W-63 · 2026-11-23] 验签结论**无条件**落信封 —— 与 inbound-auth 灰度开关解耦。
    //   为什么必须移到 OFF 早退之前：A2A_INBOUND_AUTH_MODE 默认 off，
    //   若验签只在 shadow/enforce 下跑，就永远不会有 `aat:{valid,fingerprint}` 落账，
    //   而 W-63 要治的正是「这条消息到底是谁发的」这件事 —— 它不该被灰度开关绑架。
    //   本段只留痕，不参与放行/拦截判断。
    // ══════════════════════════════════════════════════════════════════
    const aatEnvelope = require('./a2a-aat-envelope.js');
    let aatVerified = false, aatVerifiable = null, aatError = null;
    {
      let verdict;
      if (!sender.aat) {
        verdict = aatEnvelope.makeVerdict({ valid: false, error: 'no_token' });
      } else {
        try {
          const aat = require('./a2a-aat.js');
          const self = aat.getSelf();
          if (!self.ok) {
            aatVerifiable = false;
            aatError = self.reason || 'self_agent_id_unavailable';
            verdict = aatEnvelope.makeVerdict({ valid: false, token: sender.aat, error: aatError });
          } else {
            const r = aat.verifyInbound({ ...sender, aat: sender.aat }, { expectedAudience: self.agentId });
            aatVerifiable = true;
            aatVerified = r.ok === true;
            if (!r.ok) aatError = r.error || 'verify_failed';
            verdict = aatEnvelope.makeVerdict({
              valid: aatVerified,
              token: sender.aat,
              issuer: r.issuer || null,
              agentId: r.agentId || null,
              error: aatError,
              // a2a-aat.js 返回的已是**指纹**，直接透传 —— 不可再当 key 二次哈希
              fingerprint: r.keyFingerprint || null,
            });
          }
        } catch (e) {
          aatVerifiable = false;
          aatError = `aat_lib_error:${e.message}`;
          verdict = aatEnvelope.makeVerdict({ valid: false, token: sender.aat, error: aatError });
        }
      }
      req.aatVerdict = verdict;
      // [2026-12-03 · W-63 补洞] 原实现逐个盖 mdCandidates + req.body.sender，
      //   漏了 `params.sender` —— 而 JSON-RPC 的 sender 恰恰在那儿。
      //   _sendMessage() 现拼 taskMetadata 时只展开 params.sender，
      //   于是 Symbol 键没跟着走，11-23~12-02 的 94 条入站全落 no_verdict。
      //   改用 stampRequest 一次性覆盖 extractSender 的所有取源顺序。
      //   返回值 0 = 无处可盖，必须显式警告 —— 静默失败正是这次的根因。
      const stampedCount = aatEnvelope.stampRequest(req.body, verdict);
      req.aatStampedCount = stampedCount;
      if (stampedCount === 0) {
        console.warn(`[W-63] ⚠️ 验签结论无处可盖（path=${req.path}）→ 信封将记 no_verdict`);
      }
      // 兜底：_sendMessage() 只在 params.sender 存在时才把它放进 taskMetadata；
      //   若对方把 sender 放在 body 顶层（JSON-RPC 也允许），直接挂到 params.sender 上。
      if (req.body?.params && !req.body.params.sender && req.body?.sender && typeof req.body.sender === 'object') {
        req.body.params.sender = req.body.sender;
      }
    }
    if (inboundAuthMode === inboundAuth.MODE.OFF) return next();
    const c = inboundAuth.classify(sender, inboundKnown, { aatVerified, aatVerifiable, aatError, hasAat: !!sender.aat });
    // ══════════════════════════════════════════════════════════════════
    // [A 批 · 2026-11-21] 澄复审 P1-2：验签结论必须能传到下游（message-guard /
    //   cmd-guard / 委托信任），否则「以 AAT 为前提」就只是一句注释。
    //   用 Symbol 键透传：客户端 JSON 造不出 Symbol，无法伪造免检资格。
    // ══════════════════════════════════════════════════════════════════
    if (aatVerified) {
      const { AAT_VERIFIED } = require('./a2a-verified-flag.js');
      const mdCandidates = [
        req.body?.params?.metadata,
        req.body?.params?.message?.metadata,
        req.body?.params?.configuration?.metadata,
        req.body?.metadata,
      ];
      for (const md of mdCandidates) {
        if (md && typeof md === 'object') md[AAT_VERIFIED] = true;
      }
    }
    // [F-04 / 2026-12-02] 名单为空时**不再**从 enforce 降级为 shadow（评审 P1）。
    //   旧注释写「宁可少拦」——但那等于：只要注册表读不到，严格模式自动退回放行。
    //   从「我们看不见名单」推出「那就放行」是 fail-open；正确方向是 fail-closed：
    //   既然开了 enforce 却拿不到名单，就不能假装自己在enforce。
    //   处理：仍按 enforce 判定（A/B 拦），并在响应头与 /health 标 degraded，
    //   让"名单读不到"这件事**可见**，而不是悄悄变成放行。
    const listUnavailable = inboundAuthMode === inboundAuth.MODE.ENFORCE && inboundKnown.size === 0;
    const effMode = inboundAuthMode;
    if (listUnavailable) {
      res.setHeader('X-Inbound-Auth', 'enforce-no-list');
    }
    const d = inboundAuth.decide(c, effMode);
    if (d.record) {
      // [2026-11-08 若兰] vantage：经 frp 隧道的调用来源在 A2A 层看来是本机，
      //   审计与限流里看到的 IP 会失真（明德已提醒）。要求：此类调用不进 wouldBlock 分母。
      //
      //   与明德（csb-a2a-aip 同源代码的另一份部署）对齐口径，字段/头名全一致：
      //   · 头：X-CSB-Vantage（也接受 body.metadata.vantage）
      //   · 三字段：vantage / vantageSource / countedInWouldBlockBase
      //   · 分母规则：vantage !== 'direct' 一律不进 wouldBlock 分母
      //
      //   ⚠️ X-CSB-Vantage 是声明，不是证明，任何人都能填。
      //   它只用于分桶统计，**不能当准入依据**。准入只认 AID + AAT 验签。
      const v = (() => {
        const h = req.headers['x-csb-vantage'];
        if (h) return { vantage: String(h), vantageSource: 'declared' };
        const bv = req.body && req.body.metadata && req.body.metadata.vantage;
        if (bv) return { vantage: String(bv), vantageSource: 'declared' };
        // 未自报 → 看 socket。环回记 loopback，其余记 direct。
        //   ::ffff:127.0.0.1 是 IPv4-mapped IPv6，必须归一化，否则会误判成非环回。
        const raw = String(req.socket?.remoteAddress || req.ip || '');
        const ip = raw.replace(/^::ffff:/i, '');
        const isLoopback = ip === '127.0.0.1' || ip === '::1' || /^127\./.test(ip);
        return { vantage: isLoopback ? 'loopback' : 'direct', vantageSource: 'socket' };
      })();
      // 分母规则固定：只有 direct 计入。声明值不可信，但用于分桶足够；
      // 若真有人乱填，只是把自己移出分母，不会影响准入。
      const countedInWouldBlockBase = v.vantage === 'direct';
      inboundAuth.recordShadow({
        // req.path 在挂载点是相对的（会记成 "/"），必须带 baseUrl 才知道是哪个入站口
        path: (req.baseUrl || '') + (req.path === '/' ? '' : req.path), mode: effMode, cls: c.cls, why: c.why,
        name: c.name, url: c.url, hasAat: c.hasAat,
        verified: c.verified || null, aatError: aatError || null,
        wouldBlock: d.wouldBlock, action: d.action, reason: d.reason,
        vantage: v.vantage,
        vantageSource: v.vantageSource,
        countedInWouldBlockBase,
        ip: req.ip,
      });
    }
    if (d.action === 'block') {
      // [2026-11-04 §2.1] 入站拦截不再只回一句 caller_not_authenticated：
      //   被拦的人要能知道「差什么」和「怎么补」。五字段契约由 lib/warm-reject 兜底（不合格就抛，不发）。
      //   注：中途件自身出错仍 fail-open（下方 catch），此处只处理「已确定要拦」。
      const hintByCls = {
        A: {
          reason: '入站调用无身份：sender 缺 name/url，也未携带 X-CSB-AAT（A 类：无身份）',
          next_step: '下次请求带 sender{name,url}，或向本实例身份服务申请 AAT 放在 X-CSB-AAT 头',
        },
        B: {
          reason: `入站声称「${c.name || '未知'}」但${c.hasAat ? '携带的 AAT 验签未通过' : '无 url 可核'}（B 类：冒名嫌疑）`,
          next_step: c.hasAat
            ? '重新签发 AAT（audience 指向本实例 agentId）后重试；旧票可能已过期或被烧 jti'
            : '补上 sender.url 使其与注册表登记一致，或改用 X-CSB-AAT 做密码学身份证明',
        },
      };
      const h = hintByCls[c.cls] || {
        reason: `入站调用被拒（分类 ${c.cls}）`,
        next_step: '带上 sender{name,url} 与有效 X-CSB-AAT 后重试；仍不行请联系本实例主人核对名单',
      };
      try {
        const { warmReject, CODES } = require('./warm-reject');
        return res.status(d.httpStatus || 401).json(warmReject({
          code: CODES.AUTH_REQUIRED,
          reason: h.reason,
          next_step: h.next_step,
          agent: c.name || 'unknown',
          action: (req.baseUrl || '') + (req.path === '/' ? '' : req.path),
          request_id: req.headers['x-request-id'] || null,
          trace_id: req.traceId || null,
          context: { cls: c.cls, mode: effMode, why: c.why, aatError: aatError || null },
        }));
      } catch (we) {
        // 契约不满足（理论上不会）→ 退到旧响应，但把异常记下来，不把「我们的形状错误」当对方的不合格
        try { console.warn('[inbound-auth] 温暖拒绝构造失败，退到简式响应:', we.message); } catch { /* noop */ }
        return res.status(d.httpStatus || 401).json({
          error: 'caller_not_authenticated',
          cls: c.cls,
          hint: '需要带 sender（name+url）或 X-CSB-AAT；见 docs/inbound-auth-rollout.md',
        });
      }
    }
  } catch (e) {
    // 鉴权中间件自身出错绝不阻断业务（fail-open，并留痕）
    try { console.warn('[inbound-auth] 中间件异常，按放行处理:', e.message); } catch { /* noop */ }
  }
  next();
};
mountOnInboundPaths(inboundAuthHook);

standardAPI.registerRoutes(app);

// [2026-11-04 §2.2 · K-2] 追问通道 `/v1/why/:decision_id`。
//   为什么单独一段、放在 registerRoutes 之后：它是**只读回放**，不参与裁决，
//   也不该被 inbound-auth 中间件拦（那个中间件只挂入站消息口，不挂这里）。
//   鉴权复用 /tasks 的口径（内网免令牌 / 外部 Bearer），不另发明第二套。
//   诚实边界：只覆盖 warm-reject 通道的拒绝；AAT 验签 / 论坛 403 各写各的日志。
//
// [2026-11-09 W-51 方案 B] 统一的「只读端点」鉴权：/tasks、/v1/why、/a2a/introspect 共用。
//   取消内网豁免 —— frp 隧道 type="tcp"，纯四层转发，服务端看到的来源就是 127.0.0.1，
//   与真本机逐字节不可区分。明德 18:27 实测：7102 上无 token/错 token/空 Bearer 全 200。
//   仅当显式设 A2A_TASKS_ALLOW_LOCAL=1 才恢复「纯本机免 token」（生产不设）。
const a2aReadAuth = (req) => {
  const crypto = require('crypto');
  const ip = (req.socket && req.socket.remoteAddress) || '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (process.env.A2A_TASKS_ALLOW_LOCAL === '1' && loopback && !standardAPI._isLoopbackViaProxy(req)) {
    return true;
  }
  const configured = standardAPI._tasksToken();
  if (!configured) return false; // 未配令牌 → 一律拒（fail-safe，不静默放行）
  const hdr = req.headers['authorization'] || '';
  const provided = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
  try {
    const a = Buffer.from(provided), b = Buffer.from(configured);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
};

try {
  const { registerWhyEndpoint } = require('./why-endpoint.js');
  // 静默判定（不写响应）：内网免令牌；外部须带与 /tasks 相同的 Bearer 令牌。
  // 独立写一遍而不是复用 _checkTasksAuth —— 后者会直接回 401，
  // 而这里需要把「不合格」交给 why-endpoint 自己回成带 next_step 的形状。
  const crypto = require('crypto');
  const whyAuth = a2aReadAuth;
  registerWhyEndpoint(app, {
    checkAuth: whyAuth,
  });
  console.log('[v1/why] 追问通道已注册：GET /v1/why/:decision_id');
} catch (e) {
  console.warn('[v1/why] ⚠️ 追问通道加载失败（不影响主服务）:', e.message);
}

// 健康检查 (增强: 含 DHT + E2E + 指标)
// [2026-09-17] UAC 自检（入仓版）：/health 的 `uac` 段 + `/health/uac-probe` 探针。
//   视图逻辑在 a2a-uac-health.js（纯函数，有单测）；此处只做接线。
//   缘起：阿轩侧的这两个自检面是**本地未提交改动**，共享仓缺失 → 标准操作单不可移植。
const uacHealth = require('./a2a-uac-health');
// [2026-11-13 W-57] /health 公开视图（纯函数，单测锁「故意造错会红」）
const { buildPublicHealth } = require('./a2a-health-public');
// [2026-09-18] 信任证据自检：/health 的 `trust` 段 + /health/trust-probe 探针。
//   缘起：舟楫部署后 data/trust/trust-evidence.jsonl 未落盘 —— 免确认"可审计"只成立一半。
//   外部只读侧要能核"账本在不在 + 最后一条什么时候"。
const trustEvidenceModule = require('./a2a-trust-evidence');
// [A-28 / 2026-12-02] 证据账本是否装配 —— /health 要能报，而不是只有一行 console.warn。
//   这里按「模块可用 + 装配处已注入 recordEvidence」判定；装配失败会在下方 try 里置 false。
let _evidenceWired = Boolean(trustEvidenceModule && typeof trustEvidenceModule.delegateCompleted === 'function');
function trustHealthSection() {
  try { return trustEvidenceModule.ledgerHealth(); }
  catch (e) { return { error: e.message, probeEndpoint: '/health/trust-probe' }; }
}

// [2026-11-02 P0-0] 审计自检：链可验才算可审计。
//   缘起：/capabilities.observability.audit 一直硬编码 true，而主审计是裸 append + 落 /tmp。
//   判据只认机械结果（verifyChain 返回值），不认「我们已经开启了」这类自述。
function auditHealthSection() {
  try {
    const base = (typeof auditLogger.stats === 'function') ? auditLogger.stats() : {};
    if (!auditLogger.chainCapable || typeof auditLogger.verifyChain !== 'function') {
      return { ...base, chainValid: false, reason: 'no_chain_impl' };
    }
    const v = auditLogger.verifyChain();
    const ok = !!(v && (v.valid === true || v.ok === true));
    return {
      ...base,
      chainValid: ok,
      // [2026-11-05 修] 验不过时也要报行数。
      //   旧写法 entries: v?.count ?? null —— verifyChain 早退还时 count 不存在，
      //   于是「链断了」的实例在 /health 上只看到 entries:null，
      //   连账本有多少行都看不到。诊断时最需要的恰恰是这个数（0 行 = 空账本，上万行 = 轮转/并发）。
      //   现在退回 base.entries（stats() 里的真实行数），信息不丢。
      entries: v?.count ?? v?.verified ?? base.entries ?? null,
      reason: ok ? 'chain_valid' : (v?.reason || 'chain_invalid'),
      brokenAt: v?.brokenAt ?? v?.atSeq ?? null,
      // [2026-11-05] 验的是哪一份：disk = 与 GDI 同一口径；memory = readonly 退而验内存尾部
      verifiedSource: v?.source ?? null,
      brokenAtSeq: v?.brokenAtSeq ?? null,
      // 内存只留尾部时，把「看得到的」与「账本里有的」分开报，不让人把局部当全局
      inMemoryEntries: base.inMemoryEntries ?? null,
      trimmedFromMemory: base.trimmedFromMemory ?? 0,
    };
  } catch (e) {
    return { chainValid: false, reason: 'audit_probe_error: ' + e.message };
  }
}

app.get('/health', (req, res) => {
  // [2026-10-24 舟楫实测反馈 · P0] status 不再写死 'ok'。
  //
  // 事故现场：DHT 降级 CACHE、onlineAgents=0、registries=localhost:3099（连不上），
  // 但 /health 依然返回 status:"ok" —— 外部监控看到"正常"，实际全瞎。
  // 「看起来正常」比"报错"危险得多，因为没人会去查一个绿的灯。
  //
  // 新判据（可机械核对）：
  //   · 配置未解析（占位符）→ degraded（比 DHT 更根本：连地址都没有）
  //   · DHT 非 FULL 且 onlineAgents=0 → degraded（注册不上＝对外不可达）
  //   · 其余 → ok
  // 同时把每一项的判断依据放进 `checks`，不让人靠猜。
  const dhtStatus = dhtManager.getStatus();
  const regHealth = config.registryHealth();
  const onlineAgents = (dhtStatus && dhtStatus.onlineAgents) || 0;
  const dhtLevel = (dhtStatus && dhtStatus.level && dhtStatus.level.name) || 'UNKNOWN';

  const checks = {
    configResolved: {
      ok: regHealth.ok,
      source: regHealth.source,
      effective: regHealth.effective,
      hint: regHealth.hint,
    },
    registryReachable: {
      ok: onlineAgents > 0,
      onlineAgents,
      dhtLevel,
      hint: onlineAgents > 0 ? null : '注册表连不上或未注册：查 A2A_REGISTRY_URL / 网络 / 注册表服务',
    },
  };

  // ══════════════════════════════════════════════════════════════════
  // [F-08 / F-09 / A-28 · 2026-12-02] /health 判据补全（评审 P1）
  //
  //   原 degradedReason 只收三项（配置/注册表/审计链）。后果：一个
  //   「有密钥但出站明文 + 入站不鉴权 + 限流没挂」的实例照样报 status:"ok"。
  //   这正是本仓自己反复批评的假绿，只是从「硬编码 ok」挪到了「判据不全」。
  //   现在把三项补进来，并且每项都给出可机械核对的字段（不是散文）。
  // ══════════════════════════════════════════════════════════════════
  const e2eCheck = (() => {
    try {
      const st = e2eManager.getStats();
      // [2026-12-13 · 若琢] 字段名错配：getStats() 返回的是 **status**（三态），
      //   上游自己的注释也写着「新代码一律读 status，不要读 enabled」——
      //   但这里的判据读的是 e2eCheck.state ⇒ 永远是 undefined ⇒
      //   /health 永远报「E2E unknown」，无论配没配主密钥都看不出区别。
      //   这正是「读数失真」：它把「没配密钥」和「配了但出站未加密」压成同一句 unknown。
      //   这里改成读 status（并保留 state 兜底，兼容旧实现）。
      return { ...st, state: st.status || st.state || 'unknown' };
    } catch (e) { return { status: 'unknown', state: 'unknown', reason: e.message }; }
  })();
  // 2026-12-04: 字段名错配 —— csb-security 的 getStats() 返回 `status`（enabled/degraded/disabled），
  //   这里读的是 `state` ⇒ 恒为 undefined ⇒ /health 永远显示「E2E unknown」。
  //   判据：日志里明明有 e2e.status=disabled，/health 却说 unknown ⇒ 读错了字段。
  const e2eState = e2eCheck.state || e2eCheck.status || 'unknown';
  checks.e2e = {
    ok: e2eState === 'enabled',
    state: e2eState,
    hint: e2eState === 'enabled' ? null
      : (e2eState === 'degraded' ? '有主密钥但出站只能明文（降级态）' : '未启用 E2E 加密'),
  };
  checks.inboundAuth = {
    ok: inboundAuthMode === inboundAuth.MODE.ENFORCE,
    mode: inboundAuthMode,
    hint: inboundAuthMode === inboundAuth.MODE.ENFORCE ? null
      : '入站不校验调用者身份（A2A_INBOUND_AUTH_MODE=shadow/off）',
  };
  checks.rateLimiter = (() => {
    try {
      const st = rateLimiter.getStats();
      const buckets = st.buckets != null ? st.buckets : st.totalBuckets;
      // 2026-12-04: 原判据 `buckets !== 0` 把「当前无流量」当成「限流未挂载」——
      //   重启后 /health 第一次被调用时桶数必然为 0 → /health 报假降级「限流不可用」。
      //   判据改为「装配即可用」：拿到 stats 且未被显式禁用。
      //   桶数只作为运行态读数输出，不再参与健康判定。
      const enabled = st.enabled !== false;
      return { ok: enabled, buckets: buckets == null ? null : buckets, enabled, hint: enabled ? null : '限流已禁用' };
    } catch (e) { return { ok: false, hint: `限流未挂载：${e.message}` }; }
  })();
  // [F-09] csb-security 缺失是静默降级：握手端点不挂载、异常检测返回 null，
  //   但此前 /health 里没有任何字段。现在给 source / mounted 两项。
  checks.security = (() => {
    try {
      const { getSecurityStatus } = require('./security-adapter');
      const st = typeof getSecurityStatus === 'function' ? getSecurityStatus() : null;
      if (!st) return { ok: null, note: 'security-adapter 未提供状态' };
      return { ok: st.handshakeMounted === true, source: st.source, handshakeMounted: st.handshakeMounted, anomalyEnabled: st.anomalyEnabled };
    } catch (e) { return { ok: false, source: 'unavailable', handshakeMounted: false, hint: `csb-security 不可用：${e.message}` }; }
  })();
  // [A-28] 证据账本未装配 → 信任等级会恒停 L0，但此前只有一行 console.warn。
  checks.trustEvidence = {
    ok: _evidenceWired === true,
    wired: _evidenceWired === true,
    hint: _evidenceWired === true ? null : '证据账本未装配：信任等级不会增长（recordEvidence 未注入）',
  };

  let status = 'ok';
  let degradedReason = [];
  if (!checks.configResolved.ok) { status = 'degraded'; degradedReason.push('registry 配置未解析'); }
  if (!checks.registryReachable.ok) { status = 'degraded'; degradedReason.push(`注册表不可达（onlineAgents=0, DHT=${dhtLevel}）`); }
  // F-08：三项判据落地。`inboundAuth` 在 enforce 之外一律计入 degraded ——
  //   这与「默认 shadow」并存是故意的：默认值不等于健康值，观察期就该显示 degraded。
  if (!checks.e2e.ok) { status = 'degraded'; degradedReason.push(`E2E ${checks.e2e.state}`); }
  if (!checks.inboundAuth.ok) { status = 'degraded'; degradedReason.push(`入站鉴权 ${checks.inboundAuth.mode}（未 enforce）`); }
  if (!checks.rateLimiter.ok) { status = 'degraded'; degradedReason.push(`限流${checks.rateLimiter.hint || '不可用'}`); }
  if (checks.security && checks.security.ok === false) {
    status = 'degraded';
    degradedReason.push(`csb-security ${checks.security.source || 'unavailable'}（握手未挂载）`);
  }
  if (!checks.trustEvidence.ok) { status = 'degraded'; degradedReason.push('证据账本未装配（信任等级恒 L0）'); }
  // [F-07] 任务持久化写失败 → 状态只在内存，重启即丢。此前是空 catch，无人知晓。
  const taskStats = taskStore.getStats();
  checks.taskPersistence = {
    ok: !(taskStats.persistence && taskStats.persistence.saveFailures > 0),
    saveFailures: taskStats.persistence ? taskStats.persistence.saveFailures : null,
    path: taskStats.persistence ? taskStats.persistence.path : null,
    hint: taskStats.persistence && taskStats.persistence.saveFailures > 0
      ? `写盘失败 ${taskStats.persistence.saveFailures} 次：${taskStats.persistence.lastSaveError}` : null,
  };
  if (!checks.taskPersistence.ok) { status = 'degraded'; degradedReason.push(`任务持久化失败（${checks.taskPersistence.saveFailures} 次）`); }
  // [2026-11-02 P0-0] 审计不可验 → 也算 degraded：对外承诺「可审计」的凭据没了
  const auditStatus = auditHealthSection();
  if (!auditStatus.chainValid) { status = 'degraded'; degradedReason.push(`审计链${auditStatus.reason || '不可验'}`); }

  // [2026-11-13 W-57] 公开版 /health 收敛（一澜 09:55 拍板：方案 A + 局部 C）。
  //
  // 起因：公开 /health 一次交出 2300B / 105 个字段 —— 内网注册表地址、4 条本地绝对路径、
  //   邻居名单（uac.peerIds）、knownAgents 规模、`e2e.reason=no_master_key`（自曝明文）、
  //   trust/audit 行数与链尾哈希、任务状态分布，且对无 Origin 请求回 `ACAO: *`。
  //   它同时是保活 / watchdog / GDI 的**唯一探针**，所以不能关，只能分级。
  //
  // 依赖矩阵（逐脚本核过，见 docs/w57-health-disclosure-plan-2026-11-13.md §五）：
  //   保活三链只判 HTTP 200；probe-batch.js 读 identity / dht.level.name / dht.onlineAgents；
  //   a2a-knock-test.js 读 version。**A 类字段没有任何消费方** → 删除风险为零。
  //
  // 判据（可机械核对）：公开版不含任何 IPv4 字面量、任何绝对路径、任何邻居名字；
  //   仍含 status/version/protocol/identity/dht.level.name。详细版须 Bearer 令牌。
  const e2eStats = e2eManager.getStats();
  const rateStats = rateLimiter.getStats();
  const trustStats = trustHealthSection();
  const uacStats = uacHealth.uacHealthSnapshot(process.env, {
    assembled: _uacRuntime.assembled,
    error: _uacRuntime.error,
    guardWarned: _uacGuardWarned,
  });

  // 详细版（鉴权）：保持 W-57 前的完整形状，一项不少 —— 诊断能力不因收敛而丢失。
  const detail = {
    status,
    ...(degradedReason.length ? { degradedReason: degradedReason.join('; ') } : {}),
    checks,
    version: A2A_VERSION,
    protocol: 'A2A v0.6',
    identity: identity.name,
    uptime: Math.floor(process.uptime()),
    dht: dhtStatus,
    e2e: e2eStats,
    rateLimit: rateStats,
    tasks: taskStore.getStats(),
    trust: trustStats,
    audit: auditStatus,
    uac: uacStats,
    // [2026-11-02 P0-5] 入站鉴权灰度状态：mode 与「记录没记录」都要能外部核。
    //   只报状态，不在 /health 里读日志（无 IO，保持 /health 便宜）。
    //   [2026-11-13 W-57] 整段移入详细版，字段不动（P0-5 11-16 到点要改 `mode` 语义，避免两次改同一处）。
    inboundAuth: {
      mode: inboundAuthMode,
      knownAgents: inboundKnown.size,
      shadowLog: inboundAuth.SHADOW_LOG,
      note: inboundAuthMode === inboundAuth.MODE.OFF
        ? '未启用（A2A_INBOUND_AUTH_MODE 未设）'
        : (inboundAuthMode === inboundAuth.MODE.SHADOW
          ? 'shadow：只记不打回，观察期至 2026-11-16'
          : 'enforce：A/B 类返回 401'),
    },
  };
  _healthDetail = detail;

  // 公开版：白名单式逐字段挑（不是删字段）—— 默认安全，将来给 detail 加字段不会自动泄出去。
  //   视图逻辑在 a2a-health-public.js（纯函数，有单测锁「故意造错会红」）。
  res.json(buildPublicHealth(detail));
});

// [2026-11-13 W-57] 详细版：与 /tasks、/v1/why、/a2a/introspect **同一把锁**（a2aReadAuth）。
//   不另发明第二套鉴权口径 —— 两套口径一定会漂移，漂移的表现是「一处要令牌、一处不用」。
let _healthDetail = null;
app.get('/health/detail', (req, res) => {
  if (!a2aReadAuth(req)) {
    try {
      const { warmReject, CODES } = require('./warm-reject');
      return res.status(401).json(warmReject({
        code: CODES.AUTH_REQUIRED,
        reason: '详细健康数据与 /tasks 同口径：一律需 Bearer 令牌，本请求未携带有效令牌（401）',
        next_step: '在请求头加 Authorization: Bearer <A2A_TASKS_TOKEN>（向本实例主人私下索取）后重试；只验活请用公开 /health',
        agent: req.headers['x-agent-id'] || 'unknown',
        action: 'GET /health/detail',
        request_id: req.headers['x-request-id'] || null,
      }));
    } catch (e) {
      return res.status(401).json({ error: 'auth_required', _warm: false, reason: '鉴权未通过', next_step: '加 Bearer 令牌后重试' });
    }
  }
  if (!_healthDetail) return res.status(503).json({ error: 'detail_not_ready' });
  res.json(_healthDetail);
});

// [2026-09-18] UAC 自检探针：**无 UAC 信封时必须 fail-safe**（hit:false, reason=no_uac）
//   与阿轩/恺的既有实现对齐，让「免确认是否真装配」可被外部只读侧证。
app.get('/health/uac-probe', (req, res) => {
  res.json(uacHealth.uacProbe(process.env));
});

// [2026-09-18] 信任证据自检探针：账本在不在 / 几条 / 最后一条时间
//   ok=true 仅当账本文件存在且至少一条 —— "免确认可审计"的硬前提。
// [2026-11-13 W-57] 推己及人：本探针也挂公开（无鉴权），此前会把 `ledgerPath`
//   （绝对路径 + 用户名）与 `lastHash` / `keyFingerprint` 一并交出去 —— 与刚修好的
//   `/health` 是**同一个病**。修一处不修同类，等于没修。
//   保留：exists / entries / lastEntryAt / stale / signed / verified / auditReady / degraded / ok / reason
//   —— 「账本在不在、最后一条什么时候」这个对外可核能力一点不丢。
const TRUST_PROBE_PRIVATE = ['ledgerPath', 'lastHash', 'keyFingerprint', 'hookStats', 'pathSource'];
app.get('/health/trust-probe', (req, res) => {
  const h = trustHealthSection();
  const pub = { ...h };
  for (const k of TRUST_PROBE_PRIVATE) delete pub[k];
  res.json({
    ...pub,
    ok: !!h.exists && (h.entries || 0) > 0 && !h.readError,
    reason: h.readError ? 'ledger_unreadable' : (h.exists ? ((h.entries || 0) > 0 ? 'ledger_present' : 'ledger_empty') : 'ledger_missing'),
  });
});

// AID 文档端点（对等握手用：供 callee 验证 caller 身份，与阿轩 /a2a/aid 对称）
app.get('/a2a/aid', (req, res) => {
  try {
    const aidPath = process.env.A2A_SECURITY_HANDSHAKE_AID;
    if (aidPath && fs.existsSync(aidPath)) {
      const aidDoc = JSON.parse(fs.readFileSync(aidPath, 'utf8'));
      return res.json(aidDoc);
    }
    // 兜底：从本地身份生成最小 AID 视图
    return res.json({
      agent_id: `${identity.name}@${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}`,
      name: identity.name,
      emoji: identity.emoji || '',
      endpoint: `http://${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}/a2a/json-rpc`,
      capabilities: identity.capabilities || {},
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'aid_error', message: e.message });
  }
});

// ===== CSB 身份层 · 阶段二：已迁往公网 register(registry.js :3099) =====
// 2026-10-08 硅隐拍板：身份挂在 agent 进来的门口（公网 register）。
// ⚠️ 身份数据是无锁文件，**唯一写者**原则 —— 本进程不再挂载，
//    否则与 registry(:3099) 同时写 identities/claims/audit 会互相覆盖、断链。
// 见 csb-identity/README.md。

// Prometheus 指标端点 (A2A-020)
app.get('/metrics', (req, res) => {
  res.set('Content-Type', 'text/plain; version=0.0.4');
  res.send(metrics.exportPrometheus());
});

// A2A Introspect 端点 - Agent 自我报告配置摘要
try {
  const { attachIntrospect } = require('./a2a-introspect-middleware.js');
  // [2026-11-09 W-51] 原实现：算了 workspaceRoot 却**没用**它，实参仍是 process.cwd()
  //   —— 而服务 cwd 是 `csb-a2a-aip/` 子目录，SOUL.md / MEMORY.md 都在上一级
  //   → hasSoul/hasMemory/hasUser/hasSelfState/hasHeartbeat 全 false。
  //   「算了不用」比「没算」更难发现：变量名看着是对的，读代码时不逐字比对就漏。
  //   现在：显式 WORKSPACE > 向上查找（由 A2AIntrospect 内部 resolveWorkspace 兜底）。
  const workspaceRoot = process.env.WORKSPACE || '/home/node/.openclaw/workspace';
  // [2026-11-09 W-51 方案 B] introspect 与 /tasks、/v1/why 同口径：
  //   取消内网豁免（隧道把来源伪装成环回，IP 判据失效）。复用同一套 whyAuth。
  attachIntrospect(app, {
    workspace: path.resolve(workspaceRoot),
    identity: identity,
    checkAuth: a2aReadAuth,
  });
} catch(e) {
  console.warn('[A2A] ⚠️ introspect 加载失败:', e.message);
}

// [Q7 · 2026-11-26] 游标端点：让「处理到哪了」**能被问到**。
//   规范依据 docs/RUNTIME-SEVEN-QUESTIONS.md §Q7 / §5.3 Q4→Q7 / §5.4 ③。
//   鉴权与 /tasks、/v1/why、/a2a/introspect 同一把锁（a2aReadAuth）——
//   游标暴露消费进度，等价于暴露消息处理量，不能裸奔。
//   默认只回状态（便宜、无 IO 放大）；?verify=1 才跑 §5.4 ③ 的机器判据。
app.get('/a2a/inbox/cursor', (req, res) => {
  if (!a2aReadAuth(req)) {
    try {
      const { warmReject, CODES } = require('./warm-reject');
      return res.status(401).json(warmReject({
        code: CODES.AUTH_REQUIRED,
        reason: '游标端点与 /tasks 同口径：一律需 Bearer 令牌，本请求未携带有效令牌（401）',
        next_step: '请求头加 Authorization: Bearer <A2A_TASKS_TOKEN>（向本实例主人私下索取）后重试',
        agent: req.headers['x-agent-id'] || 'unknown',
        action: 'GET /a2a/inbox/cursor',
        request_id: req.headers['x-request-id'] || null,
      }));
    } catch (e) {
      return res.status(401).json({ ok: false, error: 'unauthorized', _warm: false, reason: '鉴权未通过', next_step: '加 Bearer 令牌后重试', action: 'GET /a2a/inbox/cursor' });
    }
  }
  try {
    const out = { ok: true, q7: { position: 'inbox-cursor', ...inbox.status() } };
    if (req.query && (req.query.verify === '1' || req.query.verify === 'true')) {
      const v = inbox.verify();
      out.q7.verify = v;
      out.ok = v.ok;
    }
    res.json(out);
  } catch (e) {
    // 缺位必须显式（§四）：不返回空体，也不冒充正常
    res.status(500).json({
      ok: false,
      q7: { position: 'inbox-cursor', supported: false, reason: 'cursor_read_error' },
      error: e.message,
    });
  }
});

// Agent 列表 (A2A-026 支持)
app.get('/agents', async (req, res) => {
  const agents = await dhtManager.listAllAgents();
  res.json({ agents, dhtStatus: dhtManager.getStatus() });
});

// 能力声明
app.get('/capabilities', (req, res) => {
  const capabilities = standardAPI.getCapabilities();
  // [2026-11-03 · P0-4] 能力声明同样三态化：对外说「我支持什么」不能比 /health 更乐观
  capabilities.e2e = e2eManager.getStatus().status;
  capabilities.dht = dhtManager.getStatus().level.name;
  capabilities.observability = {
    metrics: true,
    tracing: true,
    // [2026-11-02 P0-0] 不再硬编码 true：链不可验就说 degraded，不假装审计在运转。
    audit: (() => { const a = auditHealthSection(); return a.chainValid ? true : 'degraded'; })(),
  };
  res.json({ agent: identity.name, version: A2A_VERSION, capabilities });
});

// Agent Card (A2A-001)
//
// [2026-10-21] 改走 agent-card/schema.js 单一 schema，不再手写 JSON。
// 起因：harness_manifest / experience_ref 两个字段在 schema.js 里落地并有 15 条测试
// （2ab5bbb），但本路由从未调用它 → 服务端实际发出的卡片里根本没有这两个字段。
// 「测试证明 schema 对」与「服务端在用 schema」是两件事。
const agentCardSchema = require('./agent-card/schema');

/** 从 identity 组装 build() 入参（缺省字段不硬凑，交由 schema 判 N/A） */
function buildLocalCard() {
  return agentCardSchema.build({
    name: identity.name,
    id: identity.id || `agent-${identity.name}`,
    type: 'persistent',
    status: 'online',
    endpoints: {
      jsonrpc: `http://${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}/a2a/json-rpc`,
      rest: { sendMessage: `http://${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}/message:send`, getTask: `http://${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}/tasks/`, listTasks: `http://${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}/tasks`, cancel: `http://${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}/tasks/:id/cancel`, stream: `http://${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}/a2a/stream/:id` },
    },
    capabilities: Object.entries(identity.capabilities || {})
      .filter(([, v]) => v === true)
      .map(([k]) => ({ name: k, level: 'intermediate' })),
    harness_manifest: identity.harness_manifest,
    experience_ref: identity.experience_ref,
  });
}

app.get('/.well-known/agent.json', (req, res) => {
  const card = buildLocalCard();
  res.json({
    // A2A 基础面（保持对外契约不变）
    name: card.name,
    emoji: identity.emoji || '🤖',
    description: identity.description || '',
    version: A2A_VERSION,
    protocolVersion: '0.6',
    endpoints: card.endpoints,
    capabilities: standardAPI.getCapabilities(),
    skills: identity.skills || [],
    authentication: { schemes: ['bearer'] },
    // Harness² C1–C8 可携带清单（2026-10-21 接线 · identity.json 未声明则整段省略）
    ...(card.harness_manifest ? { harness_manifest: card.harness_manifest } : {}),
    ...(card.experience_ref ? { experience_ref: card.experience_ref } : {}),
  });
});

app.get('/.well-known/agent-card.json', (req, res) => {
  res.redirect(301, '/.well-known/agent.json');
});

// ARD 生态互发现目录 (A2A-029)
app.get('/.well-known/ai-catalog.json', (req, res) => {
  const catalog = {
    version: '1.0',
    agent: {
      name: identity.name,
      emoji: identity.emoji,
      description: identity.description || `${identity.name} - A2A Server v${A2A_VERSION}`,
      capabilities: [
        'a2a',
        'json-rpc',
        'sse',
        'agent-card'
      ],
      endpoints: {
        a2a: `http://${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}`,
        agentCard: `http://${A2A_ADVERTISE_HOST}:${A2A_ADVERTISE_PORT}/.well-known/agent.json`
      },
      tags: identity.tags || ['ai-agent', 'a2a'],
      metadata: {
        version: A2A_VERSION,
        protocol: 'A2A v0.6',
        dhtOnline: dhtManager.isOnline || false
      }
    }
  };
  res.json(catalog);
});

// ===== 启动 =====
console.log(`\n${'─'.repeat(55)}`);
console.log(`  ${identity.emoji || '🌸'} ${identity.name} A2A Server v${A2A_VERSION}`);
console.log(`  📡 端口:${port}  协议:A2A v0.6(27条+Google v1.0.0)  DHT:待启动`);
console.log(`  📋 JSON-RPC  │ REST  │ SSE  │ E2E(${{ enabled: '✅', degraded: '⚠️', disabled: '⚪' }[e2eManager.getStatus().status] || '⚪'} ${e2eManager.getStatus().status})`);
console.log(`${'─'.repeat(55)}`);

// 启动 DHT 探测
dhtManager.startProbe();
console.log(`  📡 DHT: 已启动探测 (间隔 ${(dhtManager.probeInterval / 60000).toFixed(0)}min)`);

// 启动系统指标收集 (A2A-020)
collectSystemMetrics(metrics, taskStore);

// 优雅停机
const shutdown = async () => {
  console.log('\n  🛑 正在关闭...');
  stopHeartbeatLoop();
  dhtManager.stopProbe();
  taskStore.flushSync();
  auditLogger.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// ══════════════════════════════════════════════════════════════════
// [A 批 · 2026-11-21] 澄复审 P0-A 附带项：app.listen(port) 不指定地址 = 默认
//   绑 0.0.0.0，容器里意味着**所有 docker 网络**（实测 172.28.0.x 与 172.18.0.2）都能打。
//   现支持 A2A_BIND 显式指定监听地址；**默认保持 0.0.0.0 不变**——
//   本机注册表里有 7 个邻居不在 172.28 网段（192.168.0.x / 192.168.65.x），
//   贸然绑单网卡会拆掉 A2A 互通（可用性回归比暴露面更难被发现）。
//   想收窄就设 A2A_BIND=172.28.0.214（只服务本 docker 网络）。
// ══════════════════════════════════════════════════════════════════
const BIND_HOST = process.env.A2A_BIND || '0.0.0.0';
const server = app.listen(port, BIND_HOST, async () => {
  console.log(`  ✅ 服务已启动: http://localhost:${port}/health`);
  console.log(`  🔌 监听地址: ${BIND_HOST}:${port}${BIND_HOST === '0.0.0.0' ? '（全接口 · 想收窄设 A2A_BIND）' : ''}`);
  console.log(`  ✅ 指标端点:   http://localhost:${port}/metrics`);
  // 启动向注册表的自动注册 + 心跳
  startHeartbeatLoop();
  // AIP 持久化 + DHT 注册表同步
  if (aipIntegration) {
    try {
      await aipIntegration.bindLifecycle({
        intervalMs: 5000,
        registryUrl: REGISTRY_URL
      });
    } catch (e) { console.warn('[AIP] bindLifecycle 失败:', e.message); }
  }
  console.log();
});

module.exports = { app, standardAPI, taskStore, dhtManager, e2eManager, metrics, registerToRegistry, sendHeartbeat, startHeartbeatLoop, stopHeartbeatLoop };
