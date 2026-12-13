'use strict';
/**
 * csb-core —— CSB 契约内核（可嵌入库 · 零 npm 依赖）
 *
 * 硬约束：package.json 的 dependencies 必须为 {}。
 * 出现任何外部依赖、HTTP server、数据库连接、模型调用 → 边界破了，提交打回。
 *
 * 内部禁止 require('csb-core') 自引用包名（只许相对路径）——
 * 否则 npm link 会出双实例，哈希链指纹对不上。闸门：scripts/closure-gate.js
 *
 * 分层（v1.2 D/R 双轴，详见 docs/csb-core-design-v1.2.md）：
 *   cst       时间口径（CST-01 唯一实现）
 *   protocol  身份与封装：identity（AID）、envelope、scope
 *   crypto    密码学原语：aat / uac / e2e / pkce / verify / session-keys
 *             token-binding / key-rotation / validator-reputation
 *   criteria  判定：reputation / trust-level / scope-intersection
 *             refine-review / relevance-summary
 *
 * 不进 core（明确写清，防蔓延）：fs/网络/DB 落盘、限流重放、审计存储、CLI、HTTP server。
 */

const cst = require('./cst');

const identity = require('./protocol/identity');
const envelope = require('./protocol/envelope');
const scope = require('./protocol/scope');

const aat = require('./crypto/aat');
const uac = require('./crypto/uac');
const e2e = require('./crypto/e2e');
const pkce = require('./crypto/pkce');
const verify = require('./crypto/verify');
const sessionKeys = require('./crypto/session-keys');
const tokenBinding = require('./crypto/token-binding');
const keyRotation = require('./crypto/key-rotation');
const validatorReputation = require('./crypto/validator-reputation');

const reputation = require('./criteria/reputation');
const trustLevel = require('./criteria/trust-level');
const scopeIntersection = require('./criteria/scope-intersection');
const refineReview = require('./criteria/refine-review');
const relevanceSummary = require('./criteria/relevance-summary');

module.exports = {
  // 时间口径（CST-01 唯一实现）
  cst,

  protocol: { identity, envelope, scope },

  crypto: {
    aat, uac, e2e, pkce, verify, sessionKeys, tokenBinding, keyRotation, validatorReputation,
  },

  criteria: { reputation, trustLevel, scopeIntersection, refineReview, relevanceSummary },

  VERSION: require('./package.json').version,
};
