#!/usr/bin/env node
/**
 * test-cst-timezone.js — CST 口径（CST-01 · 2026-12-02 一澜定）回归测试
 *
 * 测什么：
 *   T1 本仓当前通过闸门（exit 0）
 *   T2 造 `new Date().toISOString()` → exit 1 且点名文件
 *   T3 造 `getTimezoneOffset()` → exit 1（"我已经改成 CST 了"的陷阱写法）
 *   T4 造 `toISOString().slice(0,10)` → exit 1（UTC 日切）
 *   T5 合法写法 + `cst-ok` 豁免 → exit 0（不许误伤纯日历运算）
 *   T6 判据自检：把闸门正则改坏 → T2/T3 必须由红转绿（证明命中来自那两条规则）
 *   T7 cstNow() 输出 +08:00 且不带 Z
 *   T8 businessDayOf 在 CST 00:00–08:00 不为 UTC 前一天
 *   T9 三个进程时区跑同一时刻，输出逐字相同（不读进程 TZ）
 */

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const GATE = path.join(REPO, 'scripts', 'check-cst-timezone.js');
const { cstNow, cstIso, businessDayOf } = require('../lib/a2a-cst');

function runGate(root, extraArgs = []) {
  const r = spawnSync(process.execPath, [GATE, '--root', root, ...extraArgs], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function mkRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cst-gate-'));
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

test('T1 本仓通过闸门（exit 0）', () => {
  const r = runGate(REPO);
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /未发现 UTC/);
});

test('T2 new Date().toISOString() → exit 1 且点名文件', () => {
  const dir = mkRepo({ 'lib/bad.js': 'const t = new Date().toISOString();\n' });
  const r = runGate(dir);
  assert.strictEqual(r.status, 1, r.out);
  assert.match(r.out, /bad\.js/);
  assert.match(r.out, /CST-UTC-TIMESTAMP/);
});

test('T3 getTimezoneOffset() → exit 1', () => {
  const dir = mkRepo({ 'lib/bad.js': 'const o = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();\n' });
  const r = runGate(dir);
  assert.strictEqual(r.status, 1, r.out);
  assert.match(r.out, /CST-TZ-OFFSET/);
});

test('T4 toISOString().slice(0,10) → exit 1', () => {
  const dir = mkRepo({ 'lib/bad.js': 'const d = new Date().toISOString().slice(0, 10);\n' });
  const r = runGate(dir);
  assert.strictEqual(r.status, 1, r.out);
  assert.match(r.out, /CST-UTC-DAYCUT/);
});

test('T5 合法写法 + cst-ok 豁免 → exit 0（不许误伤）', () => {
  const dir = mkRepo({
    'lib/ok.js': [
      "const { cstNow, businessDay } = require('./a2a-cst');",
      'const a = cstNow();',
      'const b = businessDay();',
      '// cst-ok: 纯日历加减，与"此刻属于哪一天"无关',
      "const c = new Date('2026-01-01T12:00:00Z').toISOString().slice(0, 10);",
    ].join('\n'),
  });
  const r = runGate(dir);
  assert.strictEqual(r.status, 0, r.out);
});

test('T6 判据自检：把闸门正则改坏 → 违规样本必须转绿', () => {
  const dir = mkRepo({ 'lib/bad.js': 'const t = new Date().toISOString();\n' });
  const gateCopy = path.join(dir, 'gate.js');
  // 把两条关键规则改成永不匹配
  const src = fs.readFileSync(GATE, 'utf8')
    .replace(/re: \/new Date\\\(\\s\*\\\)\\\.toISOString\\\(\\\)\//, 're: /NEVER_MATCH_XXX/')
    .replace(/re: \/getTimezoneOffset\\s\*\\\(\\s\*\\\)\//, 're: /NEVER_MATCH_YYY/');
  assert.notStrictEqual(src, fs.readFileSync(GATE, 'utf8'), '变异没生效：正则没匹配到源码');
  fs.writeFileSync(gateCopy, src);
  const r = spawnSync(process.execPath, [gateCopy, '--root', dir], { encoding: 'utf8' });
  // 变异后应只剩 DAYCUT 之外没有命中 → bad.js 里只有一条 new Date().toISOString()，
  // 两条规则都被改坏 → 必须 exit 0
  assert.strictEqual(r.status, 0, `变异后仍报红，说明命中不是来自这两条正则（判据无效）\n${r.stdout}${r.stderr}`);
});

test('T7 cstNow() 输出带 +08:00、不带 Z', () => {
  const s = cstNow();
  assert.match(s, /\+08:00$/);
  assert.ok(!s.endsWith('Z'));
  assert.ok(Math.abs(Date.parse(s) - Date.now()) < 5000, 'cstNow 与真实时刻差超过 5s');
});

test('T8 CST 00:30 的业务日 = 当天，不是 UTC 前一天', () => {
  // 2026-03-01 00:30 CST == 2026-02-28 16:30 UTC
  const ms = Date.parse('2026-02-28T16:30:00Z');
  assert.strictEqual(businessDayOf(ms), '2026-03-01');
});

test('T9 三个进程时区跑同一时刻，输出逐字相同', () => {
  const ms = Date.parse('2026-07-15T10:20:30Z');
  const script = `console.log(require(${JSON.stringify(path.join(REPO, 'lib', 'a2a-cst'))}).cstIso(${ms}))`;
  const outs = ['UTC', 'Asia/Shanghai', 'America/New_York'].map((tz) => {
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, TZ: tz } });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout.trim();
  });
  assert.strictEqual(new Set(outs).size, 1, `不同 TZ 得到不同结果：${JSON.stringify(outs)}`);
  assert.strictEqual(outs[0], '2026-07-15T18:20:30.000+08:00');
});