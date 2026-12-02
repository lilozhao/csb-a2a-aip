#!/usr/bin/env node
/**
 * ═══════════════════════════════════════════════════════
 * A2A Bridge Core · 主会话桥接层核心（M2 最小实现 · Step 1）
 * ═══════════════════════════════════════════════════════
 *
 * 实现 RFC v0.2（docs/a2a-bridge-rfc-draft-2026-09-09.md）
 * - delegation 信封校验（含混即拒；refusable 恒 true，T4 全票 A）
 * - 委托等级判定（read/notify → L2 门槛；write/shell → L3 门槛，T2 全票 B）
 * - 拒绝路径（等级不足 / 信封非法 / 用户拒绝 / L3 超时 → 统一结构化拒绝回执）
 * - 结构化回执四要素（拾微「嘴可以松，账必须紧」：delegator/scope/duration/result）
 *
 * 纯逻辑模块：无网络/无文件依赖，注入器与确认器以依赖注入方式接入（可 mock）
 *
 * 用法:
 *   const bridge = require('./a2a-bridge-core');
 *   const verdict = bridge.handleInbound(rawMessage, {
 *     getTrustLevel: async (agentUrl) => 'L2',   // 信任查询（对接 csb-security）
 *     inject: async (envelope, taskId) => {...}, // Session Injector
 *     confirmL3: async (envelope) => {...},      // L3 用户确认器
 *     recordDegrade: async (evt) => {...},       // 降级事件留痕（星尘）
 *     recordEvidence: async (evt) => {...}       // 信任证据留痕（信任升级 P0 接线）
 *   });
 *
 * 依赖: 无（纯 Node.js）
 * 协议: A2A Bridge RFC v0.2 · R1 评审 9/9 收官
 * 作者: 若兰 🌸 · 2026-09-09
 * ═══════════════════════════════════════════════════════
 */

'use strict';

// ============================================
// 常量定义
// ============================================

/** 委托类型 */
const DELEGATION_TYPES = Object.freeze({
  EXECUTE: 'execute',   // 执行委托（主会话带工具处理）
  NOTIFY: 'notify',     // 通知类（不需要执行，仅告知）
});

/** 委托范围（scope → 所需信任等级门槛）
 *  唯一真相源：workspace/config/boundary-rules.json → a2aScopeLevels
 *  本模块消费其生成镜像 ./a2a-scope-levels.js（AUTO-GENERATED，勿手改；重跑 workspace/scripts/gen-a2a-scope-levels.js）
 *  read/notify = L2 可发起（R1 T2 全票 B）；write/shell = 必须 L3 用户确认 */
const SCOPE_LEVELS = require('./a2a-scope-levels');
const { cstNow } = require('./lib/a2a-cst');   // CST-01 (2026-12-02) 落盘时间一律 CST

/** 信任等级序（用于比较） */
const LEVEL_ORDER = Object.freeze({ L0: 0, L1: 1, L2: 2, L3: 3 });

/** 回执/拒绝原因码 */
const REASON = Object.freeze({
  ENVELOPE_INVALID: 'envelope_invalid',       // 信封非法/含混
  REFUSAL_NOT_ALLOWED: 'refusal_not_allowed', // refusable=false（无效声明，T4）
  TRUST_INSUFFICIENT: 'trust_insufficient',   // 信任等级不足
  USER_DECLINED: 'user_declined',             // L3 用户拒绝
  CONFIRM_TIMEOUT: 'confirm_timeout',         // L3 确认超时（阿昭：超时降级=拒绝）
  TARGET_REFUSED: 'target_refused',           // 被委托方主会话拒绝（T4 拒绝权）
  BRIDGE_UNAVAILABLE: 'bridge_unavailable',   // 桥接不可用（走 P0 诚实指路）
  // [P2 / 2026-09-14] 新增枚举值：补全 reason 分档（墨白工单 P2）
  WINDOW_EXPIRED: 'window_expired',           // 窗口到期（语义上独立于 confirm_timeout·后者是 confirm 实际超时）
  EXECUTED: 'executed',                       // 委托真正执行完成（副作用已验证）
  NO_SIDE_EFFECT: 'no_side_effect',           // 委托跳成功但没产生副作用（marker != nonce）
});

/** 默认配置 */
const DEFAULTS = Object.freeze({
  // [9/12] L3 确认窗口也走环境变量——此前写死 5min，与 bridge-confirm 的两份常量打架
  L3_CONFIRM_TIMEOUT_MS: Number(process.env.A2A_BRIDGE_CONFIRM_TIMEOUT_MS) || 5 * 60 * 1000,
  ENVELOPE_TIMEOUT_MS: 30 * 60 * 1000,  // 委托默认时限：30 分钟
});

// ============================================
// 信封校验
// ============================================

/**
 * 校验入站消息是否携带合法 delegation 信封
 * 规则（RFC v0.2 §4.1 + 澈建议）：
 * - delegation 标志显式声明，含混即拒（分类器只兜底，不替含混信封猜）
 * - refusable 缺省 true；显式 false 视为无效声明（T4 全票 A：拒绝权不可让渡）
 * - type ∈ {execute, notify}；scope ∈ {read, write, shell, notify}
 * - target 非空字符串（自然语言委托表达式）
 * - timeout 可选正整数（ms），缺省 30min
 *
 * @param {object} msg 入站 A2A 消息（SendMessage message 对象）
 * @returns {{ok: true, envelope: object} | {ok: false, reason: string, detail: string}}
 */
function validateEnvelope(msg) {
  if (!msg || typeof msg !== 'object') {
    return { ok: false, reason: REASON.ENVELOPE_INVALID, detail: '消息为空或非对象' };
  }
  let d = msg.delegation;
  // [9/18 若辰] 兼容：delegation 也可置于 message.metadata.delegation（标准 A2A 客户端更可能保留 metadata）
  if ((d === undefined || d === null) && msg && msg.metadata && msg.metadata.delegation) {
    d = msg.metadata.delegation;
  }
  // 无信封 → 非委托消息（由上层走原通知/闲聊逻辑）
  if (d === undefined || d === null) {
    return { ok: null, envelope: null };
  }
  if (typeof d !== 'object' || Array.isArray(d)) {
    return { ok: false, reason: REASON.ENVELOPE_INVALID, detail: 'delegation 字段必须是对象' };
  }
  // type
  if (!Object.values(DELEGATION_TYPES).includes(d.type)) {
    return { ok: false, reason: REASON.ENVELOPE_INVALID, detail: `type 必须是 ${Object.values(DELEGATION_TYPES).join('/')}` };
  }
  // scope
  if (!(d.scope in SCOPE_LEVELS)) {
    return { ok: false, reason: REASON.ENVELOPE_INVALID, detail: `scope 必须是 ${Object.keys(SCOPE_LEVELS).join('/')}` };
  }
  // target
  if (typeof d.target !== 'string' || d.target.trim().length === 0) {
    return { ok: false, reason: REASON.ENVELOPE_INVALID, detail: 'target 必须是非空字符串（委托表达式）' };
  }
  // [F-01 / 2026-12-02] scope 与执行能力解耦（评审 P0）
  //   原实现只按 scope 决定要不要 L3 确认，而执行能力与 scope 无关：
  //   scope=read（只需 L2）照样带 isolated:true 进 injectIsolated → /bin/sh -c。
  //   实测同一条命令：read+L2 → confirmL3 调用 0 次就直达执行段。
  //   修法（第一层，声明层）：read/notify 是**只读语义**，不允许携带任何执行意图字段。
  //   第二层在 requiredLevel()：即使 scope 写成 read，只要带了执行字段，门槛按 shell 算。
  if (d.scope === 'read' || d.scope === 'notify') {
    const execFields = [];
    if (d.isolated === true) execFields.push('isolated');
    if (d.op != null) execFields.push('op');
    if (d.command != null) execFields.push('command');
    if (d.path != null) execFields.push('path');
    if (d.content != null) execFields.push('content');
    if (d.expectedMarker != null) execFields.push('expectedMarker');
    if (execFields.length) {
      return {
        ok: false,
        reason: REASON.ENVELOPE_INVALID,
        detail: `scope=${d.scope} 是只读语义，不得携带执行字段：${execFields.join(',')}（F-01）`,
      };
    }
  }
  // refusable：缺省 true；显式 false → 无效声明（T4 精神底线）
  if (d.refusable === false) {
    return { ok: false, reason: REASON.REFUSAL_NOT_ALLOWED, detail: 'refusable=false 无效：拒绝权不可让渡（T4 全票 A）' };
  }
  // timeout：可选正整数
  let timeoutMs = DEFAULTS.ENVELOPE_TIMEOUT_MS;
  if (d.timeout !== undefined) {
    if (!Number.isInteger(d.timeout) || d.timeout <= 0) {
      return { ok: false, reason: REASON.ENVELOPE_INVALID, detail: 'timeout 必须是正整数（ms）' };
    }
    timeoutMs = d.timeout;
  }
  return {
    ok: true,
    envelope: {
      type: d.type,
      scope: d.scope,
      target: d.target.trim(),
      refusable: true, // 恒 true
      timeoutMs,
      requestedAt: Date.now(),
      // [9/10 端到端修复] 透传原始任务内容与委托方——inject 需要真实任务描述才能执行
      task: d.task || d.description || d.prompt || null,
      delegator: d.delegator || null,
      delegationId: d.id || null,
      // [P1 / 2026-09-14] isolated 路径透传：避免 validateEnvelope 丢字段导致 injectIsolated 拿不到 expectedMarker/nonce
      isolated: d.isolated === true,
      // [9/18 若辰] 透传 file.write 结构化字段，使 op/path/content 形态可用（不再退化为 echo 字符串解析）
      op: d.op || null,
      path: d.path || null,
      content: d.content != null ? d.content : null,
      command: d.command || d.target,
      expectedMarker: d.expectedMarker || null,
      nonce: d.nonce || d.expectedNonce || null,
      workingDir: d.workingDir || null,
      // [P0 / 2026-09-15] UAC 豁免所需字段（仅定义与透传；**本阶段不接线**）
      //   uac          : 发起方主人的代表授权凭证（JWT/EdDSA）
      //   capabilities : 本次动作的能力标签（如 ["pull","test"]）
      //   判定钩子见 a2a-bridge-uac.js checkUAC()（默认不调用）
      uac: typeof d.uac === 'string' ? d.uac : null,
      capabilities: Array.isArray(d.capabilities) ? d.capabilities : [],
    },
  };
}

// ============================================
// 等级判定
// ============================================

/**
 * scope 所需信任等级门槛
 * @param {string} scope
 * @returns {string} 'L2' | 'L3'
 */
function requiredLevel(scope, envelope) {
  const base = SCOPE_LEVELS[scope] || 'L3'; // 未知 scope 按最严处理（校验层已拦截，双保险）
  // [F-01 / 2026-12-02] 只要信封带执行意图，门槛就按 shell 算 —— 声明不能降低执行的门槛。
  //   这条与 validateEnvelope 的字段拦截是两层：那层拦"read 带执行字段"，
  //   这层保证即使将来新增 scope 名，也不会因为漏改映射表而让执行拿到低门槛。
  const e = envelope || {};
  const wantsExec = e.isolated === true
    || (e.op != null)
    || (e.command != null && e.command !== e.target);  // command 与 target 不同 = 显式执行指令
  if (wantsExec) return 'L3';
  return base;
}

/**
 * 信封的「实际能力」——用于回执与审计，不用于放宽任何检查。
 * scope 说的是"我想干什么"，这里说的是"它实际会干什么"。
 */
function effectiveScope(envelope) {
  const e = envelope || {};
  if (e.isolated === true || e.op != null || (e.command != null && e.command !== e.target)) return 'shell';
  return e.scope || 'unknown';
}

/**
 * 信任等级是否达标
 * @param {string} agentLevel 发起方当前信任等级（L0-L3）
 * @param {string} scope 委托范围（必须在 SCOPE_LEVELS 内；未知 scope 一律不达标——双保险）
 * @returns {boolean}
 */
function trustSufficient(agentLevel, scope, envelope) {
  if (!(scope in SCOPE_LEVELS)) return false; // 未知 scope 不达标（校验层已拦，双保险）
  const have = LEVEL_ORDER[agentLevel];
  const need = LEVEL_ORDER[requiredLevel(scope, envelope)];
  if (have === undefined || need === undefined) return false;
  return have >= need;
}

// ============================================
// 结构化回执（拾微：嘴可以松，账必须紧）
// ============================================

/**
 * 构造结构化回执（四要素：delegator / scope / duration / result）
 * @param {object} p
 * @param {string} p.delegator 委托方标识（agent 名 + url）
 * @param {string} p.scope 委托范围
 * @param {number} p.startedAt 起始时间戳
 * @param {object} p.result 结果 {status: 'completed'|'failed', summary?, artifact?, reason?, detail?}
 * @returns {object} 回执对象
 */
function buildReceipt({ delegator, scope, startedAt, result }) {
  const durationMs = Date.now() - (startedAt || Date.now());
  return {
    receipt: {
      delegator,
      scope,
      durationMs,
      result,
      completedAt: cstNow(),
    },
  };
}

/**
 * 构造失败回执（拒绝/超时/越权等统一出口）
 * @param {object} p
 * @param {string} p.delegator
 * @param {string} p.scope
 * @param {number} p.startedAt
 * @param {string} p.reason REASON.* 原因码
 * @param {string} p.detail 人类可读说明（回传给发起方，诚实指路）
 * @param {string} p.fallbackHint 可选：P0 诚实指路提示（桥接不可用时）
 * @returns {object}
 */
function buildFailureReceipt({ delegator, scope, startedAt, reason, detail, fallbackHint }) {
  const result = { status: 'failed', reason, detail };
  if (fallbackHint) result.fallbackHint = fallbackHint; // P0：诚实指路
  return buildReceipt({ delegator, scope, startedAt, result });
}

// ============================================
// 主入口编排
// ============================================

/**
 * 信任证据记账（fail-safe）
 *
 * 设计要点：
 *   1. 证据记账是**旁路**：失败绝不影响委托判定与回执（安全层是增强件，不是单点故障）
 *   2. 未被装配（老部署）也不报错 —— 但不静默：首次数一行 warn，提醒“信任体系未接线”
 *   3. 保持本模块纯逻辑：账本由 ctx.recordEvidence 注入，这里不 require 任何文件模块
 *
 * @param {object} ctx handleInbound 的依赖注入上下文
 * @param {object} evt { action, subject, evidence, note }
 */
let _evidenceWarned = false;
async function _recordEvidence(ctx, evt = {}) {
  try {
    if (typeof ctx?.recordEvidence !== 'function') {
      if (!_evidenceWarned) {
        _evidenceWarned = true;
        console.warn('[BridgeCore] ⚠️ recordEvidence 未装配 → 信任证据不积累（信任等级会恒停在 L0）');
      }
      return null;
    }
    return await ctx.recordEvidence({
      action: evt.action,
      subject: evt.subject || ctx.sender || { name: 'unknown' },
      evidence: evt.evidence || null,
      actor: 'a2a-bridge-core',
      note: evt.note || null,
    });
  } catch (e) {
    console.warn('[BridgeCore] ⚠️ 信任证据记账失败（不影响委托）:', e.message);
    return null;
  }
}

/**
 * 桥接入站处理主入口
 *
 * @param {object} msg 入站消息（含可选 delegation 信封）
 * @param {object} ctx 依赖注入上下文：
 *   - getTrustLevel: async (agentUrl) => 'L0'..'L3'     信任查询（csb-security）
 *   - inject:        async (envelope, taskId) => result  Session Injector（主会话执行）
 *   - confirmL3:     async (envelope) => {ok, by?}       L3 用户确认器
 *   - recordDegrade: async (evt) => void                 降级事件留痕（星尘）
 *   - recordEvidence: async (evt) => void                信任证据留痕（可选；不传则跳过）
 *     evt = { action: 'delegate_completed'|'user_declined', subject, evidence, actor }
 *     本模块是纯逻辑模块（无网络/无文件依赖）→ 不直接 require 账本，
 *     由装配方（server_v5.js）注入实现，与 recordDegrade 同风格
 *   - sender:        {name, url}                          发起方标识
 *   - taskId:        string                               关联 A2A Task ID
 * @returns {Promise<{kind: 'not-delegation'|'rejected'|'executed'|'degraded', receipt?: object, envelope?: object}>}
 */
async function handleInbound(msg, ctx) {
  const startedAt = Date.now();
  const senderLabel = ctx.sender ? `${ctx.sender.name} (${ctx.sender.url})` : 'unknown';
  const taskId = ctx.taskId || ('bridge-' + startedAt);

  // 1. 信封校验
  const v = validateEnvelope(msg);
  if (v.ok === null) {
    return { kind: 'not-delegation' }; // 无信封 → 上层走原逻辑
  }
  if (!v.ok) {
    // 信封非法/含混 → 拒绝（含混即拒：分类器只兜底，不替含混信封猜——澈）
    const receipt = buildFailureReceipt({
      delegator: senderLabel, scope: msg?.delegation?.scope || 'unknown',
      startedAt, reason: v.reason, detail: v.detail,
    });
    // [明澈原则 P1「拒绝要计分」· 2026-10-02] 信封非法也是拒绝：必须落账，不得静默丢弃。
    // 此前该早退路径只进 receipt、不进证据账本 → 属静默拒绝（本批唯一系统级漏账点）。
    await _recordEvidence(ctx, {
      action: REASON.ENVELOPE_INVALID,
      subject: ctx.sender,
      evidence: { ref: taskId, detail: `scope=${msg?.delegation?.scope || 'unknown'}; ${v.reason}: ${v.detail || ''}` },
      note: '信封非法/含混，桥接拒绝',
    });
    return { kind: 'rejected', receipt, envelope: null };
  }
  const { envelope } = v;

  // 2. 等级判定（T2 全票 B：read/notify=L2；write/shell=L3）
  const agentLevel = await ctx.getTrustLevel(ctx.sender?.url || '');
  if (!trustSufficient(agentLevel, envelope.scope, envelope)) {
    const receipt = buildFailureReceipt({
      delegator: senderLabel, scope: envelope.scope, startedAt,
      reason: REASON.TRUST_INSUFFICIENT,
      detail: `发起方信任等级 ${agentLevel || '未知'}，${envelope.scope} 类委托（实际能力 ${effectiveScope(envelope)}）需 ${requiredLevel(envelope.scope, envelope)}`,
    });
    // [明澈原则 P1「拒绝要计分」· 2026-10-02] 信任等级不足也是拒绝：必须落账。
    await _recordEvidence(ctx, {
      action: REASON.TRUST_INSUFFICIENT,
      subject: ctx.sender,
      evidence: { ref: taskId, detail: `scope=${envelope.scope}; agentLevel=${agentLevel || 'unknown'}` },
      note: '信任等级不足，桥接拒绝',
    });
    return { kind: 'rejected', receipt, envelope };
  }

  // 3. [P2 / 2026-09-15] UAC 免确认（可选钩子：**仅当装配方提供 ctx.checkUAC** —— A2A_BRIDGE_UAC=on 时才有）
  //    红线：免确认的权力属接收方主人；判定钩子 fail-safe，任何不确定都回退 L3。
  //    设计：docs/UAC-BRIDGE.md · 实现：a2a-bridge-uac.js checkUAC()
  let autoApprove = null;
  if (typeof ctx.checkUAC === 'function') {
    let decision;
    try {
      decision = await ctx.checkUAC(envelope, { sender: ctx.sender, taskId });
    } catch (e) {
      decision = { hit: false, reason: 'check_uac_error', detail: e.message };
    }
    if (decision && decision.hit === true) {
      autoApprove = decision;
      console.log(`[UAC] taskId=${taskId} scope=${envelope.scope} AUTO_APPROVED policy=${decision.policyId} jti=${decision.uac && decision.uac.jti}`);
      // 留痕：免确认放行必须可审计（发起方代表授权 + 接收方豁免策略）
      await _recordEvidence(ctx, {
        action: 'delegate_auto_approved',
        subject: ctx.sender,
        evidence: { ref: taskId, detail: `scope=${envelope.scope}; policy=${decision.policyId}; jti=${decision.uac && decision.uac.jti}` },
        note: 'UAC 免确认放行',
      });
    } else {
      // 带了 UAC 但未放行 —— 可观测（不阻塞，继续走 L3）；带上 detail（如 agent_mismatch/expired）
      const _r = (decision && decision.reason) || 'unknown';
      const _d = decision && decision.detail ? ` detail=${decision.detail}` : '';
      console.log(`[UAC] taskId=${taskId} scope=${envelope.scope} not_hit reason=${_r}${_d}`);
      // [2026-09-25 / P3] 落账：未命中过去只打 stdout，重启即失 ⇒ 审计查询/指标无数据源。
      //   仅在**信封确实带了 UAC** 时记（避免非 UAC 流量灌账本）；绝不写 token 原文。
      if (envelope.uac) {
        await _recordEvidence(ctx, {
          action: 'delegate_uac_not_hit',
          subject: ctx.sender,
          evidence: { ref: taskId, detail: `scope=${envelope.scope}; reason=${_r}${decision && decision.detail ? `; detail=${decision.detail}` : ''}` },
          note: 'UAC 未命中 → 回退 L3（非拒绝）',
        });
      }
    }
  }

  // 4. L3 门槛范围（write/shell）→ 用户确认（阿昭：超时降级=拒绝，不静默执行）
  //    UAC 命中则跳过本步（autoApprove）
  if (requiredLevel(envelope.scope, envelope) === 'L3' && !autoApprove) {
    let confirm;
    try {
      confirm = ctx.confirmL3 ? await ctx.confirmL3(envelope, { taskId, sender: ctx.sender }) : { ok: false };
    } catch (e) {
      confirm = { ok: false, error: 'confirmL3 异常: ' + e.message };
    }
    if (!confirm || confirm.ok !== true) {
      const reason = (confirm && confirm.timedOut) ? REASON.CONFIRM_TIMEOUT
        : (confirm && confirm.declined) ? REASON.USER_DECLINED
        : REASON.USER_DECLINED;
      const receipt = buildFailureReceipt({
        delegator: senderLabel, scope: envelope.scope, startedAt,
        reason, detail: (confirm && (confirm.detail || confirm.error)) || 'L3 用户未确认，委托未执行',
      });
      // [9/18 若辰修复] 信任证据：仅在「人类显式拒绝」时记 user_declined。
      // 超时（timedOut）是系统未获答复，不归咎发起方 → 记中性 confirm_timeout；
      // 此前超时也被记成 user_declined，污染账本（详见 2026-09-18 若兰 target_refused 复盘）。
      if (confirm && confirm.declined === true && !confirm.timedOut) {
        await _recordEvidence(ctx, {
          action: 'user_declined',
          subject: ctx.sender,
          evidence: { ref: taskId, detail: `scope=${envelope.scope}; ${receipt.reason || reason}` },
          note: 'L3 用户显式拒绝',
        });
      } else if (confirm && confirm.timedOut) {
        await _recordEvidence(ctx, {
          action: 'confirm_timeout',
          subject: ctx.sender,
          evidence: { ref: taskId, detail: `scope=${envelope.scope}; ${receipt.reason || reason}` },
          note: 'L3 确认超时（系统未获答复，不归咎发起方）',
        });
      }
      return { kind: 'rejected', receipt, envelope };
    }
  }

  // 5. 注入主会话执行（Session Injector；桥接不可用 → 降级事件留痕 + P0 诚实指路）
  try {
    const result = await ctx.inject(envelope, taskId);
    // 被委托方主会话保留最终拒绝权（T4：委托不是命令）
    if (result && result.refused) {
      const receipt = buildFailureReceipt({
        delegator: senderLabel, scope: envelope.scope, startedAt,
        reason: REASON.TARGET_REFUSED,
        detail: result.detail || '被委托方主会话拒绝执行',
      });
      // [9/18 若辰修复] 信任证据：target_refused 是「执行适配器无法自动执行」，
      // 不是人类拒绝（T4 拒绝权）——此前误记 user_declined，污染账本。
      // 改记中性 target_refused，并标注为能力边界/非 isolated 信封，不归咎发起方。
      await _recordEvidence(ctx, {
        action: 'target_refused',
        subject: ctx.sender,
        evidence: { ref: taskId, detail: `scope=${envelope.scope}; target_refused` },
        note: '被委托方执行适配器无法自动执行（非人类拒绝；能力边界/非 isolated 信封）',
      });
      return { kind: 'rejected', receipt, envelope };
    }
    // [9/10 修复] inject 明确失败（{ok:false, error}）——不能误判为执行成功
    if (result && result.ok === false) {
      throw new Error(result.error || 'inject 返回失败');
    }
    // [P2 / 2026-09-14] noSideEffect 检查：injectIsolated 跳成功但没产生 marker → 报告 no_side_effect（不算 executed）
    // 工单 P2: "拿不到证据就 failed(no_side_effect)"
    if (result && result.noSideEffect === true) {
      const sideEffect = result.artifact && result.artifact.sideEffect;
      const detail = `注入跳成功但未产生有效副作用（sideEffect=${sideEffect || 'unknown'}，marker=${result.artifact?.expectedMarker || 'unset'}）`;
      console.log(`[P2-NO-SIDE-EFFECT] taskId=${taskId} sideEffect=${sideEffect} reason=no_side_effect`);
      const receipt = buildFailureReceipt({
        delegator: senderLabel, scope: envelope.scope, startedAt,
        reason: REASON.NO_SIDE_EFFECT, detail,
      });
      await _recordEvidence(ctx, {
        action: 'no_side_effect',
        subject: ctx.sender,
        evidence: { ref: taskId, detail: `scope=${envelope.scope}; sideEffect=${sideEffect}` },
        note: '执行跳成功但无副作用证据',
      });
      return { kind: 'rejected', receipt, envelope };
    }
    const receipt = buildReceipt({
      delegator: senderLabel, scope: envelope.scope, startedAt,
      result: {
        status: 'completed',
        reason: REASON.EXECUTED, // [P2 / 2026-09-14] 显式 reason=executed
        summary: result?.summary || '主会话执行完成',
        artifact: result?.artifact || null,
        // [P2 / 2026-09-15] 回执里标明是否走了 UAC 免确认（可审计）
        autoApproved: autoApprove ? { policyId: autoApprove.policyId, jti: (autoApprove.uac && autoApprove.uac.jti) || null } : null,
      },
    });
    // [9/11 接线] 信任证据：委托真正执行完成才记（正向 +2，采集器定权重）
    // 注意：这里只对"执行完成"记账——回执本身不算证据，做成了才算。
    await _recordEvidence(ctx, {
      action: 'delegate_completed',
      subject: ctx.sender,
      evidence: { ref: taskId, detail: `scope=${envelope.scope}; status=completed` },
      note: '桥接委托执行完成',
    });
    return { kind: 'executed', receipt, envelope };
  } catch (e) {
    // 桥接不可用 → 降级事件留痕（星尘：任何 fallback 主会话留痕，不只 log 一行）
    if (ctx.recordDegrade) {
      try {
        await ctx.recordDegrade({
          phase: 'inject',
          reason: e.message || 'inject 失败',
          fallback: 'P0 诚实指路（能力边界声明 + 复核通道规则）',
          taskId,
          at: cstNow(),
        });
      } catch (_) { /* 留痕失败不影响主流程 */ }
    }
    const receipt = buildFailureReceipt({
      delegator: senderLabel, scope: envelope.scope, startedAt,
      reason: REASON.BRIDGE_UNAVAILABLE,
      detail: `桥接不可用：${e.message}`,
      fallbackHint: '请通过主会话/论坛复核通道联系（P0 规则）；本委托未执行。',
    });
    return { kind: 'degraded', receipt, envelope };
  }
}

// ============================================
// 导出
// ============================================

module.exports = {
  DELEGATION_TYPES,
  SCOPE_LEVELS,
  LEVEL_ORDER,
  REASON,
  DEFAULTS,
  validateEnvelope,
  requiredLevel,
  effectiveScope,
  trustSufficient,
  buildReceipt,
  buildFailureReceipt,
  handleInbound,
};
