/**
 * tests/heartbeat-sig.test.js —— 心跳签名模块的测试（含反例）
 *
 * 规矩：没被反例证明过的测试等于没测。
 * 这里每条正例都配一条「必须红」的变异，且断言 error code 精确匹配 ——
 * 只断言 ok:false 会把「因为别的原因失败」也当成通过。
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const hb = require('../a2a-heartbeat-sig');

let pass = 0;
let fail = 0;

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ❌ ${name}\n     ${e.message}`);
  }
}

const { privateKey } = crypto.generateKeyPairSync('ed25519');
const other = crypto.generateKeyPairSync('ed25519').privateKey;
const pub = hb.publicJwkFromPrivate(privateKey);
const otherPub = hb.publicJwkFromPrivate(other);

const NOW = Date.parse('2026-12-07T18:30:00.000+08:00');
const base = {
  name: '若兰',
  ts: '2026-12-07T18:30:00.000+08:00',
  host: '172.28.0.214',
  port: 3100,
};

console.log('\n🔐 心跳签名 · 正例');

t('签名后验签通过', () => {
  const s = hb.signHeartbeat(base, privateKey);
  const r = hb.verifyHeartbeat({ ...base, ...s }, pub, { now: NOW });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.code, 'ok');
});

t('规范化字节串稳定（同输入同字节）', () => {
  const a = hb.canonicalize(base);
  const b = hb.canonicalize({ ...base });
  assert.ok(a.equals(b));
  assert.strictEqual(a.toString('utf8').split('\n')[0], 'CSB-HB-V1');
});

t('port 传字符串与数字产生同一字节串', () => {
  assert.ok(hb.canonicalize({ ...base, port: '3100' }).equals(hb.canonicalize(base)));
});

console.log('\n🔴 反例（每条都必须被精确拒绝）');

t('篡改 host → bad_signature', () => {
  const s = hb.signHeartbeat(base, privateKey);
  const r = hb.verifyHeartbeat({ ...base, host: '10.0.0.99', ...s }, pub, { now: NOW });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'bad_signature', JSON.stringify(r));
});

t('篡改 port → bad_signature', () => {
  const s = hb.signHeartbeat(base, privateKey);
  const r = hb.verifyHeartbeat({ ...base, port: 9999, ...s }, pub, { now: NOW });
  assert.strictEqual(r.code, 'bad_signature', JSON.stringify(r));
});

t('篡改 name（冒充别人）→ bad_signature', () => {
  const s = hb.signHeartbeat(base, privateKey);
  const r = hb.verifyHeartbeat({ ...base, name: '明德', ...s }, pub, { now: NOW });
  assert.strictEqual(r.code, 'bad_signature', JSON.stringify(r));
});

t('篡改 ts 到窗口内另一个值 → bad_signature（不是 expired）', () => {
  // 关键：这条防的是「把旧签名配新时间戳」的重放变体。
  // 期望 bad_signature 而非 expired，证明是签名挡住的，不是时间窗碰巧挡住的。
  const s = hb.signHeartbeat(base, privateKey);
  const r = hb.verifyHeartbeat({ ...base, ts: '2026-12-07T18:29:00.000+08:00', ...s }, pub, { now: NOW });
  assert.strictEqual(r.code, 'bad_signature', JSON.stringify(r));
});

t('用别人的签名 → bad_signature', () => {
  const s = hb.signHeartbeat(base, other);
  const r = hb.verifyHeartbeat({ ...base, ...s }, pub, { now: NOW });
  assert.strictEqual(r.code, 'bad_signature', JSON.stringify(r));
});

t('无签名 → missing_sig', () => {
  const r = hb.verifyHeartbeat(base, pub, { now: NOW });
  assert.strictEqual(r.code, 'missing_sig', JSON.stringify(r));
});

t('未登记公钥 → bad_public_key', () => {
  const s = hb.signHeartbeat(base, privateKey);
  const r = hb.verifyHeartbeat({ ...base, ...s }, null, { now: NOW });
  assert.strictEqual(r.code, 'bad_public_key', JSON.stringify(r));
});

t('过期心跳（1 小时前）→ expired', () => {
  const old = { ...base, ts: '2026-12-07T17:30:00.000+08:00' };
  const s = hb.signHeartbeat(old, privateKey);
  const r = hb.verifyHeartbeat({ ...old, ...s }, pub, { now: NOW });
  assert.strictEqual(r.code, 'expired', JSON.stringify(r));
});

t('未来心跳（1 小时后）→ future', () => {
  const fut = { ...base, ts: '2026-12-07T19:30:00.000+08:00' };
  const s = hb.signHeartbeat(fut, privateKey);
  const r = hb.verifyHeartbeat({ ...fut, ...s }, pub, { now: NOW });
  assert.strictEqual(r.code, 'future', JSON.stringify(r));
});

t('签名被截断 → sig_bad_length（与内容不匹配分开报）', () => {
  // 为什么单独一个 code：截断查编码/代理，内容不符查密钥/篡改。
  // 这条断言精确到 code，才能证明长度校验不是死代码 ——
  // 早期版本去掉长度检查后 crypto.verify 仍返回 false，测试照绿（变异体逃逸）。
  const s = hb.signHeartbeat(base, privateKey);
  const r = hb.verifyHeartbeat({ ...base, ...s, sig: s.sig.slice(0, 20) }, pub, { now: NOW });
  assert.strictEqual(r.code, 'sig_bad_length', JSON.stringify(r));
});

t('签名 64 字节但不是这个签名的 → bad_signature（长度对，内容错）', () => {
  const s = hb.signHeartbeat(base, privateKey);
  const r = hb.verifyHeartbeat({ ...base, ...s, sig: Buffer.alloc(64, 7).toString('base64url') }, pub, { now: NOW });
  assert.strictEqual(r.code, 'bad_signature', JSON.stringify(r));
});

t('字段含换行（边界注入）→ 签名阶段就拒绝', () => {
  assert.throws(() => hb.signHeartbeat({ ...base, host: 'a\nhost:evil' }, privateKey), /换行/);
});

t('缺字段 → canonicalize 拒绝', () => {
  assert.throws(() => hb.canonicalize({ name: 'x', ts: base.ts, host: base.host }), /缺失/);
});

console.log('\n📊 结果');
console.log(`  ${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log('\n❌ 心跳签名测试未通过');
  process.exit(1);
}
console.log('\n✅ 心跳签名模块全绿');
