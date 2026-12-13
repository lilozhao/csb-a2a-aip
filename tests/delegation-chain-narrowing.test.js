#!/usr/bin/env node
/**
 * delegation-chain-narrowing.test.js — 四维度收窄：scope / level / 时间 / 链长
 *
 * 判据：每个维度都要有「收窄必须放过」+「扩宽必须拒」两侧。
 * 只测拒，会把实现逼成「一律拒绝」也能全绿 —— 那是另一种假绿。
 *
 *  ① 2 跳合法链放行；② 3 跳（= 上限）放行；③ 4 跳拒
 *  ④ scope 收窄放行；⑤ scope 扩宽拒；⑥ 子用 '*' 父不用拒
 *  ⑦ level 收窄放行；⑧ level 抬升拒
 *  ⑨ 时间收窄放行；⑩ 子延长过期拒；⑪ 子先于父签发拒
 *  ⑫ 链断裂（A→B 之后接 C→D）拒
 *  ⑬ 末端 grantee ≠ sender 拒
 *  ⑭ 根 scope 超本地授权拒；⑮ 根 level 超本地授权拒
 *  ⑯ 签发侧：parent 上扩权 → 抛错（不是生成后等验证侧拦）
 *  ⑰ 返回值 signed 恒为 false（不许假装验过签）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DelegationManager, scopeSubset } = require('../delegation-manager.js');

const NOW = 1_765_000_000_000;
const HOUR = 3600_000;

function makeDm(trustOver = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'del-chain-'));
  const dm = new DelegationManager({ storePath: path.join(dir, 'd.json') });
  const trust = dm.addTrust('一澜', '若兰', {
    scope: ['csb-protocol'], level: 'execute', expiresAt: NOW + 7 * 24 * HOUR,
    ...trustOver,
  });
  return { dm, trust };
}

/** 一跳证书。默认在 rootTrust 允许的边界内。 */
function link(from, to, over = {}) {
  return {
    delegated_by: from,
    grantee: to,
    scope: ['csb-protocol'],
    level: 'execute',
    issued_at: NOW - 1000,
    expires_at: NOW + 600_000,
    ...over,
  };
}

function check(dm, chain, extra = {}) {
  return dm.verifyDelegationChain(chain, { now: NOW, ...extra });
}

// ── 链长 ───────────────────────────────────────────────

test('C-① 2 跳合法链放行', () => {
  const { dm, trust } = makeDm();
  const r = check(dm, [link('一澜', '若兰'), link('若兰', '阿轩')], { rootTrust: trust });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.depth, 2);
  assert.equal(r.effectiveLevel, 'execute');
});

test('C-② 3 跳（等于上限）放行', () => {
  const { dm, trust } = makeDm();
  const chain = [link('一澜', '若兰'), link('若兰', '阿轩'), link('阿轩', '明德')];
  const r = check(dm, chain, { rootTrust: trust });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.depth, 3);
});

test('C-③ 4 跳超出 maxScopeDepth 必须拒', () => {
  const { dm, trust } = makeDm();
  const chain = [
    link('一澜', '若兰'), link('若兰', '阿轩'),
    link('阿轩', '明德'), link('明德', '小洛'),
  ];
  const r = check(dm, chain, { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'chain_too_deep');
});

// ── 维度① scope ─────────────────────────────────────────

test('C-④ scope 收窄（父 * → 子 csb-protocol）放行', () => {
  const { dm, trust } = makeDm({ scope: ['*'] });
  const r = check(dm, [
    link('一澜', '若兰', { scope: ['*'] }),
    link('若兰', '阿轩', { scope: ['csb-protocol'] }),
  ], { rootTrust: trust });
  assert.equal(r.ok, true, r.reason);
});

test('C-⑤ scope 扩宽（csb-protocol → 多加一项）必须拒', () => {
  const { dm, trust } = makeDm();
  const r = check(dm, [
    link('一澜', '若兰', { scope: ['csb-protocol'] }),
    link('若兰', '阿轩', { scope: ['csb-protocol', 'forum.post'] }),
  ], { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'scope_widened');
});

test('C-⑥ 父不含 * 而子含 * 必须拒（子不能比父宽）', () => {
  const { dm, trust } = makeDm();
  const r = check(dm, [
    link('一澜', '若兰', { scope: ['csb-protocol'] }),
    link('若兰', '阿轩', { scope: ['*'] }),
  ], { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'scope_widened');
  // 原语层同一判据
  assert.equal(scopeSubset(['*'], ['csb-protocol']), false);
  assert.equal(scopeSubset(['csb-protocol'], ['*']), true);
});

// ── 维度② level ─────────────────────────────────────────

test('C-⑦ level 收窄（execute → request）放行', () => {
  const { dm, trust } = makeDm();
  const r = check(dm, [
    link('一澜', '若兰', { level: 'execute' }),
    link('若兰', '阿轩', { level: 'request' }),
  ], { rootTrust: trust });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.effectiveLevel, 'request');
});

test('C-⑧ level 抬升（request → execute）必须拒', () => {
  const { dm, trust } = makeDm();
  const r = check(dm, [
    link('一澜', '若兰', { level: 'request' }),
    link('若兰', '阿轩', { level: 'execute' }),
  ], { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'level_escalated');
});

test('C-⑧b level 缺失必须拒（不再默认 request）', () => {
  const { dm, trust } = makeDm();
  const a = link('一澜', '若兰');
  delete a.level;
  const r = check(dm, [a], { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'level_invalid');
});

// ── 维度③ 时间 ─────────────────────────────────────────

test('C-⑨ 时间收窄放行', () => {
  const { dm, trust } = makeDm();
  const r = check(dm, [
    link('一澜', '若兰', { expires_at: NOW + 2 * HOUR }),
    link('若兰', '阿轩', { expires_at: NOW + 1 * HOUR }),
  ], { rootTrust: trust });
  assert.equal(r.ok, true, r.reason);
});

test('C-⑩ 子延长过期时间必须拒', () => {
  const { dm, trust } = makeDm();
  const r = check(dm, [
    link('一澜', '若兰', { expires_at: NOW + 1 * HOUR }),
    link('若兰', '阿轩', { expires_at: NOW + 2 * HOUR }),
  ], { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'time_extended');
});

test('C-⑪ 子先于父签发必须拒', () => {
  const { dm, trust } = makeDm();
  const r = check(dm, [
    link('一澜', '若兰', { issued_at: NOW - 1000 }),
    link('若兰', '阿轩', { issued_at: NOW - 5000 }),
  ], { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'issued_before_parent');
});

// ── 链连续性 ────────────────────────────────────────────

test('C-⑫ 链断裂必须拒（A→B 之后接 C→D）', () => {
  const { dm, trust } = makeDm();
  const r = check(dm, [
    link('一澜', '若兰'),
    link('明德', '小洛'), // delegated_by ≠ 上一跳 grantee
  ], { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'chain_discontinuous');
});

test('C-⑬ 末端 grantee ≠ sender 必须拒', () => {
  const { dm, trust } = makeDm();
  // 走 validateMessage：链本身自洽，但发信人不是末端被授权者
  const parent = link('一澜', '若兰');
  const { chain: _p, ...self } = link('若兰', '阿轩');
  const v = dm.validateMessage(
    { authority: { ...self, chain: [parent] }, sender: { name: '路人' } },
    { now: NOW },
  );
  assert.equal(v.valid, false);
  assert.equal(v.code, 'grantee_mismatch');
});

// ── 根绑定本地授权 ──────────────────────────────────────

test('C-⑭ 根 scope 超出本地授权必须拒', () => {
  const { dm, trust } = makeDm({ scope: ['csb-protocol'] });
  const r = check(dm, [link('一澜', '若兰', { scope: ['csb-protocol', 'forum.post'] })], { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'root_scope_widened');
});

test('C-⑮ 根 level 超出本地授权必须拒', () => {
  const { dm, trust } = makeDm({ level: 'request' });
  const r = check(dm, [link('一澜', '若兰', { level: 'execute' })], { rootTrust: trust });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'root_level_escalated');
});

// ── 签发侧（创建时拒） ──────────────────────────────────

test('C-⑯ wrapMessage 在 parent 上扩权必须抛错', () => {
  const { dm } = makeDm();
  const parent = dm.wrapMessage('任务', '一澜', ['csb-protocol'], {
    level: 'request', now: NOW, grantee: '若兰',
  }).authority;

  // level 抬升
  assert.throws(
    () => dm.wrapMessage('任务', '若兰', ['csb-protocol'], {
      level: 'execute', now: NOW, parent, grantee: '阿轩',
    }),
    /level .* 高于 parent/,
  );

  // scope 扩宽
  assert.throws(
    () => dm.wrapMessage('任务', '若兰', ['csb-protocol', 'forum.post'], {
      level: 'request', now: NOW, parent, grantee: '阿轩',
    }),
    /超出 parent/,
  );

  // 合法收窄 → 生成带 chain 的证书，且能被验证侧接受
  const child = dm.wrapMessage('任务', '若兰', ['csb-protocol'], {
    level: 'request', now: NOW, parent, grantee: '阿轩',
  }).authority;
  assert.equal(Array.isArray(child.chain), true);
  assert.equal(child.chain.length, 1);

  const r = dm.validateMessage({ authority: child, sender: { name: '阿轩' } }, { now: NOW });
  assert.equal(r.valid, true, r.reason);
  assert.equal(r.depth, 2);
});

// ── 诚实字段 ────────────────────────────────────────────

test('C-⑰ 返回值 signed 恒为 false（不假装验过签）', () => {
  const { dm, trust } = makeDm();
  const ok = check(dm, [link('一澜', '若兰')], { rootTrust: trust });
  assert.equal(ok.ok, true);
  assert.equal(ok.signed, false, '未验签时 signed 必须为 false');

  const bad = check(dm, [link('一澜', '若兰', { scope: ['*'] })], { rootTrust: trust });
  assert.equal(bad.signed, false);
});

test('C-⑱ 单跳缺 grantee 时用本地信任条目补齐（向后兼容）', () => {
  const { dm, trust } = makeDm();
  const v = dm.validateMessage({
    authority: {
      delegated_by: '一澜', scope: ['csb-protocol'], level: 'execute',
      issued_at: NOW - 1000, expires_at: NOW + 600_000,
    },
  }, { now: NOW });
  assert.equal(v.valid, true, v.reason);
  assert.equal(v.depth, 1);
});

test('C-⑲ 链式（≥2 跳）缺 grantee 不得放行', () => {
  const { dm, trust } = makeDm();
  const parent = link('一澜', '若兰');
  const { chain: _p, ...self } = link('若兰', '阿轩');
  delete self.grantee; // 链式必须显式，不能靠信任表猜
  const v = dm.validateMessage({ authority: { ...self, chain: [parent] } }, { now: NOW });
  assert.equal(v.valid, false);
  assert.equal(v.code, 'link_malformed');
});
