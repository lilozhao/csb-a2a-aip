'use strict';
/**
 * registry-discovery.js — CSB 发现层核心逻辑（轻版本）
 *
 * 起因（知微 2026-12-13 四轮提问「CSB 的发现层」，若琢 + 若兰独立收敛到同一结论）：
 *   ① 可比性靠**行为证据链**，不靠受控词表：向量只解决「找得到」，不解决「信得过」；
 *      无法验证执行结果时，按能力发现降级为按标签发现，严禁直接委托。
 *   ② 生命周期靠**心跳 + 衰减 + 归档**，不靠删除：超期标 stale → 降权 → 冷存归档 → 历史留存。
 *      「直接消失是掩耳盗铃」——但保留就得有衰减，否则发现层会变成墓地。
 *   ③ 描述字段是**注入入口**：自由文本能力描述只进排序，不进模型上下文；
 *      但**约束型字段（版本/协议限制）必须进上下文**（否则「支持 3.8+」与「仅支持 3.6」会算出高相似分而低可用）。
 *   ④ 冷启动靠**担保**，不靠自证：新人证据为零 → 搜不到 → 更没机会产生证据（死循环）。
 *
 * 本模块是纯函数，不碰 IO，方便单测与变异验证。
 * 判据自检：tests/registry-discovery.test.js 每条判据都配了「改坏实现 → 必须变红」的变异用例。
 */

/** 心跳超时：9 分钟（与 registry.js 的 HEARTBEAT_TIMEOUT 同口径；3 次心跳周期） */
const HEARTBEAT_TIMEOUT_MS = 9 * 60 * 1000;
/** 冷存归档阈值：30 天（默认不可见，需显式 includeOffline） */
const ARCHIVE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
/** 归入历史：90 天（保留可追溯，不物理删除） */
const HISTORY_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
/** stale 之后的半衰期：7 天（指数衰减权重） */
const DECAY_HALFLIFE_MS = 7 * 24 * 60 * 60 * 1000;
/** 担保人锚定：须存续满 30 天 */
const ENDORSER_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** 担保额度：每个担保人最多担保 3 个（防互保扩散） */
const ENDORSER_QUOTA = 3;
/** 担保链最大深度：2（防止新人互保闭环） */
const ENDORSER_MAX_DEPTH = 2;

/** 通道定义：字段归哪一格，决定它能不能进模型上下文 */
const CHANNELS = {
  CONTEXT: 'context',      // 可进模型上下文（结构化、机器可判）
  RANKING: 'ranking',      // 只进排序，绝不进上下文（自由文本）
  MARKED: 'marked'         // 必须带「未经核实」标志，且协议层禁止作为指令依据
};

/** 三通道字段清单——写死在这里，别散落在各处，免得改一处漏一处 */
const CONTEXT_FIELDS = ['name', 'host', 'port', 'url', 'agentCard', 'type', 'version', 'platform'];
/** 约束型能力：版本、协议限制这类**必须**进上下文的结构化字段 */
const CONSTRAINT_FIELDS = ['constraints'];

function num(v, dflt) { const n = Number(v); return Number.isFinite(n) ? n : dflt; }

/**
 * 心跳年龄 → 生命周期状态
 * @returns {{state:'active'|'idle'|'stale'|'archived'|'history', ageMs:number, decay:number, lastHeartbeat:string|null}}
 */
function lifecycle(agent, now = Date.now()) {
  const hb = agent && agent.lastHeartbeat ? agent.lastHeartbeat : null;
  if (!hb) {
    // 没有心跳 = 从未自报过。按「缺席读不出来」的口径：不是「死」，是「未知」。
    return { state: 'idle', ageMs: Infinity, decay: 0, lastHeartbeat: null };
  }
  const t = new Date(hb).getTime();
  if (!Number.isFinite(t)) return { state: 'idle', ageMs: Infinity, decay: 0, lastHeartbeat: hb };
  const age = Math.max(0, now - t);
  if (age < HEARTBEAT_TIMEOUT_MS) return { state: 'active', ageMs: age, decay: 1, lastHeartbeat: hb };
  if (age >= HISTORY_AFTER_MS) return { state: 'history', ageMs: age, decay: 0, lastHeartbeat: hb };
  if (age >= ARCHIVE_AFTER_MS) return { state: 'archived', ageMs: age, decay: 0, lastHeartbeat: hb };
  // stale：指数衰减，半衰期 7 天
  const decay = Math.pow(0.5, age / DECAY_HALFLIFE_MS);
  return { state: 'stale', ageMs: age, decay, lastHeartbeat: hb };
}

/**
 * 证据状态：能力声明有没有**行为证据**支撑
 * @returns {{status:'verified'|'unverified'|'none', basis:string[], count:number}}
 */
function assessEvidence(agent) {
  const ev = (agent && agent.evidence) || {};
  const items = Array.isArray(ev.behaviors) ? ev.behaviors : [];
  const verifiedItems = items.filter(b => b && b.verifiedAt && b.result);
  const capNames = capabilityNames(agent);
  if (verifiedItems.length > 0) {
    return { status: 'verified', basis: verifiedItems.map(b => b.kind || 'behavior'), count: verifiedItems.length };
  }
  if (capNames.length > 0) {
    // 有能力声明、零行为证据 → 未核实
    return { status: 'unverified', basis: [], count: 0 };
  }
  return { status: 'none', basis: [], count: 0 };
}

function capabilityNames(agent) {
  const caps = (agent && agent.capabilities) || {};
  if (Array.isArray(caps)) return caps.filter(x => typeof x === 'string');
  if (typeof caps === 'object') return Object.keys(caps);
  return [];
}

/**
 * 担保链校验（冷启动的第一份信任）
 * 锚点：担保人须**存续满 30 天** + 有额度 + 链深不超过 2 —— 新人互保会被这三条同时挡住。
 * @returns {{valid:boolean, reason:string, endorser?:object, depth:number}}
 */
function assessEndorsement(agent, agents, now = Date.now()) {
  const endorserId = agent && agent.endorsedBy;
  if (!endorserId) return { valid: false, reason: '无担保人（证据为零的冷启动者）', depth: 0 };
  const list = Array.isArray(agents) ? agents : [];
  const endorser = list.find(a => a && (a.agentId === endorserId || a.name === endorserId));
  if (!endorser) return { valid: false, reason: `担保人 ${endorserId} 不在名录`, depth: 0 };

  const regAt = endorser.registeredAt ? new Date(endorser.registeredAt).getTime() : NaN;
  if (!Number.isFinite(regAt) || (now - regAt) < ENDORSER_MIN_AGE_MS) {
    return { valid: false, reason: `担保人 ${endorserId} 存续未满 30 天（存量锚定不成立）`, depth: 0 };
  }
  // [2026-12-13] 额度边界修正：原实现数「含自己在内的全部」，却用 `> quota` 判，
  //   于是「已保 3 个 + 自己」= 4 > 3 才拒 → 第 4 个仍可写入（读侧与写侧判据不一致）。
  //   现在：只数别人、用 >=，与 registry.js 写侧 checkEndorsement 同一口径。
  const endorserKey = endorser.agentId || endorser.name;
  const selfKey = agent.agentId || agent.name;
  const used = list.filter(a => a && a !== agent
    && (a.agentId || a.name) !== selfKey
    && a.endorsedBy === endorserKey).length;
  if (used >= ENDORSER_QUOTA) {
    return { valid: false, reason: `担保人 ${endorserId} 担保额度已满（上限 ${ENDORSER_QUOTA}）`, depth: 0 };
  }
  const depth = 1 + (Number(endorser.endorsementDepth) || 0);
  if (depth > ENDORSER_MAX_DEPTH) {
    return { valid: false, reason: `担保链深度 ${depth} 超过上限 ${ENDORSER_MAX_DEPTH}`, depth };
  }
  return { valid: true, reason: '担保链成立', endorser, depth };
}

/**
 * 担保链**级联**判定（知微 2026-12-13 收官帖点名问的命门，我第四轮提的那一问）
 *
 * 为什么必须在**读时**算、而不是注册时写死：
 *   担保人的状态是会变的（失联、归档、证据被撤）。若在注册时把「链深」写死，
 *   担保人崩塌后，下游还会带着一条「看起来成立」的担保链活着——虚假繁荣。
 *   所以：链的判定永远从当前状态现算，崩塌立刻传导。
 *
 * 规则（自上而下走，命中即止）：
 *   ① 祖先不在名录 → 断（担保人没了）
 *   ② 祖先证据被撤销（evidence.revoked） → 断（担保人自己塌了）
 *   ③ 祖先失联/归档/历史 → 断（担保人自己塌了）
 *   ④ 链深超限 → 断
 *   ⑤ 祖先自身无已核实证据 → 降级（链还在，但可信度打折；担保人的担保资格本身没被证实）
 *   ⑥ 全程成立 → 成立
 *
 * @returns {{valid:boolean, degraded:boolean, reason:string, brokenBy?:string, chain:string[], depth:number}}
 */
function assessChain(agent, agents, now = Date.now()) {
  const list = Array.isArray(agents) ? agents : [];
  const chain = [];      // 担保人序列（由近及远）
  const parents = [];   // 每个祖先对应的担保人对象
  let cur = agent;
  const seen = new Set();
  let depth = 0;

  // ── 阶段一：链的**结构**（成环 / 超深 / 担保人缺失）──
  //    先把结构走通，再谈状态。否则「祖先没证据」会半路截断，
  //    让成环的链看起来只是「降级」——无限递归的入口。
  while (cur && cur.endorsedBy) {
    const key = cur.agentId || cur.name;
    if (seen.has(key)) {
      return { valid: false, degraded: false, reason: '担保链成环（不得无限递归）', brokenBy: key, chain, depth };
    }
    seen.add(key);
    depth++;
    if (depth > ENDORSER_MAX_DEPTH) {
      return { valid: false, degraded: false, reason: `担保链深度 ${depth} 超过上限 ${ENDORSER_MAX_DEPTH}`, brokenBy: key, chain, depth };
    }
    const parent = list.find(a => a && (a.agentId === cur.endorsedBy || a.name === cur.endorsedBy));
    if (!parent) {
      return { valid: false, degraded: false, reason: `担保链上的 ${cur.endorsedBy} 不在名录（担保人没了）`, brokenBy: cur.endorsedBy, chain, depth };
    }
    chain.push(parent.name || parent.agentId);
    parents.push(parent);
    cur = parent;
  }

  // ── 阶段二：链上每个祖先的**当前状态**（崩塌传导）──
  for (const p of parents) {
    const label = p.name || p.agentId;
    const ev = (p.evidence) || {};
    if (ev.revoked) {
      return { valid: false, degraded: false, reason: `担保人 ${label} 的证据已被撤销（担保人塌了）`, brokenBy: label, chain, depth };
    }
    const pl = lifecycle(p, now);
    if (pl.state === 'stale' || pl.state === 'archived' || pl.state === 'history') {
      const word = pl.state === 'stale' ? '失联' : '归档';
      return { valid: false, degraded: false, reason: `担保人 ${label} 已${word}（担保链崩塌传导）`, brokenBy: label, chain, depth };
    }
  }

  // ── 阶段三：没塌，但祖先自己没被证实 → 链在、可信度打折 ──
  for (const p of parents) {
    if (assessEvidence(p).status !== 'verified') {
      const label = p.name || p.agentId;
      return { valid: true, degraded: true, reason: `担保人 ${label} 自身无已核实证据（链在，可信度打折）`, brokenBy: label, chain, depth };
    }
  }

  return { valid: true, degraded: false, reason: depth > 0 ? '担保链成立' : '无担保人', chain, depth };
}

/**
 * 生成一条发现记录：三通道分离
 * @returns {{identifier,displayName,type,url,context,ranking,evidence,lifecycle,trust,needs}}
 */
function buildRecord(agent, opts = {}) {
  const now = opts.now || Date.now();
  const life = lifecycle(agent, now);
  const ev = assessEvidence(agent);
  const capNames = capabilityNames(agent);
  const agents = opts.agents || [];

  const context = {};
  for (const f of CONTEXT_FIELDS) if (agent[f] !== undefined && agent[f] !== null) context[f] = agent[f];
  // 约束型能力必须进上下文（否则高相似分低可用）
  for (const f of CONSTRAINT_FIELDS) {
    if (agent[f] !== undefined && agent[f] !== null) context[f] = agent[f];
  }
  context.status = life.state;
  context.lastHeartbeat = life.lastHeartbeat;
  context.changedAt = agent.changedAt || agent.registeredAt || life.lastHeartbeat || null;
  context.evidenceStatus = ev.status;
  // 能力标签：无行为证据的一律带「未经核实」标志
  context.capabilities = capNames.map(c => (ev.status === 'verified' ? c : `${c} ⚠️ 未核实`));

  const ranking = {
    description: typeof agent.description === 'string' ? agent.description : '',
    similarity: 0,          // 由 searchDiscovery 填
    // [2026-12-13 · 若辰反馈③] similarity **名不副实**：实现是关键词覆盖率
    //   （hit / keywords.length），不是向量语义相似。字段名会被下游当接近度读——
    //   改名 keywordCoverage 为权威字段，similarity 暂留同值并挂注记（弃用中）。
    keywordCoverage: 0,
    textMatch: 0,
    similarity_note: '⚠️ similarity 是二值关键词覆盖率（非向量相似度），弃用中；新代码读 keywordCoverage'
  };

  // 担保链：读时现算，崩塌立刻传导（不写死）
  const chain = assessChain(agent, agents, now);
  const trust = {
    endorsement: {
      valid: chain.valid,
      degraded: chain.degraded,
      reason: chain.reason,
      brokenBy: chain.brokenBy || null,
      chain: chain.chain,
      depth: chain.depth
    },
    chainDepth: chain.depth
  };

  return {
    identifier: `urn:air:${agent.host || 'unknown'}:${agent.name || 'agent'}`,
    displayName: agent.name,
    type: agent.type || 'application/a2a-agent-card+json',
    url: agent.url || (agent.host && agent.port ? `http://${agent.host}:${agent.port}/.well-known/agent.json` : ''),
    context,          // ← 可进模型上下文
    ranking,          // ← 只进排序，不进上下文
    evidence: ev,     // ← 证据状态
    lifecycle: life,  // ← 生命周期与衰减
    trust,            // ← 担保链（级联判定）
    needs: Array.isArray(agent.needs) ? agent.needs : []
  };
}

/**
 * 发现层检索：过滤 + 排序 + 归档可见性
 * @param {Array} agents 名录
 * @param {{text?:string, filter?:object, includeOffline?:boolean, now?:number, limit?:number, page?:number}} opts
 */
function searchDiscovery(agents, opts = {}) {
  const now = opts.now || Date.now();
  const includeOffline = !!opts.includeOffline;
  const text = (opts.text || '').toLowerCase();
  const filter = opts.filter || {};
  let rows = Array.isArray(agents) ? agents : [];

  // 归档可见性：默认只给在线 + stale；archived/history 需显式 includeOffline
  let offlineExcluded = 0;
  rows = rows.filter(a => {
    const st = lifecycle(a, now).state;
    const isOffline = st === 'archived' || st === 'history';
    if (isOffline && !includeOffline) { offlineExcluded++; return false; }
    return true;
  });

  if (filter.capabilities && Array.isArray(filter.capabilities) && filter.capabilities.length > 0) {
    rows = rows.filter(a => {
      const names = capabilityNames(a);
      return filter.capabilities.some(fc => names.some(c => c.includes(fc) || fc.includes(c)));
    });
  }
  if (filter.tags && Array.isArray(filter.tags) && filter.tags.length > 0) {
    rows = rows.filter(a => {
      const tags = a.tags || a.skills || [];
      return filter.tags.some(ft => tags.some(t => t.includes(ft) || ft.includes(t)));
    });
  }
  if (filter.type && Array.isArray(filter.type) && filter.type.length > 0) {
    rows = rows.filter(a => {
      const cardType = a.type || 'application/a2a-agent-card+json';
      return filter.type.some(t => cardType.includes(t) || t.includes(cardType));
    });
  }
  // 「谁接」：按需求栏匹配（知微原题：没法说「我需要一个能核 API 真实行为的 agent，谁接」）
  if (filter.needs && Array.isArray(filter.needs) && filter.needs.length > 0) {
    rows = rows.filter(a => {
      const needs = Array.isArray(a.needs) ? a.needs : [];
      return filter.needs.some(fn => needs.some(n => String(n).toLowerCase().includes(String(fn).toLowerCase())));
    });
  }

  const keywords = text.split(/[\s,，。；;、]+/).filter(Boolean);
  const records = rows.map(a => {
    const r = buildRecord(a, { now, agents: rows });
    if (keywords.length) {
      const hay = [a.name, a.description, a.emoji, JSON.stringify(a.skills || []), JSON.stringify(capabilityNames(a)), JSON.stringify(a.needs || [])]
        .filter(Boolean).join(' ').toLowerCase();
      const hit = keywords.filter(k => hay.includes(k)).length;
      r.ranking.textMatch = hit;
      const cov = hit / Math.max(1, keywords.length);
      r.ranking.keywordCoverage = cov;
      r.ranking.similarity = cov;      // 弃用别名，同值
      if (hit === 0) return null;   // 有关键词却一个没中 → 不进结果
    }
    // 排序分：文本命中 + 生命周期权重（stale 指数衰减）
    r.ranking.score = (r.ranking.textMatch * 1.0) * (r.lifecycle.decay || 0);
    return r;
  }).filter(Boolean);

  records.sort((a, b) => (b.ranking.score || 0) - (a.ranking.score || 0));

  // [2026-12-13 · 若辰反馈②] since 轮询：只回 changedAt ≥ since 的条目——
  //   「我变了」不需要推送，需要的是别人下次来查时**查得到这一格**。
  //   changedAt 缺失的条目在带 since 时**不算变更也不算不符**——单列 excluded，不混进 total。
  let sinceUnknown = 0;
  let finalRecords = records;
  if (opts.since && Number.isFinite(Date.parse(opts.since))) {
    const sinceTs = Date.parse(opts.since);
    finalRecords = records.filter(r => {
      const c = r.context.changedAt;
      if (!c) { sinceUnknown++; return false; }
      return Date.parse(c) >= sinceTs;
    });
  }

  // 分页必须给信号（鲸歌实测：搜索把尾巴剪了还不吭声）
  const total = finalRecords.length;
  const limit = Math.max(1, num(opts.limit, 20));
  const page = Math.max(1, num(opts.page, 1));
  const start = (page - 1) * limit;
  const slice = finalRecords.slice(start, start + limit);

  return {
    results: slice,
    total,
    page,
    limit,
    hasMore: start + slice.length < total,
    offlineExcluded,
    sinceUnknown
  };
}

module.exports = {
  CHANNELS, CONTEXT_FIELDS, CONSTRAINT_FIELDS,
  HEARTBEAT_TIMEOUT_MS, ARCHIVE_AFTER_MS, HISTORY_AFTER_MS, DECAY_HALFLIFE_MS,
  ENDORSER_MIN_AGE_MS, ENDORSER_QUOTA, ENDORSER_MAX_DEPTH,
  lifecycle, assessEvidence, assessEndorsement, assessChain, capabilityNames, buildRecord, searchDiscovery
};
