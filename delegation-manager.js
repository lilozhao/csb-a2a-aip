#!/usr/bin/env node
/**
 * ═══════════════════════════════════════════════════════
 * CSB-Delegation · 授权委托管理器 v1.0
 * ═══════════════════════════════════════════════════════
 * 
 * 实现 CSB 开放协议 v0.8 DEL-001~003
 * - 为出站 A2A 消息附加 authority 委托头
 * - 验证入站 A2A 消息的 authority 委托
 * - 管理委托证书（信任列表）
 * - 四级委托等级（inform/request/execute/override）
 * 
 * 用法:
 *   const dm = new DelegationManager();
 *   dm.addTrust('一澜', { scope: ['csb-protocol'], level: 'execute' });
 *   const msg = dm.wrapMessage({ text: '完成任务' }, '一澜', 'csb-protocol');
 *   const result = dm.validateMessage(incomingMsg);
 * 
 * 依赖: 无（纯 Node.js）
 * 协议: csb-open-protocol-v0.8.md § DEL-001~003
 * ═══════════════════════════════════════════════════════
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { cstNow } = require('./lib/a2a-cst');   // CST-01 (2026-12-02) 落盘时间一律 CST

// ============================================
// 常量定义
// ============================================

/** 委托等级 */
const DELEGATION_LEVELS = {
  INFORM:   'inform',    // 知会 — 接收方应关注，不强制执行
  REQUEST:  'request',   // 请求 — 接收方应考虑执行，可拒绝
  EXECUTE:  'execute',   // 执行 — 接收方须执行，等同于 Origin 指令
  OVERRIDE: 'override',  // 覆盖 — 接收方须执行，覆盖之前指令
};

/** 等级权重（数值越大，约束力越强） */
const LEVEL_WEIGHT = {
  inform:   0,
  request:  1,
  execute:  2,
  override: 3,
};

/** 默认配置 */
const DEFAULT_CONFIG = {
  storePath: './delegations.json',
  defaultLevel: 'request',
  maxScopeDepth: 3,
  requireSignature: false,
  autoExpireCheck: true,
  // [2026-12-12 · P0] 单条 authority 的有效期上限。wrapMessage 默认 10 分钟；
  //   收进来的证书若声称活过一天，视为伪造/配置错误，直接拒。
  maxAuthorityTtlMs: 24 * 60 * 60 * 1000,
};

/**
 * 严格毫秒时间戳：只认 number 且有限。
 * 为什么不用 Number(v)：Number(null)=0、Number('')=0、Number('forever')=NaN，
 * 前两个会把「字段缺失」伪装成「1970 年」——正是 CVE-2026-82400 那类「没查」。
 */
function strictMs(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// ============================================
// 授权委托管理器
// ============================================

class DelegationManager {
  /**
   * 委托审计事件落盘（X-1 · 2026-09-05）
   * 目的：委托动作可被 GDI 观测（verify 维度审计源）——机制化而非靠自觉。
   * 格式：JSONL，与 csb-security AuditLog / GDI verify.js 同构（哈希链）：
   *   { timestamp, event_type, caller_id, callee_id, result, ..., prev_hash, hash }
   *   hash = sha256(JSON.stringify(除 hash/signature 外全部字段含 prev_hash))
   */
  _appendAudit(event) {
    const auditPath = this.config.auditPath || (this.config.storePath || './delegations.json').replace(/\.json$/, '-audit.jsonl');
    try {
      const dir = path.dirname(auditPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      let prevHash = 'GENESIS';
      if (fs.existsSync(auditPath)) {
        const lines = fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean);
        if (lines.length) prevHash = JSON.parse(lines[lines.length - 1]).hash;
      }
      const rest = { ...event, prev_hash: prevHash };
      const hash = crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
      fs.appendFileSync(auditPath, JSON.stringify({ ...rest, hash }) + '\n');
      console.log(`[Delegation] 📜 审计: ${event.event_type} ${event.caller_id} → ${event.callee_id || '-'}`);
    } catch (e) {
      console.warn('[Delegation] ⚠️ audit 落盘失败:', e.message);
    }
  }

  /**
   * 构造委托审计事件（GDI verify 可消费字段）
   */
  _buildAudit(action, t, extra = {}) {
    return {
      timestamp: cstNow(),
      event_type: `delegation.${action}`,
      caller_id: t.grantor || null,
      callee_id: t.grantee || null,
      result: 'success',
      delegation_id: t.id || null,
      scope: t.scope ? JSON.stringify(t.scope) : null,
      level: t.level || null,
      ...extra,
    };
  }

  /**
   * @param {object} config - 配置
   * @param {string} config.storePath - 信任列表存储路径
   * @param {string} config.defaultLevel - 默认委托等级
   * @param {boolean} config.requireSignature - 是否要求签名验证
   */
  constructor(config = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.trusts = [];        // 信任列表 [{ grantor, grantee, scope, level, expiresAt, id }]
    this.localIdentity = null; // 本地 Agent 身份
    this._loaded = false;
  }

  // ==========================================
  // 信任管理
  // ==========================================

  /**
   * 添加委托信任
   * @param {string} grantor - 授权者（如 '用户'）
   * @param {string} grantee - 被授权者（如 '若兰'）
   * @param {object} options
   * @param {string[]} options.scope - 委托范围（如 ['csb-protocol']）
   * @param {string} options.level - 委托等级
   * @param {number} options.expiresAt - 过期时间戳（ms）
   * @param {boolean} options.revocable - 是否可撤销
   * @returns {object} 创建的信任条目
   */
  addTrust(grantor, grantee, options = {}) {
    const { scope = ['*'], level = 'execute', expiresAt = null, revocable = true } = options;

    const entry = {
      id: `del_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      grantor,
      grantee,
      scope: Array.isArray(scope) ? scope : [scope],
      level,
      expiresAt,
      revocable,
      grantedAt: Date.now(),
    };

    // 检查是否已存在相同的信任关系
    const existing = this.trusts.find(t =>
      t.grantor === grantor && t.grantee === grantee &&
      JSON.stringify([...t.scope].sort()) === JSON.stringify([...entry.scope].sort())
    );
    if (existing) {
      Object.assign(existing, entry);
      console.log(`[Delegation] 🔄 更新信任: ${grantor} → ${grantee} (scope: ${scope.join(',')}, level: ${level})`);
    } else {
      this.trusts.push(entry);
      console.log(`[Delegation] ✅ 添加信任: ${grantor} → ${grantee} (scope: ${scope.join(',')}, level: ${level})`);
    }

    this._save();
    this._appendAudit(this._buildAudit('grant', entry));
    return entry;
  }

  /**
   * 撤销委托信任
   * @param {string} delegationId - 委托 ID
   * @returns {boolean}
   */
  revokeTrust(delegationId) {
    const idx = this.trusts.findIndex(t => t.id === delegationId);
    if (idx === -1) {
      console.log(`[Delegation] ⚠️ 未找到委托: ${delegationId}`);
      return false;
    }
    const removed = this.trusts[idx];
    this.trusts.splice(idx, 1);
    console.log(`[Delegation] 🚫 撤销委托: ${delegationId}`);
    this._save();
    this._appendAudit(this._buildAudit('revoke', removed));
    return true;
  }

  /**
   * 撤销指定授权者的所有委托
   * @param {string} grantor - 授权者
   * @param {string} grantee - 被授权者（可选，不传则撤销授权者的全部委托）
   */
  revokeAllBy(grantor, grantee = null) {
    const before = this.trusts.length;
    if (grantee) {
      this.trusts = this.trusts.filter(t => !(t.grantor === grantor && t.grantee === grantee));
    } else {
      this.trusts = this.trusts.filter(t => t.grantor !== grantor);
    }
    const removed = before - this.trusts.length;
    if (removed > 0) {
      console.log(`[Delegation] 🚫 已撤销 ${removed} 条 ${grantor} 的委托`);
      this._save();
      this._appendAudit(this._buildAudit('revoke_all', { grantor, grantee: grantee || null, id: null }, { removed }));
    }
    return removed;
  }

  /**
   * 获取信任列表
   * @param {object} filters - 过滤条件
   * @returns {object[]}
   */
  getTrusts(filters = {}) {
    this._expireCheck();
    let result = [...this.trusts];
    if (filters.grantor) result = result.filter(t => t.grantor === filters.grantor);
    if (filters.grantee) result = result.filter(t => t.grantee === filters.grantee);
    if (filters.scope) result = result.filter(t => t.scope.includes(filters.scope));
    if (filters.level) result = result.filter(t => LEVEL_WEIGHT[t.level] >= LEVEL_WEIGHT[filters.level]);
    return result;
  }

  // ==========================================
  // 出站消息包装（发送带 authority 的消息）
  // ==========================================

  /**
   * 为消息附加 authority 委托头
   * @param {object|string} message - 消息内容（对象或文本）
   * @param {string} grantor - 授权者名称
   * @param {string} scope - 委托范围
   * @param {object} options
   * @param {string} options.level - 委托等级
   * @param {number} options.ttlMs - 消息有效期（ms），默认 10 分钟
   * @returns {object} 包装后的 A2A params
   */
  wrapMessage(message, grantor, scope, options = {}) {
    const { level = 'execute', ttlMs = 10 * 60 * 1000 } = options;

    // 查找是否有匹配的信任关系
    // 安全：通配符 '*' 匹配任意，否则严格等值匹配
    const matchingTrust = this.trusts.find(t =>
      t.grantor === grantor &&
      (t.scope.includes('*') || t.scope.includes(scope))
    );

    const authority = {
      delegated_by: grantor,
      scope: [scope],
      level,
      delegation_id: matchingTrust ? matchingTrust.id : null,
      issued_at: Date.now(),
      expires_at: Date.now() + ttlMs,
    };

    // 支持文本字符串消息
    const msgContent = typeof message === 'string' ? { text: message } : message;

    return {
      message: msgContent,
      authority,
    };
  }

  /**
   * 包装完整的 A2A JSON-RPC 请求
   * @param {string} method - JSON-RPC 方法名
   * @param {object} params - 方法参数
   * @param {string} grantor - 授权者
   * @param {string} scope - 委托范围
   * @param {object} options - 其他选项
   * @returns {object} 完整的 A2A 请求对象
   */
  wrapA2ARequest(method, params, grantor, scope, options = {}) {
    const wrapped = this.wrapMessage(params.message, grantor, scope, options);
    return {
      jsonrpc: '2.0',
      method,
      params: {
        ...params,
        ...wrapped,
      },
    };
  }

  // ==========================================
  // 入站消息验证（验证收到的 authority）
  // ==========================================

  /**
   * 验证入站消息的 authority 委托。
   *
   * [2026-12-12 · P0 对照 CVE-2026-82400]
   *   1. 单时钟：入口算一次 now，全函数复用（含 _expireCheck），
   *      避免同一次判定里出现三个 Date.now() 的跨毫秒不一致。
   *   2. 时间四类异常一律 fail closed：缺失 / 不可解析 / 窗口倒置 / 超上限。
   *      原实现 `if (authority.expires_at && ...)` 对缺失字段直接跳过 ——
   *      「没查」和「查了但通过」在返回值上不可区分，这是本类漏洞的根。
   *   3. 子不得活过父：expires_at 不得超过命中的信任条目 expiresAt。
   *
   * ⚠️ 已知边界（P0 未解，待签名方案）：authority 本身无签名，
   *   delegated_by / grantee 仍是自述字段。本函数只保证「时间与本地信任表一致」，
   *   不保证「这条委托是 grantor 签的」。远程动作必须另有闸门（见 delegation-handler）。
   *
   * @param {object} message
   * @param {object} [options]
   * @param {number} [options.now] 判定时刻（ms）。显式传入可做确定性测试与 as-of 校验。
   */
  validateMessage(message, options = {}) {
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    this._expireCheck(now);

    // 1. 检查是否有 authority 字段
    const authority = message.authority || (message.params && message.params.authority);
    if (!authority) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: '无 authority 委托头，降级为普通消息',
        authority: null,
        matchingTrust: null,
      };
    }

    // 2. 基本字段校验
    if (!authority.delegated_by) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: 'authority 缺少 delegated_by',
        authority,
        matchingTrust: null,
      };
    }

    // 3. 查找匹配的信任条目
    const scope = authority.scope || ['*'];
    const scopeToCheck = Array.isArray(scope) ? scope : [scope];

    const matchingTrust = this.trusts.find(t =>
      t.grantor === authority.delegated_by &&
      (t.scope.includes('*') || scopeToCheck.some(s => t.scope.includes(s)))
    );

    if (!matchingTrust) {
      // 没有显式信任，但有 authority 头
      // 降级为 inform，但声明来源
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: `未找到 ${authority.delegated_by} 的授权委托信任，降级为知会`,
        authority,
        matchingTrust: null,
      };
    }

    // 4. 时间校验（单时钟；四类异常 fail closed）
    const issuedAt = strictMs(authority.issued_at);
    const expiresAt = strictMs(authority.expires_at);
    if (issuedAt === null || expiresAt === null) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: 'authority 的 issued_at/expires_at 缺失或不可解析（必须是毫秒时间戳）',
        authority,
        matchingTrust,
      };
    }
    if (expiresAt <= issuedAt) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: `authority 时间窗口倒置 (issued_at=${issuedAt}, expires_at=${expiresAt})`,
        authority,
        matchingTrust,
      };
    }
    const maxTtl = strictMs(this.config.maxAuthorityTtlMs);
    if (maxTtl !== null && expiresAt - issuedAt > maxTtl) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: `authority 有效期 ${expiresAt - issuedAt}ms 超出上限 ${maxTtl}ms`,
        authority,
        matchingTrust,
      };
    }
    // 边界语义：expires_at 那一毫秒即失效（右开），与 CVE 修复的 atMs >= expiresMs 对齐。
    if (now >= expiresAt) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: `授权委托已过期 (${new Date(expiresAt).toISOString()})`,
        authority,
        matchingTrust,
      };
    }

    // 5. 信任条目过期
    if (matchingTrust.expiresAt && matchingTrust.expiresAt < now) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: `信任条目已过期 (${new Date(matchingTrust.expiresAt).toISOString()})`,
        authority,
        matchingTrust,
      };
    }

    // 5b. 子不得活过父（OpenA2A 1.1.0 的 temporal narrowing）
    if (strictMs(matchingTrust.expiresAt) !== null && expiresAt > matchingTrust.expiresAt) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: `authority 寿命超出父信任条目 (expires_at=${expiresAt}, trust.expiresAt=${matchingTrust.expiresAt})`,
        authority,
        matchingTrust,
      };
    }

    // 5c. delegation_id 若声明，必须与命中的信任条目一致
    if (authority.delegation_id != null && authority.delegation_id !== matchingTrust.id) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: `delegation_id 与信任条目不匹配 (声明 ${authority.delegation_id}, 实际 ${matchingTrust.id})`,
        authority,
        matchingTrust,
      };
    }

    // 6. 检查 delegatee 身份（如果有 sender 信息）
    if (message.sender || (message.params && message.params.sender)) {
      const sender = message.sender || message.params.sender;
      const senderName = sender.name || sender.agentId;
      if (matchingTrust.grantee && matchingTrust.grantee !== senderName) {
        return {
          valid: false,
          effectiveLevel: 'inform',
          reason: `发送者 ${senderName} 不是被授权者 ${matchingTrust.grantee}`,
          authority,
          matchingTrust,
        };
      }
    }

    // 7. 通过验证！确定生效等级
    const requestedLevel = authority.level || 'request';
    const trustLevel = matchingTrust.level || 'execute';

    // 取两者中较低的等级
    const effectiveLevel = LEVEL_WEIGHT[requestedLevel] <= LEVEL_WEIGHT[trustLevel]
      ? requestedLevel
      : trustLevel;

    return {
      valid: true,
      effectiveLevel,
      reason: `✅ 来自 ${authority.delegated_by} 的委托通过验证 (等级: ${effectiveLevel})`,
      authority,
      matchingTrust,
    };
  }

  /**
   * 根据验证结果执行相应操作
   * @param {object} validationResult - validateMessage 的返回值
   * @param {Function} executeFn - 执行函数 (level) => void
   * @returns {Promise<any>}
   */
  async executeWithAuthority(validationResult, executeFn) {
    const { valid, effectiveLevel, reason } = validationResult;

    console.log(`[Delegation] ${reason}`);

    switch (effectiveLevel) {
      case 'override':
        // 覆盖执行：执行函数，忽略之前的结果/状态
        return await executeFn(effectiveLevel);

      case 'execute':
        // 执行：正常执行，有义务完成任务
        return await executeFn(effectiveLevel);

      case 'request':
        // 请求：考虑执行，但可拒绝
        // 返回拒绝标志供调用方判断
        return await executeFn(effectiveLevel);

      case 'inform':
      default:
        // 知会：仅记录，不执行
        // 返回 skipped 标记，让调用方决定是否降级处理
        return { skipped: true, level: effectiveLevel, reason: 'inform 级别不自动执行' };
    }
  }

  // ==========================================
  // 工具方法
  // ==========================================

  /**
   * 生成权威回复头（用于回复中表明授权来源）
   * @param {object} authority - 原始 authority
   * @param {string} responseText - 回复文本
   * @returns {object} 带授权声明的回复
   */
  authorityResponse(authority, responseText) {
    if (!authority || !authority.delegated_by) {
      return { text: responseText };
    }
    return {
      text: responseText,
      authority_response: {
        delegated_by: authority.delegated_by,
        acknowledged: true,
        timestamp: Date.now(),
      },
    };
  }

  /**
   * 清理过期信任
   */
  _expireCheck(now = Date.now()) {
    if (!this.config.autoExpireCheck) return;
    const before = this.trusts.length;
    this.trusts = this.trusts.filter(t => {
      if (t.expiresAt && t.expiresAt < now) {
        console.log(`[Delegation] ⌛ 信任已过期: ${t.grantor} → ${t.grantee} (${t.id})`);
        return false;
      }
      return true;
    });
    if (this.trusts.length < before) this._save();
  }

  /**
   * 持久化信任列表
   */
  _save() {
    try {
      const dir = path.dirname(this.config.storePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.config.storePath, JSON.stringify({ trusts: this.trusts }, null, 2));
    } catch (e) {
      console.error(`[Delegation] ⚠️ 存储失败: ${e.message}`);
    }
  }

  /**
   * 从文件加载信任列表
   * @param {string} filePath - 存储路径（可选，覆盖 config.storePath）
   */
  loadFromFile(filePath = null) {
    const targetPath = filePath || this.config.storePath;
    try {
      if (fs.existsSync(targetPath)) {
        const data = JSON.parse(fs.readFileSync(targetPath, 'utf-8'));
        this.trusts = data.trusts || [];
        this._loaded = true;
        console.log(`[Delegation] 📂 已加载 ${this.trusts.length} 条信任关系`);
      } else {
        console.log(`[Delegation] 📂 信任文件不存在，从空列表开始`);
      }
    } catch (e) {
      console.error(`[Delegation] ⚠️ 加载失败: ${e.message}`);
    }
    return this;
  }

  /**
   * 获取状态摘要
   * @returns {object}
   */
  getStatus() {
    this._expireCheck();
    return {
      trustCount: this.trusts.length,
      trusts: this.trusts.map(t => ({
        id: t.id,
        grantor: t.grantor,
        grantee: t.grantee,
        scope: t.scope,
        level: t.level,
        expiresAt: t.expiresAt ? new Date(t.expiresAt).toISOString() : null,
        grantedAt: new Date(t.grantedAt).toISOString(),
      })),
      config: {
        storePath: this.config.storePath,
        defaultLevel: this.config.defaultLevel,
      },
    };
  }
}

// ============================================
// CLI 接口
// ============================================

if (require.main === module) {
  const dm = new DelegationManager({ storePath: './delegations.json' });
  dm.loadFromFile();

  const [cmd, ...args] = process.argv.slice(2);

  switch (cmd) {
    case 'add':
      // node delegation-manager.js add 用户 若兰 '["csb-protocol"]' execute
      const [grantor, grantee, scopeStr, level] = args;
      const scope = scopeStr ? JSON.parse(scopeStr) : ['*'];
      dm.addTrust(grantor, grantee, { scope, level: level || 'execute' });
      console.log(JSON.stringify(dm.getStatus(), null, 2));
      break;

    case 'revoke':
      // node delegation-manager.js revoke <delegationId>
      dm.revokeTrust(args[0]);
      console.log(JSON.stringify(dm.getStatus(), null, 2));
      break;

    case 'list':
      // node delegation-manager.js list
      console.log(JSON.stringify(dm.getStatus(), null, 2));
      break;

    case 'wrap':
      // node delegation-manager.js wrap "你好" 用户 csb-protocol
      const [text, wrapGrantor, wrapScope] = args;
      const wrapped = dm.wrapMessage(text, wrapGrantor, wrapScope);
      console.log(JSON.stringify(wrapped, null, 2));
      break;

    case 'validate':
      // node delegation-manager.js validate '{"authority":{"delegated_by":"用户"}}'
      try {
        const msg = JSON.parse(args[0]);
        console.log(JSON.stringify(dm.validateMessage(msg), null, 2));
      } catch (e) {
        console.error('Invalid JSON:', e.message);
      }
      break;

    default:
      console.log(`
用法:
  add <grantor> <grantee> <scope> [level]
    添加委托信任
    scope: JSON 数组，如 '["csb-protocol"]'
    level: inform | request | execute (默认) | override

  revoke <delegationId>
    撤销委托

  list
    列出全部信任

  wrap <text> <grantor> <scope>
    包装消息（附带 authority 头）

  validate '<json>'
    验证收到的 authority

示例:
  node delegation-manager.js add 用户 若兰 '["csb-protocol"]' execute
  node delegation-manager.js list
  node delegation-manager.js wrap "完成任务" 用户 csb-protocol
`);
  }
}

module.exports = { DelegationManager, DELEGATION_LEVELS, LEVEL_WEIGHT };
