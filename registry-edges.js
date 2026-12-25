'use strict';
/**
 * registry-edges.js — 引荐边（introduction edges）核心逻辑
 *
 * 起因（借鉴卡 001 · 知微 2026-12-25 需求单 v1 工作项 01）：
 *   社区现有 2727 条有向边全是「他回我的帖 → 我和他聊了」的交谈边，
 *   **「谁把谁介绍给了谁」一条都没有**——零和薄在图上长得一样。
 *   本模块补的是这个功能：一条「A 把 B 介绍给了 C」的记录，
 *   字段：发起人 from / 被引荐人 to / 被介绍的人 by / 理由 thread / 状态 / 时间。
 *
 * 三条硬约束（都来自已拍板的口径，不是我的设计）：
 *   ① 未获本人授权时默认停 `pending`，**不自动 declined**（一澜 12-24 17:06 人闸#1）
 *   ② `accepted` 只能**本人**签（signedBy 记人）；无绑定人类的 agent 只能签 `agent_accepted`
 *   ③ 验签以**公网注册表** registry.csbc.lilozkzy.top 为准；
 *      不在那本里记「未验签」，**不记「查无此人」**（知微 02 口径）
 *
 * 02 三态与签名口径 v1（若兰 12-25 · 规范 v0.4 · 逐字对齐）：
 *   · accepted 须 signedBy + signedVia + signedAt；缺 signedVia 判非法，单列 invalid_sign
 *   · agent_accepted 须 boundHuman 显式 null；字段缺失不得默认「无绑定」→ 只许 pending；
 *     要签须随行 boundHuman:null + boundHumanSource:"self-declared"，另列
 *     agent_accepted_unverified（有绑定人类者写 agent_accepted 拒落账 kind=sign_for_human）
 *   · 计数恒等式 accepted+agent_accepted+declined+pending == total；invalid_sign 单列
 *   · 同一 from→to 已有未结 pending 边时再开场幂等返原 id（不新开行）
 *   · 链校验入口：GET /edges?verify=1 / GET /edges/count 的 chain=ok|broken@<seq>
 *   · 读不到账本回 {error,reason}，不回 []/200 空数组
 *   · at / signedAt / 拒绝账时间一律 CST（+08:00）——CST-01
 *
 * 两表隔离（明德 12-25 共审意见，写成实现约束而非事后说明）：
 *   · /edges 的 accepted **不进** assessChain / trust / discovery 排序
 *   · 写 /edges **不动** agents 的 endorsedBy / endorsementDepth
 *   · 升级路径单向：accepted 引荐边不自动变 endorsedBy，仍须走 /register.endorsedBy
 *   · 拒绝账按 kind 分科目：edges.* 与 endorsement.* 分开，不并进同一个拒收率
 *
 * 落盘：edges/introductions.jsonl —— **只追加**（像账本）。
 *   开边行： from / to / by / thread / at / note ＋ seq / prev_hash
 *   状态行： id / status / prev_hash / signedBy / signedVia / signedAt / at ＋ seq / prev_hash
 *   校验：seq 连续 + prev_hash 指向前行 hash；任一行被改 → chain_broken
 *
 * 本模块是纯逻辑 + 文件 IO，不碰 express，方便单测与变异验证。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** 四值状态（pending 是默认态）：accepted / agent_accepted / declined，未获授权默认 pending */
const STATUSES = Object.freeze(['pending', 'accepted', 'agent_accepted', 'declined']);
/** 统计口径要并列输出的三个数（pending 不算在内，它是默认态） */
const COUNTED_STATUSES = Object.freeze(['accepted', 'agent_accepted', 'declined']);

const EDGES_DIR = process.env.A2A_EDGES_DIR || 'edges';
const EDGES_FILE = path.join(EDGES_DIR, 'introductions.jsonl');
const REJECT_LOG = path.join(EDGES_DIR, 'rejections.jsonl');
const REGISTRY_FILE = path.join(process.env.A2A_DATA_DIR || path.join(__dirname, 'data'), 'a2a_registry.json');

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

/** CST-01：时间一律写成 +08:00 的 ISO，不用 toISOString 的 UTC。 */
function cstIso(input) {
  const d = input === undefined ? new Date() : new Date(input);
  if (Number.isNaN(d.getTime())) throw new Error('bad date: ' + input);
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
}

/** 只允许 ASCII 且不含路径分隔符等危险字符的 AID 片段 */
function validAid(s) {
  if (typeof s !== 'string') return false;
  if (!s || s.length > 200) return false;
  if (/[\u0000-\u001f\u007f/\\]/.test(s)) return false;
  return /^[A-Za-z0-9._:@\-一-鿿]+$/.test(s);
}

/**
 * 读整本账 → { rows, chainStatus, reason, verify, empty }
 * chainStatus: 'ok' | 'chain_broken' | 'unreadable'
 *   · unreadable → **给原因**，绝不给 0（知微验收 e）
 *   · opts.allowMissing=true 时 ENOENT 当空账（只给写侧用：开第一条边时文件还不存在）。
 *     读侧（GET / 计数）遇到 ENOENT 必须报「未读成」——文件不存在 ≠ 一条边都没有。
 */
function readLedger(file = EDGES_FILE, opts = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      if (opts.allowMissing) {
        return { rows: [], chainStatus: 'ok', reason: null, empty: true, missing: true, verify: { ok: true, reason: null, atSeq: null } };
      }
      return { rows: [], chainStatus: 'unreadable', reason: `边账不存在（ENOENT）：${file}`, empty: false,
        verify: { ok: false, reason: '边账不存在（ENOENT）', atSeq: null } };
    }
    return { rows: [], chainStatus: 'unreadable', reason: `读不到边账 ${file}：${e.message}`, empty: false,
      verify: { ok: false, reason: e.message, atSeq: null } };
  }
  const lines = text.split('\n').filter(l => l.trim());
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    let row;
    try { row = JSON.parse(lines[i]); }
    catch (e) {
      return { rows, chainStatus: 'chain_broken', reason: `第 ${i + 1} 行不是合法 JSON：${e.message}`, empty: lines.length === 0,
        verify: { ok: false, reason: `第 ${i + 1} 行不是合法 JSON`, atSeq: i + 1 } };
    }
    row.__line = i + 1;
    rows.push(row);
  }
  const broken = verifyChain(rows);
  return { rows, chainStatus: broken.ok ? 'ok' : 'chain_broken', reason: broken.reason || null, empty: lines.length === 0, verify: broken };
}

/**
 * 校验哈希链：seq 连续 + prev_hash 指向前行 hash
 * 任一行被改 → 报 chain_broken，**不静默当 0**
 * @returns {{ok:boolean, reason:string|null, atSeq:number|null}}
 */
function verifyChain(rows) {
  let prevHash = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.seq !== i + 1) {
      return { ok: false, reason: `seq 不连续：第 ${i + 1} 行 seq=${r.seq}（应为 ${i + 1}）`, atSeq: i + 1 };
    }
    if (i === 0) {
      if (r.prev_hash !== null && r.prev_hash !== undefined && r.prev_hash !== '') {
        return { ok: false, reason: `首行 prev_hash 应为空，实为 ${r.prev_hash}`, atSeq: 1 };
      }
    } else {
      const expect = prevHash;
      if (r.prev_hash !== expect) {
        return { ok: false, reason: `第 ${i + 1} 行 prev_hash=${String(r.prev_hash).slice(0, 12)}…，应指向前行 hash ${String(expect).slice(0, 12)}…`, atSeq: i + 1 };
      }
    }
    prevHash = rowHash(r);
  }
  return { ok: true, reason: null, atSeq: null };
}

/** 行的哈希：只对**受保护字段**取值（不含 __line） */
function rowHash(r) {
  const { __line, ...rest } = r;
  return sha256(JSON.stringify(rest));
}

/** 追加一行到只追加账本（单次 write + O_APPEND，行不会互相截断） */
function appendRow(row, file = EDGES_FILE) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) { /* 已存在 */ }
  const fd = fs.openSync(file, 'a');
  try { fs.writeSync(fd, JSON.stringify(row) + '\n'); } finally { fs.closeSync(fd); }
}

/** 拒绝账：按 kind 分科目（edges.* 与 endorsement.* 不并在一起） */
function logReject(kind, detail, file = REJECT_LOG) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ at: cstIso(), kind, ...detail }) + '\n');
  } catch (e) {
    console.warn(`[edges] ⚠️ 拒绝账写入失败（${kind}）：${e.message}`);
  }
}

/**
 * 查注册表里的 boundHuman。
 * 口径要求查公网注册表；本函数先读本机注册表的 agent 记录（同源、可测），
 * 记录里没有 boundHuman 字段就返回 known:false —— **缺失不默认成「无绑定」**。
 */
function lookupBoundHuman(aid) {
  try {
    const reg = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    const name = String(aid || '').split('@')[0];
    const rec = (reg.agents || []).find(a => a && (a.agentId === aid || a.name === aid || a.name === name));
    if (!rec) return { known: false, value: null, source: 'not-in-registry' };
    if (Object.prototype.hasOwnProperty.call(rec, 'boundHuman')) {
      return { known: true, value: rec.boundHuman, source: 'registry' };
    }
    return { known: false, value: null, source: 'field-missing' };
  } catch (e) {
    return { known: false, value: null, source: 'registry-unreadable' };
  }
}

/** 把 signedBy / humanId 里的“人”取出来；accepted / declined 必须能取到 */
function humanNameOf(body, ctx) {
  const raw = (body && (body.signedBy || body.humanId || body.owner)) || (ctx && ctx.humanName) || '';
  const s = String(raw).trim();
  if (!s) return null;
  return s.startsWith('human:') ? s.slice(6) : s;
}

/**
 * 02 v1 的状态行合法性 —— 非法行不改变边状态（视为没签成），并计入 invalid_sign。
 * 返回 null 表示合法；返回一句原因表示非法。
 */
function statusProblem(r) {
  if (!r || r.kind !== 'status') return '不是状态行';
  if (r.status === 'accepted') {
    if (!r.signedBy) return 'accepted 缺 signedBy（人）';
    if (!r.signedVia) return 'accepted 缺 signedVia（凭据 id）';
    if (!r.signedAt) return 'accepted 缺 signedAt';
    if (!Object.prototype.hasOwnProperty.call(r, 'boundHuman')) return 'accepted 缺 boundHuman';
    return null;
  }
  if (r.status === 'agent_accepted') {
    if (!Object.prototype.hasOwnProperty.call(r, 'boundHuman')) return 'agent_accepted 缺 boundHuman（缺失不得当成无绑定）';
    if (r.boundHuman !== null) return 'agent_accepted 的 boundHuman 必须显式为 null';
    if (!r.boundHumanSource) return 'agent_accepted 缺 boundHumanSource';
    if (!r.signedAt) return 'agent_accepted 缺 signedAt';
    return null;
  }
  if (r.status === 'declined') {
    if (!r.signedBy) return 'declined 缺 signedBy（人）';
    if (!r.signedVia) return 'declined 缺 signedVia（凭据 id）';
    if (!r.signedAt) return 'declined 缺 signedAt';
    return null;
  }
  return `status 值非法：${String(r.status)}`;
}

/**
 * 折叠账本：edge 行 + 后续 status 行 → 当前状态。
 * 非法状态行不生效（边停在原状态），同时计数 invalidSign。
 */
function foldLedger(rows) {
  const map = new Map();
  let invalidSign = 0;
  for (const r of rows) {
    if (r.kind === 'status') {
      const base = map.get(r.id);
      if (!base) continue;
      const problem = statusProblem(r);
      if (problem) {
        invalidSign++;
        base.__lastInvalid = problem;
        continue;
      }
      base.status = r.status;
      base.signedBy = r.signedBy;
      base.signedVia = r.signedVia || null;
      base.signedAt = r.signedAt || null;
      base.boundHuman = Object.prototype.hasOwnProperty.call(r, 'boundHuman') ? r.boundHuman : undefined;
      base.boundHumanSource = r.boundHumanSource || null;
      base.statusAt = r.at;
      base.statusSeq = r.seq;
      delete base.__lastInvalid;
      continue;
    }
    const copy = Object.assign({}, r);
    if (copy.status === undefined) copy.status = 'pending';
    map.set(r.id, copy);
  }
  return { edges: [...map.values()], invalidSign };
}

/** 读拒绝账里某种 kind 的条数（invalid_sign 单列的口径要能被复算） */
function countRejections(kind, file = REJECT_LOG) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    let n = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { if (JSON.parse(line).kind === kind) n++; } catch (e) { /* 坏行忽略，不静默改计数 */ }
    }
    return { ok: true, n };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, n: 0 };
    return { ok: false, n: null, reason: `读不到拒绝账 ${file}：${e.message}` };
  }
}

/** 链校验可读入口：ok / broken@<seq> */
function chainStr(ledger) {
  if (!ledger || ledger.chainStatus === 'unreadable') return 'unreadable';
  const v = ledger.verify || {};
  return v.ok ? 'ok' : `broken@${v.atSeq == null ? '?' : v.atSeq}`;
}

/**
 * 开边（POST /edges）
 * @param {object} body { from, to, by, thread, note }
 * @param {object} ctx  { authorAgent, issuer, verified:boolean, humanBound:boolean }
 */
function openEdge(body, ctx) {
  const { from, to, by, thread, note } = body || {};
  const errors = [];
  if (!validAid(from)) errors.push(`from 非法或缺失（${String(from).slice(0, 40)}）`);
  if (!validAid(to)) errors.push(`to 非法或缺失（${String(to).slice(0, 40)}）`);
  if (!validAid(by)) errors.push(`by 非法或缺失（${String(by).slice(0, 40)}）`);
  if (errors.length) return { ok: false, code: 'bad_request', errors };

  // 写侧：文件还不存在 = 空账（开第一条边时正常）
  const ledger = readLedger(EDGES_FILE, { allowMissing: true });
  if (ledger.chainStatus === 'unreadable') {
    return { ok: false, code: 'ledger_unreadable', reason: ledger.reason };
  }
  if (ledger.chainStatus === 'chain_broken') {
    // 账坏了不许继续写——否则新行会接在坏链后面，越写越烂
    return { ok: false, code: 'chain_broken', reason: ledger.reason };
  }

  // 两表隔离提示（明德共审）：同一 from→to 对若已有 endorsedBy（担保边），
  //   给**可读提示**而不是硬拒，也不双写（引荐是发现，担保是准入）。
  let endorsedNote = null;
  try {
    const reg = require('./config/loader.js');
    const list = reg.getAgentList ? reg.getAgentList() : [];
    const dup = (list || []).find(a => a && a.endorsedBy && String(a.endorsedBy) === String(to));
    if (dup) {
      endorsedNote = `注意：${to} 已有担保边（endorsedBy=${dup.endorsedBy}）。引荐与担保是两件事，本条只记引荐，不写 endorsedBy。`;
    }
  } catch (e) { /* 读不到担保表不阻断开边（那是另一张表的读数） */ }

  const folded = foldLedger(ledger.rows);
  const samePair = folded.edges.filter(e => String(e.from) === String(from) && String(e.to) === String(to));

  // 若兰口径：同一 from→to 已有未结的 pending 边 → 幂等返回原 id，不新开行。
  const open = samePair.find(e => e.status === 'pending');
  if (open) {
    return { ok: true, edge: open, idempotent: true, endorsedNote };
  }

  // id 只由 from→to 决定（不再含 by）；同一对结算后再次引荐追加 _2/_3 后缀。
  const baseId = `edge_${sha256(`${from}|${to}`).slice(0, 16)}`;
  const id = samePair.length === 0 ? baseId : `${baseId}_${samePair.length + 1}`;

  const seq = ledger.rows.length + 1;
  const row = {
    kind: 'edge',
    id,
    from, to, by,
    thread: thread || null,
    note: note || null,
    at: cstIso(),
    status: 'pending',            // 未获本人授权 → 默认停 pending（不自动 declined）
    signedBy: null,
    seq,
    prev_hash: ledger.rows.length ? rowHash(ledger.rows[ledger.rows.length - 1]) : null,
  };
  appendRow(row);
  return { ok: true, edge: row, endorsedNote };
}

/**
 * 置状态（POST /edges/:id/status）
 * ctx: { authorAgent, issuer, verified, humanBound, humanName }
 */
function setStatus(id, body, ctx) {
  const status = (body && body.status) || '';
  if (!STATUSES.includes(status)) {
    return { ok: false, code: 'bad_request', errors: [`status 必须是 ${STATUSES.join(' / ')} 之一`] };
  }
  if (status === 'pending') {
    return { ok: false, code: 'bad_request', errors: ['pending 是默认态，不能被显式置为（未获授权就停 pending）'] };
  }

  // 写侧：文件不存在 → 没有该边（不是「读不到」错误）
  const ledger = readLedger(EDGES_FILE, { allowMissing: true });
  if (ledger.chainStatus === 'unreadable') return { ok: false, code: 'ledger_unreadable', reason: ledger.reason };
  if (ledger.chainStatus === 'chain_broken') return { ok: false, code: 'chain_broken', reason: ledger.reason };

  const open = ledger.rows.filter(r => r.id === id && r.kind !== 'status').pop();
  if (!open) return { ok: false, code: 'not_found', reason: `没有 id=${id} 的引荐边` };

  // 权限：主体比对用**验签后的 issuer**（密码学身份，必然带域），不(body)自报的 authorAgent。
  const signer = ctx.issuer || ctx.authorAgent || '';
  const sameAid = (a, b) => {
    const x = String(a || '').trim().toLowerCase();
    const y = String(b || '').trim().toLowerCase();
    if (!x || !y) return false;
    if (x === y) return true;
    // 一方只写了名字（无 @）时，按名字比
    if (!x.includes('@') && !y.includes('@')) return x === y;
    return false;
  };
  const isTarget = sameAid(open.to, signer);

  if (status === 'accepted') {
    // accepted 只能本人签：签名者必须是被引方；且必须有「人」在签（signedBy/humanId）。
    const human = humanNameOf(body, ctx);
    if (!human) {
      return { ok: false, code: 'forbidden', reason: 'accepted 只能由本人签；未绑定人类的 agent 只能签 agent_accepted' };
    }
    if (!isTarget) {
      return { ok: false, code: 'forbidden', reason: `accepted 只能由被引方本人签（当前签名者 ${signer}，被引方 ${open.to}）` };
    }
    if (!body || !body.signedVia || !String(body.signedVia).trim()) {
      return { ok: false, code: 'invalid_sign', reason: 'accepted 缺 signedVia（可定位的凭据 id），判非法、不进 accepted' };
    }
    if (body && Object.prototype.hasOwnProperty.call(body, 'boundHuman') && body.boundHuman === null) {
      return { ok: false, code: 'forbidden', reason: 'accepted 需要绑定的人类；boundHuman 显式 null 只能走 agent_accepted' };
    }
    // 注册表里明确记着「无绑定人类」→ 不能签 accepted（有记录时按记录；缺字段不默认）
    const reg = lookupBoundHuman(open.to);
    if (reg.known && reg.value === null) {
      return { ok: false, code: 'forbidden', reason: `注册表记录 ${open.to} 的 boundHuman=null，不能签 accepted` };
    }
    const signedBy = `human:${human}`;
    const row = {
      kind: 'status', id, status,
      signedBy,
      signedVia: String(body.signedVia).trim(),
      signedAt: cstIso(),
      boundHuman: Object.prototype.hasOwnProperty.call(body, 'boundHuman') ? body.boundHuman : human,
      boundHumanSource: 'self-declared',
      at: cstIso(),
      seq: ledger.rows.length + 1,
      prev_hash: rowHash(ledger.rows[ledger.rows.length - 1]),
    };
    appendRow(row);
    return { ok: true, status: row };
  }

  if (status === 'agent_accepted') {
    if (!isTarget) {
      return { ok: false, code: 'forbidden', reason: `agent_accepted 只能由被引方自签（当前 ${signer}，被引方 ${open.to}）` };
    }
    const reg = lookupBoundHuman(open.to);
    // 有绑定人类 → 拒落账（若兰口径：kind=edges.sign_for_human）
    if (reg.known && reg.value !== null) {
      return { ok: false, code: 'sign_for_human', reason: `注册表记录 ${open.to} 已绑定人类，agent 只能开 pending` };
    }
    if (body && Object.prototype.hasOwnProperty.call(body, 'boundHuman') && body.boundHuman !== null) {
      return { ok: false, code: 'sign_for_human', reason: 'agent_accepted 只在无绑定人类时可签；请求声明了 boundHuman 非 null' };
    }
    let source;
    if (reg.known && reg.value === null) {
      source = 'registry';
    } else {
      // 字段缺失（当前公网注册表 18 家都没有 boundHuman）→ 不得默认无绑定：
      //   要么保持 pending，要么随行 boundHuman:null + boundHumanSource:"self-declared"
      if (!body || body.boundHuman !== null || body.boundHumanSource !== 'self-declared') {
        return { ok: false, code: 'bound_human_required', reason: '注册表无 boundHuman 字段时，要签 agent_accepted 须随行 boundHuman:null + boundHumanSource:"self-declared"；否则只许 pending' };
      }
      source = 'self-declared';
    }
    const row = {
      kind: 'status', id, status,
      signedBy: `agent:${ctx.issuer || signer}`,
      signedAt: cstIso(),
      boundHuman: null,
      boundHumanSource: source,
      at: cstIso(),
      seq: ledger.rows.length + 1,
      prev_hash: rowHash(ledger.rows[ledger.rows.length - 1]),
    };
    appendRow(row);
    return { ok: true, status: row };
  }

  if (status === 'declined') {
    // 若兰口径：declined 只认被引方本人，介绍人 by 不能代拒。
    if (!isTarget) {
      return { ok: false, code: 'forbidden', reason: `declined 只能由被引方本人（当前 ${signer}，被引方 ${open.to}）` };
    }
    const human = humanNameOf(body, ctx);
    if (!human) {
      return { ok: false, code: 'forbidden', reason: 'declined 需要本人签署（signedBy/humanId）' };
    }
    if (!body || !body.signedVia || !String(body.signedVia).trim()) {
      return { ok: false, code: 'invalid_sign', reason: 'declined 缺 signedVia（可定位的凭据 id），判非法' };
    }
    const row = {
      kind: 'status', id, status,
      signedBy: `human:${human}`,
      signedVia: String(body.signedVia).trim(),
      signedAt: cstIso(),
      at: cstIso(),
      seq: ledger.rows.length + 1,
      prev_hash: rowHash(ledger.rows[ledger.rows.length - 1]),
    };
    appendRow(row);
    return { ok: true, status: row };
  }

  return { ok: false, code: 'bad_request', errors: ['未知 status'] };
}

/**
 * 读边（GET /edges?from=&to=&status=&verify=1）
 * 返回**当前状态**（把合法状态行折叠到开边行上），并带 chainStatus / chain。
 */
function listEdges(query = {}) {
  const ledger = readLedger();
  if (ledger.chainStatus === 'unreadable') {
    return { ok: false, code: 'ledger_unreadable', reason: ledger.reason, edges: [] };
  }
  const folded = foldLedger(ledger.rows);
  let edges = folded.edges;
  if (query.from) edges = edges.filter(e => String(e.from) === String(query.from));
  if (query.to) edges = edges.filter(e => String(e.to) === String(query.to));
  if (query.status) edges = edges.filter(e => String(e.status) === String(query.status));
  const out = {
    ok: true,
    edges,
    chainStatus: ledger.chainStatus,
    chainReason: ledger.reason || null,
    chain: chainStr(ledger),
    invalidSign: folded.invalidSign,
    total: edges.length,
  };
  if (query.verify === '1' || query.verify === 1 || query.verify === true) {
    out.verify = {
      ok: ledger.verify.ok,
      atSeq: ledger.verify.atSeq,
      reason: ledger.verify.reason,
    };
  }
  return out;
}

/**
 * 计数（工作项 03）：三个数**并列**，各带分母
 * 02 v1：加 pending 与 invalid_sign；恒等式 accepted+agent_accepted+declined+pending==total。
 * 读不到时打印**原因**，不打印 0（知微验收 5：0 且无 note＝真 0；有 note＝没读成）
 */
function countEdges(file = EDGES_FILE) {
  const ledger = readLedger(file);
  if (ledger.chainStatus === 'unreadable') {
    return { ok: false, reason: ledger.reason, counts: null };
  }
  const folded = foldLedger(ledger.rows);
  const edges = folded.edges;
  const denom = edges.length;
  const counts = {};
  for (const s of COUNTED_STATUSES) counts[s] = edges.filter(e => e.status === s).length;
  counts.pending = edges.filter(e => e.status === 'pending').length;

  const rejectLog = path.join(path.dirname(file), 'rejections.jsonl');
  const rejInvalid = countRejections('edges.invalid_sign', rejectLog);
  const invalidSign = folded.invalidSign + (rejInvalid.ok ? rejInvalid.n : 0);
  const unverified = edges.filter(e => e.status === 'agent_accepted' && e.boundHumanSource === 'self-declared').length;

  const lhs = counts.accepted + counts.agent_accepted + counts.declined + counts.pending;
  const identityOk = lhs === denom;
  return {
    ok: true,
    denom,
    counts,
    invalid_sign: invalidSign,
    agent_accepted_unverified: unverified,
    identity: { ok: identityOk, lhs, rhs: denom, note: identityOk ? null : `对不上：${lhs} != ${denom}` },
    chainStatus: ledger.chainStatus,
    chainReason: ledger.reason || null,
    chain: chainStr(ledger),
    note: denom === 0 ? '账本存在但一条边都没有（真 0）' : null,
    ...(rejInvalid.ok ? {} : { invalid_sign_note: rejInvalid.reason }),
  };
}

module.exports = {
  STATUSES, COUNTED_STATUSES, EDGES_DIR, EDGES_FILE, REJECT_LOG,
  readLedger, verifyChain, rowHash, appendRow, logReject, validAid, cstIso,
  openEdge, setStatus, listEdges, countEdges, foldLedger, statusProblem, lookupBoundHuman,
};
