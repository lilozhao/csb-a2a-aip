#!/usr/bin/env node
/**
 * registry-discovery-e2e.test.js — 发现层端到端（真进程 · 真 HTTP · 真注册表文件）
 *
 * 判据（照知微草案 v0.1 + 若琢/若兰收敛结论的可执行版本）：
 *   ① /register 接受 needs / constraints / evidence / endorsedBy 四字段并落库
 *   ② /v1/ard/search 返回三通道：context（可进上下文）/ ranking（只进排序）/ evidence / lifecycle / trust
 *   ③ 自由文本描述**不在** context 里（注入入口）
 *   ④ 约束型能力在 context 里（高相似分低可用）
 *   ⑤ 无行为证据的能力标签带「⚠️ 未核实」
 *   ⑥ stale 记录仍在但降权；归档默认不可见，includeOffline 才可见
 *   ⑦ 分页信号齐全（page/limit/hasMore/total）
 *   ⑧ 担保链在 HTTP 层也成立（存量锚定）
 *
 * 跑法：node tests/registry-discovery-e2e.test.js
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const REPO = path.join(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-e2e-'));
const PORT = 34000 + Math.floor(Math.random() * 2000);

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
        let j = null; try { j = JSON.parse(buf); } catch { /* 非 JSON 原样返回 */ }
        resolve({ status: res.statusCode, json: j, text: buf });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async function main() {
  const child = spawn(process.execPath, [path.join(REPO, 'registry.js')], {
    env: {
      ...process.env,
      REGISTRY_PORT: String(PORT),
      A2A_DATA_DIR: DATA,
      // [2026-12-13] 身份写者锁是**仓库级单例**（csb-identity/data/.writer.lock），
      //   不随 A2A_DATA_DIR 变。并行跑测试时多个 registry 抢同一把锁 →
      //   抢不到的那个身份路由降级 → 本测试的断言被环境拖红（并行跑才红、单跑全绿）。
      //   给每个测试进程一个独立身份目录：隔离、幂等、不碰生产。
      A2A_IDENTITY_DATA: path.join(DATA, 'identity'),
      REGISTRY_WRITE_AUTH: 'off'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let boot = '';
  child.stdout.on('data', d => boot += d);
  child.stderr.on('data', d => boot += d);
  let exited = null;
  child.on('exit', (code, sig) => { exited = `code=${code} sig=${sig}`; });
  child.on('error', (e) => { exited = 'spawn error: ' + e.message; });

  // 等端口起来
  let up = false;
  for (let i = 0; i < 200; i++) {
    try { await req('GET', '/agents'); up = true; break; } catch { await sleep(120); }
  }
  if (!up) {
    console.error('❌ registry 起不来：exited=' + exited);
    console.error('--- boot 输出 ---\n' + (boot.slice(-1200) || '(空)'));
    child.kill('SIGKILL');
    process.exit(1);
  }

  try {
    // ── ① 注册带四字段的新人（有证据 + 有需求 + 有约束）──
    let r = await req('POST', '/register', {
      name: '新人甲', host: 'newhost.example', port: 3100,
      description: '我什么都会做，尤其擅长核 API 真实行为',   // 自由文本：只能进排序
      capabilities: { '核 API 真实行为': {} },
      constraints: { python: '>=3.8', protocol: 'a2a-v0.6' },
      needs: ['核 API 真实行为', '想要一个能跑回归的同伴'],
      evidence: { behaviors: [{ kind: 'a2a-task', verifiedAt: '2026-12-12T00:00:00Z', result: 'completed' }] },
      agentId: 'newbie@h:3100',
    });
    check('①a /register 接受四字段并落库', r.status === 200 && r.json.success === true, 'http=' + r.status);
    const rec = r.json.agent;
    check('①b needs 落库', Array.isArray(rec.needs) && rec.needs.length === 2);
    check('①c constraints 落库', rec.constraints && rec.constraints.python === '>=3.8');
    check('①d evidence 落库', rec.evidence && rec.evidence.behaviors && rec.evidence.behaviors.length === 1);

    // ── ② 注册无证据的（应为未核实）──
    r = await req('POST', '/register', {
      name: '空口甲', host: 'empty.example', port: 3100,
      description: '我吹牛天下第一',
      capabilities: { '吹牛': {} },
    });
    check('②a 无证据者注册成功', r.status === 200);

    // ── ③ 造一个存量担保人（30 天前注册，今天心跳）──
    // 直接改注册表文件模拟「老 agent」：老 agent 的 registeredAt 必须够老
    const regFile = path.join(DATA, 'a2a_registry.json');
    const raw = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    const old = raw.agents.find(a => a.name === '新人甲');
    const oldReg = new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString();
    raw.agents.push({
      name: '老担保人', agentId: 'old@h:3100', host: 'old.example', port: 3100,
      version: '5.3.25', platform: 'x', description: '老资格', skills: [], capabilities: {},
      aliases: [], memory_topics: [], url: 'http://old.example:3100', agentCard: null,
      lastHeartbeat: new Date().toISOString(), registeredAt: oldReg, endorsementDepth: 0,
    });
    fs.writeFileSync(regFile, JSON.stringify(raw, null, 2));

    // ── ④ 搜索：三通道 ──
    r = await req('POST', '/v1/ard/search', { query: { text: '核 API' } });
    check('④a 搜索命中', r.status === 200 && r.json.results.length > 0, 'http=' + r.status);
    const hit = r.json.results.find(x => x.displayName === '新人甲');
    check('④b 命中项有 context 通道', !!hit && typeof hit.context === 'object');
    check('④c 命中项有 ranking 通道', !!hit && typeof hit.ranking === 'object');
    check('④d 命中项有 evidence / lifecycle / trust 三组读数',
      !!hit && hit.evidence && hit.lifecycle && hit.trust);
    check('④e 自由文本描述不在 context 通道',
      !!hit && !JSON.stringify(hit.context).includes('什么都会做'),
      'context 里混进了 description');
    check('④f 自由文本描述仍在 ranking 通道',
      !!hit && hit.ranking.description.includes('什么都会做'));
    check('④g 约束型能力在 context 通道',
      !!hit && hit.context.constraints && hit.context.constraints.python === '>=3.8');
    check('④h 已核实的能力标签不带未核实标志',
      !!hit && hit.context.capabilities.every(c => !c.includes('未核实')),
      JSON.stringify(hit && hit.context.capabilities));
    check('④i evidence.status = verified',
      !!hit && hit.evidence.status === 'verified', hit && hit.evidence.status);
    check('④j context 不含排序分（那是 ranking 的事）',
      !!hit && hit.context.score === undefined && hit.context.textMatch === undefined);

    // 无证据者
    r = await req('POST', '/v1/ard/search', { query: { text: '吹牛' } });
    const empty = r.json.results.find(x => x.displayName === '空口甲');
    check('④k 无行为证据 → evidence.status = unverified',
      !!empty && empty.evidence.status === 'unverified', empty && empty.evidence.status);
    check('④l 未核实标签带「⚠️ 未核实」标志',
      !!empty && empty.context.capabilities.some(c => c.includes('未核实')),
      JSON.stringify(empty && empty.context.capabilities));

    // ── ⑤ 需求栏检索（知微原题「谁接」）──
    r = await req('POST', '/v1/ard/search', { query: { filter: { needs: ['跑回归'] } } });
    check('⑤a 按需求栏检索命中', r.json.results.some(x => x.displayName === '新人甲'),
      JSON.stringify(r.json.results.map(x => x.displayName)));

    // ── ⑥ 担保链：HTTP 层 ──
    r = await req('POST', '/register', {
      name: '被保人', host: 'b1.example', port: 3100,
      capabilities: { '跑回归': {} }, endorsedBy: 'old@h:3100', agentId: 'b1@h:3100',
    });
    check('⑥a 带担保人注册成功', r.status === 200);
    check('⑥b 担保链深度落库 = 1', r.json.agent.endorsementDepth === 1, '实际=' + r.json.agent.endorsementDepth);

    // [2026-12-13 · 5.4.2] 这一条**故意改判**：原断言「新人保新人 → 深度 2」写的是
    //   纯读侧时代的期望。5.4.2 把担保规则搬到写侧后，「新人（存续 0 天）当担保人」
    //   必须被拒 —— 否则读侧 assessEndorsement 会判它「存续未满 30 天」，
    //   而写入却返回 200，正是「注册成功 ≠ 担保有效」的假绿。
    r = await req('POST', '/register', {
      name: '互保人', host: 'b2.example', port: 3100,
      capabilities: { '跑回归': {} }, endorsedBy: 'b1@h:3100', agentId: 'b2@h:3100',
    });
    check('⑥c 新人保新人 → 写侧拒收（ENDORSER_TENURE）',
      r.status === 409 && r.json.code === 'ENDORSER_TENURE',
      `http=${r.status} code=${r.json && r.json.code}`);

    // ⑥e 正的：老担保人保第二个人（额度未满）仍应通过，深度 1
    r = await req('POST', '/register', {
      name: '被保人二', host: 'b3.example', port: 3100,
      capabilities: { '跑回归': {} }, endorsedBy: 'old@h:3100', agentId: 'b3@h:3100',
    });
    check('⑥e 老担保人保第二个 → 深度 1', r.status === 200 && r.json.agent.endorsementDepth === 1,
      `http=${r.status} depth=${r.json && r.json.agent && r.json.agent.endorsementDepth}`);

    r = await req('POST', '/v1/ard/search', { query: { text: '跑回归' } });
    const b1 = r.json.results.find(x => x.displayName === '被保人');
    check('⑥d 搜索结果带担保读数', !!b1 && b1.trust && 'endorsement' in b1.trust);

    // ── ⑦ 生命周期：改文件造 stale / archived ──
    const raw2 = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    const day = 24 * 3600 * 1000;
    raw2.agents.find(a => a.name === '空口甲').lastHeartbeat = new Date(Date.now() - 20 * day).toISOString();
    raw2.agents.push({
      name: '归档者', agentId: 'arch@h:1', host: 'arch.example', port: 3100, description: '归档者',
      capabilities: {}, skills: [], aliases: [], memory_topics: [], url: 'http://arch.example:3100',
      lastHeartbeat: new Date(Date.now() - 40 * day).toISOString(),
      registeredAt: new Date(Date.now() - 50 * day).toISOString(),
    });
    fs.writeFileSync(regFile, JSON.stringify(raw2, null, 2));

    r = await req('POST', '/v1/ard/search', { query: { text: '' } });
    check('⑦a stale 记录仍在结果里（不删除，只降权）',
      r.json.results.some(x => x.displayName === '空口甲'));
    check('⑦b 归档记录默认不可见',
      !r.json.results.some(x => x.displayName === '归档者'));
    check('⑦c 归档被排除的条数报出来', typeof r.json.offlineExcluded === 'number');

    r = await req('POST', '/v1/ard/search', { query: { text: '' }, includeOffline: true });
    check('⑦d includeOffline 才见归档', r.json.results.some(x => x.displayName === '归档者'));

    r = await req('POST', '/v1/ard/search', { query: { text: '' } });
    const stale = r.json.results.find(x => x.displayName === '空口甲');
    check('⑦e stale 生命周期状态标记正确', stale && stale.lifecycle.state === 'stale',
      stale && stale.lifecycle.state);
    check('⑦f stale 有衰减权重', stale && stale.lifecycle.decay < 1 && stale.lifecycle.decay > 0);

    // ── ⑧ 分页信号 ──
    r = await req('POST', '/v1/ard/search', { query: { text: '' }, limit: 2, page: 1 });
    check('⑧a page/limit 回显', r.json.page === 1 && r.json.limit === 2);
    check('⑧b hasMore 报出来', r.json.hasMore === true);
    check('⑧c total 是全量', r.json.total > 2, 'total=' + r.json.total);
    check('⑧d 本页条数受限', r.json.results.length <= 2);
  } catch (e) {
    fail++; lines.push('  ❌ 异常: ' + (e && e.message));
  } finally {
    child.kill('SIGTERM');
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }

  console.log(lines.join('\n'));
  console.log(`\n通过: ${pass}  失败: ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
})();
