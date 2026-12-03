#!/usr/bin/env node
/**
 * usage-tracker.js — LLM Token 用量埋点(2026-09-12 启用)
 *
 * 目的: 为 A 方案 token 优化收集一周画像,不动业务逻辑,只追加观测。
 *
 * 写入格式(JSONL,每行一条):
 *   {
 *     ts:        ISO 时间,
 *     adapter:   'openclaw' | 'hermes' | 'openai' | 'direct',
 *     agent:     identity.name || '?',
 *     sysLen:    systemPrompt 字符数,
 *     userLen:   userMessage 字符数,
 *     completionLen: completion 字符数,
 *     estTotalTokens: 粗估总 token(中英文混合按 1.6 字符/token),
 *     ok:        true/false(是否成功)
 *   }
 *
 * 关闭: 设环境变量 A2A_USAGE_TRACKER=off
 */

const fs = require('fs');
const path = require('path');
const { cstNow } = require('./lib/a2a-cst');   // CST-01 (2026-12-02) 落盘时间一律 CST

const LOG_DIR = process.env.A2A_USAGE_LOG_DIR
  || path.join(__dirname, 'logs');
const ENABLED = (process.env.A2A_USAGE_TRACKER || 'on') !== 'off';

function todayFile() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return path.join(LOG_DIR, `llm-usage-${y}-${m}-${day}.jsonl`);
}

/**
 * 记录一次 LLM 调用
 * @param {object} info
 *   - adapter: string
 *   - identity: object(含 name)
 *   - systemPrompt: string
 *   - userMessage: string
 *   - completion: string|null
 *   - ok: boolean
 */
function track(info) {
  if (!ENABLED) return;

  const sysLen = (info.systemPrompt || '').length;
  const userLen = (info.userMessage || '').length;
  const completionLen = (info.completion || '').length;

  // 粗估 token: 中英混合按 ~1.6 字符/token(经验值,只为画像排序用)
  const estTotalTokens = Math.round((sysLen + userLen + completionLen) / 1.6);

  const entry = {
    ts: cstNow(),
    adapter: info.adapter || '?',
    agent: info.identity?.name || '?',
    sysLen,
    userLen,
    completionLen,
    estTotalTokens,
    ok: !!info.ok,
  };

  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(todayFile(), JSON.stringify(entry) + '\n');
  } catch (e) {
    // 埋点失败不能影响主流程,只打到 console
    console.error('[UsageTracker] 写入失败:', e.message);
  }
}

module.exports = { track };