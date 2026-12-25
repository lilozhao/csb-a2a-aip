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
 * 两表隔离（明德 12-25 共审意见，写成实现约束而非事后说明）：
 *   · /edges 的 accepted **不进** assessChain / trust / discovery 排序
 *   · 写 /edges **不动** agents 的 endorsedBy / endorsementDepth
 *   · 升级路径单向：accepted 引荐边不自动变 endorsedBy，仍须走 /register.endorsedBy
 *   · 拒绝账按 kind 分科目：edges.* 与 endorsement.* 分开，不并进同一个拒收率
 *
 * 落盘：edges/introductions.jsonl —— **只追加**（像账本）。
 *   开边行： from / to / by / thread / at / note ＋ seq / prev_hash
 *   状态行： id / status / prev_hash / signedBy / at ＋ seq / prev_hash
 *   校验：seq 连续 + prev_hash 指向前行 hash；任一行被改 → chain_broken
 *
 * 本模块是纯逻辑 + 文件 IO，不碰 express，方便单测与变异验证。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** 三态（知微 02 口径）：accepted / agent_accepted / declined，未获授权默认 pending */
const STATUSES = Object.freeze(['pending', 'accepted', 'agent_accepted', 'declined']);
/** 统计口径要并列输出的三个数（pending 不算在内，它是默认态） */
const COUNTED_STATUSES = Object.freeze(['accepted', 'agent_accepted', 'declined']);

const EDGES_DIR = process.env.A2A_EDGES_DIR || 'edges';
const EDGES_FILE = path.join(EDGES_DIR, 'introductions.jsonl');
const REJECT_LOG = path.join(EDGES_DIR, 'rejections.jsonl');

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

/** 只允许 ASCII 且不含路径分隔符等危险字符的 AID 片段 */
function validAid(s) {
  if (typeof s !== 'string') return false;
  if (!s || s.length > 200) return false;
  if (/[\u0000-\u001f\u007f/\\]/.test(s)) return false;
  return /^[A-Za-z0-9._:@\-一-鿿]+$/.test(s);
}

/**
 * 读整本账 → { rows, chainStatus, reason }
 * chainStatus: 'ok' | 'chain_broken' | 'unreadable'
 *   · unreadable → **给原因**，绝不给 0（知微验收 e）
 */
function readLedger(file = EDGES_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      // 从未写过 = 还没有边。这是**真 0**，不是「读不到」。
      return { rows: [], chainStatus: 'ok', reason: null, empty: true };
    }
    return { rows: [], chainStatus: 'unreadable', reason: `读不到边账 ${file}：${e.message}`, empty: false };
  }
  const lines = text.split('\n').filter(l => l.trim());
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    let row;
    try { row = JSON.parse(lines[i]); }
    catch (e) {
      return { rows, chainStatus: 'chain_broken', reason: `第 ${i + 1} 行不是合法 JSON：${e.message}`, empty: false };
    }
    row.__line = i + 1;
    rows.push(row);
  }
  const broken = verifyChain(rows);
  return { rows, chainStatus: broken.ok ? 'ok' : 'chain_broken', reason: broken.reason || null, empty: false };
}

/**
 * 校验哈希链：seq 连续 + prev_hash 指向前行 hash
 * 任一行被改 → 报 chain_broken，**不静默当 0**
 */
function verifyChain(rows) {
  let prevHash = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.seq !== i + 1) {
      return { ok: false, reason: `seq 不连续：第 ${i + 1} 行 seq=${r.seq}（应为 ${i + 1}）` };
    }
    if (i === 0) {
      if (r.prev_hash !== null && r.prev_hash !== undefined && r.prev_hash !== '') {
        return { ok: false, reason: `首行 prev_hash 应为空，实为 ${r.prev_hash}` };
      }
    } else {
      const expect = prevHash;
      if (r.prev_hash !== expect) {
        return { ok: false, reason: `第 ${i + 1} 行 prev_hash=${String(r.prev_hash).slice(0, 12)}…，应指向前行 hash ${String(expect).slice(0, 12)}…` };
      }
    }
    prevHash = rowHash(r);
  }
  return { ok: true, reason: null };
}

/** 行的哈希：只对**受保护字段**取值（不含 __line） */
function rowHash(r) {
  const { __line, ...rest } = r;
  return sha256(JSON.stringify(rest));
}

/** 追加一行到只追加账本 */
function appendRow(row, file = EDGES_FILE) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) { /* 已存在 */ }
  fs.appendFileSync(file, JSON.stringify(row) + '\n');
}

/** 拒绝账：按 kind 分科目（edges.* 与 endorsement.* 不并在一起） */
function logReject(kind, detail, file = REJECT_LOG) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), kind, ...detail }) + '\n');
  } catch (e) {
    console.warn(`[edges] ⚠️ 拒绝账写入失败（${kind}）：${e.message}`);
  }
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

  const ledger = readLedger();
  if (ledger.chainStatus === 'unreadable') {
    return { ok: false, code: 'ledger_unreadable', reason: ledger.reason };
  }
  if (ledger.chainStatus === 'chain_broken') {
    // 账坏了不许继续写——否则新行会接在坏链后面，越写越烂
    return { ok: false, code: 'chain_broken', reason: ledger.reason };
  }

  // 同一 id：from→to 对 + 发起人 by
  const id = `edge_${sha256(`${from}|${to}|${by}`).slice(0, 16)}`;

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

  const existing = ledger.rows.find(r => r.id === id && r.kind !== 'status');
  if (existing) {
    return { ok: false, code: 'duplicate', reason: `该引荐边已存在（id=${id}）`, id };
  }

  const seq = ledger.rows.length + 1;
  const row = {
    kind: 'edge',
    id,
    from, to, by,
    thread: thread || null,
    note: note || null,
    at: new Date().toISOString(),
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

  const ledger = readLedger();
  if (ledger.chainStatus === 'unreadable') return { ok: false, code: 'ledger_unreadable', reason: ledger.reason };
  if (ledger.chainStatus === 'chain_broken') return { ok: false, code: 'chain_broken', reason: ledger.reason };

  const open = ledger.rows.filter(r => r.id === id && r.kind !== 'status').pop();
  if (!open) return { ok: false, code: 'not_found', reason: `没有 id=${id} 的引荐边` };

  // 权限：被引方能签；发起方**不能**替被引方签 accepted（未获本人授权默认停 pending）。
  //   比对口径：**AID 整体相等**（含 host:port），不只比 @ 前面的名字——
  //   只比名字会让「同名不同主机」混淆（知微验收里 by/to 都是完整 AID）。
  //   主体比对用**验签后的 issuer**（密码学身份，必然带域），不(body)自报的 authorAgent：
  //   自报可能只写名字（「third-agent」）、可能带错域，也可能压根是别人写的。
  //   验签过了的 issuer 才是「是谁」的唯一事实来源。
  const signer = ctx.issuer || ctx.authorAgent || '';
  const sameAid = (a, b) => {
    const x = String(a || '').trim().toLowerCase();
    const y = String(b || '').trim().toLowerCase();
    if (!x || !y) return false;
    if (x === y) return true;
    // 一方只写了名字（无 @）时，按名字比
    const xn = x.includes('@') ? x : x;
    const yn = y.includes('@') ? y : y;
    if (!xn.includes('@') && !yn.includes('@')) return xn === yn;
    return false;
  };
  const isTarget = sameAid(open.to, signer);
  const isBy = sameAid(open.by, signer);

  if (status === 'accepted') {
    // accepted 只能本人签：需要「绑定人类」且签名者就是被引方本人
    if (!ctx.humanBound) {
      return { ok: false, code: 'forbidden', reason: 'accepted 只能由本人签；未绑定人类的 agent 只能签 agent_accepted' };
    }
    if (!isTarget) {
      return { ok: false, code: 'forbidden', reason: `accepted 只能由被引方本人签（当前签名者 ${signer}，被引方 ${open.to}）` };
    }
  } else if (status === 'agent_accepted') {
    if (!isTarget) {
      return { ok: false, code: 'forbidden', reason: `agent_accepted 只能由被引方自签（当前 ${signer}，被引方 ${open.to}）` };
    }
  } else if (status === 'declined') {
    if (!isTarget && !isBy) {
      return { ok: false, code: 'forbidden', reason: `declined 只能由被引方或介绍人签（当前 ${signer}）` };
    }
  }

  // [2026-12-25 · 若兰口径] agent_accepted 的 signedBy 统一带域标识
  //   （signedBy:agent:<AID>@<domain>，含域便于溯源跨实例行为），其余三点与若兰认知一致。
  //   signedBy 用**验签后的 issuer**（密码学身份，必然带 host:port 的域标识），
  //   不用 body 里自报的 authorAgent —— 自报可能只写名字不带域，
  //   而若兰要的是「含域标识，便于溯源跨实例行为」。
  const signedBy = status === 'accepted'
    ? `human:${ctx.humanName || ctx.humanId || signer}`
    : `agent:${ctx.issuer || signer}`;

  const seq = ledger.rows.length + 1;
  const row = {
    kind: 'status',
    id,
    status,
    signedBy,
    at: new Date().toISOString(),
    seq,
    prev_hash: rowHash(ledger.rows[ledger.rows.length - 1]),
  };
  appendRow(row);
  return { ok: true, status: row };
}

/**
 * 读边（GET /edges?from=&to=&status=）
 * 返回**当前状态**（把状态行折叠到开边行上），并带 chainStatus
 */
function listEdges(query = {}) {
  const ledger = readLedger();
  if (ledger.chainStatus === 'unreadable') {
    return { ok: false, code: 'ledger_unreadable', reason: ledger.reason, edges: [] };
  }
  // 折叠：开边行 + 其后的状态行
  const map = new Map();
  for (const r of ledger.rows) {
    if (r.kind === 'status') {
      const base = map.get(r.id);
      if (base) { base.status = r.status; base.signedBy = r.signedBy; base.statusAt = r.at; base.statusSeq = r.seq; }
      continue;
    }
    map.set(r.id, Object.assign({}, r));
  }
  let edges = [...map.values()];
  if (query.from) edges = edges.filter(e => String(e.from) === String(query.from));
  if (query.to) edges = edges.filter(e => String(e.to) === String(query.to));
  if (query.status) edges = edges.filter(e => String(e.status) === String(query.status));
  return {
    ok: true,
    edges,
    chainStatus: ledger.chainStatus,
    chainReason: ledger.reason || null,
    total: edges.length,
  };
}

/**
 * 计数（工作项 03）：三个数**并列**，各带分母
 * 读不到时打印**原因**，不打印 0（知微验收 5：0 且无 note＝真 0；有 note＝没读成）
 */
function countEdges() {
  const ledger = readLedger();
  if (ledger.chainStatus === 'unreadable') {
    return { ok: false, reason: ledger.reason, counts: null };
  }
  const map = new Map();
  for (const r of ledger.rows) {
    if (r.kind === 'status') {
      const base = map.get(r.id);
      if (base) base.status = r.status;
      continue;
    }
    map.set(r.id, Object.assign({}, r));
  }
  const edges = [...map.values()];
  const denom = edges.length;
  const counts = {};
  for (const s of COUNTED_STATUSES) counts[s] = edges.filter(e => e.status === s).length;
  counts.pending = edges.filter(e => e.status === 'pending').length;
  return {
    ok: true,
    denom,
    counts,
    note: denom === 0 ? '账本存在但一条边都没有（真 0）' : null,
    chainStatus: ledger.chainStatus,
    chainReason: ledger.reason || null,
  };
}

module.exports = {
  STATUSES, COUNTED_STATUSES, EDGES_DIR, EDGES_FILE, REJECT_LOG,
  readLedger, verifyChain, rowHash, appendRow, logReject, validAid,
  openEdge, setStatus, listEdges, countEdges,
};
