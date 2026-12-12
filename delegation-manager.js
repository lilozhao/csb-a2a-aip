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

/** 规范化 scope：只接受非空字符串数组（或单个字符串）。非法返回 null —— 由调用方 fail closed。 */
function normScope(scope) {
  if (typeof scope === 'string') scope = [scope];
  if (!Array.isArray(scope) || scope.length === 0) return null;
  const out = [];
  for (const s of scope) {
    if (typeof s !== 'string' || s.trim() === '') return null;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * scope 收窄判定：child ⊆ parent。
 *
 * 规则（比字符串包含严格，避免「csb-protocol-v2 包含 csb-protocol」这类错判）：
 *   · 父含 '*'      → 任意子集成立（通配向下放开）
 *   · 父不含 '*'，子含 '*' → **不成立**（子不能比父更宽）
 *   · 其余          → 子每一项必须逐字出现在父里
 *
 * @returns {boolean} 只有明确的「是子集」才返回 true；输入非法一律 false（fail closed）
 */
function scopeSubset(child, parent) {
  const c = normScope(child);
  const p = normScope(parent);
  if (c === null || p === null) return false;
  if (p.includes('*')) return true;
  if (c.includes('*')) return false;
  return c.every((s) => p.includes(s));
}

/** level 收窄：子等级不得高于父（数值越大约束力越强） */
function levelRank(level) {
  return Object.prototype.hasOwnProperty.call(LEVEL_WEIGHT, level) ? LEVEL_WEIGHT[level] : null;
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
    const {
      level = 'execute',
      ttlMs = 10 * 60 * 1000,
      now = Date.now(),
      parent = null,
      grantee = null,
    } = options;

    // 签发侧同样 fail closed：非法 scope/level 不落成一张假证书。
    const scopeArr = normScope(scope);
    if (scopeArr === null) throw new Error('wrapMessage: scope 必须是非空字符串或字符串数组');
    const lv = levelRank(level);
    if (lv === null) throw new Error(`wrapMessage: level 非法（收到 ${JSON.stringify(level)}）`);

    // 查找是否有匹配的信任关系（scope 收窄判定，替换原来的字符串包含）
    const matchingTrust = this.trusts.find(t =>
      t.grantor === grantor && scopeSubset(scopeArr, t.scope)
    );

    let chain = null;
    let expiresAtMs = now + ttlMs;

    if (parent) {
      // [四维度 · 创建时拒] 子不得声明超出父的任何一项 —— 与验证侧同尺。
      // 理由：在数据产生的地方拒绝非法状态，比只在消费的地方检查便宜得多。
      if (typeof parent.delegated_by !== 'string' || !parent.delegated_by) {
        throw new Error('wrapMessage: parent 缺 delegated_by');
      }
      if (parent.grantee !== grantor) {
        throw new Error(`wrapMessage: 本跳 grantor(${grantor}) 必须是 parent.grantee(${parent.grantee})`);
      }
      const pScope = normScope(parent.scope);
      if (pScope === null) throw new Error('wrapMessage: parent.scope 非法');
      if (!scopeSubset(scopeArr, pScope)) {
        throw new Error(`wrapMessage: scope ${JSON.stringify(scopeArr)} 超出 parent ${JSON.stringify(pScope)}`);
      }
      const pLv = levelRank(parent.level);
      if (pLv === null) throw new Error(`wrapMessage: parent.level 非法（收到 ${JSON.stringify(parent.level)}）`);
      if (lv > pLv) {
        throw new Error(`wrapMessage: level ${level} 高于 parent ${parent.level}（委托只能收窄）`);
      }
      const pExp = strictMs(parent.expires_at);
      if (pExp === null) throw new Error('wrapMessage: parent.expires_at 缺失或不可解析');
      if (now >= pExp) throw new Error('wrapMessage: parent 已过期，不能在其上继续委托');
      expiresAtMs = Math.min(now + ttlMs, pExp);

      const { chain: parentChain, ...parentRest } = parent;
      chain = [...(Array.isArray(parentChain) ? parentChain : []), parentRest];
    }

    const authority = {
      delegated_by: grantor,
      scope: scopeArr,
      level,
      delegation_id: matchingTrust ? matchingTrust.id : null,
      issued_at: now,
      expires_at: expiresAtMs,
    };
    if (grantee) authority.grantee = grantee;
    if (chain) authority.chain = chain;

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
   * 链式委托校验：scope / level / 时间 / 链长 四个维度一次判全。
   *
   * [2026-12-12 · 四维度收窄]
   *   维度① scope  ：子 ⊆ 父（逐字子集；父含 '*' 才允许子含 '*'）
   *   维度② level  ：子 ≤ 父（inform 0 < request 1 < execute 2 < override 3）
   *   维度③ 时间   ：子 expires ≤ 父 expires，且子 issued ≥ 父 issued
   *   维度④ 链长   ：chain.length ≤ maxChainDepth（默认沿用 maxScopeDepth=3）
   *   另加链连续性：link[i].delegated_by 必须逐字等于 link[i-1].grantee。
   *     缺这一条，A→B 的证书可以被 C 拿去当自己的第一跳用。
   *
   * 为什么「声明超权」是拒而不是降级：降级放行会让越权尝试既无声又无痕 ——
   *   「没报错」正是 CVE-2026-82400 那类洞的共同外观。要降级请签发侧自己声明低等级。
   *
   * ⚠️ 本函数**不验签**。返回值 signed 恒为 false —— 这是刻意的：
   *   「验过了」和「没验」必须在返回值上可区分，否则又是一次假绿。
   *   authority 的签名落地前，本函数只保证「这条链在收窄维度上自洽」，
   *   不保证「每一跳都是对应 grantor 签的」。
   *
   * @param {Array<object>} chain 委托链，根在前、末端在后
   * @param {object} [opts]
   * @param {number} [opts.now]       判定时刻（ms）
   * @param {object} [opts.rootTrust] 本地 pin 的根授权条目（来自信任表）
   * @param {number} [opts.maxDepth]  链长上限
   * @param {number} [opts.maxTtl]    单跳有效期上限（ms）
   * @returns {{ok:boolean, code:string, reason:string, depth:number,
   *            effectiveLevel:string|null, signed:false,
   *            root:object|null, terminal:object|null, links:Array}}
   */
  verifyDelegationChain(chain, opts = {}) {
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const maxDepth = strictMs(opts.maxDepth)
      ?? strictMs(this.config.maxChainDepth)
      ?? strictMs(this.config.maxScopeDepth)
      ?? 3;
    const maxTtl = strictMs(opts.maxTtl) ?? strictMs(this.config.maxAuthorityTtlMs);

    const fail = (code, reason, depth) => ({
      ok: false, code, reason,
      depth: Number.isInteger(depth) ? depth : (Array.isArray(chain) ? chain.length : 0),
      effectiveLevel: null, signed: false, root: null, terminal: null, links: [],
    });

    if (!Array.isArray(chain) || chain.length === 0) {
      return fail('chain_empty', '委托链为空');
    }
    if (chain.length > maxDepth) {
      return fail('chain_too_deep', `委托链长度 ${chain.length} 超出上限 ${maxDepth}`);
    }

    const links = [];
    let prev = null;

    for (let i = 0; i < chain.length; i++) {
      const d = chain[i];
      const n = i + 1;
      if (!d || typeof d !== 'object') return fail('link_malformed', `第 ${n} 跳不是对象`, links.length);

      if (typeof d.delegated_by !== 'string' || !d.delegated_by.trim()) {
        return fail('link_malformed', `第 ${n} 跳缺 delegated_by`, links.length);
      }
      if (typeof d.grantee !== 'string' || !d.grantee.trim()) {
        return fail('link_malformed', `第 ${n} 跳缺 grantee`, links.length);
      }

      // ① scope：缺失即拒。原实现 `authority.scope || ['*']` 会把缺字段当成通配 —— fail-open。
      const scope = normScope(d.scope);
      if (scope === null) {
        return fail('scope_invalid', `第 ${n} 跳 scope 缺失或非法（不再默认 '*'）`, links.length);
      }

      // ② level：缺失即拒，非法即拒
      const lv = levelRank(d.level);
      if (lv === null) {
        return fail('level_invalid', `第 ${n} 跳 level 缺失或非法（收到 ${JSON.stringify(d.level)}）`, links.length);
      }

      // ③ 时间：四类异常 fail closed
      const issued = strictMs(d.issued_at);
      const expires = strictMs(d.expires_at);
      if (issued === null || expires === null) {
        return fail('time_missing', `第 ${n} 跳 issued_at/expires_at 缺失或不可解析`, links.length);
      }
      if (expires <= issued) {
        return fail('time_inverted', `第 ${n} 跳时间窗口倒置 (issued=${issued}, expires=${expires})`, links.length);
      }
      if (maxTtl !== null && expires - issued > maxTtl) {
        return fail('ttl_too_long', `第 ${n} 跳有效期 ${expires - issued}ms 超出上限 ${maxTtl}ms`, links.length);
      }
      if (now >= expires) {
        return fail('expired', `第 ${n} 跳已过期 (${new Date(expires).toISOString()})`, links.length);
      }

      // 链连续性与三维收窄（相对上一跳）
      if (prev) {
        if (d.delegated_by !== prev.grantee) {
          return fail(
            'chain_discontinuous',
            `第 ${n} 跳 delegated_by(${d.delegated_by}) 不等于第 ${n - 1} 跳 grantee(${prev.grantee}) —— 链断了`,
            links.length,
          );
        }
        if (!scopeSubset(scope, prev.scope)) {
          return fail(
            'scope_widened',
            `第 ${n} 跳 scope(${JSON.stringify(scope)}) 不是第 ${n - 1} 跳(${JSON.stringify(prev.scope)}) 的子集`,
            links.length,
          );
        }
        if (lv > prev.levelRank) {
          return fail(
            'level_escalated',
            `第 ${n} 跳 level(${d.level}) 高于第 ${n - 1} 跳(${prev.level})`,
            links.length,
          );
        }
        if (expires > prev.expires) {
          return fail(
            'time_extended',
            `第 ${n} 跳 expires_at(${expires}) 晚于第 ${n - 1} 跳(${prev.expires})`,
            links.length,
          );
        }
        if (issued < prev.issued) {
          return fail(
            'issued_before_parent',
            `第 ${n} 跳 issued_at(${issued}) 早于第 ${n - 1} 跳(${prev.issued}) —— 子不能先于父签发`,
            links.length,
          );
        }
      }

      prev = {
        index: i, delegated_by: d.delegated_by, grantee: d.grantee,
        scope, level: d.level, levelRank: lv, issued, expires,
      };
      links.push(prev);
    }

    // ④ root 绑定本地信任表（根授权 = 谁有权在本地授予这个 scope/level）
    if (opts.rootTrust) {
      const r = links[0];
      const t = opts.rootTrust;
      if (r.delegated_by !== t.grantor) {
        return fail('root_mismatch', `链根 grantor(${r.delegated_by}) 与本地信任条目(${t.grantor}) 不一致`, links.length);
      }
      const tScope = normScope(t.scope);
      if (tScope === null) {
        return fail('trust_malformed', `本地信任条目 ${t.id || ''} 的 scope 非法`, links.length);
      }
      if (!scopeSubset(r.scope, tScope)) {
        return fail(
          'root_scope_widened',
          `链根 scope(${JSON.stringify(r.scope)}) 不是本地授权(${JSON.stringify(tScope)}) 的子集`,
          links.length,
        );
      }
      const tLv = levelRank(t.level);
      if (tLv === null) {
        return fail('trust_malformed', `本地信任条目 ${t.id || ''} 的 level 非法`, links.length);
      }
      if (r.levelRank > tLv) {
        return fail('root_level_escalated', `链根 level(${r.level}) 高于本地授权(${t.level})`, links.length);
      }
      const tExp = strictMs(t.expiresAt);
      if (tExp !== null) {
        if (now >= tExp) {
          return fail('trust_expired', `本地信任条目已过期 (${new Date(tExp).toISOString()})`, links.length);
        }
        if (r.expires > tExp) {
          return fail('root_time_extended', `链根 expires_at(${r.expires}) 晚于本地信任条目(${tExp})`, links.length);
        }
      }
    }

    const term = links[links.length - 1];
    return {
      ok: true,
      code: 'ok',
      reason: `委托链通过验证（${links.length} 跳，末端等级 ${term.level}，scope ${JSON.stringify(term.scope)}）`,
      depth: links.length,
      effectiveLevel: term.level,
      // 恒为 false：本函数只判收窄，未验签。上游必须据此区分「验过」与「没验」。
      signed: false,
      root: links[0],
      terminal: term,
      links,
    };
  }

  /**
   * 验证入站消息的 authority 委托（单跳或整链）。
   *
   * [2026-12-12 · P0 对照 CVE-2026-82400]
   *   1. 单时钟：入口算一次 now，全函数复用（含 _expireCheck）。
   *   2. 时间四类异常一律 fail closed：缺失 / 不可解析 / 窗口倒置 / 超上限。
   *   3. 四维度收窄全量校验委托给 verifyDelegationChain（见该函数注释）。
   *
   * ⚠️ 已知边界：authority 无签名，delegated_by / grantee 仍是自述字段。
   *   本函数保证「链在收窄维度上自洽，且根绑定本地信任表」，
   *   不保证「每一跳都是对应 grantor 签的」。返回值 signed 恒为 false。
   *
   * @param {object} message
   * @param {object} [options]
   * @param {number} [options.now] 判定时刻（ms）。显式传入可做确定性测试与 as-of 校验。
   */
  validateMessage(message, options = {}) {
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    this._expireCheck(now);

    // 1. 取 authority
    const authority = message.authority || (message.params && message.params.authority);
    if (!authority) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        reason: '无 authority 委托头，降级为普通消息',
        authority: null,
        matchingTrust: null,
        depth: 0,
        signed: false,
      };
    }

    // 2. 组装链：authority.chain（可选的父链）+ 本跳
    //    chain 字段只出现在最外层，链元素自身不再嵌套。
    let chain;
    if (Array.isArray(authority.chain)) {
      if (authority.chain.length === 0) {
        return {
          valid: false, effectiveLevel: 'inform', code: 'chain_empty',
          reason: 'authority.chain 是空数组', authority, matchingTrust: null, depth: 0, signed: false,
        };
      }
      const { chain: _ignored, ...self } = authority;
      chain = [...authority.chain, self];
    } else {
      chain = [authority];
    }

    // 3. 根 grantor 必须能在本地信任表里找到（多条时优先选 scope 覆盖且未过期的）
    const rootGrantor = chain[0] && chain[0].delegated_by;
    const candidates = this.trusts.filter((t) => t.grantor === rootGrantor);
    let matchingTrust = null;
    if (candidates.length) {
      const rootScope = normScope(chain[0].scope);
      matchingTrust = candidates.find((t) => {
        const ts = normScope(t.scope);
        if (ts === null || rootScope === null) return false;
        if (!scopeSubset(rootScope, ts)) return false;
        const te = strictMs(t.expiresAt);
        return te === null || now < te;
      }) || candidates[0];
    }

    if (!matchingTrust) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        code: 'no_trust',
        reason: `未找到 ${rootGrantor} 的授权委托信任，降级为知会`,
        authority,
        matchingTrust: null,
        depth: chain.length,
        signed: false,
      };
    }

    // 4. 四维度链校验（scope / level / 时间 / 链长）
    //
    // 兼容：单跳 authority 历来不带 grantee（被授权者在信任表里），
    //   仅在「链长 = 1 且缺 grantee」时用本地信任条目的 grantee 补齐。
    //   链式（≥2 跳）必须显式写明 grantee —— 否则无法判连续性，也就不该放行。
    if (chain.length === 1 && !chain[0].grantee && matchingTrust.grantee) {
      chain = [{ ...chain[0], grantee: matchingTrust.grantee }];
    }

    const res = this.verifyDelegationChain(chain, { now, rootTrust: matchingTrust });

    if (!res.ok) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        code: res.code,
        reason: res.reason,
        authority,
        matchingTrust,
        depth: res.depth,
        signed: res.signed,
        links: res.links,
      };
    }

    // 5. delegation_id 若声明，必须指向命中的本地信任条目
    const declaredId = chain[0] && chain[0].delegation_id;
    if (declaredId != null && declaredId !== matchingTrust.id) {
      return {
        valid: false,
        effectiveLevel: 'inform',
        code: 'delegation_id_mismatch',
        reason: `delegation_id 与信任条目不匹配 (声明 ${declaredId}, 实际 ${matchingTrust.id})`,
        authority,
        matchingTrust,
        depth: res.depth,
        signed: res.signed,
        links: res.links,
      };
    }

    // 6. 末端 grantee 必须就是发送者（有 sender 信息时）
    const sender = message.sender || (message.params && message.params.sender);
    if (sender) {
      const senderName = sender.name || sender.agentId;
      const term = res.terminal;
      if (senderName && term.grantee !== senderName) {
        return {
          valid: false,
          effectiveLevel: 'inform',
          code: 'grantee_mismatch',
          reason: `发送者 ${senderName} 不是链末端的被授权者 ${term.grantee}`,
          authority,
          matchingTrust,
          depth: res.depth,
          signed: res.signed,
          links: res.links,
        };
      }
    }

    return {
      valid: true,
      effectiveLevel: res.effectiveLevel,
      code: 'ok',
      reason: `✅ ${res.reason}`,
      authority,
      matchingTrust,
      depth: res.depth,
      // 恒为 false：没有验签，上游必须据此区分「验过」与「没验」。
      signed: res.signed,
      links: res.links,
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

module.exports = { DelegationManager, DELEGATION_LEVELS, LEVEL_WEIGHT, scopeSubset, normScope };
