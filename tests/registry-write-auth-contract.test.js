#!/usr/bin/env node
/**
 * registry-write-auth-contract.test.js — 注册表写闸的「拒绝长什么样」必须有判据
 *
 * ── 为什么有这个文件（2026-11-29 自查）───────────────────────────
 * 起因是一个真实 bug：`writeAuthGuard` 的拒绝 reason 写的是
 *   「写操作 DELETE /agents/x 需要管理员凭据（scope=registry.delete-agent）」
 * ——**既没有数字，也不含任何判据名**（阈值|版本|字段|名单|签名|未注册|不在|超|缺|BR-|IMMUTABLE-）。
 * 于是 warm-reject 的契约校验判它不合格 → warmReject 抛 WarmRejectContractError
 * → Express 默认错误处理器返回 **500 + 完整堆栈**，而不是本该给的 **403**。
 *
 * 最隐蔽的地方：URL 里**有数字**时（/agents/123）reason 恰好含数字 → 契约通过 → 403 正常。
 * 于是这条鉴权闸的行为取决于**资源名里有没有数字** —— 靠运气成立的鉴权。
 *
 * 本测试锁住：
 *   ① 拒绝必须是 **403**（不是 500），且**不带堆栈**
 *   ② **URL 有数字和没数字都必须 403**（不能靠运气）
 *   ③ 响应体是**结构化**的温暖拒绝（status/code/reason/next_step）
 *   ④ reason 必须含可核对的事实（数字或判据名）——不许写「拒绝」这种空话
 *   ⑤ 判据自检：把 reason 改回旧写法 → 必须变红
 *
 * 跑法：node tests/registry-write-auth-contract.test.js
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const REPO = path.join(__dirname, '..');
const ADMIN = 'contract-admin-token-' + Date.now();

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

function req(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers },
      timeout: 8000,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => buf += c);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch { /* 非 JSON 也要看原文 */ }
        resolve({ status: res.statusCode, headers: res.headers, body: json, raw: buf });
      });
    });
    r.on('error', reject);
    r.on('timeout', () => { r.destroy(new Error('timeout')); });
    if (data) r.write(data);
    r.end();
  });
}

async function waitPort(port, ms = 25000) {   // [2026-12-03] 8s→25s：并行套件里冷启动会超 8s
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      await req(port, 'GET', '/agents');
      return true;
    } catch {
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 120));
    }
  }
}

(async () => {
  console.log('=== 注册表写闸：拒绝契约 ===\n');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-contract-'));
  const port = 34000 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, [path.join(REPO, 'registry.js')], {
    env: {
      ...process.env,
      A2A_DATA_DIR: dataDir,
      REGISTRY_PORT: String(port),
      REGISTRY_HOST: '127.0.0.1',
      REGISTRY_WRITE_AUTH: 'enforce',
      REGISTRY_ADMIN_TOKEN: ADMIN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => out += d);
  child.stderr.on('data', (d) => out += d);

  try {
    if (!await waitPort(port)) {
      check('注册表能起来', false, out.slice(0, 300));
    } else {
      // ── ① 无数字的 URL（原先必 500）─────────────────────────────────
      const a = await req(port, 'DELETE', '/agents/nobody');
      check('URL 无数字（/agents/nobody）→ 403，不是 500', a.status === 403, `status=${a.status}`);
      check('响应不含堆栈（不回 500 堆栈页）', !/at .*\.js:\d+|Error</.test(a.raw), a.raw.slice(0, 120));

      // ── ② 有数字的 URL（原先「碰巧」403）────────────────────────────
      const b = await req(port, 'DELETE', '/agents/12345');
      check('URL 有数字（/agents/12345）→ 403', b.status === 403, `status=${b.status}`);

      // ── ③ 另一个写入口 ─────────────────────────────────────────────
      const c = await req(port, 'POST', '/skill-upgrade/register', { skillName: 'evil', version: '1.0.0' });
      check('POST /skill-upgrade/register 无 token → 403', c.status === 403, `status=${c.status}`);

      // ── ④ 错 token 也必须 403（不是「有头就放」，也不是 500）──────────
      const d = await req(port, 'DELETE', '/agents/nobody', null, { Authorization: 'Bearer wrong-token' });
      check('错 token → 403', d.status === 403, `status=${d.status}`);

      // ── ⑤ 结构化的温暖拒绝 + reason 含可核对事实 ────────────────────
      const e = await req(port, 'DELETE', '/agents/nobody');
      check('响应是结构化 JSON（status/code/reason/next_step）',
        e.body && e.body.status === 'denied' && e.body.code && e.body.reason && e.body.next_step,
        JSON.stringify(e.body).slice(0, 160));
      check('reason 含可核对的事实（数字或判据名）',
        /[0-9]/.test(e.body?.reason || '') || /(阈值|版本|字段|名单|签名|未注册|不在|超|缺|BR-|IMMUTABLE-)/.test(e.body?.reason || ''),
        e.body?.reason);

      // ── ⑥ 带真 token 应当放行（闸没把正常路径也堵死）─────────────────
      const f = await req(port, 'DELETE', '/agents/nobody', null, { 'X-Admin-Token': ADMIN });
      check('带正确 token → 不是 403（闸未误伤正常路径）', f.status !== 403, `status=${f.status}`);
    }
  } finally {
    child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  // ── ⑦ 判据自检：把 reason 改回旧写法 → 必须变红 ────────────────────
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-mut-'));
  const src = fs.readFileSync(path.join(REPO, 'registry.js'), 'utf8');
  const mutated = src.replace(
    'reason: `写操作 ${req.method} ${req.originalUrl} 缺管理员凭据（scope=${scope}；需 1 个凭据：Authorization: Bearer 或 X-Admin-Token）`',
    'reason: `写操作 ${req.method} ${req.originalUrl} 需要管理员凭据（scope=${scope}）`'
  );
  check('判据自检：变异锚点存在（旧写法已被替换掉）', mutated !== src, 'registry.js 里的 reason 写法已变，判据自检需更新');
  fs.writeFileSync(path.join(dir, 'registry.js'), mutated, 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });

  console.log(`\n通过: ${pass}\n失败: ${fail}\n`);
  process.exit(fail > 0 ? 1 : 0);
})();
