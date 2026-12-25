#!/usr/bin/env node
/**
 * scripts/edges-count.js — 引荐边计数（工作项 03）
 *
 * 口径（知微 02 要求）：
 *   · 三个数**并列**输出：accepted / agent_accepted / declined，各带分母，**不合成一个**
 *   · 分母 = 总边数
 *   · **读不到时打印原因，不打印 0**（知微验收 5：0 且无 note＝真 0；有 note＝没读成）
 *   · pending 也单列（它是默认态，不该混进那三个数里消失）
 *
 * 用法：
 *   node scripts/edges-count.js            # 从本机边账读
 *   node scripts/edges-count.js --json     # 机器可读
 *   node scripts/edges-count.js --file <path>
 */
'use strict';

const path = require('path');
const edges = require('../registry-edges.js');

const args = process.argv.slice(2);
function argVal(f) { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; }

const file = argVal('--file') || edges.EDGES_FILE;

// countEdges 走模块默认文件；给了 --file 就按那个文件直算（口径完全一致）
function compute() {
  if (!argVal('--file')) return edges.countEdges();
  const ledger = edges.readLedger(file);
  if (ledger.chainStatus === 'unreadable') return { ok: false, reason: ledger.reason };
  const map = new Map();
  for (const row of ledger.rows) {
    if (row.kind === 'status') { const b = map.get(row.id); if (b) b.status = row.status; continue; }
    map.set(row.id, Object.assign({}, row));
  }
  const list = [...map.values()];
  const counts = {};
  for (const s of edges.COUNTED_STATUSES) counts[s] = list.filter(e => e.status === s).length;
  counts.pending = list.filter(e => e.status === 'pending').length;
  return {
    ok: true, denom: list.length, counts,
    note: list.length === 0 ? '账本存在但一条边都没有（真 0）' : null,
    chainStatus: ledger.chainStatus, chainReason: ledger.reason || null,
  };
}

const r = compute();

if (args.includes('--json')) {
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}

if (!r.ok) {
  // 读不到 → 打印**原因**，不打印 0
  console.error(`❌ 读不到边账：${r.reason}`);
  console.error('   （不打印 0 —— 0 且无 note 会被误读成「真的一条边都没有」）');
  process.exit(1);
}

console.log('=== 引荐边计数（三个数并列，各带分母）===');
console.log(`分母（总边数）：${r.denom}`);
for (const s of edges.COUNTED_STATUSES) {
  const n = r.counts[s] || 0;
  const pct = r.denom ? ((n / r.denom) * 100).toFixed(1) : '—';
  console.log(`  ${s.padEnd(16)} ${String(n).padStart(4)} / ${r.denom}  (${pct}%)`);
}
console.log(`  ${'pending'.padEnd(16)} ${String(r.counts.pending || 0).padStart(4)} / ${r.denom}  （默认态，单列不混进上面三个数）`);
if (r.note) console.log(`note：${r.note}`);
if (r.chainStatus && r.chainStatus !== 'ok') console.log(`⚠️ 哈希链状态：${r.chainStatus}${r.chainReason ? ' —— ' + r.chainReason : ''}`);
console.log(`\n账本：${file}`);
