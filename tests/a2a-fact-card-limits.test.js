'use strict';
/**
 * a2a-fact-card-limits.test.js — 事实卡注入上限：可配 + 按行切 + 不静默截断
 *
 * ── 为什么有这个文件（2026-11-29 自查）───────────────────────────
 * 事实卡上限此前是**写死的 700 字**，且截断方式是 `slice(0, 700)` —— **切半行**。
 * 后果有两个，都真实发生过：
 *   ① 上限不可配：明德把 Layer 3 从 3000 抬到 3600 时，事实卡仍卡在 700，
 *      没人能说清「700 是谁定的」；
 *   ② 切半行会切坏链接/表格/代码块。2026-11-29 自审记录：初版 1500 字的事实卡
 *      被截掉尾部链接 —— 尾部往往正是「关键指针」。
 *
 * 本文件锁住：
 *   ① 默认行为不变（700 / 2500 / 3000 / 3600）
 *   ② 上限可配（环境变量）
 *   ③ 截断**按行**切，不切半行
 *   ④ 截断时**如实报出**丢了多少行 / 多少字
 *   ⑤ 判据自检：把按行切改回切半行 → 必须变红
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const LAYERED = path.join(REPO, 'a2a-layered-prompt.js');

function freshRequire(env = {}) {
  for (const k of Object.keys(require.cache)) {
    if (k.includes('a2a-layered-prompt')) delete require.cache[k];
  }
  const prev = {};
  for (const [k, v] of Object.entries(env)) { prev[k] = process.env[k]; process.env[k] = v; }
  const mod = require(LAYERED);
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  return mod;
}

test('默认上限不变：事实卡 700 / L1 2500 / L2 3000 / L3 3600', () => {
  const mod = freshRequire();
  assert.strictEqual(mod.LIMITS.factCard, 700);
  assert.strictEqual(mod.LIMITS.layer1, 2500);
  assert.strictEqual(mod.LIMITS.layer2, 3000);
  assert.strictEqual(mod.LIMITS.layer3, 3600);
});

test('上限可配（环境变量）', () => {
  const mod = freshRequire({ A2A_FACT_CARD_MAX_CHARS: '1200', A2A_PROMPT_MAX_L3: '4200' });
  assert.strictEqual(mod.LIMITS.factCard, 1200);
  assert.strictEqual(mod.LIMITS.layer3, 4200);
});

test('非法上限回落到默认值（不因为手滑写错就变成 0 或 NaN）', () => {
  const mod = freshRequire({ A2A_FACT_CARD_MAX_CHARS: 'abc', A2A_PROMPT_MAX_L1: '-5' });
  assert.strictEqual(mod.LIMITS.factCard, 700, '非法值应回落默认');
  assert.strictEqual(mod.LIMITS.layer1, 2500, '负数应回落默认');
});

test('截断按行切：不切半行', () => {
  const mod = freshRequire();
  const text = 'AAAA\nBBBB\nCCCC\nDDDD';
  const cut = mod.truncateByLines(text, 10);
  assert.strictEqual(cut.truncated, true);
  assert.strictEqual(cut.text, 'AAAA\nBBBB', `应保留前两整行，实际 ${JSON.stringify(cut.text)}`);
  assert.ok(!cut.text.includes('CC'), '不该出现半行 C');
});

test('截断时如实报出丢了多少行 / 多少字（不静默吃尾巴）', () => {
  const mod = freshRequire();
  const text = 'AAAA\nBBBB\nCCCC';
  const cut = mod.truncateByLines(text, 9);
  assert.strictEqual(cut.truncated, true);
  assert.strictEqual(cut.droppedLines, 1);
  assert.strictEqual(cut.droppedChars, text.length - cut.text.length);
  assert.ok(cut.droppedChars > 0, '丢了多少字必须说得出来');
});

test('不超限时不截断（零损耗）', () => {
  const mod = freshRequire();
  const cut = mod.truncateByLines('AAA\nBBB', 100);
  assert.strictEqual(cut.truncated, false);
  assert.strictEqual(cut.text, 'AAA\nBBB');
  assert.strictEqual(cut.droppedChars, 0);
});

test('端到端：超长事实卡注入时被按行截断，且提示语写明丢了多少', () => {
  // 造一个实例上下文目录，事实卡写很长
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-facts-'));
  const lines = [];
  for (let i = 0; i < 200; i++) lines.push(`- 事实 ${i}：这是一条用于测试截断口径的事实条目，编号 ${i}`);
  fs.writeFileSync(path.join(dir, '06-facts.md'), '# 事实\n' + lines.join('\n'), 'utf8');

  const script = `
    const m = require(${JSON.stringify(LAYERED)});
    const identity = { name: '测试', description: '测试', emoji: '🧪' };
    const p = m.build(identity, { layer: 1 });
    process.stdout.write(JSON.stringify({ len: p.length, head: p.slice(0, 200), tail: p.slice(-300) }));
  `;
  const r = spawnSync('node', ['-e', script], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, A2A_CONTEXTS_DIR: dir, A2A_FACT_CARD_MAX_CHARS: '400' },
  });
  assert.strictEqual(r.status, 0, `构建失败：${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.match(out.tail, /已截断/, '截断时必须留痕，不能静默');
  assert.match(out.tail, /丢掉 \d+ 行/, '必须报出丢了几行');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('判据自检：把「按行切」改回「切半行」→ 必须变红', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-mut-'));
  const src = fs.readFileSync(LAYERED, 'utf8');
  const mutated = src.replace(
    'const out = kept.join(\'\\n\');',
    'const out = text.slice(0, maxChars);' // 退回旧的切半行
  );
  assert.notStrictEqual(mutated, src, '变异没生效：找不到 kept.join');
  const mutPath = path.join(dir, 'a2a-layered-prompt.js');
  fs.writeFileSync(mutPath, mutated, 'utf8');

  const script = `
    const m = require(${JSON.stringify(mutPath)});
    const cut = m.truncateByLines('AAAA\\nBBBB\\nCCCC', 10);
    process.stdout.write(JSON.stringify(cut));
  `;
  const r = spawnSync('node', ['-e', script], { encoding: 'utf8', timeout: 20000 });
  const cut = JSON.parse(r.stdout);
  assert.notStrictEqual(cut.text, 'AAAA\nBBBB', '变异后变成切半行 → 说明本判据真的在盯「按行切」');

  fs.rmSync(dir, { recursive: true, force: true });
});
