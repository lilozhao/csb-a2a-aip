#!/usr/bin/env node
/**
 * scripts/edges-count.js — 引荐边计数（工作项 03）
 *
 * 口径（知微 02 要求 + 若兰 02 v1）：
 *   · 三个数**并列**输出：accepted / agent_accepted / declined，各带分母，**不合成一个**
 *   · 分母 = 总边数；另出 pending=N、invalid_sign=I、agent_accepted_unverified=U
 *   · 恒等式：accepted+agent_accepted+declined+pending == total；对不上打「对不上（原因）」
 *   · **读不到时打印原因，不打印 0**（0 且无 note＝真 0；有 note＝没读成）
 *   · chain=ok|broken@<seq> 可复算
 *
 * 用法：
 *   node scripts/edges-count.js            # 从本机边账读
 *   node scripts/edges-count.js --json     # 机器可读
 *   node scripts/edges-count.js --file <path>
 */
'use strict';

const edges = require('../registry-edges.js');

const args = process.argv.slice(2);
function argVal(f) { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; }

const file = argVal('--file') || edges.EDGES_FILE;
const r = edges.countEdges(file);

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

const c = r.counts || {};
console.log('=== 引荐边计数（三个数并列，各带分母）===');
console.log(`accepted=${c.accepted || 0}/${r.denom} agent_accepted=${c.agent_accepted || 0}/${r.denom} declined=${c.declined || 0}/${r.denom} pending=${c.pending || 0}/${r.denom} invalid_sign=${r.invalid_sign || 0}`);
console.log(`agent_accepted_unverified=${r.agent_accepted_unverified || 0}  chain=${r.chain || '?'}`);
console.log(`分母（总边数）：${r.denom}`);
for (const s of edges.COUNTED_STATUSES) {
  const n = c[s] || 0;
  const pct = r.denom ? ((n / r.denom) * 100).toFixed(1) : '—';
  console.log(`  ${s.padEnd(16)} ${String(n).padStart(4)} / ${r.denom}  (${pct}%)`);
}
console.log(`  ${'pending'.padEnd(16)} ${String(c.pending || 0).padStart(4)} / ${r.denom}  （默认态，单列不混进上面三个数）`);
if (r.identity && !r.identity.ok) console.log(`⚠️ 计数恒等式对不上：${r.identity.note}`);
if (r.note) console.log(`note：${r.note}`);
if (r.chainStatus && r.chainStatus !== 'ok') console.log(`⚠️ 哈希链状态：${r.chainStatus}${r.chainReason ? ' —— ' + r.chainReason : ''}`);
console.log(`\n账本：${file}`);
