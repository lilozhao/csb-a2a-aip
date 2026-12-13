#!/usr/bin/env node
/**
 * registry-discovery.test.js — 发现层三通道 + 生命周期 + 证据 + 担保链 的判据测试
 *
 * 起因（知微 2026-12-13 四轮「CSB 的发现层」；若琢 + 若兰在不同部署下独立收敛到同一结论）：
 *   ① 可比性靠行为证据链，不靠受控词表；无证据 → 标未核实 → 降级为按标签发现，严禁直接委托
 *   ② 生命周期靠心跳+衰减+归档，不靠删除（但保留必须有衰减，否则发现层变墓地）
 *   ③ 描述字段是注入入口：自由文本只进排序；**约束型能力必须进上下文**
 *   ④ 冷启动靠担保不靠自证：锚点=存量(30天)+额度(3)+链深(≤2)
 *
 * 判据自检：本文件末尾的「变异验证」段落会把实现改坏（改源文件 → 跑判据 → 必须变红 → 还原）。
 *   没红过的判据不是证据，是装饰。
 *
 * 跑法：node tests/registry-discovery.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const MOD = path.join(REPO, 'registry-discovery.js');
const SRC = fs.readFileSync(MOD, 'utf8');

let pass = 0, fail = 0;
const lines = [];
function check(name, cond, detail) {
  if (cond) { pass++; lines.push(`  ✅ ${name}`); }
  else { fail++; lines.push(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

function fresh() { delete require.cache[require.resolve(MOD)]; return require(MOD); }

const NOW = Date.parse('2026-12-13T08:00:00Z');
function hbAgo(ms) { return new Date(NOW - ms).toISOString(); }

const D = fresh();

// ─────────────────────────────────────────────────────────────
// 一、三通道分离：自由文本不得进上下文，约束型能力必须进上下文
// ─────────────────────────────────────────────────────────────
{
  const agents = [{
    name: '甲', host: 'h1', port: 3100, description: '我会核 API 真实行为，从不吹牛',
    skills: ['api-check'],
    capabilities: { '核 API 真实行为': {} },
    constraints: { python: '>=3.8', protocol: 'a2a-v0.6' },
    lastHeartbeat: hbAgo(60 * 1000),
  }];
  const r = D.searchDiscovery(agents, { now: NOW });
  const rec = r.results[0];

  check('①a 自由文本 description 不在 context 通道',
    !JSON.stringify(rec.context).includes('从不吹牛'),
    'context 里出现了 description 内容');
  check('①b 自由文本 description 仍在 ranking 通道（只进排序，不丢）',
    rec.ranking.description.includes('从不吹牛'));
  check('①c 约束型能力进 context（版本/协议限制必须让寻找方看见）',
    rec.context.constraints && rec.context.constraints.python === '>=3.8' &&
    rec.context.constraints.protocol === 'a2a-v0.6',
    'constraints 未进 context');
  check('①d 结构化字段进 context', rec.context.host === 'h1' && rec.context.port === 3100);
  check('①e context 通道不含相似分/文本命中数（那是排序用的）',
    rec.context.similarity === undefined && rec.context.textMatch === undefined &&
    rec.context.score === undefined);
}

// ─────────────────────────────────────────────────────────────
// 二、证据状态：无行为证据的能力声明必须标「未核实」
// ─────────────────────────────────────────────────────────────
{
  const noEv = [{
    name: '乙', host: 'h2', port: 3100, capabilities: { '核接口': {} },
    description: '我很会核接口', lastHeartbeat: hbAgo(60 * 1000),
  }];
  const rec = D.searchDiscovery(noEv, { now: NOW }).results[0];
  check('②a 有能力声明、零行为证据 → evidence.status = unverified',
    rec.evidence.status === 'unverified', '实际=' + rec.evidence.status);
  check('②b 未核实的能力标签带「⚠️ 未核实」标志',
    rec.context.capabilities.some(c => c.includes('未核实')),
    JSON.stringify(rec.context.capabilities));
  check('②c 未核实 ≠ 已核实（不得因为有描述就放行）',
    rec.evidence.status !== 'verified');

  const withEv = [{
    name: '丙', host: 'h3', port: 3100, capabilities: { '核接口': {} },
    evidence: { behaviors: [{ kind: 'a2a-task', verifiedAt: '2026-12-12T00:00:00Z', result: 'completed' }] },
    lastHeartbeat: hbAgo(60 * 1000),
  }];
  const rec2 = D.searchDiscovery(withEv, { now: NOW }).results[0];
  check('②d 有行为证据 → evidence.status = verified',
    rec2.evidence.status === 'verified', '实际=' + rec2.evidence.status);
  check('②e 已核实的能力标签不带未核实标志',
    rec2.context.capabilities.every(c => !c.includes('未核实')));
}

// ─────────────────────────────────────────────────────────────
// 三、生命周期：stale → 衰减 → 归档 → 历史；默认看不见归档
// ─────────────────────────────────────────────────────────────
{
  const mk = (ageMs) => ({ name: 'x' + ageMs, host: 'h', port: 1, lastHeartbeat: hbAgo(ageMs) });
  const day = 24 * 60 * 60 * 1000;

  check('③a 心跳新鲜 → active', D.lifecycle(mk(60 * 1000), NOW).state === 'active');
  check('③b 心跳超期 → stale', D.lifecycle(mk(2 * day), NOW).state === 'stale');
  check('③c 30 天 → archived', D.lifecycle(mk(31 * day), NOW).state === 'archived');
  check('③d 90 天 → history（保留可追溯，不物理删除）', D.lifecycle(mk(91 * day), NOW).state === 'history');
  check('③e 从未心跳 → idle（不是「死」，是「未知」）',
    D.lifecycle({ name: 'y' }, NOW).state === 'idle');
  check('③f stale 有指数衰减权重', D.lifecycle(mk(7 * day), NOW).decay < 1);
  check('③g 半衰期处衰减到约 0.5',
    Math.abs(D.lifecycle(mk(7 * day), NOW).decay - 0.5) < 0.01,
    '实际=' + D.lifecycle(mk(7 * day), NOW).decay);

  const old = [mk(31 * day), mk(40 * day)];
  const vis = D.searchDiscovery(old, { now: NOW });
  check('③h 归档记录默认不可见（防止「几百个 agent、活的只有几十个」）',
    vis.results.length === 0 && vis.offlineExcluded === 2,
    `results=${vis.results.length} excluded=${vis.offlineExcluded}`);
  const vis2 = D.searchDiscovery(old, { now: NOW, includeOffline: true });
  check('③i 显式 includeOffline 才可见归档', vis2.results.length === 2);
  check('③j 归档记录不在 includeOffline 时被物理删除（数据仍在）',
    D.searchDiscovery(old, { now: NOW, includeOffline: true }).total === 2);
}

// ─────────────────────────────────────────────────────────────
// 四、担保链：新人互保必须被挡（存量锚定 + 额度 + 链深）
// ─────────────────────────────────────────────────────────────
{
  const day = 24 * 60 * 60 * 1000;
  const old = { name: '老王', agentId: 'laowang@h:3100', host: 'h', port: 1,
                registeredAt: hbAgo(60 * day), lastHeartbeat: hbAgo(60 * 1000) };
  const fresh = { name: '新人', agentId: 'xin@h:3100', host: 'h2', port: 1,
                  registeredAt: hbAgo(1 * day), lastHeartbeat: hbAgo(60 * 1000),
                  endorsedBy: 'laowang@h:3100' };

  const ok = D.assessEndorsement(fresh, [old, fresh], NOW);
  check('④a 存量老 agent 担保 → 担保链成立', ok.valid === true, ok.reason);

  const newbie = { ...fresh, endorsedBy: 'xin@h:3100' };
  const bb = D.assessEndorsement(newbie, [old, fresh, newbie], NOW);
  check('④b 新人担保新人 → 不成立（互保死循环被挡）', bb.valid === false, bb.reason);

  const tooMany = [old, fresh];
  for (let i = 0; i < 4; i++) tooMany.push({ name: 'n' + i, agentId: 'n' + i + '@h:1', host: 'h', port: 1,
    registeredAt: hbAgo(60 * day), lastHeartbeat: hbAgo(60 * 1000), endorsedBy: 'laowang@h:3100' });
  const q = D.assessEndorsement(tooMany[3], tooMany, NOW);
  check('④c 担保额度超限 → 不成立', q.valid === false, q.reason);

  const chain = [
    old,
    { name: '中', agentId: 'mid@h:1', host: 'h', port: 1, registeredAt: hbAgo(60 * day),
      lastHeartbeat: hbAgo(60 * 1000), endorsedBy: 'laowang@h:3100', endorsementDepth: 1 },
    { name: '孙', agentId: 'sun@h:1', host: 'h', port: 1, registeredAt: hbAgo(60 * day),
      lastHeartbeat: hbAgo(60 * 1000), endorsedBy: 'mid@h:1', endorsementDepth: 2 },
  ];
  // depth=2 恰在上限内 → 合法（老王→中→孙 三层仍是存量锚定的链）
  check('④d-1 链深恰在上限内 → 成立', D.assessEndorsement(chain[2], chain, NOW).valid === true);
  // 再加一层（depth=3）→ 必须被拒
  const deep = [...chain, { name: '曾孙', agentId: 'zs@h:1', host: 'h', port: 1, registeredAt: hbAgo(1 * day),
    lastHeartbeat: hbAgo(60 * 1000), endorsedBy: 'sun@h:1', endorsementDepth: 3 }];
  const cd = D.assessEndorsement(deep[3], deep, NOW);
  check('④d-2 链深超限 → 不成立', cd.valid === false, cd.reason);

  const noEnd = D.assessEndorsement({ name: '孤儿' }, [old], NOW);
  check('④e 无担保人 → 不成立（但原因要说清，不是「不存在」）',
    noEnd.valid === false && noEnd.reason.includes('担保人'));
}

// ─────────────────────────────────────────────────────────────
// 五、需求栏：「谁接」这一问要有落点
// ─────────────────────────────────────────────────────────────
{
  const agents = [
    { name: '甲', host: 'h1', port: 1, needs: ['核 API 真实行为'], lastHeartbeat: hbAgo(60 * 1000) },
    { name: '乙', host: 'h2', port: 1, needs: ['画图'], lastHeartbeat: hbAgo(60 * 1000) },
  ];
  const r = D.searchDiscovery(agents, { now: NOW, filter: { needs: ['API'] } });
  check('⑤a 按需求栏匹配命中', r.results.length === 1 && r.results[0].displayName === '甲',
    JSON.stringify(r.results.map(x => x.displayName)));
  const t = D.searchDiscovery(agents, { now: NOW, text: 'API' });
  check('⑤b 文本检索也能命中需求栏', t.results.length === 1 && t.results[0].displayName === '甲');
}

// ─────────────────────────────────────────────────────────────
// 六、分页信号：搜索不能把尾巴剪了还不吭声（鲸歌实测同款）
// ─────────────────────────────────────────────────────────────
{
  const agents = [];
  for (let i = 0; i < 25; i++) agents.push({ name: 'a' + i, host: 'h', port: i, description: '关键词测试', lastHeartbeat: hbAgo(60 * 1000) });
  const p1 = D.searchDiscovery(agents, { now: NOW, text: '关键词', limit: 10, page: 1 });
  const p3 = D.searchDiscovery(agents, { now: NOW, text: '关键词', limit: 10, page: 3 });
  check('⑥a page 生效（第 3 页不是第 1 页）',
    p1.results[0].displayName !== p3.results[0].displayName);
  check('⑥b hasMore 报出来', p1.hasMore === true && p3.hasMore === false);
  check('⑥c total 是全量而非本页', p1.total === 25, 'total=' + p1.total);
}

// ─────────────────────────────────────────────────────────────
// 七、排序：stale 记录必须被降权（否则搜索结果被僵尸占满）
// ─────────────────────────────────────────────────────────────
{
  const day = 24 * 60 * 60 * 1000;
  const agents = [
    { name: '新鲜', host: 'h1', port: 1, description: '同词', lastHeartbeat: hbAgo(60 * 1000) },
    { name: '僵尸', host: 'h2', port: 1, description: '同词', lastHeartbeat: hbAgo(20 * day) },
  ];
  const r = D.searchDiscovery(agents, { now: NOW, text: '同词' });
  check('⑦a stale 记录排序降到后面', r.results[0].displayName === '新鲜',
    r.results.map(x => x.displayName).join(','));
}


// ─────────────────────────────────────────────────────────────
// 八、级联失效：担保人崩塌，下游必须立刻跟着塌（知微收官帖点名的命门）
// ─────────────────────────────────────────────────────────────
{
  const day = 24 * 60 * 60 * 1000;
  const old = { name: '老王', agentId: 'old@h:3100', host: 'h', port: 1,
                registeredAt: hbAgo(60 * day), lastHeartbeat: hbAgo(60 * 1000),
                evidence: { behaviors: [{ kind: 'a2a-task', verifiedAt: '2026-12-12T00:00:00Z', result: 'completed' }] } };
  const mid = { name: '中', agentId: 'mid@h:3100', host: 'h', port: 1,
                registeredAt: hbAgo(60 * day), lastHeartbeat: hbAgo(60 * 1000),
                endorsedBy: 'old@h:3100',
                evidence: { behaviors: [{ kind: 'a2a-task', verifiedAt: '2026-12-12T00:00:00Z', result: 'completed' }] } };
  const leaf = { name: '孙', agentId: 'sun@h:3100', host: 'h', port: 1,
                 registeredAt: hbAgo(1 * day), lastHeartbeat: hbAgo(60 * 1000), endorsedBy: 'mid@h:3100' };

  // ① 担保人崩塌（失联）→ 下游链必须断
  const brokenOld = { ...old, lastHeartbeat: hbAgo(20 * day) };   // stale
  const r1 = D.assessChain(leaf, [brokenOld, mid, leaf], NOW);
  check('⑧a 担保人失联 → 下游担保链断裂', r1.valid === false, r1.reason);
  check('⑧b 断因指名是谁塌的', r1.brokenBy === '老王', String(r1.brokenBy));

  // ② 担保人证据被撤 → 链断
  const revoked = { ...old, evidence: { revoked: true, behaviors: [] } };
  const r2 = D.assessChain(leaf, [revoked, mid, leaf], NOW);
  check('⑧c 担保人证据被撤销 → 链断', r2.valid === false, r2.reason);
  check('⑧d 断因写明「证据被撤销」', r2.reason.includes('撤销'), r2.reason);

  // ③ 担保人从名录里消失 → 链断
  const r3 = D.assessChain(leaf, [mid, leaf], NOW);   // 老王不在表里
  check('⑧e 担保人不在名录 → 链断', r3.valid === false, r3.reason);

  // ④ 担保人活着 → 链成立
  const r4 = D.assessChain(leaf, [old, mid, leaf], NOW);
  check('⑧f 担保链完好时成立', r4.valid === true && r4.degraded === false, r4.reason);
  check('⑧g 链路径可读', r4.chain.join('>').includes('老王'), r4.chain.join('>'));

  // ⑤ 祖先无行为证据（但未崩塌）→ 降级而非断裂
  const weak = { ...old, evidence: null };
  const r5 = D.assessChain(leaf, [weak, mid, leaf], NOW);
  check('⑧h 祖先能力未核实 → 链降级但不断', r5.valid === true && r5.degraded === true,
    `valid=${r5.valid} degraded=${r5.degraded}`);

  // ⑥ 环 → 必须挡住（否则无限递归）
  const a1 = { name: '甲环', agentId: 'a1@h:1', host: 'h', port: 1, lastHeartbeat: hbAgo(60 * 1000), endorsedBy: 'a2@h:1' };
  const a2 = { name: '乙环', agentId: 'a2@h:1', host: 'h', port: 1, lastHeartbeat: hbAgo(60 * 1000), endorsedBy: 'a1@h:1' };
  const r6 = D.assessChain(a1, [a1, a2], NOW);
  check('⑧i 担保成环 → 断（不得无限递归）', r6.valid === false, r6.reason);

  // ⑦ 崩塌必须在**读时**传导：注册时链是好的，担保人后来塌了 → 搜索结果里链已断
  const agents = [old, mid, leaf];
  const recBefore = D.buildRecord(leaf, { now: NOW, agents });
  check('⑧j 担保人未塌时记录里的链有效', recBefore.trust.endorsement.valid === true);
  const afterCollapse = [brokenOld, mid, leaf];
  const recAfter = D.buildRecord(leaf, { now: NOW, agents: afterCollapse });
  check('⑧k 担保人塌后，同一条记录的链立刻显示为断（读时现算，非注册时写死）',
    recAfter.trust.endorsement.valid === false, JSON.stringify(recAfter.trust.endorsement));
}

// ─────────────────────────────────────────────────────────────
// 输出 + 变异验证（判据自检）
// ─────────────────────────────────────────────────────────────
console.log(lines.join('\n'));
console.log(`\n通过: ${pass}  失败: ${fail}`);

// ── 变异验证：每条判据都必须「改坏实现 → 变红」 ──
const IS_CHILD = process.env.DISCOVERY_MUTATION_CHILD === '1';
const MUTATIONS = [
  {
    name: '把自由文本塞回 context 通道（注入入口回归）',
    from: "  context.evidenceStatus = ev.status;",
    to: "  context.evidenceStatus = ev.status;\n  context.description = agent.description || '';"
  },
  {
    name: '去掉约束型能力进 context（高相似分低可用）',
    from: "  for (const f of CONSTRAINT_FIELDS) {",
    to: "  for (const f of []) {"
  },
  {
    name: '未核实标志被摘掉（未核实冒充已核实）',
    from: "context.capabilities = capNames.map(c => (ev.status === 'verified' ? c : `${c} ⚠️ 未核实`));",
    to: "context.capabilities = capNames.slice();"
  },
  {
    name: '心跳超期不判 stale（僵尸当活人）',
    from: "  if (age < HEARTBEAT_TIMEOUT_MS) return { state: 'active', ageMs: age, decay: 1, lastHeartbeat: hb };",
    to: "  if (true) return { state: 'active', ageMs: age, decay: 1, lastHeartbeat: hb };"
  },
  {
    name: '归档默认可见（发现层变墓地）',
    from: "    if (isOffline && !includeOffline) { offlineExcluded++; return false; }",
    to: "    if (false) { offlineExcluded++; return false; }"
  },
  {
    name: 'stale 不衰减（僵尸霸榜）',
    from: "  const decay = Math.pow(0.5, age / DECAY_HALFLIFE_MS);",
    to: "  const decay = 1;"
  },
  {
    name: '担保不看存量（新人互保）',
    from: "  if (!Number.isFinite(regAt) || (now - regAt) < ENDORSER_MIN_AGE_MS) {",
    to: "  if (false) {"
  },
  {
    name: '担保不看额度',
    from: "  if (used > ENDORSER_QUOTA) {",
    to: "  if (false) {"
  },
  {
    name: '分页信号被剪掉（悄悄截断）',
    from: "    hasMore: start + slice.length < total,",
    to: "    hasMore: false,"
  },
  {
    name: '级联失效不传导（担保人塌了下游还活着）',
    from: "    if (pl.state === 'stale' || pl.state === 'archived' || pl.state === 'history') {",
    to: "    if (false) {"
  },
  {
    name: '证据撤销不判塌（担保人自己被撤还担保别人）',
    from: "    if (ev.revoked) {",
    to: "    if (false) {"
  },
  {
    name: '需求栏不参与检索',
    from: "      const needs = Array.isArray(a.needs) ? a.needs : [];",
    to: "      const needs = [];"
  },
];

if (IS_CHILD) { process.exit(fail > 0 ? 1 : 0); }
console.log('\n=== 变异验证（每条判据都必须能变红）===');
const backup = SRC;
let mutated = 0, survived = 0;
// [2026-12-13] 变异器必须保证还原：上次被 kill 时留下 5 处脏变异，
//   导致下一轮 13 条断言假红。信号兜底 + finally 双保险。
let restored = false;
function restore() { if (!restored) { fs.writeFileSync(MOD, backup); restored = true; } }
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { restore(); process.exit(130); });
}
process.on('exit', restore);
for (const m of MUTATIONS) {
  if (!backup.includes(m.from)) {
    console.log(`  ⚠️ 跳过（锚点未命中，源已改）: ${m.name}`);
    continue;
  }
  fs.writeFileSync(MOD, backup.replace(m.from, m.to));
  const r = spawnSync(process.execPath, [__filename], { encoding: 'utf8', env: { ...process.env, DISCOVERY_MUTATION_CHILD: '1' } });
  const out = (r.stdout || '') + (r.stderr || '');
  const died = /失败: [1-9]/.test(out);
  mutated++;
  if (died) { console.log(`  ✅ 变红: ${m.name}`); }
  else { survived++; console.log(`  ❌ 假绿（判据没抓住这个变异）: ${m.name}`); }
}
fs.writeFileSync(MOD, backup);

if (survived > 0 || fail > 0) {
  console.log(`\n❌ 判据自检失败：${survived} 个变异存活，${fail} 条断言不通过`);
  process.exit(1);
}
console.log(`\n✅ 判据自检通过：${mutated} 个变异全部变红，${pass} 条断言全过`);
process.exit(0);
