#!/usr/bin/env node
'use strict';
/**
 * inbox-truth.js —— 收件箱真实读数（只读，零写入）
 *
 * 为什么需要它（2026-12-07）：
 *   `inbox.status()` 报 lag=486 / unread=373，看起来像"487 条没消费、消息要丢"。
 *   实测发现这组数字只反映 `seen` 字段，而 `seen` 从来没人标记
 *   （生产链路 server_v5.js 只调 record()，从不调 markSeen）。
 *   于是 373 条"未读"里，有多少是真没处理、多少是处理了没标记，status() 分不出来。
 *
 *   本脚本做交叉核对：把 inbox 的 seen 状态与 a2a-tasks.json 的处理记录对齐，
 *   把"未读"拆成 【真未处理】和【已处理未标记】。
 *
 * 判据：任务 id 在 a2a-tasks.json 出现 = 该条已被立过任务（处理过）。
 *       这是保守判据——宁高估"已处理"，因为漏处理是更严重的误判方向。
 *
 * 用法：node scripts/inbox-truth.js [--json]
 * 退出码：0 一切正常 / 1 存在真未处理（需人工看） / 2 读盘失败
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const INBOX = process.env.A2A_INBOX_PATH || path.join(ROOT, 'data', 'a2a-inbox.jsonl');
const TASKS = process.env.A2A_INBOX_TASKS_PATH || path.join(ROOT, 'data', 'a2a-tasks.json');
const JSON_OUT = process.argv.includes('--json');

function load() {
  if (!fs.existsSync(INBOX)) return { recs: [], error: 'inbox 不存在' };
  const recs = fs.readFileSync(INBOX, 'utf8').split('\n').filter(Boolean).map((l, i) => {
    try { return { ...JSON.parse(l), _line: i + 1 }; } catch { return null; }
  }).filter(Boolean);
  let taskIds = new Set();
  if (fs.existsSync(TASKS)) {
    try {
      const j = JSON.parse(fs.readFileSync(TASKS, 'utf8'));
      taskIds = new Set((j.tasks || []).map((t) => t.id));
    } catch { /* tasks 坏不影响主判定，只降级 */ }
  }
  return { recs, taskIds, error: null };
}

const { recs, taskIds, error } = load();
if (error) { console.error(`❌ ${error}`); process.exit(2); }

const unread = recs.filter((r) => r.seen === false);
const marked = recs.filter((r) => r.seen === true);

// 三条互斥分类（未读的部分）
const realUnhandled = [];   // seen=false 且 tasks 表无记录 → 真没处理
const staleUnseen = [];     // seen=false 但 tasks 表有记录 → 处理了没标记
for (const r of unread) {
  if (r.taskId && taskIds.has(r.taskId)) staleUnseen.push(r);
  else realUnhandled.push(r);
}

const span = (arr) => {
  if (!arr.length) return null;
  const ts = arr.map((r) => String(r.ts || '')).sort();
  return { first: ts[0], last: ts[ts.length - 1], days: new Set(ts.map((t) => t.slice(0, 10))).size };
};
const spanAll = span(recs);
const spanReal = span(realUnhandled);

const report = {
  inbox_total: recs.length,
  seen_true: marked.length,
  seen_false: unread.length,
  // 关键三分：这是 status() 给不出的分辨率
  unread_but_handled: staleUnseen.length,   // 标记机制失效的证据
  unread_and_unhandled: realUnhandled.length, // 真正需要看的
  mark_rate: recs.length ? +(marked.length / recs.length * 100).toFixed(1) : 0,
  coverage_days: spanAll && spanAll.days,
  range: spanAll && { first: spanAll.first.slice(0, 10), last: spanAll.last.slice(0, 10) },
  real_unhandled_range: spanReal && { first: spanReal.first.slice(0, 10), last: spanReal.last.slice(0, 10) },
  verdict: null,
};

report.verdict =
  realUnhandled.length === 0
    ? `✅ 无真未处理：${unread.length} 条"未读"全部已在 tasks 表处理过 → seen 标记机制失效，不是消息丢失`
    : `⚠️ 有 ${realUnhandled.length} 条真未处理（tasks 表无记录），需人工看`;

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('📥 收件箱真实读数（只读交叉核对）');
  console.log('────────────────────────────────────────');
  console.log(`  总条数            ${report.inbox_total}`);
  console.log(`  seen=true         ${report.seen_true}  (${report.mark_rate}% 被标记过)`);
  console.log(`  seen=false        ${report.seen_false}`);
  console.log(`    ├ 已处理未标记   ${report.unread_but_handled}   ← 标记机制失效的证据`);
  console.log(`    └ 真未处理       ${report.unread_and_unhandled}   ← 唯一真正要看的数`);
  if (report.range) console.log(`  时间跨度          ${report.range.first} → ${report.range.last}（${report.coverage_days} 天有记录）`);
  console.log('────────────────────────────────────────');
  console.log(report.verdict);
  if (report.unread_and_unhandled > 0) {
    console.log('\n真未处理样本（前 5 条）：');
    for (const r of realUnhandled.slice(0, 5)) {
      console.log(`  seq=${r.seq} ${String(r.ts).slice(0, 19)} from=${(r.from && r.from.name) || '?'} task=${r.taskId || '—'}`);
    }
  }
}

process.exit(realUnhandled.length === 0 ? 0 : 1);
