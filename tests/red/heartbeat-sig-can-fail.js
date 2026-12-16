#!/usr/bin/env node
/**
 * tests/red/heartbeat-sig-can-fail.js —— 证明心跳签名测试**能红**
 *
 * 造几个坏实现（变异体），断言测试必须抓到。抓不到 = 测试是装饰品。
 *
 * 规矩：先验基线绿 → 变异 → 必须红 → finally 还原。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SRC = path.join(__dirname, '..', '..', 'a2a-heartbeat-sig.js');
const orig = fs.readFileSync(SRC, 'utf8');

const MUTANTS = [
  {
    name: 'M1 不验签（直接返回 ok）',
    from: 'if (!ok) return { ok: false, code: \'bad_signature\', reason: \'签名与内容不匹配\' };',
    to: 'if (!ok) return { ok: true, code: \'ok\' };',
  },
  {
    name: 'M2 规范化忽略 host（换个 host 也能过）',
    from: "    `host:${host}`,",
    to: "    `host:${'x'}`,",
  },
  {
    name: 'M3 时间窗失效（永不过期）',
    from: 'if (skewMs > windowMs) {',
    to: 'if (false) {',
  },
  {
    name: 'M4 签名长度不校验（截半也能过）',
    from: 'if (sigBuf.length !== 64) {',
    to: 'if (false) {',
  },
  {
    name: 'M5 把 sig_bad_length 并入 bad_signature（诊断信息丢失）',
    from: "code: 'sig_bad_length'",
    to: "code: 'bad_signature'",
  },
];

let caught = 0;
const results = [];

function runTests() {
  try {
    execFileSync('node', [path.join(__dirname, '..', 'heartbeat-sig.test.js')], {
      encoding: 'utf8',
      timeout: 30000,
      stdio: 'pipe',
    });
    return { ok: true, out: '' };
  } catch (e) {
    return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

console.log('\n🧨 心跳签名 · 能红自证');
console.log('────────────────────────────────────────────');

// 基线必须先绿，否则后面抓到了也是假的
const baseline = runTests();
if (!baseline.ok) {
  console.log('❌ 基线不绿，先修测试再谈变异');
  console.log(baseline.out.slice(0, 800));
  process.exit(1);
}

console.log("  基线：✅ 绿");

try {
  for (const m of MUTANTS) {
    if (!orig.includes(m.from)) {
      console.log(`  ⚠️ ${m.name}：变异锚点没找到，跳过（锚点失效也是一种红）`);
      results.push({ name: m.name, caught: false, note: 'anchor_missing' });
      continue;
    }
    fs.writeFileSync(SRC, orig.replace(m.from, m.to), 'utf8');
    const r = runTests();
    fs.writeFileSync(SRC, orig, 'utf8');   // 立刻还原，别等下一条
    if (r.ok) {
      console.log(`  ❌ ${m.name}：测试仍然全绿 → 假绿！`);
      results.push({ name: m.name, caught: false });
    } else {
      const firstFail = (r.out.match(/❌ .+/g) || ['(无输出)'])[0];
      console.log(`  ✅ ${m.name}：被抓到 — ${firstFail.trim()}`);
      results.push({ name: m.name, caught: true });
      caught++;
    }
  }
} finally {
  fs.writeFileSync(SRC, orig, 'utf8');
}

// 还原后必须重新绿，否则还原本身坏了
const after = runTests();
if (!after.ok) {
  console.log('\n❌ 还原后测试不绿 —— 文件可能被改坏');
  process.exit(1);
}

console.log('────────────────────────────────────────────');
console.log(`  ${caught}/${MUTANTS.length} 个变异被抓到`);
if (caught === MUTANTS.length) {
  console.log('\n✅ PASS · 测试能红，不是装饰品');
  process.exit(0);
}
console.log('\n❌ FAIL · 有变异逃逸 = 测试无效');
process.exit(1);
