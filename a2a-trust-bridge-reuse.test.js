'use strict';
/**
 * a2a-trust-bridge-reuse.test.js —— W-61 假红回归测试
 *
 * 要证明三件事：
 *   ① 同一枚 AAT 被验两次，第二次**确实**报 replay_detected（复现 11-23 起的假红）
 *   ② 修好之后，TrustBridge 拿到信封结论就**不再消费 jti**（一次请求只验一次）
 *   ③ 复用路径必须仍能识别「信封判失败」：不许把失败盖成重放，也不许当通过
 *
 * 为什么不用真凭据：这里只要一枚「发给自己」的票（aud = 本实例），
 *   用本机私钥现签，跑完即弃；不向外部发任何消息。
 *
 * 用法: node a2a-trust-bridge-reuse.test.js
 */
process.env.A2A_AGENT_NAME = process.env.A2A_AGENT_NAME || '若兰';

const assert = require('assert');
const aat = require('./a2a-aat.js');
const ev = require('./a2a-aat-envelope.js');

let pass = 0; let fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log(`  ✅ ${name}`); }
  catch (e) { fail++; console.log(`  ❌ ${name} — ${e.message}`); }
}

const self = aat.getSelf();
if (!self.ok) {
  console.log(`⚠️ 本实例身份不可用（${self.reason}）→ 无法自签测试票，记为未运行`);
  process.exit(3);
}

function makeToken() {
  const r = aat.sign({ audience: self.agentId, ttl: 300 });
  if (!r || !r.ok) throw new Error(`自签失败：${(r && (r.error || r.reason)) || 'unknown'}`);
  return r.token;
}

console.log('W-61 · TrustBridge 复用信封结论');

// ① 复现：验两次 → 第二次被自己的第一次判成重放
ok('同一枚票验两次 → 第二次 replay_detected（这就是假红）', () => {
  const token = makeToken();
  const first = aat.verifyInbound({ name: 'probe', url: 'http://127.0.0.1:1', aat: token },
    { expectedAudience: self.agentId });
  assert.strictEqual(first.ok, true, `第一次应通过，实际 ${first.error}`);
  const second = aat.verifyInbound({ name: 'probe', url: 'http://127.0.0.1:1', aat: token },
    { expectedAudience: self.agentId });
  assert.strictEqual(second.ok, false);
  assert.strictEqual(second.error, 'replay_detected');
});

// ② 修复后：信封已给结论 → TrustBridge 复用，不再消费 jti
ok('信封结论 valid=true → 返回 L2，且不消费 jti（事后仍可验）', () => {
  const { trustBridge } = require('./a2a-trust-bridge.js');
  const token = makeToken();
  const metadata = {};
  ev.stamp(metadata, ev.makeVerdict({
    valid: true,
    token,
    issuer: 'cheng@192.168.0.101:4299',
    agentId: 'cheng',
    fingerprint: '55c59a55a0b8b6c8',
  }));

  const r = trustBridge.resolveTrustLevel('澄', metadata);
  assert.ok(r, '复用路径应返回信任结论，实际 null');
  assert.strictEqual(r.trustLevel, 2);
  assert.strictEqual(r.matchedBy, 'aat:envelope');

  // 关键：桥接没有把 jti 吃掉 —— 这枚票现在应该还能被独立验一次
  const after = aat.verifyInbound({ name: 'probe', url: 'http://127.0.0.1:1', aat: token },
    { expectedAudience: self.agentId });
  assert.strictEqual(after.ok, true, `桥接不应消费 jti，实际 ${after.error}`);
});

// ③ 信封判失败 → 不许当通过，也不许改成 replay
ok('信封结论 bad_signature → 返回 null，并保留原错误码', () => {
  const { trustBridge } = require('./a2a-trust-bridge.js');
  const metadata = {};
  ev.stamp(metadata, ev.makeVerdict({ valid: false, error: 'bad_signature', issuer: 'cheng@192.168.0.101:4299' }));
  const r = trustBridge.resolveTrustLevel('澄', metadata);
  assert.strictEqual(r, null, '判失败时不应授予信任');
  assert.strictEqual(trustBridge.lastAatError && trustBridge.lastAatError.error, 'bad_signature');
});

// ④ 没有信封结论（老路径 / 非 HTTP 入口）→ 仍走自验，行为不退化
ok('无信封结论 → 回退自验（老行为保留）', () => {
  const { trustBridge } = require('./a2a-trust-bridge.js');
  const token = makeToken();
  // 注意：自验读的是 metadata.sender.aat（不是 metadata.aat）—— 老路径的既定取源
  const r = trustBridge.resolveTrustLevel('若兰', { sender: { name: '若兰', url: 'http://127.0.0.1:1', aat: token } });
  assert.ok(r && r.trustLevel === 2, `自验应通过，实际 ${JSON.stringify(r)}`);
});

console.log(`\n${fail === 0 ? '✅ PASS' : '🚨 FAIL'} · ${pass} pass / ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
