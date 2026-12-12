#!/usr/bin/env node
/**
 * delegation-temporal-failclosed.test.js — P0 回归（对照 CVE-2026-82400）
 *
 * 判据：坏输入必须返回 valid=false（不是「字符串存在」），好输入必须放过。
 *   ① 合法证书 → true（防止修成一律拒绝）
 *   ② expires_at 缺失 → false
 *   ③ expires_at 不可解析（字符串）→ false
 *   ④ 窗口倒置 issued_at > expires_at → false
 *   ⑤ 过期（now == expires_at 即失效，右开）→ false
 *   ⑥ 期满前 1ms → true（边界另一侧）
 *   ⑦ 子寿命超出父信任条目 → false
 *   ⑧ 有效期超过 maxAuthorityTtlMs → false
 *   ⑨ delegation_id 与信任条目不符 → false
 *   ⑩ 单时钟：同一份证书，now 不同则结论不同（证明读的是传入时刻）
 *
 * 撤销闸（delegation-handler）：
 *   ⑪ 远程（无 localAdmin / 无 token）→ 拒绝，且信任表条数不变
 *   ⑫ localAdmin → 放行，条目真的被删
 *   ⑬ admin_token 正确 → 放行
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DelegationManager } = require('../delegation-manager.js');

const NOW = 1_765_000_000_000; // 固定时刻，测试不读真实时钟
const HOUR = 3600_000;

function makeDm(trustExpiresAt = NOW + 7 * 24 * HOUR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'del-p0-'));
  const store = path.join(dir, 'delegations.json');
  const dm = new DelegationManager({ storePath: store });
  const trust = dm.addTrust('一澜', '若兰', {
    scope: ['csb-protocol'], level: 'execute', expiresAt: trustExpiresAt,
  });
  return { dm, store, trust };
}

function cert(trust, over = {}) {
  return {
    delegated_by: '一澜',
    grantee: '若兰',
    scope: ['csb-protocol'],
    level: 'execute',
    delegation_id: trust.id,
    issued_at: NOW - 1000,
    expires_at: NOW + 600_000,
    ...over,
  };
}

function valid(dm, authority) {
  return dm.validateMessage({ authority }, { now: NOW });
}

test('P0-① 合法证书放行', () => {
  const { dm, trust } = makeDm();
  const v = valid(dm, cert(trust));
  assert.equal(v.valid, true, v.reason);
  assert.equal(v.effectiveLevel, 'execute');
});

test('P0-② 缺 expires_at 必须拒（原实现跳过检查直接放行）', () => {
  const { dm, trust } = makeDm();
  const a = cert(trust);
  delete a.expires_at;
  const v = valid(dm, a);
  assert.equal(v.valid, false);
  assert.match(v.reason, /缺失|不可解析/);
});

test('P0-③ expires_at 不可解析必须拒', () => {
  const { dm, trust } = makeDm();
  for (const bad of ['forever', '', null, {}, []]) {
    const v = valid(dm, cert(trust, { expires_at: bad }));
    assert.equal(v.valid, false, `应拒绝 expires_at=${JSON.stringify(bad)}`);
  }
});

test('P0-④ 窗口倒置必须拒', () => {
  const { dm, trust } = makeDm();
  const v = valid(dm, cert(trust, { issued_at: NOW + 5000, expires_at: NOW + 1000 }));
  assert.equal(v.valid, false);
  assert.match(v.reason, /倒置/);
});

test('P0-⑤ 到期瞬间即失效（右开），过期必须拒', () => {
  const { dm, trust } = makeDm();
  const a = cert(trust, { issued_at: NOW - HOUR, expires_at: NOW });
  const v = dm.validateMessage({ authority: a }, { now: NOW });
  assert.equal(v.valid, false);
  assert.match(v.reason, /过期/);
});

test('P0-⑥ 到期前 1ms 仍有效（边界另一侧）', () => {
  const { dm, trust } = makeDm();
  const a = cert(trust, { issued_at: NOW - HOUR, expires_at: NOW + 1 });
  assert.equal(dm.validateMessage({ authority: a }, { now: NOW }).valid, true);
});

test('P0-⑦ 子不得活过父（expires_at > trust.expiresAt）', () => {
  const { dm, trust } = makeDm(NOW + 2 * HOUR);
  const v = valid(dm, cert(trust, { issued_at: NOW - HOUR, expires_at: NOW + 3 * HOUR }));
  assert.equal(v.valid, false);
  assert.match(v.reason, /晚于本地信任条目|超出父信任条目/);
  assert.equal(v.code, 'root_time_extended');
});

test('P0-⑧ 有效期超上限（maxAuthorityTtlMs）必须拒', () => {
  const { dm, trust } = makeDm(NOW + 30 * 24 * HOUR);
  const v = valid(dm, cert(trust, { issued_at: NOW - HOUR, expires_at: NOW + 25 * HOUR }));
  assert.equal(v.valid, false);
  assert.match(v.reason, /超出上限/);
});

test('P0-⑨ delegation_id 与信任条目不符必须拒', () => {
  const { dm, trust } = makeDm();
  const v = valid(dm, cert(trust, { delegation_id: 'del_forged' }));
  assert.equal(v.valid, false);
  assert.match(v.reason, /delegation_id/);
});

test('P0-⑩ 单时钟：结论只由传入的 now 决定', () => {
  const { dm, trust } = makeDm();
  const a = cert(trust, { issued_at: NOW - HOUR, expires_at: NOW + 10 * 60_000 });
  assert.equal(dm.validateMessage({ authority: a }, { now: NOW }).valid, true);
  assert.equal(dm.validateMessage({ authority: a }, { now: NOW + 11 * 60_000 }).valid, false);
});

// ── 撤销闸 ─────────────────────────────────────────────

function loadHandler(storePath) {
  process.env.A2A_DELEGATION_STORE = storePath;
  for (const k of Object.keys(require.cache)) {
    if (k.includes('delegation-handler.js') || k.includes('delegation-manager.js')) delete require.cache[k];
  }
  return require('../delegation-handler.js');
}

function seedStore(storePath) {
  const now = Date.now();
  const trusts = ['del_a', 'del_b', 'del_c'].map((id) => ({
    id, grantor: '一澜', grantee: '若兰', scope: ['csb-protocol'],
    level: 'execute', expiresAt: now + 7 * 24 * HOUR, revocable: true, grantedAt: now - HOUR,
  }));
  fs.writeFileSync(storePath, JSON.stringify({ trusts }, null, 2));
  return trusts;
}

function revokeCmd(id, extra = {}) {
  const now = Date.now();
  return {
    type: 'delegation.revoke',
    grantor: '一澜',
    id,
    authority: {
      delegated_by: '一澜', scope: ['csb-protocol'], level: 'execute',
      issued_at: now - 1000, expires_at: now + 600_000,
    },
    ...extra,
  };
}

function readTrusts(storePath) {
  return JSON.parse(fs.readFileSync(storePath, 'utf8')).trusts;
}

test('P0-⑪ 远程撤销必须拒绝，且信任条目不变（默认无 token）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'del-rev-'));
  const store = path.join(dir, 'delegations.json');
  seedStore(store);
  delete process.env.A2A_DELEGATION_ADMIN_TOKEN;
  const { handleDelegationCommand } = loadHandler(store);

  const r = await handleDelegationCommand(revokeCmd('del_a'), {
    sender: { name: '一澜', url: 'http://attacker.example' },
  });
  assert.equal(r.success, false);
  assert.match(r.message, /远程撤销已关闭/);
  assert.equal(readTrusts(store).length, 3, '被拒的撤销不得改动信任表');
});

test('P0-⑫ localAdmin 可撤销，条目真被删除', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'del-rev-'));
  const store = path.join(dir, 'delegations.json');
  seedStore(store);
  const { handleDelegationCommand } = loadHandler(store);

  const r = await handleDelegationCommand(revokeCmd('del_b'), {
    sender: { name: '一澜' }, localAdmin: true,
  });
  assert.equal(r.success, true);
  const left = readTrusts(store).map((t) => t.id);
  assert.deepEqual(left, ['del_a', 'del_c']);
});

test('P0-⑬ admin_token 正确可撤销；错误则拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'del-rev-'));
  const store = path.join(dir, 'delegations.json');
  seedStore(store);
  process.env.A2A_DELEGATION_ADMIN_TOKEN = 'p0-secret-token';
  const { handleDelegationCommand } = loadHandler(store);

  const bad = await handleDelegationCommand(revokeCmd('del_c', { admin_token: 'wrong' }), {
    sender: { name: '一澜' },
  });
  assert.equal(bad.success, false);
  assert.equal(readTrusts(store).length, 3);

  const ok = await handleDelegationCommand(revokeCmd('del_c', { admin_token: 'p0-secret-token' }), {
    sender: { name: '一澜' },
  });
  assert.equal(ok.success, true);
  assert.equal(readTrusts(store).length, 2);

  delete process.env.A2A_DELEGATION_ADMIN_TOKEN;
});
