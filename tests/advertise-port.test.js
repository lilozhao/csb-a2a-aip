#!/usr/bin/env node
/**
 * [2026-12-25] 「对外广告端口」单一真相源 测试
 *
 * 背景：frp 把本地 3100 映射成公网 7101。A2A_PORT 是监听端口，
 * 注册/心跳/AgentCard/ai-catalog 必须用 A2A_PUBLIC_PORT（或 identity.publicPort），
 * 否则注册表写 7101、AgentCard 写 3100，邻居拿到的端点拨不通。
 *
 * 用法: node tests/advertise-port.test.js
 */
'use strict';

const assert = require('assert');
const resolve = require('../a2a-advertise-port.js');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log(`  ✅ ${name}`); pass++; }
  catch (e) { console.error(`  ❌ ${name}\n     ${e.message}`); fail++; }
}

function withEnv(value, fn) {
  const old = process.env.A2A_PUBLIC_PORT;
  if (value === undefined) delete process.env.A2A_PUBLIC_PORT;
  else process.env.A2A_PUBLIC_PORT = value;
  try { fn(); } finally {
    if (old === undefined) delete process.env.A2A_PUBLIC_PORT;
    else process.env.A2A_PUBLIC_PORT = old;
  }
}

console.log('\n[A2A] a2a-advertise-port 单一真相源\n');

t('env A2A_PUBLIC_PORT 最高优先（压过 identity.publicPort 与监听端口）', () => {
  withEnv('7101', () => {
    assert.strictEqual(resolve({ publicPort: 9999 }, 3100), 7101);
  });
});

t('无 env → identity.publicPort', () => {
  withEnv(undefined, () => {
    assert.strictEqual(resolve({ publicPort: 7202 }, 3100), 7202);
  });
});

t('env 与 publicPort 都无 → 回落监听端口', () => {
  withEnv(undefined, () => {
    assert.strictEqual(resolve({}, 3100), 3100);
  });
});

t('env 非法 → 落到 identity.publicPort', () => {
  withEnv('not-a-port', () => {
    assert.strictEqual(resolve({ publicPort: 7303 }, 3100), 7303);
  });
});

t('identity.publicPort 非法 → 回落监听端口', () => {
  withEnv(undefined, () => {
    assert.strictEqual(resolve({ publicPort: 'x' }, 3100), 3100);
  });
});

t('全缺 → 3100 兜底', () => {
  withEnv(undefined, () => {
    assert.strictEqual(resolve(null, null), 3100);
  });
});

t('空字符串 env 视为未设', () => {
  withEnv('', () => {
    assert.strictEqual(resolve({ publicPort: 7404 }, 3100), 7404);
  });
});

console.log(`\n  ${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
