#!/usr/bin/env node
/**
 * health-degraded.test.js — /health 必须如实报告降级
 *
 * 起因：舟楫 2026-10-24 升级反馈。
 *   升级把 config/agents.json 换成模板 → registry 回落 localhost:3099（连不上）
 *   → DHT 降级 CACHE、onlineAgents=0，
 *   **但 /health 仍返回 status:"ok"** —— 外部监控看到绿灯，实际全瞎。
 *
 * 这条锁死一个不变量：
 *   I1 配置未解析（占位符）→ status 必须是 degraded，且给出可读 reason
 *   I2 DHT 非 FULL 且 onlineAgents=0 → status 必须是 degraded
 *   I3 正常时 → status ok（不能反过来永远报警，那也会被忽略）
 *
 * 跑法：node --test tests/health-degraded.test.js
 *
 * 实现方式：起临时实例（独立端口 + 独立注册表地址），用真实 HTTP 打 /health。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

/**
 * [2026-10-26 · 若琢指出] 本测试曾读**仓库根 identity.json**，造成「实例耦合」：
 *   resolveIdentity() 会校验 A2A_AGENT_NAME 与身份文件 name 是否一致，不一致直接拒绝启动。
 *   于是这条测试只在「身份名恰好是若兰」的机器上能过 ——
 *   在别人机器上不是「测试失败」，而是**进程起不来**，看起来像环境问题。
 *   这与我们正在推的「可各自解释」正好相反。
 *
 * 修法：测试自建一份临时 fixture 身份，不碰任何真身份文件。
 *   判据：把仓库根 identity.json 换成任意别的名字，这条测试仍须全绿。
 */
const TEST_IDENTITY_NAME = '测试实例';

function makeFixtureIdentity() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-identity-'));
  const file = path.join(dir, 'identity.json');
  fs.writeFileSync(file, JSON.stringify({
    name: TEST_IDENTITY_NAME,
    emoji: '🧪',
    description: '临时 fixture 身份（health-degraded 测试专用，不代表任何真实 Agent）',
    port: 0,
    a2a_url: 'http://127.0.0.1:0',
  }), 'utf8');
  return { file, dir };
}

/** 起一个临时 server_v5 实例，等 /health 可用后返回 { port, proc, stop } */
function startInstance({ port, env }) {
  return new Promise((resolve, reject) => {
    const fixture = makeFixtureIdentity();
    const proc = spawn(process.execPath, ['server_v5.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        A2A_PORT: String(port),
        A2A_AGENT_NAME: TEST_IDENTITY_NAME,
        A2A_IDENTITY_PATH: fixture.file,
        A2A_BID_SIGNAL: '0',
        A2A_SHARED_SECRET: 'a'.repeat(64),
        // [2026-10-26] 测试实例绝不写注册表。
        //   事故：本文件 I3 曾把临时实例（3312）注册进**生产注册表**，把「若兰」
        //   条目覆盖成死地址，且心跳不修 host/port → 注册表广播死地址 16 小时。
        //   症状：邻居按注册表来敲，connection refused，双方都以为对方不理人。
        A2A_SKIP_REGISTER: '1',
        // [2026-11-13 W-57 连带] 审计账本必须隔离到临时目录。
        //   事故：本文件起的临时实例写的是**生产** `data/audit/security-audit.jsonl`。
        //   多条测试并发 append → 锁超时降级直写 → 2026-11-13 10:04 生产账本分叉
        //   （两个 seq=2584），/health 报 degraded。测试写生产账本 = 拿真实承诺当沙箱。
        A2A_AUDIT_PATH: path.join(fixture.dir, 'audit.jsonl'),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.on('exit', () => { try { fs.rmSync(fixture.dir, { recursive: true, force: true }); } catch {} });

    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('exit', code => {
      if (code !== 0 && code !== null && !settled) {
        reject(new Error(`实例异常退出 (${code}): ${stderr.slice(-400)}`));
      }
    });

    let settled = false;
    const deadline = Date.now() + 60000; /* 慢盘冷启动放宽（2026-12-17 若琢可移植性修，同 health-disclosure） */
    const poll = () => {
      if (settled) return;
      if (Date.now() > deadline) {
        settled = true;
        try { proc.kill('SIGKILL'); } catch {}
        reject(new Error('实例启动超时: ' + stderr.slice(-400)));
        return;
      }
      getJson(port, '/health').then(j => {
        if (j && j.version) {
          settled = true;
          resolve({
            proc,
            port,
            stderr: () => stderr,
            stop: () => { try { proc.kill('SIGKILL'); } catch {} },
          });
        } else {
          setTimeout(poll, 300);
        }
      }).catch(() => setTimeout(poll, 300));
    };
    setTimeout(poll, 500);
  });
}

function getJson(port, p, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: p, method: 'GET', timeout: 3000, headers: headers || {} },
      res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error('bad json')); } });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

test('I1+I2: 注册表不可达 → status=degraded，而不是谎报 ok', async () => {
  const inst = await startInstance({
    port: 3311,
    env: { A2A_REGISTRY_URL: 'http://127.0.0.1:9999' }, // 故意指向不存在的注册表
  });
  try {
    const h = await getJson(inst.port, '/health');
    assert.strictEqual(h.status, 'degraded',
      `注册表不可达时 status 必须为 degraded（实际 ${h.status}）——` +
      '谎报 ok 会让监控看到绿灯却全瞎，这正是舟楫踩到的坑');
    assert.ok(h.degradedReason && h.degradedReason.length > 0, 'degraded 必须带可读原因');
    assert.strictEqual(h.checks.registryReachable.ok, false);
    assert.ok(h.checks.registryReachable.hint, '不可达时必须给人下一步提示');
  } finally {
    inst.stop();
  }
});

test('I3: 注册表正常 → 不得因注册表报警（降级必须点名具体项）', async () => {
  // [2026-12-03 改判据] F-08/F-09 起 /health 把「硬化项未开」也算 degraded：
  //   E2E 未启用、入站鉴权非 enforce、限流未挂、握手未挂载、证据账本未装配 ——
  //   裸测试环境永远达不到这些，所以「status 必须 === ok」这条已不可满足，
  //   再保留就变成「拿不可能的前提当断言」。
  // 但 I3 的原意（不能永远报警）必须保住，改问三件可机械核对的事：
  //   ① 注册表这一项必须是 ok；
  //   ② 降级原因里不许出现注册表/配置（否则就是误报）；
  //   ③ 每条降级原因都要对得上一个 checks 项且该项 ok===false（拒绝散文式报警）。
  const inst = await startInstance({
    port: 3312,
    env: { A2A_REGISTRY_URL: 'http://172.28.0.4:3099' },
  });
  try {
    let h = null;
    for (let i = 0; i < 20; i++) {
      h = await getJson(inst.port, '/health');
      if (h.checks && h.checks.registryReachable && h.checks.registryReachable.onlineAgents > 0) break;
      await new Promise(r => setTimeout(r, 500));
    }
    assert.ok(h.checks, '/health 必须带 checks 字段（可机械核对）');
    assert.strictEqual(typeof h.checks.configResolved.ok, 'boolean');
    assert.strictEqual(h.checks.registryReachable.ok, true, '注册表可达时该项必须是 ok');
    assert.ok(h.checks.registryReachable.onlineAgents > 0, '应能看到在线 agent');

    const reasons = String(h.degradedReason || '');
    if (h.status === 'ok') {
      assert.strictEqual(reasons, '', 'status=ok 时不应带降级原因');
      return;
    }
    // degraded：不得把注册表/配置算进去；且每条原因必须是「已知硬化缺口」白名单之一。
    //   为什么用白名单而不是「对得上 checks 项」：W-57 起公开 /health 只暴露
    //   configResolved / registryReachable 两项，其余检查项只在带令牌的 /health/detail，
    //   拿公开版去核对「每条原因都有对应 checks 项」必然核不到。
    assert.ok(!/注册表|配置/.test(reasons), `注册表正常却报注册表/配置问题：${reasons}`);
    const KNOWN_GAPS = [
      /^E2E (disabled|degraded|unknown)$/,      // 未启用加密：配置缺口
      /^入站鉴权 (off|shadow)/,                  // 未 enforce：观察期
      /^限流/,                                   // 限流未挂/桶为 0
      /^csb-security/,                           // 安全层降级
      /^证据账本未装配/,                          // 信任等级恒 L0
      /^任务持久化失败/,                          // 写盘失败
      /^审计链/,                                 // 审计不可验
    ];
    for (const item of String(reasons).split(';').map(x => x.trim()).filter(Boolean)) {
      assert.ok(KNOWN_GAPS.some(re => re.test(item)), `出现未登记的降级原因（散文式报警）：${item}`);
    }
  } finally {
    inst.stop();
  }
});

test('配置自检字段必须齐全（不靠猜）', async () => {
  // [2026-11-13 W-57] 判据变了：`effective` 是内网注册表地址（A 类），
  //   已移出公开 /health，只在带令牌的 /health/detail 里。
  //   所以这条测试拆成两段：公开版核 ok/source，详细版核 effective。
  const TOKEN = 'w57-test-token-' + Date.now();
  const inst = await startInstance({
    port: 3313,
    env: { A2A_REGISTRY_URL: 'http://127.0.0.1:9999', A2A_TASKS_TOKEN: TOKEN },
  });
  try {
    const h = await getJson(inst.port, '/health');
    assert.ok(h.checks.configResolved, '必须有 configResolved');
    assert.ok(typeof h.checks.configResolved.source === 'string',
      'configResolved.source 要说明配置来自哪（env / agents.local.json / 占位符）');
    assert.strictEqual(h.checks.configResolved.effective, undefined,
      '公开 /health 不得再返回 effective（内网注册表地址）—— W-57');

    const d = await getJson(inst.port, '/health/detail', { Authorization: 'Bearer ' + TOKEN });
    assert.ok(d.checks.configResolved.effective, '详细版 configResolved.effective 要给出实际生效值');
  } finally {
    inst.stop();
  }
});
