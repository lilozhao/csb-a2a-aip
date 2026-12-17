#!/usr/bin/env node
/**
 * tests/registry-endorsement.test.js — 担保的**写侧**判据
 *
 * 起因（2026-12-13 · 若兰复现 5.4.1）：
 *   担保规则（存续 ≥30 天 / 额度 ≤3 / 链深 ≤2 / 成环）全写在**读侧**
 *   registry-discovery.js 的 assessEndorsement / assessChain 里；
 *   但 `POST /register` 收 `endorsedBy` 时**一个字段都不验**：
 *
 *     POST /register {"name":"冒名者","endorsedBy":"随便谁"}  →  200 success
 *
 *   于是「担保链成立」是个 **200 的假绿**。这类「判据只在读数侧、不在写入侧」
 *   是本仓反复踩的同一个坑（P1：拒绝要计分，不许静默丢弃）。
 *
 * 另一条同源缺陷：存续锚读 `registeredAt`，而它会在「归档后复活」时被重置，
 *   老 agent 掉线一阵回来，存续归零 → 担保资格凭空消失。本文件一并断言。
 *
 * 判据（每条都对应一个会出错的实现选择）：
 *   ① 自保 → 409 ENDORSER_SELF
 *   ② 担保人不在册 → 409 ENDORSER_NOT_FOUND
 *   ③ 担保人已归档 → 409 ENDORSER_NOT_FOUND（inArchive=true）
 *   ④ 担保人存续 <30 天 → 409 ENDORSER_TENURE
 *   ⑤ 额度已满 3 个 → 409 ENDORSER_QUOTA（**第 4 个必须被拒**，旧实现放行）
 *   ⑥ 互保成环 → 409 ENDORSER_CYCLE
 *   ⑦ 正当担保 → 200 + endorsementDepth=1 + 读侧 assessChain 成立
 *   ⑧ 每次拒绝都落 registry-reject.jsonl 一行（拒绝要计分）
 *   ⑨ 归档复活后 firstSeenAt 保留（存续不重置），registeredAt 可更新
 *   ⑩ 不传 endorsedBy 时沿用原值，不因「没传」把担保弄丢
 *
 * 跑法：node tests/registry-endorsement.test.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const REPO = path.join(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 're-'));
const PORT = 38000 + Math.floor(Math.random() * 1500);
const REG = path.join(DATA, 'a2a_registry.json');
const REJECT_LOG = path.join(DATA, 'reject.jsonl');

let pass = 0, fail = 0;
const lines = [];
function check(name, cond, detail) {
  if (cond) { pass++; lines.push(`  ✅ ${name}`); }
  else { fail++; lines.push(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: p, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let buf = '';
      res.on('data', d => buf += d);
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(buf); } catch { /* 非 JSON 原样返回 */ }
        resolve({ status: res.statusCode, body: j, raw: buf });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
// ⑨b 时钟炸弹拆除（2026-12-17 · 若琢）：种子与断言必须引用**同一个**冻结值。
// 原写法两处各调 daysAgo(200)，差值=测试自身耗时——并发负载下 >5s 容差必炸（单跑侥幸过）。
const ARCHIVE_FIRST_SEEN = daysAgo(200);
const now = () => new Date().toISOString();

function agent(name, extra = {}) {
  return {
    name, agentId: `${name}@test:3100`, host: '127.0.0.1', port: 3100,
    version: '5.4.1', platform: 'test', description: name,
    skills: [], capabilities: {}, aliases: [], memory_topics: [],
    lastHeartbeat: now(), registeredAt: daysAgo(60),
    ...extra,
  };
}

// 种子：老担保人（100 天）、新 agent（2 天）、额度已满的担保人、互保对
const SEED = {
  agents: [
    // 老张：存续够 + **有已核实证据**（担保人自己得先被证实，否则链在但降级）
    agent('老张', {
      registeredAt: daysAgo(100), firstSeenAt: daysAgo(100),
      evidence: { behaviors: [{ kind: 'a2a-task', result: 'completed', verifiedAt: daysAgo(3), taskId: 'task_seed_1' }] },
    }),
    agent('新手', { registeredAt: daysAgo(2) }),                       // 存续不足
    agent('满额', { registeredAt: daysAgo(100), firstSeenAt: daysAgo(100) }),
    // 老李：存续够、额度空，但**没有已核实证据** → 写侧该放行，读侧该降级
    agent('老李', { registeredAt: daysAgo(100), firstSeenAt: daysAgo(100) }),
    agent('保甲', { registeredAt: daysAgo(40), endorsedBy: '满额' }),
    agent('保乙', { registeredAt: daysAgo(40), endorsedBy: '满额' }),
    agent('保丙', { registeredAt: daysAgo(40), endorsedBy: '满额' }),
    agent('环A', { registeredAt: daysAgo(40), endorsedBy: '环B' }),
    agent('环B', { registeredAt: daysAgo(40), endorsedBy: '环A' }),
    agent('归档者', { registeredAt: daysAgo(200), firstSeenAt: daysAgo(200) }),
  ],
  archive: [
    { ...agent('归档者', { firstSeenAt: ARCHIVE_FIRST_SEEN }), archivedAt: now(), staleSince: now(), lastHeartbeat: daysAgo(1) },
  ],
  thesaurus: {}, topic_freq: {}, updatedAt: now(),
};
// 从在线表里移除「归档者」（模拟一次清理后）
SEED.agents = SEED.agents.filter(a => a.name !== '归档者');

let child;
function start() {
  child = spawn(process.execPath, ['registry.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      A2A_DATA_DIR: DATA,
      REGISTRY_PORT: String(PORT),
      A2A_IDENTITY_DATA: path.join(DATA, 'identity'),
      REGISTRY_WRITE_AUTH: 'shadow',
      REGISTRY_REJECT_LOG: REJECT_LOG,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
}

async function waitUp() {
  for (let i = 0; i < 200; i++) { /* 24s 窗口：慢盘/负载下冷启动可超 10s（2026-12-17 若琢可移植性修） */
    try { const r = await req('GET', '/health'); if (r.status === 200) return true; } catch { /* 还没起 */ }
    await sleep(120);
  }
  return false;
}

(async () => {
  fs.writeFileSync(REG, JSON.stringify(SEED, null, 2));
  start();
  if (!await waitUp()) { console.error('注册表没起来'); process.exit(1); }

  // ① 自保
  let r = await req('POST', '/register', { name: '老张', host: '127.0.0.1', port: 3100, endorsedBy: '老张' });
  check('① 自保被拒（ENDORSER_SELF）', r.status === 409 && r.body && r.body.code === 'ENDORSER_SELF', JSON.stringify(r.body));

  // ② 不在册
  r = await req('POST', '/register', { name: '新人甲', host: '127.0.0.1', port: 3100, endorsedBy: '查无此人' });
  check('② 担保人不在册被拒（ENDORSER_NOT_FOUND）', r.status === 409 && r.body.code === 'ENDORSER_NOT_FOUND', JSON.stringify(r.body));

  // ③ 已归档
  r = await req('POST', '/register', { name: '新人乙', host: '127.0.0.1', port: 3100, endorsedBy: '归档者' });
  check('③ 担保人已归档被拒，且指名 inArchive', r.status === 409 && r.body.code === 'ENDORSER_NOT_FOUND'
    && r.body.detail && r.body.detail.inArchive === true, JSON.stringify(r.body));

  // ④ 存续不足
  r = await req('POST', '/register', { name: '新人丙', host: '127.0.0.1', port: 3100, endorsedBy: '新手' });
  check('④ 担保人存续 <30 天被拒（ENDORSER_TENURE）', r.status === 409 && r.body.code === 'ENDORSER_TENURE', JSON.stringify(r.body));

  // ⑤ 额度满（已保 3 个，第 4 个必须拒）
  r = await req('POST', '/register', { name: '新人丁', host: '127.0.0.1', port: 3100, endorsedBy: '满额' });
  check('⑤ 额度满 3 后第 4 个被拒（ENDORSER_QUOTA）', r.status === 409 && r.body.code === 'ENDORSER_QUOTA',
    `旧实现 used>3 会放行；实际 ${JSON.stringify(r.body)}`);

  // ⑥ 互保成环
  r = await req('POST', '/register', { name: '环A', host: '127.0.0.1', port: 3100, endorsedBy: '环B' });
  check('⑥ 互保成环被拒（ENDORSER_CYCLE）', r.status === 409 && r.body.code === 'ENDORSER_CYCLE', JSON.stringify(r.body));

  // ⑦ 正当担保
  r = await req('POST', '/register', { name: '正当新人', host: '127.0.0.1', port: 3100, endorsedBy: '老张' });
  check('⑦a 正当担保写入成功', r.status === 200 && r.body.success === true && r.body.agent.endorsedBy === '老张', JSON.stringify(r.body && r.body.code));
  check('⑦b endorsementDepth = 1', r.body && r.body.agent && r.body.agent.endorsementDepth === 1, String(r.body && r.body.agent && r.body.agent.endorsementDepth));

  const s = await req('POST', '/v1/ard/search', { query: { text: '正当新人' } });
  const rec = (s.body.results || [])[0];
  check('⑦c 读侧 assessChain 成立（valid 且非 degraded）',
    !!rec && rec.trust.endorsement.valid === true && rec.trust.endorsement.degraded === false,
    JSON.stringify(rec && rec.trust));
  check('⑦d 链指名担保人', !!rec && (rec.trust.endorsement.chain || []).includes('老张'), JSON.stringify(rec && rec.trust.endorsement.chain));

  // ⑦e 反向断言：担保人自己没证据 → 写侧放行、读侧降级（两段各管一段，别混为一谈）
  r = await req('POST', '/register', { name: '打折新人', host: '127.0.0.1', port: 3100, endorsedBy: '老李' });
  check('⑦e 无证据担保人：写侧放行（存续/额度都合规）', r.status === 200, `http=${r.status} ${r.body && r.body.code}`);
  const s2 = await req('POST', '/v1/ard/search', { query: { text: '打折新人' } });
  const rec2 = (s2.body.results || [])[0];
  check('⑦f 读侧立刻判 degraded（链在，可信度打折）',
    !!rec2 && rec2.trust.endorsement.valid === true && rec2.trust.endorsement.degraded === true,
    JSON.stringify(rec2 && rec2.trust));

  // ⑧ 拒绝已计分
  let rejectLines = [];
  try { rejectLines = fs.readFileSync(REJECT_LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { /* 无文件 */ }
  const codes = rejectLines.map(x => x.code);
  check('⑧ 六类拒绝全部落账（ENDORSER_* 至少 6 行）',
    rejectLines.length >= 6 && ['ENDORSER_SELF', 'ENDORSER_NOT_FOUND', 'ENDORSER_TENURE', 'ENDORSER_QUOTA', 'ENDORSER_CYCLE']
      .every(c => codes.includes(c)), JSON.stringify(codes));

  // ⑨ 归档复活：firstSeenAt 保留、registeredAt 更新
  r = await req('POST', '/register', { name: '归档者', host: '127.0.0.1', port: 3100, version: '5.4.1', description: '回来了' });
  const disk = JSON.parse(fs.readFileSync(REG, 'utf8'));
  const revived = (disk.agents || []).find(a => a.name === '归档者');
  check('⑨a 复活后回到在线表', !!revived, JSON.stringify((disk.agents || []).map(a => a.name)));
  check('⑨b firstSeenAt 保留原值（存续不重置）',
    !!revived && Math.abs(new Date(revived.firstSeenAt).getTime() - new Date(ARCHIVE_FIRST_SEEN).getTime()) < 5000,
    revived && revived.firstSeenAt);
  check('⑨c 归档表里已移除', !(disk.archive || []).some(a => a && a.name === '归档者'), JSON.stringify((disk.archive || []).map(a => a.name)));

  // ⑩ 不传 endorsedBy 沿用原值
  r = await req('POST', '/register', { name: '正当新人', host: '127.0.0.1', port: 3100, description: '重注册一次' });
  check('⑩ 重注册不传 endorsedBy 时担保不丢', r.status === 200 && r.body.agent.endorsedBy === '老张', JSON.stringify(r.body && r.body.agent && r.body.agent.endorsedBy));

  child.kill('SIGTERM');
  await sleep(300);

  console.log('\n=== 担保写侧判据 ===');
  console.log(lines.join('\n'));
  console.log(`\n通过: ${pass} · 失败: ${fail}`);
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常:', e);
  try { child && child.kill('SIGTERM'); } catch { /* ignore */ }
  process.exit(1);
});
