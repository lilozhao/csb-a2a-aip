#!/usr/bin/env node
/**
 * tests/registry-persistence.test.js — 持久层判据：清理是降档，不是物理删除
 *
 * 起因（若辰 2026-12-13 反馈②，她给出完整复现时序）：
 *   registry-discovery.js 的 lifecycle 是纯函数、写得干净，但**持久层没跟着改**：
 *     registry.agents = registry.agents.filter(...)   ← 4 处端点都调，且立刻落盘
 *   于是：
 *     1) search includeOffline=true → total 2（活人 active + 僵尸 stale）✔ 判据对
 *     2) GET /agents               → names ['活人']      ← 僵尸被物理删掉并存盘
 *     3) 再 search includeOffline  → total 1
 *   一次 GET /agents 就把 stale 记录彻底清掉了。而 /agents 是所有人（发现脚本、监控、
 *   CDP 扫描）都会调的那条路。结果：stale/archived/history 三档在生产里基本不可观测，
 *   includeOffline 只在「心跳过期」到「下一次有人拉列表」之间那几分钟有效。
 *
 *   **我的旧测试抓不到，因为纯函数测试不碰持久层、e2e 测的是自起的新进程。**
 *   这正是「判据只覆盖一半」——所以本文件只测**持久层**：真进程、真 HTTP、真数据文件。
 *
 * 判据（每条都对应一个会出错的实现选择）：
 *   ① GET /agents 之后，盘上仍有该记录（在 agents 或 archive 里）——不许消失
 *   ② GET /agents 返回的在线名单**不含** stale 项（在线语义不变，下游不被打断）
 *   ③ GET /agents 之后，search includeOffline 仍能查到它（发现层可观测）
 *   ④ archive 里有 archivedAt / staleSince 戳（不是丢进黑洞）
 *   ⑤ 复活：已归档的名字重新注册或发心跳 → 回到在线表，archive 里清掉
 *   ⑥ changedAt：注册会更新；心跳**不**更新（否则 since 轮询被噪音稀释）
 *   ⑦ since 轮询：只回 changedAt ≥ since 的条目
 *   ⑧ 重复 GET /agents 多次，archive 不重复堆积（幂等）
 *
 * 跑法：node tests/registry-persistence.test.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const REPO = path.join(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-'));
const PORT = 36000 + Math.floor(Math.random() * 1500);
const REG = path.join(DATA, 'a2a_registry.json');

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
      res.on('end', () => { let j = null; try { j = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, json: j, text: buf }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const disk = () => JSON.parse(fs.readFileSync(REG, 'utf8'));
const onDisk = (name) => {
  const d = disk();
  return (d.agents || []).some(a => a.name === name) || (d.archive || []).some(a => a.name === name);
};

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

  let up = false;
  for (let i = 0; i < 200; i++) {
    try { await req('GET', '/agents'); up = true; break; } catch { await sleep(120); }
  }
  if (!up) { console.error('❌ 起不来:\n' + boot.slice(-900)); child.kill('SIGKILL'); process.exit(1); }

  try {
    await req('POST', '/register', { name: '活人', host: 'a.h', port: 3100, capabilities: { 'x': {} } });
    await req('POST', '/register', { name: '僵尸', host: 'b.h', port: 3100, capabilities: { 'x': {} } });

    // 把僵尸改成 20 天前心跳（stale）
    const d0 = disk();
    const day = 24 * 3600 * 1000;
    d0.agents.find(a => a.name === '僵尸').lastHeartbeat = new Date(Date.now() - 20 * day).toISOString();
    fs.writeFileSync(REG, JSON.stringify(d0, null, 2));

    // ── 1) 清理前：search 能看见 ──
    let r = await req('POST', '/v1/ard/search', { query: { text: '' }, includeOffline: true });
    const before = (r.json.results || []).map(x => x.displayName).sort();
    check('①清理前 search includeOffline 能看到两条', before.length === 2, JSON.stringify(before));

    // ── 2) GET /agents：若辰指控的物理删入口 ──
    r = await req('GET', '/agents');
    const listed = (r.json.agents || []).map(a => a.name);
    check('②GET /agents 在线名单不含 stale 项（在线语义不变）', !listed.includes('僵尸'), JSON.stringify(listed));
    check('③GET /agents 之后，僵尸仍留在磁盘上（不许物理删除）', onDisk('僵尸'),
      '盘上只剩: ' + JSON.stringify((disk().agents || []).map(a => a.name)) + ' / archive: ' + JSON.stringify((disk().archive || []).map(a => a.name)));

    const arc = (disk().archive || []).find(a => a.name === '僵尸');
    check('④归档记录带 archivedAt 戳（不是丢进黑洞）', !!(arc && arc.archivedAt), JSON.stringify(arc && Object.keys(arc)));
    check('④b归档记录带 staleSince 戳', !!(arc && arc.staleSince));

    // ── 3) 清理后再 search：仍可观测（这是原 bug 的核心症状）──
    r = await req('POST', '/v1/ard/search', { query: { text: '' }, includeOffline: true });
    const after = (r.json.results || []).map(x => x.displayName).sort();
    check('⑤GET /agents 之后 search includeOffline 仍能查到（可观测性不再丢失）',
      after.includes('僵尸'), JSON.stringify(after));

    // ── 4) 幂等：再拉 N 次不重复堆积 ──
    for (let i = 0; i < 4; i++) await req('GET', '/agents');
    const arcs = (disk().archive || []).filter(a => a.name === '僵尸');
    check('⑥多次 GET /agents 不重复堆积 archive', arcs.length === 1, '条数=' + arcs.length);

    // ── 5) 复活：心跳把归档项拉回在线表 ──
    r = await req('POST', '/heartbeat', { name: '僵尸' });
    check('⑦已归档的名字发心跳 → 复活（不逼重注册）', r.status === 200, 'http=' + r.status);
    r = await req('GET', '/agents');
    check('⑦b复活后回到在线名单', (r.json.agents || []).some(a => a.name === '僵尸'));
    check('⑦c复活后 archive 里清掉', !(disk().archive || []).some(a => a.name === '僵尸'));

    // ── 6) changedAt：注册更新，心跳不动 ──
    const c1 = (await req('GET', '/agents')).json.agents.find(a => a.name === '活人').changedAt;
    check('⑧a 注册后有 changedAt', !!c1, String(c1));
    await sleep(1100);
    await req('POST', '/heartbeat', { name: '活人' });
    const c2 = (await req('GET', '/agents')).json.agents.find(a => a.name === '活人').changedAt;
    check('⑧b 心跳**不**更新 changedAt（否则 since 被噪音稀释）', c1 === c2, `${c1} → ${c2}`);
    await sleep(1100);
    await req('POST', '/register', { name: '活人', host: 'a.h', port: 3100, description: '改过' });
    const c3 = (await req('GET', '/agents')).json.agents.find(a => a.name === '活人').changedAt;
    check('⑧c 重新注册更新 changedAt', c3 !== c1, `${c1} → ${c3}`);

    // ── 7) since 轮询 ──
    const sinceTs = new Date(Date.now() - 5000).toISOString();
    r = await req('POST', '/v1/ard/search', { query: { text: '', since: sinceTs } });
    check('⑨since 轮询只回新变更的条目', (r.json.results || []).length >= 1 &&
      (r.json.results || []).every(x => x.context && x.context.changedAt),
      'total=' + r.json.total);
    const old = new Date(Date.now() - 10 * day).toISOString();
    r = await req('POST', '/v1/ard/search', { query: { text: '', since: old } });
    check('⑨bsince 较旧 → 回更多（含刚改的）', r.json.total >= 2, 'total=' + r.json.total);
  } catch (e) {
    fail++; lines.push('  ❌ 异常: ' + (e && e.message));
  } finally {
    child.kill('SIGTERM');
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }

  console.log(lines.join('\n'));
  console.log(`\n通过: ${pass}  失败: ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
})();
