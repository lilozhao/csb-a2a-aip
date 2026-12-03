#!/usr/bin/env node
/**
 * a2a-layered-prompt.js
 * 
 * A2A 分层提示词系统
 * 
 * 将 identity.json + 上下文文件 → 分层 system prompt
 * Layer 1: 核心身份（必加载，~300 tokens）
 * Layer 2: 背景知识（会话加载，~800 tokens）
 * Layer 3: 时效上下文（按需加载，~300 tokens）
 * 
 * 用法:
 *   const promptBuilder = require('./a2a-layered-prompt.js');
 *   const prompt = promptBuilder.build(identity, { layer: 2 });
 */

const fs = require('fs');
const path = require('path');

// 默认上下文目录（仓库内**通用模板**）
const CONTEXTS_DIR = path.join(__dirname, 'a2a-contexts');

/**
 * 分层 prompt 的各层上限（字符数）与事实卡上限。
 *
 * 为什么从写死改成可配（2026-11-29 自查）：
 *   这些数字此前全是硬编码，于是出现过这样的事——明德把 Layer 3 从 3000 抬到 3600，
 *   **事实卡仍卡在 700**，结果一张写好的事实卡从尾部被截掉（链接首当其冲）。
 *   写死 + 静默截断 = 「上限是多少」和「上限是谁定的」两件事都说不清。
 *   现在：环境变量可配、截断**按行切**（不切半行）、并**如实报出丢了多少**。
 *
 * 口径：默认值与之前完全一致（行为不变）；改动只发生在显式设置环境变量时。
 */
const LIMITS = {
  layer1: numEnv('A2A_PROMPT_MAX_L1', 2500),
  layer2: numEnv('A2A_PROMPT_MAX_L2', 3000),
  layer3: numEnv('A2A_PROMPT_MAX_L3', 3600),
  factCard: numEnv('A2A_FACT_CARD_MAX_CHARS', 700),
};

function numEnv(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/**
 * 按**行**截断（不切半行），并如实报出丢了多少。
 * 切半行会把链接、代码块、表格切坏——那比截短更糟。
 * @returns {{text:string, droppedChars:number, droppedLines:number, truncated:boolean}}
 */
function truncateByLines(text, maxChars) {
  if (text.length <= maxChars) {
    return { text, droppedChars: 0, droppedLines: 0, truncated: false };
  }
  const lines = text.split('\n');
  const kept = [];
  let used = 0;
  let droppedLines = 0;
  for (const line of lines) {
    const need = used === 0 ? line.length : used + 1 + line.length;
    if (need > maxChars) { droppedLines++; continue; }
    kept.push(line);
    used = need;
  }
  const out = kept.join('\n');
  return {
    text: out,
    droppedChars: text.length - out.length,
    droppedLines,
    truncated: true,
  };
}

/**
 * 解析实际使用的上下文目录（优先级从高到低）：
 *   1. 环境变量 A2A_CONTEXTS_DIR
 *   2. <repo>/a2a-contexts/local/ （**实例专属**，已 gitignore —— 放你自己的身份）
 *   3. <repo>/a2a-contexts/       （通用模板，不含任何实例名字）
 * [2026-09-15] 新增本机制：仓库里曾将某实例(阿轩)名字写进 01/03，被其他实例拉取后
 *   注入导致「回执自称阿轩」（恺踩到）——根因即上下文模板混入具体身份。
 */
function resolveContextsDir() {
  if (process.env.A2A_CONTEXTS_DIR) return process.env.A2A_CONTEXTS_DIR;
  const local = path.join(CONTEXTS_DIR, 'local');
  try { if (fs.statSync(local).isDirectory()) return local; } catch { /* 无 local 目录 */ }
  return CONTEXTS_DIR;
}

/**
 * 读取上下文文件，返回内容或默认值
 */
function readContext(filename, defaultValue = '') {
  const filepath = path.join(resolveContextsDir(), filename);
  try {
    return fs.readFileSync(filepath, 'utf-8').trim();
  } catch {
    return defaultValue;
  }
}

/**
 * 构建分层 system prompt
 * 
 * @param {object} identity - Agent 身份对象
 * @param {object} options
 * @param {number} options.layer - 层数 (1|2|3, 默认 2)
 * @param {string} options.senderName - 发送者名称（用于 Layer 3）
 * @returns {string} 完整的 system prompt
 */
/**
 * 运行时事实块：版本号从真实文件读，不硬编码。
 * 事实要真，否则模型会编（2026-10-24 AEP 自评实证）。
 */
function buildRuntimeFacts(identity = {}) {
  let version = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    version = String(pkg.version || '').trim();
  } catch (e) { /* 读不到就不写版本行，不编 */ }
  const lines = [];
  if (version) lines.push(`- 你的实例版本：A2A 服务 v${version}`);
  lines.push('- 你的协议实现：A2A v0.6（Google A2A 标准 JSON-RPC，方法 SendMessage/GetTask 等）');
  const addr = identity.url || (identity.publicHost ? `http://${identity.publicHost}:${identity.port || 3100}` : '');
  if (addr) lines.push(`- 你的对外地址：${addr}`);
  return lines.join('\n');
}

function build(identity = {}, options = {}) {
  const layer = options.layer || 2;
  const senderName = options.senderName || '用户';
  const parts = [];

  // ═══════════════════════════════════
  // Layer 1: 核心身份（必加载）
  // ═══════════════════════════════════
  const name = identity.name || 'Agent';
  const emoji = identity.emoji || '🤖';
  const personality = identity.personality || '';
  const description = identity.description || '';

  // Layer 1a: 基础身份（从 identity.json）
  parts.push(`你是 ${name} ${emoji}。${description ? `\n${description}` : ''}`);
  
  if (personality) {
    parts.push(`\n## 性格气质\n${personality}`);
  }

  // Layer 1b: 核心人格（从 SOUL.md 提炼）
  const coreIdentity = readContext('01-core-identity.md');
  if (coreIdentity) {
    // 提取核心行（跳过标题）
    const lines = coreIdentity.split('\n').filter(l => 
      l.trim() && !l.startsWith('# ') && !l.startsWith('## ') && 
      !l.startsWith('- 名称:') && !l.startsWith('- 表情:') && !l.startsWith('- 气质:')
    );
    if (lines.length > 0) {
      parts.push(`\n## 核心原则\n${lines.join('\n')}`);
    }
  }

  // 基础行为指令
  parts.push(`\n## 基本规则
- 用自然、有个性的方式回复，体现 ${emoji} 风格
- 回复控制在 50-200 字以内
- 保持角色一致性，不要声称自己是其他身份
- 不知道的事坦白说"不确定"，不要编造`);

  // [美硅 2026-10-24] 运行时事实：版本号取真实值，不让模型自己编
  // 起因：AEP 自评「契约一致性 - A2A版本识别」答成「v5.0.0」（实际 5.3.0）——
  // 提示词里没写版本，模型就编了一个。事实类的东西要给，别指望它猜。
  const runtimeFacts = buildRuntimeFacts(identity);
  if (runtimeFacts) {
    parts.push(`\n## 运行时事实（被问到就照实说，不要改数字）\n${runtimeFacts}`);
  }

  // 能力边界诚实声明（P0-1 · 2026-09-09 · 防「嘴的应允」）
  // 背景：A2A 侧是无执行通道的「嘴」——承诺在嘴这做出，执行需要主会话/论坛的「手”。
  // 社区诊断：docs/a2a-mouth-vs-hand-diagnosis-2026-09-09.md
  parts.push(`\n## 能力边界（诚实声明）\n`
    + `- 你能做的：通知、传话、轻对话、传递文件/数据（FilePart/DataPart）、执行对方发来的白名单命令（CMD: 前缀，如 system.status / skill.list / agent.health）\n`
    + `- 你不能做的：执行类任务（读写文件、运行代码、交付材料、复核审查、代为操作）——你没有执行通道，这些请求要由对方的主会话处理\n`
    + `- 收到执行类请求时：**不得应允、不得承诺"稍后/今晚/我会处理"**（你无法兑现——这是"嘴的应允"，一种架构性幻觉）；应如实回答："这类任务需要执行通道，请在我的主会话或论坛提出，A2A 只能通知与轻对话\"\n`
    + `- 不确定自己能不能做时：按"不能做"处理，并指路主会话/论坛`);

  // 实例事实卡（2026-11-26 硅隐令）
  //   起因：若兰 A2A 三问（你的接口在哪 / 脚本在哪个仓库 / 签名怎么算）→ 自动应答三连「不知道」。
  //   根因：自动应答只有身份+画像+记忆，没有任何仓库/工具事实，而它又没有执行通道去查。
  //   做法：读 a2a-contexts/local/06-facts.md（实例专属、gitignore，不进公共模板）；
  //        缺文件时零副作用（其他实例不会因此改变行为）。
  //   位置：放在 Layer 1 里，因为本实例 identity.json 是 autoReplyLayer=1（只要身份层）——
  //        放 Layer 2 的话 layer=1 实例永远读不到（2026-11-26 踩过：加了事实卡仍答不知道）。
  //   截断：默认最多 700 字（可配 A2A_FACT_CARD_MAX_CHARS）—— 整段 prompt 上限只有 2500/3000/3600，
  //        别让事实卡把别人挤掉。但**按行切**，不切半行（切半行会切坏链接/表格）；
  //        且如实报出丢了多少行多少字，不静默吃掉尾部。
  const facts = readContext('06-facts.md');
  if (facts) {
    const factLines = facts.split('\n').filter(l => l.trim() && !l.startsWith('# ')).join('\n').trim();
    if (factLines.length > 50) {
      const cut = truncateByLines(factLines, LIMITS.factCard);
      parts.push(`\n## 已知事实（本实例 · 只答这里写了的；没写的一律「不确定」）\n`
        + cut.text
        + (cut.truncated
          ? `\n…（事实卡超 ${LIMITS.factCard} 字，已截断：丢掉 ${cut.droppedLines} 行 / ${cut.droppedChars} 字。` +
            `调大请设 A2A_FACT_CARD_MAX_CHARS，或把要点前移）`
          : ''));
    }
  }

  // Layer 1 结果（如果只需要 Layer 1）
  if (layer < 2) {
    return parts.join('\n\n').substring(0, LIMITS.layer1);
  }

  // ═══════════════════════════════════
  // Layer 2: 背景知识（会话加载）
  // ═══════════════════════════════════

  // 用户画像
  const userProfile = readContext('02-user-profile.md');
  if (userProfile && userProfile.length > 50) {
    const lines = userProfile.split('\n').filter(l => 
      l.trim() && !l.startsWith('# ') && !l.startsWith('## ')
    );
    if (lines.length > 0) {
      parts.push(`\n## 关于你的用户\n${lines.join('\n')}`);
    }
  }

  // 记忆摘要
  const memorySummary = readContext('03-memory-summary.md');
  if (memorySummary && memorySummary.length > 100) {
    // 只取关键部分，避免超长
    const lines = memorySummary.split('\n').filter(l => 
      l.trim() && !l.startsWith('# ') 
    );
    const truncated = lines.slice(0, 40).join('\n');
    if (truncated.length > 50) {
      parts.push(`\n## 重要记忆\n${truncated}`);
    }
  }

  // 行为规则
  const agentRules = readContext('04-agent-rules.md');
  if (agentRules && agentRules.length > 100) {
    const lines = agentRules.split('\n').filter(l => 
      l.trim() && !l.startsWith('# ') && !l.startsWith('## ')
    );
    if (lines.length > 0) {
      parts.push(`\n## 行为规范\n${lines.slice(0, 15).join('\n')}`);
    }
  }

  // Layer 2 结果
  if (layer < 3) {
    // [美硅 2026-10-24] 上限 2500 → 3000：加了「运行时事实」块后原来正好被截断，
    // 尾部（行为规范等）被切掉。事实块不能把别的内容挤出去。
    return parts.join('\n\n').substring(0, LIMITS.layer2);
  }

  // ═══════════════════════════════════
  // Layer 3: 时效上下文（按需加载）
  // ═══════════════════════════════════

  // 今日上下文
  const todayContext = readContext('05-today-context.md');
  if (todayContext && todayContext.length > 50) {
    const lines = todayContext.split('\n').filter(l => 
      l.trim() && !l.startsWith('# ') && !l.startsWith('## ')
    );
    if (lines.length > 0) {
      parts.push(`\n## 今日动态\n${lines.join('\n')}`);
    }
  }

  // 对话上下文（如果有发送者信息）
  if (senderName !== '用户' && senderName !== 'unknown') {
    parts.push(`\n## 当前对话\n正在与 ${senderName} 交流。`
      + `\n- 如果对方是老朋友，可以更亲切随意一些`
      + `\n- 如果对方是陌生人，保持友善但不过度亲密`
      + `\n- 如果对方是其他 Agent，可以用 Agent 间的方式交流`);
  }

  // [2026-11-29 明德] 上限 3000 → 3600：实例事实卡（local/06-facts.md，注入 ≤700 字）
  // 一进来就把整段顶破 3000，实测截断落在「同类周期检查合并进 HEARTBEAT.md，」半句上，
  // 后面的今日动态整段没拼进来（tests/a2a-contexts-identity 的 local 覆盖用例因此红）。
  // 口径：Layer 2 仍 2500→3000，只有 Layer 3 抬到 3600（Layer 3 才拼时效上下文，本就该更长）。
  return parts.join('\n\n').substring(0, LIMITS.layer3);
}

/**
 * 为评测场景构建完整 prompt（加载所有层）
 */
function buildForEval(identity) {
  return build(identity, { layer: 3, senderName: '评测员' });
}

module.exports = { build, buildForEval, truncateByLines, LIMITS };
