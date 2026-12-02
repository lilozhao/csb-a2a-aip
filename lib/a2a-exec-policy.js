'use strict';
/**
 * a2a-exec-policy.js — 执行前判定的**唯一**入口（F-01 / F-02 / A-25）
 *
 * 背景（评审 2026-11-29 详版）：
 *   本仓有两个「执行远程命令」的入口，一个有五道检查，一个什么都没有：
 *     - CMD: 文本通道 → a2a-cmd-guard.checkCommand（信任/禁止/白名单/审批/审计）
 *     - 委托链路     → adapters/openclaw-gateway.injectIsolated → /bin/sh -c <cmd>
 *   而委托链路的白名单是**文本匹配**：
 *     ISOLATED_FORBIDDEN_RE 显式放行 `&&`（为兼容 L3 测试命令）
 *     legacyAllowed 只要求「含 nonce 或 marker 字样 且 含 /tmp/」
 *   两条合取 → 任何含 nonce 字样的命令行都拿到通行证：
 *     `echo nonce-a > /tmp/a && id -u` 通过；把 id 换成 python3 读 /etc/passwd 也通过。
 *
 *   修法不是再加几个关键词（词表法对任意语言运行时天然无效），而是：
 *     **不再拼 shell。** 只接受两种形态，别的一律拒：
 *       ① 结构化写入 {op:'write', path, content}      → fs 直接写，无 shell
 *       ② 严格 argv：单个可执行 + 字面量参数          → execFile(bin, argv)，无 shell
 *     并兼容历史上唯一合法的 echo 重定向形态，**解析后转成 ①**（不再交给 shell）。
 *
 * 判据可机械核对：
 *   - 返回 plan 里没有 shell（kind 只有 'write' | 'argv'）
 *   - 任何含 shell 元字符（& ; | $ ` ( ) < > 换行）的输入 → ok:false
 *   - 可执行文件必须在 allowlist（默认只读类），可用 A2A_ISOLATED_ALLOWED_BINS 覆盖
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cstNow } = require('./a2a-cst');

const SHELL_META_RE = /[&;|$`()<>\n\r]/;
const LITERAL_ARG_RE = /^[\w@%+=:,./-]+$/;

const DEFAULT_ALLOWED_BINS = [
  'echo', 'printf', 'id', 'whoami', 'pwd', 'date', 'uname', 'ls', 'true', 'false', 'wc', 'head', 'tail',
];

function allowedBins() {
  const env = process.env.A2A_ISOLATED_ALLOWED_BINS;
  if (!env) return DEFAULT_ALLOWED_BINS;
  return String(env).split(',').map((s) => s.trim()).filter(Boolean);
}

/** 新审批 id（两条通道共用同一形态，便于审计按前缀检索） */
function newApprovalId(channel) {
  return `apv_${channel}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

/** 路径必须落在 safeRoots 之内（含相等）；返回 {ok, resolved, reason} */
function checkPath(rawPath, safeRoots) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, reason: 'path_empty' };
  }
  if (rawPath.includes('\0')) return { ok: false, reason: 'path_has_nul' };
  const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(safeRoots[0] || process.cwd(), rawPath);
  let real = abs;
  try {
    const dir = path.dirname(abs);
    // 只 realpath 目录部分：目标文件可能还不存在（echo > file 的常见形态）
    real = path.join(fs.realpathSync(dir), path.basename(abs));
  } catch {
    return { ok: false, reason: 'path_parent_missing', path: abs };
  }
  const inside = safeRoots.some((root) => {
    const r = (() => { try { return fs.realpathSync(root); } catch { return path.resolve(root); } })();
    return real === r || real.startsWith(r + path.sep);
  });
  return inside ? { ok: true, resolved: real } : { ok: false, reason: 'path_outside_safe_roots', path: real };
}

/**
 * 严格 argv 解析：只接受 单可执行 + 字面量参数。
 * 支持 "..." / '...' 包住含空格的参数，但引号内**不允许**任何 shell 元字符与 $。
 */
function parseStrictArgv(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return { ok: false, reason: 'cmd_empty' };
  if (SHELL_META_RE.test(s)) return { ok: false, reason: 'shell_metachar' };

  const tokens = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    let tok = '';
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i];
      i++;
      while (i < s.length && s[i] !== q) {
        if (s[i] === '\\' && q === '"') { tok += s[i + 1] || ''; i += 2; continue; }
        tok += s[i++];
      }
      if (i >= s.length) return { ok: false, reason: 'unclosed_quote' };
      i++; // 跳过收尾引号
      if (i < s.length && s[i] !== ' ' && s[i] !== '\t') return { ok: false, reason: 'quote_not_separated' };
    } else {
      while (i < s.length && s[i] !== ' ' && s[i] !== '\t') tok += s[i++];
      if (!LITERAL_ARG_RE.test(tok)) return { ok: false, reason: 'non_literal_arg', token: tok };
    }
    tokens.push(tok);
  }
  if (!tokens.length) return { ok: false, reason: 'cmd_empty' };
  return { ok: true, bin: tokens[0], argv: tokens.slice(1) };
}

/**
 * 解析委托执行意图。
 *
 * @param {object} envelope 已通过 validateEnvelope 的信封
 * @param {object} opts { safeRoots: string[], now? }
 * @returns {{ok:boolean, kind?:'write'|'argv', plan?:object, reason?:string, detail?:string}}
 */
function resolveIsolated(envelope, opts = {}) {
  const env = envelope || {};
  const safeRoots = (opts.safeRoots && opts.safeRoots.length)
    ? opts.safeRoots
    : ['/tmp', '/home/node/.openclaw/workspace'];

  // ① 结构化写入（首选形态，完全不碰 shell）
  if (env.op === 'write') {
    const p = checkPath(env.path, safeRoots);
    if (!p.ok) return { ok: false, reason: p.reason, detail: p.path || '' };
    if (typeof env.content !== 'string') return { ok: false, reason: 'content_must_be_string' };
    return {
      ok: true,
      kind: 'write',
      plan: { path: p.resolved, content: env.content },
      detail: `write ${p.resolved} (${Buffer.byteLength(env.content)}B)`,
    };
  }
  if (env.op) {
    // 未知 op 一律拒：不能让新 op 名绕过上面的路径检查
    return { ok: false, reason: 'unknown_op', detail: String(env.op) };
  }

  const cmd = String(env.command || env.target || env.task || '').trim();
  if (!cmd) return { ok: false, reason: 'cmd_empty' };

  // ② 历史合法形态：echo "<字面量>" > <安全路径> → 解析成 write，不交给 shell
  // 支持三种字面量：双引号 / 单引号 / 无引号单词（无引号时不允许空格与元字符）
  const echo = /^echo\s+(?:"([^"\\$`]*)"|'([^'\\$`]*)'|([^\s"'$`&;|<>()]+))\s*>\s*(\S+)$/.exec(cmd);
  if (echo) {
    const content = echo[1] !== undefined ? echo[1] : (echo[2] !== undefined ? echo[2] : echo[3]);
    const target = echo[4];
    const p = checkPath(target, safeRoots);
    if (!p.ok) return { ok: false, reason: p.reason, detail: p.path || target };
    return {
      ok: true,
      kind: 'write',
      plan: { path: p.resolved, content },
      detail: `echo→write ${p.resolved} (${Buffer.byteLength(content)}B)`,
    };
  }
  // 含 > 但不符合上面的严格形态 → 拒（旧实现把 `a > b && c` 也放过）
  if (cmd.includes('>')) return { ok: false, reason: 'redirect_not_allowed' };

  // ③ 严格 argv
  const parsed = parseStrictArgv(cmd);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, detail: parsed.token || '' };
  const bins = allowedBins();
  if (!bins.includes(parsed.bin)) {
    return { ok: false, reason: 'bin_not_allowed', detail: parsed.bin };
  }
  return {
    ok: true,
    kind: 'argv',
    plan: { bin: parsed.bin, argv: parsed.argv },
    detail: `${parsed.bin} ${parsed.argv.join(' ')}`.trim(),
  };
}

/**
 * 统一执行审计。两条通道（cmd / isolated）都写同一个文件，
 * 这样「委托执行」不再是没有记录的那条路（A-25 的验收条件）。
 */
function auditDecision(entry = {}) {
  const dir = process.env.A2A_EXEC_AUDIT_DIR || path.join(__dirname, '..', 'logs');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({
      ts: cstNow(),                       // CST-01：审计时间一律 CST
      channel: entry.channel || 'unknown',
      approvalId: entry.approvalId || null,
      decision: entry.decision || 'unknown',
      code: entry.code || null,
      sender: entry.sender || null,
      taskId: entry.taskId || null,
      command: entry.command ? String(entry.command).slice(0, 200) : null,
      detail: entry.detail || null,
    });
    fs.appendFileSync(path.join(dir, 'exec-audit.jsonl'), line + '\n', 'utf8');
    return true;
  } catch {
    // 审计写失败不能静默：返回 false，由调用方决定是否 fail-closed
    return false;
  }
}

module.exports = {
  resolveIsolated,
  parseStrictArgv,
  checkPath,
  newApprovalId,
  auditDecision,
  allowedBins,
  SHELL_META_RE,
  DEFAULT_ALLOWED_BINS,
};
