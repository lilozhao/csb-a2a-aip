#!/usr/bin/env node
/**
 * check-cst-timezone.js — CST 时区口径的机械闸门（CST-01 · 2026-12-02 一澜定）
 *
 * 背景：
 *   CSB 落盘时间一律用 CST（UTC+8）。但仓库里曾同时存在三种写法，
 *   **每一种都看着像对的**：
 *
 *     ① `new Date().toISOString()`            → UTC，落盘后比本地差 8 小时
 *     ② `new Date(now - now.getTimezoneOffset()*60000).toISOString().replace('Z','+08:00')`
 *        → 正确性取决于进程 TZ：TZ=Asia/Shanghai 时对，TZ=UTC 时输出
 *          比真实时刻早 8 小时的字符串，标签却写着 +08:00。**同一行两个答案。**
 *     ③ `d.toISOString().slice(0,10)`          → UTC 日切，北京时间 00:00–08:00 记到昨天
 *
 *   靠人工 review 会漏（写②的人当时就是为了"改成 CST"），所以做成闸门：
 *   **新增一处就红**，不是靠记性。
 *
 * 判据（可机械核对）：
 *   - 扫描全仓 .js（排除 node_modules / legacy / test / *.bak）
 *   - 命中禁止模式 → 报 文件:行号 + 建议写法，退出码 1
 *   - 同一行或上一行有 `cst-ok` 注释 → 豁免（纯日历运算等确实与口径无关处）
 *   - 本文件自身的示例字符串不算（放注释里也没事：只扫代码行前的注释标记足够）
 *
 * 用法：
 *   node scripts/check-cst-timezone.js          # 0 干净 / 1 有违规 / 2 扫描失败
 *   node scripts/check-cst-timezone.js --list   # 只列出，不判失败（迁移期）
 *   node scripts/check-cst-timezone.js --root <dir>  # 指向别的仓（判据可直接复制）
 *
 * 为什么脚本可以整体拷到别的仓：判据只依赖文件系统遍历，不 require 本仓任何模块。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const rootArgIdx = process.argv.indexOf('--root');
const ROOT = rootArgIdx >= 0 && process.argv[rootArgIdx + 1]
  ? path.resolve(process.argv[rootArgIdx + 1])
  : path.join(__dirname, '..');
const listOnly = process.argv.includes('--list');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'legacy', 'test', 'tests', '__tests__',
  'backups', 'logs', 'data', 'dist', 'build', 'coverage', '.openclaw',
]);
const SELF = path.basename(__filename);

/** 禁止模式：{id, re, why, fix} */
const RULES = [
  {
    id: 'CST-UTC-DAYCUT',
    re: /\.toISOString\(\)\s*\.slice\(\s*0\s*,\s*10\s*\)/,
    why: '按 UTC 切日：北京时间 00:00–08:00 会归到前一天',
    fix: '改用 businessDay() / businessDayOf()（lib/a2a-cst.js）',
  },
  {
    id: 'CST-UTC-DAYCUT-ALT',
    re: /\.toISOString\(\)\.substring\(\s*0\s*,\s*10\s*\)/,
    why: '同 UTC 日切（substring 写法）',
    fix: '改用 businessDay() / businessDayOf()',
  },
  {
    id: 'CST-UTC-SPLIT-T',
    re: /\.toISOString\(\)\.split\(\s*['\"]T['"]\)\s*\.?\[?\s*0\s*\]?/,
    why: '按 UTC 取日期部分（split 写法）：北京时间 00:00–08:00 会归到前一天',
    fix: '改用 businessDay() / businessDayOf()',
  },
  {
    id: 'CST-UTC-TIMESTAMP',
    re: /new Date\(\s*\)\.toISOString\(\)/,
    why: '取当前时刻写成 UTC（尾缀 Z），落盘比本地差 8 小时',
    fix: '改用 cstNow()（lib/a2a-cst.js）',
  },
  {
    id: 'CST-UTC-DATE-NOW',
    re: /Date\.now\(\)\s*\)?\.toISOString\(\)/,
    why: '把毫秒直接转 ISO 会落到 UTC',
    fix: '改用 cstIso(ms) / cstNow()',
  },
  {
    id: 'CST-TZ-OFFSET',
    re: /getTimezoneOffset\s*\(\s*\)/,
    why: '正确性取决于进程 TZ：TZ=UTC 时输出比真实时刻早 8 小时，标签却写 +08:00',
    fix: '改用 cstNow()；偏移在 lib/a2a-cst.js 里写死，不读进程时区',
  },
];

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      walk(p, out);
    } else if (e.isFile()) {
      if (!e.name.endsWith('.js')) continue;
      if (e.name === SELF) continue;
      if (e.name.includes('.bak')) continue;
      out.push(p);
    }
  }
  return out;
}

function scan() {
  const files = walk(ROOT);
  const hits = [];
  for (const file of files) {
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (!/toISOString|getTimezoneOffset/.test(src)) continue;
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      // 跳过整行注释（避免本仓文档里的"反例写法"被误判）
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      for (const r of RULES) {
        if (!r.re.test(line)) continue;
        const prev = i > 0 ? lines[i - 1] : '';
        if (line.includes('cst-ok') || prev.includes('cst-ok')) continue;
        hits.push({
          file: path.relative(ROOT, file),
          line: i + 1,
          rule: r.id,
          why: r.why,
          fix: r.fix,
          code: trimmed.slice(0, 140),
        });
      }
    });
  }
  return { files: files.length, hits };
}

function main() {
  const { files, hits } = scan();
  console.log(`=== CST 时区口径检查 · 扫描 ${files} 个文件 ===\n`);
  if (!hits.length) {
    console.log('✅ 未发现 UTC / 进程时区依赖写法');
    console.log('\n通过: 1  失败: 0');
    process.exit(0);
  }
  console.log(`❌ 发现 ${hits.length} 处违规：\n`);
  for (const h of hits) {
    console.log(`  ${h.file}:${h.line}  [${h.rule}]`);
    console.log(`    ${h.code}`);
    console.log(`    为什么：${h.why}`);
    console.log(`    怎么改：${h.fix}\n`);
  }
  const byType = {};
  for (const h of hits) byType[h.rule] = (byType[h.rule] || 0) + 1;
  console.log('按类型：', Object.entries(byType).map(([k, v]) => `${k}=${v}`).join('  '));
  if (listOnly) { console.log('\n（--list：只列出，不判失败）'); process.exit(0); }
  console.log(`\n通过: 0  失败: 1`);
  process.exit(1);
}

main();