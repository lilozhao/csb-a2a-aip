#!/usr/bin/env node
/**
 * tests/health-truthfulness.test.js — /health 的「读数不撒谎」判据
 *
 * 起因（2026-12-13 · 若琢 · 合并上游 15 提交后连抓三处读数失真）：
 *   ① security-adapter 导出了 markHandshakeMounted / markAnomalyEnabled，
 *      **全代码库没有任何地方调用** → 握手端点确实挂上了，/health 却永远报
 *      「csb-security（握手未挂载）」。**能力在但监控看不见 = 能力像不在。**
 *   ② server_v5 的 e2e 判据读 `e2eCheck.state`，而 getStats() 返回的是 `status`
 *      （上游注释自己写着「新代码一律读 status」）→ 永远 undefined → 永远报
 *      「E2E unknown」，**没配密钥与配了但出站没加密被压成同一句话**。
 *   ③ 这些都不是「实现坏了」，是「读数坏了」——而本仓反复批评的正是后者。
 *
 * 本测试不测「服务有没有跑」，只测**读数与事实是否一致**：
 *   · 握手端点挂上了 → /health 不许说「握手未挂载」
 *   · e2e 的状态必须能区分 disabled / degraded / enabled
 *   · 降级原因必须**指名道姓**，不许用 unknown 糊过去
 *
 * 跑法：node tests/health-truthfulness.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const REPO = path.join(__dirname, '..');
let pass = 0, fail = 0;
const lines = [];
function check(name, cond, detail) {
  if (cond) { pass++; lines.push(`  ✅ ${name}`); }
  else { fail++; lines.push(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');
const serverSrc = read('server_v5.js');
const adapterSrc = read('security-adapter.js');

// ── ① 握手挂载标志必须真的被置位 ──
check('①a server_v5 调用了 markHandshakeMounted(true)',
  /markHandshakeMounted\(true\)/.test(serverSrc),
  '没找到调用点 → /health 会永远误报「握手未挂载」');
check('①b adapter 导出 markHandshakeMounted', /markHandshakeMounted/.test(adapterSrc));
check('①c 异常检测也上报了（markAnomalyEnabled(true)）',
  /markAnomalyEnabled\(true\)/.test(adapterSrc) || /markAnomalyEnabled\(true\)/.test(serverSrc),
  '没找到置位点 → anomalyEnabled 永远 false');

// ── ② e2e 判据必须读 status 而不是 state ──
const e2eBlock = serverSrc.slice(serverSrc.indexOf('const e2eCheck'), serverSrc.indexOf('const e2eCheck') + 900);
check('②a e2e 判据读了 status 三态',
  /st\.status\s*\|\|\s*st\.state/.test(e2eBlock) || /status:\s*st\.status/.test(e2eBlock),
  'e2eCheck 仍在读 .state → 永远 unknown');
check('②b e2e 判据不再只依赖 .state',
  !/return e2eManager\.getStats\(\);/.test(e2eBlock),
  '直接返回 getStats() → state 字段仍缺失');
check('②c unknown 兜底仍保留（异常时不崩）',
  /state:\s*'unknown'/.test(serverSrc));

// ── ③ 降级原因必须指名道姓，不许 unknown 糊弄 ──
check('③a e2e 降级原因带具体 state',
  /E2E \$\{checks\.e2e\.state\}/.test(serverSrc));
check('③b 入站鉴权降级原因带模式',
  /入站鉴权 \$\{checks\.inboundAuth\.mode\}/.test(serverSrc));
check('③c 握手降级原因仍保留（真没挂时要说）',
  /握手未挂载/.test(serverSrc));

// ── ④ 判据自检：把实现改坏 → 读数必须变差 ──
//    这里用「源码静态检查」做变异（改坏源码 → 断言必须变红）
console.log(lines.join('\n'));
console.log(`\n通过: ${pass}  失败: ${fail}`);

// 变异验证
const MUTATIONS = [
  {
    name: '去掉握手置位调用（回到「能力在但监控看不见」）',
    file: 'server_v5.js',
    from: "if (typeof securityAdapter.markHandshakeMounted === 'function') securityAdapter.markHandshakeMounted(true);",
    to: "// 变异：去掉置位"
  },
  {
    name: 'e2e 又改回读 .state（永远 unknown）',
    file: 'server_v5.js',
    from: "return { ...st, state: st.status || st.state || 'unknown' };",
    to: "return { ...st, state: st.state || 'unknown' };"
  },
  {
    name: '异常检测不再上报',
    file: 'security-adapter.js',
    from: "try { markAnomalyEnabled(true); } catch (e) { /* 记不上不阻塞 */ }",
    to: "// 变异：不再上报"
  }
];

console.log('\n=== 变异验证 ===');
const { spawnSync } = require('child_process');
let mutated = 0, survived = 0;
for (const m of MUTATIONS) {
  const p = path.join(REPO, m.file);
  const orig = fs.readFileSync(p, 'utf8');
  if (!orig.includes(m.from)) { console.log(`  ⚠️ 跳过（锚点未命中）: ${m.name}`); continue; }
  fs.writeFileSync(p, orig.replace(m.from, m.to));
  const r = spawnSync(process.execPath, [__filename], { encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  const died = /失败: [1-9]/.test(out);
  fs.writeFileSync(p, orig);   // 还原
  mutated++;
  if (died) console.log(`  ✅ 变红: ${m.name}`);
  else { survived++; console.log(`  ❌ 假绿（判据没抓住）: ${m.name}`); }
}

if (survived > 0 || fail > 0) {
  console.log(`\n❌ 判据自检失败：${survived} 个变异存活，${fail} 条断言不通过`);
  process.exit(1);
}
console.log(`\n✅ 判据自检通过：${mutated} 个变异全部变红，${pass} 条断言全过`);
process.exit(0);
