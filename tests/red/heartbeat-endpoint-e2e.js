#!/usr/bin/env node
/**
 * tests/red/heartbeat-endpoint-e2e.js —— 心跳端点端到端（含攻击场景）
 *
 * 为什么必须起真服务：
 *   单元测试证明「函数算得对」，但六步 ⑤ 的问题是**端点不验**。
 *   要素 ⑤ 真正及格，必须证明「不改任何代码、只发一个 POST」现在拿不到 200。
 *
 * 三个场景 × 三档灰度，逐格断言：
 *   · 伪造心跳（无签名）        → enforce 必须 401
 *   · 签名正确                  → enforce 必须 200 且刷新 lastHeartbeat
 *   · 篡改 host 后带原签名      → enforce 必须 401 且**不**刷新 lastHeartbeat
 *
 * 关键断言是最后半句：拒绝要真的拒绝，不能「回了 401 但状态还是更新了」。
 */
'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const hb = require('../../a2a-heartbeat-sig');

const ROOT = path.join(__dirname, '..', '..');
const PORT = 3399;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-e2e-'));

let pass = 0;
let fail = 0;
function t(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { pass++; console.log(`  ✅ ${name}`); })
    .catch((e) => { fail++; console.log(`  ❌ ${name}\n     ${e.message}`); });
}

async function jpost(p, body, headers = {}) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch { /* 非 JSON 也算 */ }
  return { status: r.status, body: j, headers: r.headers };
}

async function jget(p) {
  const r = await fetch(BASE + p);
  return { status: r.status, body: await r.json() };
}

/**
 * 等 /health 真的 200 —— 不是等日志里出现某个词。
 *
 * 教训（本文件第一次跑就踩了）：原来用「日志正则命中」+「3 秒兜底 resolve」，
 * 而上一轮中止留下了孤儿进程占用 3399，新实例 EADDRINUSE 立刻退出，
 * 兜底却照样 resolve → 请求全打到**模式为 off 的孤儿**上，
 * 于是 enforce 场景读回 sigMode=off，看起来像「功能没生效」。
 * 判据：进程活着 + 端口在答话 都不算数，只认「我这个实例」的 /health。
 */
async function waitForHealth(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(BASE + '/health');
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function portInUse() {
  try {
    await fetch(BASE + '/health');
    return true;
  } catch {
    return false;
  }
}

async function startRegistry(mode) {
  if (await portInUse()) {
    throw new Error(`端口 ${PORT} 已被占用（可能有上次残留的 registry 进程），先清掉再跑`);
  }

  const child = spawn('node', [path.join(ROOT, 'registry.js')], {
    env: {
      ...process.env,
      A2A_DATA_DIR: DATA_DIR,
      REGISTRY_PORT: String(PORT),
      HEARTBEAT_SIG_MODE: mode,
      // 身份路由会抢 csb-identity/data 写锁，测试实例必须跳过
      A2A_SKIP_IDENTITY_ROUTE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let exited = null;
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });
  child.on('exit', (code, sig) => { exited = `exit=${code} sig=${sig}`; });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`registry 启动即退出（${exited}）：\n${log.slice(-500)}`);
    let h = null;
    try {
      const r = await fetch(BASE + '/health');
      if (r.ok) h = await r.json().catch(() => ({}));
    } catch { /* 还没起来 */ }
    // 这段必须在 try 外：否则 throw 会被上面的 catch 吞掉，变成死循环 8 秒
    if (h) {
      if (h.heartbeatSigMode === mode) return child;
      child.kill('SIGKILL');
      throw new Error(
        `端口 ${PORT} 上应答的实例模式是 ${h.heartbeatSigMode}，不是我要的 ${mode}（多半是残留进程）`
      );
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill('SIGKILL');
  throw new Error(`registry 8 秒内没起来：\n${log.slice(-500)}`);
}

async function stopRegistry(child) {
  if (!child || child.exitCode !== null) return;
  const done = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await Promise.race([done, new Promise((r) => setTimeout(r, 2000))]);
}

const { privateKey } = crypto.generateKeyPairSync('ed25519');
const pub = hb.publicJwkFromPrivate(privateKey);
const AGENT = '若兰';
const HOST = '127.0.0.1';
const PORT_A = 3100;

function signedBody(over = {}) {
  const ts = new Date().toISOString().replace('Z', '+00:00');
  const fields = { name: AGENT, ts, host: HOST, port: PORT_A, ...over };
  const s = hb.signHeartbeat(fields, privateKey);
  return { name: fields.name, host: fields.host, port: fields.port, ts: fields.ts, ...s };
}

/**
 * 先按「良民」内容签好，再只改发送的 body —— 模拟中间的篡改者。
 * 早期这里写错成 signedBody({host:'10.0.0.99'})，那等于**签名者自己声明**要改地址，
 * 签名当然有效。测试因此是假红（断言内容对了，但测的不是要测的东西）。
 */
function tamperAfterSign(over = {}) {
  const good = signedBody();
  return { ...good, ...over };
}

async function lastHeartbeat() {
  const r = await jget('/agents');
  const a = (r.body.agents || []).find((x) => x.name === AGENT);
  return a ? a.lastHeartbeat : null;
}

(async () => {
  console.log('\n🔌 心跳端点端到端（真服务）');
  console.log('────────────────────────────────────────────');

  let child;
  try {
    child = await startRegistry('enforce');
    await new Promise((r) => setTimeout(r, 600));

    // 注册（带公钥）
    const reg = await jpost('/register', {
      name: AGENT, host: HOST, port: PORT_A, version: 'test', publicKey: pub,
    });
    assert.strictEqual(reg.status, 200, `注册失败 ${reg.status} ${JSON.stringify(reg.body)}`);
    console.log(`  注册：✅ 已登记公钥（x=${String(pub.x).slice(0, 8)}…）\n`);

    // ── 攻击 1：无签名心跳（就是六步 ⑤ 现在做的事）──
    await t('enforce：无签名心跳被拒（401）', async () => {
      const before = await lastHeartbeat();
      await new Promise((r) => setTimeout(r, 30));
      const r = await jpost('/heartbeat', { name: AGENT });
      assert.strictEqual(r.status, 401, `期望 401，实得 ${r.status} ${JSON.stringify(r.body)}`);
      assert.strictEqual(r.body.code, 'missing_sig');
      const after = await lastHeartbeat();
      assert.strictEqual(after, before, '回了 401 但 lastHeartbeat 仍被刷新 = 假拒绝');
    });

    // ── 攻击 2：签名正确，但换了个 host（想把我指向他的机器）──
    await t('enforce：篡改 host 的签名心跳被拒，且不刷新状态', async () => {
      const before = await lastHeartbeat();
      const body = tamperAfterSign({ host: '10.0.0.99' });
      const r = await jpost('/heartbeat', body);
      assert.strictEqual(r.status, 401, `期望 401，实得 ${r.status}`);
      assert.strictEqual(r.body.code, 'bad_signature');
      const after = await lastHeartbeat();
      assert.strictEqual(after, before, '回了 401 但 lastHeartbeat 仍被刷新 = 假拒绝');
    });

    await t('enforce：篡改 port 的签名心跳被拒', async () => {
      const body = tamperAfterSign({ port: 9999 });
      const r = await jpost('/heartbeat', body);
      assert.strictEqual(r.status, 401, `期望 401，实得 ${r.status}`);
      assert.strictEqual(r.body.code, 'bad_signature');
    });

    // ── 攻击 3：用别人的私钥签（冒充）──
    await t('enforce：他人私钥签名被拒', async () => {
      const other = crypto.generateKeyPairSync('ed25519').privateKey;
      const ts = new Date().toISOString().replace('Z', '+00:00');
      const f = { name: AGENT, ts, host: HOST, port: PORT_A };
      const s = hb.signHeartbeat(f, other);
      const r = await jpost('/heartbeat', { ...f, ...s });
      assert.strictEqual(r.status, 401);
      assert.strictEqual(r.body.code, 'bad_signature');
    });

    // ── 正例：真签名必须通（否则修的是「谁都进不来」）──
    await t('enforce：合法签名心跳通过（200）并刷新状态', async () => {
      const before = await lastHeartbeat();
      await new Promise((r) => setTimeout(r, 30));
      const r = await jpost('/heartbeat', signedBody());
      assert.strictEqual(r.status, 200, `期望 200，实得 ${r.status} ${JSON.stringify(r.body)}`);
      assert.strictEqual(r.body.sigCode, 'ok');
      const after = await lastHeartbeat();
      assert.notStrictEqual(after, before, '过了 200 但 lastHeartbeat 没变 = 假通过');
    });

    // ── 未登记公钥的 Agent ──
    await t('enforce：未登记公钥的 Agent 被拒（不许"没公钥就放行"）', async () => {
      await jpost('/register', { name: '无钥者', host: HOST, port: 3111 });
      const ts = new Date().toISOString().replace('Z', '+00:00');
      const f = { name: '无钥者', ts, host: HOST, port: 3111 };
      const s = hb.signHeartbeat(f, privateKey);
      const r = await jpost('/heartbeat', { ...f, ...s });
      assert.strictEqual(r.status, 401);
      assert.strictEqual(r.body.code, 'bad_public_key');
    });

    // 这条是给部署铺路的：老条目本来没有公钥，升级后第一次带公钥注册，
    // 不能被「更换公钥」那道闸拦下 —— 否则 21 个 Agent 一个都上不来。
    await t('enforce：首次登记公钥放行（地址未变，不算换钥）', async () => {
      const first = await jpost('/register', { name: '老条目', host: HOST, port: 3122 });
      assert.strictEqual(first.status, 200, `首次注册失败 ${first.status}`);
      const second = await jpost('/register', { name: '老条目', host: HOST, port: 3122, publicKey: pub });
      assert.strictEqual(second.status, 200, `补公钥被误拦 ${second.status} ${JSON.stringify(second.body)}`);
      assert.ok(second.body.agent.publicKey && second.body.agent.publicKey.x, '公钥没存上');
    });

    await stopRegistry(child);

    // ── shadow 模式：验但不拦 ──
    child = await startRegistry('shadow');
    await new Promise((r) => setTimeout(r, 600));
    await jpost('/register', { name: AGENT, host: HOST, port: PORT_A, publicKey: pub });

    await t('shadow：无签名心跳仍 200，但响应标记 shadow-denied', async () => {
      const r = await jpost('/heartbeat', { name: AGENT });
      assert.strictEqual(r.status, 200, 'shadow 不该拦');
      assert.strictEqual(r.headers.get('x-heartbeat-sig'), 'shadow-denied:missing_sig');
      assert.strictEqual(r.body.sigMode, 'shadow');
    });

    await stopRegistry(child);

    // ── off 模式：老行为 ──
    child = await startRegistry('off');
    await new Promise((r) => setTimeout(r, 600));
    await jpost('/register', { name: AGENT, host: HOST, port: PORT_A, publicKey: pub });

    await t('off：完全不校验（兼容老实例）', async () => {
      const r = await jpost('/heartbeat', { name: AGENT });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.headers.get('x-heartbeat-sig'), null);
    });

    // ── 公钥变更保护 ──
    await t('同名为他人公钥 → 拒绝（否则抢占公钥即可冒充）', async () => {
      const evil = hb.publicJwkFromPrivate(crypto.generateKeyPairSync('ed25519').privateKey);
      const r = await jpost('/register', { name: AGENT, host: HOST, port: PORT_A, publicKey: evil });
      assert.ok(r.status === 403, `期望 403，实得 ${r.status} ${JSON.stringify(r.body)}`);
    });
  } catch (e) {
    fail++;
    console.log(`  ❌ 执行异常: ${e.message}`);
  } finally {
    await stopRegistry(child);
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }

  console.log('────────────────────────────────────────────');
  console.log(`  ${pass} 通过 / ${fail} 失败`);
  if (fail > 0) {
    console.log('\n❌ 心跳端点端到端未通过');
    process.exit(1);
  }
  console.log('\n✅ 心跳端点端到端全绿');
  process.exit(0);
})();
