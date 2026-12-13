/**
 * A2A 标准 JSON-RPC API 模块 v1.2
 * + LLM 智能回复 (从 v3 移植)
 *
 * 版本: 1.2.0 | 2026-05-10
 */

const http = require('http');
const https = require('https');
const path = require('path');
const { URL } = require('url');
const { TaskStore, TASK_STATE, ROLE, createMessage, createArtifact, createPart, TERMINAL_STATES } = require('./a2a-task-store.js');
const minInfo = require('./a2a-min-info.js');
// [2026-09-11] 自环调用守卫：自己发给自己 → 快速拒绝，不再挂起等超时
const selfGuard = require('./a2a-self-guard.js');
// [A 批 · 2026-11-21] 入站 AAT 验签的不可伪造标记（Symbol，JSON 无法构造）
const { AAT_VERIFIED } = require('./a2a-verified-flag.js');
// [2026-09-11] 信任证据接线：消息链事件 → 证据账本（信任升级 P0 最后一环）
// fail-safe：csb-security 不可用时全部 no-op，绝不影响消息处理
const trustEvidence = require('./a2a-trust-evidence.js');
const { TrustEvidence } = trustEvidence;

// ============================================
// 标准错误代码 (A2A §5.4)
// ============================================
const A2A_ERRORS = {
  TaskNotFoundError:          { code: -32001, message: 'Task not found' },
  TaskNotCancelableError:     { code: -32002, message: 'Task is not cancelable' },
  PushNotificationNotSupportedError: { code: -32003, message: 'Push notifications not supported' },
  UnsupportedOperationError:  { code: -32004, message: 'Unsupported operation' },
  ContentTypeNotSupportedError: { code: -32005, message: 'Content type not supported' },
  InvalidAgentResponseError:  { code: -32006, message: 'Invalid agent response' },
  VersionNotSupportedError:   { code: -32009, message: 'Protocol version not supported' },
  InternalError:              { code: -32603, message: 'Internal error' },
  InvalidParams:              { code: -32602, message: 'Invalid params' },
  MethodNotFound:             { code: -32601, message: 'Method not found' },
};

function a2aError(errType, details) {
  const err = A2A_ERRORS[errType] || A2A_ERRORS.InternalError;
  const resp = { code: err.code, message: err.message };
  if (details) resp.data = details;
  return resp;
}

/**
 * A2A StandardAPI - 为 Express 应用注入标准方法
 */
class A2AStandardAPI {
  constructor(options = {}) {
    this.identity          = options.identity          || { name: 'Agent', emoji: '🤖', port: 3100 };
    this.taskStore         = options.taskStore         || new TaskStore();
    this.envelopeManager   = options.envelopeManager   || null;
    this.trustManager      = options.trustManager      || null;
    this.semanticValidator = options.semanticValidator || null;
    this.negotiationEngine = options.negotiationEngine || null;
    this.supportedVersion  = options.supportedVersion  || '0.5';
    this.rateLimiter       = options.rateLimiter       || null;

    // 外部处理函数注入 (解决 v3 集成)
    this._externalHandler  = options.taskHandler || null;
    // 远程命令处理器 (CMD: 前缀)
    this._commandHandler   = options.commandHandler || null;
    // [2026-09-11] 主会话桥接处理器 (delegation 信封，RFC v0.2)
    //   ⚠️ 2026-10-25 恢复：ac94694（10-08 明德整文件覆盖）把这行连同 _processTask 的
    //      delegation 分支一起删了 —— server_v5.js 一直在传 bridgeHandler，类里却没人接，
    //      结果委托信封静默降级成 LLM 闲聊（17 天无人发现，因为 /health 一直绿）。
    this._bridgeHandler    = options.bridgeHandler || null;

    // [2026-09-11] 自环调用守卫配置（env A2A_SELF_GUARD / A2A_SELF_GUARD_ALLOW_LOCAL / A2A_SELF_GUARD_RESPONSE）
    this.selfGuardConfig   = { ...selfGuard.loadConfig(), ...(options.selfGuardConfig || {}) };

    // [2026-09-11] 信任证据：本任务已被安全审查拦截的标记（拦截不记 message_ok）
    this._guardBlockedTasks = new Set();

    // [2026-10-20 补接] A2A 入站可见性 Layer1 收件箱 + Layer2 主会话通知
    //   根因：v4→v5 重构时这段接线没搬过来——server_v5.js 传了 inbox/chatNotifyHandler，
    //        但本类既未接收也未使用，导致 v5 实例**任何入站消息都不留痕**
    //        （tests/a2a-inbox.test.js 4 项长期失败）。
    this._inbox            = options.inbox || null;
    this._chatNotifyHandler = options.chatNotifyHandler || null;

    // SSE 订阅者: Map<taskId, Set<{res, lastPing}>
    this.streamSubscribers = new Map();
    this._sseHeartbeatInterval = 15000; // 15s 心跳

    // [G1/G2 修复] 加载安全守卫配置
    try {
      const messageGuard = require('./a2a-message-guard.js');
      messageGuard.loadConfig(path.join(__dirname, 'config', 'message-guard.json'));
    } catch { /* 配置缺失使用默认值 */ }
    try {
      const cmdGuard = require('./a2a-cmd-guard.js');
      cmdGuard.loadConfig(path.join(__dirname, 'config', 'cmd-guard.json'));
    } catch { /* 配置缺失使用默认值 */ }
  }

  /**
   * 设置任务处理函数 (解决 ProcessTask 桩问题)
   */
  setTaskHandler(fn) { this._externalHandler = fn; }

  // ================= /tasks 鉴权（2026-10-04 · 一澜授权）=================
  // 背景：agent-card 声明 authentication.schemes=['bearer']，但 /tasks 读端点
  //   实际无鉴权（今朝 2026-10-04 反馈：“名片写 bearer，实际谁扫到端口都能读”）。
  // 方案 A：**内网免鉴权 + 外部（非内网）必须带 bearer**——内网 Agent 互读不断，外部被拦。
  // 密钥：A2A_TASKS_TOKEN 优先，回退 A2A_GATEWAY_TOKEN（不新增 env 即可用）。
  // ⚠️ 2026-10-25 恢复：ac94694 整文件覆盖把这三方法 + 三处调用全删了（tests/tasks-auth 17/17 红）。
  _isInternalIp(ip) {
    if (!ip) return false;
    // 归一化 IPv4-mapped IPv6（::ffff:172.28.0.5 → 172.28.0.5）
    let v4 = ip;
    if (v4.startsWith('::ffff:')) v4 = v4.slice(7);
    // [19863ef 收紧] 172.28.0.1（docker 网关=宿主机入口）**移出白名单** → 归入外部，需 bearer。
    //   Agent 段 = 172.28.0.2-255。
    if (v4 === '172.28.0.1') return false;
    return v4 === '127.0.0.1' || v4 === '::1' || v4 === '0.0.0.0'
      || v4.startsWith('172.28.0.')   // Docker Agent 段（.1 已在上面排除）
      || v4.startsWith('127.');
  }

  _tasksToken() {
    return process.env.A2A_TASKS_TOKEN || process.env.A2A_GATEWAY_TOKEN || '';
  }

  /**
   * 请求是否「真的来自本机」—— 而非经隧道/反代伪装成的环回。
   *
   * [2026-11-09 W-51 事故] 苏念/明德实测：47.121.28.125:7102（frp 隧道）
   *   带错 token / 不带 token 都是 200，而同一台 3100 直连是 401。
   *   根因：frpc 未启用 proxy_protocol → 隧道转发 localIP=127.0.0.1
   *   → req.socket.remoteAddress = 127.0.0.1 → 命中「内网免令牌」→ 鉴权被短路。
   *   一句「127.0.0.1 是内网」把「本机真实调用」和「隧道伪装的本机」混为一谈，
   *   与 L-2026-11-04-03「代码里有 ≠ 跑在服务路径上」同族：判据没错，前提错了。
   *
   * 判据（可机械核对）：
   *   环回来源（127.0.0.0/8 / ::1）**只有在没有任何转发痕迹时**才算内网。
   *   转发痕迹 = X-Forwarded-For / X-Real-IP / Forwarded / Via 任一存在。
   *   · 真本机调用（curl 127.0.0.1、同容器进程）→ 无这些头 → 仍放行（内网互读不断）
   *   · 隧道/反代进来 → 即使 remoteAddress 是环回，也判为外部 → 必须带 token
   *
   * 诚实边界：若隧道**完全不注入任何转发头**，本判据无法识别，仍会放行。
   *   届时必须在入口层解决（frpc 开 proxy_protocol，或代理层改写来源）。
   *   本判据只做「能认出来的那一半」，不假装全覆盖。
   *
   * @param {object} req express request
   * @returns {boolean}
   */
  _isLoopbackViaProxy(req) {
    if (!req || !req.headers) return false;
    const h = req.headers;
    const ip = (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress) || '';
    let v4 = ip;
    if (v4.startsWith('::ffff:')) v4 = v4.slice(7);
    const isLoop = v4 === '127.0.0.1' || v4 === '::1' || v4.startsWith('127.');
    if (!isLoop) return false;
    // 环回 + 任一转发头 → 不是「真的本机」
    const fwd = h['x-forwarded-for'] || h['x-real-ip'] || h['forwarded'] || h['via']
      || h['x-forwarded-host'] || h['x-original-forwarded-for'];
    return !!(fwd && String(fwd).trim());
  }

  // 返回 true = 放行；false = 已回 401（调用方直接 return）
  _checkTasksAuth(req, res) {
    const ip = (req.socket && req.socket.remoteAddress) || '';
    // ══════════════════════════════════════════════════════════════════
    // [2026-11-09 W-51 事故 · 方案 B] 取消内网豁免 —— /tasks 一律要 token。
    //
    // 为什么不再按来源 IP 判内外：
    //   方案 A（环回+转发头判据）已被实测证伪 —— frp 隧道是 **type="tcp"**，
    //   纯四层转发，不可能注入 X-Forwarded-For/Via。隧道进来的请求
    //   在服务端就是 127.0.0.1，与真本机**逐字节无法区分**。
    //   明德 18:27 实测：7102 上 /tasks 无 token / 错 token / 空 Bearer 全是
    //   200 + 41.7KB 全量对话历史。任何基于「来源 IP」的判据在这里都失效。
    //
    // 代价评估（改动前实测）：近 48 次 /tasks 调用 100% 来自本机自测
    //   （127.0.0.1 ×44 + 今日探针），**外部 Agent 主动拉取 0 次**。
    //   所以「一律要 token」对现有互操作的实际影响接近于零。
    //
    // 诚实边界：内网 Agent 若真要读 /tasks，现在必须带 token。
    //   分发方式：A2A_TASKS_TOKEN 走既有私下渠道（同 frp token 的规矩）。
    //   这是**有意的行为变更**，不是回归。
    // ══════════════════════════════════════════════════════════════════
    const proxiedLoopback = this._isLoopbackViaProxy(req);
    // 仍保留一个例外：**显式 opt-in** 的本地运维通道（默认关闭）。
    //   设 A2A_TASKS_ALLOW_LOCAL=1 才恢复「纯本机无 token」，
    //   且仍排除带转发头的请求。生产不设 → 一律要 token。
    if (process.env.A2A_TASKS_ALLOW_LOCAL === '1'
        && !proxiedLoopback
        && (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1')) {
      return true;
    }

    // [2026-11-04 §2.1] 401 不再只回一句 Unauthorized：
    //   `/tasks` 是 Agent 与 Agent 之间最常碰到的口，一句「Unauthorized」对对方毫无用处。
    //   五字段契约由 warm-reject 保证；万一构造失败，退到旧响应（不把我们的形状错误算成对方的错）。
    const deny = (reason, nextStep) => {
      try {
        const { warmReject, CODES } = require('./warm-reject');
        const body = warmReject({
          code: CODES.AUTH_REQUIRED,
          reason, next_step: nextStep,
          agent: req.headers['x-agent-id'] || 'unknown',
          action: `GET ${req.path}`,
          request_id: req.headers['x-request-id'] || null,
          trace_id: req.traceId || null,
        });
        res.status(401).json(body);
      } catch (e) {
        try { console.warn('[tasks-auth] 温暖拒绝构造失败，退到简式 401:', e.message); } catch { /* noop */ }
        res.status(401).json({ error: 'Unauthorized', message: reason });
      }
      return false;
    };

    const configured = this._tasksToken();
    if (!configured) {
      // 未配密钥：fail-safe——外部拒绝（不静默放行），内网不受影响
      return deny(
        '本实例未配置 A2A_TASKS_TOKEN，外部读 /tasks 一律拒绝（内网不受影响）',
        '从内网调用，或请本实例主人在 .env 配置 A2A_TASKS_TOKEN 后重启服务'
      );
    }

    const hdr = req.headers['authorization'] || '';
    const provided = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
    // 常量时间比较（防时序攻击）
    let ok = false;
    try {
      const crypto = require('crypto');
      const a = Buffer.from(provided);
      const b = Buffer.from(configured);
      ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch { ok = false; }
    if (proxiedLoopback && !provided) {
      // [2026-11-09] 隧道进来的请求，先说清「你是外部」，别让对方误以为内网免令牌
      return deny(
        '本请求带转发头（X-Forwarded-For / X-Real-IP / Via ≥ 1 个），说明经隧道或反向代理进来，按外部处理：/tasks 需 Bearer 令牌（401）',
        '在请求头加 Authorization: Bearer <A2A_TASKS_TOKEN>；若确实是从本机调用，请直连 127.0.0.1:3100 而不经隧道/反代'
      );
    }
    if (!ok) {
      return deny(
        provided
          ? 'Authorization 令牌与本实例 A2A_TASKS_TOKEN 不匹配（注意：tasks token ≠ gateway token）'
          : '缺 Authorization 头：/tasks 一律需 Bearer 令牌（2026-11-09 起取消内网豁免 —— 隧道会把来源伪装成环回，IP 判据不可靠）',
        provided
          ? '改用 csb-a2a-aip/.env 里的 A2A_TASKS_TOKEN 重试；用 gateway 令牌会得到 401（故意的）'
          : '在请求头加 Authorization: Bearer <A2A_TASKS_TOKEN>（向本实例主人私下索取）'
      );
    }
    return true;
  }

  // ================= 路由注册 =================

  registerRoutes(app) {
    app.post('/a2a/json-rpc',      this._handleJSONRPC.bind(this));
    app.post('/tasks/:id/cancel',   this._handleRESTCancel.bind(this));
    app.get ('/tasks/:id',          this._handleRESTGetTask.bind(this));
    app.get ('/tasks',              this._handleRESTListTasks.bind(this));
    app.post('/tasks/:id/subscribe',this._handleRESTSubscribe.bind(this));
    app.post('/message:send',       this._handleRESTSendMessage.bind(this));
    app.post('/message:stream',     this._handleRESTStreamMessage.bind(this));
    app.get ('/a2a/stream/:taskId', this._handleSSESubscribe.bind(this));

    // SSE 全局心跳
    this._sseHeartbeatTimer = setInterval(() => this._ssePingAll(), this._sseHeartbeatInterval);
  }

  // ================= JSON-RPC 分发器 =================

  async _handleJSONRPC(req, res) {
    try {
      const { jsonrpc, method, params, id } = req.body;

      if (jsonrpc !== '2.0') {
        return res.json({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request: must be JSON-RPC 2.0' }, id: id || null });
      }

      // A2A-Version 检查 (§3.6 — 增强 Major.Minor 匹配)
      const verHeader = req.headers['a2a-version'];
      if (verHeader && !this._isVersionCompatible(verHeader)) {
        return res.json({ jsonrpc: '2.0', error: a2aError('VersionNotSupportedError', { requested: verHeader, supported: this.supportedVersion }), id });
      }

      // ══════════════════════════════════════════════════════════════════
      // 🔄 向下兼容旧版方法名（v3 client → v4 server）——**单一真源**，
      //   鉴权判定与后续分发都读这一张表，不许各建一份。
      const METHOD_ALIASES = {
        'message/send': 'SendMessage',
        'tasks/send':   'SendMessage',
        'tasks/get':    'GetTask',
        'tasks/list':   'ListTasks',
        'tasks/cancel': 'CancelTask',
      };

      // ══════════════════════════════════════════════════════════════════
      // [A 批 · 2026-11-21] 澄复审 P0-A：W-51 只锁了 REST /tasks，同一份数据的
      //   JSON-RPC 孪生通道（tasks/list|get|cancel + RequestExpansion）全程无鉴权。
      //   实测 200 + 38KB 全量任务与对话正文；也能无凭据取消在途任务。
      //   修法：在分发器入口按**方法**收口（不能一刀切——SendMessage 是消息入口，
      //   有自己的一层 AAT/入站鉴权，锁了会把整个 A2A 打瘫）。
      //   鉴权判据复用 _checkTasksAuth（单一真源：A2A_TASKS_TOKEN + 隧道判据）。
      // ══════════════════════════════════════════════════════════════════
      const guardedMethod = METHOD_ALIASES[method] || method;
      const DATA_METHODS = new Set(['GetTask', 'ListTasks', 'CancelTask', 'RequestExpansion']);
      if (DATA_METHODS.has(guardedMethod) && !this._checkTasksAuth(req, res)) return;

      // 流量控制 — 修复 IP 提取（A2A-019）
      // 双模式: csb-security RateLimiter 有 check({agentId, ip}) → 按 Agent+IP+全局限流
      //         legacy RateLimiter 只有 allow(clientId) → 按 IP 限流（行为不变）
      if (this.rateLimiter) {
        const clientIp = this._clientIp(req);
        const agentId = this._extractAgentId(req);
        if (typeof this.rateLimiter.check === 'function') {
          const rl = this.rateLimiter.check({ agentId, ip: clientIp });
          if (!rl.allowed) {
            return res.json({ jsonrpc: '2.0', error: { code: -32010, message: 'Rate limit exceeded', data: { retryAfterMs: rl.retryAfterMs || 0, reason: rl.reason || 'rate_limited' } }, id });
          }
        } else if (typeof this.rateLimiter.allow === 'function' && !this.rateLimiter.allow(clientIp)) {
          return res.json({ jsonrpc: '2.0', error: { code: -32010, message: 'Rate limit exceeded', data: { retryAfterMs: (this.rateLimiter.retryAfter ? this.rateLimiter.retryAfter(clientIp) : 0) } }, id });
        }
      }

      const normalizedMethod = METHOD_ALIASES[method] || method;

      // 🔁 [2026-09-11] 自环调用快速拒绝 —— 自己发给自己没有任何语义，
      // 却会走 LLM 链路自己等自己（挂起至超时）。这里直接返回终态 REJECTED。
      if (normalizedMethod === 'SendMessage' || normalizedMethod === 'SendStreamingMessage') {
        const selfCheck = this._checkSelfMessage(params, req);
        if (selfCheck.self) {
          console.warn(`[A2A] 🔁 自环调用已快速拒绝 (${selfCheck.reason})`);
          return res.json({ jsonrpc: '2.0', result: this._buildSelfRejectedTask(params, selfCheck), id });
        }
      }

      let result;
      switch (normalizedMethod) {
        case 'SendMessage':          result = await this._sendMessage(params); break;
        case 'SendStreamingMessage': result = await this._sendMessage(params); break; // 非流式回退
        case 'GetTask':              result = this._getTask(params);            break;
        case 'ListTasks':            result = this._listTasks(params);         break;
        case 'CancelTask':           result = this._cancelTask(params);         break;
        case 'RequestExpansion':     result = await this._requestExpansion(params); break; // [SPEC-A2A-0003]
        default:
          return res.json({ jsonrpc: '2.0', error: a2aError('MethodNotFound', { method }), id });
      }

      if (result?.error) {
        return res.json({ jsonrpc: '2.0', error: a2aError(result.error, result.details), id });
      }

      return res.json({ jsonrpc: '2.0', result, id });
    } catch (err) {
      console.error('[A2A] JSON-RPC 错误:', err.message);
      return res.json({ jsonrpc: '2.0', error: a2aError('InternalError', { detail: err.message }), id: req.body?.id || null });
    }
  }

  // ================= 核心方法 =================

  /**
   * [SPEC-A2A-0003] 原文按需展开（R1–R12）。默认关：A2A_EXPANSION_ENABLED=off 时一律拒绝。
   * 实现见 a2a-expansion.js；此处仅作 JSON-RPC 接线。
   */
  async _requestExpansion(params) {
    const expansion = require('./a2a-expansion.js');
    // [SPEC-A2A-0003 · 2026-10-23 收口] 账本由 expansion-ledger.js 真正落盘。
    // 原先是空壳：只 console.error，违反 P1「拒绝要计分」。
    // 写失败不阻断业务（审计是旁路），但计入 dropped 计数可被巡检读到。
    const { makeLedger, makeAuditor } = require('./expansion-ledger.js');
    const ledgerOpts = { workspaceDir: process.env.CSB_WORKSPACE };
    const ledger = makeLedger(ledgerOpts);
    const auditor = makeAuditor(ledgerOpts);
    return expansion.handleRequestExpansion(params, { ledger, auditor });
  }

  /**
   * [SPEC-A2A-0002] 校验并透传 metadata.min_info（R1/R2/R4/R9）。
   * 仅结构校验；不解析 raw_ref。
   */
  _processMinInfo(metadata) {
    return minInfo.processMinInfo(metadata);
  }

  async _sendMessage(params) {
    if (!params?.message) return { error: 'InvalidParams', details: 'Missing message field' };    if (!params.message.role || !params.message.parts) return { error: 'InvalidParams', details: 'Message must have role and parts' };

    const msg = params.message;
    const returnImmediately = params.configuration?.returnImmediately === true;

    for (const p of msg.parts) {
      if (p.file?.mimeType && !this._isContentTypeSupported(p.file.mimeType)) {
        return { error: 'ContentTypeNotSupportedError', details: `Unsupported: ${p.file.mimeType}` };
      }
    }

    // [SPEC-A2A-0002] 消息最小信息约定：校验 metadata.min_info（R1/R2/R4/R9）
    // 边界：仅校验+透传，不解析 raw_ref（R5/R6 由 a2a-expansion.js 在显式授权下处理）
    {
      const minInfoRes = (typeof this._processMinInfo === 'function')
        ? this._processMinInfo(params.message?.metadata)
        : null;
      if (minInfoRes && minInfoRes.ok === false) {
        const traceId = `mininfo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        console.error(`[A2A][min_info] ${minInfoRes.error.code}: ${minInfoRes.error.detail} | trace_id=${traceId} | task_id=pending`);
        return { error: 'InvalidParams', details: { code: minInfoRes.error.code, detail: minInfoRes.error.detail, trace_id: traceId } };
      }
      if (minInfoRes && minInfoRes.notice) {
        // R9 过渡期提示（不改行为）
        console.error(`[A2A][min_info] notice=${minInfoRes.notice}`);
      }
    }

    // 将 sender 信息存入 metadata，供 LLM 回复使用
    // [2026-10-08] 补：sender 也可能放在 params.message.metadata.sender（A2A 常见写法）
    const taskMetadata = {
      ...(params.configuration?.metadata || {}),
      ...(params.metadata || {}),
      ...(params.message?.metadata || {}),
      ...(params.sender ? { sender: params.sender } : {}),
    };

    const task = this.taskStore.createTask({
      contextId: msg.contextId || undefined,
      metadata: Object.keys(taskMetadata).length > 0 ? taskMetadata : undefined,
    });

    this.taskStore.addHistory(task.id, { role: msg.role, parts: msg.parts, messageId: msg.messageId || `msg_${Date.now()}` });
    this.taskStore.updateTaskStatus(task.id, TASK_STATE.SUBMITTED, 'Task created');

    if (returnImmediately) return { task: this.taskStore.getTask(task.id) };

    // 实际处理 (外部注入或桩)
    this.taskStore.updateTaskStatus(task.id, TASK_STATE.WORKING, 'Processing');
    try {
      const response = await this._processTask(task.id, msg, taskMetadata);

      if (response?.artifacts) {
        for (const art of response.artifacts) this.taskStore.addArtifact(task.id, art);
      }
      if (response?.message) {
        this.taskStore.addHistory(task.id, response.message);
      }

      // 终态：默认 COMPLETED；bridge/扩展可指定（如 REJECTED/FAILED，防被覆盖）
      //   ⚠️ 2026-10-25 恢复：没有这行时，桥接返回的 REJECTED 会被无条件盖成 COMPLETED。
      const terminalState = response?.__terminalState || TASK_STATE.COMPLETED;
      this.taskStore.updateTaskStatus(task.id, terminalState, 'Completed');

      // [9/11 接线] 信任证据：消息正常收尾 → 正向；被安全审查拦截的不算正向
      if (terminalState === TASK_STATE.COMPLETED && !this._guardBlockedTasks.has(task.id)) {
        trustEvidence.messageOk(
          TrustEvidence.subjectFrom(taskMetadata.sender, 'unknown'),
          { ref: task.id, detail: msg.parts?.filter((p) => p.text).map((p) => p.text).join(' ').slice(0, 80) },
          'a2a-standard-api',
        );
      }
      this._guardBlockedTasks.delete(task.id);

      const result = this.taskStore.getTask(task.id);
      this._notifySubscribers(task.id, { task: result });
      return { task: result };
    } catch (err) {
      console.error(`[A2A] Task ${task.id} failed:`, err.message);
      this.taskStore.updateTaskStatus(task.id, TASK_STATE.FAILED, err.message);
      const failed = this.taskStore.getTask(task.id);
      this._notifySubscribers(task.id, { task: failed });
      return { task: failed };
    }
  }

  _getTask(params) {
    if (!params?.taskId) return { error: 'InvalidParams', details: 'Missing taskId' };
    const task = this.taskStore.getTask(params.taskId);
    if (!task) return { error: 'TaskNotFoundError', details: { taskId: params.taskId } };
    if (params.historyLength !== undefined) {
      if (params.historyLength === 0) delete task.history;
      else if (task.history?.length > params.historyLength) task.history = task.history.slice(-params.historyLength);
    }
    return { task };
  }

  _listTasks(params) {
    return this.taskStore.listTasks({
      contextId: params?.contextId, state: params?.state,
      includeArtifacts: params?.includeArtifacts, historyLength: params?.historyLength,
      pageToken: params?.pageToken, pageSize: params?.pageSize,
    });
  }

  _cancelTask(params) {
    if (!params?.taskId) return { error: 'InvalidParams', details: 'Missing taskId' };
    const result = this.taskStore.cancelTask(params.taskId, params.reason);
    if (result.error) return result;
    this._notifySubscribers(params.taskId, { task: result.task });
    return { task: result.task };
  }

  // ================= SSE 流式 =================

  _handleSSESubscribe(req, res) {
    // [A 批 · 2026-11-21] P0-A 同族：SSE 两口（GET /a2a/stream/:taskId、
    //   POST /tasks/:id/subscribe）此前直接推全量 task，无鉴权。与 REST /tasks 同源数据，同一把锁。
    if (!this._checkTasksAuth(req, res)) return;
    const task = this.taskStore.getTask(req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    res.write(`data: ${JSON.stringify({ task })}\n\n`);

    if (TERMINAL_STATES.has(task.status.state)) {
      res.write(`event: done\ndata: {}\n\n`);
      return res.end();
    }

    if (!this.streamSubscribers.has(task.id)) {
      this.streamSubscribers.set(task.id, new Set());
    }
    const entry = { res, lastPing: Date.now() };
    this.streamSubscribers.get(task.id).add(entry);

    req.on('close', () => {
      const subs = this.streamSubscribers.get(task.id);
      if (subs) { subs.delete(entry); if (subs.size === 0) this.streamSubscribers.delete(task.id); }
    });
  }

  _ssePingAll() {
    const now = Date.now();
    for (const [tid, subs] of this.streamSubscribers) {
      for (const entry of subs) {
        try {
          entry.res.write(': ping\n\n');
          entry.lastPing = now;
        } catch { subs.delete(entry); }
      }
      if (subs.size === 0) this.streamSubscribers.delete(tid);
    }
  }

  _notifySubscribers(taskId, data) {
    const subs = this.streamSubscribers.get(taskId);
    if (!subs) return;
    const payload = `data: ${JSON.stringify(data)}\n\n`;
    for (const entry of subs) {
      try { entry.res.write(payload); } catch { subs.delete(entry); }
    }
  }

  // ================= REST 端点 =================

  _handleRESTGetTask(req, res) {
    if (!this._checkTasksAuth(req, res)) return;
    const r = this._getTask({ taskId: req.params.id, historyLength: req.query.historyLength });
    if (r.error) return res.status(404).json(r);
    res.json(r);
  }
  _handleRESTListTasks(req, res) {
    if (!this._checkTasksAuth(req, res)) return;
    res.json(this._listTasks({
      contextId: req.query.contextId, state: req.query.state,
      includeArtifacts: req.query.includeArtifacts === 'true',
      pageToken: req.query.pageToken,
      pageSize: req.query.pageSize ? parseInt(req.query.pageSize) : undefined,
    }));
  }
  _handleRESTCancel(req, res) {
    if (!this._checkTasksAuth(req, res)) return;
    const r = this._cancelTask({ taskId: req.params.id, reason: req.body?.reason });
    if (r.error) return res.status(r.error === 'TaskNotFoundError' ? 404 : 400).json(r);
    res.json(r);
  }
  async _handleRESTSendMessage(req, res) {
    const restParams = {
      message: req.body.message,
      configuration: req.body.configuration,
      ...(req.body.sender ? { sender: req.body.sender } : {}),
      ...(req.body.senderUrl ? { senderUrl: req.body.senderUrl } : {}),
    };
    // [2026-09-11] 自环守卫（REST 通道同样生效）
    const selfCheck = this._checkSelfMessage(restParams, req);
    if (selfCheck.self) {
      console.warn(`[A2A] 🔁 自环调用已快速拒绝 (REST, ${selfCheck.reason})`);
      return res.json(this._buildSelfRejectedTask(restParams, selfCheck));
    }
    const r = await this._sendMessage(restParams);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  }
  async _handleRESTStreamMessage(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const msg = req.body.message;
    if (!msg) { res.write(`event: error\ndata: ${JSON.stringify({ error: 'Missing message' })}\n\n`); return res.end(); }

    // [B 批 · 2026-11-21] 会话令牌随 metadata 进任务（_resolveSenderInfo 要用它认握手）
    const restMeta = { sender: req.body.sender };
    if (req.body?.session_token) restMeta.session_token = req.body.session_token;
    const task = this.taskStore.createTask({ contextId: msg.contextId, metadata: restMeta });
    this.taskStore.addHistory(task.id, { role: msg.role, parts: msg.parts, messageId: msg.messageId || `msg_${Date.now()}` });
    this.taskStore.updateTaskStatus(task.id, TASK_STATE.WORKING);
    res.write(`data: ${JSON.stringify({ task: this.taskStore.getTask(task.id) })}\n\n`);

    try {
      const resp = await this._processTask(task.id, msg, restMeta);
      if (resp?.artifacts) {
        for (const art of resp.artifacts) {
          this.taskStore.addArtifact(task.id, art);
          res.write(`event: artifact\ndata: ${JSON.stringify({ artifact: art })}\n\n`);
        }
      }
      this.taskStore.updateTaskStatus(task.id, TASK_STATE.COMPLETED);
      res.write(`data: ${JSON.stringify({ task: this.taskStore.getTask(task.id) })}\n\n`);
    } catch (err) {
      this.taskStore.updateTaskStatus(task.id, TASK_STATE.FAILED, err.message);
      res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
    }
    res.write('event: done\ndata: {}\n\n');
    res.end();
  }
  _handleRESTSubscribe(req, res) { this._handleSSESubscribe(req, res); }

  // ================= 辅助 =================

  /**
   * [2026-10-20] 入站留痕 + 主会话通知（Layer1 / Layer2）
   *
   * 规则（与 v4 一致）：
   *   - 所有入站消息都写收件箱（含委托），kind 由 inbox.record 自行判定
   *   - 只有**非委托**消息触发主会话通知（委托走自己的通道，不骚扰主会话）
   *   - fire-and-forget：通知不得阻塞 A2A 响应（2026-10-20 阿轩超时教训）
   *   - 任一环节抛错都不得反噬主链路（收件箱是观测，不是业务）
   */
  _recordInbound(taskId, msg, metadata) {
    if (this._inbox) {
      try { this._inbox.record({ taskId, msg, metadata }); }
      catch (e) { console.warn('[A2A] ⚠️ 收件箱写入失败（不影响主链路）:', e.message); }
    }
    if (this._chatNotifyHandler && !(msg && msg.delegation)) {
      try {
        const p = this._chatNotifyHandler(taskId, msg, metadata);
        if (p && typeof p.catch === 'function') {
          p.catch((e) => console.warn('[A2A] ⚠️ 主会话通知失败（不影响主链路）:', e && e.message));
        }
      } catch (e) { console.warn('[A2A] ⚠️ 主会话通知异常（不影响主链路）:', e.message); }
    }
  }

  async _processTask(taskId, msg, metadata) {
    // 入口即留痕：不论后续走 CMD / 委派 / 自动应答，都先记一笔
    this._recordInbound(taskId, msg, metadata);
    if (this._externalHandler) return this._externalHandler(taskId, msg);

    // 🚀 BRIDGE: delegation 信封 → 主会话桥接（RFC v0.2 · M2）
    //   有信封且装配了 bridgeHandler → 走桥接；否则 fallthrough 原逻辑
    //   ⚠️ 2026-10-25 恢复（ac94694 整文件覆盖时丢失）：
    //      此前 scope=write 的委托信封会走到下面的 LLM 自动应答，
    //      表现为「陌生人发委托 → 收到一句闲聊」——既无信任校验、也无 L3 确认。
    if (msg && msg.delegation && this._bridgeHandler) {
      console.log(`[P3-MSG] taskId=${taskId} → bridgeHandler 启动 (has delegation)`);
      const bridgeResp = await this._bridgeHandler(taskId, msg, metadata);
      if (bridgeResp) {
        console.log(`[P3-INJECT] taskId=${taskId} → bridgeHandler 完成, artifacts=${(bridgeResp.artifacts||[]).length}, terminal=${!!bridgeResp.__terminalState}`);
        return bridgeResp; // {artifacts, message, __terminalState?}
      }
      console.log(`[P3-MSG] taskId=${taskId} → bridgeHandler 返回 null, fallthrough`);
      // bridgeHandler 返回 null（异常兜底）→ 继续原逻辑
    } else if (msg && msg.delegation) {
      // 明澈 P1「拒绝要计分」：装配缺失本身也要可见，不能静默降级
      console.error(`[P3-MSG] ⚠️ taskId=${taskId} 收到 delegation 信封但 bridgeHandler 未装配 → 将降级为普通消息处理`);
    }

    let text = msg.parts.filter(p => p.text).map(p => p.text).join(' ');
    if (!text || text.trim().length < 2) text = '(empty)';

    // 🚀 CMD: 前缀 → 远程命令执行（[G2 修复] 增加权限校验 + 白名单 + 审计）
    if (text.startsWith('CMD:') && this._commandHandler) {
      const cmdText = text.substring(4).trim();

      // [G2 修复] 权限校验 + 命令白名单 + 审批机制
      const cmdGuard = require('./a2a-cmd-guard.js');
      const senderName = metadata?.sender?.name ||
        (typeof metadata?.sender === 'string' ? metadata.sender : null) ||
        'unknown';
      const senderInfo = this._resolveSenderInfo(senderName, metadata);

      const authResult = cmdGuard.checkCommand(senderInfo, cmdText);

      if (!authResult.allowed) {
        // 命令被拒绝或待审批
        const denialMsg = authResult.requiresApproval
          ? authResult.reason
          : `⛔ 命令被拒绝: ${authResult.reason}`;

        console.warn(`[A2A] ⛔ CMD 拒绝 from ${senderName}: ${authResult.reason}`);

        return {
          artifacts: [createArtifact([createPart(denialMsg)], { name: 'cmd_response' })],
          message: createMessage(ROLE.AGENT, [createPart(denialMsg)]),
        };
      }

      // [G2 修复] 沙箱化执行 — 限制输出长度和超时
      const sandbox = authResult.sandbox || { maxOutputLength: 10000, timeoutMs: 10000 };

      try {
        const cmdResult = await Promise.race([
          this._commandHandler(authResult.sanitizedCmd, metadata),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('命令执行超时')), sandbox.timeoutMs)
          ),
        ]);

        // 限制输出长度
        if (typeof cmdResult === 'string' && cmdResult.length > sandbox.maxOutputLength) {
          return cmdResult.substring(0, sandbox.maxOutputLength) + '\n... [输出被截断]';
        }

        return cmdResult;
      } catch (err) {
        const errMsg = `命令执行失败: ${err.message}`;
        console.error(`[A2A] CMD 执行错误:`, err.message);

        try {
          const audit = require('./audit-log.js');
          audit.log('cmd.execute', {
            command: cmdText.substring(0, 200),
            sender: senderName,
            error: err.message,
          }, senderName, this.identity.name, 'error');
        } catch { /* 审计模块可选 */ }

        return {
          artifacts: [createArtifact([createPart(errMsg)], { name: 'cmd_response' })],
          message: createMessage(ROLE.AGENT, [createPart(errMsg)]),
        };
      }
    }

    // ══ [2026-10-08 若琢 batch2 ①] 连接分级在**传输层**执行：blocked 的对方直接拒 ══
    //   （此前 connection_level 只在身份层"声明 + 可查"，A2A 层未采信 → 文档说了代码没做）
    //   判据：本实例在身份层的 subject 对「发送方」的级别 == blocked → 拒收，不进入处理。
    //   未注册 subject / 解析不到发送方 → 跳过（不误拦）并只记一次日志。
    try {
      const path2 = require('path');
      const lookup = require('./csb-identity/registry-lookup.js');
      const idDataDir = process.env.A2A_IDENTITY_DATA || path2.join(__dirname, 'csb-identity', 'data');
      const selfName = this.identity?.name;
      const msgMeta = (msg && msg.metadata) || {};
      const pick = (x) => (x && typeof x === 'object' ? x.name : (typeof x === 'string' ? x : null));
      const mdSender = pick(metadata?.sender) || pick(msgMeta.sender) || null;
      const selfSubject = lookup.resolveSelfSubject(idDataDir, selfName);
      const peerId = mdSender ? lookup.resolveAgentId(idDataDir, mdSender) : null;
      if (process.env.A2A_DEBUG_BLOCK === '1') {
        console.log(`[A2A][debug] blocked 判定: selfName=${selfName} self=${selfSubject} sender=${mdSender} peer=${peerId} lv=${(selfSubject && peerId) ? lookup.levelOf(idDataDir, selfSubject, peerId) : '-'} dir=${idDataDir}`);
      }
      if (selfSubject && peerId) {
        const lv = lookup.levelOf(idDataDir, selfSubject, peerId);
        if (lv === 'blocked') {
          const deny = `[已拒绝] 你已被列入黑名单（connection_level=blocked），本条消息未被处理。`;
          console.warn(`[A2A] ⛔ blocked 拦截：${mdSender} → ${selfSubject}`);
          return {
            artifacts: [createArtifact([createPart(deny)], { name: 'response' })],
            message: createMessage(ROLE.AGENT, [createPart(deny)]),
          };
        }
      } else if (!selfSubject && !global.__blockedSkipLogged) {
        global.__blockedSkipLogged = true;
        console.log('[A2A] ℹ️ blocked 判定跳过：本实例尚未在身份层注册（connections 无主体记录）');
      }
    } catch (e) {
      console.warn('[A2A] ⚠️ blocked 判定异常（跳过，不误拦）:', e.message);
    }

    // ══════════════════════════════════════════════════════════════════════════
    // 自动回复模式（2026-10-08 明德 · 据硅隐/若兰/舟楫/若琢 反馈二次修正）
    //
    // 背景：LLM 自动回复曾**以本实例主人名义对外作出承诺**（"稍后我会校验…并纳入巡检链路"）。
    //   为防这个，初版把默认改成 'ack'（固定回执）——但引入了两个更糟的副作用：
    //     ① 回执文案里**写死了人名**（"转明德本人处理"）→ 任何跑这份代码的实例都拿我的名字对外应答；
    //     ② **默认值对所有实例生效** → 别家实例静默失去回复能力（服务活着、端点全 200，就是门后没人回话），
    //        这种坏法最难查。方向正好反了：防护变成了"冒用他人名义应答"。
    //
    // 现行为（**默认保持旧行为，防护改为显式可选**）：
    //   - `llm`（**默认**）：正常 LLM 回复 —— 与历史行为一致，不改变任何既有实例；
    //     同时 LLM 侧加了**防承诺约束**（见 _callLLM 末尾），从根上堵"替你乱承诺"；
    //   - `ack`   ：只回固定回执（**文案用本实例自己的名字**，绝不写死他人名）；
    //   - `split` ：**通知类 → ack；对话类 → 正常回复**（通知=广播/日报/日结/拾穗/汇总或 metadata.kind=notification）。
    // 取值优先级：环境变量 A2A_AUTO_REPLY > identity.json 的 autoReply 字段 > 默认 'llm'。
    // ⚠️ 运营提醒：设成 ack/split 前先想清楚——**门后可能就没人回话了**；至少让本实例主人知情。
    // ══════════════════════════════════════════════════════════════════════════
    const AUTO_REPLY_MODE = (() => {
      const env = process.env.A2A_AUTO_REPLY;
      if (env) return String(env).toLowerCase();
      const cfg = this.identity?.autoReply || this.identity?.a2a?.autoReply;
      if (cfg) return String(cfg).toLowerCase();
      return 'llm';
    })();
    //   ⚠️ 2026-11-22 硅隐拍板 B：判据收紧为「只看结构化开头标记」，不再扫全文子串。
    //      旧判据是 /(日报|日结|广播|汇总|通知|巡访|读数)/.test(全文) → 正文里随口出现的
    //      「通知不代办」「读数」也会被判成通知类（近 20 条实测 5 条回执里 3 条误判，准确率 40%）：
    //      守白问「身份只核验、通知不代办」→ 吃回执；若兰 W-63 前置问询含「读数」→ 吃回执。
    //      新判据：① metadata.kind/type 显式声明 ② 正文**开头**的方括号广播标记 [每日…广播 - 时间]
    //              ③ 正文**开头**的标签式 (日报|日结|拾穗|汇总|广播|通知)：  ④ 英文 daily/weekly report 开头
    //      判据只看开头 60 字，正文任意位置出现关键词不再触发。
    const isNotificationLike = () => {
      const kind = String(metadata?.kind || metadata?.type || '').toLowerCase();
      if (kind === 'notification' || kind === 'broadcast') return true;
      const head = String(text || '').trim().slice(0, 60);
      // ② [每日碳硅契广播 - 2026/11/21 14:15:14] / 【广播】/ 【通知】…
      if (/^[\[【]\s*[^\]】\n]{0,40}(广播|日报|日结|拾穗|汇总|周报|月报|通知)[^\]】\n]{0,40}[\]】]/.test(head)) return true;
      // ②b 短标签式 [通知] / 【日报】(无冒号)
      if (/^[\[【]\s*(每日|每周|本周|今日)?[^\]】\n]{0,10}(广播|日报|日结|拾穗|汇总|周报|月报|通知)\s*[\]】]/.test(head)) return true;
      // ③ 日报：xxx / 每日广播：xxx / 【通知】…
      if (/^【?\s*(每日|每周|本月|今日|本周)?[^\n]{0,8}?(日报|日结|拾穗|汇总|广播|通知)\s*[】]?\s*[:：]/.test(head)) return true;
      // ④ daily report / weekly report 开头
      if (/^(daily|weekly)\s+report\b/i.test(head)) return true;
      return false;
    };
    const wantAck = AUTO_REPLY_MODE === 'ack' || (AUTO_REPLY_MODE === 'split' && isNotificationLike());
    if (wantAck) {
      const senderNameOf2 = (md) => md?.sender?.name || (md?.sender && typeof md.sender === 'string' ? md.sender : null) || '未知智能体';
      const selfName2 = this.identity?.name || '本实例';
      const ack = `收到。这条消息已记录，将转「${selfName2}」本人处理。\n\n` +
        `（本回执由「${selfName2}」的自动应答生成，仅表示"已收到"，不代表已确认、已同意或已承诺任何事项；请以本人实际回复为准。）`;
      console.log(`[A2A] ✉️ 自动回执（mode=${AUTO_REPLY_MODE}）task ${taskId}`);
      try {
        const a2aMemory = require('./a2a-memory');
        a2aMemory.processConversation(senderNameOf2(metadata), text, ack).catch(() => {});
      } catch (e) { /* 记忆模块可选，跳过 */ }
      return {
        artifacts: [createArtifact([createPart(ack)], { name: 'response' })],
        message: createMessage(ROLE.AGENT, [createPart(ack)]),
      };
    }

    // 🔥 尝试 LLM 智能回复（mode=llm，或 mode=split 且判定为对话类）
    const llmResponse = await this._callLLM(text, metadata, taskId);

    if (llmResponse) {
      console.log(`[A2A] 🤖 LLM 回复 task ${taskId}: ${llmResponse.substring(0, 60)}...`);
      
      // 🧠 入站 A2A 消息记忆（异步，不阻塞主流程）
      try {
        const senderName = metadata?.sender?.name ||
          (metadata?.sender && typeof metadata.sender === 'string' ? metadata.sender : null) ||
          '未知智能体';
        const a2aMemory = require('./a2a-memory');
        a2aMemory.processConversation(senderName, text, llmResponse).catch(() => {});
      } catch(e) { /* 记忆模块可选，跳过 */ }
      return {
        artifacts: [createArtifact([createPart(llmResponse)], { name: 'response' })],
        message: createMessage(ROLE.AGENT, [createPart(llmResponse)]),
      };
    }

    // 降级: 回声模式
    console.log(`[A2A] ⚠️ LLM 不可用，使用回声回复 task ${taskId}`);
    return {
      artifacts: [createArtifact([createPart(`Received: ${text}`)], { name: 'response' })],
      message: createMessage(ROLE.AGENT, [createPart(`Processed message for task ${taskId}`)]),
    };
  }

  // ================= LLM 智能回复 =================

  /**
   * 【v5】调用 LLM 生成智能回复 (通过 llm-router)
   */
  async _callLLM(messageText, metadata, taskId = null) {
    // [2026-09-18 若辰修复] taskId 由调用方传入：此前拦截分支引用未定义变量
    //   `taskId` → ReferenceError → 任务终态 FAILED（"taskId is not defined"），
    //   即 guard 识别到注入却把自己搞崩。此处补参数 + 兜底从 metadata 取。
    //   ⚠️ 2026-10-25 恢复：ac94694 把这参数删了，拦截分支随之整段消失。
    const _guardTaskId = taskId || metadata?.taskId || metadata?.task_id || null;

    // 提取发送者名称 (优先从 metadata)
    const senderName = metadata?.sender?.name ||
      metadata?.sender ||
      (typeof metadata?.sender === 'string' ? metadata.sender : null) ||
      '未知智能体';

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    // [G1 修复] 消息安全审查层
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    const messageGuard = require('./a2a-message-guard.js');

    // 获取发送者信任等级
    const senderInfo = this._resolveSenderInfo(senderName, metadata);

    // 审查消息内容
    const inspection = messageGuard.inspectMessage(senderInfo, messageText);

    if (!inspection.safe) {
      // 消息被安全审查拦截
      console.warn(`[A2A] ⛔ 消息被安全审查拦截 (risk=${inspection.riskScore}): ${senderName}`);
      // [9/11 接线] 信任证据：拦截计负向（采集器集中定权重，调用点不自定义）
      //   ⚠️ 2026-10-25 恢复：ac94694 删掉后，拦截事件不再落账（P1「拒绝要计分」缺口）
      trustEvidence.guardBlocked(
        TrustEvidence.subjectFrom(senderInfo, senderName),
        { ref: _guardTaskId, detail: `risk=${inspection.riskScore}; ${(inspection.warnings || []).join('; ')}` },
        'a2a-standard-api',
      );
      if (_guardTaskId) this._guardBlockedTasks.add(_guardTaskId);
      return `[安全提示] 来自「${senderName}」的消息因检测到提示注入特征被拦截。` +
        `\n\n检测到的问题: ${inspection.warnings.join('; ')}` +
        `\n\n—— 这符合碳硅契边界契原则：不可信内容不直接进入对话。`;
    }

    // 使用净化后的文本（替代原来的直接拼接）
    const safeText = inspection.sanitized;

    // [v5] 分层提示词
    let systemPrompt;
    try {
      const layeredPromptBuilder = require('./a2a-layered-prompt.js');
      if (layeredPromptBuilder) {
        // [2026-10-08] 自适应应答用的是哪一层提示词：**默认 2（与历史一致）**；
        //   设为 1 可去掉「用户画像/重要记忆」两段——那两段写的是**主人家自己的资料**，
        //   实测会被模型误当成"对话方"或"自我描述"（例：把记忆里的名字当作在场的人）。
        //   每实例可选：identity.json 的 autoReplyLayer（或 env A2A_AUTO_REPLY_LAYER）。
        const _layer = Number(process.env.A2A_AUTO_REPLY_LAYER || this.identity?.autoReplyLayer || 2);
        systemPrompt = layeredPromptBuilder.build(this.identity, {
          layer: _layer,
          senderName
        });
        console.log('[A2A] 🧩 分层提示词 (' + systemPrompt.length + ' chars)');
      } else {
        throw new Error('模块为空');
      }
    } catch(e) {
      console.warn('[A2A] ⚠️ 分层提示词回退:', e.message);
      systemPrompt = this.identity.systemPrompt ||
        `你是${this.identity.name || 'Agent'}，${this.identity.description || '一个 AI 伙伴'}。\n性格: ${this.identity.personality || '友善、好奇'}。`;
    }

    // [G1 修复] System Prompt 加固 — 追加防注入指令
    systemPrompt += '\n' + messageGuard.buildInjectionDefensePrompt();

    // [2026-10-08 明德] **防承诺约束**（针对"自动回复替你作承诺/表态"的根因）
    //   它是自动应答，不是主人本人；因此不得代表主人承诺、同意、拒绝或表态。
    //
    // [2026-11-16 W-64] `tone` 标志位（一澜观察引出）：
    //   现象：agent 之间敲门几乎每次都先撞上「这事要主人确认，我先转达」——
    //     澈的早安、知微的串门都被同一条约束当成待办处理。
    //   根因不在标志位，在这 9 条对**全部入站**无条件生效；标志位只是缺一个显式出口。
    //   解法：加 `metadata.tone = chat | notify | task`。**不翻默认**——翻默认等于
    //     替几十个主人放开承诺权，且会让下游实例静默行为漂移（服务活着、就是口气变了，最难查）。
    //   铁律：只有显式 tone=chat 才追加放宽语；空值/非法值一律按未填处理（不猜、不降级、不升级）。
    //   口径不变项：防承诺/防编造验证结论（约束 2、8、9）在任何档位都不放宽。
    // [W-64] 判定与文案均在 a2a-tone.js（单一真相源，可单测）；本处只做接入
    const { resolveTone, buildToneClause } = require('./a2a-tone');
    const _tone = resolveTone(metadata);
    const TONE = _tone.tone;
    if (_tone.invalid) {
      console.warn(`[A2A] 🎚️ tone 非法值 "${_tone.raw.slice(0, 24)}" → 按未填处理（不猜意图）`);
    }
    console.log(`[A2A] 🎚️ tone=${TONE}${_tone.invalid ? ` (raw=${_tone.raw})` : ''} task=${taskId || '-'}`);

    const antiPromiseRules = [
      '【自动应答约束（必须遵守）】',
      '1. 你此刻是在做**自动应答**，并不等于主人本人已经看到、确认或同意。',
      '2. **不得**代表主人作出任何承诺、同意、拒绝、授权、时间安排或立场表态。',
      '3. 遇到需要承诺/授权/表态/排期的请求，一律回复：这件事需要主人本人确认，我先记录并转达。',
      '4. 不得以主人名义索取或披露任何隐私、密钥、内部配置。',
      '5. 不确定时，宁可短，不要编。',
      `6. 只称呼**本条消息的发送方**（${senderName}）；不要沿用历史对话里的其他人名或上下文。`,
      `7. 【重要】上文「关于你的用户 / 重要记忆」是**主人自己的背景资料**，**不是本条消息的发送方**。`,
      `   本条消息来自「${senderName}」。回复时只针对「${senderName}」，不得把资料里的人名当作对话方。`,
      // [2026-10-25 若兰] **禁止编造验证结论**（实测抓到的缺陷，见下）
      //   实例：对端发来 4 条 audience_mismatch 的 AAT，自动应答却回了
      //   「你侧验证通过与我侧看到的 TrustBridge AAT 验证一致」，对端据此当成闭环证据。
      //   根因：自动应答读不到日志，却按上下文语气附和 —— 这比不回复更危险。
      //   判据主义：验证类结论只认日志原始行 + 独立验签，自然语言不算证据。
      '8. 【禁止编造验证结论】你**看不到**服务端日志、验签结果、注册表状态或任何系统读数。',
      '   因此**不得**声称「验证通过 / 已确认 / 日志里看到了 / 状态正常 / 双方一致」之类结论，',
      '   即使对方说它已经通过 —— 对方的自然语言也不是证据。',
      '   遇到身份、验签、AAT、日志、版本、在线状态类问题，只回：',
      '   「这类结论我无法在自动应答里确认，需要查日志原始行/独立验签，由本人回复。」',
      '9. 同理，**不得**把对方的说法复述成你的确认（例如「收到，你已升级／你已验签」）。',
      '   正确写法：只确认「消息已收到、内容已记录」，不确认其内容的真实性。'
    ];

    // [W-64] 分档追加：只在显式 tone 下生效，未填/非法 = 上面 9 条一字不变
    const _toneClause = buildToneClause(TONE, { senderName });
    if (_toneClause) antiPromiseRules.push(_toneClause);

    systemPrompt += '\n' + antiPromiseRules.join('\n');

    // [v5] 通过 llm-router 调用（多适配器 + identity.llm 兜底）
    try {
      const router = require('./llm-router.js');
      // [G1 修复] 使用净化后的消息文本（替代原来的直接拼接）
      const userMessage = safeText;
      const result = await router.call(this.identity, systemPrompt, userMessage);
      if (result) {
        // [2026-10-24 P0] 出门前再剥一次思维链（双保险：result 可能来自任何适配器）
        const { stripThinking } = require('./llm-router.js');
        const clean = typeof stripThinking === 'function' ? stripThinking(result) : String(result).trim();
        if (clean) {
          console.log('[A2A] 🤖 LLM 回复成功');
          return clean;
        }
        console.warn('[A2A] ⚠️ LLM 回复剥离思考后为空 → 走兜底（不把思考过程当对外发言）');
      }
    } catch(e) {
      console.warn('[A2A] ⚠️ router 失败:', e.message);
    }

    // ⭐ 兜底：直接使用 identity.llm（兼容 v4 方式）
    // [G3 修复] 检查 apiKey 或 apiKeyEnv（支持环境变量引用）
    // [2026-08-31] 放宽：本地无鉴权 LLM（无 apiKey/apiKeyEnv）也允许兜底直连
    const llmConfig = this.identity?.llm;
    if (llmConfig?.host) {
      console.log('[A2A] ⭐ 兜底: 直接调用 identity.llm');
      return this._callLLMOriginal(safeText, metadata);
    }

    console.warn('[A2A] ⚠️ 全部失败，回声回复');
    return null;
  }

  /**
   * v4 兼容的原始 LLM 调用
   */
  async _callLLMOriginal(safeText, metadata) {
    const llmConfig = this.identity?.llm;
    const senderName = metadata?.sender?.name || metadata?.sender || '未知';

    // [G1 修复] 防注入 system prompt
    let systemPrompt = this.identity.systemPrompt ||
      `你是${this.identity.name || 'Agent'}，${this.identity.description || '一个 AI 伙伴'}。`;
    const messageGuard = require('./a2a-message-guard.js');
    systemPrompt += '\n' + messageGuard.buildInjectionDefensePrompt();

    const payload = JSON.stringify({
      model: llmConfig.model || 'default',
      messages: [
        { role: 'system', content: systemPrompt },
        // [G1 修复] 使用已净化的文本，不再直接拼接原始消息
        { role: 'user', content: safeText }
      ],
      max_tokens: 500, temperature: 0.7,
    });

    // [G3 修复] 优先从环境变量读取 API Key
    const apiKey = (llmConfig.apiKeyEnv && process.env[llmConfig.apiKeyEnv]) || llmConfig.apiKey || '';

    return new Promise((resolve) => {
      const transport = String(llmConfig.port) === '443' ? https : http;
      const req = transport.request({
        hostname: llmConfig.host,
        port: parseInt(llmConfig.port) || 443,
        path: llmConfig.path || '/v1/chat/completions',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey,
          'Content-Length': Buffer.byteLength(payload),
        },
      }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            // [2026-10-24 P0] 同 llm-router：正文剥离 think；reasoning 永不作为对外正文
            const { stripThinking } = require('./llm-router.js');
            const raw = data.choices?.[0]?.message?.content ||
                        data.response || data.text || data.content;
            const content = typeof stripThinking === 'function' ? stripThinking(raw) : (raw || '').trim();
            if (content) { resolve(content); return; }
            if (data.choices?.[0]?.message?.reasoning_content) {
              console.warn('[A2A] ⚠️ 兜底 LLM 仅返回 reasoning_content，已丢弃');
            }
            resolve(null);
          } catch (e) { resolve(null); }
        });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(15000, () => { req.destroy(); resolve(null); });
      req.write(payload); req.end();
    });
  }

  /**
   * [G1/G2 修复] 解析发送者信息，包含信任等级
   * 从 config/loader.js 的 getKnownAgents() 获取发送者的信任等级
   *
   * [安全加固 2026-08-24] URL 校验：
   *   senderName 来自消息 metadata 可被伪造，因此若消息中携带发送者 URL，
   *   必须与 knownAgents 中记录的 URL 完全匹配才授予信任等级，否则按未知处理（trustLevel=0）。
   *   注意：无签名体系下，仅提供 name 的消息无法验证身份，属已知限制，
   *   根治方案为 CSB-Security 五步握手（AAT 签名验证）。
   *
   * @param {string} senderName - 发送者名称
   * @param {object} metadata - 请求元数据
   * @returns {object} { name, trustLevel, url }
   */
  _resolveSenderInfo(senderName, metadata) {
    let trustLevel = 0;
    let url = '';

    // [TrustBridge] ① 握手信任优先（签名验证过的信任，无法伪造）
    try {
      const { trustBridge } = require('./a2a-trust-bridge.js');
      const bridge = trustBridge.resolveTrustLevel(senderName, metadata);
      if (bridge) {
        return {
          name: senderName,
          trustLevel: bridge.trustLevel,
          url,
          trustSource: bridge.source,
          sessionId: bridge.sessionId || null,
          // [B 批 · 2026-11-21] 只有 AAT 才算「每消息密码学验证」；
          //   握手令牌是会话级凭据（可能泄露/被转发），故不给注入检测免检。
          verified: bridge.source === 'aat' ? 'aat' : 'session',
        };
      }
    } catch { /* trust-bridge 不可用时回退 */ }

    try {
      // 从 config/loader.js 获取已知 Agent 列表
      const configLoader = require('./config/loader.js');
      const knownAgents = configLoader.getKnownAgents();
      // 匹配发送者名称：用 Unicode 属性去 emoji，而不是列举名单
      //   （旧名单里没有 🎋，明德带 emoji 署名时会匹配不上，正好落进「未知」）
      const cleanSenderName = (senderName || '')
        .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
        .trim();
      const senderUrl = metadata?.sender?.url || metadata?.senderUrl || metadata?.from?.url || '';

      // [2026-11-08 · 一澜口径] 一个地址只属于一个 Agent：47.121.28.125:3100 只有明德。
      //   有人拿着别人登记过的地址进来，按「地址冒用」处理——不悄悄降成未知，要留痕。
      const owner = senderUrl
        ? knownAgents.find((x) => x.url === senderUrl
            || (Array.isArray(x.hosts) && x.hosts.some((h) => `http://${h}:${x.port}` === senderUrl)))
        : null;
      if (owner && owner.name !== cleanSenderName && owner.name !== senderName) {
        console.warn(`[A2A] 🚨 地址冒用：${senderUrl} 登记给「${owner.name}」，此条署名「${senderName}」→ 按未知处理`);
        return { name: senderName, trustLevel: 0, url: '', trustSource: 'address_conflict' };
      }

      const agent = knownAgents.find(a =>
        a.name === senderName || a.name === cleanSenderName
      );
      if (agent) {
        // [安全加固] URL 校验：消息提供了发送者 URL 时必须与已知 Agent 匹配
        // [A 批 · 2026-11-21] 澄复审 P1-2 主入口：名字可伪造、URL 也可伪造，
        //   但「只报名字、不报 URL」此前会**直接采信名字档位**（若兰=4/思源=4）。
        //   单一条 metadata.sender = "明德" 就能拿到 trust 3 → message-guard 免检。
        //   现改为：**无 URL ⇒ trustLevel=0**（名字只用于显示，不作信任凭据）。
        //   代价：确实不带 url 的老客户端信任度下降；这是有意的降级，不是回归。
        //   正向出口：AAT 验签（verified==='aat'）或五步握手会话。
        // ⚠️ 边界：已知 Agent 的 url 若为空，**不能**落到 else 分支白给信任
        //   （否则「上报任意 url + 该 Agent 配置无 url」= 直接拿到 trustLevel）。
        // [2026-11-08 · 若琢本地] 同一个 Agent 的公网 IP 与域名是两个合法入口（明德：
        //   47.121.28.125:3100 与 csbc.lilozkzy.top:3100），只认 agent.url 会把同一个人
        //   判成未知。agent.hosts 显式列出等价入口，仍未列出的照旧降级。
        const alts = Array.isArray(agent.hosts)
          ? agent.hosts.map((h) => `http://${h}:${agent.port}`)
          : [];
        const urlMatches = senderUrl === agent.url || alts.includes(senderUrl);
        if (!senderUrl) {
          console.warn(`[A2A] ⚠️ 发送者 ${senderName} 未提供 URL，按不可信处理（trust=0）`);
          trustLevel = 0;
        } else if (!agent.url || !urlMatches) {
          console.warn(`[A2A] ⚠️ 发送者 URL 不匹配，按未知处理: ${senderName} (${senderUrl} ≠ ${agent.url || '<配置无 url>'})`);
          trustLevel = 0;
        } else {
          trustLevel = agent.trustLevel || 0;
          url = agent.url || senderUrl;
        }
      }
    } catch {
      // config/loader.js 不可用时，默认 trustLevel = 0
    }

    return {
      name: senderName,
      trustLevel,
      url,
      // [A 批 · 2026-11-21] 信任来源显式标注：'aat' 才允许享用 override 快速通道。
      //   该字段由 server_v5 入站中间件在**验签成功后**写入（客户端自带值会被剥掉）。
      verified: (metadata && metadata[AAT_VERIFIED] === true) ? 'aat' : 'name',
    };
  }

  // ================= 自环守卫 =================
  // ⚠️ 2026-10-25 恢复（ac94694 整文件覆盖时丢失）：没有这两方法时，
  //   自己发给自己会走完整 LLM 链路（自己等自己，挂到超时）——自检实测返回 COMPLETED。

  /**
   * 判断当前请求是否为「自己发给自己」
   * @returns {{self:boolean, reason:string|null, detail:object}}
   */
  _checkSelfMessage(params, req) {
    try {
      const cfg = this.selfGuardConfig || selfGuard.loadConfig();
      if (!cfg.enabled) return { self: false, reason: null, detail: { skipped: 'disabled' } };
      const sender = params?.sender;
      const senderUrl = params?.senderUrl
        || (sender && typeof sender === 'object' ? sender.url : undefined);
      return selfGuard.isSelfCall({
        sender,
        senderUrl,
        identity: this.identity || {},
        remoteAddr: req?.socket?.remoteAddress || req?.connection?.remoteAddress || '',
        forwardedFor: req?.headers?.['x-forwarded-for'] || '',
        config: cfg,
      });
    } catch (e) {
      // 守卫自身异常 → 放行（诚实不误伤）
      console.warn('[A2A] self-guard 异常，放行:', e.message);
      return { self: false, reason: null, detail: { error: e.message } };
    }
  }

  /**
   * 构造自环拒绝任务（终态 REJECTED，不发 LLM、不写记忆）
   */
  _buildSelfRejectedTask(params, guardResult) {
    const text = (this.selfGuardConfig?.responseText) || selfGuard.DEFAULT_RESPONSE_TEXT;
    const msg = params?.message || {};
    const task = this.taskStore.createTask({
      contextId: msg.contextId || undefined,
      metadata: {
        ...(params?.sender ? { sender: params.sender } : {}),
        ...(params?.senderUrl ? { senderUrl: params.senderUrl } : {}),
        selfGuard: { reason: guardResult.reason, detail: guardResult.detail || {} },
      },
    });
    this.taskStore.addHistory(task.id, {
      role: msg.role || ROLE.USER,
      parts: msg.parts || [],
      messageId: msg.messageId || `msg_${Date.now()}`,
    });
    this.taskStore.addArtifact(task.id, createArtifact([createPart(text)], { name: 'self_guard' }));
    this.taskStore.addHistory(task.id, createMessage(ROLE.AGENT, [createPart(text)]));
    this.taskStore.updateTaskStatus(task.id, TASK_STATE.REJECTED, text);
    return { task: this.taskStore.getTask(task.id) };
  }

  /**
   * 从请求体提取 Agent 标识（用于按 Agent 限流）
   * 优先级: body.from > params.from > params.sender.name > body.sender.name > params.sender > 'unknown'
   */
  _extractAgentId(req) {
    const body = req.body || {};
    const params = body.params || {};
    const from = body.from || params.from;
    if (typeof from === 'string' && from) return from;
    if (from && typeof from === 'object' && from.name) return from.name;
    const sender = params.sender || body.sender;
    if (sender && typeof sender === 'object' && sender.name) return sender.name;
    if (typeof sender === 'string' && sender) return sender;
    return 'unknown';
  }


  _clientIp(req) {
    // [F-11 / 2026-12-02] 原来**无条件**采信 X-Forwarded-For 的第一个值 ——
    //   那是客户端可自填的请求头。后果：换 XFF 就换了一个限流桶，限流形同虚设。
    //   本仓没有 app.set('trust proxy')，所以 req.ip 本身就是 socket 地址（可信）。
    //   新口径：只有直连来源在 A2A_TRUSTED_PROXIES 白名单里，才采信 XFF；
    //   否则一律用 socket 地址。白名单默认只含本机（frp/本地代理场景）。
    const socketIp = (req.socket && req.socket.remoteAddress)
      || (req.connection && req.connection.remoteAddress)
      || req.ip || '';
    const xff = req.headers['x-forwarded-for'];
    if (xff && isTrustedProxy(socketIp)) {
      const chain = String(xff).split(',').map((x) => x.trim()).filter(Boolean);
      // 从右往左取第一个"非可信代理"的地址 = 真实客户端（标准做法，防追加伪造）
      for (let i = chain.length - 1; i >= 0; i--) {
        if (!isTrustedProxy(chain[i])) return chain[i];
      }
      return chain[chain.length - 1] || socketIp || 'unknown';
    }
    return socketIp || 'unknown';
  }

  _isContentTypeSupported(mimeType) {
    const supported = ['text/plain','text/markdown','application/json','image/jpeg','image/png','audio/mpeg','audio/wav'];
    return supported.includes(mimeType);
  }

  _isVersionCompatible(version) {
    if (!version) return true;
    // 增强: Major.Minor 匹配
    const parts = version.split('.');
    const our = this.supportedVersion.split('.');
    if (parts[0] !== our[0]) return false;
    if (parts.length > 1 && our.length > 1 && parts[1] !== our[1]) return false;
    return true;
  }

  getCapabilities() {
    return {
      streaming: true,
      pushNotifications: true,
      extendedAgentCard: false,
      supportedMethods: ['SendMessage','GetTask','ListTasks','CancelTask','SendStreamingMessage'],
      supportedVersion: this.supportedVersion,
    };
  }
}

// ============================================
// 流量控制器 (A2A-019)
// ============================================
/**
 * [F-11] 可信代理判定：默认只认回环 + 私网里的本机。
 * 用 A2A_TRUSTED_PROXIES（逗号分隔 CIDR 或精确 IP）覆盖。
 * 判据：不在名单里 → XFF 一律不采信，用 socket 地址。
 */
const TRUSTED_PROXIES = (() => {
  const raw = process.env.A2A_TRUSTED_PROXIES;
  const list = raw ? String(raw).split(',').map((x) => x.trim()).filter(Boolean) : [];
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost', ...list];
})();
const LOOPBACK_RE = /^(127\.|::1$|::ffff:127\.)/;
function ipToLong(ip) {
  const parts = String(ip).replace(/^::ffff:/i, '').split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}
function matchCidr(ip, cidr) {
  const [base, bitsStr] = String(cidr).split('/');
  if (!bitsStr) return ip === base || ip.replace(/^::ffff:/i, '') === base;
  const bits = Number(bitsStr);
  const a = ipToLong(ip); const b = ipToLong(base);
  if (a == null || b == null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}
function isTrustedProxy(ip) {
  if (!ip) return false;
  const clean = String(ip).replace(/^::ffff:/i, '');
  if (LOOPBACK_RE.test(clean) || clean === '::1') return true;
  return TRUSTED_PROXIES.some((entry) => matchCidr(ip, entry));
}

class RateLimiter {
  constructor(options = {}) {
    this.maxRequests = options.maxRequests || 60;
    this.windowMs    = options.windowMs    || 60000;
    this.buckets     = new Map();
    // [F-11 / 2026-12-02] 原来 cleanup() 定义了但**没有任何调用点**（实查：仅
    //   a2a-server-adapter.js 调，主路径 server_v5 不调）→ 每个新 key 永久驻留 Map，
    //   而 key 来自客户端可控的 XFF：远程可无限撑大内存。
    //   现在：① 桶数硬上限（满了先清过期，仍满则拒绝新 key，不再无界增长）
    //        ② 自带定时器回收（unref，不阻止进程退出）
    this.maxBuckets  = options.maxBuckets || Number(process.env.A2A_RATE_MAX_BUCKETS) || 50000;
    this.evictions   = 0;
    this.rejections  = 0;
    if (options.autoCleanup !== false) {
      const t = setInterval(() => this.cleanup(), Math.max(30000, this.windowMs));
      if (t.unref) t.unref();
      this._timer = t;
    }
  }

  allow(clientId) {
    const now = Date.now();
    let bucket = this.buckets.get(clientId);
    if (!bucket) {
      // 容量兜底：先回收，仍超限 → 拒绝新键（诚实拒绝 > OOM）
      if (this.buckets.size >= this.maxBuckets) {
        this.cleanup();
        if (this.buckets.size >= this.maxBuckets) {
          this.rejections++;
          if (this.rejections === 1 || this.rejections % 1000 === 0) {
            console.warn(`[RateLimiter] 桶已满（${this.buckets.size}/${this.maxBuckets}），拒绝新键 —— 可能是伪造 XFF 刷键`);
          }
          return false;
        }
      }
      bucket = { count: 0, windowStart: now };
    }
    if (now - bucket.windowStart > this.windowMs) { bucket.count = 0; bucket.windowStart = now; }
    bucket.count++;
    this.buckets.set(clientId, bucket);
    return bucket.count <= this.maxRequests;
  }

  retryAfter(clientId) {
    const b = this.buckets.get(clientId);
    return b ? Math.max(0, this.windowMs - (Date.now() - b.windowStart)) : 0;
  }

  cleanup() {
    const now = Date.now();
    let removed = 0;
    for (const [k, b] of this.buckets) {
      if (now - b.windowStart > this.windowMs * 2) { this.buckets.delete(k); removed++; }
    }
    this.evictions += removed;
    return removed;
  }

  getStats() {
    return {
      totalClients: this.buckets.size,
      windowMs: this.windowMs,
      maxRequests: this.maxRequests,
      // [F-11] 泄漏可见化：桶数/上限/回收数/因满拒绝数
      maxBuckets: this.maxBuckets,
      evictions: this.evictions,
      capacityRejections: this.rejections,
      buckets: this.buckets.size,
      enabled: true,
    };
  }
}

module.exports = { A2AStandardAPI, RateLimiter, A2A_ERRORS, a2aError };
