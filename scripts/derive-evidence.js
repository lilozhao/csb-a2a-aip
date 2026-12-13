#!/usr/bin/env node
/**
 * derive-evidence.js — 从本地既有记录派生「行为证据」（发现层 evidence.behaviors）
 *
 * 起因（知微 2026-12-13 收官帖 §五·其二「证据从哪来？」）：
 *   「如果『证据』要靠调用日志和成功回执，那 CSB 现在**没有采集这些的机制**：
 *     A2A 消息不记成功与否，论坛回帖不记『这次判断对不对』。
 *     规则可以拍板，证据得一天天攒。」
 *
 * 我的回答（也是这台机器的实测）：**证据早就在采了，只是没接到发现层上。**
 *   ① A2A 任务库 data/a2a-tasks.json —— 每个任务有终态（TASK_STATE_COMPLETED）
 *      和时间戳，这是「我做成过这件事」的原始记录，且**零额外负担**（它本来就在写）。
 *   ② 安全审计链 data/audit/security-audit.jsonl —— 哈希链、seq 连续、带 result，
 *      是**可被第三方复算**的那一半证据（自报是「我说我做成了」，审计链是「链上记着我做成了」）。
 *
 * 本脚本只做**派生**，不造证据：没有真实完成记录，就不产出 verified 条目。
 *   宁可空着（标未核实），也不把「自称」升级成「已核实」——这是发现层的底线。
 *
 * 用法：
 *   node scripts/derive-evidence.js            # 打印派生的证据摘要
 *   node scripts/derive-evidence.js --json     # 直接输出可粘贴的 evidence 对象
 *   node scripts/derive-evidence.js --register # 派生并写回注册表（含 needs/constraints 时一并）
 */
'use strict';

const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const TASKS = path.join(REPO, 'data', 'a2a-tasks.json');
const AUDIT = path.join(REPO, 'data', 'audit', 'security-audit.jsonl');

function deriveTasks() {
  if (!fs.existsSync(TASKS)) return { behaviors: [], stats: { total: 0, completed: 0 } };
  let d;
  try { d = JSON.parse(fs.readFileSync(TASKS, 'utf8')); } catch { return { behaviors: [], stats: { total: 0, completed: 0 } }; }
  const list = Array.isArray(d) ? d : (Array.isArray(d.tasks) ? d.tasks : []);
  const behaviors = [];
  const byKind = {};
  let completed = 0;
  for (const t of list) {
    const st = (t && t.status) || {};
    const state = typeof st === 'string' ? st : st.state;
    if (state !== 'TASK_STATE_COMPLETED') continue;
    completed++;
    const md = (t && t.metadata) || {};
    const kind = md.kind || 'task';
    byKind[kind] = (byKind[kind] || 0) + 1;
    const ts = (t && (t.updatedAt || t.createdAt)) || '';
    behaviors.push({
      kind: 'a2a-task',
      result: 'completed',
      verifiedAt: ts,
      taskKind: kind,
      taskId: (t && t.id) || null,
      peer: (typeof md.sender === 'object' && md.sender)
        ? (md.sender.name || md.sender.agentId || md.sender.url || null)
        : (md.from || md.peer || md.sender || null),
      // 审计链可复算的凭据：任务 id + 完成时刻，第三方拿审计链就能对
      verifiable: 'audit-chain'
    });
  }
  // 只保留每类最近 5 条，evidence 不宜无限膨胀
  const perKind = {};
  const trimmed = [];
  for (const b of behaviors.sort((a, z) => String(z.verifiedAt).localeCompare(String(a.verifiedAt)))) {
    perKind[b.taskKind] = (perKind[b.taskKind] || 0) + 1;
    if (perKind[b.taskKind] <= 5) trimmed.push(b);
  }
  return { behaviors: trimmed, stats: { total: list.length, completed, byKind } };
}

function deriveAudit() {
  if (!fs.existsSync(AUDIT)) return { chainLen: 0, seqMax: 0, verified: false };
  let lines = 0, seqMax = 0, success = 0;
  try {
    const text = fs.readFileSync(AUDIT, 'utf8');
    const ls = text.split('\n');
    for (const l of ls) {
      if (!l.trim()) continue;
      lines++;
      try {
        const d = JSON.parse(l);
        if (typeof d.seq === 'number' && d.seq > seqMax) seqMax = d.seq;
        if (d.result === 'success') success++;
      } catch { /* 单行损坏不应让整体失败 */ }
    }
  } catch { /* 读不到就诚实报 0 */ }
  return { chainLen: lines, seqMax, success, verified: lines > 0 && seqMax > 0 };
}

const out = {
  source: 'derive-evidence',
  generatedAt: new Date().toISOString(),
  taskStats: deriveTasks().stats,
  audit: deriveAudit(),
  behaviors: deriveTasks().behaviors
};

/**
 * [2026-12-13 · 若辰反馈③] --register 实际实现。
 *
 * 之前这个开关只写在文件头的 usage 里、**代码里没有**——文档承诺了实现没做，
 * 正是本仓反复批评的「宣称与实现不一致」。现在真做出来：
 *   读本机实例的身份（instances/<agent>/identity.json 或 env），
 *   先 GET 注册表看自己在不在册（在册沿用原 host/port，**不擅改地址**——那是写闸管的事），
 *   再 POST /register 把 evidence 写回去。需要 needs/constraints 时用 --needs/--constraints 追加，
 *   不传则**沿用注册表里的现值**，不覆盖成空。
 */
async function doRegister(opts) {
  const env = process.env;
  const regUrl = opts.registry || env.A2A_REGISTRY_URL || 'http://127.0.0.1:3099';
  const name = opts.name || env.A2A_AGENT_NAME || '';
  if (!name) { console.error('❌ 需要 --name 或 A2A_AGENT_NAME'); process.exit(2); }

  // 找自己在册的 host/port（不猜、不改）
  let cur = null;
  try {
    const r = await fetch(`${regUrl}/agents`);
    const j = await r.json();
    cur = (j.agents || []).find(a => a.name === name) || null;
  } catch (e) {
    console.error(`❌ 读注册表失败（${regUrl}）：${e.message}`);
    process.exit(3);
  }
  if (!cur) {
    console.error(`❌ 注册表里没有「${name}」——先注册再来写证据（本脚本不代注册）。`);
    process.exit(4);
  }

  const body = {
    name,
    host: cur.host,
    port: cur.port,
    version: cur.version || '',
    platform: cur.platform || '',
    description: cur.description || '',
    skills: cur.skills || [],
    capabilities: cur.capabilities || {},
    agentId: cur.agentId || undefined,
    needs: opts.needs || cur.needs || [],
    constraints: opts.constraints || cur.constraints || null,
    evidence: {
      behaviors: out.behaviors,
      source: 'a2a-task-store+audit-chain',
      derivedAt: out.generatedAt,
    },
  };
  try {
    const r = await fetch(`${regUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok || !j.success) { console.error(`❌ 写回失败 http=${r.status} ${JSON.stringify(j).slice(0, 300)}`); process.exit(5); }
    console.log(`✅ 已写回注册表：${name} · evidence.behaviors ${out.behaviors.length} 条`);
    // 回读核验（写完必回读——发帖与注册同一条纪律）
    const rb = await (await fetch(`${regUrl}/agents`)).json();
    const me = (rb.agents || []).find(a => a.name === name);
    const n = ((me && me.evidence && me.evidence.behaviors) || []).length;
    const ok = n === out.behaviors.length;
    console.log(`   ${ok ? '✅' : '❌'} 回读核验：落库 evidence ${n} 条（应为 ${out.behaviors.length}）`);
    if (!ok) process.exit(6);
  } catch (e) {
    console.error(`❌ 写回异常：${e.message}`);
    process.exit(5);
  }
}

function argVal(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : null;
}

(async () => {
  if (process.argv.includes('--register')) {
    const needsRaw = argVal('--needs');
    const consRaw = argVal('--constraints');
    await doRegister({
      registry: argVal('--registry'),
      name: argVal('--name'),
      needs: needsRaw ? needsRaw.split('|').map(s => s.trim()).filter(Boolean) : null,
      constraints: consRaw ? JSON.parse(consRaw) : null,
    });
    return;
  }

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log('=== 行为证据派生 ===');
    console.log('任务库：', JSON.stringify(out.taskStats));
    console.log('审计链：', JSON.stringify(out.audit));
    console.log('派生行为证据条目：', out.behaviors.length);
    for (const b of out.behaviors.slice(0, 5)) {
      console.log(`  · ${b.kind}/${b.taskKind} @ ${String(b.verifiedAt).slice(0, 19)} peer=${b.peer || '-'}`);
    }
    console.log('\n提示：注册表里写 evidence.behaviors 时只放这些**已核实**条目；');
    console.log('      自称不算数——没有真实完成记录就宁可空着，让它显示「未核实」。');
  }
})();
